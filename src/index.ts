import joplin from 'api';
import { SettingItemType, MenuItemLocation } from 'api/types';
import { extractLinks, checkLink } from './linkChecker';

interface LinkHistory {
  [url: string]: { failures: number; lastChecked: string };
}

// Marcatore invisibile (commento HTML) inserito all'inizio di ogni nota di
// report generata dal plugin: serve per farla ignorare dalle scansioni future.
const REPORT_NOTE_MARKER = '<!-- joplin-link-checker-report -->';

interface FolderNode {
  id: string;
  title: string;
  parent_id: string;
  children?: FolderNode[];
}

joplin.plugins.register({
  onStart: async () => {

    let cancelRequested = false;

    // Guardia anti-doppio-scan: tra il click su "Start Scan" e il momento
    // in cui il pannello si ridisegna con isScanning:true (fetch albero
    // cartelle incluso), il bottone mostra ancora "Start Scan" e un click
    // impaziente potrebbe inviare un secondo messaggio 'startScan' prima
    // che il primo abbia anche solo iniziato a girare. Senza questo flag,
    // due runScan() in parallelo condividerebbero (e corromperebbero)
    // reportItems, i contatori e liveScanState.
    let scanInProgress = false;

    // Preferenze di ordinamento correnti del pannello (persistite in
    // settings, caricate all'avvio e aggiornate quando l'utente cambia le
    // select "Sort by"). Tenute anche in variabili locali cosi' il pannello
    // puo' essere ridisegnato immediatamente senza rileggere le settings
    // ad ogni singolo aggiornamento durante una scansione live.
    let liveSortBy: ReportSortBy = 'notebook';
    let liveSortDir: ReportSortDir = 'asc';

    // Stato condiviso della scansione live, letto dall'handler 'pollScanProgress'
    // qui sotto. Il webview lo interroga periodicamente (polling) invece di
    // aspettare messaggi "spinti" dal plugin: joplin.views.panels.postMessage()
    // e' documentato come fire-and-forget e viene scartato silenziosamente se
    // il webview non ha ancora un handler attivo, e non c'e' modo di recuperare
    // un aggiornamento perso durante lo scan. Con il polling e' sempre il
    // webview a iniziare la richiesta quando e' pronto (stesso canale
    // bidirezionale gia' usato in modo affidabile da Start Scan/Stop Scan
    // ecc.), quindi non c'e' nessuna corsa critica di timing e ogni giro e'
    // autocorrettivo rispetto a quelli persi.
    interface LiveScanState {
      isScanning: boolean;
      checked: number;
      total: number;
      // Html gia' pronto di ogni voce "link morto" trovata, in ordine di
      // scoperta (nessun ordinamento durante lo scan). Il client tiene traccia
      // di quante ne ha gia' ricevute e ad ogni poll riceve solo quelle nuove.
      deadLinkEntriesHtml: string[];
    }
    let liveScanState: LiveScanState | null = null;

    // 1. SETTINGS REGISTRATION
    await joplin.settings.registerSection('linkCheckerSection', {
      label: 'Link Checker',
      iconName: 'fas fa-link',
    });

    await joplin.settings.registerSettings({
      'maxFailures': {
        value: 3,
        type: SettingItemType.Int,
        section: 'linkCheckerSection',
        public: true,
        label: 'Failure threshold before marking a link as Dead',
        minimum: 1,
        maximum: 20,
        step: 1,
      },
      'concurrencyLimit': {
        value: 5,
        type: SettingItemType.Int,
        section: 'linkCheckerSection',
        public: true,
        label: 'Concurrent link checks',
        description: 'How many links to check in parallel during a scan (1-10). Higher values scan faster but put more load on the network and on the sites being checked.',
        minimum: 1,
        maximum: 10,
        step: 1,
      },
      'ignoredDomains': {
        value: 'localhost, 127.0.0.1, 10., 192.168., 172.16.',
        type: SettingItemType.String,
        section: 'linkCheckerSection',
        public: true,
        label: 'Ignored domains / IP prefixes (comma-separated)',
        description: 'URLs containing or starting with these domains or IPs will be skipped.',
      },
      'ignoredUrls': {
        value: '',
        type: SettingItemType.String,
        section: 'linkCheckerSection',
        public: true,
        label: 'Ignored specific URLs (comma-separated)',
        description: 'Manual list of exact URLs to skip.',
      },
      'ignoredLinksMetadata': {
        value: '[]',
        type: SettingItemType.String,
        section: 'linkCheckerSection',
        public: false,
        label: 'Ignored Links Metadata',
      },
      'lastScanCache': {
        value: '<p class="sub-text">No previous scan data available.</p>',
        type: SettingItemType.String,
        section: 'linkCheckerSection',
        public: false,
        label: 'Last Scan Cache',
      },
      'failureHistory': {
        value: '{}',
        type: SettingItemType.String,
        section: 'linkCheckerSection',
        public: false,
        label: 'Failure History',
      },
      'lastScanReportData': {
        value: '{"date":"","items":[]}',
        type: SettingItemType.String,
        section: 'linkCheckerSection',
        public: false,
        label: 'Last Scan Report Data',
      },
      'reportNoteIds': {
        value: '[]',
        type: SettingItemType.String,
        section: 'linkCheckerSection',
        public: false,
        label: 'Generated Report Note IDs',
      },
      'panelSortPrefs': {
        value: '{"sortBy":"notebook","sortDir":"asc"}',
        type: SettingItemType.String,
        section: 'linkCheckerSection',
        public: false,
        label: 'Panel Sort Preferences',
      },
    });

    const panel = await joplin.views.panels.create('linkCheckerPanel');
    const reportDialog = await joplin.views.dialogs.create('linkCheckerReportDialog');

    // Carica le preferenze di ordinamento del pannello salvate da una
    // sessione precedente, cosi' la scelta dell'utente persiste al riavvio.
    {
      const savedPrefs = await getPanelSortPrefs();
      liveSortBy = savedPrefs.sortBy;
      liveSortDir = savedPrefs.sortDir;
    }

    // Costruisce solo le <option> dell'albero cartelle, riutilizzato sia dal
    // dropdown del pannello (con "All Notebooks") sia dal dialog di report.
    async function buildFolderTreeOptionsHtml(selectedFolderId: string): Promise<string> {
      let page = 1;
      let allFolders: FolderNode[] = [];
      while (true) {
        const res = await joplin.data.get(['folders'], { fields: ['id', 'title', 'parent_id'], page: page++ });
        allFolders = allFolders.concat(res.items);
        if (!res.has_more) break;
      }

      const folderMap: { [id: string]: FolderNode } = {};
      allFolders.forEach(f => {
        f.children = [];
        folderMap[f.id] = f;
      });

      const rootFolders: FolderNode[] = [];
      allFolders.forEach(f => {
        if (f.parent_id && folderMap[f.parent_id]) {
          folderMap[f.parent_id].children!.push(f);
        } else {
          rootFolders.push(f);
        }
      });

      // Ordina alfabeticamente (case-insensitive) i taccuini a ogni livello,
      // cosi l'elenco rispecchia l'ordine di default della barra laterale
      // di Joplin invece dell'ordine di ritorno grezzo dell'API (per id/
      // data di creazione), che non corrisponde a quello visualizzato.
      function sortFoldersAlphabetically(nodes: FolderNode[]) {
        nodes.sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }));
        for (const node of nodes) {
          if (node.children && node.children.length > 0) {
            sortFoldersAlphabetically(node.children);
          }
        }
      }
      sortFoldersAlphabetically(rootFolders);

      function renderFolderOptions(nodes: FolderNode[], depth = 0): string {
        let html = '';
        for (const node of nodes) {
          const indent = '&nbsp;&nbsp;&nbsp;&nbsp;'.repeat(depth) + (depth > 0 ? '└─ ' : '');
          const isSelected = node.id === selectedFolderId ? 'selected' : '';
          html += `<option value="${node.id}" ${isSelected}>${indent}${escapeHtml(node.title)}</option>`;
          if (node.children && node.children.length > 0) {
            html += renderFolderOptions(node.children, depth + 1);
          }
        }
        return html;
      }

      return renderFolderOptions(rootFolders);
    }

    async function getFoldersDropdownHtml(selectedFolderId: string = 'ALL'): Promise<string> {
      const treeOptions = await buildFolderTreeOptionsHtml(selectedFolderId);
      const isAllSelected = selectedFolderId === 'ALL' ? 'selected' : '';
      return `
        <select id="folderSelect" class="joplin-input">
          <option value="ALL" ${isAllSelected}>-- All Notebooks (Root) --</option>
          ${treeOptions}
        </select>
      `;
    }

    // Dropdown usata nel dialog "Generate Report Note": niente opzione "ALL",
    // deve sempre puntare a un taccuino reale dove salvare la nota.
    async function getReportFolderOptionsHtml(selectedFolderId: string): Promise<string> {
      return await buildFolderTreeOptionsHtml(selectedFolderId);
    }

    function escapeHtml(text: string) {
      return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#039;");
    }

    function getPanelStyles(): string {
      return `
        <style>
          html, body {
            height: 100%; margin: 0; padding: 0; overflow: hidden;
            font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
            font-size: var(--joplin-font-size, 13px);
            color: var(--joplin-color); background-color: var(--joplin-background-color);
          }
          .main-wrapper { display: flex; flex-direction: column; height: 100vh; box-sizing: border-box; }
          h3, h4 { color: var(--joplin-color); margin-top: 0; }
          .header-section { padding: 12px; flex-shrink: 0; border-bottom: 1px solid var(--joplin-divider-color, #444); }
          .results-section { padding: 12px; flex-grow: 1; overflow-y: scroll; max-height: calc(100vh - 200px); }
          .results-section::-webkit-scrollbar { width: 6px; }
          .results-section::-webkit-scrollbar-track { background: transparent; }
          .results-section::-webkit-scrollbar-thumb { background: var(--joplin-divider-color, #666); border-radius: 3px; }
          
          .joplin-input { width: 100%; padding: 6px; margin-bottom: 10px; background-color: var(--joplin-background-color-2, #2a2a2a); color: var(--joplin-color, #ffffff); border: 1px solid var(--joplin-divider-color, #555); border-radius: 4px; box-sizing: border-box; font-size: 12px; outline: none; }
          .joplin-input option { background-color: var(--joplin-background-color-2, #2a2a2a); color: var(--joplin-color, #ffffff); font-weight: normal; }
          
          .btn-primary { padding: 6px 12px; cursor: pointer; width: 100%; background-color: var(--joplin-button-background-color, #2b5c8f); color: var(--joplin-button-color, #ffffff); border: none; border-radius: 4px; font-weight: bold; font-size: 12px; }
          .btn-danger { padding: 6px 12px; cursor: pointer; width: 100%; background-color: #D32F2F; color: #ffffff; border: none; border-radius: 4px; font-weight: bold; font-size: 12px; }
          
          .btn-group { display: flex; justify-content: space-between; gap: 4px; margin-top: 10px; }
          .btn-small { flex: 1; padding: 5px 2px; cursor: pointer; background-color: transparent; color: var(--joplin-color-faded, #888); border: 1px solid var(--joplin-divider-color, #555); border-radius: 4px; font-size: 10px; text-align: center; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
          .btn-small:hover:not(:disabled) { color: var(--joplin-color); border-color: var(--joplin-color); }
          .btn-small:disabled { opacity: 0.5; cursor: not-allowed; }
          
          .btn-action { padding: 3px 6px; font-size: 10px; background-color: var(--joplin-background-color-2); color: var(--joplin-color); border: 1px solid var(--joplin-divider-color); border-radius: 3px; cursor: pointer; margin-right: 4px; margin-top: 5px; }
          .btn-action:hover { background-color: var(--joplin-divider-color); }
          .btn-remove { background-color: #e74c3c; color: white; border: none; padding: 4px 8px; border-radius: 3px; cursor: pointer; font-size: 10px; flex-shrink: 0; }
          
          .summary-box { background-color: var(--joplin-background-color-2, #2a2a2a); padding: 10px; border-radius: 4px; margin-bottom: 12px; border: 1px solid var(--joplin-divider-color, #444); font-size: 12px; }
          .form-box { background-color: var(--joplin-background-color-2, #2a2a2a); padding: 10px; border-radius: 4px; margin-bottom: 15px; border: 1px solid var(--joplin-divider-color, #444); }
          .list-item { display: flex; justify-content: space-between; align-items: center; padding: 8px 0; border-bottom: 1px solid var(--joplin-divider-color, #ccc); font-size: 12px; }
          .list-item-text { word-break: break-all; margin-right: 10px; }
          
          a { color: var(--joplin-url-color, #1565C0); text-decoration: underline; }
          .error-text { color: var(--joplin-color-error, #D32F2F); font-weight: bold; }
          .wayback-link { color: var(--joplin-color-correct, #2E7D32); font-weight: bold; }
          .result-item { border-bottom: 1px dashed var(--joplin-divider-color, #ccc); padding: 10px 0; }
          .sub-text { color: var(--joplin-color-faded, #777); font-size: 11px; }
        </style>
        <img src="x" alt="" style="display:none; width:0; height:0;" onerror="
          (function() {
            if (typeof webviewApi === 'undefined' || !webviewApi.postMessage) return;
            var bar = document.getElementById('scanProgressBar');
            if (!bar) return;
            if (bar.getAttribute('data-polling') === '1') return;
            bar.setAttribute('data-polling', '1');

            var deadLinksReceivedCount = 0;

            function poll() {
              webviewApi.postMessage({ name: 'pollScanProgress', have: deadLinksReceivedCount }).then(function(state) {
                if (!state) return;

                var counterEl = document.getElementById('linksCheckedCounter');
                if (counterEl) counterEl.textContent = state.checked;

                var total = state.total || 0;
                var pct = total > 0 ? Math.round((state.checked / total) * 100) : 100;
                bar.value = pct;
                var pctEl = document.getElementById('progressPercentText');
                if (pctEl) pctEl.textContent = pct;

                if (state.newEntries && state.newEntries.length) {
                  var container = document.getElementById('deadLinksContainer');
                  if (container) {
                    for (var i = 0; i < state.newEntries.length; i++) {
                      container.insertAdjacentHTML('beforeend', state.newEntries[i]);
                    }
                  }
                  deadLinksReceivedCount += state.newEntries.length;
                  var foundEl = document.getElementById('deadLinksFoundCounter');
                  if (foundEl) foundEl.textContent = deadLinksReceivedCount;
                }

                if (!state.isScanning) { clearInterval(timer); }
              }).catch(function() {});
            }

            var timer = setInterval(poll, 350);
            poll();
          })();
        " />
      `;
    }

    function getHeaderHtml(dropdownHtml: string, isScanning: boolean = false, progressPercent: number = 0, linksCheckedCount: number = 0, totalLinksToCheck: number = 0) {
      // Aggiornato: Legge anche lo stato del checkbox per i sottotaccuini
      const scanBtnAction = isScanning 
        ? "webviewApi.postMessage({name: 'stopScan'});" 
        : "const fId = document.getElementById('folderSelect').value; const incSub = document.getElementById('includeSubfolders') ? document.getElementById('includeSubfolders').checked : true; webviewApi.postMessage({name: 'startScan', folderId: fId, includeSubfolders: incSub});";
      
      let progressHtml = '';
      if (isScanning) {
        // Con la scansione concorrente (piu' link controllati in parallelo)
        // non ha piu' senso mostrare "nota X di Y", dato che le note non
        // vengono piu' completate una alla volta in ordine: il progresso
        // reale e' quello dei link controllati sul totale.
        progressHtml = `
          <div style="margin-top: 10px;">
            <div style="font-size:11px; margin-bottom: 4px; color: var(--joplin-color3); display: flex; justify-content: space-between; align-items: baseline;">
              <span>Checking links: <b id="linksCheckedCounter">${linksCheckedCount}</b> of ${totalLinksToCheck} (<span id="progressPercentText">${progressPercent}</span>%)</span>
            </div>
            <progress id="scanProgressBar" value="${progressPercent}" max="100" style="width:100%; height: 8px;"></progress>
          </div>
        `;
      }

      return `
        <div class="header-section">
          <h3 style="margin-bottom: 10px; font-size: 15px;">🔗 Link Checker</h3>
          <label style="font-size: 11px; display: block; margin-bottom: 4px; font-weight: bold;">Select Notebook:</label>
          ${dropdownHtml}
          
          <div style="display: flex; align-items: center; gap: 6px; margin-bottom: 10px;">
             <input type="checkbox" id="includeSubfolders" checked style="margin: 0; cursor: pointer;">
             <label for="includeSubfolders" style="font-size: 11px; cursor: pointer; user-select: none;">Include sub-notebooks recursively</label>
          </div>

          <button class="${isScanning ? 'btn-danger' : 'btn-primary'}" onclick="${scanBtnAction}">${isScanning ? 'Stop Scan' : 'Start Scan'}</button>
          
          ${progressHtml}

          <div class="btn-group">
            <button class="btn-small" ${isScanning ? 'disabled' : ''} onclick="const fId = document.getElementById('folderSelect').value; webviewApi.postMessage({name: 'showLastScan', folderId: fId});" title="Last Scan Results">Last Results</button>
            <button class="btn-small" ${isScanning ? 'disabled' : ''} onclick="const fId = document.getElementById('folderSelect').value; webviewApi.postMessage({name: 'showDomains', folderId: fId});" title="Show Ignored Domains">Ignored Dom.</button>
            <button class="btn-small" ${isScanning ? 'disabled' : ''} onclick="const fId = document.getElementById('folderSelect').value; webviewApi.postMessage({name: 'showLinks', folderId: fId});" title="Show Ignored Links">Ignored Links</button>
            <button class="btn-small" ${isScanning ? 'disabled' : ''} onclick="const fId = document.getElementById('folderSelect').value; webviewApi.postMessage({name: 'showReset', folderId: fId});" title="Reset History & Settings">Reset Hist.</button>
          </div>
        </div>
      `;
    }

    function formatDate(d: Date): string {
      const dd = String(d.getDate()).padStart(2, '0');
      const mm = String(d.getMonth() + 1).padStart(2, '0');
      const yyyy = d.getFullYear();
      return `${dd}/${mm}/${yyyy}`;
    }

    function formatDateTime(d: Date): string {
      const hh = String(d.getHours()).padStart(2, '0');
      const mi = String(d.getMinutes()).padStart(2, '0');
      const ss = String(d.getSeconds()).padStart(2, '0');
      return `${formatDate(d)}, ${hh}:${mi}:${ss}`;
    }

    function mdTableEscape(text: string): string {
      return String(text == null ? '' : text).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
    }

    // Escapa anche le parentesi quadre, che altrimenti spezzerebbero la
    // sintassi del link markdown [testo](target) se presenti nel titolo nota.
    function mdLinkTextEscape(text: string): string {
      return mdTableEscape(text).replace(/\[/g, '\\[').replace(/\]/g, '\\]');
    }

    interface ReportItem {
      noteId: string;
      noteTitle: string;
      folderPath: string;
      // Posizione del taccuino della nota nell'ordine gerarchico/alfabetico
      // della sidebar di Joplin (vedi buildFolderOrderMap): serve per
      // ordinare il report "per taccuino" rispettando quell'ordine invece
      // di un ordine alfabetico piatto sul path.
      folderOrder: number;
      // Data di ultima modifica della nota (ISO string), usata per
      // l'ordinamento "per data della nota".
      noteDate: string;
      status: string;
      url: string;
      // Servono per poter ri-generare la voce del pannello laterale (con
      // link Wayback Machine e conteggio fallimenti) in qualsiasi ordine,
      // senza dover ripetere il controllo del link.
      waybackUrl: string | null;
      failCount: number;
    }

    // Tipi di ordinamento disponibili per il report ed etichette leggibili.
    type ReportSortBy = 'note' | 'notebook' | 'date' | 'link';
    type ReportSortDir = 'asc' | 'desc';

    // Costruisce una mappa folderId -> indice di posizione, percorrendo
    // l'albero dei taccuini con lo stesso ordinamento (gerarchico, poi
    // alfabetico case-insensitive a ogni livello) usato per il dropdown dei
    // taccuini: cosi' l'ordinamento "per taccuino" del report rispecchia
    // esattamente l'ordine mostrato nella sidebar di Joplin.
    function buildFolderOrderMap(folders: { id: string; title: string; parent_id: string }[]): Map<string, number> {
      interface OrderNode { id: string; title: string; parent_id: string; children: OrderNode[]; }
      const nodeMap = new Map<string, OrderNode>();
      folders.forEach(f => nodeMap.set(f.id, { id: f.id, title: f.title, parent_id: f.parent_id, children: [] }));

      const roots: OrderNode[] = [];
      for (const node of nodeMap.values()) {
        if (node.parent_id && nodeMap.has(node.parent_id)) {
          nodeMap.get(node.parent_id)!.children.push(node);
        } else {
          roots.push(node);
        }
      }

      function sortRec(nodes: OrderNode[]) {
        nodes.sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }));
        nodes.forEach(n => sortRec(n.children));
      }
      sortRec(roots);

      const orderMap = new Map<string, number>();
      let counter = 0;
      function walk(nodes: OrderNode[]) {
        for (const n of nodes) {
          orderMap.set(n.id, counter++);
          walk(n.children);
        }
      }
      walk(roots);
      return orderMap;
    }

    // Ordina gli item del report secondo il criterio scelto dall'utente nel
    // dialog. Per "notebook" il criterio primario e' la posizione del
    // taccuino nell'ordine della sidebar, con l'ordine per nota (alfabetico)
    // come criterio secondario per le note dello stesso taccuino. La
    // direzione "desc" inverte semplicemente l'intero elenco gia' ordinato.
    function sortReportItems(items: ReportItem[], sortBy: ReportSortBy, sortDir: ReportSortDir): ReportItem[] {
      const sorted = [...items];
      const cmpText = (a: string, b: string) => (a || '').localeCompare(b || '', undefined, { sensitivity: 'base', numeric: true });

      switch (sortBy) {
        case 'notebook':
          sorted.sort((a, b) => {
            const diff = (a.folderOrder ?? 0) - (b.folderOrder ?? 0);
            return diff !== 0 ? diff : cmpText(a.noteTitle, b.noteTitle);
          });
          break;
        case 'date':
          sorted.sort((a, b) => {
            const ta = a.noteDate ? new Date(a.noteDate).getTime() : 0;
            const tb = b.noteDate ? new Date(b.noteDate).getTime() : 0;
            return ta - tb;
          });
          break;
        case 'link':
          sorted.sort((a, b) => cmpText(a.url, b.url));
          break;
        case 'note':
        default:
          sorted.sort((a, b) => cmpText(a.noteTitle, b.noteTitle));
          break;
      }

      if (sortDir === 'desc') sorted.reverse();
      return sorted;
    }

    // Legge le preferenze di ordinamento del pannello dalle settings,
    // con fallback sicuro se il valore salvato e' mancante o corrotto.
    async function getPanelSortPrefs(): Promise<{ sortBy: ReportSortBy; sortDir: ReportSortDir }> {
      try {
        const raw = await joplin.settings.value('panelSortPrefs');
        const parsed = JSON.parse(raw);
        const sortBy: ReportSortBy = ['note', 'notebook', 'date', 'link'].includes(parsed.sortBy) ? parsed.sortBy : 'notebook';
        const sortDir: ReportSortDir = parsed.sortDir === 'desc' ? 'desc' : 'asc';
        return { sortBy, sortDir };
      } catch (e) {
        return { sortBy: 'notebook', sortDir: 'asc' };
      }
    }

    async function setPanelSortPrefs(sortBy: ReportSortBy, sortDir: ReportSortDir) {
      liveSortBy = sortBy;
      liveSortDir = sortDir;
      await joplin.settings.setValue('panelSortPrefs', JSON.stringify({ sortBy, sortDir }));
    }

    // Le due select "Sort by" / direzione mostrate sopra l'elenco dei link
    // morti nel pannello laterale, sullo stesso modello del dialog di
    // report. onChange invia subito il messaggio 'setPanelSort' al plugin.
    function getSortControlsHtml(sortBy: ReportSortBy, sortDir: ReportSortDir): string {
      const options: { value: ReportSortBy; label: string }[] = [
        { value: 'notebook', label: 'Notebook' },
        { value: 'note', label: 'Note title' },
        { value: 'date', label: 'Note date' },
        { value: 'link', label: 'Link (URL)' },
      ];
      const optsHtml = options.map(o => `<option value="${o.value}" ${o.value === sortBy ? 'selected' : ''}>${o.label}</option>`).join('');
      const changeHandler = "webviewApi.postMessage({name: 'setPanelSort', sortBy: document.getElementById('panelSortBy').value, sortDir: document.getElementById('panelSortDir').value, folderId: document.getElementById('folderSelect').value});";
      return `
        <div style="display: flex; gap: 6px; align-items: center; margin: 6px 0 10px 0;">
          <label style="font-size: 11px; white-space: nowrap; flex-shrink: 0;">Sort by:</label>
          <select id="panelSortBy" class="joplin-input" style="margin-bottom: 0; flex: 1;" onchange="${changeHandler}">
            ${optsHtml}
          </select>
          <select id="panelSortDir" class="joplin-input" style="margin-bottom: 0; flex: 1;" onchange="${changeHandler}">
            <option value="asc" ${sortDir === 'asc' ? 'selected' : ''}>A → Z / Oldest</option>
            <option value="desc" ${sortDir === 'desc' ? 'selected' : ''}>Z → A / Newest</option>
          </select>
        </div>
      `;
    }

    // Markup di una singola voce "link morto" nel pannello. entryId deve
    // essere unico solo all'interno del rendering corrente (viene
    // rigenerato per intero a ogni ordinamento/aggiornamento), quindi basta
    // la posizione nell'elenco gia' ordinato: non serve piu' legarlo
    // all'indice originale del task di scansione.
    function renderDeadLinkEntryHtml(item: ReportItem, entryId: string): string {
      const safeUrl = encodeURIComponent(item.url);
      const safeTitle = encodeURIComponent(item.noteTitle);
      const folderPathString = escapeHtml(item.folderPath);
      const domId = `link-res-${entryId}`;
      return `
        <div class="result-item" id="${domId}">
          <div style="display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 2px;">
            <a href="#" onclick="webviewApi.postMessage({name: 'openNote', noteId: '${item.noteId}'})" style="font-weight: 600; font-size: 13px; text-decoration: none;">📄 ${escapeHtml(item.noteTitle)}</a>
          </div>
          <div style="font-size: 11px; color: var(--joplin-color3, #888); margin-bottom: 8px;">
            📂 ${folderPathString}
          </div>

          <span class="error-text">[Error ${escapeHtml(String(item.status))}]</span> <br/>
          <a href="${escapeHtml(item.url)}" target="_blank" style="word-break: break-all; font-size: 11px;">${escapeHtml(item.url)}</a><br/>
          <span class="sub-text">(Failed ${item.failCount} times)</span>
          ${item.waybackUrl ? `<br/><a href="${escapeHtml(item.waybackUrl)}" target="_blank" class="wayback-link" style="font-size: 11px;">[Recover from Wayback Machine]</a>` : ''}

          <div style="margin-top: 8px; display: flex; flex-wrap: wrap; gap: 4px;">
            <button class="btn-action" onclick="document.getElementById('${domId}').style.display='none'; webviewApi.postMessage({name: 'ignoreDomain', url: '${safeUrl}'});">Ignore Domain</button>
            <button class="btn-action" onclick="document.getElementById('${domId}').style.display='none'; webviewApi.postMessage({name: 'ignoreUrl', url: '${safeUrl}', noteId: '${item.noteId}', noteTitle: '${safeTitle}'});">Ignore Link</button>
            <button class="btn-action" onclick="document.getElementById('${domId}').style.display='none'; webviewApi.postMessage({name: 'fixInNote', noteId: '${item.noteId}', url: '${safeUrl}'});">Fix Typo (. )</button>
            <button class="btn-action" onclick="const box = document.getElementById('editbox-${entryId}'); const showing = box.style.display === 'flex'; box.style.display = showing ? 'none' : 'flex'; if (!showing) { const inp = document.getElementById('editinput-${entryId}'); inp.focus(); inp.select(); }">Edit Link</button>
            <button class="btn-action" style="color: var(--joplin-color-error, #D32F2F); border-color: var(--joplin-color-error, #D32F2F);" onclick="if(confirm('Are you sure you want to delete note &quot;${escapeHtml(item.noteTitle)}&quot;?')) { document.getElementById('${domId}').style.display='none'; webviewApi.postMessage({name: 'deleteNote', noteId: '${item.noteId}'}); }">Delete Note</button>
          </div>

          <div id="editbox-${entryId}" style="display: none; gap: 4px; margin-top: 6px; align-items: center;">
            <input type="text" id="editinput-${entryId}" class="joplin-input" value="${escapeHtml(item.url)}" style="flex: 1; margin-bottom: 0; font-size: 11px;"
              onkeydown="if (event.key === 'Enter') { document.getElementById('editsave-${entryId}').click(); } else if (event.key === 'Escape') { document.getElementById('editbox-${entryId}').style.display = 'none'; }"/>
            <button class="btn-action" id="editsave-${entryId}" onclick="const newUrl = document.getElementById('editinput-${entryId}').value.trim(); const oldUrl = decodeURIComponent('${safeUrl}'); if (newUrl &amp;&amp; newUrl !== oldUrl) { document.getElementById('${domId}').style.display = 'none'; webviewApi.postMessage({name: 'editLink', noteId: '${item.noteId}', oldUrl: '${safeUrl}', newUrl: encodeURIComponent(newUrl)}); } else { document.getElementById('editbox-${entryId}').style.display = 'none'; }">Save</button>
            <button class="btn-action" onclick="document.getElementById('editbox-${entryId}').style.display = 'none';">Cancel</button>
          </div>
        </div>
      `;
    }

    // Genera l'elenco ordinato delle voci "link morto". Ritorna stringa
    // vuota se non ci sono ancora item (il chiamante decide se mostrare un
    // placeholder "tutto ok" oppure lasciare vuoto durante una scansione
    // ancora in corso).
    function renderDeadLinksSectionHtml(items: ReportItem[], sortBy: ReportSortBy, sortDir: ReportSortDir): string {
      if (items.length === 0) return '';
      const sorted = sortReportItems(items, sortBy, sortDir);
      return sorted.map((item, idx) => renderDeadLinkEntryHtml(item, String(idx))).join('');
    }

    interface ScanSummary {
      notebookLabel: string;
      includeSubfolders: boolean;
      totalNotes: number;
      totalLinksChecked: number;
    }

    async function buildReportMarkdown(scanDate: Date, items: ReportItem[], summary: ScanSummary, sortBy: ReportSortBy = 'notebook', sortDir: ReportSortDir = 'asc'): Promise<string> {
      let md = `${REPORT_NOTE_MARKER}\n\n`;
      md += `# Broken Links Report\n\n`;
      md += `Generated on: ${formatDateTime(scanDate)}\n\n`;
      md += `**Notebook scanned:** ${mdTableEscape(summary.notebookLabel)}${summary.notebookLabel === 'All Notebooks (Root)' ? '' : (summary.includeSubfolders ? ' _(including sub-notebooks)_' : ' _(excluding sub-notebooks)_')}\n\n`;
      md += `**Notes scanned:** ${summary.totalNotes}\n\n`;
      md += `**Links checked:** ${summary.totalLinksChecked}\n\n`;
      md += `**Total broken links found:** ${items.length}\n\n`;

      if (items.length === 0) {
        md += `_No broken links were found during this scan._\n`;
        return md;
      }

      const sortedItems = sortReportItems(items, sortBy, sortDir);

      md += `| Note Title | Folder Path | HTTP Status | Broken URL |\n`;
      md += `|---|---|---|---|\n`;
      for (const item of sortedItems) {
        // Verifica che la nota esista ancora: se nel frattempo è stata
        // cancellata (es. con "Delete Note" nel pannello dopo la scansione),
        // un link interno :/id punterebbe a nulla e cliccandolo non
        // succederebbe visibilmente niente. Meglio avvisare subito in modo
        // esplicito invece di lasciare un link morto e silenzioso.
        let noteExists = false;
        if (item.noteId) {
          try {
            await joplin.data.get(['notes', item.noteId], { fields: ['id'] });
            noteExists = true;
          } catch (e) {
            noteExists = false;
          }
        }
        const noteCell = noteExists
          ? `[${mdLinkTextEscape(item.noteTitle)}](:/${item.noteId})`
          : `${mdTableEscape(item.noteTitle)} ⚠️ _(note no longer exists)_`;
        const folderCell = mdTableEscape(item.folderPath);
        const statusCell = mdTableEscape(item.status);
        const urlCell = `[${item.url}](${item.url})`;
        md += `| ${noteCell} | ${folderCell} | ${statusCell} | ${urlCell} |\n`;
      }
      return md;
    }

    async function openReportDialog() {
      let reportPayload: { date: string; items: ReportItem[]; notebookLabel?: string; includeSubfolders?: boolean; totalNotes?: number; totalLinksChecked?: number } = { date: '', items: [] };
      try {
        const raw = await joplin.settings.value('lastScanReportData');
        reportPayload = JSON.parse(raw);
      } catch (e) { /* keep default */ }

      const scanDate = reportPayload.date ? new Date(reportPayload.date) : new Date();
      const defaultTitle = `Broken Links Report - ${formatDate(scanDate)}`;

      // Determina il taccuino "corrente": quello attualmente aperto/selezionato in Joplin.
      let currentFolderId = '';
      try {
        const selFolder = await joplin.workspace.selectedFolder();
        currentFolderId = selFolder ? selFolder.id : '';
      } catch (e) { /* no folder selected */ }
      if (!currentFolderId) {
        try {
          const res = await joplin.data.get(['folders'], { fields: ['id'], limit: 1 });
          currentFolderId = res.items.length > 0 ? res.items[0].id : '';
        } catch (e) { /* no folders available */ }
      }

      const folderOptionsHtml = await getReportFolderOptionsHtml(currentFolderId);

      // Larghezza fissa in px su TUTTI gli elementi (niente "width: 100%"):
      // con fitToContent attivo, Joplin misura la dimensione intrinseca del
      // contenuto per dimensionare la finestra. Elementi in percentuale non
      // hanno una larghezza intrinseca propria, quindi la finestra calcolata
      // risulta troppo stretta e il testo (titolo, input, select) si taglia
      // o va a capo, come successo nella versione precedente.
      const DIALOG_WIDTH = 440;
      const FIELD_WIDTH = DIALOG_WIDTH - 40; // dialog padding: 20px per lato

      await joplin.views.dialogs.setHtml(reportDialog, `
        <style>
          /* html/body di default vengono misurati da fitToContent PRIMA che
             il nostro div interno stabilisca la sua vera larghezza, quindi
             il frame del dialog risultava più stretto del contenuto e il
             testo veniva tagliato invece di andare a capo. Forzando
             width/height: max-content, html e body si "restringono" attorno
             al contenuto reale e Joplin misura la dimensione corretta. */
          html, body {
            margin: 0;
            padding: 0;
            width: max-content;
            height: max-content;
          }
        </style>
        <div style="
          font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
          font-size: 13px;
          color: var(--joplin-color);
          width: ${DIALOG_WIDTH}px;
          box-sizing: border-box;
          padding: 18px 20px;
          background-color: var(--joplin-background-color, #1e1e1e);
        ">
          <div style="display: flex; align-items: center; gap: 8px; margin-bottom: 4px; white-space: nowrap;">
            <span style="font-size: 20px;">📝</span>
            <h3 style="margin: 0; font-size: 16px; white-space: nowrap;">Generate Report Note</h3>
          </div>
          <p style="margin: 0 0 16px 0; font-size: 11px; color: var(--joplin-color-faded, #888); width: ${FIELD_WIDTH}px;">
            Creates a new note listing all broken links from the last scan.
          </p>
          <form name="reportForm">
            <label style="font-weight: bold; font-size: 11px; display: block; margin-bottom: 5px;">Note Title</label>
            <input type="text" name="title" value="${escapeHtml(defaultTitle)}" class="joplin-input" style="width: ${FIELD_WIDTH}px; box-sizing: border-box; padding: 7px 8px; margin-bottom: 14px; border-radius: 5px;"/>

            <label style="font-weight: bold; font-size: 11px; display: block; margin-bottom: 5px;">Save to Notebook</label>
            <select name="folderId" class="joplin-input" style="width: ${FIELD_WIDTH}px; box-sizing: border-box; padding: 7px 8px; border-radius: 5px; margin-bottom: 14px;">
              ${folderOptionsHtml}
            </select>

            <label style="font-weight: bold; font-size: 11px; display: block; margin-bottom: 5px;">Sort links by</label>
            <div style="display: flex; gap: 8px; margin-bottom: 4px;">
              <select name="sortBy" class="joplin-input" style="flex: 1; box-sizing: border-box; padding: 7px 8px; border-radius: 5px; margin-bottom: 0;">
                <option value="notebook" selected>Notebook (then Note)</option>
                <option value="note">Note title</option>
                <option value="date">Note date</option>
                <option value="link">Link (URL)</option>
              </select>
              <select name="sortDir" class="joplin-input" style="flex: 1; box-sizing: border-box; padding: 7px 8px; border-radius: 5px; margin-bottom: 0;">
                <option value="asc" selected>A → Z / Oldest first</option>
                <option value="desc">Z → A / Newest first</option>
              </select>
            </div>
          </form>
        </div>
      `);

      try {
        // fitToContent attivo: la finestra si ridimensiona sul contenuto
        // reale della card invece di occupare 90vw x 80vh fissi, che lasciava
        // la card persa al centro e i bottoni nativi lontani in fondo.
        await joplin.views.dialogs.setFitToContent(reportDialog, true);
      } catch (e) {
        console.warn('Link Checker: setFitToContent non disponibile in questa versione di Joplin.', e);
      }

      await joplin.views.dialogs.setButtons(reportDialog, [
        { id: 'ok', title: 'Create Report' },
        { id: 'cancel', title: 'Cancel' },
      ]);

      const result: any = await joplin.views.dialogs.open(reportDialog);
      if (result && result.id === 'ok') {
        const formData = result.formData && result.formData.reportForm ? result.formData.reportForm : {};
        const title = (formData.title || '').trim() || defaultTitle;
        const targetFolderId = formData.folderId || currentFolderId;
        if (!targetFolderId) return;

        const sortBy: ReportSortBy = (['note', 'notebook', 'date', 'link'].includes(formData.sortBy) ? formData.sortBy : 'notebook');
        const sortDir: ReportSortDir = (formData.sortDir === 'desc' ? 'desc' : 'asc');

        const body = await buildReportMarkdown(scanDate, reportPayload.items || [], {
          notebookLabel: reportPayload.notebookLabel || 'Unknown',
          includeSubfolders: !!reportPayload.includeSubfolders,
          totalNotes: reportPayload.totalNotes || 0,
          totalLinksChecked: reportPayload.totalLinksChecked || 0,
        }, sortBy, sortDir);
        const newNote = await joplin.data.post(['notes'], null, { title, body, parent_id: targetFolderId });

        // Registra l'ID della nota appena creata, cosi le scansioni future
        // la escluderanno in modo affidabile (oltre al marcatore nel body).
        try {
          const rawIds = await joplin.settings.value('reportNoteIds');
          let ids: string[] = [];
          try { ids = JSON.parse(rawIds); } catch { ids = []; }
          if (!ids.includes(newNote.id)) {
            ids.push(newNote.id);
            await joplin.settings.setValue('reportNoteIds', JSON.stringify(ids));
          }
        } catch (e) { /* non bloccante */ }

        await joplin.commands.execute('openNote', newNote.id);
      }
    }

    async function renderInitialUI(messageText = '') {
      const dropdownHtml = await getFoldersDropdownHtml('ALL');
      const content = messageText || await joplin.settings.value('lastScanCache');
      await joplin.views.panels.setHtml(panel, `
        ${getPanelStyles()}
        <div class="main-wrapper">
          ${getHeaderHtml(dropdownHtml)}
          <div class="results-section" id="results">${content}</div>
        </div>
      `);
    }

    // Vista generica e ordinabile dei risultati dell'ultima scansione,
    // ricostruita ogni volta a partire da 'lastScanReportData' (che
    // contiene gia' folderOrder/noteDate per ogni link morto). Usata sia a
    // fine scansione, sia dal pulsante "Last Results", sia quando l'utente
    // cambia le select di ordinamento: cosi' l'elenco resta sempre
    // riordinabile anche dopo aver chiuso e riaperto Joplin.
    async function renderScanResultsView(folderId: string) {
      let reportPayload: {
        date: string; items: ReportItem[]; notebookLabel?: string; includeSubfolders?: boolean;
        totalNotes?: number; totalLinksChecked?: number; totalDeadLinksFound?: number; wasStopped?: boolean;
      } = { date: '', items: [] };
      try {
        const raw = await joplin.settings.value('lastScanReportData');
        reportPayload = JSON.parse(raw);
      } catch (e) { /* keep default */ }

      if (!reportPayload.date) {
        // Nessuna scansione ancora eseguita in questa installazione: mostra
        // il messaggio placeholder invece di una vista risultati vuota.
        await renderInitialUI();
        return;
      }

      const dropdownHtml = await getFoldersDropdownHtml(folderId);
      const { sortBy, sortDir } = await getPanelSortPrefs();

      const items = reportPayload.items || [];
      const totalNotes = reportPayload.totalNotes || 0;
      const totalLinksChecked = reportPayload.totalLinksChecked || 0;
      const totalDeadLinksFound = reportPayload.totalDeadLinksFound ?? items.length;

      const statusNotice = reportPayload.wasStopped ? '<p class="error-text" style="margin-bottom: 10px;">Scan stopped by user.</p>' : '';

      const summaryHtml = `
        <div class="summary-box">
          <strong>Scan Summary:</strong><br/>
          • Notes scanned: <b>${totalNotes}</b><br/>
          • Links checked: <b>${totalLinksChecked}</b><br/>
          • Dead links found: <b style="color: ${totalDeadLinksFound > 0 ? 'var(--joplin-color-error, #D32F2F)' : 'var(--joplin-color-correct, #2E7D32)'};">${totalDeadLinksFound}</b>
        </div>
      `;

      const reportButtonHtml = `
        <div style="margin: 12px 0; padding-bottom: 12px; border-bottom: 1px solid var(--joplin-divider-color, #444);">
          <button class="btn-primary" onclick="webviewApi.postMessage({name: 'openReportDialog'});">📝 Generate Report Note</button>
        </div>
      `;

      const sortControlsHtml = items.length > 0 ? getSortControlsHtml(sortBy, sortDir) : '';
      const deadLinksHtml = items.length > 0
        ? renderDeadLinksSectionHtml(items, sortBy, sortDir)
        : '<p class="wayback-link">All checked links are working!</p>';

      const fullViewHtml = `
        ${statusNotice}
        ${summaryHtml}
        ${reportButtonHtml}
        <h4 style="margin-top: 15px; margin-bottom: 4px;">Broken Links Found:</h4>
        ${sortControlsHtml}
        ${deadLinksHtml}
      `;

      await joplin.views.panels.setHtml(panel, `
        ${getPanelStyles()}
        <div class="main-wrapper">
          ${getHeaderHtml(dropdownHtml)}
          <div class="results-section">${fullViewHtml}</div>
        </div>
      `);
    }

    async function renderResetView(folderId: string, feedbackMsg: string = '') {
      const dropdownHtml = await getFoldersDropdownHtml(folderId);
      const maxFailures = await joplin.settings.value('maxFailures');
      const content = `
        <h4 style="margin-bottom: 10px;">Failure History & Threshold</h4>
        ${feedbackMsg ? `<div style="margin-bottom: 10px;">${feedbackMsg}</div>` : ''}
        <div class="form-box">
          <label style="font-size: 11px; font-weight: bold; display: block; margin-bottom: 4px;">Max Failures Threshold:</label>
          <input type="number" id="maxFailuresInput" class="joplin-input" value="${maxFailures}" min="1" max="20" style="margin-bottom: 8px;"/>
          <button class="btn-primary" onclick="const val = document.getElementById('maxFailuresInput').value; webviewApi.postMessage({name: 'saveMaxFailures', value: val, folderId: document.getElementById('folderSelect').value});">Save Threshold</button>
        </div>
        <div class="form-box">
          <label style="font-size: 11px; font-weight: bold; display: block; margin-bottom: 4px;">Clear Scan History:</label>
          <p class="sub-text" style="margin-top:0; margin-bottom: 8px;">Resets accumulated failure counts for all checked links.</p>
          <button class="btn-danger" onclick="webviewApi.postMessage({name: 'confirmResetHistory', folderId: document.getElementById('folderSelect').value});">Reset Failure History</button>
        </div>
      `;
      await joplin.views.panels.setHtml(panel, `${getPanelStyles()}<div class="main-wrapper">${getHeaderHtml(dropdownHtml)}<div class="results-section">${content}</div></div>`);
    }

    async function renderDomainsView(folderId: string) {
      const dropdownHtml = await getFoldersDropdownHtml(folderId);
      const current = await joplin.settings.value('ignoredDomains');
      const list = current.split(',').map((s: string) => s.trim()).filter(Boolean);
      
      let itemsHtml = `
        <h4 style="margin-bottom: 10px;">Ignored Domains</h4>
        <div class="form-box">
          <label style="font-size: 11px; font-weight: bold; display: block; margin-bottom: 4px;">Add Domain or IP Prefix:</label>
          <input type="text" id="newDomainInput" class="joplin-input" placeholder="e.g. example.com or 192.168." style="margin-bottom: 8px;"/>
          <button class="btn-primary" onclick="const val = document.getElementById('newDomainInput').value.trim(); if(val) webviewApi.postMessage({name: 'addDomainManual', domain: encodeURIComponent(val), folderId: document.getElementById('folderSelect').value});">Add Domain</button>
        </div>
      `;
      if (list.length === 0) {
        itemsHtml += '<p class="sub-text">No ignored domains yet.</p>';
      } else {
        for (const domain of list) {
          itemsHtml += `
            <div class="list-item">
              <span class="list-item-text">${escapeHtml(domain)}</span>
              <button class="btn-remove" onclick="webviewApi.postMessage({name: 'removeDomain', domain: '${encodeURIComponent(domain)}', folderId: document.getElementById('folderSelect').value})">Remove</button>
            </div>
          `;
        }
      }
      await joplin.views.panels.setHtml(panel, `${getPanelStyles()}<div class="main-wrapper">${getHeaderHtml(dropdownHtml)}<div class="results-section">${itemsHtml}</div></div>`);
    }

    async function renderLinksView(folderId: string) {
      const dropdownHtml = await getFoldersDropdownHtml(folderId);
      const current = await joplin.settings.value('ignoredLinksMetadata');
      let list = [];
      try { list = JSON.parse(current); } catch { list = []; }
      
      let itemsHtml = `
        <h4 style="margin-bottom: 10px;">Ignored Links</h4>
        <div class="form-box">
          <label style="font-size: 11px; font-weight: bold; display: block; margin-bottom: 4px;">Add URL to Ignore:</label>
          <input type="text" id="newLinkInput" class="joplin-input" placeholder="https://example.com/page" style="margin-bottom: 8px;"/>
          <button class="btn-primary" onclick="const val = document.getElementById('newLinkInput').value.trim(); if(val) webviewApi.postMessage({name: 'addLinkManual', url: encodeURIComponent(val), folderId: document.getElementById('folderSelect').value});">Add Link</button>
        </div>
      `;
      if (list.length === 0) {
        itemsHtml += '<p class="sub-text">No manually ignored links yet.</p>';
      } else {
        for (const item of list) {
          const safeUrl = encodeURIComponent(item.url);
          const noteLabel = item.noteId ? `<a href="#" onclick="webviewApi.postMessage({name: 'openNote', noteId: '${item.noteId}'})" style="font-weight: bold; font-size: 12px;">📄 ${escapeHtml(item.noteTitle)}</a>` : `<span style="font-weight: bold; font-size: 12px;">${escapeHtml(item.noteTitle)}</span>`;
          itemsHtml += `
            <div class="list-item" style="flex-direction: column; align-items: flex-start;">
              <div style="width: 100%; display: flex; justify-content: space-between; align-items: center; margin-bottom: 4px;">
                ${noteLabel}
                <button class="btn-remove" onclick="webviewApi.postMessage({name: 'removeLink', url: '${safeUrl}', folderId: document.getElementById('folderSelect').value})">Remove</button>
              </div>
              <a href="${escapeHtml(item.url)}" target="_blank" class="sub-text" style="word-break: break-all; text-decoration: none;">${escapeHtml(item.url)}</a>
            </div>
          `;
        }
      }
      await joplin.views.panels.setHtml(panel, `${getPanelStyles()}<div class="main-wrapper">${getHeaderHtml(dropdownHtml)}<div class="results-section">${itemsHtml}</div></div>`);
    }

    // All'avvio mostra i risultati dell'ultima scansione (gia' ordinabili)
    // se ne esiste una salvata, altrimenti il messaggio placeholder.
    try {
      const rawPayload = await joplin.settings.value('lastScanReportData');
      const payload = JSON.parse(rawPayload);
      if (payload && payload.date) {
        await renderScanResultsView('ALL');
      } else {
        await renderInitialUI();
      }
    } catch (e) {
      await renderInitialUI();
    }

    await joplin.commands.register({
      name: 'toggleLinkCheckerPanel',
      label: 'Toggle Link Checker Panel',
      execute: async () => {
        // Chiede a Joplin lo stato reale del pannello
        const isVisible = await joplin.views.panels.visible(panel);
        // Imposta lo stato opposto
        await joplin.views.panels.show(panel, !isVisible);
      },
    });

    await joplin.views.menuItems.create('menuItemToggleLinkChecker', 'toggleLinkCheckerPanel', MenuItemLocation.View);

    function isUrlIgnored(urlString: string, ignoredList: string[]): boolean {
      try {
        const hostname = new URL(urlString).hostname.toLowerCase();
        return ignoredList.some(ignored => {
          if (!ignored) return false;
          // Prefissi di IP privati come "10." o "192.168." (presenti nella
          // lista ignorata di default): terminano con un punto per
          // indicare "hostname che INIZIA con questo prefisso numerico",
          // non un nome di dominio da confrontare per suffisso.
          if (ignored.endsWith('.') && /^[0-9.]+$/.test(ignored)) {
            return hostname.startsWith(ignored);
          }
          // Dominio esatto o suo sottodominio: "example.com" deve
          // corrispondere a "example.com" e "www.example.com", ma NON a
          // "notexample.com" ne' a "example.com.evil.net" ne' a qualsiasi
          // hostname che lo contenga solo come sottostringa a meta' (bug
          // del precedente controllo con .includes()).
          return hostname === ignored || hostname.endsWith('.' + ignored);
        });
      } catch { return false; }
    }

    // --- NUOVA LOGICA DI SCANSIONE RICORSIVA E RISOLUZIONE PATH ---
    async function runScan(targetFolderId: string, includeSubfolders: boolean) {
      cancelRequested = false;
      // Clamp difensivo: la registrazione della setting impone gia' un
      // range 1-20, ma un valore fuori range salvato prima di questo fix
      // (o scritto direttamente nel file di configurazione) potrebbe
      // ancora essere presente. maxFailures <= 0 marcherebbe ogni link
      // come morto al primo fallimento.
      const maxFailures = Math.max(1, Math.min(20, Number(await joplin.settings.value('maxFailures')) || 3));
      
      const ignoredRaw = await joplin.settings.value('ignoredDomains');
      const ignoredList = (ignoredRaw || '').split(',').map((s: string) => s.trim().toLowerCase()).filter((s: string) => s.length > 0);

      const ignoredUrlsRaw = await joplin.settings.value('ignoredUrls');
      const ignoredUrlsList = (ignoredUrlsRaw || '').split(',').map((s: string) => s.trim().toLowerCase()).filter((s: string) => s.length > 0);
      
      const ignoredLinksMetaRaw = await joplin.settings.value('ignoredLinksMetadata');
      let ignoredLinksMeta = [];
      try { ignoredLinksMeta = JSON.parse(ignoredLinksMetaRaw); } catch { ignoredLinksMeta = []; }
      const jsonIgnoredUrls = ignoredLinksMeta.map((i: any) => i.url.toLowerCase());

      const historyRaw = await joplin.settings.value('failureHistory');
      const history: LinkHistory = JSON.parse(historyRaw || '{}');
      const today = new Date().toISOString().split('T')[0];

      // 1. Carica TUTTE le cartelle in memoria (serve sia per la ricorsività che per il path)
      const allFolders: any[] = [];
      let fPage = 1;
      let fHasMore = true;
      while (fHasMore) {
        const res = await joplin.data.get(['folders'], { fields: ['id', 'title', 'parent_id'], page: fPage++ });
        allFolders.push(...res.items);
        fHasMore = res.has_more;
      }
      const folderMap = new Map(allFolders.map(f => [f.id, f]));

      // Mappa folderId -> posizione nell'ordine "sidebar" dei taccuini,
      // usata per l'ordinamento "per taccuino" del report finale.
      const folderOrderMap = buildFolderOrderMap(allFolders);

      // 2. Funzione helper per ottenere il path
      function getFolderPath(folderId: string): string {
        const path: string[] = [];
        let currentId = folderId;
        while (currentId && folderMap.has(currentId)) {
          const folder = folderMap.get(currentId);
          path.unshift(folder.title || 'Untitled');
          currentId = folder.parent_id;
        }
        return path.length > 0 ? path.join(' / ') : 'No Notebook';
      }

      // 3. Determina quali cartelle interrogare
      const validFolderIds = new Set<string>();
      if (targetFolderId !== 'ALL') {
        validFolderIds.add(targetFolderId);
        
        if (includeSubfolders) {
          // Naviga la mappa in memoria per trovare tutti i discendenti
          let addedNew = true;
          while (addedNew) {
            addedNew = false;
            for (const [id, f] of folderMap.entries()) {
              if (!validFolderIds.has(id) && validFolderIds.has(f.parent_id)) {
                validFolderIds.add(id);
                addedNew = true;
              }
            }
          }
        }
      }

      // 4. Preleva le note in base ai folder autorizzati
      let notes: any[] = [];
      if (targetFolderId === 'ALL') {
        let page = 1;
        while (true) {
          const res = await joplin.data.get(['notes'], { fields: ['id', 'title', 'body', 'parent_id', 'user_updated_time', 'updated_time'], page: page++ });
          notes = notes.concat(res.items);
          if (!res.has_more) break;
        }
      } else {
        // Interroga le API cartella per cartella
        for (const fId of validFolderIds) {
          let page = 1;
          while(true) {
            try {
              const res = await joplin.data.get(['folders', fId, 'notes'], { fields: ['id', 'title', 'body', 'parent_id', 'user_updated_time', 'updated_time'], page: page++ });
              notes = notes.concat(res.items);
              if (!res.has_more) break;
            } catch (e) {
              console.warn(`Impossibile leggere la cartella ${fId}`, e);
              break;
            }
          }
        }
      }

      // Esclude le note di report generate dal plugin stesso, altrimenti
      // finirebbero scansionate e produrrebbero un elenco di "falsi positivi".
      // Doppio controllo: lista di ID tracciata (affidabile) + marcatore nel
      // body (copre anche eventuali note spostate/duplicate manualmente).
      let trackedReportIds: string[] = [];
      try {
        trackedReportIds = JSON.parse(await joplin.settings.value('reportNoteIds'));
      } catch (e) { trackedReportIds = []; }
      const trackedReportIdSet = new Set(trackedReportIds);

      notes = notes.filter(n => {
        if (trackedReportIdSet.has(n.id)) return false;
        if (n.body && n.body.trimStart().startsWith(REPORT_NOTE_MARKER)) return false;
        return true;
      });

      // 5. Prepara la coda "piatta" di tutti i link da controllare (nota +
      // url), gia' filtrata dagli ignorati, cosi il conteggio "Links
      // checked X of Y" e' noto fin dall'inizio invece di crescere in modo
      // imprevedibile nota per nota.
      interface CheckTask { note: any; url: string; }
      const tasks: CheckTask[] = [];
      for (const note of notes) {
        const links = extractLinks(note.body || '');
        for (const url of links) {
          if (ignoredUrlsList.includes(url.toLowerCase()) || jsonIgnoredUrls.includes(url.toLowerCase()) || isUrlIgnored(url, ignoredList)) {
            continue;
          }
          tasks.push({ note, url });
        }
      }

      const totalLinksToCheck = tasks.length;
      let totalLinksChecked = 0;
      let totalDeadLinksFound = 0;
      let wasStopped = false;
      const reportItems: ReportItem[] = [];

      // Disegna la "shell" della vista live una sola volta, all'avvio dello
      // scan: da qui in poi, per tutta la durata della scansione, il
      // pannello non viene MAI piu' ridisegnato per intero con setHtml()
      // (niente riscrittura del DOM/CSS centinaia di volte al secondo).
      // Ogni nuovo link morto viene invece aggiunto in coda al contenitore
      // #deadLinksContainer via postMessage + insertAdjacentHTML lato
      // client (vedi script in getPanelStyles), nell'ordine in cui viene
      // trovato: NESSUN ordinamento durante lo scan. L'ordinamento vero e
      // proprio (liveSortBy/liveSortDir) avviene una volta sola, a fine
      // scansione, in renderScanResultsView. Per questo i controlli di
      // ordinamento non vengono mostrati mentre una scansione e' in corso:
      // non ci sarebbe nulla di coerente da (ri)ordinare in tempo reale.
      async function renderLiveScanShell() {
        const dropdownHtml = await getFoldersDropdownHtml(targetFolderId);
        await joplin.views.panels.setHtml(panel, `
          ${getPanelStyles()}
          <div class="main-wrapper">
            ${getHeaderHtml(dropdownHtml, true, 0, 0, totalLinksToCheck)}
            <div class="results-section">
              <div id="deadLinksFoundWrap" class="sub-text" style="margin-bottom: 8px;">Dead links found so far: <b id="deadLinksFoundCounter">0</b></div>
              <div id="deadLinksContainer"></div>
            </div>
          </div>
        `);
      }

      liveScanState = { isScanning: true, checked: 0, total: totalLinksToCheck, deadLinkEntriesHtml: [] };
      await renderLiveScanShell();

      // 6. Coda asincrona con limite di concorrenza: N worker "consumano" i
      // task uno alla volta dallo stesso indice condiviso. Il numero di
      // richieste HTTP contemporaneamente in volo e' quindi al massimo
      // CONCURRENCY_LIMIT, invece di una sola come nella versione seriale:
      // il tempo totale di scansione crolla, dato che la maggior parte del
      // tempo per link e' speso in attesa di rete (I/O), non di CPU.
      const CONCURRENCY_LIMIT = Math.max(1, Math.min(10, await joplin.settings.value('concurrencyLimit') || 5));
      let nextTaskIndex = 0;

      async function worker() {
        while (true) {
          if (cancelRequested) { wasStopped = true; return; }
          const taskIndex = nextTaskIndex++;
          if (taskIndex >= tasks.length) return;

          const { note, url } = tasks[taskIndex];

          const currentFails = history[url] ? history[url].failures : 0;
          const res = await checkLink(url, currentFails, maxFailures);

          // Le righe seguenti (fino al prossimo "await") sono sincrone:
          // in JavaScript un solo "task" gira alla volta tra un await e
          // l'altro, quindi l'incremento dei contatori condivisi e la
          // scrittura nell'array dei risultati sono sicuri anche con piu'
          // worker attivi, senza bisogno di lock espliciti.
          history[url] = { failures: res.failCount, lastChecked: today };
          totalLinksChecked++;
          if (liveScanState) liveScanState.checked = totalLinksChecked;

          if (res.isDead) {
            totalDeadLinksFound++;
            const noteTimestamp = note.user_updated_time || note.updated_time || 0;

            const item: ReportItem = {
              noteId: note.id,
              noteTitle: note.title,
              folderPath: getFolderPath(note.parent_id),
              folderOrder: folderOrderMap.get(note.parent_id) ?? Number.MAX_SAFE_INTEGER,
              noteDate: noteTimestamp ? new Date(noteTimestamp).toISOString() : '',
              status: String(res.status),
              url: res.url,
              waybackUrl: res.waybackUrl || null,
              failCount: res.failCount,
            };
            reportItems.push(item);

            // Nessun postMessage/setHtml qui: la voce viene solo aggiunta
            // allo stato condiviso. Sara' il prossimo poll del webview (vedi
            // handler 'pollScanProgress') a recuperarla e ad appenderla al
            // DOM lato client, nell'ordine di scoperta (non ordinata).
            if (liveScanState) liveScanState.deadLinkEntriesHtml.push(renderDeadLinkEntryHtml(item, `live-${reportItems.length - 1}`));
          }
        }
      }

      const workerCount = Math.min(CONCURRENCY_LIMIT, tasks.length) || 1;
      await Promise.all(Array.from({ length: workerCount }, () => worker()));

      // Segnala fine scansione a un eventuale ultimo poll in corso, poi
      // libera lo stato: da qui in poi il pannello passa alla vista
      // risultati definitiva (renderScanResultsView), niente piu' polling.
      if (liveScanState) liveScanState.isScanning = false;
      liveScanState = null;

      await joplin.settings.setValue('failureHistory', JSON.stringify(history));

      const scanDate = new Date();
      // Etichetta del taccuino scansionato: "All Notebooks (Root)" per una
      // scansione globale, altrimenti il path completo (es. "Lavoro / Progetti").
      const scannedNotebookLabel = targetFolderId === 'ALL' ? 'All Notebooks (Root)' : getFolderPath(targetFolderId);
      await joplin.settings.setValue('lastScanReportData', JSON.stringify({
        date: scanDate.toISOString(),
        items: reportItems,
        notebookLabel: scannedNotebookLabel,
        includeSubfolders: includeSubfolders,
        totalNotes: notes.length,
        totalLinksChecked: totalLinksChecked,
        totalDeadLinksFound: totalDeadLinksFound,
        wasStopped: wasStopped,
      }));

      await renderScanResultsView(targetFolderId);
    }

    // MESSAGES HANDLER
    await joplin.views.panels.onMessage(panel, async (message: any) => {
      if (message.name === 'startScan') {
        // Guardia anti-doppio-scan (vedi commento su scanInProgress).
        if (scanInProgress) return;
        scanInProgress = true;
        try {
          // Passa anche lo stato del checkbox alla funzione
          await runScan(message.folderId, message.includeSubfolders);
        } finally {
          scanInProgress = false;
        }
      } else if (message.name === 'pollScanProgress') {
        // Interrogato periodicamente dal webview durante una scansione live
        // (vedi script in getPanelStyles). 'have' e' quante voci di link
        // morti il client ha gia' ricevuto: si rimandano solo quelle nuove,
        // in ordine di scoperta. Se non c'e' scansione in corso (liveScanState
        // nullo, es. poll residuo dopo la fine dello scan) si risponde con
        // isScanning:false cosi' il client si ferma da solo.
        const have = typeof message.have === 'number' ? message.have : 0;
        if (!liveScanState) {
          return { isScanning: false, checked: 0, total: 0, newEntries: [] };
        }
        return {
          isScanning: liveScanState.isScanning,
          checked: liveScanState.checked,
          total: liveScanState.total,
          newEntries: liveScanState.deadLinkEntriesHtml.slice(have),
        };
      } else if (message.name === 'stopScan') {
        cancelRequested = true;
      } else if (message.name === 'openNote') {
        await joplin.commands.execute('openNote', message.noteId);
      } else if (message.name === 'deleteNote') {
        try { await joplin.data.delete(['notes', message.noteId]); } catch (e) { console.error("Error:", e); }
      } else if (message.name === 'fixInNote') {
        try {
          const noteId = message.noteId;
          const urlString = decodeURIComponent(message.url);
          const note = await joplin.data.get(['notes', noteId], { fields: ['id', 'body'] });
          
          if (note && note.body) {
            let body = note.body;
            const cleanUrl = urlString.replace(/^https?:\/\//i, '');
            const fixedText = cleanUrl.replace(/\.([a-zA-Z0-9])/g, '. $1');
            function escapeRegExp(str: string) { return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
            // Confine di fine URL: dal punto in cui il match termina, prima
            // del prossimo "vero" stop (spazio/apice/fine stringa), puo'
            // esserci solo punteggiatura finale (quella che extractLinks()
            // stessa rimuove: . , ) > ]) - non altri caratteri che
            // proseguirebbero l'URL. Senza questo confine, sistemare un URL
            // che e' prefisso di un altro URL piu' lungo presente altrove
            // nella stessa nota (es. "https://example.com" e, altrove,
            // "https://example.com/pagina") corromperebbe anche quello piu'
            // lungo. Il link markdown [testo](url) e' gia' delimitato dalla
            // parentesi chiusa subito dopo, quindi non ne ha bisogno.
            const urlBoundary = "(?=[.,)\\]>]*(?:[\\s'\"]|$))";
            const mdLinkRegex = new RegExp(`\\[[^\\]]*\\]\\(${escapeRegExp(urlString)}\\)`, 'gi');
            body = body.replace(mdLinkRegex, fixedText);
            body = body.replace(new RegExp(escapeRegExp(urlString) + urlBoundary, 'gi'), fixedText);
            body = body.replace(new RegExp(escapeRegExp(cleanUrl) + urlBoundary, 'gi'), fixedText);
            await joplin.data.put(['notes', noteId], null, { body });
          }
        } catch (e) {}
      } else if (message.name === 'editLink') {
        // Editor di URL in linea: sostituisce direttamente ogni occorrenza
        // del vecchio URL con quello digitato dall'utente nel prompt,
        // sia dentro un link markdown [testo](url) — dove preserva il
        // testo del link — sia dove l'URL compare "nudo" nel corpo nota.
        try {
          const noteId = message.noteId;
          const oldUrlString = decodeURIComponent(message.oldUrl);
          const newUrlString = decodeURIComponent(message.newUrl);
          if (oldUrlString && newUrlString && oldUrlString !== newUrlString) {
            const note = await joplin.data.get(['notes', noteId], { fields: ['id', 'body'] });
            if (note && note.body) {
              let body = note.body;
              function escapeRegExp(str: string) { return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
              // Stesso confine di fine URL descritto in fixInNote qui sopra:
              // evita di corrompere un URL piu' lungo che condivide lo
              // stesso prefisso di quello modificato.
              const urlBoundary = "(?=[.,)\\]>]*(?:[\\s'\"]|$))";
              // Nel link markdown mantiene il testo visibile, sostituendo
              // solo la destinazione tra parentesi tonde.
              const mdLinkRegex = new RegExp(`(\\[[^\\]]*\\]\\()${escapeRegExp(oldUrlString)}(\\))`, 'gi');
              body = body.replace(mdLinkRegex, `$1${newUrlString}$2`);
              // Eventuali occorrenze rimanenti dell'URL "nudo" nel testo.
              body = body.replace(new RegExp(escapeRegExp(oldUrlString) + urlBoundary, 'gi'), newUrlString);
              await joplin.data.put(['notes', noteId], null, { body });
            }
          }
        } catch (e) {}
      } else if (message.name === 'showReset') {
        await renderResetView(message.folderId);
      } else if (message.name === 'showLastScan') {
        await renderScanResultsView(message.folderId);
      } else if (message.name === 'setPanelSort') {
        const sortBy: ReportSortBy = (['note', 'notebook', 'date', 'link'].includes(message.sortBy) ? message.sortBy : 'notebook');
        const sortDir: ReportSortDir = (message.sortDir === 'desc' ? 'desc' : 'asc');
        await setPanelSortPrefs(sortBy, sortDir);
        // I controlli di ordinamento non sono mai visibili mentre una
        // scansione e' in corso (vedi runScan/renderLiveScanShell), quindi
        // questo messaggio arriva solo a scansione conclusa: si puo'
        // ridisegnare direttamente la vista risultati gia' ordinata.
        await renderScanResultsView(message.folderId);
      } else if (message.name === 'showDomains') {
        await renderDomainsView(message.folderId);
      } else if (message.name === 'showLinks') {
        await renderLinksView(message.folderId);
      } else if (message.name === 'openReportDialog') {
        await openReportDialog();
      } else if (message.name === 'saveMaxFailures') {
        const val = parseInt(message.value, 10);
        if (!isNaN(val) && val >= 1 && val <= 20) {
          await joplin.settings.setValue('maxFailures', val);
          await renderResetView(message.folderId, '<p style="color: var(--joplin-color-correct, #2E7D32); font-weight: bold;">Threshold updated successfully!</p>');
        } else {
          await renderResetView(message.folderId, '<p style="color: var(--joplin-color-error, #C62828); font-weight: bold;">Please enter a value between 1 and 20.</p>');
        }
      } else if (message.name === 'confirmResetHistory') {
        await joplin.settings.setValue('failureHistory', '{}');
        await renderResetView(message.folderId, '<p style="color: var(--joplin-color-correct, #2E7D32); font-weight: bold;">Failure history cleared successfully!</p>');
      } else if (message.name === 'addDomainManual') {
        const domain = decodeURIComponent(message.domain);
        const current = await joplin.settings.value('ignoredDomains');
        const list = current.split(',').map((s: string) => s.trim()).filter(Boolean);
        if (!list.includes(domain)) {
          list.push(domain);
          await joplin.settings.setValue('ignoredDomains', list.join(', '));
        }
        await renderDomainsView(message.folderId);
      } else if (message.name === 'addLinkManual') {
        const urlString = decodeURIComponent(message.url);
        const current = await joplin.settings.value('ignoredLinksMetadata');
        let list = [];
        try { list = JSON.parse(current); } catch { list = []; }
        if (!list.find((item: any) => item.url === urlString)) {
          list.push({ url: urlString, noteId: '', noteTitle: 'Manual Entry' });
          await joplin.settings.setValue('ignoredLinksMetadata', JSON.stringify(list));
        }
        await renderLinksView(message.folderId);
      } else if (message.name === 'ignoreDomain') {
        try {
          const urlString = decodeURIComponent(message.url);
          const hostname = new URL(urlString).hostname;
          const current = await joplin.settings.value('ignoredDomains');
          const list = current.split(',').map((s: string) => s.trim()).filter(Boolean);
          if (!list.includes(hostname)) {
            list.push(hostname);
            await joplin.settings.setValue('ignoredDomains', list.join(', '));
          }
        } catch (e) {}
      } else if (message.name === 'ignoreUrl') {
        const urlString = decodeURIComponent(message.url);
        const noteId = message.noteId;
        const noteTitle = decodeURIComponent(message.noteTitle);
        const current = await joplin.settings.value('ignoredLinksMetadata');
        let list = [];
        try { list = JSON.parse(current); } catch { list = []; }
        if (!list.find((item: any) => item.url === urlString)) {
          list.push({ url: urlString, noteId, noteTitle });
          await joplin.settings.setValue('ignoredLinksMetadata', JSON.stringify(list));
        }
      } else if (message.name === 'removeDomain') {
        const domainToRemove = decodeURIComponent(message.domain);
        const current = await joplin.settings.value('ignoredDomains');
        let list = current.split(',').map((s: string) => s.trim()).filter(Boolean);
        list = list.filter((d: string) => d !== domainToRemove);
        await joplin.settings.setValue('ignoredDomains', list.join(', '));
        await renderDomainsView(message.folderId);
      } else if (message.name === 'removeLink') {
        const urlToRemove = decodeURIComponent(message.url);
        const current = await joplin.settings.value('ignoredLinksMetadata');
        let list = [];
        try { list = JSON.parse(current); } catch { list = []; }
        list = list.filter((item: any) => item.url !== urlToRemove);
        await joplin.settings.setValue('ignoredLinksMetadata', JSON.stringify(list));
        await renderLinksView(message.folderId);
      }
    });

  },
});