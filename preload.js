const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  storageGet: (key) => ipcRenderer.invoke('storage-get', { key }),
  storageSet: (key, value) => ipcRenderer.invoke('storage-set', { key, value }),
  storageDelete: (key) => ipcRenderer.invoke('storage-delete', { key }),
  storageList: (prefix) => ipcRenderer.invoke('storage-list', { prefix }),
  httpRequest: (opts) => ipcRenderer.invoke('http-request', opts),
  aiListModels: (config) => ipcRenderer.invoke('ai-list-models', config),
  aiTestConnection: (config) => ipcRenderer.invoke('ai-test-connection', config),
  aiChatCompletion: (config, messages) => ipcRenderer.invoke('ai-chat-completion', { config, messages }),
  aiChatWithTools: (config, messages, tools) => ipcRenderer.invoke('ai-chat-with-tools', { config, messages, tools }),
  webSearch: (query, maxResults) => ipcRenderer.invoke('web-search', { query, maxResults }),
  getStockPrices: (tickers) => ipcRenderer.invoke('get-stock-prices', { tickers }),
  getStockHistory: (ticker, range, interval) => ipcRenderer.invoke('get-stock-history', { ticker, range, interval }),
  openExternal: (url) => ipcRenderer.invoke('open-external', { url }),
  installUpdateNow: () => ipcRenderer.invoke('install-update-now'),
  onUpdateStatus: (callback) => ipcRenderer.on('update-status', (event, payload) => callback(payload)),
});
