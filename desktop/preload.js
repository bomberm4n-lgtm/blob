const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('blobDesktop', {
  isDesktop: true,
  isCovered: () => ipcRenderer.invoke('blob:is-covered'),
  onCovered: (cb) => { ipcRenderer.on('blob:covered', (_e, covered) => cb(!!covered)); },
  getSources: () => ipcRenderer.invoke('blob:get-sources'),
  selectSource: (id, audio) => ipcRenderer.invoke('blob:select-source', id, audio),
  getServer: () => ipcRenderer.invoke('blob:get-server'),
  setServer: (url) => ipcRenderer.invoke('blob:set-server', url),
  overlayOpen: (sourceId) => ipcRenderer.invoke('blob:overlay-open', sourceId),
  overlayDraw: (msg) => ipcRenderer.invoke('blob:overlay-draw', msg),
  overlayClose: () => ipcRenderer.invoke('blob:overlay-close'),
});
