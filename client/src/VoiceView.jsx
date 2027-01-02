import { slimeLogo } from './theme';
import { useEffect, useRef, useState } from 'react';
import { Track } from 'livekit-client';
import { voice } from './voice';
import { Avatar, Icon, Slider, Tooltip, useVoice } from './ui';
import { AvatarFx, ThemeLayers } from './Profile';
import { DRAW_COLORS, DRAW_SIZES, ERASER_RADIUS, containRect, drawStrokes } from './draw';

// Canvas over a stream's video: shows everyone's strokes and, in draw mode, records yours.
export function DrawLayer({ streamer, drawing, tool = 'pen', color, size, tileRef }) {
  const cv = useRef();
  const stroke = useRef(null);
  const erasing = useRef(false);
  const hover = useRef(null); // pointer position in canvas pixels, for the eraser circle
  const toolRef = useRef(tool);
  toolRef.current = drawing ? tool : null;
  useEffect(() => {
    let raf, timer;
    let dirty = true; // something is painted on the canvas
    const frame = () => {
      const c = cv.current;
      const busy = (voice.strokesOf(streamer)?.size && !voice.drawnByCapture(streamer)) || (toolRef.current === 'eraser' && hover.current);
      // Nothing to show: don't repaint on every screen refresh, just look again shortly.
      if (!busy && !dirty) { timer = setTimeout(frame, 50); return; }
      dirty = !!busy;
      if (c) {
        const dpr = window.devicePixelRatio || 1;
        const w = Math.round(c.clientWidth * dpr), h = Math.round(c.clientHeight * dpr);
        if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
        const ctx = c.getContext('2d');
        ctx.clearRect(0, 0, w, h);
        const list = voice.strokesOf(streamer);
        if (list?.size && !voice.drawnByCapture(streamer)) {
          const video = tileRef.current?.querySelector('video');
          const r = containRect(w, h, video?.videoWidth, video?.videoHeight);
          drawStrokes(ctx, r, [...list.values()], Date.now());
        }
        if (toolRef.current === 'eraser' && hover.current) {
          const video = tileRef.current?.querySelector('video');
          const r = containRect(w, h, video?.videoWidth, video?.videoHeight);
          ctx.lineWidth = 2 * dpr;
          ctx.strokeStyle = 'rgba(255,255,255,.9)';
          ctx.fillStyle = 'rgba(255,255,255,.15)';
          ctx.beginPath();
          ctx.arc(hover.current[0] * dpr, hover.current[1] * dpr, ERASER_RADIUS * r.w, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        }
      }
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    return () => { cancelAnimationFrame(raf); clearTimeout(timer); };
  }, [streamer, tileRef]);

  const aspect = () => {
    const video = tileRef.current?.querySelector('video');
    return video?.videoWidth && video?.videoHeight ? video.videoWidth / video.videoHeight : 16 / 9;
  };
  const erase = (e) => {
    const [x, y] = toNorm(e);
    voice.eraseAt(streamer, x, y, ERASER_RADIUS, aspect());
  };
  const toNorm = (e) => {
    const c = cv.current;
    const box = c.getBoundingClientRect();
    const video = tileRef.current?.querySelector('video');
    const r = containRect(box.width, box.height, video?.videoWidth, video?.videoHeight);
    const x = (e.clientX - box.left - r.x) / r.w, y = (e.clientY - box.top - r.y) / r.h;
    return [Math.min(1, Math.max(0, x)), Math.min(1, Math.max(0, y))];
  };
  const down = (e) => {
    if (!drawing || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    cv.current.setPointerCapture(e.pointerId);
    if (tool === 'eraser') {
      erasing.current = true;
      erase(e);
      return;
    }
    stroke.current = voice.startStroke(streamer, color, size);
    if (stroke.current) voice.addStrokePoints(stroke.current, [toNorm(e)]);
  };
  const move = (e) => {
    const box = cv.current.getBoundingClientRect();
    hover.current = [e.clientX - box.left, e.clientY - box.top];
    if (erasing.current) return (e.getCoalescedEvents?.() || [e]).forEach(erase);
    if (!stroke.current) return;
    const pts = (e.getCoalescedEvents?.() || [e]).map(toNorm);
    voice.addStrokePoints(stroke.current, pts);
  };
  const up = () => {
    erasing.current = false;
    if (!stroke.current) return;
    voice.endStroke(stroke.current);
    stroke.current = null;
  };
  return (
    <canvas ref={cv} className={'draw-layer' + (drawing ? ' drawing' : '') + (drawing && tool === 'eraser' ? ' erasing' : '')}
      onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up} onPointerLeave={() => { hover.current = null; }}
      onClick={(e) => drawing && e.stopPropagation()} onDoubleClick={(e) => drawing && e.stopPropagation()} />
  );
}

function VideoEl({ track, mirror, contain, onStats }) {
  const ref = useRef();
  useEffect(() => {
    if (!track || !ref.current) return;
    track.attach(ref.current);
    return () => { track.detach(ref.current); };
  }, [track]);
  useEffect(() => {
    if (!onStats) return;
    const id = setInterval(() => {
      const el = ref.current;
      if (!el) return;
      const q = el.getVideoPlaybackQuality?.();
      const frames = q?.totalVideoFrames ?? 0;
      const now = performance.now();
      const prev = ref.prev;
      ref.prev = { frames, now };
      const fps = prev ? Math.round(((frames - prev.frames) * 1000) / (now - prev.now)) : null;
      const s = { w: el.videoWidth, h: el.videoHeight, fps, mbps: track?.currentBitrate ? (track.currentBitrate / 1e6).toFixed(1) : null };
      // For the streamer: show what is ACTUALLY being sent and what is limiting it.
      if (track?.getSenderStats) {
        Promise.all([track.getSenderStats(), track.sender?.getStats().catch(() => null)]).then(([arr, raw]) => {
          // Is the graphics card encoding, or the CPU (which fights the game)?
          raw?.forEach((x) => { if (x.type === 'outbound-rtp' && x.encoderImplementation) s.gpu = !!x.powerEfficientEncoder; });
          const st = Array.isArray(arr) ? arr[0] : arr;
          if (st?.frameWidth) { s.w = st.frameWidth; s.h = st.frameHeight; }
          if (st?.framesPerSecond != null) s.fps = Math.round(st.framesPerSecond);
          s.limit = st?.qualityLimitationReason && st.qualityLimitationReason !== 'none' ? st.qualityLimitationReason : null;
          onStats(s);
        }).catch(() => onStats(s));
      } else if (track?.receiver) {
        // For the viewer: is this PC's graphics card decoding the video, or its CPU (much heavier)?
        track.receiver.getStats().then((raw) => {
          let v;
          raw.forEach((x) => { if (x.type === 'inbound-rtp') v = x; });
          if (v?.decoderImplementation && v.powerEfficientDecoder != null) s.gpu = !!v.powerEfficientDecoder;
          s.codec = raw.get(v?.codecId)?.mimeType?.split('/')[1];
          onStats(s);
        }).catch(() => onStats(s));
      } else onStats(s);
    }, 1000);
    return () => clearInterval(id);
  }, [onStats, track]);
  return <video ref={ref} autoPlay playsInline muted className={(mirror ? 'mirror ' : '') + (contain ? 'contain' : '')} />;
}

export function StreamTile({ p, user, isLocal, watching, focused, onFocus }) {
  const v = useVoice();
  const ref = useRef();
  const [stats, setStats] = useState(null);
  const [drawing, setDrawing] = useState(false);
  const [tool, setTool] = useState('pen');
  const pref = v.settings.draw || {};
  const color = pref.color || DRAW_COLORS[0];
  const size = DRAW_SIZES.includes(pref.size) ? pref.size : DRAW_SIZES[1];
  const setPref = (patch) => voice.saveSettings({ draw: { ...pref, ...patch } });
  const pub = p.getTrackPublication(Track.Source.ScreenShare);
  const track = pub?.track;
  const id = p.identity;

  const fullscreen = () => (document.fullscreenElement ? document.exitFullscreen() : ref.current?.requestFullscreen());

  if (!isLocal && !watching) {
    return (
      <div className="tile stream-tile not-watching" onClick={onFocus}>
        <div className="stream-preview-bg" style={{ background: user?.color }} />
        <div className="tile-center">
          <Avatar user={user} size={56} />
          <span className="live-badge big">LIVE</span>
          <button className="btn primary" onClick={(e) => { e.stopPropagation(); voice.watch(id, true); }}><Icon name="eye" size={18} /> Watch stream</button>
        </div>
        <div className="tile-name"><Icon name="screen" size={14} /> {user?.username}</div>
      </div>
    );
  }

  // My own stream: no preview unless I ask for it (it also saves drawing my whole screen a second time).
  if (isLocal && !v.showOwnStream) {
    return (
      <div className="tile stream-tile not-watching" onClick={onFocus}>
        <div className="stream-preview-bg" style={{ background: user?.color }} />
        <div className="tile-center">
          <span className="live-badge big">LIVE</span>
          <span>You're streaming</span>
          <button className="btn primary" onClick={(e) => { e.stopPropagation(); voice.setShowOwnStream(true); }}><Icon name="eye" size={18} /> Show my stream</button>
          <button className="btn small" onClick={(e) => { e.stopPropagation(); voice.stopScreenShare(); }}><Icon name="stop" size={16} /> Stop streaming</button>
        </div>
        <div className="tile-name"><Icon name="screen" size={14} /> {user?.username} (you)</div>
      </div>
    );
  }

  return (
    <div ref={ref} className={'tile stream-tile' + (focused ? ' focused' : '')} onDoubleClick={fullscreen} onClick={onFocus}>
      {track ? <VideoEl track={track} contain onStats={setStats} /> : <div className="tile-center muted">Loading stream…</div>}
      {track && <DrawLayer streamer={id} drawing={drawing && voice.canDraw(id)} tool={tool} color={color} size={size} tileRef={ref} />}
      {drawing && voice.canDraw(id) && (
        <div className="draw-toolbar" onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
          <Tooltip text="Brush" side="bottom"><button className={'draw-tool' + (tool === 'pen' ? ' sel' : '')} onClick={() => setTool('pen')} aria-label="Brush"><Icon name="edit" size={18} /></button></Tooltip>
          <Tooltip text="Eraser" side="bottom"><button className={'draw-tool' + (tool === 'eraser' ? ' sel' : '')} onClick={() => setTool('eraser')} aria-label="Eraser"><span className="eraser-icon" /></button></Tooltip>
          <span className="draw-sep" />
          {DRAW_SIZES.map((s, i) => (
            <Tooltip key={s} text={['Thin', 'Normal', 'Thick', 'Extra thick'][i]} side="bottom">
              <button className={'draw-size' + (s === size ? ' sel' : '')} onClick={() => { setPref({ size: s }); setTool('pen'); }} aria-label={'Size ' + (i + 1)}>
                <span style={{ width: 4 + i * 4, height: 4 + i * 4, background: color }} />
              </button>
            </Tooltip>
          ))}
          <span className="draw-sep" />
          {DRAW_COLORS.map((c) => <button key={c} className={'draw-color' + (c === color ? ' sel' : '')} style={{ background: c }} onClick={() => { setPref({ color: c }); setTool('pen'); }} aria-label={'Color ' + c} />)}
          <Tooltip text="Any color" side="bottom">
            <label className={'draw-color draw-custom' + (!DRAW_COLORS.includes(color) ? ' sel' : '')} style={!DRAW_COLORS.includes(color) ? { background: color } : undefined}>
              <input type="color" value={color} onChange={(e) => { setPref({ color: e.target.value }); setTool('pen'); }} />
            </label>
          </Tooltip>
        </div>
      )}
      <div className="tile-name"><span className="live-badge">LIVE</span> {user?.username}{isLocal && ' (you)'}</div>
      {stats && stats.w > 0 && (
        <div className="stream-stats">{stats.w}×{stats.h}{stats.fps != null && ` • ${stats.fps} fps`}{stats.mbps != null && ` • ${stats.mbps} Mbps`}{isLocal && v.shareInfo && ` (max ${v.shareInfo.bitrate}) • ${v.shareInfo.codec.toUpperCase()}${stats.gpu == null ? '' : stats.gpu ? ' (GPU)' : ' (CPU)'}`}{!isLocal && stats.codec && ` • ${stats.codec.toUpperCase()}${stats.gpu == null ? '' : stats.gpu ? ' (your GPU)' : ' (your CPU)'}`}{stats.limit && ` • limited by ${stats.limit === 'cpu' ? 'CPU' : stats.limit === 'bandwidth' ? 'network' : stats.limit}`}</div>
      )}
      <div className="tile-controls" onClick={(e) => e.stopPropagation()}>
        {!isLocal && (
          <div className="tile-vol">
            <Icon name="speaker" size={18} />
            <Slider value={(v.settings.streamVolumes[id] ?? 1) * 100} max={200} onChange={(x) => voice.setStreamVolume(id, x / 100)} />
          </div>
        )}
        <Tooltip text={!voice.canDraw(id) ? (isLocal ? 'Drawing is off' : 'The streamer turned drawing off') : drawing ? 'Stop drawing' : 'Draw on this screen'}>
          <button className={'icon-btn' + (drawing && voice.canDraw(id) ? ' on' : '')} disabled={!voice.canDraw(id)} onClick={() => setDrawing(!drawing)}><Icon name="edit" /></button>
        </Tooltip>
        <Tooltip text={isLocal ? 'Clear all drawings' : 'Clear my drawings'}>
          <button className="icon-btn" onClick={() => voice.clearDrawings(id)}><Icon name="trash" /></button>
        </Tooltip>
        {isLocal && (
          <Tooltip text={v.shareInfo?.allowDraw !== false ? 'Viewers can draw: click to turn off' : 'Viewers can\'t draw: click to turn on'}>
            <button className={'icon-btn draw-perm' + (v.shareInfo?.allowDraw !== false ? ' on' : ' off')} onClick={() => voice.setAllowDraw(v.shareInfo?.allowDraw === false)}><Icon name="people" /></button>
          </Tooltip>
        )}
        {!isLocal && <Tooltip text="Stop watching"><button className="icon-btn" onClick={() => voice.watch(id, false)}><Icon name="close" /></button></Tooltip>}
        {isLocal && <Tooltip text="Hide my stream"><button className="icon-btn" onClick={() => voice.setShowOwnStream(false)}><Icon name="close" /></button></Tooltip>}
        {isLocal && <Tooltip text="Stop streaming"><button className="icon-btn red" onClick={() => voice.stopScreenShare()}><Icon name="stop" /></button></Tooltip>}
        <Tooltip text="Fullscreen"><button className="icon-btn" onClick={fullscreen}><Icon name="full" /></button></Tooltip>
      </div>
    </div>
  );
}

function UserTile({ p, user, state, speaking, onMenu, focused, onFocus }) {
  const cam = p.getTrackPublication(Track.Source.Camera)?.track;
  const isLocal = p === voice.local;
  const theme = user?.theme && user.theme !== 'none' ? user.theme : null;
  return (
    <div className={'tile user-tile' + (theme ? ' pcard-themed th-' + theme : '') + (speaking ? ' speaking' : '') + (focused ? ' focused' : '')} onClick={onFocus}
      onContextMenu={(e) => { e.preventDefault(); onMenu(e, user); }} style={{ '--tile-color': user?.color || '#5865f2', '--accent-user': user?.color }}>
      {/* Same look as the profile card: animated theme, or a gradient from black to the profile color. */}
      {!cam && (theme ? <div className="pcard-bg"><ThemeLayers theme={theme} /></div> : <div className="tile-gradient" />)}
      {cam ? <VideoEl track={cam} mirror={isLocal} /> : (
        <div className="tile-center"><AvatarFx fx={user?.fx} size={80}><Avatar user={user} size={80} speaking={speaking} /></AvatarFx></div>
      )}
      <div className="tile-name">
        {state?.deafened ? <Icon name="headOff" size={14} className="red" /> : state?.muted && <Icon name="micOff" size={14} className="red" />}
        {user?.username || p.name}
      </div>
    </div>
  );
}

export default function VoiceView({ channel, server, usersById, voiceStates, onJoin, onShare, onSoundboard, onUserMenu }) {
  const v = useVoice();
  const [focus, setFocus] = useState(null);
  const inThis = v.channelId === channel.id;
  const others = Object.entries(voiceStates).filter(([, s]) => s.channelId === channel.id);

  if (!inThis) {
    return (
      <div className="voice-view lobby">
        <header className="main-head"><Icon name="speaker" className="ch-icon" /><h3>{channel.name}</h3></header>
        <div className="lobby-body">
          <div className="lobby-avatars">
            {others.length ? others.map(([uid]) => <Avatar key={uid} user={usersById[uid]} size={64} />) : <img src={slimeLogo} alt="" className="lobby-blob" />}
          </div>
          <h2>{channel.name}</h2>
          <p className="muted">{others.length ? `${others.map(([u]) => usersById[u]?.username).join(', ')} ${others.length > 1 ? 'are' : 'is'} in the call` : 'Nobody is here yet.'}</p>
          <button className="btn primary big" onClick={onJoin}>Join call</button>
        </div>
      </div>
    );
  }

  const parts = v.participants();
  const streams = parts.filter((p) => p.getTrackPublication(Track.Source.ScreenShare));
  const tiles = [
    ...streams.map((p) => ({ key: 's' + p.identity, kind: 'stream', p })),
    ...parts.map((p) => ({ key: 'u' + p.identity, kind: 'user', p })),
  ];
  const focusTile = tiles.find((t) => t.key === focus);
  const renderTile = (t, focused) => {
    const user = usersById[t.p.identity];
    const isLocal = t.p === v.local;
    const toggleFocus = () => setFocus(focused ? null : t.key);
    if (t.kind === 'stream') return <StreamTile key={t.key} p={t.p} user={user} isLocal={isLocal} watching={v.watching.has(t.p.identity)} focused={focused} onFocus={toggleFocus} />;
    return <UserTile key={t.key} p={t.p} user={user} state={voiceStates[t.p.identity]} speaking={v.speaking.has(t.p.identity)} onMenu={onUserMenu} focused={focused} onFocus={toggleFocus} />;
  };

  return (
    <div className="voice-view">
      <header className="main-head dark">
        <Icon name="speaker" className="ch-icon" /><h3>{channel.name}</h3>
        <span className="head-sep" /><span className="muted small">{server.name}</span>
        {v.ping != null && <span className="ping-chip">{v.ping} ms</span>}
      </header>
      <div className={'tiles-area' + (focusTile ? ' has-focus' : '')}>
        {focusTile ? (
          <>
            <div className="focus-main">{renderTile(focusTile, true)}</div>
            <div className="focus-strip">{tiles.filter((t) => t !== focusTile).map((t) => renderTile(t, false))}</div>
          </>
        ) : (
          <div className={'tiles n' + Math.min(tiles.length, 9)}>{tiles.map((t) => renderTile(t, false))}</div>
        )}
      </div>
      <div className="call-bar">
        <Tooltip text={v.local?.isCameraEnabled ? 'Turn off camera' : 'Turn on camera'}>
          <button className={'call-btn' + (v.local?.isCameraEnabled ? ' on' : '')} onClick={() => voice.toggleCamera().catch((e) => alert(e.message))}><Icon name="cam" size={24} /></button>
        </Tooltip>
        <Tooltip text={v.shareInfo ? 'Stop streaming' : 'Share screen'}>
          <button className={'call-btn' + (v.shareInfo ? ' on' : '')} onClick={() => (v.shareInfo ? voice.stopScreenShare() : onShare())}><Icon name={v.shareInfo ? 'screenOff' : 'screen'} size={24} /></button>
        </Tooltip>
        <Tooltip text={v.muted ? 'Unmute' : 'Mute'}>
          <button className={'call-btn' + (v.muted || v.deafened ? ' off' : '')} onClick={() => voice.setMuted(!v.muted)}><Icon name={v.muted || v.deafened ? 'micOff' : 'mic'} size={24} /></button>
        </Tooltip>
        <Tooltip text={v.deafened ? 'Undeafen' : 'Deafen'}>
          <button className={'call-btn' + (v.deafened ? ' off' : '')} onClick={() => voice.setDeafened(!v.deafened)}><Icon name={v.deafened ? 'headOff' : 'head'} size={24} /></button>
        </Tooltip>
        <Tooltip text="Soundboard">
          <button className="call-btn" onClick={onSoundboard}><Icon name="sb" size={24} /></button>
        </Tooltip>
        <Tooltip text="Disconnect">
          <button className="call-btn hang" onClick={() => voice.leave()}><Icon name="hangup" size={24} /></button>
        </Tooltip>
      </div>
    </div>
  );
}
