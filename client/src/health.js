// Why is a voice cutting? Every Blob watches its own PC and internet and tells the others (see voice.js, 'health'),
// so whoever hears a broken voice can name the side and the likely cause.

// CPU state of the whole PC (Chromium's Compute Pressure API; it reports while the mic is in use) plus freezes.
export class PcWatch {
  state = 'nominal';
  since = 0;
  busyUntil = 0;
  frozeAt = 0;

  start() {
    this.stop();
    let last = performance.now();
    this.timer = setInterval(() => {
      const now = performance.now();
      if (now - last > 1500) this.frozeAt = now; // a 0.5 s timer came over a second late
      last = now;
      if (this.state === 'critical' && now - this.since > 2000) this.busyUntil = now + 5000; // not just a short spike
    }, 500);
    if (!globalThis.PressureObserver) return;
    try {
      this.observer = new PressureObserver((records) => {
        const s = records.at(-1).state;
        if (s !== this.state) { this.state = s; this.since = performance.now(); }
      });
      this.observer.observe('cpu', { sampleInterval: 1000 }).catch(() => {});
    } catch { /* not supported here: freezes still count */ }
  }

  stop() {
    clearInterval(this.timer);
    this.observer?.disconnect();
    this.observer = null;
    this.state = 'nominal';
    this.busyUntil = this.frozeAt = 0;
  }

  get busy() {
    const now = performance.now();
    return now < this.busyUntil || (this.frozeAt > 0 && now - this.frozeAt < 10_000);
  }
}

export const CUT_MIN = 0.05; // share of the voice missing in ~3 s before we call it "cutting"
const LOSS_MIN = 0.02;
const SLOW_RTT = 250; // ms

// me / them: { pc: overloaded?, up: share of their sent voice packets lost, rtt: ms }, them = null if their Blob is old.
// lost: share of the packets of that voice that never reached me. Returns { where: 'pc' | 'net' | '?', who: [ids] }.
export function findCause({ myId, theirId, me, them, lost }) {
  const pcs = [them?.pc && theirId, me.pc && myId].filter(Boolean);
  const theirNet = them && (them.up > LOSS_MIN || them.rtt > SLOW_RTT);
  // Packets really lost on the way point at the internet more than at a busy PC.
  if (theirNet && them.up > LOSS_MIN && !them.pc) return { where: 'net', who: [theirId] };
  if (pcs.length) return { where: 'pc', who: pcs };
  if (theirNet) return { where: 'net', who: [theirId] };
  if (me.rtt > SLOW_RTT || (them && lost > LOSS_MIN)) return { where: 'net', who: [myId] }; // left them fine, got lost after
  return { where: '?', who: [] };
}

export const cleanCause = (c) => ({
  where: ['pc', 'net'].includes(c?.where) ? c.where : '?',
  who: Array.isArray(c?.who) ? c.who.filter((x) => typeof x === 'string').slice(0, 2) : [],
});

// nameOf(id) -> "your" or "Ana's"
export function causeText(cause, nameOf) {
  if (!cause?.who?.length) return 'Cause unknown: the voice arrived late (internet or Tailscale)';
  const who = cause.who.map(nameOf).join(' and ');
  return 'Likely: ' + (cause.where === 'pc' ? `${who} PC is overloaded` : `${who} internet is losing or delaying the voice`);
}
