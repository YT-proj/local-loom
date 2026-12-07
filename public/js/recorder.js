import { api, esc, fmtTime, toast, sleep, $, $$ } from './util.js';
import { reportState } from './remote.js';

const PREFS = 'loom.recorder';

function pickMime(list) {
  return list.find((m) => window.MediaRecorder?.isTypeSupported(m)) || '';
}

// Streams each recorder's chunks to the server in order, retrying on failure,
// so a long recording never has to sit in browser memory.
class Uploader {
  constructor(id, track) {
    this.id = id;
    this.track = track;
    this.chain = Promise.resolve();
    this.seq = 0;
    this.failed = false;
    this.pending = 0;
  }
  push(blob) {
    const seq = this.seq++;
    this.pending++;
    this.chain = this.chain.then(() => this.send(blob, seq)).finally(() => this.pending--);
  }
  async send(blob, seq) {
    if (this.failed) return;
    for (let i = 0; i < 6; i++) {
      try {
        const r = await fetch(`/api/projects/${this.id}/chunk?track=${this.track}&seq=${seq}`, { method: 'POST', body: blob });
        if (r.ok) return;
      } catch {
        /* retry */
      }
      await sleep(400 * (i + 1));
    }
    this.failed = true;
  }
  done() {
    return this.chain;
  }
}

