// Preload for the drawing overlay window: it only receives strokes from the main window.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('blobOverlay', {
  onMessage: (cb) => ipcRenderer.on('blob:overlay-msg', (_e, msg) => cb(msg)),
});
