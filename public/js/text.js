// Captions, title card and chapter cards. Drawn by the live preview and, in the
// browser at export time, into transparent frames that ffmpeg lays over the video.
// Everything is sized from the frame height so every resolution looks the same.
import { activeAt, clamp } from './effects.js';
import { FADE, visibleText } from './captions.js';

const FONT = '-apple-system, BlinkMacSystemFont, "SF Pro Display", "Helvetica Neue", Arial, sans-serif';
const CAPTION_SIZE = { s: 0.04, m: 0.05, l: 0.062 };
const ACCENT = '#4f8dff';

function wrap(ctx, text, maxW) {
  const words = String(text).split(/\s+/).filter(Boolean);
  const lines = [];
  let line = '';
  for (const w of words) {
    const test = line ? `${line} ${w}` : w;
    if (line && ctx.measureText(test).width > maxW) {
      lines.push(line);
      line = w;
    } else line = test;
  }
  if (line) lines.push(line);
  return lines;
}

// Card opacity at time t: fades in and out, quantised to whole frames' worth of steps.
export function cardAlpha(card, t) {
  const f = Math.min(FADE, (card.end - card.start) / 3);
  const a = clamp(Math.min((t - card.start) / f, (card.end - t) / f), 0, 1);
  return Math.round(a * 20) / 20;
}

// What is on screen at t. Two times with the same key draw identical pixels.
export function textState(edits, t) {
  const cap = edits.captionStyle?.show !== false ? activeAt(edits.captions, t) : null;
  const card = activeAt(edits.cards, t);
  const alpha = card ? cardAlpha(card, t) : 0;
  const key = `${cap ? cap.id : ''}|${card && alpha > 0 ? `${card.id}@${alpha}` : ''}`;
  return { cap, card: alpha > 0 ? card : null, alpha, key };
}

function drawTitle(ctx, W, H, card, alpha) {
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.fillStyle = 'rgba(10,12,18,0.86)';
  ctx.fillRect(0, 0, W, H);
  const ts = Math.round(H * 0.075);
  const ss = Math.round(H * 0.034);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  ctx.font = `700 ${ts}px ${FONT}`;
  const tl = wrap(ctx, card.title, W * 0.8);
  ctx.font = `400 ${ss}px ${FONT}`;
  const sl = card.sub ? wrap(ctx, card.sub, W * 0.7) : [];
  const total = tl.length * ts * 1.15 + (sl.length ? ss * 0.9 + sl.length * ss * 1.35 : 0);
  let y = H / 2 - total / 2 + ts * 0.9;
  ctx.fillStyle = '#fff';
  ctx.font = `700 ${ts}px ${FONT}`;
  for (const l of tl) {
    ctx.fillText(l, W / 2, y);
    y += ts * 1.15;
  }
  if (sl.length) {
    // Accent rule between title and subtitle.
    ctx.fillStyle = ACCENT;
    ctx.fillRect(W / 2 - H * 0.03, y - ts * 0.55, H * 0.06, Math.max(2, H * 0.004));
    y += ss * 0.9;
    ctx.fillStyle = 'rgba(255,255,255,0.78)';
    ctx.font = `400 ${ss}px ${FONT}`;
    for (const l of sl) {
      ctx.fillText(l, W / 2, y);
      y += ss * 1.35;
    }
  }
  ctx.restore();
}