export async function mount(root) {
  const prefs = JSON.parse(localStorage.getItem(PREFS) || '{}');
  const state = {
    mode: prefs.mode || 'screen+cam',
    camId: prefs.camId || '',
    micId: prefs.micId ?? '',
    source: prefs.source || '', // 'native:<display id>' or 'chrome'
    native: null, // {available, permission, displays}
    camStream: null,
    micStream: null,
    recording: null,
    alive: true,
  };

  root.innerHTML = `
    <header class="topbar">
      <a class="btn ghost" href="#/" id="back">&larr; Library</a>
      <div class="brand" style="margin-left:6px"><span class="logo"></span>New recording</div>
      <div class="spacer"></div>
    </header>
    <main class="recorder">
      <section class="rec-stage">
        <div class="rec-preview">
          <video id="camPreview" muted playsinline autoplay></video>
          <div class="placeholder" id="ph"></div>
          <div class="countdown hidden" id="countdown"></div>
        </div>
      </section>
      <aside class="rec-panel">
        <div id="setup" style="display:flex;flex-direction:column;gap:16px">
          <h2>What do you want to record?</h2>
          <div class="segmented" id="modes">
            <button data-mode="screen+cam">Screen + camera</button>
            <button data-mode="screen">Screen only</button>
            <button data-mode="cam">Camera only</button>
          </div>
          <div class="field hidden" id="srcField">Screen<select id="srcSel"></select>
            <div class="hidden" id="permBox" style="display:flex;flex-direction:column;gap:8px">
              <p class="hint">To record your screen natively (sound from any app, no floating window in the video), allow <b>Local Loom</b> under System Settings › Privacy &amp; Security › Screen Recording.</p>
              <button class="btn" id="permBtn">Allow screen recording</button>
            </div>
          </div>
          <label class="field" id="camField">Camera<select id="camSel"></select></label>
          <label class="field">Microphone<select id="micSel"></select>
            <div class="meter"><div id="meter"></div></div>
          </label>
          <label class="field">Title<input type="text" id="title" placeholder="Untitled recording" maxlength="200"></label>
          <label class="check" id="floatRow"><input type="checkbox" id="floatCtl"> Floating controls window</label>
          <button class="btn rec big" id="recBtn"><span class="dot" style="background:#fff"></span>Start recording<span class="key">↵</span></button>
          <p class="hint" id="tip"></p>
        </div>
        <div id="live" class="rec-live hidden">
          <div class="rec-timer num" id="timer"><span class="pulse"></span><span id="timeText">0:00</span></div>
          <p class="hint" id="liveHint">Recording. Switch to whatever you want to show; come back here, or use the floating window, to finish.</p>
          <div class="row">
            <button class="btn" id="pauseBtn">Pause</button>
            <button class="btn primary" id="stopBtn">Finish</button>
          </div>
          <button class="btn ghost danger" id="discardBtn">Discard recording</button>
        </div>
      </aside>
    </main>`;

  const video = $('#camPreview', root);
  const ph = $('#ph', root);
  const camSel = $('#camSel', root);
  const micSel = $('#micSel', root);
  const meterEl = $('#meter', root);
  const floatCtl = $('#floatCtl', root);
  const hasPip = 'documentPictureInPicture' in window;
  floatCtl.checked = hasPip && prefs.float !== false;
  if (!hasPip) $('#floatRow', root).classList.add('hidden');

  if (!navigator.mediaDevices?.getDisplayMedia || !window.MediaRecorder) {
    ph.innerHTML = '<div class="big">⚠︎</div><div>This browser cannot record. Please open Local Loom in Google Chrome.</div>';
    $('#recBtn', root).disabled = true;
  }

  const savePrefs = () => localStorage.setItem(PREFS, JSON.stringify({
    mode: state.mode, camId: state.camId, micId: state.micId, float: floatCtl.checked, source: state.source,
  }));
  const srcSel = $('#srcSel', root);
  const useNative = () => state.mode !== 'cam' && !!state.native?.permission && state.source.startsWith('native:');

  // Native recorder: list displays, or offer the permission step.
  async function loadNative() {
    state.native = await api('GET', '/api/native/status').catch(() => ({ available: false }));
    renderSource();
  }
  function renderSource() {
    const n = state.native;
    const show = state.mode !== 'cam' && n?.available;
    $('#srcField', root).classList.toggle('hidden', !show);
    if (!show) return renderModes(false);
    $('#permBox', root).classList.toggle('hidden', n.permission);
    srcSel.classList.toggle('hidden', !n.permission);
    if (n.permission) {
      const opts = n.displays.map((d) => [`native:${d.id}`, `${d.name}${d.main ? ' (main)' : ''}, ${d.width}×${d.height}`]);
      opts.push(['chrome', 'Pick a window or tab in Chrome']);
      srcSel.innerHTML = opts.map(([v, l]) => `<option value="${v}">${esc(l)}</option>`).join('');
      if (!opts.some(([v]) => v === state.source)) state.source = opts[0][0];
      srcSel.value = state.source;
    }
    renderModes(false);
  }
  srcSel.addEventListener('change', () => {
    state.source = srcSel.value;
    savePrefs();
    renderModes(false);
  });
  $('#permBtn', root).addEventListener('click', async () => {
    await api('POST', '/api/native/permission').catch(() => {});
    toast('If macOS asked, allow Local Loom, then quit and reopen Local Loom from the menu bar.');
    await loadNative();
  });
  floatCtl.addEventListener('change', savePrefs);

  // Mic level meter
  let meterCtx = null;
  let meterRaf = 0;
  function startMeter(stream) {
    cancelAnimationFrame(meterRaf);
    meterCtx?.close();
    meterCtx = null;
    meterEl.style.width = '0';
    if (!stream) return;
    meterCtx = new AudioContext();
    const an = meterCtx.createAnalyser();
    an.fftSize = 512;
    meterCtx.createMediaStreamSource(stream).connect(an);
    const buf = new Float32Array(an.fftSize);
    const tick = () => {
      an.getFloatTimeDomainData(buf);
      let peak = 0;
      for (const v of buf) peak = Math.max(peak, Math.abs(v));
      meterEl.style.width = `${Math.min(100, Math.sqrt(peak) * 120)}%`;
      meterRaf = requestAnimationFrame(tick);
    };
    tick();
  }

  function renderModes(withSource = true) {
    if (withSource && state.native) return renderSource();
    $$('#modes button', root).forEach((b) => b.classList.toggle('on', b.dataset.mode === state.mode));
    $('#camField', root).classList.toggle('hidden', state.mode === 'screen');
    if (useNative()) {
      $('#tip', root).innerHTML = state.mode === 'screen+cam'
        ? 'Records the whole screen with sound from any app. Local Loom\'s own windows are left out of the video, and your clicks are saved so the editor can zoom to them. Your camera is recorded separately, so you can move or hide the bubble afterwards.'
        : 'Records the whole screen with sound from any app. Local Loom\'s own windows are left out of the video, and your clicks are saved so the editor can zoom to them.';
      return;
    }
    const tips = {
      'screen+cam': 'Chrome will ask which <b>screen, window or tab</b> to share. Your camera is recorded separately, so you can move, resize or hide the bubble afterwards. Tick <b>Share audio</b> in Chrome\'s picker to include tab or system sound.',
      screen: 'Chrome will ask which <b>screen, window or tab</b> to share. Tick <b>Share audio</b> to include tab or system sound.',
      cam: 'Records just your camera and microphone.',
    };
    $('#tip', root).innerHTML = tips[state.mode] +
      (hasPip ? ' The floating controls window will appear in full-screen recordings; drag it somewhere out of the way.' : '');
  }

  function stopStream(s) {
    s?.getTracks().forEach((t) => t.stop());
  }

  async function refreshDevices() {
    const devs = await navigator.mediaDevices.enumerateDevices();
    const cams = devs.filter((d) => d.kind === 'videoinput');
    const mics = devs.filter((d) => d.kind === 'audioinput');
    camSel.innerHTML = cams.map((d, i) => `<option value="${esc(d.deviceId)}">${esc(d.label || `Camera ${i + 1}`)}</option>`).join('') ||
      '<option value="">No camera found</option>';
    micSel.innerHTML = `<option value="none">No microphone</option>` +
      mics.map((d, i) => `<option value="${esc(d.deviceId)}">${esc(d.label || `Microphone ${i + 1}`)}</option>`).join('');
    if (cams.some((d) => d.deviceId === state.camId)) camSel.value = state.camId;
    else state.camId = camSel.value;
    if (state.micId === 'none' || mics.some((d) => d.deviceId === state.micId)) micSel.value = state.micId;
    else micSel.value = state.micId = mics.find((d) => d.deviceId === 'default')?.deviceId || mics[0]?.deviceId || 'none';
  }

  async function startPreview() {
    stopStream(state.camStream);
    stopStream(state.micStream);
    state.camStream = state.micStream = null;
    video.srcObject = null;
    ph.classList.remove('hidden');
    ph.innerHTML = '<div class="spinner"></div>';
    if (state.mode !== 'screen') {
      try {
        state.camStream = await navigator.mediaDevices.getUserMedia({
          video: { deviceId: state.camId ? { exact: state.camId } : undefined, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
        });
        video.srcObject = state.camStream;
        ph.classList.add('hidden');
      } catch (e) {
        ph.innerHTML = `<div class="big">📷</div><div>Camera unavailable: ${esc(e.message)}<br>Check System Settings &rsaquo; Privacy &amp; Security &rsaquo; Camera.</div>`;
      }
    } else {
      ph.innerHTML = '<div class="big">🖥️</div><div>Screen only. You will choose what to share when you start.</div>';
    }
    if (state.micId !== 'none') {
      try {
        state.micStream = await navigator.mediaDevices.getUserMedia({
          audio: { deviceId: state.micId ? { exact: state.micId } : undefined, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        });
      } catch (e) {
        toast(`Microphone unavailable: ${e.message}`, 'error');
      }
    }
    startMeter(state.micStream);
    if (!state.alive) {
      stopStream(state.camStream);
      stopStream(state.micStream);
    }
  }

  $('#modes', root).addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b || state.recording) return;
    state.mode = b.dataset.mode;
    savePrefs();
    renderModes();
    startPreview();
  });
  camSel.addEventListener('change', () => {
    state.camId = camSel.value;
    savePrefs();
    startPreview();
  });
  micSel.addEventListener('change', () => {
    state.micId = micSel.value;
    savePrefs();
    startPreview();
  });

  renderModes();
  loadNative();
  // Ask once for both permissions so device names are available.
  try {
    const s = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
    stopStream(s);
  } catch {
    try {
      stopStream(await navigator.mediaDevices.getUserMedia({ audio: true }));
    } catch {
      /* no permission yet */
    }
  }
  if (!state.alive) return () => {};
  await refreshDevices().catch(() => {});
  navigator.mediaDevices.addEventListener?.('devicechange', refreshDevices);
  await startPreview();

  // ---------- Recording ----------
  const recBtn = $('#recBtn', root);
  recBtn.addEventListener('click', () => start());

  // Enter starts; commands from the menu bar app (⌥⇧L, ⌥⇧P) arrive as events.
  const onKey = (e) => {
    if (e.key === 'Enter' && !state.recording && !recBtn.disabled && !e.target.closest('select')) {
      e.preventDefault();
      start();
    }
  };
  const onCmd = (e) => {
    const cmd = e.detail;
    if (cmd === 'record' && !state.recording && !recBtn.disabled) start({ remote: true });
    else if (cmd === 'finish') stop();
    else if (cmd === 'pause') togglePause();
    else if (cmd === 'library' && !state.recording) location.hash = '#/';
  };
  document.addEventListener('keydown', onKey);
  window.addEventListener('loom-command', onCmd);

  async function start({ remote = false } = {}) {
    if (state.recording) return;
    const mode = state.mode;
    if (mode !== 'screen' && !state.camStream) {
      toast('Camera is not available. Pick another camera or switch to Screen only.', 'error');
      return;
    }
    recBtn.disabled = true;

    // Both calls must happen inside the click, before any await.
    const native = useNative();
    let displayP = null;
    if (mode !== 'cam' && !native) {
      displayP = navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 30, max: 30 } },
        audio: true,
        selfBrowserSurface: 'exclude',
        systemAudio: 'include',
        surfaceSwitching: 'exclude',
        monitorTypeSurfaces: 'include',
      });
    }
    let pipP = null;
    if (hasPip && floatCtl.checked) {
      pipP = window.documentPictureInPicture.requestWindow({ width: 300, height: 120 }).catch(() => null);
    }

    let display = null;
    try {
      if (displayP) display = await displayP;
    } catch {
      (await pipP)?.close();
      recBtn.disabled = false;
      toast(remote ? 'Press Enter to start recording' : 'Screen sharing was cancelled');
      return;
    }
    const pip = pipP ? await pipP : null;

    let project;
    try {
      project = await api('POST', '/api/projects', { title: $('#title', root).value, mode, native });
    } catch (e) {
      stopStream(display);
      pip?.close();
      recBtn.disabled = false;
      toast(e.message, 'error');
      return;
    }

    const rec = (state.recording = {
      project, display, pip, native, recorders: [], paused: false, elapsed: 0, lastTick: 0, stopping: false, discarded: false, starts: {},
    });

    // Mix microphone and shared audio into one track.
    const actx = new AudioContext();
    rec.actx = actx;
    const dest = actx.createMediaStreamDestination();
    let audioSources = 0;
    if (state.micStream?.getAudioTracks().length) {
      actx.createMediaStreamSource(state.micStream).connect(dest);
      audioSources++;
    }
    if (display?.getAudioTracks().length) {
      actx.createMediaStreamSource(new MediaStream(display.getAudioTracks())).connect(dest);
      audioSources++;
    }
    await actx.resume().catch(() => {});
    const audioTracks = audioSources ? dest.stream.getAudioTracks() : [];

    const mainVideo = mode === 'cam' ? state.camStream.getVideoTracks()[0] : native ? null : display.getVideoTracks()[0];
    const settings = mainVideo?.getSettings() || {};
    const px = (settings.width || 1920) * (settings.height || 1080);
    const mainBitrate = Math.round(Math.min(25e6, Math.max(4e6, px * 30 * 0.12)));

    const screenMime = pickMime(['video/webm;codecs=h264,opus', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm']);
    const camMime = pickMime(['video/webm;codecs=h264', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm']);

    const make = (stream, mime, bitrate, track) => {
      const r = new MediaRecorder(stream, { mimeType: mime, ...(bitrate ? { videoBitsPerSecond: bitrate } : {}), audioBitsPerSecond: 128000 });
      const up = new Uploader(project.id, track);
      r.ondataavailable = (e) => {
        if (e.data.size && !rec.discarded) up.push(e.data);
      };
      r.onstart = () => {
        rec.starts[track] = performance.timeOrigin + performance.now(); // wall clock, to line up with native capture
      };
      r.onerror = (e) => {
        toast(`Recorder error: ${e.error?.message || 'unknown'}`, 'error');
        stop();
      };
      rec.recorders.push({ r, up, track });
    };
    if (native) {
      // The screen comes from the native recorder; the browser keeps the microphone and camera.
      if (audioTracks.length) make(new MediaStream(audioTracks), pickMime(['audio/webm;codecs=opus', 'audio/webm']), 0, 'mic');
    } else {
      make(new MediaStream([mainVideo, ...audioTracks]), screenMime, mainBitrate, 'screen');
      // Stop when the user clicks Chrome's own "Stop sharing".
      mainVideo.addEventListener('ended', () => stop());
    }
    if (mode === 'screen+cam') make(new MediaStream(state.camStream.getVideoTracks()), camMime, 3e6, 'camera');

    // UI
    $('#setup', root).classList.add('hidden');
    $('#live', root).classList.remove('hidden');
    $('#back', root).classList.add('hidden');
    if (pip) buildPip(pip);
    pip?.addEventListener('pagehide', () => {
      rec.pip = null;
    });
    window.addEventListener('beforeunload', beforeUnload);

    // Countdown
    const cd = $('#countdown', root);
    cd.classList.remove('hidden');
    for (let i = 3; i > 0; i--) {
      if (rec.stopping) break;
      cd.textContent = i;
      if (rec.pip) $('#pipTime', rec.pip.document).textContent = `Starting in ${i}`;
      await sleep(800);
    }
    cd.classList.add('hidden');
    if (rec.stopping) return;

    if (native) {
      try {
        const ev = await api('POST', `/api/projects/${project.id}/native`, { action: 'start', display: state.source.slice(7) });
        rec.nativeEpoch = ev.epoch;
      } catch (e) {
        toast(`Could not start the screen recording: ${e.message}`, 'error');
        stop({ discard: true });
        return;
      }
      if (rec.stopping) return;
    }
    // Start together so they stay in sync.
    for (const { r } of rec.recorders) r.start(1000);
    rec.lastTick = performance.now();
    rec.timer = setInterval(updateTimer, 250);
    updateTimer();
    reportState({ recording: true, paused: false, elapsed: 0 });
  }

  function updateTimer() {
    const rec = state.recording;
    if (!rec) return;
    const now = performance.now();
    if (!rec.paused) rec.elapsed += now - rec.lastTick;
    rec.lastTick = now;
    const text = fmtTime(rec.elapsed / 1000);
    $('#timeText', root).textContent = text;
    document.title = `${rec.paused ? '❚❚' : '●'} ${text} Local Loom`;
    if (rec.pip) {
      const d = rec.pip.document;
      $('#pipTime', d).textContent = text;
      $('#pipDot', d).style.background = rec.paused ? '#f4b43f' : '#ff4d4f';
      $('#pipPause', d).textContent = rec.paused ? 'Resume' : 'Pause';
    }
  }

  function togglePause() {
    const rec = state.recording;
    if (!rec || rec.stopping) return;
    updateTimer();
    rec.paused = !rec.paused;
    if (rec.native) api('POST', `/api/projects/${rec.project.id}/native`, { action: rec.paused ? 'pause' : 'resume' }).catch(() => {});
    for (const { r } of rec.recorders) {
      if (rec.paused && r.state === 'recording') r.pause();
      if (!rec.paused && r.state === 'paused') r.resume();
    }
    $('#pauseBtn', root).textContent = rec.paused ? 'Resume' : 'Pause';
    $('#timer', root).classList.toggle('paused', rec.paused);
    updateTimer();
    reportState({ recording: true, paused: rec.paused, elapsed: rec.elapsed / 1000 });
  }

  async function stop({ discard = false } = {}) {
    const rec = state.recording;
    if (!rec || rec.stopping) return;
    rec.stopping = true;
    rec.discarded = discard;
    clearInterval(rec.timer);
    reportState({ recording: false });
    const stopped = rec.recorders.map(({ r }) => (r.state === 'inactive' ? Promise.resolve() : new Promise((res) => {
      r.addEventListener('stop', res, { once: true });
      r.stop();
    })));
    const nativeStop = rec.native ? api('POST', `/api/projects/${rec.project.id}/native`, { action: 'stop' }).catch(() => null) : null;
    await Promise.all([...stopped, nativeStop]);
    stopStream(rec.display);
    rec.actx?.close();
    rec.pip?.close();
    window.removeEventListener('beforeunload', beforeUnload);
    document.title = 'Local Loom';

    if (discard) {
      await Promise.all(rec.recorders.map(({ up }) => up.done()));
      await api('DELETE', `/api/projects/${rec.project.id}`).catch(() => {});
      state.recording = null;
      location.hash = '#/';
      return;
    }

    const o = document.createElement('div');
    o.className = 'overlay';
    o.innerHTML = '<div class="modal" style="align-items:center;text-align:center"><div class="spinner"></div><h3 id="procText">Saving recording…</h3><p class="hint">Preparing it for editing. This takes a few seconds.</p></div>';
    document.body.appendChild(o);
    try {
      await Promise.all(rec.recorders.map(({ up }) => up.done()));
      if (rec.recorders.some(({ up }) => up.failed)) toast('Some of the recording could not be saved', 'error');
      const base = rec.native ? rec.nativeEpoch : rec.starts.screen;
      const off = (t) => (t && base ? (t - base) / 1000 : 0);
      $('#procText', o).textContent = 'Processing…';
      await api('POST', `/api/projects/${rec.project.id}/finish`, { cameraOffset: off(rec.starts.camera), micOffset: off(rec.starts.mic) });
      state.recording = null;
      o.remove();
      location.hash = `#/edit/${rec.project.id}`;
    } catch (e) {
      o.remove();
      state.recording = null;
      toast(`Could not process the recording: ${e.message}. You can retry with Recover in the library.`, 'error');
      location.hash = '#/';
    }
  }

  function beforeUnload(e) {
    e.preventDefault();
    e.returnValue = '';
  }

  function buildPip(pip) {
    const d = pip.document;
    d.head.innerHTML = `<style>
      html,body{margin:0;height:100%;background:#14171d;color:#e8eaef;font:14px -apple-system,BlinkMacSystemFont,system-ui,sans-serif;}
      body{display:flex;flex-direction:column;justify-content:center;gap:12px;padding:14px;box-sizing:border-box;-webkit-user-select:none;user-select:none}
      .t{display:flex;align-items:center;gap:9px;font-size:22px;font-weight:700;font-variant-numeric:tabular-nums}
      .d{width:11px;height:11px;border-radius:50%;background:#ff4d4f}
      .r{display:flex;gap:8px}
      button{flex:1;height:34px;border-radius:8px;border:1px solid #343a47;background:#1f2430;color:#e8eaef;font:inherit;cursor:pointer}
      button:hover{background:#2a303d}
      .stop{background:#8b7bff;border-color:transparent;color:#fff;font-weight:600}
      .stop:hover{background:#a597ff}
      .x{flex:0 0 36px;color:#8d93a1}
    </style>`;
    d.title = 'Local Loom';
    d.body.innerHTML = `
      <div class="t"><span class="d" id="pipDot"></span><span id="pipTime">Starting</span></div>
      <div class="r"><button id="pipPause">Pause</button><button class="stop" id="pipStop">Finish</button><button class="x" id="pipDiscard" title="Discard">✕</button></div>`;
    $('#pipPause', d).onclick = togglePause;
    $('#pipStop', d).onclick = () => stop();
    $('#pipDiscard', d).onclick = () => {
      if (pip.confirm('Discard this recording?')) stop({ discard: true });
    };
  }

  $('#pauseBtn', root).addEventListener('click', togglePause);
  $('#stopBtn', root).addEventListener('click', () => stop());
  $('#discardBtn', root).addEventListener('click', () => {
    if (confirm('Discard this recording?')) stop({ discard: true });
  });

  return async () => {
    state.alive = false;
    document.removeEventListener('keydown', onKey);
    window.removeEventListener('loom-command', onCmd);
    if (state.recording && !state.recording.stopping) await stop();
    cancelAnimationFrame(meterRaf);
    meterCtx?.close();
    stopStream(state.camStream);
    stopStream(state.micStream);
    navigator.mediaDevices.removeEventListener?.('devicechange', refreshDevices);
    document.title = 'Local Loom';
  };
}
