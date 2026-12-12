/* =========================================================================
   MARGINALIA — Local-First PWA E-Reader (PDF, EPUB, FB2, TXT) + Google Docs
   ========================================================================= */

(() => {
  'use strict';

  // Configure PDF.js worker
  if (window.pdfjsLib) {
    window.pdfjsLib.GlobalWorkerOptions.workerSrc =
      'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
  }

  // Register Service Worker for offline PWA support
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    });
  }

  // ==================== INDEXEDDB ====================
  const DB_NAME = 'MarginaliaDB';
  const DB_VERSION = 1;

  const dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains('books')) {
        db.createObjectStore('books', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('bookmarks')) {
        const bm = db.createObjectStore('bookmarks', { keyPath: 'id' });
        bm.createIndex('bookId', 'bookId', { unique: false });
      }
      if (!db.objectStoreNames.contains('notes')) {
        const nt = db.createObjectStore('notes', { keyPath: 'id' });
        nt.createIndex('status', 'status', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

  async function dbReq(storeName, mode, fn) {
    const db = await dbPromise;
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, mode);
      const store = tx.objectStore(storeName);
      const req = fn(store);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  const DB = {
    getAll: (store) => dbReq(store, 'readonly', (s) => s.getAll()),
    get: (store, id) => dbReq(store, 'readonly', (s) => s.get(id)),
    put: (store, val) => dbReq(store, 'readwrite', (s) => s.put(val)),
    delete: (store, id) => dbReq(store, 'readwrite', (s) => s.delete(id)),
  };

  // ==================== LOCAL SETTINGS ====================
  const LS_KEYS = {
    scriptUrl: 'marginalia_script_url',
    secretKey: 'marginalia_secret_key',
    fontSize: 'marginalia_font_size',
    align: 'marginalia_align',
    pdfZoom: 'marginalia_pdf_zoom',
    lastBookId: 'marginalia_last_book_id',
  };

  const isWideScreen = () => window.innerWidth >= 860;

  const settings = {
    scriptUrl: localStorage.getItem(LS_KEYS.scriptUrl) || '',
    secretKey: localStorage.getItem(LS_KEYS.secretKey) || '',
    fontSize: clamp(parseInt(localStorage.getItem(LS_KEYS.fontSize) || (isWideScreen() ? '15' : '14'), 10), 12, 24),
    align: localStorage.getItem(LS_KEYS.align) || 'left',
    pdfZoom: clamp(parseFloat(localStorage.getItem(LS_KEYS.pdfZoom) || '1'), 0.8, 1.8),
  };

  // ==================== APP STATE ====================
  const state = {
    view: 'library',
    books: [],
    bookmarks: [],
    notes: [],
    libraryFilter: 'all',
    libraryQuery: '',
    selectedBookId: null,
    activeBook: null,
    savedTab: 'bookmarks',
    drawerOpen: false,
    drawerTab: 'toc',
    typoOpen: false,
    editingBookId: null,
    lastSelection: null, // { text, sourceDetail, bookId, ts }
    isSyncingQueue: false,

    // Active engine handles
    pdf: {
      doc: null,
      pageNum: 1,
      totalPages: 0,
      spreadPages: [1],
      renderSeq: 0,
      textCache: new Map(),
    },
    epub: {
      book: null,
      rendition: null,
      tocFlat: [],
      currentCfi: null,
      currentChapter: '',
      currentPercent: 0,
      locationsReady: false,
    },
    flow: {
      chapters: [], // { title, idx }
      paragraphs: [], // { idx, text, chapter }
      spreadIndex: 0,
      totalSpreads: 1,
      totalCols: 1,
      stepWidth: 0,
      isWide: true,
      anchorPidx: 0,
    },
  };

  // ==================== DOM REFS ====================
  const $ = (id) => document.getElementById(id);

  const dom = {
    shell: $('app-shell'),
    views: {
      library: $('view-library'),
      reader: $('view-reader'),
      bookmarks: $('view-bookmarks'),
      settings: $('view-settings'),
    },
    // Library
    fileInput: $('file-input'),
    librarySearch: $('library-search'),
    formatFilters: $('format-filters'),
    libraryCount: $('library-count'),
    booksGrid: $('books-grid'),
    libraryEmpty: $('library-empty'),
    dropOverlay: $('drop-overlay'),
    inspectorPlaceholder: $('inspector-placeholder'),
    inspectorDocStatus: $('inspector-doc-status'),
    inspectorContent: $('inspector-content'),
    inspCover: $('insp-cover'),
    inspFormat: $('insp-format'),
    inspTitle: $('insp-title'),
    inspAuthor: $('insp-author'),
    inspCitation: $('insp-citation'),
    inspProgress: $('insp-progress'),
    inspSize: $('insp-size'),
    inspAdded: $('insp-added'),
    inspOpenBtn: $('insp-open-btn'),
    inspEditBtn: $('insp-edit-btn'),
    inspDeleteBtn: $('insp-delete-btn'),
    // Reader
    readerEmpty: $('reader-empty'),
    readerGoLibrary: $('reader-go-library'),
    readerContainer: $('reader-container'),
    readerBackBtn: $('reader-back-btn'),
    readerBookTitle: $('reader-book-title'),
    readerCitationLabel: $('reader-citation-label'),
    readerEditCitationBtn: $('reader-edit-citation-btn'),
    readerLoading: $('reader-loading'),
    spreadFrame: $('spread-frame'),
    stagePrevBtn: $('stage-prev-btn'),
    stageNextBtn: $('stage-next-btn'),
    pdfStage: $('pdf-stage'),
    pdfSpread: $('pdf-spread'),
    epubStage: $('epub-stage'),
    epubViewer: $('epub-viewer'),
    epubSpineLine: $('epub-spine-line'),
    flowStage: $('flow-stage'),
    flowClip: $('flow-clip'),
    flowContent: $('flow-content'),
    flowSpineLine: $('flow-spine-line'),
    flowNumLeft: $('flow-num-left'),
    flowNumRight: $('flow-num-right'),
    // Reader Tools
    toolTocBtn: $('tool-toc-btn'),
    toolSearchBtn: $('tool-search-btn'),
    toolBookmarkBtn: $('tool-bookmark-btn'),
    toolCoverBtn: $('tool-cover-btn'),
    toolTypoBtn: $('tool-typo-btn'),
    mobTypoBtn: $('mob-typo-btn'),
    mobSearchBtn: $('mob-search-btn'),
    mobTocBtn: $('mob-toc-btn'),
    mobBookmarkBtn: $('mob-bookmark-btn'),
    // Popover & Drawer
    typoPopover: $('typo-popover'),
    typoCloseBtn: $('typo-close-btn'),
    typoReflowControls: $('typo-reflow-controls'),
    typoPdfControls: $('typo-pdf-controls'),
    fontDecBtn: $('font-dec-btn'),
    fontIncBtn: $('font-inc-btn'),
    fontSizeVal: $('font-size-val'),
    alignLeftBtn: $('align-left-btn'),
    alignJustifyBtn: $('align-justify-btn'),
    pdfZoomDec: $('pdf-zoom-dec'),
    pdfZoomInc: $('pdf-zoom-inc'),
    pdfZoomVal: $('pdf-zoom-val'),
    pdfCoverCheckbox: $('pdf-cover-checkbox'),
    readerDrawer: $('reader-drawer'),
    drawerCloseBtn: $('drawer-close-btn'),
    drawerPaneToc: $('drawer-pane-toc'),
    drawerPaneSearch: $('drawer-pane-search'),
    tocList: $('toc-list'),
    bookSearchForm: $('book-search-form'),
    bookSearchInput: $('book-search-input'),
    bookSearchStatus: $('book-search-status'),
    bookSearchResults: $('book-search-results'),
    // Bottom bar
    barPrevBtn: $('bar-prev-btn'),
    barNextBtn: $('bar-next-btn'),
    barLocation: $('bar-location'),
    progressSlider: $('reader-progress-slider'),
    openNoteBtn: $('open-note-btn'),
    barQueueBadge: $('bar-queue-badge'),
    sidebarQueueBadge: $('sidebar-queue-badge'),
    // Saved view
    savedTabs: $('saved-tabs'),
    savedBookmarksPane: $('saved-bookmarks-pane'),
    savedNotesPane: $('saved-notes-pane'),
    bookmarksList: $('bookmarks-list'),
    notesLogList: $('notes-log-list'),
    syncQueueTopBtn: $('sync-queue-top-btn'),
    syncQueueCount: $('sync-queue-count'),
    // Settings
    settingsForm: $('settings-form'),
    settingScriptUrl: $('setting-script-url'),
    settingSecretKey: $('setting-secret-key'),
    toggleSecretBtn: $('toggle-secret-btn'),
    testConnectionBtn: $('test-connection-btn'),
    sendTestNoteBtn: $('send-test-note-btn'),
    settingsTestStatus: $('settings-test-status'),
    queueStatusText: $('queue-status-text'),
    settingsSyncBtn: $('settings-sync-btn'),
    settingsFontSize: $('settings-font-size'),
    settingsBooksCount: $('settings-books-count'),
    // Modals
    modalNote: $('modal-note'),
    modalNoteClose: $('modal-note-close'),
    modalNoteCancel: $('modal-note-cancel'),
    modalNoteSubmit: $('modal-note-submit'),
    noteForm: $('note-form'),
    noteUnconfiguredWarn: $('note-unconfigured-warn'),
    noteGotoSettings: $('note-goto-settings'),
    noteQuote: $('note-quote'),
    noteComment: $('note-comment'),
    noteSource: $('note-source'),
    notePreviewText: $('note-preview-text'),
    modalCitation: $('modal-citation'),
    modalCitationClose: $('modal-citation-close'),
    modalCitationCancel: $('modal-citation-cancel'),
    citationForm: $('citation-form'),
    editBookTitle: $('edit-book-title'),
    editBookAuthor: $('edit-book-author'),
    editBookCitation: $('edit-book-citation'),
    toastContainer: $('toast-container'),
  };

  // ==================== UTILITIES ====================
  function clamp(v, min, max) {
    return Math.max(min, Math.min(max, Number.isFinite(v) ? v : min));
  }

  function uid() {
    return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function formatBytes(bytes) {
    if (!bytes) return '—';
    if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + ' КБ';
    return (bytes / (1024 * 1024)).toFixed(1) + ' МБ';
  }

  function formatDate(ts) {
    if (!ts) return '—';
    return new Date(ts).toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric' });
  }

  function cleanFilename(name) {
    return name.replace(/\.[^.]+$/, '').replace(/[_]+/g, ' ').trim();
  }

  function toast(msg, type = '') {
    const el = document.createElement('div');
    el.className = 'toast' + (type ? ' ' + type : '');
    el.textContent = msg;
    dom.toastContainer.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transition = 'opacity 0.2s ease';
      setTimeout(() => el.remove(), 220);
    }, 3200);
  }

  function padPage(n) {
    return n < 10 ? '0' + n : String(n);
  }

  function applyRootTypography() {
    document.documentElement.style.setProperty('--reader-font-size', settings.fontSize + 'px');
    document.documentElement.style.setProperty('--reader-align', settings.align);
    dom.fontSizeVal.textContent = settings.fontSize + ' px';
    dom.settingsFontSize.textContent = settings.fontSize + ' px';
    dom.alignLeftBtn.classList.toggle('active', settings.align === 'left');
    dom.alignJustifyBtn.classList.toggle('active', settings.align === 'justify');
    dom.pdfZoomVal.textContent = Math.round(settings.pdfZoom * 100) + '%';
  }

  // ==================== NAVIGATION & VIEWS ====================
  function setView(viewName) {
    state.view = viewName;
    Object.entries(dom.views).forEach(([name, el]) => {
      el.classList.toggle('active', name === viewName);
    });
    document.querySelectorAll('[data-view]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.view === viewName);
    });
    dom.shell.classList.toggle('in-reader', viewName === 'reader' && !!state.activeBook);

    if (viewName === 'library') {
      closeDrawer();
      closeTypoPopover();
      renderLibrary();
    } else if (viewName === 'reader') {
      if (!state.activeBook) {
        dom.readerEmpty.classList.remove('hidden');
        dom.readerContainer.classList.add('hidden');
      } else {
        dom.readerEmpty.classList.add('hidden');
        dom.readerContainer.classList.remove('hidden');
        // Re-layout flow/epub after container becomes visible
        requestAnimationFrame(() => {
          if (state.activeBook.format === 'fb2' || state.activeBook.format === 'txt') {
            layoutFlowEngine(true);
          } else if (state.activeBook.format === 'epub' && state.epub.rendition) {
            state.epub.rendition.resize();
          } else if (state.activeBook.format === 'pdf' && state.pdf.doc) {
            renderPdfSpread();
          }
        });
      }
    } else if (viewName === 'bookmarks') {
      renderSavedView();
    } else if (viewName === 'settings') {
      renderSettingsView();
    }
  }

  // ==================== LIBRARY & FILE IMPORT ====================
  async function loadAllData() {
    state.books = (await DB.getAll('books')).sort((a, b) => (b.lastOpenedAt || b.addedAt) - (a.lastOpenedAt || a.addedAt));
    state.bookmarks = (await DB.getAll('bookmarks')).sort((a, b) => b.createdAt - a.createdAt);
    state.notes = (await DB.getAll('notes')).sort((a, b) => b.createdAt - a.createdAt);
    updateQueueBadges();
    renderLibrary();
  }

  function decodeTextBuffer(buf, forceEncoding = null) {
    const bytes = new Uint8Array(buf);
    if (forceEncoding) {
      try {
        return new TextDecoder(forceEncoding).decode(bytes);
      } catch (_) {}
    }
    // Check XML declaration encoding if present in first 250 bytes
    const headAscii = new TextDecoder('ascii', { fatal: false }).decode(bytes.slice(0, 250));
    const encMatch = headAscii.match(/encoding\s*=\s*["']([^"']+)["']/i);
    if (encMatch) {
      const enc = encMatch[1].toLowerCase();
      try {
        return new TextDecoder(enc).decode(bytes);
      } catch (_) {}
    }
    // Try strict UTF-8 first, fallback to windows-1251 (common for RU txt/fb2)
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch (_) {
      try {
        return new TextDecoder('windows-1251').decode(bytes);
      } catch (__) {
        return new TextDecoder('utf-8').decode(bytes);
      }
    }
  }

  async function extractPdfMeta(arrayBuffer, fallbackTitle) {
    let title = fallbackTitle;
    let author = '';
    let coverDataUrl = '';
    let totalPages = 0;
    try {
      const pdf = await window.pdfjsLib.getDocument({ data: arrayBuffer.slice(0) }).promise;
      totalPages = pdf.numPages;
      const meta = await pdf.getMetadata().catch(() => null);
      if (meta && meta.info) {
        if (meta.info.Title && meta.info.Title.trim().length > 1) title = meta.info.Title.trim();
        if (meta.info.Author && meta.info.Author.trim()) author = meta.info.Author.trim();
      }
      // Render small cover thumbnail of page 1
      const page = await pdf.getPage(1);
      const vp1 = page.getViewport({ scale: 1 });
      const scale = Math.min(280 / vp1.width, 380 / vp1.height);
      const vp = page.getViewport({ scale });
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.floor(vp.width));
      canvas.height = Math.max(1, Math.floor(vp.height));
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      coverDataUrl = canvas.toDataURL('image/jpeg', 0.78);
      await pdf.destroy();
    } catch (err) {
      console.warn('PDF meta extraction warning:', err);
    }
    return { title, author, coverDataUrl, totalPages };
  }

  async function extractEpubMeta(arrayBuffer, fallbackTitle) {
    let title = fallbackTitle;
    let author = '';
    let coverDataUrl = '';
    try {
      const book = window.ePub(arrayBuffer.slice(0));
      await book.ready;
      const meta = await book.loaded.metadata;
      if (meta.title && meta.title.trim()) title = meta.title.trim();
      if (meta.creator && meta.creator.trim()) author = meta.creator.trim();
      const coverUrl = await book.coverUrl().catch(() => null);
      if (coverUrl) {
        const blob = await fetch(coverUrl).then((r) => r.blob());
        coverDataUrl = await new Promise((resolve) => {
          const fr = new FileReader();
          fr.onload = () => resolve(fr.result);
          fr.onerror = () => resolve('');
          fr.readAsDataURL(blob);
        });
      }
      book.destroy();
    } catch (err) {
      console.warn('EPUB meta extraction warning:', err);
    }
    return { title, author, coverDataUrl };
  }

  function extractFb2Meta(arrayBuffer, fallbackTitle) {
    let title = fallbackTitle;
    let author = '';
    let coverDataUrl = '';
    try {
      const text = decodeTextBuffer(arrayBuffer);
      const doc = new DOMParser().parseFromString(text, 'application/xml');
      const titleInfo = doc.querySelector('title-info');
      if (titleInfo) {
        const bt = titleInfo.querySelector('book-title');
        if (bt && bt.textContent.trim()) title = bt.textContent.trim();
        const authors = Array.from(titleInfo.querySelectorAll('author')).map((a) => {
          const fn = a.querySelector('first-name')?.textContent?.trim() || '';
          const ln = a.querySelector('last-name')?.textContent?.trim() || '';
          return [fn, ln].filter(Boolean).join(' ');
        }).filter(Boolean);
        if (authors.length) author = authors.join(', ');

        const covImg = titleInfo.querySelector('coverpage image');
        if (covImg) {
          const href = covImg.getAttribute('l:href') || covImg.getAttribute('xlink:href') || covImg.getAttribute('href') || '';
          const binId = href.replace(/^#/, '');
          if (binId) {
            const bins = doc.getElementsByTagName('binary');
            for (const b of bins) {
              if (b.getAttribute('id') === binId) {
                const mime = b.getAttribute('content-type') || 'image/jpeg';
                const b64 = (b.textContent || '').replace(/\s+/g, '');
                if (b64) coverDataUrl = `data:${mime};base64,${b64}`;
                break;
              }
            }
          }
        }
      }
    } catch (err) {
      console.warn('FB2 meta extraction warning:', err);
    }
    return { title, author, coverDataUrl };
  }

  async function importFiles(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    let added = 0;
    for (const file of files) {
      const ext = (file.name.split('.').pop() || '').toLowerCase();
      if (!['pdf', 'epub', 'fb2', 'txt'].includes(ext)) {
        toast(`Формат .${ext} не поддерживается`, 'warn');
        continue;
      }
      toast(`Добавляю «${file.name}»...`);
      const buf = await file.arrayBuffer();
      const fallbackTitle = cleanFilename(file.name);
      let meta = { title: fallbackTitle, author: '', coverDataUrl: '', totalPages: 0 };

      if (ext === 'pdf') meta = await extractPdfMeta(buf, fallbackTitle);
      else if (ext === 'epub') meta = await extractEpubMeta(buf, fallbackTitle);
      else if (ext === 'fb2') meta = extractFb2Meta(buf, fallbackTitle);

      const bookObj = {
        id: uid(),
        title: meta.title || fallbackTitle,
        citationTitle: meta.title || fallbackTitle,
        author: meta.author || '',
        format: ext,
        size: file.size,
        addedAt: Date.now(),
        lastOpenedAt: Date.now(),
        coverDataUrl: meta.coverDataUrl || '',
        separateCover: true,
        progress: {
          percent: 0,
          label: ext === 'pdf' && meta.totalPages ? `1 / ${meta.totalPages}` : '0%',
          pageNum: 1,
          cfi: null,
          pidx: 0,
        },
        arrayBuffer: buf,
      };

      await DB.put('books', bookObj);
      state.books.unshift(bookObj);
      state.selectedBookId = bookObj.id;
      added++;
    }

    if (added > 0) {
      renderLibrary();
      toast(added === 1 ? 'Книга добавлена на полку' : `Добавлено книг: ${added}`, 'ok');
    }
  }

  function renderCoverMarkup(book) {
    if (book.coverDataUrl) {
      return `<img src="${book.coverDataUrl}" alt="${escapeHtml(book.title)}" loading="lazy" />`;
    }
    return `
      <div class="book-cover-typo fmt-${book.format}">
        <div class="book-cover-typo-bar"></div>
        <div class="book-cover-typo-title">${escapeHtml(book.title)}</div>
        <div class="book-cover-typo-fmt">${escapeHtml(book.author || book.format.toUpperCase())}</div>
      </div>
    `;
  }

  function renderLibrary() {
    const q = state.libraryQuery.trim().toLowerCase();
    const filtered = state.books.filter((b) => {
      if (state.libraryFilter !== 'all' && b.format !== state.libraryFilter) return false;
      if (q && !(b.title.toLowerCase().includes(q) || (b.author || '').toLowerCase().includes(q) || (b.citationTitle || '').toLowerCase().includes(q))) {
        return false;
      }
      return true;
    });

    dom.libraryCount.textContent = `${filtered.length} ${pluralFiles(filtered.length)}`;
    dom.settingsBooksCount.textContent = String(state.books.length);

    if (state.books.length === 0) {
      dom.booksGrid.innerHTML = '';
      dom.libraryEmpty.classList.remove('hidden');
    } else {
      dom.libraryEmpty.classList.add('hidden');
      dom.booksGrid.innerHTML = filtered
        .map((book) => {
          const isSel = book.id === state.selectedBookId;
          const progText = book.progress?.label || '0%';
          return `
            <article class="book-card ${isSel ? 'selected' : ''}" data-book-id="${book.id}">
              <div class="book-cover-wrap">
                ${renderCoverMarkup(book)}
                <span class="format-badge-corner">${book.format}</span>
              </div>
              <div class="book-card-info">
                <div class="book-card-title" title="${escapeHtml(book.title)}">${escapeHtml(book.title)}</div>
                <div class="book-card-author">${escapeHtml(book.author || 'Автор не указан')}</div>
                <div class="book-card-footer">
                  <span>${escapeHtml(progText)}</span>
                  <div class="book-card-mob-actions">
                    <button class="mini-action" data-edit-book="${book.id}" title="Имя для цитат">✎</button>
                    <button class="mini-action" data-del-book="${book.id}" title="Удалить">×</button>
                  </div>
                </div>
              </div>
            </article>
          `;
        })
        .join('');
    }

    renderInspector();
  }

  function pluralFiles(n) {
    const mod10 = n % 10;
    const mod100 = n % 100;
    if (mod10 === 1 && mod100 !== 11) return 'книга';
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return 'книги';
    return 'книг';
  }

  function renderInspector() {
    const configured = Boolean(settings.scriptUrl && settings.secretKey);
    dom.inspectorDocStatus.innerHTML = configured
      ? 'Google Документ: <strong>подключён</strong>'
      : 'Google Документ: <strong>не настроен</strong> — укажи ссылку и ключ в разделе «Настр.»';

    const book = state.books.find((b) => b.id === state.selectedBookId);
    if (!book) {
      dom.inspectorPlaceholder.classList.remove('hidden');
      dom.inspectorContent.classList.add('hidden');
      return;
    }

    dom.inspectorPlaceholder.classList.add('hidden');
    dom.inspectorContent.classList.remove('hidden');
    dom.inspCover.innerHTML = renderCoverMarkup(book);
    dom.inspFormat.textContent = book.format.toUpperCase();
    dom.inspTitle.textContent = book.title;
    dom.inspAuthor.textContent = book.author || 'Автор не указан';
    dom.inspCitation.textContent = book.citationTitle || book.title;
    dom.inspProgress.textContent = book.progress?.label || '0%';
    dom.inspSize.textContent = formatBytes(book.size);
    dom.inspAdded.textContent = formatDate(book.addedAt);
  }

  async function deleteBook(bookId) {
    const book = state.books.find((b) => b.id === bookId);
    if (!book) return;
    if (!confirm(`Удалить «${book.title}» с полки? Отправленные заметки в Google Документе останутся.`)) return;

    await DB.delete('books', bookId);
    // Remove associated bookmarks
    const bms = state.bookmarks.filter((bm) => bm.bookId === bookId);
    for (const bm of bms) await DB.delete('bookmarks', bm.id);
    state.bookmarks = state.bookmarks.filter((bm) => bm.bookId !== bookId);
    state.books = state.books.filter((b) => b.id !== bookId);

    if (state.selectedBookId === bookId) state.selectedBookId = null;
    if (state.activeBook && state.activeBook.id === bookId) {
      await cleanupActiveEngines();
      state.activeBook = null;
    }
    renderLibrary();
    toast('Книга удалена с полки');
  }

  // ==================== OPENING & CLEANUP OF READER ====================
  async function cleanupActiveEngines() {
    state.pdf.renderSeq++;
    if (state.pdf.doc) {
      try { await state.pdf.doc.destroy(); } catch (_) {}
      state.pdf.doc = null;
      state.pdf.textCache.clear();
    }
    if (state.epub.book) {
      try { state.epub.book.destroy(); } catch (_) {}
      state.epub.book = null;
      state.epub.rendition = null;
    }
    dom.pdfSpread.innerHTML = '';
    dom.epubViewer.innerHTML = '';
    dom.flowContent.innerHTML = '';
    dom.tocList.innerHTML = '';
    dom.bookSearchResults.innerHTML = '';
    dom.bookSearchStatus.textContent = '';
    state.lastSelection = null;
  }

  async function openBook(bookId, jumpLocator = null) {
    const book = await DB.get('books', bookId);
    if (!book) {
      toast('Не удалось открыть файл', 'warn');
      return;
    }
    await cleanupActiveEngines();

    book.lastOpenedAt = Date.now();
    await DB.put('books', book);
    const idx = state.books.findIndex((b) => b.id === book.id);
    if (idx !== -1) state.books[idx] = book;
    localStorage.setItem(LS_KEYS.lastBookId, book.id);

    state.activeBook = book;
    state.selectedBookId = book.id;

    // Header UI
    dom.readerBookTitle.textContent = book.title;
    dom.readerCitationLabel.textContent = book.citationTitle || book.title;

    // Show appropriate stage & controls
    dom.pdfStage.classList.toggle('hidden', book.format !== 'pdf');
    dom.epubStage.classList.toggle('hidden', book.format !== 'epub');
    dom.flowStage.classList.toggle('hidden', !(book.format === 'fb2' || book.format === 'txt'));

    dom.toolCoverBtn.classList.toggle('hidden', book.format !== 'pdf');
    dom.typoReflowControls.classList.toggle('hidden', book.format === 'pdf');
    dom.typoPdfControls.classList.toggle('hidden', book.format !== 'pdf');

    dom.pdfCoverCheckbox.checked = book.separateCover !== false;
    dom.toolCoverBtn.classList.toggle('active-teal', book.separateCover !== false);

    setView('reader');
    dom.readerLoading.classList.remove('hidden');
    closeDrawer();
    closeTypoPopover();

    try {
      if (book.format === 'pdf') {
        await initPdfReader(book, jumpLocator);
      } else if (book.format === 'epub') {
        await initEpubReader(book, jumpLocator);
      } else if (book.format === 'fb2' || book.format === 'txt') {
        await initFlowReader(book, jumpLocator);
      }
      updateBookmarkButtonState();
    } catch (err) {
      console.error(err);
      toast('Ошибка при открытии файла: ' + (err.message || err), 'warn');
    } finally {
      dom.readerLoading.classList.add('hidden');
    }
  }

  async function saveBookProgress(progressObj) {
    if (!state.activeBook) return;
    state.activeBook.progress = { ...state.activeBook.progress, ...progressObj };
    const idx = state.books.findIndex((b) => b.id === state.activeBook.id);
    if (idx !== -1) state.books[idx].progress = state.activeBook.progress;
    await DB.put('books', state.activeBook);
  }

  // ==================== PDF ENGINE ====================
  function getPdfSpreadPages(pageNum, totalPages, isWide, separateCover) {
    const p = clamp(pageNum, 1, totalPages);
    if (!isWide || totalPages <= 1) return [p];
    if (separateCover) {
      if (p === 1) return [1];
      const left = p % 2 === 0 ? p : p - 1;
      const right = left + 1 <= totalPages ? left + 1 : null;
      return right ? [left, right] : [left];
    } else {
      const left = p % 2 === 1 ? p : p - 1;
      const right = left + 1 <= totalPages ? left + 1 : null;
      return right ? [left, right] : [left];
    }
  }

  async function initPdfReader(book, jumpLocator) {
    const pdf = await window.pdfjsLib.getDocument({ data: book.arrayBuffer.slice(0) }).promise;
    state.pdf.doc = pdf;
    state.pdf.totalPages = pdf.numPages;
    state.pdf.textCache.clear();
    const startPage = jumpLocator?.pageNum || book.progress?.pageNum || 1;
    state.pdf.pageNum = clamp(startPage, 1, pdf.numPages);

    dom.progressSlider.min = '1';
    dom.progressSlider.max = String(pdf.numPages);
    dom.progressSlider.value = String(state.pdf.pageNum);

    await loadPdfOutline(pdf);
    await renderPdfSpread();
  }

  async function loadPdfOutline(pdf) {
    const outline = await pdf.getOutline().catch(() => null);
    if (!outline || !outline.length) {
      dom.tocList.innerHTML = '<li class="muted-text" style="padding:8px">В этом PDF нет оглавления.</li>';
      return;
    }

    const items = [];
    async function walk(nodes, depth) {
      for (const n of nodes) {
        let pageIndex = null;
        try {
          let dest = n.dest;
          if (typeof dest === 'string') dest = await pdf.getDestination(dest);
          if (Array.isArray(dest) && dest[0]) {
            pageIndex = await pdf.getPageIndex(dest[0]);
          }
        } catch (_) {}
        items.push({ title: n.title || 'Раздел', pageNum: pageIndex !== null ? pageIndex + 1 : null, depth });
        if (n.items && n.items.length) await walk(n.items, depth + 1);
      }
    }
    await walk(outline, 0);

    dom.tocList.innerHTML = items
      .map((it) => {
        const subClass = it.depth > 0 ? 'sub' : '';
        const pLabel = it.pageNum ? ` <span style="color:var(--muted)">(${it.pageNum})</span>` : '';
        return `<li><button class="toc-item-btn ${subClass}" data-pdf-page="${it.pageNum || ''}">${escapeHtml(it.title)}${pLabel}</button></li>`;
      })
      .join('');
  }

  async function renderPdfSpread() {
    if (!state.pdf.doc || !state.activeBook) return;
    const seq = ++state.pdf.renderSeq;
    const pdf = state.pdf.doc;
    const wide = isWideScreen();
    const sepCover = state.activeBook.separateCover !== false;
    const pages = getPdfSpreadPages(state.pdf.pageNum, pdf.numPages, wide, sepCover);
    state.pdf.spreadPages = pages;
    state.pdf.pageNum = pages[0];

    dom.pdfSpread.innerHTML = '';
    dom.pdfSpread.classList.toggle('is-double', pages.length === 2);

    const stageRect = dom.pdfStage.getBoundingClientRect();
    const availH = Math.max(240, stageRect.height - 54);
    const slotCount = pages.length;
    const availW = Math.max(220, (stageRect.width / slotCount) - 32);
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);

    for (const pNum of pages) {
      if (seq !== state.pdf.renderSeq) return;
      const page = await pdf.getPage(pNum);
      if (seq !== state.pdf.renderSeq) return;

      const vp1 = page.getViewport({ scale: 1 });
      const fitScale = Math.min(availW / vp1.width, availH / vp1.height) * settings.pdfZoom;
      const viewport = page.getViewport({ scale: fitScale });

      const slot = document.createElement('div');
      slot.className = 'pdf-page-slot';
      slot.dataset.pageNum = String(pNum);

      const wrap = document.createElement('div');
      wrap.className = 'pdf-canvas-wrap';
      wrap.style.width = Math.floor(viewport.width) + 'px';
      wrap.style.height = Math.floor(viewport.height) + 'px';

      const canvas = document.createElement('canvas');
      canvas.width = Math.floor(viewport.width * dpr);
      canvas.height = Math.floor(viewport.height * dpr);
      canvas.style.width = Math.floor(viewport.width) + 'px';
      canvas.style.height = Math.floor(viewport.height) + 'px';

      const textLayer = document.createElement('div');
      textLayer.className = 'textLayer';
      textLayer.style.width = Math.floor(viewport.width) + 'px';
      textLayer.style.height = Math.floor(viewport.height) + 'px';
      textLayer.style.setProperty('--scale-factor', String(viewport.scale));

      const numLabel = document.createElement('div');
      numLabel.className = 'pdf-page-num';
      numLabel.textContent = padPage(pNum);

      wrap.appendChild(canvas);
      wrap.appendChild(textLayer);
      slot.appendChild(wrap);
      slot.appendChild(numLabel);
      dom.pdfSpread.appendChild(slot);

      const ctx = canvas.getContext('2d');
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      await page.render({ canvasContext: ctx, viewport }).promise;
      if (seq !== state.pdf.renderSeq) return;

      const textContent = await page.getTextContent();
      if (seq !== state.pdf.renderSeq) return;
      await window.pdfjsLib.renderTextLayer({
        textContentSource: textContent,
        container: textLayer,
        viewport,
        textDivs: [],
      }).promise;
    }

    if (seq !== state.pdf.renderSeq) return;
    dom.pdfStage.scrollTop = 0;

    const locLabel = pages.length === 2
      ? `стр. ${pages[0]}–${pages[1]} / ${pdf.numPages}`
      : `стр. ${pages[0]} / ${pdf.numPages}`;
    dom.barLocation.textContent = locLabel;
    dom.progressSlider.value = String(pages[0]);

    const pct = Math.round((pages[pages.length - 1] / pdf.numPages) * 100);
    await saveBookProgress({
      pageNum: pages[0],
      percent: pct,
      label: `стр. ${pages[0]} / ${pdf.numPages}`,
    });
    updateBookmarkButtonState();
  }

  function pdfNext() {
    if (!state.pdf.doc) return;
    const lastVisible = state.pdf.spreadPages[state.pdf.spreadPages.length - 1] || state.pdf.pageNum;
    if (lastVisible < state.pdf.totalPages) {
      state.pdf.pageNum = lastVisible + 1;
      renderPdfSpread();
    }
  }

  function pdfPrev() {
    if (!state.pdf.doc) return;
    const firstVisible = state.pdf.spreadPages[0] || state.pdf.pageNum;
    if (firstVisible > 1) {
      state.pdf.pageNum = firstVisible - 1;
      renderPdfSpread();
    }
  }

  async function searchPdf(query) {
    const pdf = state.pdf.doc;
    if (!pdf) return;
    const q = query.trim().toLowerCase();
    dom.bookSearchResults.innerHTML = '';
    if (!q) return;

    const matches = [];
    for (let p = 1; p <= pdf.numPages; p++) {
      dom.bookSearchStatus.textContent = `Поиск... стр. ${p} из ${pdf.numPages}`;
      let fullText = state.pdf.textCache.get(p);
      if (fullText === undefined) {
        const page = await pdf.getPage(p);
        const tc = await page.getTextContent();
        fullText = tc.items.map((it) => it.str).join(' ');
        state.pdf.textCache.set(p, fullText);
      }
      const lower = fullText.toLowerCase();
      let idx = lower.indexOf(q);
      while (idx !== -1 && matches.length < 80) {
        const start = Math.max(0, idx - 45);
        const end = Math.min(fullText.length, idx + q.length + 65);
        matches.push({
          pageNum: p,
          snippet: fullText.slice(start, end),
          matchWord: fullText.slice(idx, idx + q.length),
        });
        idx = lower.indexOf(q, idx + q.length);
      }
      if (matches.length >= 80) break;
    }

    dom.bookSearchStatus.textContent = matches.length
      ? `Найдено совпадений: ${matches.length}`
      : 'Ничего не найдено.';

    dom.bookSearchResults.innerHTML = matches
      .map((m) => `
        <li>
          <button class="search-result-btn" data-pdf-page="${m.pageNum}">
            <span class="search-result-loc">Страница ${m.pageNum}</span>
            <span class="search-result-snippet">${highlightSnippet(m.snippet, query)}</span>
          </button>
        </li>
      `)
      .join('');
  }

  // ==================== EPUB ENGINE ====================
  async function initEpubReader(book, jumpLocator) {
    const epubBook = window.ePub(book.arrayBuffer.slice(0));
    state.epub.book = epubBook;
    state.epub.locationsReady = false;
    state.epub.tocFlat = [];

    const wide = isWideScreen();
    dom.epubSpineLine.classList.toggle('hidden', !wide);

    const rendition = epubBook.renderTo(dom.epubViewer, {
      width: '100%',
      height: '100%',
      flow: 'paginated',
      spread: wide ? 'always' : 'none',
    });
    state.epub.rendition = rendition;

    // Inject IBM Plex Mono + theme inside every iframe
    rendition.hooks.content.register((contents) => {
      const doc = contents.document;
      if (doc && doc.head && !doc.getElementById('marginalia-font-link')) {
        const link = doc.createElement('link');
        link.id = 'marginalia-font-link';
        link.rel = 'stylesheet';
        link.href = 'https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:ital,wght@0,400;0,500;0,600;0,700;1,400&display=swap';
        doc.head.appendChild(link);
      }

      // Track text selection inside iframe (crucial for Android & desktop)
      doc.addEventListener('selectionchange', () => {
        const sel = contents.window.getSelection();
        const txt = sel ? sel.toString().trim() : '';
        if (txt) {
          state.lastSelection = {
            text: txt,
            sourceDetail: state.epub.currentChapter || '',
            bookId: state.activeBook?.id,
            ts: Date.now(),
          };
        }
      });

      // Keyboard navigation inside iframe
      doc.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowRight' || e.key === 'PageDown') {
          e.preventDefault();
          epubNext();
        } else if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
          e.preventDefault();
          epubPrev();
        }
      });

      // Touch swipe inside iframe
      attachSwipeHandlers(doc, epubNext, epubPrev);
    });

    applyEpubTheme();

    rendition.on('selected', (cfiRange, contents) => {
      const sel = contents.window.getSelection();
      const txt = sel ? sel.toString().trim() : '';
      if (txt) {
        state.lastSelection = {
          text: txt,
          sourceDetail: state.epub.currentChapter || '',
          bookId: state.activeBook?.id,
          ts: Date.now(),
        };
      }
    });

    rendition.on('relocated', async (location) => {
      if (!location || !location.start) return;
      state.epub.currentCfi = location.start.cfi;
      const href = (location.start.href || '').split('#')[0];
      const tocMatch = state.epub.tocFlat.find((t) => (t.href || '').split('#')[0] === href);
      if (tocMatch) state.epub.currentChapter = tocMatch.label;

      let pct = 0;
      if (state.epub.locationsReady && epubBook.locations.total > 0) {
        pct = Math.round(epubBook.locations.percentageFromCfi(location.start.cfi) * 100);
      } else if (location.start.percentage) {
        pct = Math.round(location.start.percentage * 100);
      }
      state.epub.currentPercent = pct;
      dom.progressSlider.min = '0';
      dom.progressSlider.max = '100';
      dom.progressSlider.value = String(pct);

      const chShort = state.epub.currentChapter ? truncate(state.epub.currentChapter, 24) + ' · ' : '';
      dom.barLocation.textContent = `${chShort}${pct}%`;

      await saveBookProgress({
        cfi: location.start.cfi,
        percent: pct,
        label: `${pct}%`,
      });
      updateBookmarkButtonState();
    });

    // Load TOC
    const nav = await epubBook.loaded.navigation;
    const flat = [];
    function flattenToc(items, depth) {
      for (const item of items || []) {
        flat.push({ label: (item.label || '').trim(), href: item.href, depth });
        if (item.subitems && item.subitems.length) flattenToc(item.subitems, depth + 1);
      }
    }
    flattenToc(nav.toc, 0);
    state.epub.tocFlat = flat;

    if (!flat.length) {
      dom.tocList.innerHTML = '<li class="muted-text" style="padding:8px">Оглавление отсутствует.</li>';
    } else {
      dom.tocList.innerHTML = flat
        .map((it) => `<li><button class="toc-item-btn ${it.depth > 0 ? 'sub' : ''}" data-epub-href="${escapeHtml(it.href)}">${escapeHtml(it.label)}</button></li>`)
        .join('');
    }

    const startTarget = jumpLocator?.cfi || book.progress?.cfi || undefined;
    await rendition.display(startTarget);

    // Generate locations asynchronously for smooth progress slider
    epubBook.ready.then(() => epubBook.locations.generate(1200)).then(() => {
      state.epub.locationsReady = true;
    }).catch(() => {});
  }

  function applyEpubTheme() {
    const r = state.epub.rendition;
    if (!r) return;
    r.themes.default({
      'html, body': {
        'font-family': "'IBM Plex Mono', monospace !important",
        'background': '#F5F2EB !important',
        'color': '#1B1B19 !important',
        'line-height': '1.65 !important',
        'text-align': `${settings.align} !important`,
      },
      'p, div, span, li, blockquote': {
        'font-family': "'IBM Plex Mono', monospace !important",
        'color': '#1B1B19 !important',
        'line-height': '1.65 !important',
        'text-align': `${settings.align} !important`,
      },
      'a': {
        'color': '#1B1B19 !important',
      },
      '::selection': {
        'background': 'rgba(107, 196, 171, 0.48) !important',
      },
    });
    r.themes.fontSize(settings.fontSize + 'px');
  }

  function epubNext() {
    if (state.epub.rendition) state.epub.rendition.next();
  }

  function epubPrev() {
    if (state.epub.rendition) state.epub.rendition.prev();
  }

  async function searchEpub(query) {
    const book = state.epub.book;
    if (!book) return;
    const q = query.trim();
    dom.bookSearchResults.innerHTML = '';
    if (!q) return;

    dom.bookSearchStatus.textContent = 'Поиск по главам...';
    const results = [];
    const items = book.spine.spineItems || [];

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      try {
        await item.load(book.load.bind(book));
        const found = await item.find(q);
        for (const f of found) {
          results.push({ cfi: f.cfi, excerpt: f.excerpt, sectionIdx: i + 1 });
          if (results.length >= 80) break;
        }
        item.unload();
      } catch (_) {}
      if (results.length >= 80) break;
    }

    dom.bookSearchStatus.textContent = results.length
      ? `Найдено совпадений: ${results.length}`
      : 'Ничего не найдено.';

    dom.bookSearchResults.innerHTML = results
      .map((r) => `
        <li>
          <button class="search-result-btn" data-epub-cfi="${escapeHtml(r.cfi)}">
            <span class="search-result-loc">Раздел ${r.sectionIdx}</span>
            <span class="search-result-snippet">${highlightSnippet(r.excerpt, q)}</span>
          </button>
        </li>
      `)
      .join('');
  }

  // ==================== FB2 & TXT PAGINATED ENGINE ====================
  function parseFb2ToHtml(arrayBuffer) {
    const xmlStr = decodeTextBuffer(arrayBuffer);
    const doc = new DOMParser().parseFromString(xmlStr, 'application/xml');

    // Collect binary images
    const binaries = new Map();
    for (const bin of doc.getElementsByTagName('binary')) {
      const id = bin.getAttribute('id');
      const mime = bin.getAttribute('content-type') || 'image/jpeg';
      if (id) binaries.set(id, `data:${mime};base64,${(bin.textContent || '').replace(/\s+/g, '')}`);
    }

    const chapters = [];
    const paragraphs = [];
    let htmlParts = [];
    let pidx = 0;
    let currentChapter = '';

    function inlineToHtml(node) {
      if (node.nodeType === Node.TEXT_NODE) return escapeHtml(node.textContent);
      if (node.nodeType !== Node.ELEMENT_NODE) return '';
      const tag = node.localName.toLowerCase();
      const inner = Array.from(node.childNodes).map(inlineToHtml).join('');
      if (tag === 'emphasis') return `<em>${inner}</em>`;
      if (tag === 'strong') return `<strong>${inner}</strong>`;
      if (tag === 'strikethrough') return `<del>${inner}</del>`;
      if (tag === 'sup') return `<sup>${inner}</sup>`;
      if (tag === 'sub') return `<sub>${inner}</sub>`;
      if (tag === 'a') return `<span>${inner}</span>`;
      return inner;
    }

    function walkNode(el, depth = 0) {
      const tag = el.localName.toLowerCase();
      if (tag === 'section') {
        const directTitle = Array.from(el.children).find((c) => c.localName.toLowerCase() === 'title');
        if (directTitle) {
          const titleText = directTitle.textContent.replace(/\s+/g, ' ').trim();
          if (titleText) {
            currentChapter = titleText;
            const chIdx = chapters.length;
            chapters.push({ title: titleText, pidx, depth });
            htmlParts.push(`<h2 data-pidx="${pidx}" data-chidx="${chIdx}" data-chapter="${escapeHtml(currentChapter)}">${escapeHtml(titleText)}</h2>`);
            paragraphs.push({ idx: pidx, text: titleText, chapter: currentChapter });
            pidx++;
          }
        }
        for (const child of el.children) {
          if (child !== directTitle) walkNode(child, depth + 1);
        }
      } else if (tag === 'p' || tag === 'v') {
        const plain = el.textContent.replace(/\s+/g, ' ').trim();
        if (plain) {
          htmlParts.push(`<p data-pidx="${pidx}" data-chapter="${escapeHtml(currentChapter)}">${inlineToHtml(el)}</p>`);
          paragraphs.push({ idx: pidx, text: plain, chapter: currentChapter });
          pidx++;
        }
      } else if (tag === 'subtitle') {
        const plain = el.textContent.replace(/\s+/g, ' ').trim();
        if (plain) {
          htmlParts.push(`<h3 data-pidx="${pidx}" data-chapter="${escapeHtml(currentChapter)}">${escapeHtml(plain)}</h3>`);
          paragraphs.push({ idx: pidx, text: plain, chapter: currentChapter });
          pidx++;
        }
      } else if (tag === 'epigraph' || tag === 'cite' || tag === 'poem' || tag === 'stanza') {
        const innerPs = Array.from(el.querySelectorAll('p, v'));
        if (innerPs.length) {
          const quoteHtml = innerPs.map((p) => `<p data-pidx="${pidx++}" data-chapter="${escapeHtml(currentChapter)}">${inlineToHtml(p)}</p>`).join('');
          innerPs.forEach((p, i) => {
            paragraphs.push({ idx: pidx - innerPs.length + i, text: p.textContent.trim(), chapter: currentChapter });
          });
          htmlParts.push(`<blockquote class="fb2-${tag}">${quoteHtml}</blockquote>`);
        }
      } else if (tag === 'image') {
        const href = el.getAttribute('l:href') || el.getAttribute('xlink:href') || el.getAttribute('href') || '';
        const src = binaries.get(href.replace(/^#/, ''));
        if (src) htmlParts.push(`<img src="${src}" alt="" data-pidx="${pidx++}" />`);
      } else {
        for (const child of el.children) walkNode(child, depth);
      }
    }

    const bodies = Array.from(doc.getElementsByTagName('body'));
    const mainBody = bodies.find((b) => !b.getAttribute('name')) || bodies[0];
    if (mainBody) {
      for (const child of mainBody.children) walkNode(child, 0);
    }

    if (!htmlParts.length) {
      const fallbackText = (doc.documentElement?.textContent || '').trim();
      return parseTxtToHtml(new TextEncoder().encode(fallbackText).buffer);
    }

    return { html: htmlParts.join('\n'), chapters, paragraphs };
  }

  function parseTxtToHtml(arrayBuffer) {
    const raw = decodeTextBuffer(arrayBuffer).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const lines = raw.split('\n');
    const chapters = [];
    const paragraphs = [];
    const htmlParts = [];
    let pidx = 0;
    let currentChapter = '';

    const chapterRegex = /^(глава|часть|раздел|chapter|part|section|#+)\s+.{1,90}$/i;

    let buffer = [];
    function flushBuffer() {
      if (!buffer.length) return;
      const text = buffer.join(' ').replace(/\s+/g, ' ').trim();
      buffer = [];
      if (!text) return;
      if (text.length <= 100 && chapterRegex.test(text)) {
        const cleanTitle = text.replace(/^#+\s*/, '');
        currentChapter = cleanTitle;
        const chIdx = chapters.length;
        chapters.push({ title: cleanTitle, pidx, depth: 0 });
        htmlParts.push(`<h2 data-pidx="${pidx}" data-chidx="${chIdx}" data-chapter="${escapeHtml(currentChapter)}">${escapeHtml(cleanTitle)}</h2>`);
      } else {
        htmlParts.push(`<p data-pidx="${pidx}" data-chapter="${escapeHtml(currentChapter)}">${escapeHtml(text)}</p>`);
      }
      paragraphs.push({ idx: pidx, text, chapter: currentChapter });
      pidx++;
    }

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) {
        flushBuffer();
      } else if (trimmed.length <= 100 && chapterRegex.test(trimmed)) {
        flushBuffer();
        buffer.push(trimmed);
        flushBuffer();
      } else {
        buffer.push(trimmed);
      }
    }
    flushBuffer();

    return { html: htmlParts.join('\n'), chapters, paragraphs };
  }

  async function initFlowReader(book, jumpLocator) {
    const parsed = book.format === 'fb2'
      ? parseFb2ToHtml(book.arrayBuffer)
      : parseTxtToHtml(book.arrayBuffer);

    state.flow.chapters = parsed.chapters;
    state.flow.paragraphs = parsed.paragraphs;
    state.flow.anchorPidx = jumpLocator?.pidx ?? book.progress?.pidx ?? 0;

    dom.flowContent.innerHTML = parsed.html;

    if (!parsed.chapters.length) {
      dom.tocList.innerHTML = '<li class="muted-text" style="padding:8px">Главы не обнаружены.</li>';
    } else {
      dom.tocList.innerHTML = parsed.chapters
        .map((c) => `<li><button class="toc-item-btn ${c.depth > 0 ? 'sub' : ''}" data-flow-pidx="${c.pidx}">${escapeHtml(c.title)}</button></li>`)
        .join('');
    }

    layoutFlowEngine(true);
  }

  function layoutFlowEngine(keepAnchor = true) {
    if (!state.activeBook || !(state.activeBook.format === 'fb2' || state.activeBook.format === 'txt')) return;

    const stageW = Math.floor(dom.flowStage.clientWidth);
    if (stageW < 100) return;

    const wide = isWideScreen();
    state.flow.isWide = wide;
    dom.flowSpineLine.classList.toggle('hidden', !wide);

    // Exact integer-pixel column math -> zero horizontal drift across hundreds of pages
    const W = stageW - (stageW % 2);
    const G = wide ? 64 : 32;
    const clipW = W - G;
    const colW = wide ? (W - 2 * G) / 2 : clipW;

    dom.flowClip.style.width = clipW + 'px';
    dom.flowContent.style.columnWidth = colW + 'px';
    dom.flowContent.style.columnGap = G + 'px';
    dom.flowContent.style.width = clipW + 'px';
    dom.flowContent.style.transition = 'none';
    dom.flowContent.style.transform = 'translateX(0px)';

    // Force reflow to measure real scrollWidth
    const scrollW = dom.flowContent.scrollWidth;
    const colStride = colW + G;
    const totalCols = Math.max(1, Math.round((scrollW + G) / colStride));
    const totalSpreads = wide ? Math.ceil(totalCols / 2) : totalCols;

    state.flow.stepWidth = W;
    state.flow.totalCols = totalCols;
    state.flow.totalSpreads = totalSpreads;

    if (keepAnchor) {
      const targetEl = dom.flowContent.querySelector(`[data-pidx="${state.flow.anchorPidx}"]`);
      if (targetEl) {
        state.flow.spreadIndex = clamp(Math.floor(targetEl.offsetLeft / W), 0, totalSpreads - 1);
      } else {
        state.flow.spreadIndex = clamp(state.flow.spreadIndex, 0, totalSpreads - 1);
      }
    } else {
      state.flow.spreadIndex = clamp(state.flow.spreadIndex, 0, totalSpreads - 1);
    }

    dom.progressSlider.min = '0';
    dom.progressSlider.max = String(Math.max(0, totalSpreads - 1));

    goToFlowSpread(state.flow.spreadIndex, false);
    requestAnimationFrame(() => {
      dom.flowContent.style.transition = 'transform 0.16s ease-out';
    });
  }

  function getFirstVisibleFlowParagraph() {
    const startX = state.flow.spreadIndex * state.flow.stepWidth;
    const els = dom.flowContent.querySelectorAll('[data-pidx]');
    for (const el of els) {
      if (el.offsetLeft + el.offsetWidth > startX + 4) {
        return {
          pidx: parseInt(el.dataset.pidx, 10) || 0,
          chapter: el.dataset.chapter || '',
        };
      }
    }
    return { pidx: 0, chapter: '' };
  }

  async function goToFlowSpread(index, animate = true) {
    const idx = clamp(index, 0, Math.max(0, state.flow.totalSpreads - 1));
    state.flow.spreadIndex = idx;
    if (!animate) dom.flowContent.style.transition = 'none';
    dom.flowContent.style.transform = `translateX(${-idx * state.flow.stepWidth}px)`;

    const leftPage = state.flow.isWide ? idx * 2 + 1 : idx + 1;
    const rightPage = state.flow.isWide && leftPage + 1 <= state.flow.totalCols ? leftPage + 1 : null;

    if (state.flow.isWide) {
      dom.flowNumLeft.textContent = padPage(leftPage);
      dom.flowNumRight.textContent = rightPage ? padPage(rightPage) : '';
      dom.barLocation.textContent = rightPage
        ? `${leftPage}–${rightPage} / ${state.flow.totalCols}`
        : `${leftPage} / ${state.flow.totalCols}`;
    } else {
      dom.flowNumLeft.textContent = `${leftPage} / ${state.flow.totalCols}`;
      dom.flowNumRight.textContent = '';
      dom.barLocation.textContent = `${leftPage} / ${state.flow.totalCols}`;
    }

    dom.progressSlider.value = String(idx);
    const vis = getFirstVisibleFlowParagraph();
    state.flow.anchorPidx = vis.pidx;

    const pct = Math.round(((rightPage || leftPage) / state.flow.totalCols) * 100);
    await saveBookProgress({
      pidx: vis.pidx,
      percent: pct,
      label: `${pct}%`,
    });
    updateBookmarkButtonState();
  }

  function jumpToFlowParagraph(pidx, flash = false) {
    const el = dom.flowContent.querySelector(`[data-pidx="${pidx}"]`);
    if (!el || !state.flow.stepWidth) return;
    state.flow.anchorPidx = pidx;
    const spreadIdx = Math.floor(el.offsetLeft / state.flow.stepWidth);
    goToFlowSpread(spreadIdx, true);
    if (flash) {
      el.classList.add('search-flash');
      setTimeout(() => el.classList.remove('search-flash'), 1800);
    }
  }

  function flowNext() {
    if (state.flow.spreadIndex < state.flow.totalSpreads - 1) {
      goToFlowSpread(state.flow.spreadIndex + 1, true);
    }
  }

  function flowPrev() {
    if (state.flow.spreadIndex > 0) {
      goToFlowSpread(state.flow.spreadIndex - 1, true);
    }
  }

  function searchFlow(query) {
    const q = query.trim().toLowerCase();
    dom.bookSearchResults.innerHTML = '';
    if (!q) return;

    const matches = [];
    for (const p of state.flow.paragraphs) {
      const idx = p.text.toLowerCase().indexOf(q);
      if (idx !== -1) {
        const start = Math.max(0, idx - 45);
        const end = Math.min(p.text.length, idx + q.length + 70);
        matches.push({
          pidx: p.idx,
          chapter: p.chapter || 'Текст',
          snippet: p.text.slice(start, end),
        });
        if (matches.length >= 80) break;
      }
    }

    dom.bookSearchStatus.textContent = matches.length
      ? `Найдено совпадений: ${matches.length}`
      : 'Ничего не найдено.';

    dom.bookSearchResults.innerHTML = matches
      .map((m) => `
        <li>
          <button class="search-result-btn" data-flow-pidx="${m.pidx}">
            <span class="search-result-loc">${escapeHtml(truncate(m.chapter, 38))}</span>
            <span class="search-result-snippet">${highlightSnippet(m.snippet, query)}</span>
          </button>
        </li>
      `)
      .join('');
  }

  function highlightSnippet(snippet, query) {
    const safe = escapeHtml(snippet);
    const qSafe = escapeHtml(query.trim()).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!qSafe) return safe;
    return safe.replace(new RegExp(`(${qSafe})`, 'gi'), '<mark>$1</mark>');
  }

  function truncate(str, maxLen) {
    if (!str || str.length <= maxLen) return str || '';
    return str.slice(0, maxLen - 1).trim() + '…';
  }

  // ==================== UNIFIED NAVIGATION ====================
  function readerNext() {
    if (!state.activeBook) return;
    if (state.activeBook.format === 'pdf') pdfNext();
    else if (state.activeBook.format === 'epub') epubNext();
    else flowNext();
  }

  function readerPrev() {
    if (!state.activeBook) return;
    if (state.activeBook.format === 'pdf') pdfPrev();
    else if (state.activeBook.format === 'epub') epubPrev();
    else flowPrev();
  }

  // ==================== SELECTION & CITATION DETECTION ====================
  function captureLiveSelection() {
    if (!state.activeBook || state.view !== 'reader') return null;

    if (state.activeBook.format === 'epub') {
      // Check iframe selection directly if accessible
      const iframe = dom.epubViewer.querySelector('iframe');
      if (iframe && iframe.contentWindow) {
        try {
          const txt = iframe.contentWindow.getSelection()?.toString().trim() || '';
          if (txt) {
            return { text: txt, sourceDetail: state.epub.currentChapter || '' };
          }
        } catch (_) {}
      }
    } else {
      const sel = window.getSelection();
      const txt = sel ? sel.toString().trim() : '';
      if (txt && sel.anchorNode) {
        const el = sel.anchorNode.nodeType === Node.ELEMENT_NODE ? sel.anchorNode : sel.anchorNode.parentElement;
        if (el && dom.spreadFrame.contains(el)) {
          if (state.activeBook.format === 'pdf') {
            const pageSlot = el.closest('[data-page-num]');
            const pNum = pageSlot ? pageSlot.dataset.pageNum : String(state.pdf.pageNum);
            return { text: txt, sourceDetail: `стр. ${pNum}` };
          } else {
            const pEl = el.closest('[data-chapter]');
            const ch = pEl ? pEl.dataset.chapter : '';
            return { text: txt, sourceDetail: ch };
          }
        }
      }
    }

    // Fallback to recently cached selection (vital for Android where tapping a button clears selection)
    if (
      state.lastSelection &&
      state.lastSelection.bookId === state.activeBook.id &&
      Date.now() - state.lastSelection.ts < 20000
    ) {
      return { text: state.lastSelection.text, sourceDetail: state.lastSelection.sourceDetail };
    }
    return null;
  }

  document.addEventListener('selectionchange', () => {
    if (!state.activeBook || state.view !== 'reader') return;
    if (state.activeBook.format === 'epub') return;
    const sel = window.getSelection();
    const txt = sel ? sel.toString().trim() : '';
    if (!txt || !sel.anchorNode) return;
    const el = sel.anchorNode.nodeType === Node.ELEMENT_NODE ? sel.anchorNode : sel.anchorNode.parentElement;
    if (!el || !dom.spreadFrame.contains(el)) return;

    let sourceDetail = '';
    if (state.activeBook.format === 'pdf') {
      const slot = el.closest('[data-page-num]');
      sourceDetail = `стр. ${slot ? slot.dataset.pageNum : state.pdf.pageNum}`;
    } else {
      const pEl = el.closest('[data-chapter]');
      sourceDetail = pEl ? pEl.dataset.chapter : '';
    }
    state.lastSelection = {
      text: txt,
      sourceDetail,
      bookId: state.activeBook.id,
      ts: Date.now(),
    };
  });

  function buildDefaultSourceString(sourceDetail) {
    const book = state.activeBook;
    if (!book) return '';
    const baseName = (book.citationTitle || book.title || '').trim();
    if (sourceDetail) return `${baseName}, ${sourceDetail}`;

    if (book.format === 'pdf') {
      const pages = state.pdf.spreadPages;
      const pStr = pages.length === 2 ? `стр. ${pages[0]}–${pages[1]}` : `стр. ${pages[0]}`;
      return `${baseName}, ${pStr}`;
    }
    if (book.format === 'epub') {
      return state.epub.currentChapter ? `${baseName}, ${state.epub.currentChapter}` : baseName;
    }
    const vis = getFirstVisibleFlowParagraph();
    if (vis.chapter) return `${baseName}, ${vis.chapter}`;
    const pageNum = state.flow.isWide ? state.flow.spreadIndex * 2 + 1 : state.flow.spreadIndex + 1;
    return `${baseName}, стр. ${pageNum}`;
  }

  // ==================== NOTES MODAL & GOOGLE DOCS SYNC ====================
  function openNoteModal() {
    if (!state.activeBook) return;
    const captured = captureLiveSelection();
    state.lastSelection = null;

    dom.noteQuote.value = captured ? captured.text.replace(/\s+/g, ' ').trim() : '';
    dom.noteComment.value = '';
    dom.noteSource.value = buildDefaultSourceString(captured ? captured.sourceDetail : '');

    const configured = Boolean(settings.scriptUrl && settings.secretKey);
    dom.noteUnconfiguredWarn.classList.toggle('hidden', configured);

    updateNotePreview();
    dom.modalNote.classList.remove('hidden');
    if (dom.noteQuote.value) dom.noteComment.focus();
    else dom.noteQuote.focus();
  }

  function closeNoteModal() {
    dom.modalNote.classList.add('hidden');
  }

  function formatNotePreview(quote, comment, source) {
    let out = '';
    if (quote) out += `«${quote}»`;
    if (quote && comment) out += ' – ';
    if (comment) out += comment;
    if (source) out += (out ? ' ' : '') + `(${source})`;
    return out || '—';
  }

  function updateNotePreview() {
    const q = dom.noteQuote.value.trim();
    const c = dom.noteComment.value.trim();
    const s = dom.noteSource.value.trim();
    dom.notePreviewText.textContent = formatNotePreview(q, c, s);
  }

  async function postNoteToAppsScript(note) {
    if (!settings.scriptUrl || !settings.secretKey) {
      throw new Error('NOT_CONFIGURED');
    }
    if (!navigator.onLine) {
      throw new Error('OFFLINE');
    }

    // Use text/plain to avoid CORS preflight with Google Apps Script Web App
    const res = await fetch(settings.scriptUrl.trim(), {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({
        secret: settings.secretKey,
        quote: note.quote,
        comment: note.comment,
        source: note.source,
      }),
    });

    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const text = await res.text();
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch (_) {
      throw new Error('Некорректный ответ скрипта (проверь права доступа: «Все»)');
    }
    if (parsed.status !== 'ok') {
      throw new Error(parsed.message || 'Ошибка скрипта');
    }
    return true;
  }

  async function submitNote(e) {
    e.preventDefault();
    const quote = dom.noteQuote.value.trim();
    const comment = dom.noteComment.value.trim();
    const source = dom.noteSource.value.trim();

    if (!quote && !comment) {
      toast('Добавь цитату или комментарий', 'warn');
      return;
    }

    const note = {
      id: uid(),
      bookId: state.activeBook?.id || '',
      bookTitle: state.activeBook?.title || '',
      quote,
      comment,
      source,
      createdAt: Date.now(),
      status: 'queued',
      error: '',
    };

    dom.modalNoteSubmit.disabled = true;
    dom.modalNoteSubmit.textContent = 'Отправка...';

    try {
      await postNoteToAppsScript(note);
      note.status = 'sent';
      await DB.put('notes', note);
      state.notes.unshift(note);
      closeNoteModal();
      toast('Заметка добавлена в Google Документ', 'ok');
    } catch (err) {
      note.status = 'queued';
      note.error = err.message === 'NOT_CONFIGURED'
        ? 'Не заданы URL или пароль'
        : err.message === 'OFFLINE'
          ? 'Нет интернета'
          : err.message;
      await DB.put('notes', note);
      state.notes.unshift(note);
      closeNoteModal();
      if (err.message === 'OFFLINE') {
        toast('Нет сети — заметка сохранена в очередь', 'warn');
      } else if (err.message === 'NOT_CONFIGURED') {
        toast('Сохранено в очередь — настрой ссылку в «Настр.»', 'warn');
      } else {
        toast(`В очереди (${note.error})`, 'warn');
      }
    } finally {
      dom.modalNoteSubmit.disabled = false;
      dom.modalNoteSubmit.textContent = 'Отправить в документ';
      updateQueueBadges();
    }
  }

  async function syncOfflineQueue(showEmptyToast = false) {
    if (state.isSyncingQueue) return;
    const queued = state.notes.filter((n) => n.status === 'queued').reverse();
    if (!queued.length) {
      if (showEmptyToast) toast('Очередь пуста — всё уже отправлено');
      return;
    }
    if (!settings.scriptUrl || !settings.secretKey) {
      toast('Сначала укажи URL и секретный ключ в Настройках', 'warn');
      return;
    }
    if (!navigator.onLine) {
      toast('Нет подключения к интернету', 'warn');
      return;
    }

    state.isSyncingQueue = true;
    let sentCount = 0;
    for (const note of queued) {
      try {
        await postNoteToAppsScript(note);
        note.status = 'sent';
        note.error = '';
        await DB.put('notes', note);
        sentCount++;
      } catch (err) {
        note.error = err.message;
        await DB.put('notes', note);
        break;
      }
    }
    state.isSyncingQueue = false;
    updateQueueBadges();
    if (state.view === 'bookmarks') renderSavedView();
    if (state.view === 'settings') renderSettingsView();

    if (sentCount > 0) {
      toast(`Отправлено из очереди: ${sentCount}`, 'ok');
    } else {
      toast('Не удалось отправить очередь — проверь настройки', 'warn');
    }
  }

  function updateQueueBadges() {
    const qCount = state.notes.filter((n) => n.status === 'queued').length;
    [dom.barQueueBadge, dom.sidebarQueueBadge].forEach((b) => {
      b.textContent = String(qCount);
      b.classList.toggle('hidden', qCount === 0);
    });
    dom.syncQueueCount.textContent = String(qCount);
    dom.syncQueueTopBtn.classList.toggle('hidden', qCount === 0);
  }

  window.addEventListener('online', () => {
    const hasQueued = state.notes.some((n) => n.status === 'queued');
    if (hasQueued && settings.scriptUrl && settings.secretKey) {
      syncOfflineQueue(false);
    }
  });

  // ==================== BOOKMARKS ====================
  function getCurrentBookmarkDescriptor() {
    const book = state.activeBook;
    if (!book) return null;
    if (book.format === 'pdf') {
      const p = state.pdf.pageNum;
      return { key: `pdf:${p}`, label: `Страница ${p}`, locator: { pageNum: p } };
    }
    if (book.format === 'epub') {
      const cfi = state.epub.currentCfi;
      if (!cfi) return null;
      const ch = state.epub.currentChapter ? `${state.epub.currentChapter} · ` : '';
      return { key: `epub:${cfi}`, label: `${ch}${state.epub.currentPercent}%`, locator: { cfi } };
    }
    const vis = getFirstVisibleFlowParagraph();
    const pageNum = state.flow.isWide ? state.flow.spreadIndex * 2 + 1 : state.flow.spreadIndex + 1;
    const ch = vis.chapter ? `${vis.chapter} · ` : '';
    return { key: `flow:${vis.pidx}`, label: `${ch}стр. ${pageNum}`, locator: { pidx: vis.pidx } };
  }

  function findBookmarkAtCurrentLocation() {
    if (!state.activeBook) return null;
    const desc = getCurrentBookmarkDescriptor();
    if (!desc) return null;
    return state.bookmarks.find((b) => b.bookId === state.activeBook.id && b.key === desc.key) || null;
  }

  function updateBookmarkButtonState() {
    const active = Boolean(findBookmarkAtCurrentLocation());
    dom.toolBookmarkBtn.classList.toggle('active-orange', active);
    dom.mobBookmarkBtn.classList.toggle('active-orange', active);
  }

  async function toggleBookmark() {
    if (!state.activeBook) return;
    const existing = findBookmarkAtCurrentLocation();
    if (existing) {
      await DB.delete('bookmarks', existing.id);
      state.bookmarks = state.bookmarks.filter((b) => b.id !== existing.id);
      toast('Закладка удалена');
    } else {
      const desc = getCurrentBookmarkDescriptor();
      if (!desc) return;
      const bm = {
        id: uid(),
        bookId: state.activeBook.id,
        bookTitle: state.activeBook.title,
        key: desc.key,
        label: desc.label,
        locator: desc.locator,
        createdAt: Date.now(),
      };
      await DB.put('bookmarks', bm);
      state.bookmarks.unshift(bm);
      toast('Закладка сохранена', 'ok');
    }
    updateBookmarkButtonState();
  }

  function renderSavedView() {
    dom.savedBookmarksPane.classList.toggle('hidden', state.savedTab !== 'bookmarks');
    dom.savedNotesPane.classList.toggle('hidden', state.savedTab !== 'notes');

    // Render Bookmarks
    if (!state.bookmarks.length) {
      dom.bookmarksList.innerHTML = '<div class="saved-card"><p class="muted-text">Закладок пока нет. Нажми на иконку флажка во время чтения, чтобы отметить нужную страницу.</p></div>';
    } else {
      dom.bookmarksList.innerHTML = state.bookmarks
        .map((bm) => `
          <div class="saved-card">
            <div class="saved-card-top">
              <div>
                <div class="saved-card-book">${escapeHtml(bm.bookTitle)}</div>
                <div class="saved-card-meta">${escapeHtml(bm.label)} · ${formatDate(bm.createdAt)}</div>
              </div>
              <div class="saved-card-actions">
                <button class="btn btn-paper" style="height:30px;font-size:11px;padding:0 10px" data-jump-bm="${bm.id}">Открыть</button>
                <button class="btn btn-paper btn-danger" style="height:30px;font-size:11px;padding:0 10px" data-del-bm="${bm.id}">×</button>
              </div>
            </div>
          </div>
        `)
        .join('');
    }

    // Render Notes Log
    if (!state.notes.length) {
      dom.notesLogList.innerHTML = '<div class="saved-card"><p class="muted-text">Журнал заметок пуст. Выдели фрагмент текста в книге и нажми «+ Заметка» на нижней панели.</p></div>';
    } else {
      dom.notesLogList.innerHTML = state.notes
        .map((n) => `
          <div class="saved-card">
            <div class="saved-card-top">
              <div class="saved-card-meta">${escapeHtml(n.source || n.bookTitle)} · ${formatDate(n.createdAt)}</div>
              <span class="status-badge ${n.status}">${n.status === 'sent' ? 'В документе' : 'В очереди'}</span>
            </div>
            ${n.quote ? `<p class="saved-quote">«${escapeHtml(n.quote)}»</p>` : ''}
            ${n.comment ? `<p class="saved-comment">${escapeHtml(n.comment)}</p>` : ''}
            ${n.error ? `<div class="saved-card-meta" style="color:var(--danger)">Причина задержки: ${escapeHtml(n.error)}</div>` : ''}
            <div class="saved-card-actions">
              <button class="btn btn-paper" style="height:28px;font-size:11px;padding:0 10px" data-copy-note="${n.id}">Копировать</button>
              ${n.status === 'queued' ? `<button class="btn btn-orange" style="height:28px;font-size:11px;padding:0 10px" data-retry-note="${n.id}">Отправить</button>` : ''}
              <button class="btn btn-paper btn-danger" style="height:28px;font-size:11px;padding:0 10px" data-del-note="${n.id}">Удалить из журнала</button>
            </div>
          </div>
        `)
        .join('');
    }
  }

  // ==================== SETTINGS VIEW ====================
  function renderSettingsView() {
    dom.settingScriptUrl.value = settings.scriptUrl;
    dom.settingSecretKey.value = settings.secretKey;
    const qCount = state.notes.filter((n) => n.status === 'queued').length;
    dom.queueStatusText.textContent = qCount
      ? `В очереди на отправку: ${qCount}. Статус сети: ${navigator.onLine ? 'онлайн' : 'офлайн'}.`
      : `Очередь пуста — все заметки отправлены. Статус сети: ${navigator.onLine ? 'онлайн' : 'офлайн'}.`;
    dom.settingsFontSize.textContent = settings.fontSize + ' px';
    dom.settingsBooksCount.textContent = String(state.books.length);
  }

  // ==================== TYPOGRAPHY POPOVER & DRAWER ====================
  function toggleTypoPopover() {
    state.typoOpen = !state.typoOpen;
    dom.typoPopover.classList.toggle('hidden', !state.typoOpen);
    dom.mobTypoBtn.classList.toggle('active-teal', state.typoOpen);
  }

  function closeTypoPopover() {
    state.typoOpen = false;
    dom.typoPopover.classList.add('hidden');
    dom.mobTypoBtn.classList.remove('active-teal');
  }

  function openDrawer(tab) {
    state.drawerOpen = true;
    state.drawerTab = tab;
    dom.readerDrawer.classList.remove('hidden');
    document.querySelectorAll('.drawer-tab').forEach((t) => t.classList.toggle('active', t.dataset.drawer === tab));
    dom.drawerPaneToc.classList.toggle('hidden', tab !== 'toc');
    dom.drawerPaneSearch.classList.toggle('hidden', tab !== 'search');
    if (tab === 'search') dom.bookSearchInput.focus();
  }

  function closeDrawer() {
    state.drawerOpen = false;
    dom.readerDrawer.classList.add('hidden');
  }

  function changeFontSize(delta) {
    settings.fontSize = clamp(settings.fontSize + delta, 12, 24);
    localStorage.setItem(LS_KEYS.fontSize, String(settings.fontSize));
    applyRootTypography();
    if (!state.activeBook) return;
    if (state.activeBook.format === 'epub') {
      applyEpubTheme();
    } else if (state.activeBook.format === 'fb2' || state.activeBook.format === 'txt') {
      layoutFlowEngine(true);
    }
  }

  function changeAlign(align) {
    settings.align = align;
    localStorage.setItem(LS_KEYS.align, align);
    applyRootTypography();
    if (!state.activeBook) return;
    if (state.activeBook.format === 'epub') {
      applyEpubTheme();
    } else if (state.activeBook.format === 'fb2' || state.activeBook.format === 'txt') {
      layoutFlowEngine(true);
    }
  }

  function changePdfZoom(delta) {
    settings.pdfZoom = clamp(Math.round((settings.pdfZoom + delta) * 10) / 10, 0.8, 1.8);
    localStorage.setItem(LS_KEYS.pdfZoom, String(settings.pdfZoom));
    applyRootTypography();
    if (state.activeBook && state.activeBook.format === 'pdf') {
      renderPdfSpread();
    }
  }

  async function toggleSeparateCover() {
    if (!state.activeBook || state.activeBook.format !== 'pdf') return;
    const nextVal = !(state.activeBook.separateCover !== false);
    state.activeBook.separateCover = nextVal;
    dom.pdfCoverCheckbox.checked = nextVal;
    dom.toolCoverBtn.classList.toggle('active-teal', nextVal);
    await DB.put('books', state.activeBook);
    renderPdfSpread();
    toast(nextVal ? 'Обложка отдельно (1, 2–3, 4–5...)' : 'Парный разворот с 1-й стр. (1–2, 3–4...)');
  }

  // ==================== EDIT BOOK CITATION MODAL ====================
  function openCitationModal(bookId) {
    const book = state.books.find((b) => b.id === bookId) || state.activeBook;
    if (!book) return;
    state.editingBookId = book.id;
    dom.editBookTitle.value = book.title;
    dom.editBookAuthor.value = book.author || '';
    dom.editBookCitation.value = book.citationTitle || book.title;
    dom.modalCitation.classList.remove('hidden');
    dom.editBookCitation.focus();
  }

  function closeCitationModal() {
    dom.modalCitation.classList.add('hidden');
    state.editingBookId = null;
  }

  // ==================== TOUCH SWIPE HELPER ====================
  function attachSwipeHandlers(target, onNext, onPrev) {
    let startX = 0;
    let startY = 0;
    let tracking = false;

    target.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) return;
      startX = e.touches[0].clientX;
      startY = e.touches[0].clientY;
      tracking = true;
    }, { passive: true });

    target.addEventListener('touchend', (e) => {
      if (!tracking || !e.changedTouches.length) return;
      tracking = false;
      // Don't swipe if user has active text selection
      const selText = (target.defaultView || window).getSelection?.()?.toString().trim();
      if (selText) return;

      const dx = e.changedTouches[0].clientX - startX;
      const dy = e.changedTouches[0].clientY - startY;
      if (Math.abs(dx) > 54 && Math.abs(dx) > Math.abs(dy) * 1.6) {
        if (dx < 0) onNext();
        else onPrev();
      }
    }, { passive: true });
  }

  // ==================== EVENT LISTENERS ====================
  function bindEvents() {
    // View navigation
    document.querySelectorAll('[data-view]').forEach((btn) => {
      btn.addEventListener('click', () => setView(btn.dataset.view));
    });
    $('brand-btn').addEventListener('click', () => setView('library'));
    dom.readerBackBtn.addEventListener('click', () => setView('library'));
    dom.readerGoLibrary.addEventListener('click', () => setView('library'));

    // File upload & drag-drop
    dom.fileInput.addEventListener('change', (e) => {
      importFiles(e.target.files);
      e.target.value = '';
    });

    let dragDepth = 0;
    window.addEventListener('dragenter', (e) => {
      e.preventDefault();
      dragDepth++;
      if (state.view === 'library') dom.dropOverlay.classList.remove('hidden');
    });
    window.addEventListener('dragover', (e) => e.preventDefault());
    window.addEventListener('dragleave', (e) => {
      e.preventDefault();
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) dom.dropOverlay.classList.add('hidden');
    });
    window.addEventListener('drop', (e) => {
      e.preventDefault();
      dragDepth = 0;
      dom.dropOverlay.classList.add('hidden');
      if (e.dataTransfer?.files?.length) {
        setView('library');
        importFiles(e.dataTransfer.files);
      }
    });

    // Library filters & search
    dom.librarySearch.addEventListener('input', (e) => {
      state.libraryQuery = e.target.value;
      renderLibrary();
    });

    dom.formatFilters.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-format]');
      if (!btn) return;
      state.libraryFilter = btn.dataset.format;
      dom.formatFilters.querySelectorAll('.pill').forEach((p) => p.classList.toggle('active', p === btn));
      renderLibrary();
    });

    // Library card click / double-click
    dom.booksGrid.addEventListener('click', (e) => {
      const editBtn = e.target.closest('[data-edit-book]');
      if (editBtn) {
        e.stopPropagation();
        openCitationModal(editBtn.dataset.editBook);
        return;
      }
      const delBtn = e.target.closest('[data-del-book]');
      if (delBtn) {
        e.stopPropagation();
        deleteBook(delBtn.dataset.delBook);
        return;
      }
      const card = e.target.closest('.book-card');
      if (!card) return;
      const bookId = card.dataset.bookId;
      if (isWideScreen()) {
        state.selectedBookId = bookId;
        renderLibrary();
      } else {
        openBook(bookId);
      }
    });

    dom.booksGrid.addEventListener('dblclick', (e) => {
      const card = e.target.closest('.book-card');
      if (card) openBook(card.dataset.bookId);
    });

    dom.inspOpenBtn.addEventListener('click', () => {
      if (state.selectedBookId) openBook(state.selectedBookId);
    });
    dom.inspEditBtn.addEventListener('click', () => {
      if (state.selectedBookId) openCitationModal(state.selectedBookId);
    });
    dom.inspDeleteBtn.addEventListener('click', () => {
      if (state.selectedBookId) deleteBook(state.selectedBookId);
    });

    // Reader navigation controls
    dom.stagePrevBtn.addEventListener('click', readerPrev);
    dom.stageNextBtn.addEventListener('click', readerNext);
    dom.barPrevBtn.addEventListener('click', readerPrev);
    dom.barNextBtn.addEventListener('click', readerNext);

    dom.progressSlider.addEventListener('change', (e) => {
      if (!state.activeBook) return;
      const val = parseInt(e.target.value, 10);
      if (state.activeBook.format === 'pdf') {
        state.pdf.pageNum = clamp(val, 1, state.pdf.totalPages);
        renderPdfSpread();
      } else if (state.activeBook.format === 'epub') {
        if (state.epub.locationsReady && state.epub.book) {
          const cfi = state.epub.book.locations.cfiFromPercentage(val / 100);
          if (cfi) state.epub.rendition.display(cfi);
        }
      } else {
        goToFlowSpread(val, true);
      }
    });

    // Reader tools (desktop + mobile)
    dom.toolTocBtn.addEventListener('click', () => openDrawer('toc'));
    dom.mobTocBtn.addEventListener('click', () => openDrawer('toc'));
    dom.toolSearchBtn.addEventListener('click', () => openDrawer('search'));
    dom.mobSearchBtn.addEventListener('click', () => openDrawer('search'));
    dom.toolBookmarkBtn.addEventListener('click', toggleBookmark);
    dom.mobBookmarkBtn.addEventListener('click', toggleBookmark);
    dom.toolTypoBtn.addEventListener('click', toggleTypoPopover);
    dom.mobTypoBtn.addEventListener('click', toggleTypoPopover);
    dom.typoCloseBtn.addEventListener('click', closeTypoPopover);
    dom.drawerCloseBtn.addEventListener('click', closeDrawer);
    dom.toolCoverBtn.addEventListener('click', toggleSeparateCover);
    dom.pdfCoverCheckbox.addEventListener('change', toggleSeparateCover);
    dom.readerEditCitationBtn.addEventListener('click', () => {
      if (state.activeBook) openCitationModal(state.activeBook.id);
    });

    // Typography controls
    dom.fontDecBtn.addEventListener('click', () => changeFontSize(-1));
    dom.fontIncBtn.addEventListener('click', () => changeFontSize(1));
    dom.alignLeftBtn.addEventListener('click', () => changeAlign('left'));
    dom.alignJustifyBtn.addEventListener('click', () => changeAlign('justify'));
    dom.pdfZoomDec.addEventListener('click', () => changePdfZoom(-0.1));
    dom.pdfZoomInc.addEventListener('click', () => changePdfZoom(0.1));

    // Drawer tabs & clicks
    document.querySelectorAll('.drawer-tab').forEach((t) => {
      t.addEventListener('click', () => openDrawer(t.dataset.drawer));
    });

    dom.tocList.addEventListener('click', (e) => {
      const btn = e.target.closest('button');
      if (!btn) return;
      if (btn.dataset.pdfPage) {
        state.pdf.pageNum = parseInt(btn.dataset.pdfPage, 10);
        renderPdfSpread();
        closeDrawer();
      } else if (btn.dataset.epubHref) {
        state.epub.rendition?.display(btn.dataset.epubHref);
        closeDrawer();
      } else if (btn.dataset.flowPidx !== undefined) {
        jumpToFlowParagraph(parseInt(btn.dataset.flowPidx, 10), false);
        closeDrawer();
      }
    });

    dom.bookSearchForm.addEventListener('submit', (e) => {
      e.preventDefault();
      if (!state.activeBook) return;
      const q = dom.bookSearchInput.value;
      if (state.activeBook.format === 'pdf') searchPdf(q);
      else if (state.activeBook.format === 'epub') searchEpub(q);
      else searchFlow(q);
    });

    dom.bookSearchResults.addEventListener('click', (e) => {
      const btn = e.target.closest('button');
      if (!btn) return;
      if (btn.dataset.pdfPage) {
        state.pdf.pageNum = parseInt(btn.dataset.pdfPage, 10);
        renderPdfSpread();
        closeDrawer();
      } else if (btn.dataset.epubCfi) {
        state.epub.rendition?.display(btn.dataset.epubCfi);
        closeDrawer();
      } else if (btn.dataset.flowPidx !== undefined) {
        jumpToFlowParagraph(parseInt(btn.dataset.flowPidx, 10), true);
        closeDrawer();
      }
    });

    // Note button: preventDefault on mousedown so desktop text selection isn't lost before click
    dom.openNoteBtn.addEventListener('mousedown', (e) => e.preventDefault());
    dom.openNoteBtn.addEventListener('click', openNoteModal);
    dom.modalNoteClose.addEventListener('click', closeNoteModal);
    dom.modalNoteCancel.addEventListener('click', closeNoteModal);
    dom.noteGotoSettings.addEventListener('click', () => {
      closeNoteModal();
      setView('settings');
    });
    [dom.noteQuote, dom.noteComment, dom.noteSource].forEach((el) => {
      el.addEventListener('input', updateNotePreview);
    });
    dom.noteForm.addEventListener('submit', submitNote);
    dom.noteForm.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        dom.noteForm.requestSubmit();
      }
    });

    // Citation modal
    dom.modalCitationClose.addEventListener('click', closeCitationModal);
    dom.modalCitationCancel.addEventListener('click', closeCitationModal);
    dom.citationForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!state.editingBookId) return;
      const book = await DB.get('books', state.editingBookId);
      if (!book) return;
      book.title = dom.editBookTitle.value.trim() || book.title;
      book.author = dom.editBookAuthor.value.trim();
      book.citationTitle = dom.editBookCitation.value.trim() || book.title;
      await DB.put('books', book);

      const idx = state.books.findIndex((b) => b.id === book.id);
      if (idx !== -1) state.books[idx] = book;
      if (state.activeBook && state.activeBook.id === book.id) {
        state.activeBook = book;
        dom.readerBookTitle.textContent = book.title;
        dom.readerCitationLabel.textContent = book.citationTitle;
      }
      closeCitationModal();
      renderLibrary();
      toast('Данные книги обновлены', 'ok');
    });

    // Saved view (bookmarks & notes)
    dom.savedTabs.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-tab]');
      if (!btn) return;
      state.savedTab = btn.dataset.tab;
      dom.savedTabs.querySelectorAll('.pill').forEach((p) => p.classList.toggle('active', p === btn));
      renderSavedView();
    });

    dom.syncQueueTopBtn.addEventListener('click', () => syncOfflineQueue(true));

    dom.bookmarksList.addEventListener('click', async (e) => {
      const jumpBtn = e.target.closest('[data-jump-bm]');
      if (jumpBtn) {
        const bm = state.bookmarks.find((b) => b.id === jumpBtn.dataset.jumpBm);
        if (bm) openBook(bm.bookId, bm.locator);
        return;
      }
      const delBtn = e.target.closest('[data-del-bm]');
      if (delBtn) {
        const id = delBtn.dataset.delBm;
        await DB.delete('bookmarks', id);
        state.bookmarks = state.bookmarks.filter((b) => b.id !== id);
        renderSavedView();
        updateBookmarkButtonState();
        toast('Закладка удалена');
      }
    });

    dom.notesLogList.addEventListener('click', async (e) => {
      const copyBtn = e.target.closest('[data-copy-note]');
      if (copyBtn) {
        const n = state.notes.find((x) => x.id === copyBtn.dataset.copyNote);
        if (n) {
          const formatted = formatNotePreview(n.quote, n.comment, n.source);
          navigator.clipboard?.writeText(formatted).then(() => toast('Скопировано в буфер', 'ok'));
        }
        return;
      }
      const retryBtn = e.target.closest('[data-retry-note]');
      if (retryBtn) {
        syncOfflineQueue(true);
        return;
      }
      const delBtn = e.target.closest('[data-del-note]');
      if (delBtn) {
        const id = delBtn.dataset.delNote;
        await DB.delete('notes', id);
        state.notes = state.notes.filter((x) => x.id !== id);
        updateQueueBadges();
        renderSavedView();
        toast('Удалено из локального журнала');
      }
    });

    // Settings view
    dom.toggleSecretBtn.addEventListener('click', () => {
      const isPass = dom.settingSecretKey.type === 'password';
      dom.settingSecretKey.type = isPass ? 'text' : 'password';
      dom.toggleSecretBtn.textContent = isPass ? 'Скрыть' : 'Показать';
    });

    dom.settingsForm.addEventListener('submit', (e) => {
      e.preventDefault();
      settings.scriptUrl = dom.settingScriptUrl.value.trim();
      settings.secretKey = dom.settingSecretKey.value.trim();
      localStorage.setItem(LS_KEYS.scriptUrl, settings.scriptUrl);
      localStorage.setItem(LS_KEYS.secretKey, settings.secretKey);
      dom.settingsTestStatus.textContent = 'Настройки сохранены локально.';
      dom.settingsTestStatus.className = 'status-line ok';
      toast('Настройки сохранены', 'ok');
      renderInspector();
    });

    dom.testConnectionBtn.addEventListener('click', async () => {
      const url = dom.settingScriptUrl.value.trim();
      if (!url) {
        dom.settingsTestStatus.textContent = 'Сначала вставь Web App URL.';
        dom.settingsTestStatus.className = 'status-line err';
        return;
      }
      dom.settingsTestStatus.textContent = 'Проверяю связь...';
      dom.settingsTestStatus.className = 'status-line';
      try {
        const res = await fetch(url);
        const text = await res.text();
        dom.settingsTestStatus.textContent = `Ответ сервера: ${text.slice(0, 120)}`;
        dom.settingsTestStatus.className = 'status-line ok';
      } catch (err) {
        dom.settingsTestStatus.textContent = `Ошибка соединения: ${err.message}`;
        dom.settingsTestStatus.className = 'status-line err';
      }
    });

    dom.sendTestNoteBtn.addEventListener('click', async () => {
      settings.scriptUrl = dom.settingScriptUrl.value.trim();
      settings.secretKey = dom.settingSecretKey.value.trim();
      localStorage.setItem(LS_KEYS.scriptUrl, settings.scriptUrl);
      localStorage.setItem(LS_KEYS.secretKey, settings.secretKey);

      dom.settingsTestStatus.textContent = 'Отправляю тестовую заметку в Google Документ...';
      dom.settingsTestStatus.className = 'status-line';
      try {
        await postNoteToAppsScript({
          quote: 'Тестовая цитата из читалки Marginalia',
          comment: 'Связка работает — этот абзац можно удалить',
          source: 'Проверка настройки, стр. 1',
        });
        dom.settingsTestStatus.textContent = 'Готово! Загляни в конец своего Google Документа.';
        dom.settingsTestStatus.className = 'status-line ok';
        toast('Тестовая заметка отправлена!', 'ok');
      } catch (err) {
        dom.settingsTestStatus.textContent = `Не удалось отправить: ${err.message}`;
        dom.settingsTestStatus.className = 'status-line err';
      }
    });

    dom.settingsSyncBtn.addEventListener('click', () => syncOfflineQueue(true));

    // Global keyboard shortcuts while reading
    window.addEventListener('keydown', (e) => {
      const tag = (e.target?.tagName || '').toLowerCase();
      const inInput = tag === 'input' || tag === 'textarea' || e.target?.isContentEditable;

      if (e.key === 'Escape') {
        if (!dom.modalNote.classList.contains('hidden')) closeNoteModal();
        else if (!dom.modalCitation.classList.contains('hidden')) closeCitationModal();
        else if (state.typoOpen) closeTypoPopover();
        else if (state.drawerOpen) closeDrawer();
        return;
      }

      if (inInput || state.view !== 'reader' || !state.activeBook) return;
      if (!dom.modalNote.classList.contains('hidden') || !dom.modalCitation.classList.contains('hidden')) return;

      if (e.key === 'ArrowRight' || e.key === 'PageDown') {
        e.preventDefault();
        readerNext();
      } else if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
        e.preventDefault();
        readerPrev();
      } else if (e.key === 'n' || e.key === 'N' || e.key === 'т' || e.key === 'Т') {
        e.preventDefault();
        openNoteModal();
      }
    });

    // Touch swipe on PDF & Flow stages
    attachSwipeHandlers(dom.pdfStage, pdfNext, pdfPrev);
    attachSwipeHandlers(dom.flowStage, flowNext, flowPrev);

    // Responsive resize handling (switching between 2-page spread and 1-page mobile)
    let resizeTimer = null;
    window.addEventListener('resize', () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        if (state.view !== 'reader' || !state.activeBook) return;
        const wide = isWideScreen();
        if (state.activeBook.format === 'pdf') {
          renderPdfSpread();
        } else if (state.activeBook.format === 'epub' && state.epub.rendition) {
          dom.epubSpineLine.classList.toggle('hidden', !wide);
          state.epub.rendition.spread(wide ? 'always' : 'none');
          state.epub.rendition.resize();
        } else {
          layoutFlowEngine(true);
        }
      }, 160);
    });
  }

  // ==================== BOOTSTRAP ====================
  async function init() {
    applyRootTypography();
    bindEvents();
    await loadAllData();
    if (navigator.onLine && state.notes.some((n) => n.status === 'queued') && settings.scriptUrl && settings.secretKey) {
      syncOfflineQueue(false);
    }
  }

  init();
})();
