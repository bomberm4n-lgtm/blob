// Drawing on a screen share: strokes are stored in coordinates normalized to the shared video (0..1),
// so they line up on every viewer's tile and on the streamer's real screen whatever the sizes are.
// The desktop app's overlay (desktop/overlay.html) uses a copy of drawStrokes; keep the two in step.

export const DRAW_COLORS = ['#ff3b3b', '#ff8a3d', '#ffd23f', '#3ecf8e', '#4fc8ff', '#b86bff', '#ff4fd8', '#ffffff', '#111111'];
// Brush sizes, relative to the video width (S / M / L / XL).
export const DRAW_SIZES = [0.002, 0.004, 0.008, 0.015];
export const ERASER_RADIUS = 0.02; // relative to the video width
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

// Does the eraser circle (center x,y; radius r; all relative to the video width, so aspect = w/h)
// touch this stroke? Strokes are made of segments between their points.
export function strokeHit(stroke, x, y, r, aspect = 16 / 9) {
  const sx = (p) => p[0], sy = (p) => p[1] / aspect; // y scaled to width units
  const cx = x, cy = y / aspect;
  const reach = r + (stroke.w || STROKE_WIDTH) / 2;
  const pts = stroke.pts;
  for (let i = 0; i < pts.length; i++) {
    const ax = sx(pts[i]), ay = sy(pts[i]);
    const b = pts[i + 1] || pts[i];
    const bx = sx(b), by = sy(b);
    const dx = bx - ax, dy = by - ay;
    const len = dx * dx + dy * dy;
    const t = len ? Math.max(0, Math.min(1, ((cx - ax) * dx + (cy - ay) * dy) / len)) : 0;
    if (Math.hypot(cx - (ax + t * dx), cy - (ay + t * dy)) <= reach) return true;
  }
  return false;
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
