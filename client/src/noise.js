// Microphone processor: input gain + noise suppression (DeepFilterNet3 / RNNoise) + noise gate (sensitivity).
import { RnnoiseWorkletNode, NoiseGateWorkletNode, loadRnnoise } from '@sapphi-red/web-noise-suppressor';
import rnnoiseWorkletUrl from '@sapphi-red/web-noise-suppressor/rnnoiseWorklet.js?url';
import noiseGateWorkletUrl from '@sapphi-red/web-noise-suppressor/noiseGateWorklet.js?url';
import rnnoiseWasmUrl from '@sapphi-red/web-noise-suppressor/rnnoise.wasm?url';
import rnnoiseSimdUrl from '@sapphi-red/web-noise-suppressor/rnnoise_simd.wasm?url';

let wasmPromise;
const getWasm = () => (wasmPromise ||= loadRnnoise({ url: rnnoiseWasmUrl, simdUrl: rnnoiseSimdUrl }));

// DeepFilterNet3 (open-source, Krisp-level AI noise suppression). Files are served by the Blob server itself.
let dfModulePromise;
const getDfModule = () => (dfModulePromise ||= (async () => {
  const res = await fetch('/dfn/df_bg.wasm');
  if (!res.ok) throw new Error('DeepFilterNet not found (' + res.status + ')');
  return WebAssembly.compileStreaming ? WebAssembly.compileStreaming(res).catch(async () => WebAssembly.compile(await (await fetch('/dfn/df_bg.wasm')).arrayBuffer())) : WebAssembly.compile(await res.arrayBuffer());
})().catch((e) => { dfModulePromise = null; throw e; }));
export const preloadDeepFilter = () => getDfModule().catch(() => {});

const AI_MAX_LOAD = 0.6; // share of real time the AI may use before we switch to the light one

export class BlobMicProcessor {
  name = 'blob-mic';
  processedTrack = undefined;

  constructor(settings) {
    this.settings = settings;
  }

  async init(opts) {
    await this.build(opts.track);
  }

  async restart(opts) {
    await this.destroy();
    await this.build(opts.track);
  }

