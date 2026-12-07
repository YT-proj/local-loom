// Shared maths for the live preview (browser) and the MP4 export (Node builds
// matching ffmpeg expressions from the same constants). Keep the two in step.

export const FPS = 30;
export const EASE = 0.45; // seconds to ease into and out of a zoom
export const SPOT_DIM = 0.6; // darkness outside a highlight
export const SPOT_LINE_FRAC = 0.003; // highlight outline, fraction of source height
export const BORDER_FRAC = 0.03; // bubble ring thickness, fraction of bubble size
export const ROUNDED_FRAC = 0.22; // corner radius of the rounded bubble
export const MIN_SEG = 0.2; // shortest segment, seconds

export const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const smooth = (u) => {
  u = clamp(u, 0, 1);
  return u * u * (3 - 2 * u);
};

export function easeDur(seg) {
  return Math.min(EASE, (seg.end - seg.start) / 2);
}

// 0 outside the segment, eases to 1 inside it.
export function segProgress(seg, t) {
  if (t < seg.start || t > seg.end) return 0;
  const d = easeDur(seg);
  if (d <= 0) return 1;
  return smooth((t - seg.start) / d) * smooth((seg.end - t) / d);
}

export function activeAt(list, t) {
  return (list || []).find((s) => t >= s.start && t < s.end) || null;
}

// Visible window of the source, in normalised source coordinates.
export function zoomRect(zooms, t) {
  let z = 1;
  let cx = 0.5;
  let cy = 0.5;
  for (const s of zooms || []) {
    const p = segProgress(s, t);
    if (p > 0) {
      z = 1 + (s.scale - 1) * p;
      cx = 0.5 + (s.x - 0.5) * p;
      cy = 0.5 + (s.y - 0.5) * p;
      break;
    }
  }
  const w = 1 / z;
  const h = 1 / z;
  return { x: clamp(cx - w / 2, 0, 1 - w), y: clamp(cy - h / 2, 0, 1 - h), w, h, z };
}

// Window a zoom segment settles on once fully zoomed in.
export function zoomTarget(seg) {
  const w = 1 / seg.scale;
  return { x: clamp(seg.x - w / 2, 0, 1 - w), y: clamp(seg.y - w / 2, 0, 1 - w), w, h: w };
}

export function cameraMode(camSegs, t) {
  const s = activeAt(camSegs, t);
  return s ? s.mode : 'bubble';
}

export function mergeRanges(ranges, duration) {
  const sorted = (ranges || [])
    .map((r) => ({ start: clamp(r.start, 0, duration), end: clamp(r.end, 0, duration) }))
    .filter((r) => r.end - r.start > 0.01)
    .sort((a, b) => a.start - b.start);
  const out = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r.start <= last.end + 0.01) last.end = Math.max(last.end, r.end);
    else out.push({ ...r });
  }
  return out;
}

// Parts of the source that survive the cuts.
export function keptSegments(cuts, duration) {
  const out = [];
  let cur = 0;
  for (const c of mergeRanges(cuts, duration)) {
    if (c.start - cur > 0.04) out.push({ start: cur, end: c.start });
    cur = Math.max(cur, c.end);
  }
  if (duration - cur > 0.04) out.push({ start: cur, end: duration });
  return out;
}

export function outputDuration(cuts, duration) {
  return keptSegments(cuts, duration).reduce((a, s) => a + s.end - s.start, 0);
}

// Suggested zooms from recorded clicks: nearby clicks close in time share one zoom.
// clicks: [{t, x, y}] (x, y 0..1 of the screen). Skips time already covered by a zoom.
export function zoomsFromClicks(clicks, duration, existing = [], { scale = 1.8, before = 0.8, after = 2.2 } = {}) {
  const sorted = [...(clicks || [])].filter((c) => c.t >= 0 && c.t <= duration).sort((a, b) => a.t - b.t);
  const groups = [];
  for (const c of sorted) {
    const g = groups[groups.length - 1];
    if (g) {
      const cx = g.sx / g.n;
      const cy = g.sy / g.n;
      if (c.t - g.last <= 2.5 && Math.hypot(c.x - cx, c.y - cy) <= 0.18) {
        g.last = c.t;
        g.sx += c.x;
        g.sy += c.y;
        g.n++;
        continue;
      }
    }
    groups.push({ first: c.t, last: c.t, sx: c.x, sy: c.y, n: 1 });
  }
  const taken = [...(existing || [])].map((z) => ({ start: z.start, end: z.end }));
  const out = [];
  for (const g of groups) {
    let start = Math.max(0, g.first - before);
    let end = Math.min(duration, g.last + after);
    // Hand over from the previous suggestion halfway between the clicks.
    const prev = out[out.length - 1];
    if (prev && prev.end > start) {
      const mid = (prev.lastClick + g.first) / 2;
      prev.end = Math.max(prev.start + 0.6, mid);
      start = prev.end;
    }
    for (const o of taken) {
      if (o.end <= start || o.start >= end) continue;
      if (o.start <= g.first) start = Math.max(start, o.end);
      else end = Math.min(end, o.start);
    }
    if (end - start < 1.2) continue;
    const w = 1 / scale;
    out.push({ start, end, scale, x: clamp(g.sx / g.n, w / 2, 1 - w / 2), y: clamp(g.sy / g.n, w / 2, 1 - w / 2), lastClick: g.last });
  }
  return out.filter((z) => z.end - z.start >= 0.6).map(({ lastClick, ...z }) => z);
}

