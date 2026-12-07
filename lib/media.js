import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

export const FFMPEG = process.env.FFMPEG || 'ffmpeg';
export const FFPROBE = process.env.FFPROBE || 'ffprobe';

export function run(cmd, args, { onStdout, onSpawn } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    onSpawn?.(p);
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', (d) => {
      const s = d.toString();
      if (onStdout) onStdout(s);
      else stdout += s;
    });
    p.stderr.on('data', (d) => {
      stderr += d.toString();
      if (stderr.length > 200000) stderr = stderr.slice(-100000);
    });
    p.on('error', reject);
    p.on('close', (code, signal) => {
      if (code === 0) resolve({ stdout, stderr });
      else {
        const err = new Error(`${path.basename(cmd)} failed (${signal || code}): ${stderr.trim().split('\n').slice(-6).join('\n')}`);
        err.stderr = stderr;
        err.signal = signal;
        reject(err);
      }
    });
  });
}

export async function probe(file) {
  const { stdout } = await run(FFPROBE, [
    '-v', 'error',
    '-show_entries', 'format=duration:stream=index,codec_type,codec_name,width,height',
    '-of', 'json', file,
  ]);
  const j = JSON.parse(stdout);
  const v = j.streams?.find((s) => s.codec_type === 'video');
  const a = j.streams?.find((s) => s.codec_type === 'audio');
  let duration = parseFloat(j.format?.duration);
  if (!Number.isFinite(duration) || duration <= 0) duration = await decodeDuration(file);
  return { duration, video: v || null, audio: a || null };
}

// Fallback for files without a duration in their header.
async function decodeDuration(file) {
  const { stderr } = await run(FFMPEG, ['-hide_banner', '-i', file, '-map', '0:v:0', '-c', 'copy', '-f', 'null', '-']);
  const m = [...stderr.matchAll(/time=(\d+):(\d+):([\d.]+)/g)].pop();
  return m ? +m[1] * 3600 + +m[2] * 60 + +m[3] : 0;
}

const exists = (f) => fs.stat(f).then((s) => s.size > 0, () => false);

// Browser recordings arrive as WebM without an index. Remux (no re-encode) so
// they seek properly; H.264 goes into MP4, VP8/VP9 stays in WebM.
async function remux(raw, base) {
  const info = await probe(raw).catch(() => null);
  const codec = info?.video?.codec_name;
  const ext = codec === 'h264' ? 'mp4' : 'webm';
  const out = `${base}.${ext}`;
  try {
    await run(FFMPEG, ['-hide_banner', '-y', '-fflags', '+genpts', '-i', raw, '-c', 'copy',
      ...(ext === 'mp4' ? ['-movflags', '+faststart'] : []), out]);
    const check = await probe(out);
    if (!check.video || check.duration <= 0) throw new Error('remux produced no video');
  } catch {
    // Last resort: re-encode.
    const mp4 = `${base}.mp4`;
    await run(FFMPEG, ['-hide_banner', '-y', '-i', raw, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20',
      '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', mp4]);
    return path.basename(mp4);
  }
  return path.basename(out);
}

async function pool(items, size, fn) {
  const queue = [...items];
  await Promise.all(Array.from({ length: size }, async () => {
    while (queue.length) await fn(queue.shift());
  }));
}

export async function makeThumbs(dir, file, duration) {
  const tdir = path.join(dir, 'thumbs');
  await fs.rm(tdir, { recursive: true, force: true });
  await fs.mkdir(tdir, { recursive: true });
  const count = Math.max(1, Math.min(48, Math.round(duration / 1.5)));
  const made = [];
  await pool([...Array(count).keys()], 6, async (i) => {
    const t = ((i + 0.5) * duration) / count;
    const name = `${String(i).padStart(3, '0')}.jpg`;
    try {
      await run(FFMPEG, ['-hide_banner', '-y', '-ss', t.toFixed(3), '-i', path.join(dir, file),
        '-frames:v', '1', '-vf', 'scale=-2:90', '-q:v', '6', path.join(tdir, name)]);
      made[i] = name;
    } catch {
      made[i] = null;
    }
  });
  // Fill gaps (a seek past the last frame can fail) with a neighbour.
  for (let i = 0; i < count; i++) made[i] ||= made[i - 1] || made.find(Boolean) || null;
  return made.every(Boolean) ? made : [];
}

// A sharp still for the library card.
export async function makePoster(dir, file, duration) {
  const t = Math.min(3, Math.max(0, duration * 0.25));
  try {
    await run(FFMPEG, ['-hide_banner', '-y', '-ss', t.toFixed(3), '-i', path.join(dir, file), '-frames:v', '1',
      '-vf', 'scale=-2:480', '-q:v', '3', path.join(dir, 'poster.jpg')]);
    return 'poster.jpg';
  } catch {
    return null;
  }
}

export async function makeWaveform(dir, file) {
  try {
    await run(FFMPEG, ['-hide_banner', '-y', '-i', path.join(dir, file), '-vn', '-filter_complex',
      'aformat=channel_layouts=mono,showwavespic=s=2400x120:colors=0x9fb0ff:scale=sqrt', '-frames:v', '1',
      path.join(dir, 'wave.png')]);
    return 'wave.png';
  } catch {
    return null;
  }
}

