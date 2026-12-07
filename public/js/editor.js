import { api, esc, fmtTime, fmtDate, toast, modal, uid, $, sleep } from './util.js';
import { Timeline } from './timeline.js';
import { drawFrame, hitBubble } from './preview.js';
import {
  keptSegments, outputDuration, mergeRanges, clamp, MIN_SEG, sanitiseEdits, defaultEdits, outputSize, FPS, zoomsFromClicks,
} from './effects.js';
import { drawText, textState } from './text.js';
import { createCaptionsPanel } from './captions-panel.js';

const ICON_PLAY = '<svg width="14" height="14" viewBox="0 0 14 14"><path d="M3 1.8v10.4a.6.6 0 0 0 .9.5l8.4-5.2a.6.6 0 0 0 0-1L3.9 1.3a.6.6 0 0 0-.9.5Z" fill="currentColor"/></svg>';
const ICON_PAUSE = '<svg width="14" height="14" viewBox="0 0 14 14"><rect x="2.5" y="1.5" width="3.2" height="11" rx="1" fill="currentColor"/><rect x="8.3" y="1.5" width="3.2" height="11" rx="1" fill="currentColor"/></svg>';
const EXPORT_PREFS = 'loom.export';

const KIND_NAMES = { cuts: 'Cut', zooms: 'Zoom', spots: 'Highlight', camera: 'Camera', captions: 'Caption', cards: 'Card' };

