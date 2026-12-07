// Runs bin/loom-ai (desktop/LoomAI.swift): on-device transcription and chapter wording.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { FFMPEG, run } from './media.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const HELPER = process.env.LOOM_AI || path.join(ROOT, 'bin', 'loom-ai');

const NO_HELPER = 'Captions need macOS 26 or later. Run "zsh desktop/build.sh" again after updating macOS.';

function runHelper(args, input, timeoutMs = 15 * 60 * 1000) {
  return new Promise((resolve, reject) => {
    let p;
    try {
      p = spawn(HELPER, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch {
      return reject(new Error(NO_HELPER));
    }
    let out = '';
    let err = '';
    const timer = setTimeout(() => p.kill('SIGTERM'), timeoutMs);
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; if (err.length > 20000) err = err.slice(-10000); });
    p.on('error', (e) => {
      clearTimeout(timer);
      reject(new Error(e.code === 'ENOENT' ? NO_HELPER : e.message));
    });
    p.on('close', (code) => {
      clearTimeout(timer);
      let j = null;
      try {
        j = JSON.parse(out.trim().split('\n').pop() || 'null');
      } catch { /* not JSON */ }
      if (code === 0 && j && !j.error) return resolve(j);
      reject(new Error(j?.error || err.trim().split('\n').pop() || `loom-ai failed (${code})`));
    });
    p.stdin.on('error', () => {});
    p.stdin.end(input ? JSON.stringify(input) : undefined);
  });
}

let statusCache = null;
export async function aiStatus() {
  if (statusCache && Date.now() - statusCache.at < 60000) return statusCache.value;
  let value;
  try {
    const s = await runHelper(['status'], null, 20000);
    value = { speech: !!s.speech, writer: s.writer === 'available', writerNote: s.writer === 'available' ? '' : String(s.writer || '') };
  } catch (e) {
    value = { speech: false, writer: false, writerNote: e.message, speechNote: e.message };
  }
  statusCache = { at: Date.now(), value };
  return value;
}

// Speech to words: [[t0, t1, text], ...] in source seconds.
export async function transcribe(dir, project, locale) {
  const work = path.join(dir, '.work');
  await fs.mkdir(work, { recursive: true });
  const wav = path.join(work, `tx-${crypto.randomBytes(4).toString('hex')}.wav`);
  try {
    await run(FFMPEG, ['-hide_banner', '-y', '-i', path.join(dir, project.screen.file), '-vn', '-ac', '1', '-ar', '16000',
      '-c:a', 'pcm_s16le', wav]);
    const args = ['transcribe', wav];
    if (locale) args.push(String(locale).replace(/[^\w-]/g, '').slice(0, 20));
    const r = await runHelper(args);
    return Array.isArray(r.words) ? r.words : [];
  } finally {
    await fs.rm(wav, { force: true });
  }
}

// sections: [{text}] -> {title, subtitle, sections: [{title, why}]}
export function writeChapters(sections, hint) {
  return runHelper(['write'], { hint: String(hint || '').slice(0, 200), sections: sections.map((s) => ({ text: String(s.text || '').slice(0, 4000) })) },
    5 * 60 * 1000);
}
