import { zoomRect, zoomTarget, activeAt, cameraMode, bubbleGeom, SPOT_DIM, SPOT_LINE_FRAC } from './effects.js';

function shapePath(ctx, x, y, size, radius) {
  ctx.beginPath();
  if (radius >= size / 2) ctx.arc(x + size / 2, y + size / 2, size / 2, 0, Math.PI * 2);
  else ctx.roundRect(x, y, size, size, radius);
}

function drawCover(ctx, v, x, y, w, h, mirror) {
  const vw = v.videoWidth;
  const vh = v.videoHeight;
  if (!vw || !vh) return;
  const s = Math.max(w / vw, h / vh);
  const sw = w / s;
  const sh = h / s;
  ctx.save();
  if (mirror) {
    ctx.translate(x + w, y);
    ctx.scale(-1, 1);
    x = 0;
    y = 0;
  }
  ctx.drawImage(v, (vw - sw) / 2, (vh - sh) / 2, sw, sh, x, y, w, h);
  ctx.restore();
}

/**
 * Draw one frame. opts:
 *  screen, cam: video elements; edits; t (source seconds); camOn: camera footage exists at t
 *  editZoom: zoom segment being aimed (shows full frame + target window)
 *  editSpot: highlight being drawn (shows it without zoom)
 */
export function drawFrame(ctx, W, H, o) {
  const { screen, cam, edits, t } = o;
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, W, H);
  const sw = screen.videoWidth || o.srcW;
  const sh = screen.videoHeight || o.srcH;
  const editing = o.editZoom || o.editSpot;
  const r = editing ? { x: 0, y: 0, w: 1, h: 1 } : zoomRect(edits.zooms, t);
  if (screen.readyState >= 2 && sw) ctx.drawImage(screen, r.x * sw, r.y * sh, r.w * sw, r.h * sh, 0, 0, W, H);

  const map = (u, v) => [((u - r.x) / r.w) * W, ((v - r.y) / r.h) * H];
  const spot = o.editSpot || activeAt(edits.spots, t);
  if (spot) {
    const [x0, y0] = map(spot.x, spot.y);
    const [x1, y1] = map(spot.x + spot.w, spot.y + spot.h);
    ctx.save();
    ctx.fillStyle = `rgba(0,0,0,${SPOT_DIM})`;
    ctx.beginPath();
    ctx.rect(0, 0, W, H);
    ctx.rect(x0, y0, x1 - x0, y1 - y0);
    ctx.fill('evenodd');
    const lw = Math.max(1, (Math.max(2, Math.round(o.srcH * SPOT_LINE_FRAC)) / o.srcH) * (H / r.h));
    ctx.strokeStyle = 'rgba(255,255,255,0.9)';
    ctx.lineWidth = lw;
    ctx.strokeRect(x0 + lw / 2, y0 + lw / 2, x1 - x0 - lw, y1 - y0 - lw);
    ctx.restore();
  }

  if (o.editZoom) {
    const z = zoomTarget(o.editZoom);
    const [x0, y0] = map(z.x, z.y);
    const [x1, y1] = map(z.x + z.w, z.y + z.h);
    ctx.save();
    ctx.fillStyle = 'rgba(8,10,16,0.55)';
    ctx.beginPath();
    ctx.rect(0, 0, W, H);
    ctx.rect(x0, y0, x1 - x0, y1 - y0);
    ctx.fill('evenodd');
    ctx.strokeStyle = '#4f8dff';
    ctx.lineWidth = Math.max(2, W / 500);
    ctx.setLineDash([W / 90, W / 150]);
    ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
    ctx.setLineDash([]);
    const fs = Math.round(W / 45);
    ctx.font = `600 ${fs}px -apple-system, system-ui, sans-serif`;
    const label = `${o.editZoom.scale.toFixed(1)}×`;
    const tw = ctx.measureText(label).width;
    ctx.fillStyle = '#4f8dff';
    ctx.fillRect(x0, y0, tw + fs, fs * 1.6);
    ctx.fillStyle = '#fff';
    ctx.fillText(label, x0 + fs / 2, y0 + fs * 1.15);
    ctx.restore();
  }

  if (cam && o.camOn && cam.readyState >= 2) {
    const mode = cameraMode(edits.camera, t);
    const b = edits.bubble;
    if (mode === 'full') {
      drawCover(ctx, cam, 0, 0, W, H, b.mirror);
    } else if (mode === 'bubble') {
      const g = bubbleGeom(b, W, H);
      if (g.border) {
        ctx.fillStyle = '#fff';
        shapePath(ctx, g.ox, g.oy, g.outer, g.outerRadius);
        ctx.fill();
      }
      ctx.save();
      shapePath(ctx, g.x, g.y, g.size, g.radius);
      ctx.clip();
      drawCover(ctx, cam, g.x, g.y, g.size, g.size, b.mirror);
      ctx.restore();
    }
  }
}

// Is the point (canvas pixels) on the camera bubble?
export function hitBubble(edits, W, H, px, py, t) {
  if (cameraMode(edits.camera, t) !== 'bubble') return false;
  const g = bubbleGeom(edits.bubble, W, H);
  const cx = g.ox + g.outer / 2;
  const cy = g.oy + g.outer / 2;
  if (edits.bubble.shape === 'circle') return Math.hypot(px - cx, py - cy) <= g.outer / 2;
  return px >= g.ox && px <= g.ox + g.outer && py >= g.oy && py <= g.oy + g.outer;
}
