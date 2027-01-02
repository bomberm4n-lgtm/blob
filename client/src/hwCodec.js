// Screen share in H.264 on the graphics card.
// The LiveKit server accepts two H.264 profiles: Constrained Baseline (42e0..) and High (6400..). It ends up on the
// first one, which Chromium on Windows encodes on the CPU (OpenH264) - the stream then fights the game for CPU.
// High is encoded by the graphics card, so for screen tracks it is offered first. The other codecs stay in the list
// as a fallback.
const screenTracks = new WeakSet();

export function preferHardwareH264(track) {
  screenTracks.add(track);
  const proto = window.RTCPeerConnection?.prototype;
  if (!proto || proto.blobH264) return;
  const original = proto.addTransceiver;
  proto.blobH264 = true;
  proto.addTransceiver = function (trackOrKind, init) {
    const tr = original.call(this, trackOrKind, init);
    if (typeof trackOrKind === 'object' && screenTracks.has(trackOrKind)) {
      try {
        const all = RTCRtpSender.getCapabilities('video').codecs;
        const high = (c) => /h264/i.test(c.mimeType) && /profile-level-id=6400/i.test(c.sdpFmtpLine || '') && /packetization-mode=1/.test(c.sdpFmtpLine);
        if (all.some(high)) tr.setCodecPreferences([...all.filter(high), ...all.filter((c) => !high(c))]);
      } catch (e) { console.warn('[share] could not prefer the hardware H.264 profile', e); }
    }
    return tr;
  };
}

// Can this PC decode a received video on its graphics card? (codec: the 'codec' entry of getStats)
const known = new Map();
export async function canDecodeOnGpu(codec, width, height) {
  const contentType = codec.mimeType + (codec.sdpFmtpLine ? ';' + codec.sdpFmtpLine : '');
  const key = contentType + width + 'x' + height;
  if (!known.has(key)) {
    const video = { contentType, width, height, bitrate: 8_000_000, framerate: 30 };
    known.set(key, await navigator.mediaCapabilities.decodingInfo({ type: 'webrtc', video }).then((r) => r.supported && r.powerEfficient, () => false));
  }
  return known.get(key);
}