  async build(track) {
    const s = this.settings;
    const ctx = new AudioContext({ sampleRate: 48000 });
    this.ctx = ctx;
    const src = ctx.createMediaStreamSource(new MediaStream([track]));
    this.mode = s.noise === 'off' || s.noise === 'browser' ? s.noise : null;
    this.gain = ctx.createGain();
    this.gain.gain.value = s.inputGain ?? 1;
    this.preAi = this.gain; // mic after the input volume, before any noise removal
    let node = src;
    node.connect(this.gain);
    node = this.gain;
    let useRnnoise = s.noise === 'rnnoise';
    if (s.noise === 'deepfilter') {
      try {
        const [wasmModule] = await Promise.all([getDfModule(), ctx.audioWorklet.addModule('/dfn/worklet.js?v=2')]);
        const dfn = new AudioWorkletNode(ctx, 'deepfilternet-processor', {
          numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: 'explicit',
          processorOptions: { wasmModule, attenuationLimit: s.dfAtten ?? 60 },
        });
        // The worklet tells us if the AI really started; if not it would pass raw (noisy) audio through.
        const status = await new Promise((resolve) => {
          const timer = setTimeout(() => resolve({ type: 'blob-timeout' }), 4000);
          dfn.port.onmessage = (e) => { if (e.data?.type?.startsWith('blob-')) { clearTimeout(timer); resolve(e.data); } };
        });
        if (status.type !== 'blob-ready') throw new Error('DeepFilterNet did not start: ' + (status.message || status.type));
        // Too slow for two checks in a row (~6 s): this PC can't run the AI right now.
        let slow = 0;
        dfn.port.onmessage = (e) => {
          if (e.data?.type !== 'blob-load') return;
          this.aiLoad = e.data.load;
          slow = e.data.load > AI_MAX_LOAD ? slow + 1 : 0;
          if (slow === 2) this.onSlow?.();
        };
        this.dfn = dfn;
        node.connect(dfn);
        node = dfn;
        this.mode = 'deepfilter';
      } catch (err) {
        console.warn('DeepFilterNet failed, falling back to RNNoise', err);
        useRnnoise = true;
      }
    }
    if (useRnnoise) {
      this.mode = s.noise === 'deepfilter' ? 'rnnoise-fallback' : 'rnnoise';
      const [wasmBinary] = await Promise.all([getWasm(), ctx.audioWorklet.addModule(rnnoiseWorkletUrl)]);
      this.rnnoise = new RnnoiseWorkletNode(ctx, { wasmBinary, maxChannels: 1 });
      node.connect(this.rnnoise);
      node = this.rnnoise;
    }
    this.preGate = node; // what the noise gate "sees" (after volume + AI)
    // The gate on top of DeepFilterNet chops words (the AI already silences the gaps), so it's skipped there.
    if (s.gateEnabled && this.mode !== 'deepfilter') {
      await ctx.audioWorklet.addModule(noiseGateWorkletUrl);
      const gate = new NoiseGateWorkletNode(ctx, { openThreshold: s.gateDb ?? -50, closeThreshold: (s.gateDb ?? -50) - 5, holdMs: 200, maxChannels: 1 });
      node.connect(gate);
      node = gate;
    }
    if (s.voiceOnly !== false) {
      const an = ctx.createAnalyser();
      an.fftSize = 1024;
      an.smoothingTimeConstant = 0;
      node.connect(an);
      const delay = ctx.createDelay(0.2);
      delay.delayTime.value = 0.04;
      this.gateOpen = false; // read by the speaking light
      const vgate = ctx.createGain();
      vgate.gain.value = 0;
      node.connect(delay).connect(vgate);
      node = vgate;
      const check = createVoiceCheck(an, { need: 3, of: 5 }); // stricter than the ring: it decides what others hear
      const autoThr = createAutoThreshold();
      let lastVoice = 0;
      let lastSure = -1e9;
      let open = false;
      this.vadTimer = setInterval(() => {
        const { db, voice, maybe } = check();
        const thr = autoThr(db);
        const now = performance.now();
        if (db > Math.min(thr, -45)) {
          if (voice) lastVoice = lastSure = now;
          else if (maybe && now - lastSure < 1500) lastVoice = now; // mid-sentence: accept weaker evidence
        }
        const want = now - lastVoice < 600; // keep open through pauses, weak words and long "ssss"
        if (want !== open) {
          open = this.gateOpen = want;
          const t = ctx.currentTime;
          vgate.gain.cancelScheduledValues(t);
          vgate.gain.setTargetAtTime(open ? 1 : 0, t, open ? 0.005 : 0.06); // softer close
        }
      }, 20);
    }
    // Force true mono: some processors output 2 channels with only the left one filled (left-ear-only audio).
    // 'discrete' keeps channel 0 only; a mono node then plays in both ears.
    const mono = ctx.createGain();
    mono.channelCount = 1;
    mono.channelCountMode = 'explicit';
    mono.channelInterpretation = 'discrete';
    node.connect(mono);
    node = mono;
    this.out = node; // what everyone else hears
    const dest = ctx.createMediaStreamDestination();
    node.connect(dest);
    this.processedTrack = dest.stream.getAudioTracks()[0];
    if (ctx.state === 'suspended') await ctx.resume().catch(() => {});
    this.onRebuilt?.(); // the output track is a new one: whoever listens to it must switch over
  }

  setGain(v) {
    if (this.gain) this.gain.gain.value = v;
  }

  async destroy() {
    clearInterval(this.vadTimer);
    this.gateOpen = undefined;
    try { this.rnnoise?.destroy?.(); } catch { /* ignore */ }
    this.rnnoise = null;
    try { this.dfn?.disconnect(); } catch { /* ignore */ }
    this.dfn = null;
    await this.ctx?.close().catch(() => {});
    this.ctx = null;
  }
}

