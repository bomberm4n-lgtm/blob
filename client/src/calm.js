// Saves CPU and GPU: the animated profile effects stop while Blob isn't the window in use (or always, in light mode).
// The desktop app keeps running at full speed in the background so voices don't stutter, and without this it would
// also keep drawing every animation there, even minimized.
import { voice } from './voice';

const update = () => document.documentElement.classList.toggle('calm', !!voice.settings.light || !document.hasFocus());
window.addEventListener('focus', update);
window.addEventListener('blur', update);
voice.subscribe(update);
update();
