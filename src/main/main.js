'use strict';

const {
  app, BrowserWindow, BrowserView,
  ipcMain, session, shell, Menu, safeStorage,
} = require('electron');
const path  = require('path');
const Store = require('electron-store');
const { v4: uuidv4 } = require('uuid');

const AgentController = require('../agent/agent-controller');
const OllamaClient    = require('../agent/ollama-client');
const GeminiClient    = require('../agent/gemini-client');
const PageInspector   = require('../agent/page-inspector');

// ── Security: block non-http(s) navigation ────────────────────────────────────
app.on('web-contents-created', (_, contents) => {
  contents.on('will-navigate', (event, url) => {
    try {
      const p = new URL(url).protocol;
      if (!['http:', 'https:', 'about:'].includes(p)) event.preventDefault();
    } catch { event.preventDefault(); }
  });
  contents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://') || url.startsWith('https://')) return { action: 'allow' };
    shell.openExternal(url).catch(() => {});
    return { action: 'deny' };
  });
});

// ── Globals ───────────────────────────────────────────────────────────────────
const store  = new Store({ name: 'ai-browser-config' });
const DEV    = process.argv.includes('--dev');

// Tab registry: tabId → TabEntry
// TabEntry: { view, url, title, loading, tabId, agent: AgentController }
const tabs   = new Map();
let activeTabId = null;
let mainWindow  = null;

// Layout
const TOOLBAR_H = 76;
const SIDEBAR_W = 360;

function getContentBounds(win) {
  const [w, h] = win.getContentSize();
  return { x: 0, y: TOOLBAR_H, width: w - SIDEBAR_W, height: h - TOOLBAR_H };
}

// ── Renderer bridge ───────────────────────────────────────────────────────────
function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed())
    mainWindow.webContents.send(channel, payload);
}

// ── Per-tab agent sender — prefixes every event with the tabId ────────────────
// The renderer uses tabId to decide whether to display this event
// (only shown when it matches the currently active tab).
function makeTabSender(tabId) {
  return (channel, payload) => send(channel, { ...payload, _tabId: tabId });
}

// ── Window ────────────────────────────────────────────────────────────────────
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1400, height: 900, minWidth: 900, minHeight: 600,
    backgroundColor: '#1a1a2e',
    titleBarStyle: 'hidden', frame: false,
    webPreferences: {
      preload: path.join(__dirname, '../preload/preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webSecurity: true,
    },
  });

  mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));
  if (DEV) mainWindow.webContents.openDevTools({ mode: 'detach' });
  mainWindow.on('resize', resizeActiveTab);
  mainWindow.webContents.on('did-finish-load', () => {
    if (tabs.size === 0) createTab('https://www.google.com');
  });
  buildMenu();
}

