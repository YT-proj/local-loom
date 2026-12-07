// Side panel tabs for captions and title/chapter cards.
import { api, esc, fmtTime, toast, uid } from './util.js';
import { activeAt, MIN_SEG, mergeRanges } from './effects.js';
import {
  splitCaption, joinCaptions, replaceAll, syncWords, allWords, wordsRange, subtractRange, fillerRanges, isFiller, isWordCut,
  TITLE_SECS, CHAPTER_SECS,
} from './captions.js';

/**
 * ed: { S, id, project, dur, hasAudio, mutate, snapshot, changed, scheduleSave, seek, timeline,
 *       renderInspector, undo, redo, title() }
 */
export function createCaptionsPanel(ed) {
  const { S, id, dur } = ed;
  let ai = null; // {speech, writer, writerNote}
  let busy = null; // 'captions' | 'chapters'
  let typing = null; // caption/card id being typed into (one undo step per focus)
  let lastNow = null;
  let root = null;
  let mode = 'fix'; // captions tab: 'fix' text or 'cut' the video by text
  let flat = []; // all words in order, as last drawn in cut mode
  let curWord = -1;

  const aiReady = api('GET', '/api/ai/status').then((s) => {
    ai = s;
  }).catch(() => { ai = { speech: false, writer: false }; }).then(() => {
    if (S.tab !== 'edit' && !busy) ed.renderInspector();
  });

  const sel = (kind) => (S.sel?.kind === kind ? S.sel.id : null);
  const ts = (t) => fmtTime(t, true);

  // ---------- Generating ----------
  async function generateCaptions({ quiet = false } = {}) {
    await aiReady;
    if (!ed.hasAudio) return toast('This recording has no audio to caption', 'error');
    if (S.edits.captions.length && !quiet && !confirm('Replace all captions with a fresh transcript? Your edits to them will be lost (you can undo).')) return false;
    busy = 'captions';
    ed.renderInspector();
    try {
      const r = await api('POST', `/api/projects/${id}/transcribe`, {});
      if (!r.captions.length) {
        toast('No speech was found in this recording');
        return false;
      }
      ed.mutate((e) => { e.captions = r.captions; });
      if (!quiet) toast(`Added ${r.captions.length} captions. Click any line to fix it.`);
      return true;
    } catch (e) {
      toast(e.message, 'error');
      return false;
    } finally {
      busy = null;
      ed.renderInspector();
    }
  }

  async function suggestChapters() {
    await aiReady;
    if (S.edits.cards.length && !confirm('Replace the title and chapter cards with new suggestions? (You can undo.)')) return;
    if (!S.edits.captions.length && ed.hasAudio && ai?.speech) {
      toast('Making captions first, so the chapters can follow what you say');
      const ok = await generateCaptions({ quiet: true });
      if (!ok && !S.edits.captions.length) toast('Continuing without captions');
    }
    busy = 'chapters';
    ed.renderInspector();
    try {
      const r = await api('POST', `/api/projects/${id}/chapters`, { captions: S.edits.captions, title: ed.title() });
      ed.mutate((e) => { e.cards = r.cards; });
      const n = r.cards.filter((c) => c.kind === 'chapter').length;
      const what = `${r.cards.some((c) => c.kind === 'title') ? 'a title card' : 'no title card'}${n ? ` and ${n} chapters` : ''}`;
      if (r.usedAI) toast(`Suggested ${what}. Edit anything that is not quite right.`);
      else toast(`Suggested ${what} with simple titles${r.note ? ` (${r.note})` : ''}.`);
    } catch (e) {
      toast(e.message, 'error');
    } finally {
      busy = null;
      ed.renderInspector();
    }
  }

  // ---------- Rendering ----------
  function captionsHtml() {
    const caps = S.edits.captions;
    const st = S.edits.captionStyle;
    if (busy === 'captions') {
      return `<div class="group"><div class="busy">Listening to the recording…</div>
        <p class="hint">This runs on your Mac and usually takes a fraction of the recording's length.</p></div>`;
    }
    if (!caps.length) {
      const why = !ed.hasAudio ? 'This recording has no audio.'
        : ai && !ai.speech ? (ai.speechNote || 'Captions need macOS 26 or later.') : '';
      return `<div class="group"><h3><span class="swatch" style="background:var(--cap)"></span>Captions</h3>
        <p class="hint">Turn what you say into captions. It runs entirely on this Mac, then you can fix any word.</p>
        <button class="btn primary" data-cap="generate" ${why ? 'disabled' : ''}>Generate captions</button>
        ${why ? `<p class="hint">${esc(why)}</p>` : ''}
        <button class="btn" data-cap="add">Add a caption by hand</button></div>`;
    }
    const now = activeAt(caps, S.t);
    lastNow = now?.id || null;
    const fillers = fillerRanges(caps, S.edits.cuts).length;
    const head = `<div class="group">
      <div class="segmented" data-cap="mode">
        <button data-v="fix" class="${mode === 'fix' ? 'on' : ''}">Fix text</button>
        <button data-v="cut" class="${mode === 'cut' ? 'on' : ''}">Cut by text</button>
      </div>
      <button class="btn" data-cap="fillers" ${fillers ? '' : 'disabled'}>${fillers ? `Remove filler words (${fillers})` : 'No filler words to remove'}</button>`;
    if (mode === 'cut') return `${head}
      <p class="hint">Select words and press <b>⌫</b> to cut them from the video. Select cut words and press <b>⌫</b> again to bring them back. Click a word to jump to it.</p>
    </div>${cutListHtml(caps)}`;
    return `${head}
      <label class="check"><input type="checkbox" data-cap="show" ${st.show ? 'checked' : ''}> Show captions on the video</label>
      <div class="segmented" data-cap="size">
        ${['s', 'm', 'l'].map((v) => `<button data-v="${v}" class="${st.size === v ? 'on' : ''}">${{ s: 'Small', m: 'Medium', l: 'Large' }[v]}</button>`).join('')}
      </div>
      <div class="findrow"><input type="text" id="capFind" placeholder="Find" spellcheck="false"><input type="text" id="capRepl" placeholder="Replace" spellcheck="false"><button class="btn small" data-cap="replace">Replace all</button></div>
      <p class="hint">Click a line to fix it. <b>Enter</b> splits it at the cursor, <b>⌫</b> at the start joins it to the line above. Exports also save an .srt file.</p>
    </div>
    <div class="caplist" id="caplist">
      ${caps.map((c) => `<div class="caprow${c.id === lastNow ? ' now' : ''}${c.id === sel('captions') ? ' sel' : ''}" data-id="${c.id}">
        <button class="ts num" data-cap="jump" title="Jump here">${ts(c.start)}</button>
        <textarea rows="1" spellcheck="true" data-cap="text">${esc(c.text)}</textarea>
        <button class="x" data-cap="del" title="Delete this caption">×</button></div>`).join('')}
    </div>
    <div class="row"><button class="btn small" data-cap="add">Add at playhead</button><button class="btn small ghost" data-cap="generate">Transcribe again</button></div>`;
  }

  // Every word as its own span, cut ones struck through.
  function cutListHtml(caps) {
    flat = allWords(caps);
    curWord = -1;
    const cuts = S.edits.cuts;
    const byCap = new Map();
    flat.forEach((w, i) => {
      if (!byCap.has(w.cap)) byCap.set(w.cap, []);
      byCap.get(w.cap).push(`<span class="w${isWordCut([w.t0, w.t1], cuts) ? ' cut' : ''}${isFiller(w.text) ? ' filler' : ''}" data-wi="${i}">${esc(w.text)}</span>`);
    });
    const sorted = [...caps].sort((a, b) => a.start - b.start);
    return `<div class="caplist wordlist" id="caplist">
      ${sorted.map((c) => `<div class="caprow cutrow${c.id === lastNow ? ' now' : ''}" data-id="${c.id}">
        <button class="ts num" data-cap="jump" title="Jump here">${ts(c.start)}</button>
        <div class="wordline">${(byCap.get(c.id) || []).join(' ')}</div></div>`).join('')}
    </div>`;
  }

  // Cut the selected words, or bring them back if they are all cut already.
  function cutSelection() {
    const selection = window.getSelection();
    if (!root || !selection || selection.isCollapsed) return false;
    const spans = [...root.querySelectorAll('.wordlist .w')].filter((el) => selection.containsNode(el, true));
    if (!spans.length) return false;
    const idx = spans.map((el) => +el.dataset.wi).filter((i) => flat[i]);
    const i = Math.min(...idx);
    const j = Math.max(...idx);
    const r = wordsRange(flat, i, j);
    const allCut = idx.every((k) => isWordCut([flat[k].t0, flat[k].t1], S.edits.cuts));
    const n = j - i + 1;
    ed.mutate((e) => {
      if (allCut) e.cuts = subtractRange(e.cuts, r.start, r.end);
      else e.cuts = mergeRanges([...e.cuts, r], dur).map((c) => ({ id: uid(), ...c }));
    });
    selection.removeAllRanges();
    toast(allCut ? `Brought back ${n} ${n === 1 ? 'word' : 'words'}` : `Cut ${n} ${n === 1 ? 'word' : 'words'} (${(r.end - r.start).toFixed(1)} s). ⌘Z to undo.`);
    return true;
  }

  function removeFillers() {
    const ranges = fillerRanges(S.edits.captions, S.edits.cuts);
    if (!ranges.length) return;
    const secs = ranges.reduce((a, r) => a + r.end - r.start, 0);
    ed.mutate((e) => { e.cuts = mergeRanges([...e.cuts, ...ranges], dur).map((c) => ({ id: uid(), ...c })); });
    toast(`Cut ${ranges.length} filler ${ranges.length === 1 ? 'word' : 'words'} (${secs.toFixed(1)} s). Each is a cut on the timeline; ⌘Z to undo.`);
  }

  // Cut mode keys: ⌫, Delete or X act on the selected words before the editor's own shortcuts.
  function onWindowKey(e) {
    if (S.tab !== 'captions' || mode !== 'cut' || e.metaKey || e.ctrlKey || e.altKey) return;
    if (!['Backspace', 'Delete', 'x', 'X'].includes(e.key)) return;
    if (e.target.closest?.('input, textarea')) return;
    if (cutSelection()) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  }
  window.addEventListener('keydown', onWindowKey, true);

  function chaptersHtml() {
    const cards = S.edits.cards;
    if (busy) {
      return `<div class="group"><div class="busy">${busy === 'captions' ? 'Making captions first…' : 'Reading the recording and writing chapters…'}</div>
        <p class="hint">Runs on your Mac. Chapters start where the screen changes or you pause between topics.</p></div>`;
    }
    const aiNote = ai && !ai.writer ? `<p class="hint">Titles will be simple (the first words of each part): ${esc(ai.writerNote || 'Apple Intelligence is unavailable')}.</p>` : '';
    if (!cards.length) {
      return `<div class="group"><h3><span class="swatch" style="background:var(--card)"></span>Title and chapters</h3>
        <p class="hint">Adds a title card at the start and a card at each new topic: its number, a title and why it matters. Based on your captions and where the screen changes.</p>
        <button class="btn primary" data-card="suggest">Suggest title and chapters</button>
        ${aiNote}
        <div class="row"><button class="btn small" data-card="addTitle">Add title card</button><button class="btn small" data-card="addChapter">Add chapter at playhead</button></div></div>`;
    }
    let n = 0;
    return `<div class="caplist" style="gap:8px;margin:0">
      ${cards.map((c) => {
        const label = c.kind === 'title' ? 'Title card' : `Chapter ${++n}`;
        return `<div class="cardrow${c.id === sel('cards') ? ' sel' : ''}" data-id="${c.id}">
          <div class="head"><span class="swatch" style="width:8px;height:8px;border-radius:2px;background:var(--card)"></span>${label}
            <button class="ts num" data-card="jump" title="Jump here">${ts(c.start)}</button><button class="x" data-card="del" title="Delete">×</button></div>
          <input class="title" type="text" data-card="title" value="${esc(c.title)}" placeholder="Title" spellcheck="true">
          <textarea rows="1" data-card="sub" placeholder="${c.kind === 'title' ? 'Subtitle (optional)' : 'Why it matters (optional)'}" spellcheck="true">${esc(c.sub)}</textarea>
        </div>`;
      }).join('')}
    </div>
    <div class="row"><button class="btn small" data-card="addChapter">Add chapter at playhead</button>
      ${cards.some((c) => c.kind === 'title') ? '' : '<button class="btn small" data-card="addTitle">Add title card</button>'}</div>
    <button class="btn small ghost" data-card="suggest">Suggest again</button>
    ${aiNote}
    <p class="hint">Drag the pink blocks on the timeline to move cards or change how long they stay up.</p>`;
  }

  function tabsHtml() {
    const c = S.edits.captions.length;
    const k = S.edits.cards.length;
    return `<div class="tabs">
      <button data-tab="edit" class="${S.tab === 'edit' ? 'on' : ''}">Edit</button>
      <button data-tab="captions" class="${S.tab === 'captions' ? 'on' : ''}">Captions${c ? `<span class="count">${c}</span>` : ''}</button>
      <button data-tab="chapters" class="${S.tab === 'chapters' ? 'on' : ''}">Chapters${k ? `<span class="count">${k}</span>` : ''}</button>
    </div>`;
  }

  function body() {
    return S.tab === 'captions' ? captionsHtml() : chaptersHtml();
  }

  // After the panel is drawn: scroll the selected line into view.
  function afterRender(el) {
    root = el;
    const s = el.querySelector('.caprow.sel, .cardrow.sel');
    if (s && S.revealSel) s.scrollIntoView({ block: 'nearest' });
    S.revealSel = false;
  }

  // Keep the "now playing" caption highlighted without redrawing the panel.
  function onTime(t) {
    if (S.tab !== 'captions' || !root) return;
    if (mode === 'cut' && flat.length) {
      let lo = 0;
      let hi = flat.length - 1;
      let k = -1;
      while (lo <= hi) {
        const m = (lo + hi) >> 1;
        if (flat[m].t0 <= t) { k = m; lo = m + 1; } else hi = m - 1;
      }
      if (k >= 0 && t > flat[k].t1 + 0.15) k = -1;
      if (k !== curWord) {
        root.querySelector('.w.cur')?.classList.remove('cur');
        if (k >= 0) root.querySelector(`.w[data-wi="${k}"]`)?.classList.add('cur');
        curWord = k;
      }
    }
    const now = activeAt(S.edits.captions, t)?.id || null;
    if (now === lastNow) return;
    lastNow = now;
    root.querySelectorAll('.caprow.now').forEach((r) => r.classList.remove('now'));
    if (now) {
      const row = root.querySelector(`.caprow[data-id="${now}"]`);
      row?.classList.add('now');
      if (S.playing && row && !row.contains(document.activeElement)) row.scrollIntoView({ block: 'nearest' });
    }
  }

  // ---------- Editing ----------
  const capById = (cid) => S.edits.captions.find((c) => c.id === cid);
  const cardById = (cid) => S.edits.cards.find((c) => c.id === cid);

  function freeSlot(list, start, len) {
    const sorted = [...list].sort((a, b) => a.start - b.start);
    let s = start;
    for (const o of sorted) {
      if (o.end <= s) continue;
      if (o.start >= s + len) break;
      if (o.start - s >= MIN_SEG * 4) return { start: s, end: o.start };
      s = o.end;
    }
    const end = Math.min(dur, s + len);
    return end - s >= MIN_SEG ? { start: s, end } : null;
  }

  function addCaption() {
    const slot = freeSlot(S.edits.captions, S.t, 2.5);
    if (!slot) return toast('No room for a caption here. Move the playhead to a gap.');
    const c = { id: uid(), ...slot, text: '' };
    ed.mutate((e) => {
      e.captions.push(c);
      e.captions.sort((a, b) => a.start - b.start);
    });
    S.tab = 'captions';
    S.sel = { kind: 'captions', id: c.id };
    ed.renderInspector();
    ed.timeline.render();
    focusCaption(c.id, 0);
  }

  function addCard(kind) {
    const at = kind === 'title' ? 0 : S.t;
    const slot = freeSlot(S.edits.cards, at, kind === 'title' ? TITLE_SECS : CHAPTER_SECS);
    if (!slot) return toast('There is already a card here. Move the playhead.');
    const c = { id: uid(), kind, ...slot, title: kind === 'title' ? ed.title() : 'New chapter', sub: '' };
    ed.mutate((e) => {
      e.cards.push(c);
      e.cards.sort((a, b) => a.start - b.start);
    });
    S.sel = { kind: 'cards', id: c.id };
    ed.seek(c.start + Math.min(1, (c.end - c.start) / 2));
    ed.renderInspector();
    ed.timeline.render();
    const inp = root?.querySelector(`.cardrow[data-id="${c.id}"] input.title`);
    inp?.focus();
    inp?.select();
  }

  function focusCaption(cid, pos) {
    const ta = root?.querySelector(`.caprow[data-id="${cid}"] textarea`);
    if (!ta) return;
    ta.focus();
    const p = pos === 'end' ? ta.value.length : pos;
    ta.setSelectionRange(p, p);
  }

  function beginTyping(key) {
    if (typing === key) return;
    ed.snapshot();
    typing = key;
  }

  function onClick(e) {
    const tab = e.target.closest('[data-tab]')?.dataset.tab;
    if (tab) {
      S.tab = tab;
      ed.renderInspector();
      return true;
    }
    const word = e.target.closest('.wordlist .w');
    if (word) {
      if (window.getSelection()?.isCollapsed && flat[+word.dataset.wi]) ed.seek(flat[+word.dataset.wi].t0 + 0.01);
      return true;
    }
    const capEl = e.target.closest('[data-cap]');
    const cardEl = e.target.closest('[data-card]');
    if (!capEl && !cardEl) return false;
    const rowId = e.target.closest('[data-id]')?.dataset.id;
    if (capEl) {
      const a = capEl.dataset.cap;
      if (a === 'generate') generateCaptions();
      else if (a === 'fillers') removeFillers();
      else if (e.target.closest('.segmented[data-cap="mode"] button')) {
        mode = e.target.closest('button').dataset.v;
        ed.renderInspector();
      }
      else if (a === 'add') addCaption();
      else if (a === 'jump' || a === 'text') {
        const c = capById(rowId);
        if (!c) return true;
        if (a === 'jump' || S.sel?.id !== c.id) {
          S.sel = { kind: 'captions', id: c.id };
          if (S.t < c.start || S.t >= c.end) ed.seek(c.start + 0.01);
          root.querySelectorAll('.caprow.sel').forEach((r) => r.classList.remove('sel'));
          e.target.closest('.caprow')?.classList.add('sel');
          ed.timeline.render();
        }
      } else if (a === 'del') {
        ed.mutate((ed2) => { ed2.captions = ed2.captions.filter((c) => c.id !== rowId); });
      } else if (a === 'replace') {
        const f = root.querySelector('#capFind').value;
        const r = root.querySelector('#capRepl').value;
        const out = replaceAll(S.edits.captions, f, r);
        if (!f.trim()) toast('Type the word to find first');
        else if (!out.count) toast(`"${f}" was not found`);
        else ed.mutate((ed2) => { ed2.captions = out.captions; });
        if (out.count) toast(`Replaced ${out.count} ${out.count === 1 ? 'time' : 'times'}`);
      } else if (e.target.closest('.segmented[data-cap="size"] button')) {
        const v = e.target.closest('button').dataset.v;
        ed.mutate((ed2) => { ed2.captionStyle.size = v; });
      }
      return true;
    }
    const a = cardEl.dataset.card;
    if (a === 'suggest') suggestChapters();
    else if (a === 'addTitle') addCard('title');
    else if (a === 'addChapter') addCard('chapter');
    else if (a === 'del') ed.mutate((ed2) => { ed2.cards = ed2.cards.filter((c) => c.id !== rowId); });
    else if (a === 'jump' || a === 'title' || a === 'sub') {
      const c = cardById(rowId);
      if (c && (a === 'jump' || S.sel?.id !== c.id)) {
        S.sel = { kind: 'cards', id: c.id };
        if (S.t < c.start || S.t >= c.end) ed.seek(c.start + Math.min(1, (c.end - c.start) / 2));
        root.querySelectorAll('.cardrow.sel').forEach((r) => r.classList.remove('sel'));
        e.target.closest('.cardrow')?.classList.add('sel');
        ed.timeline.render();
      }
    }
    return true;
  }

  function onInput(e) {
    const t = e.target;
    const rowId = t.closest('[data-id]')?.dataset.id;
    if (t.dataset.cap === 'text') {
      const c = capById(rowId);
      if (!c) return true;
      beginTyping(`cap:${c.id}`);
      const text = t.value.replace(/\n/g, ' ');
      c.words = syncWords(c, text);
      c.text = text;
      ed.timeline.render();
      ed.scheduleSave();
      return true;
    }
    if (t.dataset.card === 'title' || t.dataset.card === 'sub') {
      const c = cardById(rowId);
      if (!c) return true;
      beginTyping(`card:${c.id}:${t.dataset.card}`);
      c[t.dataset.card] = t.value.replace(/\n/g, ' ');
      ed.timeline.render();
      ed.scheduleSave();
      return true;
    }
    return false;
  }

  function onChange(e) {
    if (e.target.dataset.cap === 'show') {
      const v = e.target.checked;
      ed.mutate((ed2) => { ed2.captionStyle.show = v; });
      return true;
    }
    return false;
  }

  function onKeydown(e) {
    const t = e.target;
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === 'z' && t.closest('.caprow, .cardrow')) {
      e.preventDefault();
      typing = null;
      t.blur();
      if (e.shiftKey) ed.redo();
      else ed.undo();
      return;
    }
    if (t.dataset.card && e.key === 'Enter') {
      e.preventDefault();
      t.blur();
      return;
    }
    if (t.dataset.cap !== 'text') return;
    const cid = t.closest('[data-id]').dataset.id;
    const i = S.edits.captions.findIndex((c) => c.id === cid);
    const c = S.edits.captions[i];
    if (!c) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      const parts = splitCaption({ ...c, text: t.value }, t.selectionStart);
      if (!parts) return;
      typing = null;
      ed.mutate((ed2) => { ed2.captions.splice(i, 1, ...parts); });
      focusCaption(parts[1].id, 0);
    } else if (e.key === 'Backspace' && t.selectionStart === 0 && t.selectionEnd === 0 && i > 0) {
      e.preventDefault();
      const prev = S.edits.captions[i - 1];
      const caret = prev.text.length + (prev.text && t.value ? 1 : 0);
      typing = null;
      ed.mutate((ed2) => { ed2.captions.splice(i - 1, 2, joinCaptions(prev, { ...c, text: t.value })); });
      focusCaption(prev.id, caret);
    } else if (e.key === 'ArrowDown' && t.selectionStart === t.value.length && i < S.edits.captions.length - 1) {
      e.preventDefault();
      focusCaption(S.edits.captions[i + 1].id, 0);
    } else if (e.key === 'ArrowUp' && t.selectionStart === 0 && i > 0) {
      e.preventDefault();
      focusCaption(S.edits.captions[i - 1].id, 'end');
    } else if (e.key === 'Escape') t.blur();
  }

  function onFocusOut(e) {
    if (e.target.closest?.('.caprow, .cardrow')) {
      typing = null;
      // Empty captions are removed when you leave them.
      const cid = e.target.closest('[data-id]').dataset.id;
      const c = capById(cid);
      if (c && !c.text.trim() && !e.relatedTarget?.closest?.(`[data-id="${cid}"]`)) {
        setTimeout(() => {
          if (capById(cid) && !capById(cid).text.trim()) ed.mutate((ed2) => { ed2.captions = ed2.captions.filter((x) => x.id !== cid); });
        }, 0);
      }
    }
  }

  // A timeline block was selected: show it in its tab.
  function revealSelection() {
    if (S.sel?.kind === 'captions') S.tab = 'captions';
    else if (S.sel?.kind === 'cards') S.tab = 'chapters';
    S.revealSel = true;
  }

  return {
    destroy: () => window.removeEventListener('keydown', onWindowKey, true),
    tabsHtml, body, afterRender, onTime, onClick, onInput, onChange, onKeydown, onFocusOut, revealSelection,
  };
}
