import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { finaliseRecording, detectSilences, detectScenes, makePoster, FFMPEG } from './lib/media.js';
import { aiStatus, transcribe, writeChapters } from './lib/ai.js';
import { nativeStatus, requestPermission, startNative, controlNative, stopNative, isNativeActive } from './lib/native.js';
import { groupWords, planSections, buildCards } from './public/js/captions.js';
import { startExport, getJob, cancelJob, RESOLUTIONS, QUALITY } from './lib/export.js';
import { sanitiseEdits, defaultEdits, outputSize, FPS } from './public/js/effects.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, 'public');
const LIBRARY = path.resolve(process.env.LOOM_LIBRARY || path.join(ROOT, 'library'));
const PORT = Number(process.env.PORT || 4317);
const HOST = '127.0.0.1';

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.webm': 'video/webm', '.mp4': 'video/mp4', '.txt': 'text/plain; charset=utf-8',
};

const ID_RE = /^[a-z0-9-]{4,40}$/;
const busy = new Set(); // projects being finalised
const lastSeq = new Map(); // `${id}:${track}` -> last chunk seq written

// ---------- Menu bar link ----------
// Pages hold an event stream open; the menu bar app posts commands and polls state.
const remoteClients = new Map(); // client id -> { res, lastActive }
let recState = null; // { client, paused, elapsed, at }

function sendCommand(cmd) {
  let target = null;
  if (recState && ['finish', 'pause'].includes(cmd)) target = remoteClients.get(recState.client);
  if (!target && cmd !== 'finish' && cmd !== 'pause') {
    target = [...remoteClients.values()].sort((a, b) => b.lastActive - a.lastActive)[0];
  }
  if (!target) return false;
  target.res.write(`event: command\ndata: ${JSON.stringify({ cmd })}\n\n`);
  return true;
}

function remoteState() {
  const r = recState;
  const elapsed = r ? r.elapsed + (r.paused ? 0 : (Date.now() - r.at) / 1000) : 0;
  return { clients: remoteClients.size, recording: !!r, paused: !!r?.paused, elapsed };
}

async function remoteApi(req, res, url, action) {
  const cid = String(url.searchParams.get('client') || '').slice(0, 40);
  if (action === 'events' && req.method === 'GET') {
    if (!cid) return fail(res, 400, 'client required');
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    res.write(': hello\n\n');
    remoteClients.set(cid, { res, lastActive: Date.now() });
    const ping = setInterval(() => res.write(': ping\n\n'), 20000);
    req.on('close', () => {
      clearInterval(ping);
      if (remoteClients.get(cid)?.res === res) remoteClients.delete(cid);
      if (recState?.client === cid) recState = null;
    });
    return;
  }
  if (action === 'state' && req.method === 'GET') return sendJson(res, 200, remoteState());
  if (req.method !== 'POST') return fail(res, 405, 'Method not allowed');
  const body = await readJson(req);
  const client = String(body.client || '').slice(0, 40);
  if (action === 'state') {
    if (body.recording) recState = { client, paused: !!body.paused, elapsed: Number(body.elapsed) || 0, at: Date.now() };
    else if (!recState || recState.client === client) recState = null;
    return sendJson(res, 200, { ok: true });
  }
  if (action === 'active') {
    const c = remoteClients.get(client);
    if (c) c.lastActive = Date.now();
    return sendJson(res, 200, { ok: true });
  }
  if (action === 'command') {
    const cmd = String(body.cmd || '');
    if (!['record', 'finish', 'pause', 'library'].includes(cmd)) return fail(res, 400, 'Unknown command');
    return sendJson(res, 200, { delivered: sendCommand(cmd), ...remoteState() });
  }
  return fail(res, 404, 'Not found');
}

const projDir = (id) => path.join(LIBRARY, id);
const projFile = (id) => path.join(projDir(id), 'project.json');

async function readProject(id) {
  if (!ID_RE.test(id)) return null;
  try {
    return JSON.parse(await fsp.readFile(projFile(id), 'utf8'));
  } catch {
    return null;
  }
}