// ── Tab management ────────────────────────────────────────────────────────────
function createTab(url = 'about:blank') {
  const tabId = uuidv4();

  const view = new BrowserView({
    webPreferences: {
      preload: path.join(__dirname, '../preload/tab-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      session: session.defaultSession,   // shared cookies = shared login
    },
  });

  mainWindow.addBrowserView(view);

  // ── Per-tab AgentController ───────────────────────────────────────────────
  const agent = new AgentController({
    store,
    getGeminiApiKey: readGeminiKey,
    sendToRenderer: makeTabSender(tabId),
  });

  const tab = { view, url, title: 'New Tab', loading: false, tabId, agent };
  tabs.set(tabId, tab);

  const wc = view.webContents;

  wc.on('did-start-loading', () => updateTab(tabId, { loading: true }));

  wc.on('did-stop-loading', () => {
    const currentUrl   = wc.getURL();
    const currentTitle = wc.getTitle() || currentUrl;
    updateTab(tabId, { loading: false, url: currentUrl, title: currentTitle });
    // Let that tab's own agent know the page changed
    tab.agent.onPageChanged(tabId, currentUrl, wc);
    // If this is the active tab, push the "quiz detected" hint to UI
    if (tabId === activeTabId) {
      maybeShowQuizHint(currentUrl, tabId);
    }
  });

  wc.on('page-title-updated', (_, title) => updateTab(tabId, { title }));
  wc.on('did-fail-load', (_, code, desc, failedUrl, isMainFrame) => {
    if (!isMainFrame || code === -3) return;
    updateTab(tabId, {
      loading: false,
      url: failedUrl || wc.getURL(),
      title: `Error: ${desc}`,
    });
  });
  wc.on('console-message', (_, level, msg) => {
    if (DEV) console.log(`[TAB-${tabId.slice(0, 6)}]`, msg);
  });

  activateTab(tabId);

  if (url && url !== 'about:blank') {
    wc.loadURL(url).catch(console.error);
  } else {
    wc.loadFile(path.join(__dirname, '../renderer/newtab.html')).catch(() => {});
  }

  return tabId;
}

// Push a small hint to the sidebar when a quiz URL is detected
function maybeShowQuizHint(url, tabId) {
  const quizPatterns = [
    /\/mod\/quiz\/attempt/i,    // Moodle
    /\/quizzes\//i,             // Canvas
    /\/assessment\//i,          // generic
    /quiz|attempt|test/i,       // broad
  ];
  if (quizPatterns.some(re => re.test(url))) {
    send('quiz-page-detected', { tabId, url });
  }
}

function activateTab(tabId) {
  if (!tabs.has(tabId)) return;
  for (const [, t] of tabs) t.view.setBounds({ x: 0, y: 0, width: 0, height: 0 });

  activeTabId = tabId;
  resizeActiveTab();

  const tab = tabs.get(tabId);
  send('tab-activated', {
    tabId,
    url:        tab.url,
    title:      tab.title,
    loading:    tab.loading,
    canGoBack:  tab.view.webContents.canGoBack(),
    canGoForward: tab.view.webContents.canGoForward(),
    agentState: tab.agent.state,         // ← send current agent state on switch
  });
}

function resizeActiveTab() {
  if (!activeTabId || !mainWindow || mainWindow.isDestroyed()) return;
  const tab = tabs.get(activeTabId);
  if (!tab) return;
  tab.view.setBounds(getContentBounds(mainWindow));
}

function closeTab(tabId) {
  const tab = tabs.get(tabId);
  if (!tab) return;
  // Stop this tab's agent before destroying
  tab.agent.stop().catch(() => {});
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.removeBrowserView(tab.view);
  }
  tab.view.webContents.destroy();
  tabs.delete(tabId);

  if (tabs.size === 0) { createTab(); return; }
  if (activeTabId === tabId) {
    const keys = [...tabs.keys()];
    activateTab(keys[keys.length - 1]);
  }
}

function updateTab(tabId, partial) {
  const tab = tabs.get(tabId);
  if (!tab) return;
  Object.assign(tab, partial);
  send('tab-updated', { tabId, url: tab.url, title: tab.title, loading: tab.loading });
  if (tabId === activeTabId) {
    send('nav-state', {
      canGoBack:    tab.view.webContents.canGoBack(),
      canGoForward: tab.view.webContents.canGoForward(),
      url:          tab.url,
      loading:      tab.loading,
    });
  }
}

// ── IPC: window controls ───────────────────────────────────────────────────────
ipcMain.on('win-minimize', () => mainWindow?.minimize());
ipcMain.on('win-maximize', () => {
  if (!mainWindow) return;
  mainWindow.isMaximized() ? mainWindow.unmaximize() : mainWindow.maximize();
});
ipcMain.on('win-close', () => mainWindow?.close());

// ── IPC: tabs ─────────────────────────────────────────────────────────────────
ipcMain.on('tab-new',    (_, url)   => createTab(url));
ipcMain.on('tab-close',  (_, tabId) => closeTab(tabId));
ipcMain.on('tab-switch', (_, tabId) => activateTab(tabId));
ipcMain.handle('tab-list', () =>
  [...tabs.entries()].map(([id, t]) => ({
    tabId:      id,
    url:        t.url,
    title:      t.title,
    loading:    t.loading,
    active:     id === activeTabId,
    agentState: t.agent.state,
  }))
);

// ── IPC: navigation ───────────────────────────────────────────────────────────
ipcMain.on('nav-go', (_, url) => {
  const tab = tabs.get(activeTabId);
  if (!tab) return;
  let target = url.trim();
  if (!/^https?:\/\//i.test(target) && !target.startsWith('about:')) {
    target = target.includes('.') && !target.includes(' ')
      ? `https://${target}`
      : `https://www.google.com/search?q=${encodeURIComponent(target)}`;
  }
  tab.view.webContents.loadURL(target).catch(console.error);
});
ipcMain.on('nav-back',    () => tabs.get(activeTabId)?.view.webContents.goBack());
ipcMain.on('nav-forward', () => tabs.get(activeTabId)?.view.webContents.goForward());
ipcMain.on('nav-reload',  () => tabs.get(activeTabId)?.view.webContents.reload());
ipcMain.on('nav-stop',    () => tabs.get(activeTabId)?.view.webContents.stop());

