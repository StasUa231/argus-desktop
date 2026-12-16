const { app, BrowserWindow, ipcMain, safeStorage, shell } = require('electron');
const { autoUpdater } = require('electron-updater');
const path = require('path');
const fs = require('fs');
const { listModels, chatCompletion, testConnection, chatWithTools } = require('./providers');

const dataFile = () => path.join(app.getPath('userData'), 'argus-data.json');
const backupFile = () => path.join(app.getPath('userData'), 'argus-data.json.bak');

// Load the store, falling back to the .bak copy if the main file is corrupt
// or truncated (e.g. the app was killed mid-write). Returning {} on a parse
// error used to silently wipe every portfolio on the next save.
function loadStore(){
  for (const file of [dataFile(), backupFile()]){
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch (e) { /* try the next candidate */ }
  }
  return {};
}

// Atomic save: write to a temp file, keep the previous good file as .bak,
// then rename over the original. A crash mid-save can no longer truncate
// the only copy of the user's portfolios.
function saveStore(store){
  const file = dataFile();
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(store), 'utf-8');
  try { if (fs.existsSync(file)) fs.copyFileSync(file, backupFile()); } catch (e) { /* backup is best-effort */ }
  fs.renameSync(tmp, file);
}

// Every outbound request gets a timeout so a hung connection can't freeze
// a price refresh or an AI call forever.
const FETCH_TIMEOUT_MS = 30000;
function fetchWithTimeout(url, options){
  return fetch(url, { ...(options || {}), signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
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

  // Auto-update only makes sense in the packaged app; in dev (electron .)
  // there is no update feed and electron-updater just errors.
  if (app.isPackaged){
    setTimeout(() => { autoUpdater.checkForUpdates().catch(() => {}); }, 3000);
  }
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
    // Only https (plus http on localhost for local providers) — the renderer
    // should never be able to make the main process fetch arbitrary
    // internal/file URLs.
    const parsed = new URL(url);
    const isLocal = ['localhost', '127.0.0.1', '::1'].includes(parsed.hostname);
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocal)){
      return { ok: false, status: 0, json: null, text: 'Blocked non-https URL.' };
    }
    const r = await fetchWithTimeout(url, { method: method || 'GET', headers: headers || {}, body });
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
    const r = await fetchWithTimeout(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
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

// ---- Live prices: Yahoo Finance chart API (unofficial, no key). Best-effort,
// returns null per-ticker on failure rather than throwing, so one bad ticker
// doesn't break the whole portfolio refresh. NOTE: this endpoint is not a
// licensed commercial data feed — see PLAN.md before charging money at scale.
// Previous trading day close for the day-change percent. Yahoo's
// chartPreviousClose is the close BEFORE the requested chart range, so
// with range=5d it is about a week old and the "day" change was really
// a 5-day change. Correct sources, in order: meta.previousClose when
// Yahoo sends it, else the daily close series: the bar before the
// regular-market date, or the last bar when the market has not opened
// yet today (pre-market / weekend, price is still the last close).
function previousTradingClose(meta, timestamps, closes){
  if (meta && meta.previousClose != null && isFinite(meta.previousClose) && meta.previousClose > 0){
    return meta.previousClose;
  }
  if (!Array.isArray(timestamps) || !Array.isArray(closes)) return null;
  const bars = [];
  for (let i = 0; i < timestamps.length; i++){
    if (closes[i] != null && isFinite(closes[i]) && closes[i] > 0) bars.push({ t: timestamps[i], close: closes[i] });
  }
  if (!bars.length) return null;
  const marketTime = meta && meta.regularMarketTime;
  if (marketTime){
    const marketDay = new Date(marketTime * 1000).toISOString().slice(0, 10);
    const todayIdx = bars.findIndex(b => new Date(b.t * 1000).toISOString().slice(0, 10) === marketDay);
    if (todayIdx > 0) return bars[todayIdx - 1].close;
    if (todayIdx === 0) return null; // no earlier bar in range
    // No bar for the market date: last bar is the previous close.
    return bars[bars.length - 1].close;
  }
  return bars.length > 1 ? bars[bars.length - 2].close : null;
}
function computeDayChangePct(price, previousClose){
  return (previousClose && isFinite(previousClose) && previousClose > 0 && isFinite(price))
    ? ((price - previousClose) / previousClose) * 100
    : null;
}

async function fetchStockPrice(ticker){
  try {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?interval=1d&range=5d`;
    const r = await fetchWithTimeout(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (!r.ok) return null;
    const data = await r.json();
    const result = data && data.chart && data.chart.result && data.chart.result[0];
    const meta = result && result.meta;
    const price = meta && meta.regularMarketPrice;
    if (price == null || !isFinite(price)) { console.log(`[Argus] Yahoo: no price found for ${ticker}`); return null; }
    const time = meta.regularMarketTime;
    const date = time ? new Date(time * 1000).toISOString().slice(0, 10) : '';
    const quote = result.indicators && result.indicators.quote && result.indicators.quote[0];
    const previousClose = previousTradingClose(meta, result.timestamp, quote && quote.close);
    return {
      price,
      date,
      previousClose,
      dayChangePct: computeDayChangePct(price, previousClose),
      currency: meta.currency || 'USD',
      exchange: meta.exchangeName || '',
    };
  } catch (e) {
    console.error(`[Argus] Yahoo fetch failed for ${ticker}:`, e);
    return null;
  }
}

ipcMain.handle('get-stock-prices', async (event, { tickers }) => {
  // Dedupe and fetch in parallel — sequential fetching made a 20-holding
  // refresh take 20 round trips.
  const unique = [...new Set((tickers || []).map(t => String(t || '').trim().toUpperCase()).filter(Boolean))];
  const results = await Promise.all(unique.map(t => fetchStockPrice(t)));
  const out = {};
  unique.forEach((t, i) => { out[t] = results[i]; });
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
    const r = await fetchWithTimeout(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (!r.ok) return [];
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
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') shell.openExternal(url);
  } catch (e) { /* ignore malformed URLs */ }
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