async function writeProject(p) {
  p.updatedAt = new Date().toISOString();
  const tmp = `${projFile(p.id)}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(p, null, 2));
  await fsp.rename(tmp, projFile(p.id));
  return p;
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(body);
}

const fail = (res, status, msg) => sendJson(res, status, { error: msg });

async function readBody(req, limit = 64 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw Object.assign(new Error('Request too large'), { status: 413 });
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

async function readJson(req) {
  const buf = await readBody(req, 4 * 1024 * 1024);
  if (!buf.length) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    throw Object.assign(new Error('Invalid JSON'), { status: 400 });
  }
}

async function sendFile(req, res, file) {
  let st;
  try {
    st = await fsp.stat(file);
    if (!st.isFile()) throw new Error();
  } catch {
    return fail(res, 404, 'Not found');
  }
  const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
  const headers = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache' };
  const range = req.headers.range?.match(/^bytes=(\d*)-(\d*)$/);
  if (range && (range[1] || range[2])) {
    let start = range[1] ? parseInt(range[1], 10) : st.size - parseInt(range[2], 10);
    let end = range[1] && range[2] ? parseInt(range[2], 10) : st.size - 1;
    start = Math.max(0, start);
    end = Math.min(end, st.size - 1);
    if (start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
      return res.end();
    }
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
    if (req.method === 'HEAD') return res.end();
    return fs.createReadStream(file, { start, end }).pipe(res);
  }
  res.writeHead(200, { ...headers, 'Content-Length': st.size });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file).pipe(res);
}

// Resolve a path under base, refusing anything that escapes it.
function safeJoin(base, rel) {
  const full = path.resolve(base, '.' + path.posix.normalize('/' + rel));
  return full.startsWith(base + path.sep) || full === base ? full : null;
}

async function listProjects() {
  await fsp.mkdir(LIBRARY, { recursive: true });
  const out = [];
  for (const d of await fsp.readdir(LIBRARY, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const p = await readProject(d.name);
    if (!p) continue;
    if (p.status === 'recording') {
      // A recording that never finished: offer recovery if data exists.
      const raw = await fsp.stat(path.join(projDir(p.id), 'screen.raw.webm')).catch(() => null);
      const nat = await fsp.stat(path.join(projDir(p.id), 'screen.native.mov')).catch(() => null);
      p.recoverable = !!(raw?.size || nat?.size) && !busy.has(p.id) && !isNativeActive(p.id);
    }
    // Recordings made before posters existed get one in the background.
    if (p.status === 'ready' && !p.poster && p.screen?.file && !busy.has(`${p.id}:poster`)) {
      busy.add(`${p.id}:poster`);
      makePoster(projDir(p.id), p.screen.file, p.duration).then(async (poster) => {
        const fresh = await readProject(p.id);
        if (fresh && poster) {
          fresh.poster = poster;
          await writeProject(fresh);
        }
      }).catch(() => {}).finally(() => busy.delete(`${p.id}:poster`));
    }
    out.push(p);
  }
  return out.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
}

function newId() {
  return `${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
}

function openPath(args) {
  if (process.platform !== 'darwin') return false;
  spawn('open', args, { stdio: 'ignore', detached: true }).unref();
  return true;
}

async function api(req, res, url, parts) {
  const method = req.method;
  if (parts[1] === 'remote') return remoteApi(req, res, url, parts[2]);
  // /api/projects[/:id[/:action]]
  if (parts[1] === 'projects') {
    const id = parts[2];
    const action = parts[3];
    if (!id) {
      if (method === 'GET') return sendJson(res, 200, await listProjects());
      if (method === 'POST') {
        const body = await readJson(req);
        const p = {
          id: newId(),
          title: String(body.title || '').trim().slice(0, 200) || 'Untitled recording',
          mode: ['screen+cam', 'screen', 'cam'].includes(body.mode) ? body.mode : 'screen',
          native: !!body.native,
          hasCamera: body.mode === 'screen+cam',
          status: 'recording',
          createdAt: new Date().toISOString(),
          exports: [],
        };
        await fsp.mkdir(projDir(p.id), { recursive: true });
        await writeProject(p);
        return sendJson(res, 201, p);
      }
      return fail(res, 405, 'Method not allowed');
    }

    if (!ID_RE.test(id)) return fail(res, 400, 'Bad project id');
    const p = await readProject(id);
    if (!p) return fail(res, 404, 'Project not found');
    const dir = projDir(id);

    if (!action) {
      if (method === 'GET') return sendJson(res, 200, p);
      if (method === 'PUT') {
        const body = await readJson(req);
        if (typeof body.title === 'string') p.title = body.title.trim().slice(0, 200) || 'Untitled recording';
        if (body.edits && p.status === 'ready') p.edits = sanitiseEdits(body.edits, p.duration, p.screen.w, p.screen.h);
        return sendJson(res, 200, await writeProject(p));
      }
      if (method === 'DELETE') {
        if (busy.has(id)) return fail(res, 409, 'Project is busy');
        if (isNativeActive(id)) await stopNative(id);
        await fsp.rm(dir, { recursive: true, force: true });
        return sendJson(res, 200, { ok: true });
      }
      return fail(res, 405, 'Method not allowed');
    }

    if (action === 'chunk' && method === 'POST') {
      const track = url.searchParams.get('track');
      if (!['screen', 'camera', 'mic'].includes(track)) return fail(res, 400, 'Bad track');
      if (p.status !== 'recording') return fail(res, 409, 'Recording already finished');
      const seq = parseInt(url.searchParams.get('seq'), 10);
      const key = `${id}:${track}`;
      const buf = await readBody(req);
      // Retries of a chunk that already landed are ignored.
      if (Number.isFinite(seq) && seq <= (lastSeq.get(key) ?? -1)) return sendJson(res, 200, { ok: true, dup: true });
      await fsp.appendFile(path.join(dir, `${track}.raw.webm`), buf);
      if (Number.isFinite(seq)) lastSeq.set(key, seq);
      return sendJson(res, 200, { ok: true });
    }

    if (action === 'native' && method === 'POST') {
      const body = await readJson(req);
      const act = String(body.action || '');
      if (act === 'start') {
        if (p.status !== 'recording') return fail(res, 409, 'Recording already finished');
        const display = /^\d{1,12}$/.test(String(body.display)) ? String(body.display) : 'cursor';
        const ev = await startNative(id, path.join(dir, 'screen.native.mov'), { display, audio: body.audio !== false });
        return sendJson(res, 200, { epoch: ev.epoch, width: ev.width, height: ev.height });
      }
      if (act === 'pause' || act === 'resume') return sendJson(res, 200, { ok: controlNative(id, act) });
      if (act === 'stop') {
        const r = await stopNative(id);
        if (r?.clicks?.length) {
          const fresh = (await readProject(id)) || p;
          fresh.clicks = r.clicks.slice(0, 5000);
          await writeProject(fresh);
        }
        return sendJson(res, 200, { ok: true, clicks: r?.clicks?.length || 0, error: r?.error || null });
      }
      return fail(res, 400, 'Unknown action');
    }

    if (action === 'finish' && method === 'POST') {
      const body = await readJson(req);
      if (p.status === 'ready') return sendJson(res, 200, p);
      if (isNativeActive(id)) {
        const r = await stopNative(id);
        if (r?.clicks?.length) p.clicks = r.clicks.slice(0, 5000);
      }
      if (busy.has(id)) return fail(res, 409, 'Already processing');
      busy.add(id);
      try {
        await finaliseRecording(dir, p, { cameraOffset: body.cameraOffset, micOffset: body.micOffset });
        p.edits = defaultEdits(p.screen.w, p.screen.h);
        if (p.mode === 'cam') p.edits.bubble.mirror = false;
        await writeProject(p);
        lastSeq.delete(`${id}:screen`);
        lastSeq.delete(`${id}:camera`);
        return sendJson(res, 200, p);
      } catch (e) {
        p.error = e.message;
        await writeProject(p);
        return fail(res, 500, e.message);
      } finally {
        busy.delete(id);
      }
    }

    if (action === 'silences' && method === 'POST') {
      if (p.status !== 'ready') return fail(res, 409, 'Not ready');
      if (!p.screen.hasAudio) return fail(res, 400, 'This recording has no audio');
      const body = await readJson(req);
      const noise = Math.max(-80, Math.min(-10, Number(body.noise) || -35));
      const min = Math.max(0.3, Math.min(30, Number(body.min) || 1));
      const ranges = await detectSilences(path.join(dir, p.screen.file), noise, min);
      return sendJson(res, 200, ranges.map((r) => ({ start: r.start, end: Math.min(r.end, p.duration) })));
    }

    if (action === 'transcribe' && method === 'POST') {
      if (p.status !== 'ready') return fail(res, 409, 'Not ready');
      if (!p.screen.hasAudio) return fail(res, 400, 'This recording has no audio');
      if (busy.has(`${id}:ai`)) return fail(res, 409, 'Already working on this recording');
      const body = await readJson(req);
      busy.add(`${id}:ai`);
      try {
        const words = await transcribe(dir, p, body.locale);
        const captions = groupWords(words, p.duration);
        return sendJson(res, 200, { captions });
      } finally {
        busy.delete(`${id}:ai`);
      }
    }

    if (action === 'chapters' && method === 'POST') {
      if (p.status !== 'ready') return fail(res, 409, 'Not ready');
      if (busy.has(`${id}:ai`)) return fail(res, 409, 'Already working on this recording');
      const body = await readJson(req);
      const captions = sanitiseEdits({ captions: body.captions }, p.duration, p.screen.w, p.screen.h).captions;
      busy.add(`${id}:ai`);
      try {
        const scenes = await detectScenes(path.join(dir, p.screen.file)).catch(() => []);
        const sections = planSections(captions, scenes, p.duration);
        let wording = null;
        let note = '';
        const st = await aiStatus();
        if (!st.writer) note = st.writerNote || 'On-device AI is not available';
        else if (sections.some((s) => s.text)) {
          wording = await writeChapters(sections, body.title || p.title).catch((e) => {
            note = e.message;
            return null;
          });
        } else note = 'No speech to write titles from';
        const cards = buildCards(sections, wording, p.duration, body.title || p.title);
        return sendJson(res, 200, { cards, usedAI: !!wording, note });
      } finally {
        busy.delete(`${id}:ai`);
      }
    }

    // Text layer frames for an export, uploaded one PNG at a time.
    if (action === 'textframe' && method === 'POST') {
      const token = String(url.searchParams.get('token') || '');
      const n = String(url.searchParams.get('n') || '');
      if (!/^[a-z0-9]{8,24}$/.test(token) || !/^(\d{1,5}|blank)$/.test(n)) return fail(res, 400, 'Bad frame');
      const buf = await readBody(req, 16 * 1024 * 1024);
      if (buf.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') return fail(res, 400, 'Not a PNG');
      const tdir = path.join(dir, '.work', `text-${token}`);
      await fsp.mkdir(tdir, { recursive: true });
      await fsp.writeFile(path.join(tdir, `${n}.png`), buf);
      return sendJson(res, 200, { ok: true });
    }

    if (action === 'export' && method === 'POST') {
      if (p.status !== 'ready') return fail(res, 409, 'Not ready');
      const body = await readJson(req);
      const opts = {
        resolution: RESOLUTIONS.includes(String(body.resolution)) ? String(body.resolution) : '1080',
        quality: Object.hasOwn(QUALITY, body.quality) ? body.quality : 'standard',
      };
      if (body.text) {
        const token = String(body.text.token || '');
        const tdir = path.join(dir, '.work', `text-${token}`);
        const { W, H } = outputSize(p.screen, opts.resolution);
        if (!/^[a-z0-9]{8,24}$/.test(token) || body.text.W !== W || body.text.H !== H) return fail(res, 400, 'Text layer does not match the export size');
        const items = [];
        let t = 0;
        for (const it of Array.isArray(body.text.items) ? body.text.items : []) {
          const n = String(it.n);
          const start = Math.round(Number(it.start) * FPS) / FPS;
          const end = Math.round(Number(it.end) * FPS) / FPS;
          if (!/^\d{1,5}$/.test(n) || !(start >= t - 1e-6) || !(end > start) || end > p.duration + 1) return fail(res, 400, 'Bad text layer');
          const file = path.join(tdir, `${n}.png`);
          if (!fs.existsSync(file)) return fail(res, 400, 'Text layer is incomplete, try exporting again');
          items.push({ file, start, end });
          t = end;
        }
        const blank = path.join(tdir, 'blank.png');
        if (items.length) {
          if (!fs.existsSync(blank)) return fail(res, 400, 'Text layer is incomplete, try exporting again');
          opts.text = { dir: tdir, blank, items };
        } else await fsp.rm(tdir, { recursive: true, force: true });
      }
      // Export exactly what is saved on disk.
      const job = startExport(p, dir, opts, async (j) => {
        const fresh = (await readProject(id)) || p;
        fresh.exports = [{ file: j.file, createdAt: new Date().toISOString(), width: j.width, height: j.height },
          ...(fresh.exports || [])].slice(0, 20);
        await writeProject(fresh);
      });
      return sendJson(res, 202, job);
    }

    if (action === 'reveal' && method === 'POST') {
      const body = await readJson(req);
      const target = body.file ? safeJoin(dir, String(body.file)) : dir;
      if (!target) return fail(res, 400, 'Bad path');
      const ok = openPath(body.open ? [target] : ['-R', target]);
      return sendJson(res, ok ? 200 : 501, { ok, path: target });
    }

    return fail(res, 404, 'Unknown action');
  }

  if (parts[1] === 'jobs' && parts[2]) {
    if (parts[3] === 'cancel' && method === 'POST') {
      cancelJob(parts[2]);
      return sendJson(res, 200, { ok: true });
    }
    const j = getJob(parts[2]);
    return j ? sendJson(res, 200, j) : fail(res, 404, 'No such job');
  }

  if (parts[1] === 'native' && parts[2] === 'status') return sendJson(res, 200, await nativeStatus());
  if (parts[1] === 'native' && parts[2] === 'permission' && req.method === 'POST') return sendJson(res, 200, await requestPermission());

  if (parts[1] === 'ai' && parts[2] === 'status') return sendJson(res, 200, await aiStatus());

  if (parts[1] === 'info') return sendJson(res, 200, { library: LIBRARY, platform: process.platform });

  return fail(res, 404, 'Not found');
}

async function handle(req, res) {
  const url = new URL(req.url, `http://${HOST}`);
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return fail(res, 400, 'Bad URL');
  }
  const parts = pathname.split('/').slice(1);

  if (parts[0] === 'api') return api(req, res, url, parts);

  if (parts[0] === 'media') {
    const id = parts[1];
    if (!ID_RE.test(id || '')) return fail(res, 400, 'Bad id');
    const file = safeJoin(projDir(id), parts.slice(2).join('/'));
    if (!file || /(^|\/)(\.work|project\.json)/.test(path.relative(projDir(id), file))) return fail(res, 403, 'Forbidden');
    return sendFile(req, res, file);
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') return fail(res, 405, 'Method not allowed');
  const file = safeJoin(PUBLIC, pathname === '/' ? 'index.html' : pathname);
  if (!file) return fail(res, 403, 'Forbidden');
  return sendFile(req, res, file);
}

const server = http.createServer((req, res) => {
  // Only answer requests addressed to this machine (blocks DNS rebinding).
  const host = (req.headers.host || '').replace(/:\d+$/, '');
  if (!['127.0.0.1', 'localhost'].includes(host)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  // Refuse requests that other websites make from the browser.
  const origin = req.headers.origin;
  if (origin && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  handle(req, res).catch((e) => {
    console.error(e);
    if (!res.headersSent) fail(res, e.status || 500, e.message);
    else res.end();
  });
});

// Make sure ffmpeg exists before we start.
spawn(FFMPEG, ['-version'], { stdio: 'ignore' }).on('error', () => {
  console.error('\nffmpeg was not found. Install it with:  brew install ffmpeg\n');
  process.exit(1);
});

await fsp.mkdir(LIBRARY, { recursive: true });
server.listen(PORT, HOST, () => {
  const url = `http://localhost:${PORT}`;
  console.log(`\n  Local Loom is running at ${url}`);
  console.log(`  Recordings are stored in ${LIBRARY}\n  Press Ctrl+C to stop.\n`);
  if (process.argv.includes('--open') && process.platform === 'darwin') {
    // Chrome gives the best recording support (floating controls, tab audio).
    const p = spawn('open', ['-a', 'Google Chrome', url], { stdio: 'ignore' });
    p.on('close', (code) => { if (code !== 0) openPath([url]); });
    p.on('error', () => openPath([url]));
  }
});
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.log(`Port ${PORT} is busy; Local Loom may already be running at http://localhost:${PORT}`);
    if (process.argv.includes('--open')) openPath([`http://localhost:${PORT}`]);
    process.exit(0);
  }
  throw e;
});