// ── IPC: agent — always operates on the ACTIVE tab's own agent ────────────────
function activeAgent() {
  return tabs.get(activeTabId)?.agent ?? null;
}

ipcMain.handle('agent-start', async (_, { instruction }) => {
  const tab = tabs.get(activeTabId);
  if (!tab) return { ok: false, error: 'No active tab' };
  try {
    await tab.agent.start({
      instruction,
      tabId:       activeTabId,
      webContents: tab.view.webContents,
    });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('agent-pause',  async () => activeAgent()?.pause());
ipcMain.handle('agent-resume', async () => activeAgent()?.resume());
ipcMain.handle('agent-stop',   async () => activeAgent()?.stop());
ipcMain.handle('agent-status', async () => activeAgent()?.getStatus() ?? null);

// ── IPC: Ollama check ─────────────────────────────────────────────────────────
ipcMain.handle('ollama-check', async (_, { host, model }) =>
  new OllamaClient({ host, model }).healthCheck()
);

ipcMain.handle('gemini-check', async () => {
  try {
    return await new GeminiClient({ apiKey: readGeminiKey(), model: store.get('aiModel', 'gemini-3.5-flash-lite') }).healthCheck();
  } catch (err) { return { ok: false, error: err.message }; }
});

function readGeminiKey() {
  const encrypted = store.get('geminiApiKeyEncrypted', '');
  if (!encrypted) return '';
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Secure key storage is unavailable on this system.');
  return safeStorage.decryptString(Buffer.from(encrypted, 'base64'));
}

function readMoodleCredentials() {
  const encrypted = store.get('moodleCredentialsEncrypted', '');
  if (!encrypted) return null;
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Secure credential storage is unavailable on this system.');
  const creds = JSON.parse(safeStorage.decryptString(Buffer.from(encrypted, 'base64')));
  if (typeof creds.username !== 'string' || typeof creds.password !== 'string') throw new Error('Saved Moodle credentials are invalid.');
  return creds;
}

ipcMain.handle('moodle-credentials-save', async (_, { username, password } = {}) => {
  username = String(username || '').trim();
  password = String(password || '');
  if (!username || !password) return { ok: false, error: 'Enter both Moodle username and password.' };
  if (!safeStorage.isEncryptionAvailable()) return { ok: false, error: 'Secure credential storage is unavailable; credentials were not saved.' };
  store.set('moodleCredentialsEncrypted', safeStorage.encryptString(JSON.stringify({ username, password })).toString('base64'));
  return { ok: true };
});

ipcMain.handle('moodle-credentials-clear', async () => {
  store.delete('moodleCredentialsEncrypted');
  return { ok: true };
});

async function fillMoodleLogin(tab) {
  if (!tab) return { ok: false, error: 'No active tab.' };
  let current;
  try { current = new URL(tab.view.webContents.getURL()); } catch (_) { return { ok: false, error: 'Open the Moodle login page first.' }; }
  if (current.protocol !== 'https:' || current.hostname !== 'lms.jspmjscoe.edu.in') {
    return { ok: false, error: 'For safety, saved credentials can only be filled on https://lms.jspmjscoe.edu.in.' };
  }
  let creds;
  try { creds = readMoodleCredentials(); } catch (err) { return { ok: false, error: err.message }; }
  if (!creds) return { ok: false, error: 'No saved Moodle credentials. Add them in Settings first.' };
  try {
    const fillForm = (credentials) => {
      const visible = el => !!(el && !el.disabled && el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden');
      const password = [...document.querySelectorAll('input[type="password"]')].find(visible);
      const username = [...document.querySelectorAll('input:not([type]), input[type="text"], input[type="email"]')]
        .filter(visible)
        .find(el => /user|login|email|account/i.test(`${el.name} ${el.id} ${el.autocomplete}`));
      if (!password) return { ok: false, error: 'Could not find a visible password field on this page.' };
      if (!username) return { ok: false, error: 'Could not find a visible username field on this page.' };
      const setValue = (el, value) => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(el, value);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      };
      setValue(username, credentials.username);
      setValue(password, credentials.password);
      username.focus();
      return { ok: true };
    };
    return await tab.view.webContents.executeJavaScript(`(${fillForm.toString()})(${JSON.stringify(creds)})`, true);
  } catch (_) { return { ok: false, error: 'Could not fill the Moodle login form. Check that the login page is loaded.' }; }
}

ipcMain.handle('moodle-credentials-fill', async () => fillMoodleLogin(tabs.get(activeTabId)));

ipcMain.handle('moodle-open-and-fill', async () => {
  const url = 'https://lms.jspmjscoe.edu.in';
  const tabId = createTab();
  const tab = tabs.get(tabId);
  if (!tab) return { ok: false, error: 'Could not open the Moodle site.' };
  try {
    await Promise.race([
      tab.view.webContents.loadURL(url),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Moodle page took too long to load.')), 30000)),
    ]);
    return await fillMoodleLogin(tab);
  } catch (err) {
    return { ok: false, error: `Moodle opened, but credentials were not filled: ${err.message}` };
  }
});

// ── IPC: settings ─────────────────────────────────────────────────────────────
ipcMain.handle('settings-get', async () => ({
  aiProvider:  store.get('aiProvider', 'gemini'),
  aiModel:     store.get('aiModel', 'gemini-3.5-flash-lite'),
  hasGeminiKey: Boolean(store.get('geminiApiKeyEncrypted', '')),
  hasMoodleCredentials: Boolean(store.get('moodleCredentialsEncrypted', '')),
  ollamaHost:  store.get('ollamaHost',  'http://127.0.0.1:11434'),
  ollamaModel: store.get('ollamaModel', 'qwen2.5:3b'),
  maxSteps:    store.get('maxSteps',    50),
  stepDelay:   store.get('stepDelay',   1000),
}));

ipcMain.handle('settings-set', async (_, s) => {
  const allowed = ['aiProvider', 'aiModel', 'ollamaHost', 'ollamaModel', 'maxSteps', 'stepDelay'];
  for (const [k, v] of Object.entries(s)) {
    if (allowed.includes(k)) store.set(k, v);
  }
  if (Object.hasOwn(s, 'geminiApiKey')) {
    const key = String(s.geminiApiKey || '').trim();
    if (key) {
      if (!safeStorage.isEncryptionAvailable()) return { ok: false, error: 'Secure key storage is unavailable on this system; API key was not saved.' };
      store.set('geminiApiKeyEncrypted', safeStorage.encryptString(key).toString('base64'));
    }
  }
  if (s.clearGeminiApiKey === true) store.delete('geminiApiKeyEncrypted');
  return { ok: true };
});

// ── IPC: page inspection ──────────────────────────────────────────────────────
ipcMain.handle('inspect-page', async () => {
  const tab = tabs.get(activeTabId);
  if (!tab) return null;
  return new PageInspector(tab.view.webContents).inspect();
});

// ── App menu ──────────────────────────────────────────────────────────────────
function buildMenu() {
  const template = [
    {
      label: 'File', submenu: [
        { label: 'New Tab',   accelerator: 'CmdOrCtrl+T', click: () => createTab() },
        { label: 'Close Tab', accelerator: 'CmdOrCtrl+W', click: () => closeTab(activeTabId) },
        { type: 'separator' }, { role: 'quit' },
      ],
    },
    {
      label: 'Navigate', submenu: [
        { label: 'Back',    accelerator: 'Alt+Left',    click: () => tabs.get(activeTabId)?.view.webContents.goBack() },
        { label: 'Forward', accelerator: 'Alt+Right',   click: () => tabs.get(activeTabId)?.view.webContents.goForward() },
        { label: 'Reload',  accelerator: 'CmdOrCtrl+R', click: () => tabs.get(activeTabId)?.view.webContents.reload() },
        { label: 'Address Bar', accelerator: 'CmdOrCtrl+L', click: () => send('focus-addressbar', {}) },
      ],
    },
    {
      label: 'View', submenu: [
        { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' },
        { type: 'separator' }, { role: 'togglefullscreen' },
        ...(DEV ? [{ role: 'toggleDevTools' }] : []),
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ── App lifecycle ─────────────────────────────────────────────────────────────
app.whenReady().then(() => {
  session.defaultSession.cookies.on('changed', () => {});
  createWindow();
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
app.on('before-quit', () => {
  for (const [, t] of tabs) t.agent.stop().catch(() => {});
});