// Native capture: the screen (and system sound) came from loom-rec, the microphone from the
// browser. Line the microphone up (offset: seconds it started after the screen) and mix.
async function combineNative(dir, nativeFile, micFile, micOffset) {
  const out = path.join(dir, 'screen.mp4');
  const v = await probe(nativeFile);
  if (!v.video) throw new Error('The native recording has no video');
  const hasMic = await exists(micFile) && !!(await probe(micFile).catch(() => null))?.audio;
  const hasSys = !!v.audio;
  const args = ['-hide_banner', '-y', '-i', nativeFile];
  if (hasMic) args.push('-i', micFile);
  const off = Number.isFinite(+micOffset) ? Math.max(-5, Math.min(5, +micOffset)) : 0;
  const mic = off >= 0 ? `[1:a]aresample=48000,adelay=${Math.round(off * 1000)}:all=1` : `[1:a]atrim=start=${(-off).toFixed(3)},asetpts=PTS-STARTPTS,aresample=48000`;
  if (hasMic && hasSys) {
    args.push('-filter_complex', `${mic}[m];[0:a]aresample=48000[s];[s][m]amix=inputs=2:duration=longest:normalize=0[a]`, '-map', '0:v', '-map', '[a]');
  } else if (hasMic) {
    args.push('-filter_complex', `${mic}[a]`, '-map', '0:v', '-map', '[a]');
  } else {
    args.push('-map', '0:v', ...(hasSys ? ['-map', '0:a'] : []));
  }
  args.push('-c:v', 'copy', ...(hasMic || hasSys ? ['-c:a', 'aac', '-b:a', '160k'] : []), '-t', v.duration.toFixed(3), '-movflags', '+faststart', out);
  await run(FFMPEG, args);
  return path.basename(out);
}

// Turn the raw uploaded chunks into a ready-to-edit project.
export async function finaliseRecording(dir, project, { cameraOffset = 0, micOffset = 0 } = {}) {
  const rawScreen = path.join(dir, 'screen.raw.webm');
  const rawCamera = path.join(dir, 'camera.raw.webm');
  const nativeScreen = path.join(dir, 'screen.native.mov');
  const rawMic = path.join(dir, 'mic.raw.webm');
  const isNative = await exists(nativeScreen);
  if (!isNative && !(await exists(rawScreen))) throw new Error('No screen recording was received');

  const screenFile = isNative ? await combineNative(dir, nativeScreen, rawMic, micOffset) : await remux(rawScreen, path.join(dir, 'screen'));
  const s = await probe(path.join(dir, screenFile));
  if (!s.video) throw new Error('Recording has no video');
  project.duration = s.duration;
  project.screen = { file: screenFile, w: s.video.width, h: s.video.height, hasAudio: !!s.audio };

  project.camera = null;
  if (project.hasCamera && (await exists(rawCamera))) {
    try {
      const camFile = await remux(rawCamera, path.join(dir, 'camera'));
      const c = await probe(path.join(dir, camFile));
      if (c.video) {
        project.camera = {
          file: camFile,
          w: c.video.width,
          h: c.video.height,
          duration: c.duration,
          offset: Number.isFinite(+cameraOffset) ? Math.max(-5, Math.min(5, +cameraOffset)) : 0,
        };
      }
    } catch (e) {
      console.warn('Camera track could not be processed:', e.message);
    }
  }

  const [thumbs, wave, poster] = await Promise.all([
    makeThumbs(dir, screenFile, project.duration),
    project.screen.hasAudio ? makeWaveform(dir, screenFile) : null,
    makePoster(dir, screenFile, project.duration),
  ]);
  project.poster = poster;
  project.thumbs = thumbs;
  project.wave = wave;

  for (const f of [rawScreen, rawCamera, nativeScreen, rawMic]) await fs.rm(f, { force: true });
  project.status = 'ready';
  return project;
}

export async function detectSilences(file, noiseDb = -35, minDur = 1) {
  const { stderr } = await run(FFMPEG, ['-hide_banner', '-i', file, '-vn', '-af',
    `silencedetect=noise=${noiseDb}dB:d=${minDur}`, '-f', 'null', '-']);
  const out = [];
  let start = null;
  for (const line of stderr.split('\n')) {
    const a = line.match(/silence_start: (-?[\d.]+)/);
    const b = line.match(/silence_end: ([\d.]+)/);
    if (a) start = Math.max(0, parseFloat(a[1]));
    if (b && start !== null) {
      out.push({ start, end: parseFloat(b[1]) });
      start = null;
    }
  }
  if (start !== null) out.push({ start, end: Infinity });
  return out;
}

// Big visual changes (switching app, opening a new screen): [{t, score}].
export async function detectScenes(file, threshold = 12) {
  const { stderr } = await run(FFMPEG, ['-hide_banner', '-i', file, '-an', '-vf',
    `fps=4,scale=320:-2,scdet=threshold=${threshold}`, '-f', 'null', '-']);
  const out = [];
  for (const m of stderr.matchAll(/lavfi\.scd\.score: ([\d.]+), lavfi\.scd\.time: ([\d.]+)/g)) {
    out.push({ t: parseFloat(m[2]), score: parseFloat(m[1]) });
  }
  return out;
}
