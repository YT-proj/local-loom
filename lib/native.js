// Runs bin/loom-rec (desktop/LoomRec.swift): native screen + system sound capture.
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const REC = process.env.LOOM_REC || path.join(ROOT, 'bin', 'loom-rec');

function once(args, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(REC)) return reject(new Error('The native recorder is not built. Run "zsh desktop/build.sh".'));
    const p = spawn(REC, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const timer = setTimeout(() => p.kill('SIGTERM'), timeoutMs);
    p.stdout.on('data', (d) => { out += d; });
    p.on('error', (e) => { clearTimeout(timer); reject(e); });
    p.on('close', () => {
      clearTimeout(timer);
      try {
        const j = JSON.parse(out.trim().split('\n').pop());
        if (j.event === 'error') reject(new Error(j.message));
        else resolve(j);
      } catch {
        reject(new Error('The native recorder did not answer'));
      }
    });
  });
}

export async function nativeStatus() {
  if (process.platform !== 'darwin' || !fs.existsSync(REC)) return { available: false };
  const s = await once(['status']).catch(() => ({ permission: false }));
  let displays = [];
  if (s.permission) displays = (await once(['displays']).catch(() => ({ displays: [] }))).displays || [];
  return { available: true, permission: !!s.permission, displays };
}

export const requestPermission = () => once(['request'], 60000);

const sessions = new Map(); // project id -> session

// Starts capture; resolves once the first frame is written, with its wall-clock time.
export function startNative(id, file, { display = 'cursor', audio = true } = {}) {
  if (sessions.has(id)) throw new Error('Already recording');
  const args = ['record', '--out', file, '--display', String(display)];
  if (!audio) args.push('--no-audio');
  const p = spawn(REC, args, { stdio: ['pipe', 'pipe', 'pipe'] });
  const s = { p, clicks: [], started: null, done: null, error: null };
  sessions.set(id, s);
  let buf = '';
  let onStarted;
  let onFail;
  const startedP = new Promise((res, rej) => { onStarted = res; onFail = rej; });
  s.done = new Promise((resolve) => {
    p.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let ev;
        try { ev = JSON.parse(line); } catch { continue; }
        if (ev.event === 'started') { s.started = ev; onStarted(ev); }
        else if (ev.event === 'click') s.clicks.push({ t: ev.t, x: ev.x, y: ev.y });
        else if (ev.event === 'stopped') s.seconds = ev.seconds;
        else if (ev.event === 'error') { s.error = ev.message; onFail(new Error(ev.message)); }
      }
    });
    p.on('error', (e) => { s.error = e.message; onFail(e); resolve(); });
    p.on('close', () => {
      onFail(new Error(s.error || 'The native recorder stopped before it started'));
      resolve();
    });
  });
  p.stdin.on('error', () => {});
  const timeout = setTimeout(() => onFail(new Error('The native recorder did not start in time')), 15000);
  return startedP.finally(() => clearTimeout(timeout)).catch((e) => {
    p.kill('SIGTERM');
    sessions.delete(id);
    throw e;
  });
}

export function controlNative(id, cmd) {
  const s = sessions.get(id);
  if (!s) return false;
  if (cmd === 'pause' || cmd === 'resume') s.p.stdin.write(`${cmd}\n`);
  return true;
}

// Stops capture and waits for the file to be finished. Returns the clicks.
export async function stopNative(id) {
  const s = sessions.get(id);
  if (!s) return null;
  s.p.stdin.end('stop\n');
  const kill = setTimeout(() => s.p.kill('SIGTERM'), 20000);
  await s.done;
  clearTimeout(kill);
  sessions.delete(id);
  return { clicks: s.clicks, error: s.error, seconds: s.seconds };
}

export const isNativeActive = (id) => sessions.has(id);
