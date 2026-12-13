// Drawing on a screen share: strokes are stored in coordinates normalized to the shared video (0..1),
// so they line up on every viewer's tile and on the streamer's real screen whatever the sizes are.
// The desktop app's overlay (desktop/overlay.html) uses a copy of drawStrokes; keep the two in step.

export const DRAW_COLORS = ['#ff3b3b', '#ffd23f', '#3ecf8e', '#4fc8ff', '#b86bff', '#ffffff'];
export const STROKE_LIFE_MS = 6000; // a stroke stays this long after it is finished…
export const STROKE_FADE_MS = 1500; // …fading out during the last part
export const STROKE_WIDTH = 0.004; // relative to the video width

// Where a video with object-fit: contain actually shows its picture inside its box.
export function containRect(boxW, boxH, videoW, videoH) {
  if (!videoW || !videoH || !boxW || !boxH) return { x: 0, y: 0, w: boxW, h: boxH };
  const scale = Math.min(boxW / videoW, boxH / videoH);
  const w = videoW * scale, h = videoH * scale;
  return { x: (boxW - w) / 2, y: (boxH - h) / 2, w, h };
}

export function strokeAlpha(stroke, now) {
  if (!stroke.end) return 1;
  const left = STROKE_LIFE_MS - (now - stroke.end);
  return Math.max(0, Math.min(1, left / STROKE_FADE_MS));
}

// rect: the area (in canvas pixels) that the normalized 0..1 coordinates map to.
export function drawStrokes(ctx, rect, strokes, now) {
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  for (const s of strokes) {
    const a = strokeAlpha(s, now);
    if (a <= 0 || !s.pts.length) continue;
    const px = (p) => [rect.x + p[0] * rect.w, rect.y + p[1] * rect.h];
    const width = Math.max(2, (s.w || STROKE_WIDTH) * rect.w);
    ctx.globalAlpha = a;
    // dark edge first, so a stroke stays visible on any background
    for (const [color, extra] of [['rgba(0,0,0,0.55)', 3], [s.c, 0]]) {
      ctx.strokeStyle = color;
      ctx.lineWidth = width + extra;
      ctx.beginPath();
      const [x0, y0] = px(s.pts[0]);
      ctx.moveTo(x0, y0);
      if (s.pts.length === 1) ctx.lineTo(x0 + 0.01, y0);
      for (let i = 1; i < s.pts.length; i++) {
        const [x1, y1] = px(s.pts[i - 1]);
        const [x2, y2] = px(s.pts[i]);
        ctx.quadraticCurveTo(x1, y1, (x1 + x2) / 2, (y1 + y2) / 2);
      }
      const [xl, yl] = px(s.pts[s.pts.length - 1]);
      ctx.lineTo(xl, yl);
      ctx.stroke();
    }
  }
  ctx.globalAlpha = 1;
}
