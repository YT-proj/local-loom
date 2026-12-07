import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { FFMPEG, run } from './media.js';
import {
  FPS, SPOT_DIM, SPOT_LINE_FRAC, easeDur, keptSegments, bubbleGeom, clamp, outputSize,
} from '../public/js/effects.js';
import { toSrt } from '../public/js/captions.js';

const n = (v) => {
  const r = Math.round(v * 10000) / 10000;
  return Object.is(r, -0) ? '0' : String(r);
};

export const RESOLUTIONS = ['source', '2160', '1440', '1080', '720'];
export const QUALITY = { high: 18, standard: 21, small: 26 };

export { outputSize };

// ffmpeg mirror of segProgress() in effects.js.
function progressExpr(s) {
  const S = n(s.start);
  const E = n(s.end);
  const D = n(easeDur(s));
  const a = `clip((t-${S})/${D},0,1)`;
  const b = `clip((${E}-t)/${D},0,1)`;
  return `if(between(t,${S},${E}),${a}*${a}*(3-2*${a})*${b}*${b}*(3-2*${b}),0)`;
}

const anyOf = (segs) => segs.map((s) => `between(t,${n(s.start)},${n(s.end)})`).join('+');

function shapeAlpha(size, radius) {
  const R = size / 2;
  const inner = R - radius;
  // Signed distance to a rounded square (a circle when radius == R), antialiased.
  return `255*clip(${n(radius)}-hypot(max(abs(X+0.5-${n(R)})-${n(inner)},0),max(abs(Y+0.5-${n(R)})-${n(inner)},0))+0.5,0,1)`;
}

