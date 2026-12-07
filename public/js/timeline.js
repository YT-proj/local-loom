import { clamp, MIN_SEG, mergeRanges } from './effects.js';
import { fmtTime, esc } from './util.js';
import { visibleText } from './captions.js';

const STEPS = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1200];

/**
 * host: {
 *   duration, hasCamera, thumbs: [url], wave: url|null,
 *   edits(), sel(), range(), time(),
 *   seek(t), select(sel|null), setRange(r|null), beginChange(), changed(), endChange()
 * }
 */
export class Timeline {
  constructor(root, host) {
    this.host = host;
    this.zoom = 1;
    this.tracks = [
      { kind: 'cuts', cls: 'video', label: 'Video', color: '#8d93a1' },
      { kind: null, cls: 'audio', label: 'Audio', color: '#9fb0ff' },
      { kind: 'zooms', cls: 'fx', label: 'Zoom', color: 'var(--zoom)' },
      { kind: 'spots', cls: 'fx', label: 'Highlight', color: 'var(--spot)' },
      ...(host.hasCamera ? [{ kind: 'camera', cls: 'fx', label: 'Camera', color: 'var(--cam)' }] : []),
      { kind: 'captions', cls: 'fx', label: 'Captions', color: 'var(--cap)' },
      { kind: 'cards', cls: 'fx', label: 'Chapters', color: 'var(--card)' },
    ];
    root.innerHTML = `
      <div class="tl-labels"><div></div>${this.tracks.map((t) => `<div data-kind="${t.kind || ''}"><span class="dot" style="background:${t.color}"></span>${t.label}</div>`).join('')}</div>
      <div class="tl-scroll"><div class="tl-inner">
        <div class="tl-ruler"></div>
        <div class="tl-shades"></div>
        ${this.tracks.map((t, i) => `<div class="tl-track ${t.cls}" data-i="${i}"></div>`).join('')}
        <div class="tl-range hidden"></div>
        <div class="tl-playhead"></div>
      </div></div>`;
    root.style.height = `${26 + this.tracks.length * 34 + 12}px`;
    root.querySelector('.tl-labels').addEventListener('click', (e) => {
      const k = e.target.closest('[data-kind]')?.dataset.kind;
      if (k) host.labelClick?.(k);
    });
    this.scroll = root.querySelector('.tl-scroll');
    this.inner = root.querySelector('.tl-inner');
    this.ruler = root.querySelector('.tl-ruler');
    this.shades = root.querySelector('.tl-shades');
    this.rangeEl = root.querySelector('.tl-range');
    this.playhead = root.querySelector('.tl-playhead');
    this.trackEls = [...root.querySelectorAll('.tl-track')];

    const video = this.trackEls[0];
    if (host.thumbs.length) {
      video.innerHTML = `<div class="thumbs">${host.thumbs.map((u) => `<img src="${u}" alt="" draggable="false">`).join('')}</div>`;
    }
    const audio = this.trackEls[1];
    audio.innerHTML = host.wave ? `<img src="${host.wave}" alt="" draggable="false">` : '<span class="noaudio">No audio</span>';

    this.onDown = this.onDown.bind(this);
    this.onWheel = this.onWheel.bind(this);
    this.inner.addEventListener('pointerdown', this.onDown);
    this.scroll.addEventListener('wheel', this.onWheel, { passive: false });
    this.ro = new ResizeObserver(() => this.layout());
    this.ro.observe(this.scroll);
    this.layout();
  }

  get pps() {
    return ((this.scroll.clientWidth - 16) / this.host.duration) * this.zoom;
  }

  setZoom(z, anchorT) {
    const old = this.pps;
    const anchorX = anchorT != null ? anchorT * old - this.scroll.scrollLeft : null;
    this.zoom = clamp(z, 1, 200);
    this.layout();
    if (anchorX != null) this.scroll.scrollLeft = anchorT * this.pps - anchorX;
  }

  layout() {
    const pps = this.pps;
    this.inner.style.width = `${this.host.duration * pps + 16}px`;
    // Ruler
    const step = STEPS.find((s) => s * pps >= 80) || STEPS[STEPS.length - 1];
    const minor = step / 5;
    let html = '';
    const end = this.host.duration;
    for (let t = 0; t <= end + 1e-6; t += step) {
      html += `<div class="tick" style="left:${t * pps}px"><span>${step < 1 ? fmtTime(t, true) : fmtTime(t)}</span></div>`;
      if (minor * pps >= 12) {
        for (let k = 1; k < 5; k++) {
          const mt = t + k * minor;
          if (mt < end) html += `<div class="tick minor" style="left:${mt * pps}px"></div>`;
        }
      }
    }
    this.ruler.innerHTML = html;
    this.render();
  }

