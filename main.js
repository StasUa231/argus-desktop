const { app, BrowserWindow, ipcMain, safeStorage, shell } = require('electron');
const { autoUpdater } = require('electron-updater');
const path = require('path');
const fs = require('fs');
const { listModels, chatCompletion, testConnection, chatWithTools } = require('./providers');

const dataFile = () => path.join(app.getPath('userData'), 'argus-data.json');

function loadStore(){
  try {
    return JSON.parse(fs.readFileSync(dataFile(), 'utf-8'));
  } catch (e) {
    return {};
  }
}

function saveStore(store){
  fs.writeFileSync(dataFile(), JSON.stringify(store), 'utf-8');
}

let store = {};

// ai-config holds the API key, so it's the one thing worth encrypting at rest.
// safeStorage uses the OS's own keychain/credential store under the hood.
function encryptForDisk(key, value){
  if (key !== 'ai-config') return value;
  if (!safeStorage.isEncryptionAvailable()) return value; // some Linux setups without a keyring
  try { return 'enc:' + safeStorage.encryptString(value).toString('base64'); }
  catch (e) { return value; }
}
function decryptFromDisk(key, value){
  if (key !== 'ai-config' || typeof value !== 'string' || !value.startsWith('enc:')) return value;
  try { return safeStorage.decryptString(Buffer.from(value.slice(4), 'base64')); }
  catch (e) { return value; }
}

let mainWindow = null;

function createWindow(){
  store = loadStore();

  mainWindow = new BrowserWindow({
    width: 1180,
    height: 820,
    backgroundColor: '#0B1220',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    }
  });
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  // ---- Auto-update: checks GitHub Releases in the background. No server to
  // run — publishing a new release on GitHub is the entire "deploy" step.
  // Silently does nothing if there's no internet or no releases published yet.
  const send = (channel, payload) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
  };
  autoUpdater.on('update-available', (info) => send('update-status', { status: 'available', version: info.version }));
  autoUpdater.on('update-not-available', () => send('update-status', { status: 'up-to-date' }));
  autoUpdater.on('download-progress', (p) => send('update-status', { status: 'downloading', percent: Math.round(p.percent) }));
  autoUpdater.on('update-downloaded', (info) => send('update-status', { status: 'ready', version: info.version }));
  autoUpdater.on('error', (err) => send('update-status', { status: 'error', message: String(err && err.message ? err.message : err) }));

  setTimeout(() => { autoUpdater.checkForUpdates().catch(() => {}); }, 3000);
}

// ---- Storage, matching the same get/set/delete/list contract the app already expects ----
ipcMain.handle('storage-get', (event, { key }) => {
  if (!(key in store)) throw new Error(`No value stored for "${key}"`);
  return { key, value: decryptFromDisk(key, store[key]), shared: false };
});

ipcMain.handle('storage-set', (event, { key, value }) => {
  store[key] = encryptForDisk(key, value);
  saveStore(store);
  return { key, value, shared: false };
});

ipcMain.handle('storage-delete', (event, { key }) => {
  delete store[key];
  saveStore(store);
  return { key, deleted: true, shared: false };
});

ipcMain.handle('storage-list', (event, { prefix }) => {
  const keys = Object.keys(store).filter(k => !prefix || k.startsWith(prefix));
  return { keys, prefix, shared: false };
});

// ---- Network: runs here in the main process, so it's real Node making the request,
// not a browser page — meaning there's no CORS restriction to work around. ----
ipcMain.handle('http-request', async (event, { url, method, headers, body }) => {
  try {
    const r = await fetch(url, { method: method || 'GET', headers: headers || {}, body });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch (e) { /* not JSON, leave null */ }
    return { ok: r.ok, status: r.status, json, text };
  } catch (err) {
    return { ok: false, status: 0, json: null, text: String(err && err.message ? err.message : err) };
  }
});

// ---- AI Provider Manager: the rest of the app talks to any provider through these three calls ----
ipcMain.handle('ai-list-models', async (event, config) => {
  return await listModels(config);
});

ipcMain.handle('ai-test-connection', async (event, config) => {
  return await testConnection(config);
});

ipcMain.handle('ai-chat-completion', async (event, { config, messages }) => {
  return await chatCompletion(config, messages);
});