// Camera bubble placement in pixels for a W x H frame.
export function bubbleGeom(bubble, W, H) {
  const size = Math.max(2, Math.round((bubble.size * H) / 2) * 2);
  const border = bubble.border ? Math.max(2, Math.round(size * BORDER_FRAC)) : 0;
  const outer = size + 2 * border;
  const ox = clamp(Math.round(bubble.x * W - outer / 2), 0, Math.max(0, W - outer));
  const oy = clamp(Math.round(bubble.y * H - outer / 2), 0, Math.max(0, H - outer));
  const radius = bubble.shape === 'rounded' ? Math.round(size * ROUNDED_FRAC) : size / 2;
  return { x: ox + border, y: oy + border, size, border, ox, oy, outer, radius, outerRadius: radius + border };
}

// Export frame size for a resolution choice ('source' or a height).
export function outputSize(src, resolution) {
  const even = (v) => Math.max(2, Math.round(v / 2) * 2);
  const H = even(resolution === 'source' ? src.h : Math.min(+resolution || 1080, src.h));
  return { W: even((src.w * H) / src.h), H };
}

export function defaultEdits(w, h) {
  const size = 0.3;
  const margin = 0.04 * h;
  const B = size * h;
  return {
    cuts: [],
    zooms: [],
    spots: [],
    camera: [],
    captions: [],
    cards: [],
    captionStyle: { show: true, size: 'm' },
    bubble: {
      shape: 'circle',
      size,
      x: (margin + B / 2) / w,
      y: 1 - (margin + B / 2) / h,
      mirror: false,
      border: true,
    },
  };
}

// Defensive clean-up of edits coming from the client or an old project file.
export function sanitiseEdits(e, duration, w, h) {
  const base = defaultEdits(w || 16, h || 9);
  const num = (v, d, a, b) => (Number.isFinite(+v) ? clamp(+v, a, b) : d);
  const seg = (s) => {
    const start = num(s?.start, 0, 0, duration);
    const end = num(s?.end, start, start, duration);
    return { id: String(s?.id || Math.random().toString(36).slice(2, 10)).slice(0, 40), start, end };
  };
  const ok = (s) => s.end - s.start >= 0.05;
  const out = { ...base };
  out.cuts = (e?.cuts || []).map(seg).filter(ok);
  out.zooms = (e?.zooms || [])
    .map((s) => ({ ...seg(s), scale: num(s.scale, 2, 1.05, 5), x: num(s.x, 0.5, 0, 1), y: num(s.y, 0.5, 0, 1) }))
    .filter(ok);
  out.spots = (e?.spots || [])
    .map((s) => {
      const x = num(s.x, 0.25, 0, 1);
      const y = num(s.y, 0.25, 0, 1);
      return { ...seg(s), x, y, w: num(s.w, 0.5, 0.01, 1 - x), h: num(s.h, 0.5, 0.01, 1 - y) };
    })
    .filter(ok);
  out.camera = (e?.camera || [])
    .map((s) => ({ ...seg(s), mode: s.mode === 'full' ? 'full' : 'hidden' }))
    .filter(ok);
  const str = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
  out.captions = (e?.captions || [])
    .map((s) => {
      const c = { ...seg(s), text: str(s.text, 300) };
      if (Array.isArray(s.words)) {
        c.words = s.words.slice(0, 400)
          .filter((w) => Array.isArray(w) && Number.isFinite(+w[0]) && Number.isFinite(+w[1]))
          .map((w) => [clamp(+w[0], 0, duration), clamp(+w[1], 0, duration), str(w[2], 40)]);
      }
      return c;
    })
    .filter(ok)
    .sort((a, b) => a.start - b.start);
  out.cards = (e?.cards || [])
    .map((s) => ({ ...seg(s), kind: s.kind === 'title' ? 'title' : 'chapter', title: str(s.title, 120), sub: str(s.sub, 200) }))
    .filter(ok)
    .sort((a, b) => a.start - b.start);
  const cs = e?.captionStyle || {};
  out.captionStyle = { show: cs.show !== false, size: ['s', 'm', 'l'].includes(cs.size) ? cs.size : 'm' };
  const b = e?.bubble || {};
  out.bubble = {
    shape: b.shape === 'rounded' ? 'rounded' : 'circle',
    size: num(b.size, base.bubble.size, 0.08, 0.8),
    x: num(b.x, base.bubble.x, 0, 1),
    y: num(b.y, base.bubble.y, 0, 1),
    mirror: !!b.mirror,
    border: b.border !== false,
  };
  return out;
}
