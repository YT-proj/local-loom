// Captions and chapter planning. Pure functions shared by the browser and the server (and tests).
import { keptSegments, clamp } from './effects.js';

export const CAPTION_MAX_CHARS = 64; // about two lines
export const CAPTION_MAX_SECS = 6;
export const CAPTION_GAP = 0.7; // a pause this long starts a new caption
export const CAPTION_HOLD = 0.3; // keep a caption up a little after the last word
export const TITLE_SECS = 3.5;
export const CHAPTER_SECS = 4;
export const FADE = 0.25;
export const MIN_CHAPTER = 15; // seconds between chapters, at least
const MIN_SCORE = 1.5; // a 1.5 s pause, or a screen change

const rid = () => Math.random().toString(36).slice(2, 10);
const endsSentence = (w) => /[.?!]["')\]]?$/.test(w);

// words: [[t0, t1, text], ...] -> [{id, start, end, text}]
// Breaks on pauses and sentence ends; a line that grows too long breaks at its last comma if it can.
export function groupWords(words, duration) {
  const groups = [];
  let cur = [];
  const len = (ws) => ws.reduce((a, w) => a + w.text.length + 1, -1);
  for (const [t0, t1, raw] of words || []) {
    const text = String(raw || '').trim();
    if (!text || !Number.isFinite(+t0) || !Number.isFinite(+t1)) continue;
    const w = { t0: +t0, t1: +t1, text };
    if (cur.length) {
      const last = cur[cur.length - 1];
      const gap = w.t0 - last.t1;
      const sentence = endsSentence(last.text) && len(cur) >= 18;
      const next = len(cur) + 1 + text.length;
      const over = next > CAPTION_MAX_CHARS || w.t1 - cur[0].t0 > CAPTION_MAX_SECS;
      // A sentence ending on this word may run a little long rather than leave it alone on a line.
      const finish = endsSentence(text) && next <= CAPTION_MAX_CHARS * 1.25;
      if (gap > CAPTION_GAP || sentence) {
        groups.push(cur);
        cur = [];
      } else if (over && !finish) {
        // Break after the last comma in the later part of the line, else here.
        let at = cur.length;
        for (let i = cur.length - 1; i > 0; i--) {
          if (/[,;:]$/.test(cur[i].text) && len(cur.slice(0, i + 1)) >= CAPTION_MAX_CHARS * 0.4) {
            at = i + 1;
            break;
          }
        }
        groups.push(cur.slice(0, at));
        cur = cur.slice(at);
      }
    }
    cur.push(w);
  }
  if (cur.length) groups.push(cur);
  const out = groups.map((g) => ({ id: rid(), start: g[0].t0, lastEnd: g[g.length - 1].t1, text: g.map((w) => w.text).join(' ') }));
  return out.map((c, i) => {
    const next = out[i + 1];
    let end = c.lastEnd + CAPTION_HOLD;
    end = Math.max(end, c.start + 0.8); // readable minimum
    if (next) end = Math.min(end, next.start);
    if (Number.isFinite(duration)) end = Math.min(end, duration);
    return { id: c.id, start: round(c.start), end: round(Math.max(end, c.start + 0.05)), text: c.text };
  });
}

const round = (v) => Math.round(v * 1000) / 1000;

// Choose where chapters start. scenes: [{t, score}] from ffmpeg scdet.
// Returns [{start, end, text}] covering the whole recording.
export function planSections(captions, scenes, duration) {
  const caps = [...(captions || [])].sort((a, b) => a.start - b.start);
  // Chapters follow the content: a clear pause or a screen change, at least MIN_CHAPTER apart.
  const want = clamp(Math.floor(duration / 25), 1, 8);
  if (duration < 45) return [{ start: 0, end: duration, text: caps.map((c) => c.text).join(' ') }];
  const minGap = MIN_CHAPTER;
  const sceneNear = (a, b) => (scenes || []).filter((s) => s.t >= a && s.t <= b).reduce((m, s) => Math.max(m, s.score), 0);

  const cands = [];
  if (caps.length >= 2) {
    for (let i = 1; i < caps.length; i++) {
      const prev = caps[i - 1];
      const next = caps[i];
      const gap = Math.max(0, next.start - prev.end);
      const scene = sceneNear(prev.end - 1, next.start + 1);
      const score = Math.min(gap, 4) + (scene > 0 ? 2 + scene / 50 : 0) + (endsSentence(prev.text) ? 0.5 : 0);
      cands.push({ t: next.start, score });
    }
  } else {
    for (const s of scenes || []) cands.push({ t: s.t, score: s.score });
  }
  const picks = [];
  for (const c of cands.sort((a, b) => b.score - a.score)) {
    if (picks.length >= want - 1) break;
    if (c.score < MIN_SCORE) break;
    if (c.t < minGap || duration - c.t < minGap) continue;
    if (picks.some((p) => Math.abs(p - c.t) < minGap)) continue;
    picks.push(c.t);
  }
  const bounds = [0, ...picks.sort((a, b) => a - b), duration];
  const out = [];
  for (let i = 0; i < bounds.length - 1; i++) {
    const [a, b] = [bounds[i], bounds[i + 1]];
    out.push({ start: a, end: b, text: caps.filter((c) => c.start >= a - 0.01 && c.start < b - 0.01).map((c) => c.text).join(' ') });
  }
  return out;
}

const FILLERS = new Set(['so', 'um', 'uh', 'okay', 'ok', 'right', 'and', 'now', 'well', 'alright', 'yeah', 'hi', 'hello', 'there']);
const SMALL = new Set(['a', 'an', 'the', 'of', 'to', 'in', 'on', 'for', 'and', 'or', 'at', 'by', 'with']);

// Rule-based title for a section: its first few meaningful words.
export function ruleTitle(text, fallback) {
  const words = String(text || '').replace(/[^\w'’\s-]/g, ' ').split(/\s+/).filter(Boolean);
  while (words.length && FILLERS.has(words[0].toLowerCase())) words.shift();
  const pick = words.slice(0, 5);
  if (!pick.length) return fallback;
  return pick.map((w, i) => (i > 0 && SMALL.has(w.toLowerCase()) ? w.toLowerCase() : w[0].toUpperCase() + w.slice(1))).join(' ');
}

// Turn sections plus (optional) AI wording into title and chapter cards.
// wording: {title, subtitle, sections: [{title, why}]} or null.
export function buildCards(sections, wording, duration, projectTitle) {
  const cards = [];
  const titleEnd = Math.min(TITLE_SECS, duration * 0.3);
  if (titleEnd >= 1) {
    cards.push({
      id: rid(), kind: 'title', start: 0, end: round(titleEnd),
      title: (wording?.title || '').trim() || projectTitle || 'Untitled recording',
      sub: (wording?.subtitle || '').trim(),
    });
  }
  if (sections.length >= 2) {
    sections.forEach((s, i) => {
      const start = i === 0 ? Math.max(s.start, cards[0]?.end || 0) : s.start;
      const nextStart = sections[i + 1]?.start ?? duration;
      const end = Math.min(start + CHAPTER_SECS, nextStart, duration);
      if (end - start < 1) return;
      const w = wording?.sections?.[i] || {};
      cards.push({
        id: rid(), kind: 'chapter', start: round(start), end: round(end),
        title: (w.title || '').trim() || ruleTitle(s.text, `Part ${i + 1}`),
        sub: (w.why || '').trim(),
      });
    });
  }
  return cards;
}

// ---------- Output timing and SRT ----------

// Source time -> output time, given cuts. Returns null inside a cut.
export function toOutputTime(t, cuts, duration) {
  let acc = 0;
  for (const k of keptSegments(cuts, duration)) {
    if (t < k.start) return null;
    if (t <= k.end) return acc + (t - k.start);
    acc += k.end - k.start;
  }
  return null;
}

// Captions as they land in the export: clipped by cuts, in output time.
export function outputCaptions(captions, cuts, duration) {
  const kept = keptSegments(cuts, duration);
  const out = [];
  for (const c of [...(captions || [])].sort((a, b) => a.start - b.start)) {
    let acc = 0;
    let first = null;
    let last = null;
    for (const k of kept) {
      const a = Math.max(c.start, k.start);
      const b = Math.min(c.end, k.end);
      if (b - a > 0.05) {
        if (first === null) first = acc + (a - k.start);
        last = acc + (b - k.start);
      }
      acc += k.end - k.start;
    }
    if (first !== null && String(c.text).trim()) out.push({ start: first, end: last, text: String(c.text).trim() });
  }
  return out;
}

function srtTime(s) {
  const ms = Math.max(0, Math.round(s * 1000));
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const sec = Math.floor((ms % 60000) / 1000);
  const p = (v, n = 2) => String(v).padStart(n, '0');
  return `${p(h)}:${p(m)}:${p(sec)},${p(ms % 1000, 3)}`;
}

export function toSrt(captions, cuts, duration) {
  return outputCaptions(captions, cuts, duration)
    .map((c, i) => `${i + 1}\n${srtTime(c.start)} --> ${srtTime(c.end)}\n${c.text}\n`)
    .join('\n');
}

// ---------- Editing helpers ----------

// Split a caption at a character position; time is shared in proportion to the text.
export function splitCaption(c, pos) {
  const text = c.text;
  const a = text.slice(0, pos).trim();
  const b = text.slice(pos).trim();
  if (!a || !b) return null;
  const frac = clamp(a.length / (a.length + b.length), 0.1, 0.9);
  const mid = round(c.start + (c.end - c.start) * frac);
  return [{ ...c, end: mid, text: a }, { id: rid(), start: mid, end: c.end, text: b }];
}

export function joinCaptions(a, b) {
  return { ...a, end: Math.max(a.end, b.end), text: `${a.text} ${b.text}`.trim() };
}

// Find and replace across all captions. Whole words, case-insensitive; keeps a leading capital.
export function replaceAll(captions, find, repl) {
  const f = String(find || '').trim();
  if (!f) return { captions, count: 0 };
  const re = new RegExp(`(?<![\\w'])${f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w'])`, 'gi');
  let count = 0;
  const out = captions.map((c) => {
    const text = c.text.replace(re, (m) => {
      count++;
      return /^[A-Z]/.test(m) && /^[a-z]/.test(repl) ? repl[0].toUpperCase() + repl.slice(1) : repl;
    });
    return text === c.text ? c : { ...c, text };
  });
  return { captions: out, count };
}