export async function mount(root, id) {
  let project;
  try {
    project = await api('GET', `/api/projects/${id}`);
  } catch (e) {
    root.innerHTML = `<header class="topbar"><a class="btn ghost" href="#/">&larr; Library</a></header>
      <div class="library"><p class="hint">Could not open this recording: ${esc(e.message)}</p></div>`;
    return () => {};
  }
  if (project.status !== 'ready') {
    root.innerHTML = `<header class="topbar"><a class="btn ghost" href="#/">&larr; Library</a></header>
      <div class="library"><p class="hint">This recording is not ready to edit${project.error ? `: ${esc(project.error)}` : ''}. Try Recover from the library.</p></div>`;
    return () => {};
  }

  const dur = project.duration;
  const src = project.screen;
  const hasCam = !!project.camera;
  const camOff = project.camera?.offset || 0;
  const camDur = project.camera?.duration ?? Infinity;
  const S = {
    edits: sanitiseEdits(project.edits || defaultEdits(src.w, src.h), dur, src.w, src.h),
    sel: null,
    range: null,
    t: 0,
    playing: false,
    camOn: hasCam,
    alive: true,
    tab: 'edit',
  };

  root.innerHTML = `
    <header class="topbar">
      <a class="btn ghost" href="#/">&larr; Library</a>
      <input class="title-input" id="title" maxlength="200" value="${esc(project.title)}" spellcheck="false">
      <span class="save-state" id="saveState"></span>
      <div class="spacer"></div>
      <button class="btn icon ghost" id="undoBtn" title="Undo (⌘Z)">↶</button>
      <button class="btn icon ghost" id="redoBtn" title="Redo (⇧⌘Z)">↷</button>
      <button class="btn" id="silenceBtn" ${src.hasAudio ? '' : 'disabled title="No audio in this recording"'}>Remove pauses</button>
      <button class="btn primary" id="exportBtn">Export MP4</button>
    </header>
    <div class="editor">
      <div class="ed-main">
        <div class="stage"><canvas id="cv"></canvas><div class="stage-tip hidden" id="tip"></div></div>
        <aside class="inspector" id="insp"></aside>
      </div>
      <div class="transport">
        <button class="btn icon" id="playBtn" title="Play or pause (Space)">${ICON_PLAY}</button>
        <div class="time num" id="time"></div>
        <div class="divider"></div>
        <button class="btn tool-cut" id="cutBtn" title="Remove the selected range"><span class="dot"></span>Cut<span class="key">X</span></button>
        <button class="btn tool-zoom" id="zoomBtn" title="Zoom in on part of the screen"><span class="dot"></span>Zoom<span class="key">Z</span></button>
        <button class="btn tool-spot" id="spotBtn" title="Dim everything except one area"><span class="dot"></span>Highlight<span class="key">H</span></button>
        ${hasCam ? `<button class="btn tool-cam" id="hideBtn" title="Hide the camera bubble"><span class="dot"></span>Hide camera<span class="key">C</span></button>
        <button class="btn tool-cam" id="fullBtn" title="Show the camera full screen"><span class="dot"></span>Full camera<span class="key">F</span></button>` : ''}
        <div class="grow"></div>
        <button class="btn icon ghost" id="tlOut" title="Zoom timeline out">−</button>
        <button class="btn icon ghost" id="tlIn" title="Zoom timeline in (or ⌘ + scroll)">+</button>
      </div>
      <div class="timeline" id="tl"></div>
    </div>
    <div style="position:fixed;width:2px;height:2px;opacity:0;pointer-events:none;overflow:hidden" id="vids"></div>`;

  // ---------- Media ----------
  const screenV = document.createElement('video');
  screenV.preload = 'auto';
  screenV.playsInline = true;
  screenV.src = `/media/${id}/${src.file}`;
  let camV = null;
  if (hasCam) {
    camV = document.createElement('video');
    camV.preload = 'auto';
    camV.playsInline = true;
    camV.muted = true;
    camV.src = `/media/${id}/${project.camera.file}`;
  }
  $('#vids', root).append(screenV, ...(camV ? [camV] : []));
  screenV.addEventListener('error', () => toast('The recording could not be played in this browser', 'error'));

  const cv = $('#cv', root);
  const scale = Math.min(1, 1920 / src.w);
  cv.width = Math.round(src.w * scale);
  cv.height = Math.round(src.h * scale);
  const ctx = cv.getContext('2d');

  // ---------- History and saving ----------
  const hist = { undo: [], redo: [] };
  const snapshot = () => {
    hist.undo.push(JSON.stringify(S.edits));
    if (hist.undo.length > 300) hist.undo.shift();
    hist.redo.length = 0;
  };
  const setSaveState = (s) => {
    $('#saveState', root).textContent = s;
  };
  let saveTimer = null;
  let saving = Promise.resolve();
  const payload = () => ({ title: $('#title', root).value, edits: S.edits });
  function scheduleSave() {
    setSaveState('Editing…');
    clearTimeout(saveTimer);
    saveTimer = setTimeout(flushSave, 500);
  }
  function flushSave() {
    clearTimeout(saveTimer);
    saveTimer = null;
    const body = payload();
    saving = saving.then(async () => {
      try {
        const p = await api('PUT', `/api/projects/${id}`, body);
        project.title = p.title;
        setSaveState('Saved');
      } catch (e) {
        setSaveState('Not saved');
        toast(`Could not save: ${e.message}`, 'error');
      }
    });
    return saving;
  }
  const onPageHide = () => {
    if (saveTimer) fetch(`/api/projects/${id}`, { method: 'PUT', keepalive: true, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload()) });
  };
  window.addEventListener('pagehide', onPageHide);

  function changed() {
    timeline.render();
    renderInspector();
    scheduleSave();
  }
  function mutate(fn) {
    snapshot();
    fn(S.edits);
    changed();
  }
  function restore(json) {
    S.edits = JSON.parse(json);
    if (S.sel && !selectedSeg()) S.sel = null;
    changed();
  }
  function undo() {
    if (!hist.undo.length) return toast('Nothing to undo');
    hist.redo.push(JSON.stringify(S.edits));
    restore(hist.undo.pop());
  }
  function redo() {
    if (!hist.redo.length) return;
    hist.undo.push(JSON.stringify(S.edits));
    restore(hist.redo.pop());
  }

  const selectedSeg = () => (S.sel ? S.edits[S.sel.kind]?.find((s) => s.id === S.sel.id) || null : null);

  // ---------- Playback ----------
  function syncCam() {
    if (!camV) return;
    // The camera may start a fraction later than the screen; hold its first frame.
    const ct = Math.max(0, S.t - camOff);
    S.camOn = ct <= camDur;
    if (!S.camOn) {
      if (!camV.paused) camV.pause();
      return;
    }
    if (Math.abs(camV.currentTime - ct) > (S.playing ? 0.25 : 0.02)) camV.currentTime = ct;
    if (S.playing && camV.paused) camV.play().catch(() => {});
    if (!S.playing && !camV.paused) camV.pause();
  }

  function seek(t) {
    S.t = clamp(t, 0, dur);
    screenV.currentTime = S.t;
    syncCam();
    timeline.setTime(S.t);
    updateTime();
  }

  function play() {
    const kept = keptSegments(S.edits.cuts, dur);
    if (!kept.length) return toast('Everything is cut');
    const last = kept[kept.length - 1];
    if (S.t >= last.end - 0.05) seek(kept[0].start);
    S.playing = true;
    screenV.play().catch((e) => {
      S.playing = false;
      toast(`Cannot play: ${e.message}`, 'error');
      updatePlay();
    });
    syncCam();
    updatePlay();
  }
  function pause() {
    S.playing = false;
    screenV.pause();
    camV?.pause();
    S.t = screenV.currentTime;
    updatePlay();
    updateTime();
  }
  const togglePlay = () => (S.playing ? pause() : play());
  function updatePlay() {
    $('#playBtn', root).innerHTML = S.playing ? ICON_PAUSE : ICON_PLAY;
  }
  function updateTime() {
    $('#time', root).innerHTML = `<b>${fmtTime(S.t, true)}</b> / ${fmtTime(dur, true)}`;
  }

  let raf = 0;
  function frame() {
    if (!S.alive) return;
    if (S.playing) {
      let t = screenV.currentTime;
      const cut = S.edits.cuts.find((c) => t >= c.start && t < c.end - 0.02);
      if (cut) {
        if (cut.end >= dur - 0.05) {
          pause();
          t = cut.start;
        } else {
          screenV.currentTime = cut.end;
          t = cut.end;
        }
      }
      if (screenV.ended || t >= dur - 0.02) pause();
      S.t = t;
      syncCam();
      timeline.setTime(t, true);
      updateTime();
    }
    const seg = selectedSeg();
    drawFrame(ctx, cv.width, cv.height, {
      screen: screenV,
      cam: camV,
      edits: S.edits,
      t: S.t,
      camOn: S.camOn,
      editZoom: S.sel?.kind === 'zooms' ? seg : null,
      editSpot: S.sel?.kind === 'spots' ? seg : null,
      srcW: src.w,
      srcH: src.h,
    });
    if (!(S.sel?.kind === 'zooms' || S.sel?.kind === 'spots')) drawText(ctx, cv.width, cv.height, S.edits, S.t);
    panel.onTime(S.t);
    raf = requestAnimationFrame(frame);
  }

  // ---------- Adding and removing segments ----------
  function freeSlot(list, start, end) {
    for (const o of [...list].sort((a, b) => a.start - b.start)) {
      if (o.end <= start || o.start >= end) continue;
      if (o.start <= start) start = o.end;
      else end = o.start;
    }
    return end - start >= MIN_SEG ? { start, end } : null;
  }

  function addSeg(kind, extra, len) {
    const r = S.range || { start: S.t, end: Math.min(dur, S.t + len) };
    const slot = freeSlot(S.edits[kind], r.start, r.end);
    if (!slot) {
      toast(`There is already a ${KIND_NAMES[kind].toLowerCase()} here. Click it to edit, or move the playhead.`);
      return;
    }
    const seg = { id: uid(), ...slot, ...extra };
    mutate((e) => {
      e[kind].push(seg);
      e[kind].sort((a, b) => a.start - b.start);
    });
    S.sel = { kind, id: seg.id };
    S.range = null;
    if (S.t < seg.start || S.t > seg.end) seek(seg.start + Math.min(0.6, (seg.end - seg.start) / 2));
    timeline.render();
    renderInspector();
  }

  const actions = {
    cut() {
      if (!S.range) return toast('Drag across the timeline to select the part to cut');
      const r = S.range;
      mutate((e) => {
        e.cuts = mergeRanges([...e.cuts, r], dur).map((c) => ({ id: uid(), ...c }));
      });
      S.range = null;
      if (S.t > r.start && S.t < r.end) seek(r.end);
      timeline.render();
      renderInspector();
    },
    zoom: () => addSeg('zooms', { scale: 2, x: 0.5, y: 0.5 }, 3),
    spot: () => addSeg('spots', { x: 0.25, y: 0.25, w: 0.5, h: 0.5 }, 3),
    hide: () => hasCam && addSeg('camera', { mode: 'hidden' }, 3),
    full: () => hasCam && addSeg('camera', { mode: 'full' }, 3),
    clickZooms() {
      const add = zoomsFromClicks(project.clicks, dur, S.edits.zooms);
      if (!add.length) return;
      mutate((e) => {
        e.zooms.push(...add.map((z) => ({ id: uid(), ...z })));
        e.zooms.sort((a, b) => a.start - b.start);
      });
      toast(`Added ${add.length} ${add.length === 1 ? 'zoom' : 'zooms'}. Click one on the timeline to adjust it, or ⌘Z to undo.`);
    },
    remove() {
      const seg = selectedSeg();
      if (!seg) return;
      const kind = S.sel.kind;
      mutate((e) => {
        e[kind] = e[kind].filter((s) => s !== seg);
      });
      S.sel = null;
      timeline.render();
      renderInspector();
    },
  };

  // ---------- Inspector ----------
  const insp = $('#insp', root);
  let sliding = false;
  const panel = createCaptionsPanel({
    S, id, project, dur,
    hasAudio: !!src.hasAudio,
    mutate, snapshot, scheduleSave, seek, renderInspector, undo, redo,
    get timeline() { return timeline; },
    title: () => $('#title', root).value.trim(),
  });

  function renderInspector() {
    const scrollTop = insp.scrollTop;
    const keepScroll = insp.dataset.view === S.tab;
    insp.dataset.view = S.tab;
    renderInspectorInner();
    if (keepScroll) insp.scrollTop = scrollTop;
    if (S.tab !== 'edit') panel.afterRender(insp);
  }

  function renderInspectorInner() {
    const tip = $('#tip', root);
    tip.classList.add('hidden');
    if (S.tab !== 'edit') {
      insp.innerHTML = panel.tabsHtml() + panel.body();
      return;
    }
    const seg = selectedSeg();
    let html = panel.tabsHtml();
    const head = (kind, color) => `<h3><span class="swatch" style="background:${color}"></span>${KIND_NAMES[kind]}${kind === 'camera' ? '' : ''}</h3>
      <div class="kv num"><span>From</span><span>${fmtTime(seg.start, true)}</span><span>To</span><span>${fmtTime(seg.end, true)}</span><span>Length</span><span>${(seg.end - seg.start).toFixed(1)} s</span></div>`;
    const del = (label) => `<button class="btn danger" data-act="remove">${label} <span class="key">⌫</span></button>`;

    if (seg && S.sel.kind === 'zooms') {
      tip.textContent = 'Click or drag on the preview to aim the zoom. Scroll to change how far it zooms.';
      tip.classList.remove('hidden');
      html += `<div class="group">${head('zooms', 'var(--zoom)')}
        <label class="field">Zoom amount<div class="slider-row"><input type="range" min="1.2" max="4" step="0.1" value="${seg.scale}" data-prop="scale"><output>${seg.scale.toFixed(1)}×</output></div></label>
        <p class="hint">The zoom eases in and out at the edges of the block. Drag the block's ends on the timeline to change when it happens.</p>
        ${del('Delete zoom')}</div>`;
    } else if (seg && S.sel.kind === 'spots') {
      tip.textContent = 'Drag on the preview to draw the area to highlight.';
      tip.classList.remove('hidden');
      html += `<div class="group">${head('spots', 'var(--spot)')}
        <p class="hint">Everything outside the box is dimmed so viewers know where to look. Works together with zooms.</p>
        ${del('Delete highlight')}</div>`;
    } else if (seg && S.sel.kind === 'camera') {
      html += `<div class="group">${head('camera', 'var(--cam)')}
        <div class="segmented" data-prop="mode">
          <button data-v="hidden" class="${seg.mode === 'hidden' ? 'on' : ''}">Hidden</button>
          <button data-v="full" class="${seg.mode === 'full' ? 'on' : ''}">Full screen</button>
        </div>
        ${del('Delete')}</div>`;
    } else if (seg && S.sel.kind === 'cuts') {
      html += `<div class="group">${head('cuts', 'var(--cut)')}
        <p class="hint">This part is skipped in playback and left out of the export.</p>
        <button class="btn" data-act="remove">Restore this part <span class="key">⌫</span></button></div>`;
    } else {
      if (S.range) {
        html += `<div class="group"><h3><span class="swatch" style="background:var(--accent)"></span>Selection</h3>
          <div class="kv num"><span>From</span><span>${fmtTime(S.range.start, true)}</span><span>To</span><span>${fmtTime(S.range.end, true)}</span><span>Length</span><span>${(S.range.end - S.range.start).toFixed(1)} s</span></div>
          <div class="row">
            <button class="btn tool-cut" data-act="cut"><span class="dot"></span>Cut</button>
            <button class="btn tool-zoom" data-act="zoom"><span class="dot"></span>Zoom</button>
          </div>
          <div class="row">
            <button class="btn tool-spot" data-act="spot"><span class="dot"></span>Highlight</button>
            ${hasCam ? '<button class="btn tool-cam" data-act="hide"><span class="dot"></span>Hide cam</button>' : ''}
          </div></div><div class="sep"></div>`;
      }
      const e = S.edits;
      html += `<div class="group"><h3>Recording</h3>
        <div class="kv num">
          <span>Recorded</span><span>${fmtDate(project.createdAt)}</span>
          <span>Original length</span><span>${fmtTime(dur, true)}</span>
          <span>After cuts</span><span>${fmtTime(outputDuration(e.cuts, dur), true)}</span>
          <span>Source size</span><span>${src.w}×${src.h}</span>
          <span>Edits</span><span>${e.cuts.length} cuts, ${e.zooms.length} zooms, ${e.spots.length} highlights</span>
          <span>Text</span><span>${e.captions.length} captions, ${e.cards.length} cards</span>
        </div></div>`;
      if (project.clicks?.length) {
        const n = zoomsFromClicks(project.clicks, dur, e.zooms).length;
        html += `<div class="sep"></div><div class="group"><h3><span class="swatch" style="background:var(--zoom)"></span>Your clicks</h3>
          <p class="hint">${project.clicks.length} ${project.clicks.length === 1 ? 'click was' : 'clicks were'} recorded. Add a zoom on each spot you clicked; nearby clicks share one zoom.</p>
          <button class="btn" data-act="clickZooms" ${n ? '' : 'disabled'}>${n ? `Zoom to my clicks (${n})` : 'Every click already has a zoom'}</button></div>`;
      }
      if (hasCam) {
        const b = e.bubble;
        html += `<div class="sep"></div><div class="group"><h3>Camera bubble</h3>
          <div class="segmented" data-prop="shape">
            <button data-v="circle" class="${b.shape === 'circle' ? 'on' : ''}">Circle</button>
            <button data-v="rounded" class="${b.shape === 'rounded' ? 'on' : ''}">Rounded square</button>
          </div>
          <label class="field">Size<div class="slider-row"><input type="range" min="0.1" max="0.6" step="0.01" value="${b.size}" data-prop="size"><output>${Math.round(b.size * 100)}%</output></div></label>
          <label class="check"><input type="checkbox" data-prop="mirror" ${b.mirror ? 'checked' : ''}> Mirror camera</label>
          <label class="check"><input type="checkbox" data-prop="border" ${b.border ? 'checked' : ''}> White border</label>
          <p class="hint">Drag the bubble on the preview to move it. Scroll over it to resize.</p>
        </div>`;
      }
      if (project.exports?.length) {
        html += `<div class="sep"></div><div class="group"><h3>Exports</h3>
          ${project.exports.slice(0, 4).map((x, i) => `<div class="slider-row"><span class="hint" style="flex:1">${esc(fmtDate(x.createdAt))} ${x.height ? `${x.height}p` : ''}</span>
            <button class="btn small" data-reveal="${i}">Show in Finder</button></div>`).join('')}</div>`;
      }
      html += `<div class="sep"></div><div class="group"><h3>Shortcuts</h3><div class="shortcuts">
        <kbd>Space</kbd><span>Play or pause</span>
        <kbd>Drag</kbd><span>Select a range on the timeline</span>
        <kbd>X</kbd><span>Cut the selected range</span>
        <kbd>Z</kbd><span>Add a zoom</span>
        <kbd>H</kbd><span>Add a highlight</span>
        ${hasCam ? '<kbd>C / F</kbd><span>Hide camera / full camera</span>' : ''}
        <kbd>⌫</kbd><span>Delete the selected block</span>
        <kbd>← →</kbd><span>Step a frame (⇧ for 1 s)</span>
        <kbd>⌘Z</kbd><span>Undo (⇧⌘Z to redo)</span>
      </div></div>`;
    }
    insp.innerHTML = html;
  }

  insp.addEventListener('click', (e) => {
    if (panel.onClick(e)) return;
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act) return actions[act]?.();
    const rev = e.target.closest('[data-reveal]');
    if (rev) {
      const x = project.exports[+rev.dataset.reveal];
      api('POST', `/api/projects/${id}/reveal`, { file: x.file }).catch((err) => toast(err.message, 'error'));
      return;
    }
    const segBtn = e.target.closest('.segmented[data-prop] button');
    if (segBtn) {
      const prop = segBtn.parentElement.dataset.prop;
      const v = segBtn.dataset.v;
      if (prop === 'mode') {
        const seg = selectedSeg();
        if (seg) mutate(() => { seg.mode = v; });
      } else if (prop === 'shape') mutate((ed) => { ed.bubble.shape = v; });
    }
  });
  insp.addEventListener('input', (e) => {
    if (panel.onInput(e)) return;
    const prop = e.target.dataset.prop;
    if (!prop) return;
    if (e.target.type === 'range') {
      if (!sliding) {
        snapshot();
        sliding = true;
      }
      const v = +e.target.value;
      if (prop === 'scale') {
        const seg = selectedSeg();
        if (seg) {
          seg.scale = v;
          aimZoom(seg, seg.x, seg.y);
          e.target.nextElementSibling.textContent = `${v.toFixed(1)}×`;
        }
      } else if (prop === 'size') {
        S.edits.bubble.size = v;
        e.target.nextElementSibling.textContent = `${Math.round(v * 100)}%`;
      }
      timeline.render();
      scheduleSave();
    }
  });
  insp.addEventListener('keydown', (e) => panel.onKeydown(e));
  insp.addEventListener('focusout', (e) => panel.onFocusOut(e));
  insp.addEventListener('change', (e) => {
    if (panel.onChange(e)) return;
    const prop = e.target.dataset.prop;
    if (e.target.type === 'range') {
      sliding = false;
      return;
    }
    if (prop === 'mirror' || prop === 'border') mutate((ed) => { ed.bubble[prop] = e.target.checked; });
  });

  // ---------- Preview interaction ----------
  function aimZoom(seg, u, v) {
    const w = 1 / seg.scale;
    seg.x = clamp(u, w / 2, 1 - w / 2);
    seg.y = clamp(v, w / 2, 1 - w / 2);
  }
  const canvasPoint = (e) => {
    const r = cv.getBoundingClientRect();
    const u = clamp((e.clientX - r.left) / r.width, 0, 1);
    const v = clamp((e.clientY - r.top) / r.height, 0, 1);
    return { u, v, px: u * cv.width, py: v * cv.height };
  };

  cv.addEventListener('pointerdown', (e) => {
    const p = canvasPoint(e);
    const seg = selectedSeg();
    let move = null;
    if (seg && S.sel.kind === 'zooms') {
      snapshot();
      aimZoom(seg, p.u, p.v);
      move = (q) => aimZoom(seg, q.u, q.v);
    } else if (seg && S.sel.kind === 'spots') {
      snapshot();
      const a = p;
      move = (q) => {
        seg.x = Math.min(a.u, q.u);
        seg.y = Math.min(a.v, q.v);
        seg.w = Math.max(0.02, Math.abs(q.u - a.u));
        seg.h = Math.max(0.02, Math.abs(q.v - a.v));
        seg.x = Math.min(seg.x, 1 - seg.w);
        seg.y = Math.min(seg.y, 1 - seg.h);
      };
    } else if (hasCam && S.camOn && hitBubble(S.edits, cv.width, cv.height, p.px, p.py, S.t)) {
      snapshot();
      const b = S.edits.bubble;
      const du = p.u - b.x;
      const dv = p.v - b.y;
      cv.style.cursor = 'grabbing';
      move = (q) => {
        const half = (b.size * cv.height) / 2;
        b.x = clamp(q.u - du, half / cv.width, 1 - half / cv.width);
        b.y = clamp(q.v - dv, b.size / 2, 1 - b.size / 2);
      };
    } else {
      togglePlay();
      return;
    }
    cv.setPointerCapture(e.pointerId);
    const onMove = (ev) => move(canvasPoint(ev));
    const onUp = () => {
      cv.removeEventListener('pointermove', onMove);
      cv.removeEventListener('pointerup', onUp);
      cv.style.cursor = '';
      changed();
    };
    cv.addEventListener('pointermove', onMove);
    cv.addEventListener('pointerup', onUp);
  });

  cv.addEventListener('pointermove', (e) => {
    if (e.buttons) return;
    const p = canvasPoint(e);
    const k = S.sel?.kind;
    if (k === 'zooms' || k === 'spots') cv.style.cursor = 'crosshair';
    else if (hasCam && S.camOn && hitBubble(S.edits, cv.width, cv.height, p.px, p.py, S.t)) cv.style.cursor = 'grab';
    else cv.style.cursor = 'pointer';
  });

  let wheelTimer = null;
  cv.addEventListener('wheel', (e) => {
    const p = canvasPoint(e);
    const seg = selectedSeg();
    const onBubble = hasCam && S.camOn && hitBubble(S.edits, cv.width, cv.height, p.px, p.py, S.t);
    if (!(seg && S.sel.kind === 'zooms') && !onBubble) return;
    e.preventDefault();
    if (!wheelTimer) snapshot();
    clearTimeout(wheelTimer);
    wheelTimer = setTimeout(() => {
      wheelTimer = null;
      renderInspector();
    }, 400);
    const f = Math.exp(-e.deltaY * 0.004);
    if (seg && S.sel.kind === 'zooms') {
      seg.scale = clamp(Math.round(seg.scale * f * 100) / 100, 1.2, 4);
      aimZoom(seg, seg.x, seg.y);
    } else {
      S.edits.bubble.size = clamp(S.edits.bubble.size * f, 0.1, 0.6);
    }
    timeline.render();
    scheduleSave();
  }, { passive: false });

  // ---------- Timeline ----------
  const timeline = new Timeline($('#tl', root), {
    duration: dur,
    hasCamera: hasCam,
    thumbs: (project.thumbs || []).map((f) => `/media/${id}/thumbs/${f}`),
    wave: project.wave ? `/media/${id}/${project.wave}` : null,
    edits: () => S.edits,
    sel: () => S.sel,
    range: () => S.range,
    time: () => S.t,
    seek,
    select(s) {
      S.sel = s;
      if (s) S.range = null;
      panel.revealSelection();
      timeline.render();
      renderInspector();
    },
    setRange(r) {
      S.range = r && r.end - r.start > 0.05 ? r : null;
      timeline.render();
      renderInspector();
    },
    labelClick(k) {
      S.tab = k === 'captions' ? 'captions' : 'chapters';
      renderInspector();
    },
    beginChange: snapshot,
    changed: () => timeline.render(),
    endChange: () => {
      renderInspector();
      scheduleSave();
    },
  });

  // ---------- Toolbar ----------
  $('#playBtn', root).addEventListener('click', togglePlay);
  $('#cutBtn', root).addEventListener('click', actions.cut);
  $('#zoomBtn', root).addEventListener('click', actions.zoom);
  $('#spotBtn', root).addEventListener('click', actions.spot);
  $('#hideBtn', root)?.addEventListener('click', actions.hide);
  $('#fullBtn', root)?.addEventListener('click', actions.full);
  $('#undoBtn', root).addEventListener('click', undo);
  $('#redoBtn', root).addEventListener('click', redo);
  $('#tlIn', root).addEventListener('click', () => timeline.setZoom(timeline.zoom * 1.6, S.t));
  $('#tlOut', root).addEventListener('click', () => timeline.setZoom(timeline.zoom / 1.6, S.t));
  $('#title', root).addEventListener('input', scheduleSave);
  $('#title', root).addEventListener('keydown', (e) => {
    if (e.key === 'Enter') e.target.blur();
  });
  $('#exportBtn', root).addEventListener('click', openExport);
  $('#silenceBtn', root).addEventListener('click', openSilences);

  function onKey(e) {
    if (e.target.closest('input, select, textarea')) {
      if (e.key === 'Escape') e.target.blur();
      return;
    }
    if (document.querySelector('.overlay')) return;
    const k = e.key.toLowerCase();
    const mod = e.metaKey || e.ctrlKey;
    if (mod && k === 'z') {
      e.preventDefault();
      if (e.shiftKey) redo();
      else undo();
      return;
    }
    if (mod && k === 'y') {
      e.preventDefault();
      redo();
      return;
    }
    if (mod || e.altKey) return;
    const step = e.shiftKey ? 1 : 1 / 30;
    const map = {
      ' ': togglePlay,
      x: actions.cut,
      z: actions.zoom,
      h: actions.spot,
      c: actions.hide,
      f: actions.full,
      backspace: actions.remove,
      delete: actions.remove,
      arrowleft: () => { if (S.playing) pause(); seek(S.t - step); },
      arrowright: () => { if (S.playing) pause(); seek(S.t + step); },
      home: () => seek(0),
      end: () => seek(dur),
      escape: () => {
        S.sel = null;
        S.range = null;
        timeline.render();
        renderInspector();
      },
    };
    if (map[k]) {
      e.preventDefault();
      map[k]();
    }
  }
  document.addEventListener('keydown', onKey);

  // ---------- Export ----------
  // Render captions and cards as transparent frames and upload them for ffmpeg to lay over the video.
  async function uploadTextLayer(resolution, onProgress) {
    const e = S.edits;
    const visibleCaps = e.captionStyle.show && e.captions.some((c) => c.text.trim());
    if (!visibleCaps && !e.cards.length) return null;
    const { W, H } = outputSize(src, resolution);
    const items = [];
    let cur = null;
    const frames = Math.ceil(dur * FPS);
    for (let i = 0; i < frames; i++) {
      const t = i / FPS;
      const st = textState(e, t);
      const key = st.cap || st.card ? st.key : '';
      const end = Math.min(dur, (i + 1) / FPS);
      if (cur && cur.key === key) {
        cur.end = end;
        continue;
      }
      if (cur?.key) items.push(cur);
      cur = { key, start: t, end, t };
    }
    if (cur?.key) items.push(cur);
    if (!items.length) return null;

    const token = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => (b % 36).toString(36)).join('') + Date.now().toString(36);
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const c2 = canvas.getContext('2d');
    const upload = async (n) => {
      const blob = await new Promise((r) => canvas.toBlob(r, 'image/png'));
      const r = await fetch(`/api/projects/${id}/textframe?token=${token}&n=${n}`, { method: 'POST', body: blob });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'Could not prepare captions');
    };
    c2.clearRect(0, 0, W, H);
    await upload('blank');
    const pending = new Set();
    for (let i = 0; i < items.length; i++) {
      c2.clearRect(0, 0, W, H);
      drawText(c2, W, H, e, items[i].t);
      const p = upload(i).finally(() => pending.delete(p));
      pending.add(p);
      if (pending.size >= 4) await Promise.race(pending);
      onProgress?.((i + 1) / items.length);
    }
    await Promise.all(pending);
    return { token, W, H, items: items.map((it, n) => ({ n, start: it.start, end: it.end })) };
  }

  async function openExport() {
    if (S.playing) pause();
    await flushSave();
    const prefs = JSON.parse(localStorage.getItem(EXPORT_PREFS) || '{}');
    const heights = [2160, 1440, 1080, 720].filter((h) => h < src.h);
    const opts = [`<option value="source">Original (${src.w}×${src.h})</option>`,
      ...heights.map((h) => `<option value="${h}">${h}p</option>`)].join('');
    const outLen = outputDuration(S.edits.cuts, dur);
    const m = modal(`
      <h3>Export MP4</h3>
      <label class="field">Resolution<select id="res">${opts}</select></label>
      <label class="field">Quality<select id="q">
        <option value="high">High (larger file)</option>
        <option value="standard">Standard</option>
        <option value="small">Smaller file</option>
      </select></label>
      <div class="kv num"><span>Length</span><span>${fmtTime(outLen, true)}</span>
        ${S.edits.captions.length || S.edits.cards.length ? `<span>Text</span><span>${[
    S.edits.captions.length ? (S.edits.captionStyle.show ? 'captions burned in' : 'captions hidden') : '',
    S.edits.cards.length ? `${S.edits.cards.length} cards` : ''].filter(Boolean).join(', ')}</span>` : ''}</div>
      ${S.edits.captions.length ? '<p class="hint">An .srt caption file is saved next to the MP4, for players and sites that support captions.</p>' : ''}
      <div id="prog" class="hidden" style="display:flex;flex-direction:column;gap:8px">
        <div class="progress"><div id="bar"></div></div>
        <div class="hint num" id="progText">Starting…</div>
      </div>
      <div class="actions" id="acts">
        <button class="btn ghost" data-a="close">Cancel</button>
        <button class="btn primary" data-a="go">Export</button>
      </div>`);
    const res = $('#res', m.el);
    const q = $('#q', m.el);
    res.value = [...res.options].some((o) => o.value === prefs.resolution) ? prefs.resolution
      : heights.includes(1080) ? '1080' : 'source';
    q.value = prefs.quality || 'standard';
    let job = null;
    let polling = true;

    m.el.addEventListener('click', async (e) => {
      const a = e.target.closest('[data-a]')?.dataset.a;
      if (!a) return;
      if (a === 'close') {
        polling = false;
        m.close();
      } else if (a === 'cancel') {
        if (job) await api('POST', `/api/jobs/${job.id}/cancel`).catch(() => {});
      } else if (a === 'reveal' || a === 'open') {
        api('POST', `/api/projects/${id}/reveal`, { file: job.file, open: a === 'open' }).catch((err) => toast(err.message, 'error'));
      } else if (a === 'go') {
        localStorage.setItem(EXPORT_PREFS, JSON.stringify({ resolution: res.value, quality: q.value }));
        res.disabled = q.disabled = true;
        $('#prog', m.el).classList.remove('hidden');
        $('#acts', m.el).innerHTML = '<button class="btn" data-a="cancel">Cancel export</button>';
        try {
          const text = await uploadTextLayer(res.value, (f) => {
            $('#progText', m.el).textContent = `Preparing captions and cards… ${Math.round(f * 100)}%`;
          });
          job = await api('POST', `/api/projects/${id}/export`, { resolution: res.value, quality: q.value, text });
        } catch (err) {
          $('#progText', m.el).textContent = err.message;
          $('#acts', m.el).innerHTML = '<button class="btn" data-a="close">Close</button>';
          return;
        }
        const started = Date.now();
        while (polling) {
          await sleep(500);
          try {
            job = await api('GET', `/api/jobs/${job.id}`);
          } catch {
            continue;
          }
          $('#bar', m.el).style.width = `${Math.round(job.progress * 100)}%`;
          if (job.status === 'running') {
            const el = (Date.now() - started) / 1000;
            const left = job.progress > 0.03 ? (el / job.progress) * (1 - job.progress) : null;
            $('#progText', m.el).textContent = `${Math.round(job.progress * 100)}%${left != null ? `, about ${fmtTime(left)} left` : ''}`;
            continue;
          }
          if (job.status === 'done') {
            $('#progText', m.el).textContent = `Done. Saved as ${job.file.split('/').pop()}`;
            $('#acts', m.el).innerHTML = `<button class="btn ghost" data-a="close">Close</button>
              <button class="btn" data-a="open">Play it</button>
              <button class="btn primary" data-a="reveal">Show in Finder</button>`;
            project = await api('GET', `/api/projects/${id}`).catch(() => project);
            renderInspector();
          } else {
            $('#progText', m.el).textContent = job.error || 'Export failed';
            $('#acts', m.el).innerHTML = '<button class="btn" data-a="close">Close</button>';
          }
          break;
        }
      }
    });
  }

  // ---------- Remove pauses ----------
  function openSilences() {
    if (S.playing) pause();
    const m = modal(`
      <h3>Remove pauses</h3>
      <p class="hint">Finds quiet stretches and cuts them. Nothing is deleted: cuts show on the timeline and you can restore any of them, or undo.</p>
      <label class="field">Quieter than<div class="slider-row"><input type="range" id="noise" min="-60" max="-20" step="1" value="-38"><output id="noiseOut">-38 dB</output></div></label>
      <label class="field">Pauses longer than<div class="slider-row"><input type="range" id="min" min="0.4" max="4" step="0.1" value="1"><output id="minOut">1.0 s</output></div></label>
      <label class="field">Keep this much either side<div class="slider-row"><input type="range" id="pad" min="0" max="0.6" step="0.05" value="0.2"><output id="padOut">0.20 s</output></div></label>
      <div class="actions"><button class="btn ghost" data-a="close">Cancel</button><button class="btn primary" data-a="go">Remove pauses</button></div>`);
    const noise = $('#noise', m.el);
    const min = $('#min', m.el);
    const pad = $('#pad', m.el);
    m.el.addEventListener('input', () => {
      $('#noiseOut', m.el).textContent = `${noise.value} dB`;
      $('#minOut', m.el).textContent = `${(+min.value).toFixed(1)} s`;
      $('#padOut', m.el).textContent = `${(+pad.value).toFixed(2)} s`;
    });
    m.el.addEventListener('click', async (e) => {
      const a = e.target.closest('[data-a]')?.dataset.a;
      if (a === 'close') m.close();
      if (a !== 'go') return;
      e.target.disabled = true;
      e.target.textContent = 'Listening…';
      try {
        const ranges = await api('POST', `/api/projects/${id}/silences`, { noise: +noise.value, min: +min.value });
        const p = +pad.value;
        const cuts = ranges
          .map((r) => ({ start: r.start <= 0.05 ? 0 : r.start + p, end: r.end >= dur - 0.05 ? dur : r.end - p }))
          .filter((r) => r.end - r.start >= 0.3);
        m.close();
        if (!cuts.length) return toast('No pauses found at that level');
        const before = outputDuration(S.edits.cuts, dur);
        mutate((ed) => {
          ed.cuts = mergeRanges([...ed.cuts, ...cuts], dur).map((c) => ({ id: uid(), ...c }));
        });
        const saved = before - outputDuration(S.edits.cuts, dur);
        toast(`Removed ${cuts.length} pauses (${saved.toFixed(1)} s). Press ⌘Z to undo.`);
      } catch (err) {
        m.close();
        toast(err.message, 'error');
      }
    });
  }

  // ---------- Start ----------
  renderInspector();
  updateTime();
  updatePlay();
  setSaveState('Saved');
  screenV.addEventListener('loadeddata', () => seek(0), { once: true });
  raf = requestAnimationFrame(frame);

  return async () => {
    S.alive = false;
    cancelAnimationFrame(raf);
    document.removeEventListener('keydown', onKey);
    panel.destroy();
    window.removeEventListener('pagehide', onPageHide);
    timeline.destroy();
    document.querySelectorAll('.overlay').forEach((o) => o.remove());
    screenV.pause();
    camV?.pause();
    if (saveTimer) await flushSave();
    screenV.removeAttribute('src');
    screenV.load();
    if (camV) {
      camV.removeAttribute('src');
      camV.load();
    }
  };
}