// Instant speaking detector: measures the audio that ACTUALLY goes out to others (after suppression/gate).
// Lights up as soon as there is sound and turns off ~150 ms after it stops.
// Is this sound a human voice? Voice concentrates its energy in 250–3500 Hz and is tonal (harmonic);
// fans, wind, breathing and sniffs are spread-out noise. Measured on test audio: voice ~71% of loud frames,
// fan 7%, wind 8%, sniff 0%. Requiring 2 of the last 3 frames removes the stray false positives.
// A deep voice close to the mic has most of its energy BELOW 250 Hz, so with less than half in the band the frame
// also counts when it repeats at a human pitch (60-400 Hz). "maybe" is the same without the pitch proof: only good
// for keeping an already open gate open. Just lowering the 0.5 limit would let wind and mic puffs through.
export function createVoiceCheck(analyser, { need = 2, of = 3 } = {}) {
  const fd = new Float32Array(analyser.frequencyBinCount);
  const td = new Float32Array(analyser.fftSize);
  const binHz = analyser.context.sampleRate / analyser.fftSize;
  const lo = Math.round(250 / binHz), hi = Math.round(3500 / binHz), top = Math.min(fd.length, Math.round(8000 / binHz));
  const recent = [], soft = [];
  // How strongly the frame repeats at a human pitch, 0..1 (autocorrelation at 1/8 of the sample rate).
  const small = new Float32Array(td.length >> 3);
  const pitch = () => {
    const n = small.length, rate = analyser.context.sampleRate / 8;
    let mean = 0;
    for (let i = 0; i < n; i++) {
      let sum = 0;
      for (let k = 0; k < 8; k++) sum += td[i * 8 + k];
      small[i] = sum / 8;
      mean += small[i] / n;
    }
    for (let i = 0; i < n; i++) small[i] -= mean;
    let best = 0;
    for (let lag = Math.floor(rate / 400); lag <= Math.ceil(rate / 60) && lag < n - 24; lag++) {
      let c = 0, a = 1e-12, b = 1e-12;
      for (let i = 0; i + lag < n; i++) { c += small[i] * small[i + lag]; a += small[i] ** 2; b += small[i + lag] ** 2; }
      best = Math.max(best, c / Math.sqrt(a * b));
    }
    return best;
  };
  return () => {
    analyser.getFloatTimeDomainData(td);
    let e = 0;
    for (const v of td) e += v * v;
    const db = 10 * Math.log10(e / td.length + 1e-12);
    analyser.getFloatFrequencyData(fd);
    let tot = 0, band = 0, ls = 0, am = 0, cnt = 0;
    for (let k = 2; k < top; k++) {
      const p = 10 ** (fd[k] / 10);
      tot += p;
      if (k >= lo && k <= hi) { band += p; ls += Math.log(p + 1e-20); am += p; cnt++; }
    }
    const share = band / (tot || 1);
    const frameMaybe = share > 0.15 && Math.exp(ls / cnt) / (am / cnt + 1e-20) < 0.15;
    recent.push(frameMaybe && (share > 0.5 || pitch() > 0.8));
    soft.push(frameMaybe);
    if (recent.length > of) { recent.shift(); soft.shift(); }
    return { db, voice: recent.filter(Boolean).length >= need, maybe: soft.filter(Boolean).length >= need };
  };
}

// Automatic voice detection: the background-noise level is the quietest 15% of the last ~3 s of audio
// (a fan is constant, speech comes and goes). Only sound clearly above it (+12 dB) counts as talking.
export function createAutoThreshold(windowSize = 150) {
  const hist = [];
  return (db) => {
    hist.push(db);
    if (hist.length > windowSize) hist.shift();
    const sorted = [...hist].sort((x, y) => x - y);
    const floor = sorted[Math.floor(sorted.length * 0.15)];
    return Math.max(floor + 12, -75);
  };
}