// Build everything ffmpeg needs. Pure apart from file paths, so it is testable.
export function buildExportPlan(project, dir, workDir, opts = {}) {
  const edits = project.edits;
  const src = project.screen;
  const { W, H } = outputSize(src, opts.resolution || '1080');
  const crf = QUALITY[opts.quality] ?? QUALITY.standard;
  const dur = project.duration;
  const kept = keptSegments(edits.cuts, dur);
  if (!kept.length) throw new Error('Everything has been cut, nothing left to export');
  const outDuration = kept.reduce((a, s) => a + s.end - s.start, 0);

  const zooms = [...edits.zooms].filter((z) => z.end - z.start > 0.1 && z.scale > 1.01).sort((a, b) => a.start - b.start);
  const spots = edits.spots.filter((s) => s.end - s.start > 0.05);
  const cam = project.camera;
  const hidden = cam ? edits.camera.filter((c) => c.mode === 'hidden') : [];
  const full = cam ? edits.camera.filter((c) => c.mode === 'full') : [];

  const inputs = ['-i', path.join(dir, src.file)];
  const pre = []; // ffmpeg commands to run first (masks)
  const g = [];

  // 1. Screen: constant frame rate, fixed size (window captures can change size).
  g.push(`[0:v]fps=${FPS},scale=${src.w}:${src.h}:force_original_aspect_ratio=decrease,` +
    `pad=${src.w}:${src.h}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p[s0]`);

  // 2. Highlights, drawn in source pixels so a zoom also magnifies them.
  let cur = '[s0]';
  if (spots.length) {
    const boxes = [];
    const line = Math.max(2, Math.round(src.h * SPOT_LINE_FRAC));
    for (const s of spots) {
      const x = Math.round(s.x * src.w);
      const y = Math.round(s.y * src.h);
      const w = Math.max(2, Math.round(s.w * src.w));
      const h = Math.max(2, Math.round(s.h * src.h));
      const en = `enable='between(t,${n(s.start)},${n(s.end)})'`;
      const dim = `color=black@${SPOT_DIM}:t=fill:${en}`;
      const rects = [
        [0, 0, src.w, y],
        [0, y + h, src.w, src.h - y - h],
        [0, y, x, h],
        [x + w, y, src.w - x - w, h],
      ];
      // drawbox treats 0 as "full size", so skip empty strips.
      for (const [rx, ry, rw, rh] of rects) if (rw > 0 && rh > 0) boxes.push(`drawbox=x=${rx}:y=${ry}:w=${rw}:h=${rh}:${dim}`);
      boxes.push(`drawbox=x=${x}:y=${y}:w=${w}:h=${h}:color=white@0.9:t=${line}:${en}`);
    }
    g.push(`${cur}${boxes.join(',')}[s1]`);
    cur = '[s1]';
  }

  // 3. Zoom: scale up per frame, then crop a fixed W x H window.
  if (zooms.length) {
    const Z = `(1${zooms.map((z) => `+${n(z.scale - 1)}*${progressExpr(z)}`).join('')})`;
    const CX = `(0.5${zooms.map((z) => `+${n(z.x - 0.5)}*${progressExpr(z)}`).join('')})`;
    const CY = `(0.5${zooms.map((z) => `+${n(z.y - 0.5)}*${progressExpr(z)}`).join('')})`;
    const SW = `(2*trunc(${W}*${Z}/2))`;
    const SH = `(2*trunc(${H}*${Z}/2))`;
    g.push(`${cur}scale=w='${SW}':h='${SH}':eval=frame:flags=bicubic,` +
      `crop=w=${W}:h=${H}:x='clip(${CX}*${SW}-${W / 2},0,${SW}-${W})':y='clip(${CY}*${SH}-${H / 2},0,${SH}-${H})'[s2]`);
  } else {
    g.push(`${cur}scale=${W}:${H}:flags=bicubic[s2]`);
  }
  cur = '[s2]';

  // 4. Camera.
  if (cam) {
    const b = edits.bubble;
    const geo = bubbleGeom(b, W, H);
    const camIdx = 1;
    inputs.push('-i', path.join(dir, cam.file));
    const off = cam.offset || 0;
    // Late camera start: hold its first frame (matches the preview).
    const shift = off >= 0
      ? `setpts=PTS-STARTPTS${off > 0.001 ? `,tpad=start_duration=${n(off)}:start_mode=clone` : ''}`
      : `trim=start=${n(-off)},setpts=PTS-STARTPTS`;
    const needBubble = true;
    const needFull = full.length > 0;
    const camChain = `[${camIdx}:v]fps=${FPS},${shift},${b.mirror ? 'hflip,' : ''}format=yuv420p`;
    if (needFull) g.push(`${camChain},split=2[cb0][cf0]`);
    else g.push(`${camChain}[cb0]`);

    const maskFile = path.join(workDir, 'mask.png');
    const ringFile = path.join(workDir, 'ring.png');
    pre.push(['-hide_banner', '-y', '-f', 'lavfi', '-i', `color=c=black:s=${geo.size}x${geo.size}:d=1`, '-vf',
      `format=gray,geq=lum='${shapeAlpha(geo.size, geo.radius)}'`, '-frames:v', '1', maskFile]);
    const loopArgs = ['-loop', '1', '-framerate', String(FPS), '-t', n(dur + 1)];
    inputs.push(...loopArgs, '-i', maskFile);
    const maskIdx = 2;
    let ringIdx = null;
    if (geo.border > 0) {
      pre.push(['-hide_banner', '-y', '-f', 'lavfi', '-i', `color=c=white:s=${geo.outer}x${geo.outer}:d=1`, '-vf',
        `format=rgba,geq=r=255:g=255:b=255:a='${shapeAlpha(geo.outer, geo.outerRadius)}'`, '-frames:v', '1', ringFile]);
      inputs.push(...loopArgs, '-i', ringFile);
      ringIdx = 3;
    }

    if (needBubble) {
      g.push(`[cb0]crop='min(iw,ih)':'min(iw,ih)',scale=${geo.size}:${geo.size}:flags=bicubic,format=yuva420p[cb1]`);
      g.push(`[cb1][${maskIdx}:v]alphamerge[bub]`);
      const off2 = [...hidden, ...full];
      const en = off2.length ? `:enable='not(${anyOf(off2)})'` : '';
      if (ringIdx !== null) {
        g.push(`${cur}[${ringIdx}:v]overlay=x=${geo.ox}:y=${geo.oy}:eof_action=pass${en}[r1]`);
        cur = '[r1]';
      }
      g.push(`${cur}[bub]overlay=x=${geo.x}:y=${geo.y}:eof_action=pass${en}[b1]`);
      cur = '[b1]';
    }
    if (needFull) {
      g.push(`[cf0]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},setsar=1[cf1]`);
      g.push(`${cur}[cf1]overlay=0:0:eof_action=pass:enable='${anyOf(full)}'[f1]`);
      cur = '[f1]';
    }
  }

  // 5. Text layer (captions, title and chapter cards): transparent frames rendered by the
  // browser, joined into one stream by the concat demuxer. Source time, so cuts apply.
  if (opts.textList) {
    const idx = inputs.filter((a) => a === '-i').length;
    inputs.push('-f', 'concat', '-safe', '0', '-i', opts.textList);
    g.push(`[${idx}:v]fps=${FPS},setpts=PTS-STARTPTS,format=yuva420p[txt]`);
    g.push(`${cur}[txt]overlay=0:0:eof_action=pass:format=auto[t1]`);
    cur = '[t1]';
  }

  // 6. Cuts: trim the kept parts and join them.
  const hasAudio = !!src.hasAudio;
  const N = kept.length;
  if (hasAudio) g.push(`[0:a]aresample=48000:async=1:first_pts=0${N > 1 ? `,asplit=${N}${kept.map((_, i) => `[a${i}]`).join('')}` : '[a0]'}`);
  g.push(`${cur}${N > 1 ? `split=${N}${kept.map((_, i) => `[v${i}]`).join('')}` : 'null[v0]'}`);
  kept.forEach((k, i) => {
    g.push(`[v${i}]trim=start=${n(k.start)}:end=${n(k.end)},setpts=PTS-STARTPTS[vt${i}]`);
    if (hasAudio) g.push(`[a${i}]atrim=start=${n(k.start)}:end=${n(k.end)},asetpts=PTS-STARTPTS[at${i}]`);
  });
  const pairs = kept.map((_, i) => `[vt${i}]${hasAudio ? `[at${i}]` : ''}`).join('');
  g.push(`${pairs}concat=n=${N}:v=1:a=${hasAudio ? 1 : 0}[vout]${hasAudio ? '[aout]' : ''}`);

  const filterFile = path.join(workDir, 'filter.txt');
  const outputArgs = [
    '-map', '[vout]', ...(hasAudio ? ['-map', '[aout]'] : []),
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(crf), '-pix_fmt', 'yuv420p', '-r', String(FPS),
    ...(hasAudio ? ['-c:a', 'aac', '-b:a', '160k'] : []),
    '-movflags', '+faststart',
  ];
  return { W, H, outDuration, graph: g.join(';\n'), filterFile, inputs, outputArgs, pre };
}