function drawChapter(ctx, W, H, card, alpha, number) {
  const m = H * 0.045;
  const pad = H * 0.022;
  const ts = Math.round(H * 0.04);
  const ws = Math.round(H * 0.026);
  const ns = Math.round(H * 0.022);
  const maxW = Math.min(W * 0.5, H * 0.95);
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.font = `700 ${ts}px ${FONT}`;
  const tl = wrap(ctx, card.title, maxW - pad * 2);
  ctx.font = `400 ${ws}px ${FONT}`;
  const wl = card.sub ? wrap(ctx, card.sub, maxW - pad * 2) : [];
  const label = `CHAPTER ${number}`;
  ctx.font = `700 ${ns}px ${FONT}`;
  let w = ctx.measureText(label).width + ns * 0.1 * label.length;
  ctx.font = `700 ${ts}px ${FONT}`;
  for (const l of tl) w = Math.max(w, ctx.measureText(l).width);
  ctx.font = `400 ${ws}px ${FONT}`;
  for (const l of wl) w = Math.max(w, ctx.measureText(l).width);
  const boxW = w + pad * 2 + H * 0.008;
  const boxH = pad * 2 + ns * 1.6 + tl.length * ts * 1.2 + (wl.length ? ws * 0.35 + wl.length * ws * 1.35 : 0);
  ctx.fillStyle = 'rgba(12,14,20,0.84)';
  ctx.beginPath();
  ctx.roundRect(m, m, boxW, boxH, H * 0.014);
  ctx.fill();
  ctx.fillStyle = ACCENT;
  ctx.fillRect(m, m + H * 0.014, H * 0.006, boxH - H * 0.028);
  const x = m + pad + H * 0.008;
  let y = m + pad + ns;
  ctx.textAlign = 'left';
  ctx.fillStyle = ACCENT;
  ctx.font = `700 ${ns}px ${FONT}`;
  if ('letterSpacing' in ctx) ctx.letterSpacing = `${ns * 0.1}px`;
  ctx.fillText(label, x, y);
  if ('letterSpacing' in ctx) ctx.letterSpacing = '0px';
  y += ns * 0.6;
  ctx.fillStyle = '#fff';
  ctx.font = `700 ${ts}px ${FONT}`;
  for (const l of tl) {
    y += ts * 1.2;
    ctx.fillText(l, x, y - ts * 0.2);
  }
  if (wl.length) {
    y += ws * 0.35;
    ctx.fillStyle = 'rgba(255,255,255,0.75)';
    ctx.font = `400 ${ws}px ${FONT}`;
    for (const l of wl) {
      y += ws * 1.35;
      ctx.fillText(l, x, y - ws * 0.3);
    }
  }
  ctx.restore();
}

function drawCaption(ctx, W, H, cap, size) {
  const fs = Math.round(H * (CAPTION_SIZE[size] || CAPTION_SIZE.m));
  ctx.save();
  ctx.font = `600 ${fs}px ${FONT}`;
  const lines = wrap(ctx, cap.text, W * 0.78);
  const lh = fs * 1.3;
  const padX = fs * 0.55;
  const padY = fs * 0.28;
  const bottom = H * 0.935;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  lines.forEach((l, i) => {
    const y = bottom - (lines.length - 1 - i) * lh;
    const tw = ctx.measureText(l).width;
    ctx.fillStyle = 'rgba(0,0,0,0.74)';
    ctx.beginPath();
    ctx.roundRect(W / 2 - tw / 2 - padX, y - fs * 0.98 - padY, tw + padX * 2, fs * 1.24 + padY * 2, fs * 0.22);
    ctx.fill();
    ctx.fillStyle = '#fff';
    ctx.fillText(l, W / 2, y);
  });
  ctx.restore();
}

export function chapterNumber(edits, card) {
  return edits.cards.filter((c) => c.kind === 'chapter' && c.start <= card.start).length;
}

// Draw the text layer for time t over whatever is already on ctx.
export function drawText(ctx, W, H, edits, t, state = textState(edits, t)) {
  const { cap, card, alpha } = state;
  if (card?.kind === 'title') drawTitle(ctx, W, H, card, alpha);
  else if (card) drawChapter(ctx, W, H, card, alpha, chapterNumber(edits, card));
  const words = cap ? visibleText(cap, edits.cuts) : '';
  if (words) drawCaption(ctx, W, H, { ...cap, text: words }, edits.captionStyle?.size);
}