// thresholdDb can be a number or a function (read on every check, so slider changes apply instantly).
// auto(): when true, the threshold comes from the noise-floor tracker instead.
// gate(): whether the voice-only gate is letting the mic through right now (undefined = that gate is off).
// With the gate, the light simply follows it, so it's on exactly when others can hear you. Without it, the light needs
// a voice in the last 0.8 s. Either way it stays on between words and turns off ~0.6 s after you go quiet.
export function startSpeakingDetector(mediaStreamTrack, onChange, { thresholdDb = -50, releaseMs = 600, auto = () => false, gate = () => undefined } = {}) {
  const limit = typeof thresholdDb === 'function' ? thresholdDb : () => thresholdDb;
  const autoThr = createAutoThreshold();
  let warm = 0; // ignore the first ~0.3 s while the noise level is being learned
  const ctx = new AudioContext();
  const an = ctx.createAnalyser();
  an.fftSize = 1024;
  an.smoothingTimeConstant = 0;
  ctx.createMediaStreamSource(new MediaStream([mediaStreamTrack])).connect(an);
  const check = createVoiceCheck(an);
  let on = false;
  let lastLoud = -1e9;
  let lastVoice = -1e9;
  const id = setInterval(() => {
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    const { db, voice } = check();
    const now = performance.now();
    const a = autoThr(db);
    warm++;
    // Capped at -45: when someone talks without pausing, the "noise level" climbs up to their own voice.
    const loud = db > (auto() ? (warm < 15 ? Infinity : Math.min(a, -45)) : limit());
    if (loud) lastLoud = now;
    if (loud && voice) lastVoice = now;
    const next = (gate() ?? now - lastVoice < 800) && now - lastLoud < releaseMs;
    if (next !== on) { on = next; onChange(on); }
  }, 20);
  return () => { clearInterval(id); ctx.close().catch(() => {}); if (on) onChange(false); };
}

// Mic test for the settings screen: same capture constraints and the SAME processing chain as a call.
// Reports three levels (dB): before the AI, what the gate sees, and what others actually hear.
export async function startMicTest(settings, { onLevels, monitor = false, outputDevice } = {}) {
  const s = settings;
  const stream = await navigator.mediaDevices.getUserMedia({ audio: {
    deviceId: s.inputDevice ? { exact: s.inputDevice } : undefined,
    echoCancellation: s.echo, autoGainControl: s.agc, noiseSuppression: s.noise === 'browser', channelCount: 1,
  } });
  const track = stream.getAudioTracks()[0];
  const proc = new BlobMicProcessor({ ...s });
  await proc.build(track);
  const ctx = proc.ctx;
  const mk = (node) => { const a = ctx.createAnalyser(); a.fftSize = 1024; node.connect(a); return a; };
  const an = { raw: mk(proc.preAi), gate: mk(proc.preGate), out: mk(proc.out) };
  const buf = new Float32Array(1024);
  const db = (a) => { a.getFloatTimeDomainData(buf); let sum = 0; for (const v of buf) sum += v * v; return Math.max(-100, 20 * Math.log10(Math.sqrt(sum / buf.length) + 1e-9)); };
  // "Hear yourself": play exactly what others hear on your output device.
  const mon = ctx.createGain();
  mon.gain.value = monitor ? 1 : 0;
  proc.out.connect(mon).connect(ctx.destination);
  if (outputDevice && ctx.setSinkId) ctx.setSinkId(outputDevice).catch(() => {});
  let raf;
  const autoThr = createAutoThreshold();
  const tick = () => {
    const out = db(an.out);
    const auto = autoThr(out);
    onLevels({ raw: db(an.raw), gate: db(an.gate), out, mode: proc.mode, thr: s.vadAuto === false ? s.gateDb : auto });
    raf = requestAnimationFrame(tick);
  };
  tick();
  return {
    mode: proc.mode,
    setMonitor: (on) => { mon.gain.value = on ? 1 : 0; },
    setGain: (g) => proc.setGain(g),
    stop: () => { cancelAnimationFrame(raf); stream.getTracks().forEach((t) => t.stop()); proc.destroy(); },
  };
}

// Microphone level meter (for the settings screen).
export async function startMicMeter(deviceId, onLevel) {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: deviceId ? { deviceId: { exact: deviceId } } : true });
  const ctx = new AudioContext();
  const an = ctx.createAnalyser();
  an.fftSize = 1024;
  ctx.createMediaStreamSource(stream).connect(an);
  const buf = new Float32Array(an.fftSize);
  let raf;
  const tick = () => {
    an.getFloatTimeDomainData(buf);
    let sum = 0;
    for (const v of buf) sum += v * v;
    const db = 20 * Math.log10(Math.sqrt(sum / buf.length) + 1e-8);
    onLevel(Math.max(-100, db));
    raf = requestAnimationFrame(tick);
  };
  tick();
  return () => {
    cancelAnimationFrame(raf);
    stream.getTracks().forEach((t) => t.stop());
    ctx.close();
  };
}
