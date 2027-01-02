// Tells the page when nobody can see the Blob window (fully covered by other windows, or minimized), so it can stop the
// video. The page itself can't know: backgroundThrottling is off to keep voices smooth, and that also makes Chromium
// report it as always visible. So a 1-pixel helper view in the same window keeps the normal detection and passes it on.
const { WebContentsView, ipcMain } = require('electron');

const HELPER = 'data:text/html,' + encodeURIComponent(
  '<title>visible</title><script>const f=()=>{document.title=document.visibilityState};document.addEventListener("visibilitychange",f);f()</script>');

function watchCovered(win) {
  let covered = false;
  ipcMain.removeHandler('blob:is-covered');
  ipcMain.handle('blob:is-covered', () => covered);
  const attach = () => {
    const view = new WebContentsView();
    view.setBackgroundColor('#00000000');
    win.contentView.addChildView(view);
    view.setBounds({ x: 0, y: 0, width: 1, height: 1 });
    view.webContents.on('page-title-updated', (_e, title) => {
      if (win.isDestroyed() || (title === 'hidden') === covered) return;
      covered = title === 'hidden';
      win.webContents.send('blob:covered', covered);
    });
    view.webContents.loadURL(HELPER).then(() => {
      // Without this it stays "hidden" forever (tested).
      view.setVisible(false);
      view.setVisible(true);
      if (win.isFocused()) win.webContents.focus(); // typing must keep going to Blob, not to the helper
    }).catch(() => {});
    win.once('closed', () => view.webContents?.close());
  };
  // Must be added once the window is on screen.
  if (win.isVisible()) attach(); else win.once('show', () => setTimeout(() => { if (!win.isDestroyed()) attach(); }, 500));
}

module.exports = { watchCovered };
