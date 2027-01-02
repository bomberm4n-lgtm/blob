// Manages the voice connection (LiveKit): microphone, screen, camera, soundboard and per-user volumes.
import { Room, RoomEvent, Track, createLocalAudioTrack, createLocalVideoTrack, VideoPresets, DisconnectReason } from 'livekit-client';
import { api } from './api';
import { screenAudioExcludesBlob, noPcAudioReason } from './screenAudio';
import { BlobMicProcessor, startSpeakingDetector, preloadDeepFilter } from './noise';
import { preferHardwareH264, canDecodeOnGpu } from './hwCodec';
import { PcWatch, findCause, cleanCause, CUT_MIN } from './health';
import { STROKE_LIFE_MS, STROKE_WIDTH, strokeHit } from './draw';

const SETTINGS_KEY = 'blob_settings';
const CONN_LOG_KEY = 'blob_conn_log';
const loadConnLog = () => { try { const l = JSON.parse(localStorage.getItem(CONN_LOG_KEY)); return Array.isArray(l) ? l : []; } catch { return []; } };
const defaults = {
  inputDevice: '', outputDevice: '', videoDevice: '',
  noise: 'deepfilter', // 'deepfilter' | 'rnnoise' | 'browser' | 'off'
  noiseV: 2,
  echo: true, agc: true,
  gateEnabled: false, gateDb: -50,
  light: false, // light mode: lighter noise AI, no animations
  vadAuto: true, // automatic voice detection (noise-floor based)
  voiceOnly: true, // only transmit voice-like sound (cuts sniffs, breathing, wind)
  inputGain: 1,
  userVolumes: {}, // userId -> 0..2
  userMuted: {}, // userId -> bool (muted just for me)
  streamVolumes: {}, // userId -> 0..2
  soundVolume: 0.6,
  pttEnabled: false, pttKey: 'KeyV',
  share: { res: '1080', fps: 60, bitrate: 8, codec: 'h264', hint: 'motion', audio: true, allowDraw: true },
};

function loadSettings() {
  try {
    const s = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
    // Migration: users on RNNoise move to DeepFilterNet (better).
    if (s.noiseV !== 2) { if (!s.noise || s.noise === 'rnnoise') s.noise = 'deepfilter'; s.noiseV = 2; }
    return { ...defaults, ...s, share: { ...defaults.share, ...(s.share || {}) } };
  } catch {
    return { ...defaults };
  }
}

export const SHARE_RESOLUTIONS = {
  '480': { w: 854, h: 480, label: '480p' },
  '720': { w: 1280, h: 720, label: '720p' },
  '1080': { w: 1920, h: 1080, label: '1080p' },
  '1440': { w: 2560, h: 1440, label: '1440p (2K)' },
  '2160': { w: 3840, h: 2160, label: '2160p (4K)' },
  source: { w: 0, h: 0, label: 'Source (native)' },
};

class VoiceManager {
  room = null;
  channelId = null;
  serverId = null;
  status = 'idle'; // idle | connecting | connected | reconnecting
  muted = false;
  deafened = false;
  speaking = new Set();
  lkSpeaking = new Set(); // server-side detection (fallback)
  spk = new Map(); // identity -> expires at (ms) — instant detection sent by each client
  draws = new Map(); // streamer identity -> Map(strokeId -> { id, from, c, w, pts: [[x, y]], end })
  drawAllowed = {}; // streamer identity -> false when that streamer turned drawing off
  drawOverlay = {}; // streamer identity -> true when their strokes are painted on their real screen (and so in the video)
  overlayActive = false; // my own desktop overlay is up
  drawOut = new Map(); // strokeId -> points not sent yet (batched ~every 40 ms)
  spkCapable = new Set(); // clients that send instant detection
  localSpeaking = false;
  inAway = false; // currently in the AWAY channel (forced mute + deafen)
  micMode = null; // which processing the call mic really uses: deepfilter | rnnoise | rnnoise-fallback | browser | raw
  joinedAt = null; // when this call started (for the call timer)
  watching = new Set(); // userIds whose screens I'm watching
  decoders = new Map(); // userId -> how their stream is being decoded here (see checkDecoders)
  showOwnStream = false; // my own stream's preview, only after I click to see it
  aiSlow = false; // the noise AI couldn't keep up on this PC, so the light one is used until the app restarts
  cuts = new Map(); // userId -> voice quality counters (see checkVoices)
  pcWatch = new PcWatch();
  myHealth = { pc: false, up: 0, rtt: 0, gap: 0 };
  health = new Map(); // userId -> the same, as told by their Blob
  cutting = new Map(); // userId -> { pct, cause, at } voices that are breaking up right now
  rejoinToken = 0; // changes whenever the user joins or leaves by hand, which cancels an automatic rejoin
  connLog = loadConnLog(); // recent connection drops, mine and other people's: [{ id, name, at, secs, frozen, lost }]
  settings = loadSettings();
  ping = null;
  error = null;
  version = 0;
  listeners = new Set();
  audioEls = new Map();
  socket = null;
  sounds = new Set();

  subscribe = (fn) => { this.listeners.add(fn); return () => this.listeners.delete(fn); };
  getVersion = () => this.version;
  emit() { this.version++; for (const l of this.listeners) l(); }