  render() {
    const pps = this.pps;
    const edits = this.host.edits();
    const sel = this.host.sel();
    this.tracks.forEach((tr, i) => {
      if (!tr.kind) return;
      const el = this.trackEls[i];
      el.querySelectorAll('.seg').forEach((s) => s.remove());
      for (const s of edits[tr.kind]) {
        const d = document.createElement('div');
        const isSel = sel && sel.kind === tr.kind && sel.id === s.id;
        const cls = { cuts: 'cut', zooms: 'zoom', spots: 'spot', camera: 'camera', captions: 'caption', cards: 'chapcard' }[tr.kind];
        d.className = `seg ${cls}${isSel ? ' sel' : ''}`;
        d.dataset.kind = tr.kind;
        d.dataset.id = s.id;
        d.style.left = `${s.start * pps}px`;
        d.style.width = `${Math.max(4, (s.end - s.start) * pps)}px`;
        const label = tr.kind === 'cuts' ? 'Cut' : tr.kind === 'zooms' ? `${s.scale.toFixed(1)}×` : tr.kind === 'spots' ? 'Highlight'
          : tr.kind === 'captions' ? visibleText(s, edits.cuts) || '(cut)' : tr.kind === 'cards' ? `${s.kind === 'title' ? 'Title: ' : ''}${s.title}` : s.mode === 'full' ? 'Full camera' : 'Hidden';
        d.innerHTML = `<span>${esc(label)}</span>`;
        d.title = `${label}: ${fmtTime(s.start, true)} to ${fmtTime(s.end, true)}`;
        el.appendChild(d);
      }
    });
    // Darken removed parts on every track.
    this.shades.innerHTML = mergeRanges(edits.cuts, this.host.duration)
      .map((c) => `<div class="tl-cutshade" style="left:${c.start * pps}px;width:${(c.end - c.start) * pps}px"></div>`).join('');
    const r = this.host.range();
    this.rangeEl.classList.toggle('hidden', !r);
    if (r) {
      this.rangeEl.style.left = `${r.start * pps}px`;
      this.rangeEl.style.width = `${(r.end - r.start) * pps}px`;
    }
    this.setTime(this.host.time());
  }

  setTime(t, follow = false) {
    const x = t * this.pps;
    this.playhead.style.transform = `translateX(${x}px)`;
    if (follow) {
      const { scrollLeft, clientWidth } = this.scroll;
      if (x > scrollLeft + clientWidth - 40 || x < scrollLeft) this.scroll.scrollLeft = x - 60;
    }
  }

  timeAt(clientX) {
    const rect = this.inner.getBoundingClientRect();
    return clamp((clientX - rect.left) / this.pps, 0, this.host.duration);
  }

  onWheel(e) {
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      this.setZoom(this.zoom * Math.exp(-e.deltaY * 0.01), this.timeAt(e.clientX));
    } else if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
      e.preventDefault();
      this.scroll.scrollLeft += e.deltaY;
    }
  }

  onDown(e) {
    if (e.button !== 0) return;
    const host = this.host;
    const pps = this.pps;
    const x0 = e.clientX;
    const t0 = this.timeAt(e.clientX);
    this.inner.setPointerCapture(e.pointerId);
    let move;
    let up;

    if (e.target.closest('.tl-ruler')) {
      host.seek(t0);
      move = (ev) => host.seek(this.timeAt(ev.clientX));
    } else if (e.target.closest('.seg')) {
      const segEl = e.target.closest('.seg');
      const kind = segEl.dataset.kind;
      const list = host.edits()[kind];
      const s = list.find((v) => v.id === segEl.dataset.id);
      if (!s) return;
      host.select({ kind, id: s.id });
      const rect = segEl.getBoundingClientRect();
      const edgeW = Math.min(8, rect.width / 3);
      const mode = e.clientX - rect.left < edgeW ? 'l' : rect.right - e.clientX < edgeW ? 'r' : 'move';
      const orig = { start: s.start, end: s.end };
      const others = list.filter((v) => v !== s);
      const prevEnd = Math.max(0, ...others.filter((o) => o.end <= orig.start + 1e-6).map((o) => o.end));
      const nextStart = Math.min(host.duration, ...others.filter((o) => o.start >= orig.end - 1e-6).map((o) => o.start));
      const len = orig.end - orig.start;
      const snap = (v) => (Math.abs(v - host.time()) * pps < 7 ? host.time() : v);
      let began = false;
      segEl.style.cursor = mode === 'move' ? 'grabbing' : 'ew-resize';
      move = (ev) => {
        if (!began && Math.abs(ev.clientX - x0) < 3) return;
        if (!began) {
          host.beginChange();
          began = true;
        }
        const dt = (ev.clientX - x0) / pps;
        if (mode === 'move') {
          let ns = orig.start + dt;
          if (snap(ns) !== ns) ns = snap(ns);
          else if (snap(ns + len) !== ns + len) ns = snap(ns + len) - len;
          s.start = clamp(ns, prevEnd, nextStart - len);
          s.end = s.start + len;
        } else if (mode === 'l') {
          s.start = clamp(snap(orig.start + dt), prevEnd, orig.end - MIN_SEG);
        } else {
          s.end = clamp(snap(orig.end + dt), orig.start + MIN_SEG, nextStart);
        }
        host.changed();
      };
      up = () => {
        if (began) host.endChange();
        else host.seek(t0);
      };
    } else {
      // Empty track area: click to seek, drag to select a range.
      host.select(null);
      host.setRange(null);
      host.seek(t0);
      let ranging = false;
      move = (ev) => {
        if (!ranging && Math.abs(ev.clientX - x0) < 4) return;
        ranging = true;
        const t1 = this.timeAt(ev.clientX);
        host.setRange({ start: Math.min(t0, t1), end: Math.max(t0, t1) });
      };
    }

    const onMove = (ev) => move?.(ev);
    const onUp = () => {
      this.inner.removeEventListener('pointermove', onMove);
      this.inner.removeEventListener('pointerup', onUp);
      this.inner.removeEventListener('pointercancel', onUp);
      up?.();
      this.render();
    };
    this.inner.addEventListener('pointermove', onMove);
    this.inner.addEventListener('pointerup', onUp);
    this.inner.addEventListener('pointercancel', onUp);
  }

  destroy() {
    this.ro.disconnect();
    this.inner.removeEventListener('pointerdown', this.onDown);
    this.scroll.removeEventListener('wheel', this.onWheel);
  }
}