// text: {dir, blank, items: [{file, start, end}]} with frame-aligned, sorted, non-overlapping items.
export async function writeTextList(text, workDir) {
  const q = (f) => `'${f.replace(/'/g, "'\\''")}'`;
  const lines = ['ffconcat version 1.0'];
  let t = 0;
  let last = text.blank;
  const add = (file, d) => {
    if (d < 0.0005) return;
    lines.push(`file ${q(file)}`, `duration ${d.toFixed(4)}`);
    last = file;
  };
  for (const it of text.items) {
    add(text.blank, it.start - t);
    add(it.file, it.end - it.start);
    t = Math.max(t, it.end);
  }
  add(text.blank, 1);
  lines.push(`file ${q(last)}`); // the last entry's duration only counts if it is repeated
  const list = path.join(workDir, 'text.ffconcat');
  await fs.writeFile(list, `${lines.join('\n')}\n`);
  return list;
}

const jobs = new Map();

export function getJob(id) {
  const j = jobs.get(id);
  if (!j) return null;
  const { proc, ...pub } = j;
  return pub;
}

export function cancelJob(id) {
  const j = jobs.get(id);
  if (j?.proc && j.status === 'running') {
    j.cancelled = true;
    j.proc.kill('SIGTERM');
  }
}

function fileStamp(d = new Date()) {
  const p = (v) => String(v).padStart(2, '0');
  return `${p(d.getDate())}-${p(d.getMonth() + 1)}-${d.getFullYear()} ${p(d.getHours())}.${p(d.getMinutes())}.${p(d.getSeconds())}`;
}

export function startExport(project, dir, opts, onDone) {
  const id = crypto.randomBytes(6).toString('hex');
  const safeTitle = (project.title || 'Recording').replace(/[^\w\- ]+/g, '').trim().slice(0, 60) || 'Recording';
  const outName = `${safeTitle} ${fileStamp()}.mp4`;
  const job = { id, projectId: project.id, status: 'running', progress: 0, file: null, error: null, startedAt: Date.now() };
  jobs.set(id, job);

  (async () => {
    const workDir = path.join(dir, '.work', id);
    await fs.mkdir(workDir, { recursive: true });
    await fs.mkdir(path.join(dir, 'exports'), { recursive: true });
    const outFile = path.join(dir, 'exports', outName);
    try {
      if (opts.text) opts = { ...opts, textList: await writeTextList(opts.text, workDir) };
      const plan = buildExportPlan(project, dir, workDir, opts);
      await fs.writeFile(plan.filterFile, plan.graph);
      for (const args of plan.pre) await run(FFMPEG, args);
      const args = ['-hide_banner', '-y', ...plan.inputs, '-/filter_complex', plan.filterFile, ...plan.outputArgs,
        '-progress', 'pipe:1', '-nostats', outFile];
      await run(FFMPEG, args, {
        onSpawn: (p) => { job.proc = p; },
        onStdout: (s) => {
          const m = [...s.matchAll(/out_time_us=(\d+)/g)].pop();
          if (m) job.progress = clamp(+m[1] / 1e6 / plan.outDuration, 0, 0.999);
        },
      });
      const caps = project.edits.captions || [];
      if (caps.length) {
        await fs.writeFile(outFile.replace(/\.mp4$/, '.srt'), toSrt(caps, project.edits.cuts, project.duration));
      }
      job.progress = 1;
      job.status = 'done';
      job.file = `exports/${outName}`;
      job.width = plan.W;
      job.height = plan.H;
      onDone?.(job);
    } catch (e) {
      job.status = job.cancelled ? 'cancelled' : 'error';
      job.error = job.cancelled ? 'Export cancelled' : e.message;
      await fs.rm(outFile, { force: true });
      if (!job.cancelled) console.error('Export failed:', e.message);
    } finally {
      delete job.proc;
      await fs.rm(workDir, { recursive: true, force: true });
      if (opts.text?.dir) await fs.rm(opts.text.dir, { recursive: true, force: true });
    }
  })();
  return getJob(id);
}