  saveSettings(patch) {
    if ('noise' in patch || 'light' in patch) this.aiSlow = false; // the user chose again: give the AI another chance
    this.settings = { ...this.settings, ...patch };
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(this.settings));
    this.emit();
  }

  get local() { return this.room?.localParticipant; }

  participants() {
    if (!this.room) return [];
    return [this.room.localParticipant, ...this.room.remoteParticipants.values()];
  }

  pushState() {
    if (!this.socket) return;
    this.socket.send({
      t: 'voice',
      state: this.channelId ? {
        channelId: this.channelId, muted: this.muted || this.deafened, deafened: this.deafened,
        streaming: !!this.local?.isScreenShareEnabled, video: !!this.local?.isCameraEnabled,
      } : null,
    });
  }

  // isAway: the AWAY channel — you're fully muted AND deafened there; going back to any other channel restores both.
  // auto: called by autoRejoin, not by the user.
  async join(channelId, serverId, isAway = false, auto = false) {
    if (this.channelId === channelId && this.room) return;
    const rejoin = this.rejoinToken;
    const wasAway = this.inAway;
    this.inAway = isAway;
    if (isAway) { this.muted = true; this.deafened = true; }
    else if (wasAway) { this.muted = false; this.deafened = false; }
    // Switching rooms: play a "leaving" swoop now; the join chime plays once the new room connects.
    if (this.channelId && this.channelId !== channelId) this.playUiSound('switch');
    await this.leave(true, auto);
    this.channelId = channelId;
    this.serverId = serverId;
    this.status = 'connecting';
    this.error = null;
    this.emit();
    try {
      if (this.settings.noise === 'deepfilter') preloadDeepFilter(); // download the AI model while connecting
      const { token, url } = await api('/api/voice/token?channelId=' + channelId);
      if (auto && rejoin !== this.rejoinToken) return; // hung up or joined something else meanwhile
      const room = new Room({
        adaptiveStream: false,
        dynacast: true,
        webAudioMix: true,
        disconnectOnPageLeave: true,
      });
      this.room = room;
      this.bindRoom(room);
      await room.connect(url, token, { autoSubscribe: false });
      if (this.room !== room) return room.disconnect();
      // Auto-subscribe to audio (voice) only; screens only after clicking "Watch".
      for (const p of room.remoteParticipants.values()) for (const pub of p.trackPublications.values()) this.autoSub(pub);
      if (this.settings.outputDevice) await room.switchActiveDevice('audiooutput', this.settings.outputDevice).catch(() => {});
      try {
        await this.publishMic();
      } catch (micErr) {
        console.warn('No microphone', micErr);
        this.muted = true;
        this.error = 'Microphone unavailable (' + micErr.message + '). You joined listen-only.';
      }
      this.status = 'connected';
      this.joinedAt = Date.now();
      if (isAway || wasAway) await this.setDeafened(this.deafened, true);
      this.playUiSound('join');
      this.pushState();
      this.emit();
      this.startPing();
    } catch (e) {
      console.error(e);
      this.error = 'Failed to connect to voice: ' + (e.message || e);
      if (auto && rejoin !== this.rejoinToken) return;
      await this.leave(true, auto);
      this.error = 'Failed to connect to voice: ' + (e.message || e);
      this.emit();
    }
  }

  autoSub(pub) {
    if (pub.source === Track.Source.Microphone) pub.setSubscribed(true);
    else if (pub.source === Track.Source.Camera) pub.setSubscribed(true);
  }

  bindRoom(room) {
    const e = () => this.emit();
    room
      .on(RoomEvent.TrackPublished, (pub, p) => {
        this.autoSub(pub);
        if ((pub.source === Track.Source.ScreenShare || pub.source === Track.Source.ScreenShareAudio) && this.watching.has(p.identity)) pub.setSubscribed(true);
        e();
      })
      .on(RoomEvent.TrackUnpublished, e)
      .on(RoomEvent.TrackSubscribed, (track, pub, p) => {
        if (track.kind === Track.Kind.Audio) {
          const el = track.attach();
          el.dataset.sid = track.sid;
          document.body.appendChild(el);
          this.audioEls.set(track.sid, el);
          this.applyVolume(p);
        }
        e();
      })
      .on(RoomEvent.TrackUnsubscribed, (track) => {
        track.detach().forEach((el) => el.remove());
        this.audioEls.delete(track.sid);
        e();
      })
      .on(RoomEvent.ParticipantConnected, (p) => {
        this.playUiSound('join');
        this.applyVolume(p);
        if (this.shareInfo) this.sendDrawPerm(); // late joiners learn whether they may draw on my stream
        e();
      })
      .on(RoomEvent.ParticipantDisconnected, (p) => {
        // LiveKit also says "everybody left" when MY connection drops and comes back. Forgetting the streams I was
        // watching here used to close them for good, so only forget someone who stays away.
        setTimeout(() => { if (!this.room?.remoteParticipants.has(p.identity)) this.watching.delete(p.identity); }, 120_000);
        this.playUiSound('leave');
        e();
      })
      .on(RoomEvent.ActiveSpeakersChanged, (speakers) => {
        this.lkSpeaking = new Set(speakers.map((s) => s.identity));
        this.updateSpeaking();
      })
      .on(RoomEvent.TrackMuted, e)
      .on(RoomEvent.TrackUnmuted, e)
      .on(RoomEvent.LocalTrackPublished, e)
      .on(RoomEvent.LocalTrackUnpublished, (pub) => {
        if (pub.source === Track.Source.ScreenShare) this.pushState();
        e();
      })
      .on(RoomEvent.DataReceived, (payload, p) => {
        try {
          const m = JSON.parse(new TextDecoder().decode(payload));
          if (m.t === 'sound') this.playSoundLocal(m.url, m.vol, p?.identity);
          if ((m.t === 'draw' || m.t === 'drawclear' || m.t === 'drawperm' || m.t === 'drawerase') && p) this.onDrawMessage(m, p.identity);
          if (m.t === 'conn' && p) this.addConnLog({ id: p.identity, name: p.name, at: Date.now(), kind: m.kind === 'ai' ? 'ai' : undefined, secs: m.secs, frozen: m.frozen, lost: !!m.lost });
          if (m.t === 'health' && p) this.health.set(p.identity, { pc: !!m.pc, up: +m.up || 0, rtt: +m.rtt || 0, gap: +m.gap || 0, at: performance.now() });
          if (m.t === 'hear' && p && m.who === this.local?.identity && Number.isFinite(m.pct)) {
            this.cutting.set(m.who, { pct: Math.max(0, Math.min(100, Math.round(m.pct))), cause: cleanCause(m.cause), at: performance.now(), by: p.identity });
            e();
          }
          if (m.t === 'spk' && p) {
            this.spkCapable.add(p.identity);
            if (m.on) this.spk.set(p.identity, Date.now() + 1500); else this.spk.delete(p.identity);
            this.updateSpeaking();
          }
        } catch { /* ignore */ }
      })
      .on(RoomEvent.Reconnecting, () => { this.dropAt ??= Date.now(); this.status = 'reconnecting'; e(); })
      .on(RoomEvent.Reconnected, () => {
        this.status = 'connected';
        this.syncMicMute().catch((err) => console.warn('mic mute sync failed', err));
        // The mic may have been restarted: listen to the new one, or the speaking light stays off until you rejoin.
        const mic = this.micTrack();
        if (mic) this.startLocalDetector(mic);
        for (const p of room.remoteParticipants.values()) {
          for (const pub of p.trackPublications.values()) this.autoSub(pub);
          if (this.watching.has(p.identity)) this.watch(p.identity, true);
        }
        if (this.shareInfo) this.sendDrawPerm();
        this.reportDrop();
        e();
      })
      .on(RoomEvent.Disconnected, (reason) => {
        if (this.room !== room) return;
        const back = { channelId: this.channelId, serverId: this.serverId, away: this.inAway, watching: [...this.watching], sharing: !!this.shareInfo };
        const dropAt = this.dropAt ?? Date.now();
        this.leave(true).then(() => {
          if (reason === DisconnectReason.DUPLICATE_IDENTITY) { this.error = 'You joined the call from another window or device.'; return this.emit(); }
          if ([DisconnectReason.CLIENT_INITIATED, DisconnectReason.PARTICIPANT_REMOVED, DisconnectReason.ROOM_DELETED].includes(reason)) return;
          this.dropAt = dropAt;
          return this.autoRejoin(back);
        });
      })
      .on(RoomEvent.MediaDevicesError, (err) => { this.error = 'Device error: ' + err.message; e(); });
  }

  // The connection was lost for good (LiveKit gave up): get back into the same call and the same streams.
  async autoRejoin(back) {
    const token = this.rejoinToken;
    for (const wait of [500, 2000, 5000, 10_000, 15_000, 30_000]) {
      this.error = 'Connection lost. Getting you back into the call…';
      this.emit();
      await new Promise((r) => setTimeout(r, wait));
      if (token !== this.rejoinToken) return;
      await this.join(back.channelId, back.serverId, back.away, true);
      if (token !== this.rejoinToken) return;
      if (this.status !== 'connected') continue;
      for (const uid of back.watching) this.watch(uid, true);
      if (back.sharing) this.error = 'Your connection dropped and your stream stopped. Start it again.';
      this.reportDrop(true);
      return this.emit();
    }
    this.dropAt = null;
    this.error = 'Connection lost. Join the call again.';
    this.emit();
  }

  // Everyone in the call gets a note of whose connection dropped, so nobody has to guess which side it was.
  reportDrop(lost = false) {
    if (!this.dropAt || !this.local) return;
    const secs = Math.max(1, Math.round((Date.now() - this.dropAt) / 1000));
    const frozen = this.freeze && this.freeze.at > this.dropAt - 30_000 ? this.freeze.secs : 0;
    this.dropAt = null;
    this.addConnLog({ id: this.local.identity, name: this.local.name, at: Date.now(), secs, frozen, lost });
    this.sendDrawMsg({ t: 'conn', secs, frozen, lost });
  }

  addConnLog(entry) {
    if (!entry.kind && !Number.isFinite(entry.secs)) return;
    this.connLog = [{ ...entry, frozen: Number(entry.frozen) || 0 }, ...this.connLog].slice(0, 20);
    localStorage.setItem(CONN_LOG_KEY, JSON.stringify(this.connLog));
    this.emit();
  }

  // Every 3 s: how are my PC and my internet doing? The others need it to explain a broken voice.
  async checkMyself() {
    const now = performance.now();
    const me = { pc: this.pcWatch.busy || this.aiSlow, up: 0, rtt: this.ping || 0, gap: 0 };
    // Did my own audio engine fall behind? Then pieces of my voice never even left this PC.
    const ctx = this.micProcessor?.ctx;
    const t = this.audioClock;
    if (ctx?.state === 'running') {
      if (t?.ctx === ctx) me.gap = Math.max(0, Math.round(now - t.wall - (ctx.currentTime - t.audio) * 1000));
      this.audioClock = { ctx, wall: now, audio: ctx.currentTime };
    } else this.audioClock = null;
    if (me.gap > 150) me.pc = true;
    (await this.micTrack()?.sender?.getStats())?.forEach((r) => {
      if (r.type !== 'remote-inbound-rtp') return;
      if (r.fractionLost > 0) me.up = r.fractionLost;
      if (r.roundTripTime > 0) me.rtt = Math.round(r.roundTripTime * 1000);
    });
    this.myHealth = me;
    // Send on changes, and repeat now and then for people who just joined.
    const key = [me.pc, me.up > 0.02, me.rtt > 250, me.gap > 150].join();
    if (key !== this.healthSent?.key || now - this.healthSent.at > 9000) {
      this.healthSent = { key, at: now };
      this.sendDrawMsg({ t: 'health', pc: me.pc, up: +me.up.toFixed(3), rtt: me.rtt, gap: me.gap });
    }
  }

  // What someone's Blob last said about their PC and internet (null: old version, or silent for too long).
  healthOf(id) {
    const h = this.health.get(id);
    return h && performance.now() - h.at < 20_000 ? h : null;
  }

  // Is anyone's voice reaching me broken? Pieces that were lost or came too late had to be invented by the browser.
  async checkVoices() {
    for (const p of this.room?.remoteParticipants.values() || []) {
      const pub = p.getTrackPublication(Track.Source.Microphone);
      const receiver = pub?.track?.receiver;
      if (!receiver) continue;
      let now;
      (await receiver.getStats()).forEach((r) => { if (r.type === 'inbound-rtp') now = r; });
      if (!now) continue;
      const c = this.cuts.get(p.identity);
      if (!c || c.from.id !== now.id || now.totalSamplesReceived < c.from.totalSamplesReceived) { this.cuts.set(p.identity, { from: now, noted: c?.noted || 0 }); continue; }
      const d = (k) => (now[k] || 0) - (c.from[k] || 0);
      const them = this.healthOf(p.identity);
      let cut = (d('concealedSamples') - d('silentConcealedSamples')) / Math.max(1, d('totalSamplesReceived'));
      const lost = Math.max(0, d('packetsLost')) / Math.max(1, Math.max(0, d('packetsLost')) + d('packetsReceived'));
      c.from = now;
      if (them?.gap > 150 && !pub.isMuted && performance.now() - them.at < 3500) cut = Math.max(cut, them.gap / 3000);
      if (cut < CUT_MIN) continue;
      const pct = Math.min(100, Math.round(cut * 100));
      const cause = findCause({ myId: this.local.identity, theirId: p.identity, me: this.myHealth, them, lost });
      this.cutting.set(p.identity, { pct, cause, at: performance.now() });
      this.sendDrawMsg({ t: 'hear', who: p.identity, pct, cause }); // so they know how they sound
      if (Date.now() - c.noted < 120_000) continue;
      c.noted = Date.now();
      this.addConnLog({ kind: 'cut', id: p.identity, name: p.name, at: Date.now(), cut: pct, lost: Math.round(lost * 100), cause, me: this.local.identity });
    }
  }

  // When the PC is overloaded, or the graphics driver hiccups, Chromium moves a stream's decoding to the CPU and never
  // moves it back, which makes an overloaded PC even slower. If this PC can do it on the graphics card, subscribe to the
  // video again: that starts a new decoder. The sound of the stream is not touched.
  async checkDecoders() {
    for (const p of this.room?.remoteParticipants.values() || []) {
      const pub = p.getTrackPublication(Track.Source.ScreenShare);
      const receiver = pub?.isEnabled && pub.track?.receiver;
      if (!receiver) continue;
      const stats = await receiver.getStats();
      let v;
      stats.forEach((r) => { if (r.type === 'inbound-rtp') v = r; });
      if (!v?.decoderImplementation || v.powerEfficientDecoder == null || !v.frameWidth) continue;
      let d = this.decoders.get(p.identity);
      if (!d) this.decoders.set(p.identity, (d = { bad: 0, good: 0, tries: 0, next: 0 }));
      if (v.powerEfficientDecoder) {
        d.bad = 0;
        if (++d.good > 40) d.tries = 0; // fine for 2 minutes
        continue;
      }
      d.good = 0;
      const codec = stats.get(v.codecId);
      if (!codec || !(await canDecodeOnGpu(codec, v.frameWidth, v.frameHeight))) continue;
      if (++d.bad < 2 || performance.now() < d.next) continue;
      d.bad = 0;
      d.next = performance.now() + [20_000, 60_000, 300_000][Math.min(d.tries++, 2)]; // it blinks for a moment, so don't insist
      console.warn('[watch] stream fell back to the CPU, restarting its decoder');
      pub.setSubscribed(false);
      await new Promise((r) => setTimeout(r, 400));
      if (this.watching.has(p.identity)) pub.setSubscribed(true);
    }
  }

  // For the panel: voices cutting in the last 10 s (mine too, as others hear it), then PCs that are at their limit.
  voiceIssues() {
    const now = performance.now();
    const list = [];
    for (const [id, c] of this.cutting) {
      if (now - c.at >= 10_000) { this.cutting.delete(id); continue; }
      // A PC that just got overloaded breaks the voice a few seconds before it is reported as overloaded: look again.
      if (c.cause.where === '?') {
        const other = id === this.local?.identity ? c.by : id;
        const again = findCause({ myId: this.local?.identity, theirId: other, me: this.myHealth, them: this.healthOf(other), lost: 0 });
        if (again.where === 'pc') {
          c.cause = again;
          const note = this.connLog.find((x) => x.kind === 'cut' && x.id === id && Date.now() - x.at < 15_000);
          if (note) { note.cause = again; localStorage.setItem(CONN_LOG_KEY, JSON.stringify(this.connLog)); }
        }
      }
      list.push({ id, ...c });
    }
    const blamed = new Set(list.flatMap((x) => x.cause.who));
    for (const id of [this.local?.identity, ...(this.room?.remoteParticipants.keys() || [])]) {
      const h = id === this.local?.identity ? this.myHealth : this.healthOf(id);
      if (h?.pc && !blamed.has(id)) list.push({ id, warn: true, cause: { where: 'pc', who: [id] } });
    }
    return list;
  }

  startPing() {
    this.cuts.clear();
    this.decoders.clear();
    this.pcWatch.start();
    this.healthSent = this.audioClock = null;
    // A one-second timer that arrives seconds late means this computer froze (overloaded or asleep).
    clearInterval(this.freezeTimer);
    let last = Date.now();
    this.freezeTimer = setInterval(() => {
      const now = Date.now();
      if (now - last > 4000) this.freeze = { at: now, secs: Math.round((now - last) / 1000) };
      last = now;
    }, 1000);
    clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => {
      this.checkMyself().catch(() => {}).then(() => this.checkVoices()).catch(() => {});
      this.checkDecoders().catch(() => {});
      const engine = this.room?.engine;
      const pc = engine?.pcManager?.subscriber?.pc || engine?.pcManager?.publisher?.pc;
      if (!pc) return;
      pc.getStats().then((stats) => {
        stats.forEach((r) => {
          if (r.type === 'candidate-pair' && r.state === 'succeeded' && r.currentRoundTripTime != null) {
            this.ping = Math.round(r.currentRoundTripTime * 1000);
          }
        });
        this.emit();
      }).catch(() => {});
    }, 3000);
  }

  // Only one mic replacement runs at a time. Overlapping ones used to publish several live mics,
  // and mute only reached the first of them.
  publishMic() {
    const room = this.room;
    if (!room) return Promise.resolve();
    const id = (room.blobMicRequest = (room.blobMicRequest || 0) + 1);
    const run = (room.blobMicQueue || Promise.resolve())
      .catch(() => {}) // a failed replacement must not block the next one
      .then(() => (this.room === room && room.blobMicRequest === id ? this.replaceMic(room) : undefined));
    room.blobMicQueue = run;
    return run;
  }

  async replaceMic(room) {
    const light = this.settings.light || this.aiSlow;
    const s = light && this.settings.noise === 'deepfilter' ? { ...this.settings, noise: 'rnnoise' } : this.settings;
    const local = room.localParticipant; // not this.local: that changes when switching channels mid-way
    await this.removeMics(local);
    if (this.room !== room) return;
    const track = await createLocalAudioTrack({
      deviceId: s.inputDevice || undefined,
      echoCancellation: s.echo,
      autoGainControl: s.agc,
      noiseSuppression: s.noise === 'browser',
      channelCount: 1,
    });
    if (s.noise === 'rnnoise' || s.noise === 'deepfilter' || s.gateEnabled || s.inputGain !== 1 || s.voiceOnly !== false) {
      try {
        // LiveKit refuses processors on a track without an AudioContext ("Audio context needs to be set…"),
        // which used to make every call silently send the RAW microphone (no AI, no voice filter).
        track.setAudioContext(this.procCtx ||= new AudioContext());
        this.micProcessor = new BlobMicProcessor(s);
        await track.setProcessor(this.micProcessor);
        this.micProcessor.onRebuilt = () => this.startLocalDetector(track); // mic restarted (new device, reconnect)
        this.micMode = this.micProcessor.mode || 'processed';
        this.micProcessor.onSlow = () => {
          if (this.aiSlow || this.room !== room) return;
          this.aiSlow = true;
          this.addConnLog({ kind: 'ai', id: local.identity, name: local.name, at: Date.now() });
          this.sendDrawMsg({ t: 'conn', kind: 'ai' });
          this.restartMic();
        };
      } catch (err) {
        console.warn('Audio processor failed, using raw microphone', err);
        this.micProcessor = null;
        this.micMode = 'raw';
        this.error = 'Noise suppression failed to start, sending your raw microphone: ' + (err?.message || err);
      }
    } else {
      this.micMode = s.noise === 'browser' ? 'browser' : 'raw';
    }
    if (this.room !== room) return track.stop(); // left or switched channel while the mic was starting
    this.pendingMic = track; // so pressing mute while it's being published still reaches it
    try {
      if (this.micShouldBeMuted()) await track.mute(); // before publishing, so a muted mic never leaks a moment of audio
      await local.publishTrack(track, { source: Track.Source.Microphone, dtx: true, red: true, audioPreset: { maxBitrate: 96000 } });
      if (this.room !== room) return track.stop();
      await this.removeMics(local, track);
      await this.syncMicMute();
    } catch (err) {
      track.stop();
      throw err;
    } finally {
      if (this.pendingMic === track) this.pendingMic = null;
    }
    this.startLocalDetector(track);
  }

  async removeMics(local, keep) {
    for (const pub of [...local.trackPublications.values()]) {
      if (pub.source === Track.Source.Microphone && pub.track && pub.track !== keep) await local.unpublishTrack(pub.track, true);
    }
  }

  micShouldBeMuted() {
    return !!(this.muted || this.deafened || (this.settings.pttEnabled && !this.pttActive));
  }

  // Applies the current mute / deafen / push-to-talk state to EVERY mic track.
  async syncMicMute() {
    const tracks = new Set(this.pendingMic ? [this.pendingMic] : []);
    for (const pub of this.local?.trackPublications.values() || []) {
      if (pub.source === Track.Source.Microphone && pub.track) tracks.add(pub.track);
    }
    await Promise.all([...tracks].map((t) => (this.micShouldBeMuted() ? t.mute() : t.unmute())));
  }

  // ---------- Speaking indicator (green ring) ----------
  startLocalDetector(track) {
    this.stopDetector?.();
    const proc = track.getProcessor?.();
    const mst = proc?.processedTrack || track.mediaStreamTrack;
    let heard = false; // what the detector says, before looking at mute
    const refresh = () => {
      const on = heard && !track.isMuted && !this.muted && !this.deafened;
      if (on === this.localSpeaking) return;
      this.localSpeaking = on;
      this.sendSpk();
      this.updateSpeaking();
    };
    try {
      this.stopDetector = startSpeakingDetector(mst, (on) => { heard = on; refresh(); }, {
        gate: () => proc?.gateOpen,
        thresholdDb: () => this.settings.gateDb ?? -50, auto: () => this.settings.vadAuto !== false }); // same rule as Voice settings
    } catch (err) { console.warn('speaking detector failed', err); }
    clearInterval(this.spkTimer);
    this.spkTimer = setInterval(() => {
      const was = this.localSpeaking;
      refresh(); // muting or unmuting in the middle of a word
      if (was && this.localSpeaking) this.sendSpk(); // repeat (so late joiners see it too)
      const now = Date.now();
      for (const [id, exp] of this.spk) if (exp < now) this.spk.delete(id);
      this.updateSpeaking();
    }, 500);
  }

  sendSpk() {
    this.local?.publishData(new TextEncoder().encode(JSON.stringify({ t: 'spk', on: this.localSpeaking })), { reliable: true }).catch(() => {});
  }

  updateSpeaking() {
    const next = new Set();
    const me = this.local?.identity;
    if (me && this.localSpeaking) next.add(me);
    for (const id of this.spk.keys()) next.add(id);
    // Clients that don't send instant detection yet: use the server's.
    for (const id of this.lkSpeaking) if (id !== me && !this.spkCapable.has(id)) next.add(id);
    const same = next.size === this.speaking.size && [...next].every((x) => this.speaking.has(x));
    if (!same) { this.speaking = next; this.emit(); }
  }

  async restartMic() {
    if (this.room && this.status === 'connected') await this.publishMic().catch((e) => { this.error = e.message; });
    this.emit();
  }

  micTrack() {
    return this.local?.getTrackPublication(Track.Source.Microphone)?.track;
  }

  async setMuted(m) {
    if (!m && this.inAway) return; // stays muted while in AWAY
    this.muted = m;
    if (!m && this.deafened) this.setDeafened(false, true);
    const t = this.micTrack();
    if (!m && !t && this.room && this.status === 'connected') {
      try { await this.publishMic(); this.error = null; } catch (e) { this.muted = true; this.error = 'Microphone unavailable: ' + e.message; this.emit(); return; }
    }
    await this.syncMicMute();
    this.playUiSound(m ? 'mute' : 'unmute');
    this.pushState();
    this.emit();
  }

  async setDeafened(d, silent) {
    if (!d && this.inAway) return; // can't undeafen while in AWAY (leave the channel to come back)
    this.deafened = d;
    for (const p of this.room?.remoteParticipants.values() || []) this.applyVolume(p);
    await this.syncMicMute();
    if (!silent) this.playUiSound(d ? 'mute' : 'unmute');
    this.pushState();
    this.emit();
  }

  // Push-to-talk
  async pttDown() {
    if (!this.settings.pttEnabled || this.muted || this.deafened) return;
    this.pttActive = true;
    await this.syncMicMute();
    this.emit();
  }
  async pttUp() {
    if (!this.settings.pttEnabled) return;
    this.pttActive = false;
    await this.syncMicMute();
    this.emit();
  }

  applyVolume(p) {
    if (!p || p === this.local) return;
    const id = p.identity;
    const muted = this.deafened || this.settings.userMuted[id];
    const v = muted ? 0 : this.settings.userVolumes[id] ?? 1;
    const sv = this.deafened ? 0 : this.settings.streamVolumes[id] ?? 1;
    try { p.setVolume(v, Track.Source.Microphone); } catch { /* ignore */ }
    // setVolume above only reaches the first mic; deafen and mute must silence any duplicate too.
    for (const pub of p.trackPublications.values()) {
      if (pub.source === Track.Source.Microphone) pub.track?.setVolume?.(v);
    }
    try { p.setVolume(sv, Track.Source.ScreenShareAudio); } catch { /* ignore */ }
  }

  setUserVolume(id, v) {
    this.saveSettings({ userVolumes: { ...this.settings.userVolumes, [id]: v } });
    this.applyVolume(this.room?.remoteParticipants.get(id));
  }
  setUserMuted(id, m) {
    this.saveSettings({ userMuted: { ...this.settings.userMuted, [id]: m } });
    this.applyVolume(this.room?.remoteParticipants.get(id));
  }
  setStreamVolume(id, v) {
    this.saveSettings({ streamVolumes: { ...this.settings.streamVolumes, [id]: v } });
    this.applyVolume(this.room?.remoteParticipants.get(id));
  }

  async setOutputDevice(id) {
    this.saveSettings({ outputDevice: id });
    await this.room?.switchActiveDevice('audiooutput', id).catch(() => {});
  }

  // ---------- Watching screens ----------
  watch(uid, on) {
    const p = this.room?.remoteParticipants.get(uid);
    if (on) this.watching.add(uid); else this.watching.delete(uid);
    if (p) {
      for (const pub of p.trackPublications.values()) {
        if (pub.source === Track.Source.ScreenShare || pub.source === Track.Source.ScreenShareAudio) pub.setSubscribed(on);
      }
      this.applyVolume(p);
    }
    this.emit();
  }

  // Called twice a second by calm.js, so it also catches streams that start while nobody is looking.
  pauseVideo(paused) {
    for (const p of this.room?.remoteParticipants.values() || []) {
      for (const pub of p.trackPublications.values()) {
        if (pub.kind === Track.Kind.Video && pub.isSubscribed && pub.isEnabled === paused) pub.setEnabled(!paused);
      }
    }
  }

  setShowOwnStream(on) {
    this.showOwnStream = on;
    this.emit();
  }

  // ---------- Screen share ----------
  async startScreenShare(opts) {
    if (!this.room) return;
    const o = { ...this.settings.share, ...opts };
    this.saveSettings({ share: { res: o.res, fps: o.fps, bitrate: o.bitrate, codec: o.codec, hint: o.hint, audio: o.audio, allowDraw: o.allowDraw !== false } });
    const r = SHARE_RESOLUTIONS[o.res] || SHARE_RESOLUTIONS['1080'];
    const video = { frameRate: { ideal: o.fps, max: o.fps } };
    if (r.w) { video.width = { max: r.w }; video.height = { max: r.h }; }
    if (window.blobDesktop && o.sourceId) await window.blobDesktop.selectSource(o.sourceId, !!o.audio);
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video,
      audio: o.audio ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false, restrictOwnAudio: true, suppressLocalAudioPlayback: false } : false,
      systemAudio: 'include',
      selfBrowserSurface: 'exclude',
      surfaceSwitching: 'include',
    });
    const vt = stream.getVideoTracks()[0];
    vt.contentHint = o.hint === 'detail' ? 'detail' : 'motion';
    vt.addEventListener('ended', () => this.stopScreenShare());
    if (o.codec === 'h264') preferHardwareH264(vt);
    const maxBitrate = Math.round(o.bitrate * 1_000_000);
    await this.local.publishTrack(vt, {
      source: Track.Source.ScreenShare,
      simulcast: false,
      videoCodec: o.codec,
      videoEncoding: { maxBitrate, maxFramerate: o.fps, priority: 'high' },
      screenShareEncoding: { maxBitrate, maxFramerate: o.fps, priority: 'high' },
      // Never let the encoder drop resolution on its own (that's what made the image blurry).
      degradationPreference: o.hint === 'detail' ? 'maintain-resolution' : 'balanced',
      // VP9/AV1: a single full-resolution layer (no smaller layers the server could pick instead).
      scalabilityMode: o.codec === 'vp9' || o.codec === 'av1' ? 'L1T3' : undefined,
      backupCodec: false,
    });
    let at = stream.getAudioTracks()[0];
    if (at && !screenAudioExcludesBlob(at.getSettings(), vt.getSettings())) {
      const { deviceId } = at.getSettings(); // read before stop()
      at.stop();
      stream.removeTrack(at);
      at = null;
      this.error = noPcAudioReason({ ua: navigator.userAgent, desktop: !!window.blobDesktop, deviceId });
    }
    if (at) {
      await this.local.publishTrack(at, { source: Track.Source.ScreenShareAudio, dtx: false, red: false, audioPreset: { maxBitrate: 192000 }, forceStereo: true });
    }
    this.screenStream = stream;
    this.showOwnStream = false;
    this.shareInfo = { ...o, actualW: vt.getSettings().width, actualH: vt.getSettings().height };
    this.sendDrawPerm();
    // Desktop app sharing a whole screen: show viewers' drawings on top of that real screen.
    // Windows captures that transparent layer too (tested: it can't be excluded), so the strokes travel inside the
    // video and viewers stop painting their own copy on top (see drawnByCapture).
    if (window.blobDesktop?.overlayOpen && o.sourceId?.startsWith('screen')) {
      window.blobDesktop.overlayOpen(o.sourceId).then(() => { this.overlayActive = true; this.sendDrawPerm(); this.emit(); }).catch(() => {});
    }
    this.playUiSound('stream');
    this.pushState();
    this.emit();
  }

  // ---------- Drawing on a stream ----------
  canDraw(streamer) {
    if (!this.room) return false;
    if (streamer === this.local?.identity) return !!this.shareInfo;
    return this.drawAllowed[streamer] !== false;
  }

  strokesOf(streamer) {
    return this.draws.get(streamer);
  }

  sendDrawMsg(msg) {
    this.local?.publishData(new TextEncoder().encode(JSON.stringify(msg)), { reliable: true }).catch(() => {});
  }

  // Adds a message to the stroke store (and, if it's on my stream, to the desktop overlay).
  applyDraw(m, from) {
    const me = this.local?.identity;
    if (m.t === 'drawclear') {
      const list = this.draws.get(m.s);
      if (list) for (const [id, s] of list) if (!m.from || s.from === m.from) list.delete(id);
    } else if (m.t === 'drawerase') {
      const list = this.draws.get(m.s);
      for (const id of m.ids) list?.delete(id);
    } else {
      let list = this.draws.get(m.s);
      if (!list) this.draws.set(m.s, (list = new Map()));
      let s = list.get(m.id);
      if (!s) list.set(m.id, (s = { id: m.id, from, c: m.c, w: m.w || STROKE_WIDTH, pts: [], end: null }));
      if (Array.isArray(m.p)) s.pts.push(...m.p.filter((q) => Array.isArray(q) && q.length === 2 && q.every(Number.isFinite)).slice(0, 500));
      if (m.end) s.end = Date.now();
    }
    // A clear/erase keeps its own fields (clear without "from" = everyone's); a stroke gets its author.
    if (m.s === me) window.blobDesktop?.overlayDraw?.(m.t === 'draw' ? { ...m, from } : m);
    this.scheduleDrawPrune();
  }

  onDrawMessage(m, from) {
    if (m.t === 'drawperm') {
      if (m.s === from) { this.drawAllowed[from] = m.on !== false; this.drawOverlay[from] = !!m.overlay; }
      return this.emit();
    }
    if (typeof m.s !== 'string') return;
    if (m.t === 'drawclear' && !(from === m.s || m.from === from)) return; // only the streamer clears everyone's
    if (m.t === 'drawerase') {
      // Anyone erases their own strokes; the streamer erases anybody's on their stream.
      const list = this.draws.get(m.s);
      const ids = Array.isArray(m.ids) ? m.ids.filter((id) => from === m.s || list?.get(id)?.from === from) : [];
      if (!ids.length) return;
      m = { ...m, ids };
    }
    if (m.t === 'draw' && from !== m.s && this.drawAllowed[m.s] === false) return;
    if (m.t === 'draw' && m.s === this.local?.identity && !(this.shareInfo?.allowDraw ?? true) && from !== m.s) return;
    this.applyDraw(m, from);
  }

  startStroke(streamer, color, width = STROKE_WIDTH) {
    if (!this.canDraw(streamer)) return null;
    const id = this.local.identity + ':' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const msg = { t: 'draw', s: streamer, id, c: color, w: width, p: [] };
    this.applyDraw(msg, this.local.identity);
    this.drawOut.set(id, { streamer, color, width, pts: [], first: true });
    return id;
  }

  addStrokePoints(id, pts) {
    const out = this.drawOut.get(id);
    if (!out) return;
    const rounded = pts.map(([x, y]) => [Math.round(x * 10000) / 10000, Math.round(y * 10000) / 10000]);
    this.applyDraw({ t: 'draw', s: out.streamer, id, p: rounded }, this.local.identity);
    out.pts.push(...rounded);
    if (!out.timer) out.timer = setTimeout(() => this.flushStroke(id), 40);
  }

  flushStroke(id, end = false) {
    const out = this.drawOut.get(id);
    if (!out) return;
    clearTimeout(out.timer);
    out.timer = null;
    if (!out.pts.length && !end && !out.first) return;
    const msg = { t: 'draw', s: out.streamer, id, p: out.pts.splice(0) };
    if (out.first) { msg.c = out.color; msg.w = out.width; out.first = false; }
    if (end) msg.end = true;
    this.sendDrawMsg(msg);
    if (end) this.drawOut.delete(id);
  }

  endStroke(id) {
    const out = this.drawOut.get(id);
    if (!out) return;
    this.flushStroke(id, true);
    this.applyDraw({ t: 'draw', s: out.streamer, id, end: true }, this.local.identity);
  }

  // Eraser: removes the strokes the circle touches that I'm allowed to erase. Returns how many.
  eraseAt(streamer, x, y, radius, aspect) {
    const me = this.local?.identity;
    const list = this.draws.get(streamer);
    if (!me || !list) return 0;
    const ids = [];
    for (const s of list.values()) {
      if ((streamer === me || s.from === me) && strokeHit(s, x, y, radius, aspect)) ids.push(s.id);
    }
    if (!ids.length) return 0;
    const msg = { t: 'drawerase', s: streamer, ids };
    this.applyDraw(msg, me);
    this.sendDrawMsg(msg);
    return ids.length;
  }

  // Streamer clears everybody's drawings on their stream; a viewer clears only their own.
  clearDrawings(streamer) {
    const me = this.local?.identity;
    const msg = streamer === me ? { t: 'drawclear', s: streamer } : { t: 'drawclear', s: streamer, from: me };
    this.applyDraw(msg, me);
    this.sendDrawMsg(msg);
  }

  setAllowDraw(on) {
    this.saveSettings({ share: { ...this.settings.share, allowDraw: on } });
    if (this.shareInfo) this.shareInfo = { ...this.shareInfo, allowDraw: on };
    if (!on && this.local) this.clearDrawings(this.local.identity);
    this.sendDrawPerm();
    this.emit();
  }

  sendDrawPerm() {
    if (!this.local) return;
    this.sendDrawMsg({ t: 'drawperm', s: this.local.identity, on: !!this.shareInfo && this.shareInfo.allowDraw !== false, overlay: !!this.shareInfo && this.overlayActive });
  }

  // True when a stream's strokes are already inside its video (painted on the streamer's real screen).
  drawnByCapture(streamer) {
    return streamer === this.local?.identity ? this.overlayActive : !!this.drawOverlay[streamer];
  }

  scheduleDrawPrune() {
    if (this.drawPruneTimer) return;
    this.drawPruneTimer = setInterval(() => {
      const now = Date.now();
      let left = 0;
      for (const list of this.draws.values()) {
        for (const [id, s] of list) if (s.end && now - s.end > STROKE_LIFE_MS) list.delete(id);
        left += list.size;
      }
      if (!left) { clearInterval(this.drawPruneTimer); this.drawPruneTimer = null; }
    }, 1000);
  }

  async stopScreenShare() {
    for (const src of [Track.Source.ScreenShare, Track.Source.ScreenShareAudio]) {
      const pub = this.local?.getTrackPublication(src);
      if (pub?.track) await this.local.unpublishTrack(pub.track, true).catch(() => {});
    }
    this.screenStream?.getTracks().forEach((t) => t.stop());
    this.screenStream = null;
    this.shareInfo = null;
    this.overlayActive = false;
    this.draws.delete(this.local?.identity);
    this.sendDrawPerm();
    window.blobDesktop?.overlayClose?.().catch(() => {});
    this.pushState();
    this.emit();
  }

  // ---------- Camera ----------
  async toggleCamera() {
    if (!this.room) return;
    const pub = this.local.getTrackPublication(Track.Source.Camera);
    if (pub?.track) {
      await this.local.unpublishTrack(pub.track, true);
    } else {
      const t = await createLocalVideoTrack({ deviceId: this.settings.videoDevice || undefined, resolution: VideoPresets.h720.resolution });
      await this.local.publishTrack(t, { source: Track.Source.Camera, simulcast: true });
    }
    this.pushState();
    this.emit();
  }

  // ---------- Soundboard ----------
  async playSound(sound) {
    if (!this.room || this.status !== 'connected') return;
    const msg = { t: 'sound', url: sound.file, vol: sound.volume ?? 1, name: sound.name };
    await this.local.publishData(new TextEncoder().encode(JSON.stringify(msg)), { reliable: true });
    this.playSoundLocal(msg.url, msg.vol, this.local.identity);
  }

  playSoundLocal(url, vol = 1, from) {
    if (this.deafened) return;
    if (from && this.settings.userMuted[from]) return;
    // No overlap: if this same sound is still playing, stop it and start it over from the beginning.
    for (const old of this.sounds) {
      if (old.dataset?.src === url || old.blobSrc === url) { old.pause(); old.currentTime = 0; this.sounds.delete(old); }
    }
    const a = new Audio(url);
    a.blobSrc = url;
    const level = Math.max(0, this.settings.soundVolume * vol);
    if (level <= 1) {
      a.volume = level;
      if (this.settings.outputDevice && a.setSinkId) a.setSinkId(this.settings.outputDevice).catch(() => {});
    } else {
      // Above 100%: boost through Web Audio (an <audio> element can't go louder than 1.0).
      a.crossOrigin = 'anonymous';
      const ctx = (this.sbCtx ||= new AudioContext());
      if (this.settings.outputDevice && ctx.setSinkId && ctx.sinkId !== this.settings.outputDevice) ctx.setSinkId(this.settings.outputDevice).catch(() => {});
      ctx.resume().catch(() => {});
      const gain = ctx.createGain();
      gain.gain.value = level;
      ctx.createMediaElementSource(a).connect(gain).connect(ctx.destination);
    }
    this.sounds.add(a);
    a.onended = () => this.sounds.delete(a);
    a.play().catch(() => {});
    if (from) {
      this.soundFrom = { id: from, at: Date.now() };
      this.emit();
    }
  }

  stopAllSounds() {
    for (const a of this.sounds) a.pause();
    this.sounds.clear();
  }

  // Short synthesized UI sounds (join/leave/mute).
  playUiSound(kind) {
    try {
      const ctx = (this.uiCtx ||= new AudioContext());
      const notes = { join: [523, 784], leave: [784, 523], switch: [880, 698, 523], mute: [440, 330], unmute: [330, 440], stream: [660, 880, 990] }[kind];
      if (!notes) return;
      const t0 = ctx.currentTime;
      notes.forEach((f, i) => {
        const o = ctx.createOscillator();
        const g = ctx.createGain();
        o.type = 'sine';
        o.frequency.value = f;
        g.gain.setValueAtTime(0, t0 + i * 0.08);
        g.gain.linearRampToValueAtTime(0.08, t0 + i * 0.08 + 0.01);
        g.gain.exponentialRampToValueAtTime(0.0001, t0 + i * 0.08 + 0.12);
        o.connect(g).connect(ctx.destination);
        o.start(t0 + i * 0.08);
        o.stop(t0 + i * 0.08 + 0.13);
      });
    } catch { /* ignore */ }
  }

  async leave(silent, auto = false) {
    if (!auto) { this.rejoinToken++; this.dropAt = null; }
    clearInterval(this.freezeTimer);
    this.pcWatch.stop();
    this.health.clear();
    this.cutting.clear();
    this.myHealth = { pc: false, up: 0, rtt: 0, gap: 0 };
    const room = this.room;
    const wasIn = !!this.channelId;
    this.room = null;
    clearInterval(this.pingTimer);
    this.screenStream?.getTracks().forEach((t) => t.stop());
    this.screenStream = null;
    this.shareInfo = null;
    this.draws.clear();
    this.drawAllowed = {};
    this.drawOverlay = {};
    this.overlayActive = false;
    for (const out of this.drawOut.values()) clearTimeout(out.timer);
    this.drawOut.clear();
    window.blobDesktop?.overlayClose?.().catch(() => {});
    for (const el of this.audioEls.values()) el.remove();
    this.audioEls.clear();
    this.watching.clear();
    this.stopDetector?.();
    this.stopDetector = null;
    clearInterval(this.spkTimer);
    this.localSpeaking = false;
    this.joinedAt = null;
    this.spk.clear();
    this.spkCapable.clear();
    this.lkSpeaking = new Set();
    this.speaking = new Set();
    this.channelId = null;
    this.serverId = null;
    this.status = 'idle';
    this.ping = null;
    if (room) await room.disconnect().catch(() => {});
    if (wasIn && !silent) this.playUiSound('leave');
    this.pushState();
    this.emit();
  }
}

export const voice = new VoiceManager();
window.__blobVoice = voice;
