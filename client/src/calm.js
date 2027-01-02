// Saves CPU and GPU: the animated profile effects stop while Blob isn't the window in use (or always, in light mode).
// The desktop app keeps running at full speed in the background so voices don't stutter, and without this it would
// also keep drawing every animation there, even minimized.
import { voice } from './voice';

const update = () => document.documentElement.classList.toggle('calm', !!voice.settings.light || !document.hasFocus());
window.addEventListener('focus', update);
window.addEventListener('blur', update);
voice.subscribe(update);
update();

// Minimized or fully behind other windows: nobody is looking, so stop receiving and decoding other people's video (voices and stream sound go on).
// The desktop app always says "visible", but a minimized window on Windows shrinks to a tiny bar (160x28).
// Being covered is reported by the desktop app itself (0.3.3 and newer, see desktop/covered.js).
let covered = false;
const nobodyLooking = () => document.hidden || covered || (!!window.blobDesktop && window.outerHeight > 0 && window.outerHeight < 100);
let hiddenSince = 0;
const checkVideo = () => {
  if (!nobodyLooking()) hiddenSince = 0;
  else hiddenSince ||= Date.now();
  voice.pauseVideo(hiddenSince > 0 && Date.now() - hiddenSince > 3000); // not for a quick peek at another window
};
setInterval(checkVideo, 500);
for (const e of ['focus', 'resize']) window.addEventListener(e, checkVideo);
document.addEventListener('visibilitychange', checkVideo);
const setCovered = (on) => { covered = on; checkVideo(); };
window.blobDesktop?.onCovered?.(setCovered);
window.blobDesktop?.isCovered?.().then(setCovered).catch(() => {});