ipcMain.handle('ai-chat-with-tools', async (event, { config, messages, tools }) => {
  return await chatWithTools(config, messages, tools);
});

// ---- Web search: implemented here (not via any single provider's tool), so it works
// no matter which AI provider is selected in Settings. Uses DuckDuckGo's lite HTML
// endpoint, which needs no API key. Best-effort — returns [] on failure rather than
// throwing, so callers can degrade gracefully instead of crashing.
async function webSearch(query, maxResults){
  try {
    const url = `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(query)}`;
    const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
    const html = await r.text();

    const results = [];
    const rowRegex = /<a[^>]+class="result-link"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?<td class="result-snippet">([\s\S]*?)<\/td>/g;
    let match;
    const strip = (s) => s.replace(/<[^>]+>/g, '').replace(/&amp;/g,'&').replace(/&#x27;/g,"'").replace(/&quot;/g,'"').trim();
    while ((match = rowRegex.exec(html)) && results.length < (maxResults || 6)){
      results.push({ title: strip(match[2]), url: match[1], snippet: strip(match[3]) });
    }
    return results;
  } catch (e) {
    return [];
  }
}

ipcMain.handle('web-search', async (event, { query, maxResults }) => {
  return await webSearch(query, maxResults);
});

// ---- Live prices: Stooq is free and needs no API key. Best-effort, returns
// null per-ticker on failure rather than throwing, so one bad ticker doesn't
// break the whole portfolio refresh.
async function fetchStockPrice(ticker){
  try {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?interval=1d&range=1d`;
    const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
    const data = await r.json();
    const result = data && data.chart && data.chart.result && data.chart.result[0];
    const price = result && result.meta && result.meta.regularMarketPrice;
    if (!price) { console.log(`[Argus] Yahoo: no price found for ${ticker}`, JSON.stringify(data).slice(0,300)); return null; }
    const time = result.meta.regularMarketTime;
    const date = time ? new Date(time * 1000).toISOString().slice(0, 10) : '';
    return { price, date };
  } catch (e) {
    console.error(`[Argus] Yahoo fetch failed for ${ticker}:`, e);
    return null;
  }
}

ipcMain.handle('get-stock-prices', async (event, { tickers }) => {
  const out = {};
  for (const t of tickers){
    out[t] = await fetchStockPrice(t);
  }
  return out;
});

// ---- Price history: weekly closes for the FIN 2010 finance metrics
// (beta, CAPM, volatility). Same Yahoo chart API as fetchStockPrice.
// Prefers adjusted closes (dividends/splits accounted for), falls back to
// raw closes. Returns [{date, close}] with null closes skipped.
// Best-effort — returns [] on failure rather than throwing, so the UI can
// show "couldn't fetch history" instead of crashing.
async function fetchStockHistory(ticker, range, interval){
  try {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?interval=${encodeURIComponent(interval || '1wk')}&range=${encodeURIComponent(range || '1y')}`;
    const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
    const data = await r.json();
    const result = data && data.chart && data.chart.result && data.chart.result[0];
    if (!result || !result.timestamp) return [];
    const quote = result.indicators && result.indicators.quote && result.indicators.quote[0];
    const adj = result.indicators && result.indicators.adjclose && result.indicators.adjclose[0];
    const closes = quote && quote.close;
    const adjCloses = adj && adj.adjclose;
    // Use adjusted closes when they line up with the timestamps, else raw closes.
    const series = (adjCloses && adjCloses.length === result.timestamp.length) ? adjCloses : closes;
    if (!series) return [];
    const out = [];
    for (let i = 0; i < result.timestamp.length; i++){
      const c = series[i];
      if (c == null || !isFinite(c)) continue;
      out.push({ date: new Date(result.timestamp[i] * 1000).toISOString().slice(0, 10), close: c });
    }
    return out;
  } catch (e) {
    console.error(`[Argus] Yahoo history failed for ${ticker}:`, e);
    return [];
  }
}

ipcMain.handle('get-stock-history', async (event, { ticker, range, interval }) => {
  return await fetchStockHistory(ticker, range, interval);
});

ipcMain.handle('open-external', (event, { url }) => {
  shell.openExternal(url);
});

ipcMain.handle('install-update-now', () => {
  autoUpdater.quitAndInstall();
});

app.whenReady().then(() => {
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
