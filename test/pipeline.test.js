import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { FFMPEG, run, probe, finaliseRecording, detectSilences } from '../lib/media.js';
import { buildExportPlan, startExport, getJob } from '../lib/export.js';
import { defaultEdits, keptSegments, zoomRect, segProgress, outputDuration, zoomsFromClicks } from '../public/js/effects.js';

test('effects maths', () => {
  assert.deepEqual(keptSegments([{ start: 2, end: 3 }, { start: 2.5, end: 4 }], 10), [
    { start: 0, end: 2 },
    { start: 4, end: 10 },
  ]);
  assert.equal(outputDuration([{ start: 0, end: 1 }], 5), 4);
  const z = { start: 2, end: 6, scale: 2, x: 0.9, y: 0.1 };
  assert.equal(segProgress(z, 1), 0);
  assert.equal(segProgress(z, 4), 1);
  const r = zoomRect([z], 4);
  assert.equal(r.w, 0.5);
  assert.equal(r.x, 0.5); // clamped to the right edge
  assert.equal(r.y, 0); // clamped to the top
});

test('zooms from clicks', () => {
  const clicks = [{ t: 2, x: 0.6, y: 0.4 }, { t: 3, x: 0.62, y: 0.42 }, { t: 9, x: 0.1, y: 0.9 }, { t: 9.5, x: 0.9, y: 0.1 }];
  const z = zoomsFromClicks(clicks, 20, [{ start: 0, end: 1.5 }]);
  assert.equal(z.length, 3); // first two merge; the far-apart pair stay separate
  assert.equal(z[0].start, 1.5); // starts after the existing zoom
  assert.ok(Math.abs(z[0].x - 0.61) < 0.01);
  assert.ok(z[1].end <= z[2].start);
  assert.ok(z.every((v) => v.x >= 0.5 / v.scale && v.x <= 1 - 0.5 / v.scale));
});

test('native capture: screen file plus browser microphone, lined up', { timeout: 120000 }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-native-'));
  try {
    // Screen with a quiet system-sound track (as loom-rec writes it) and a mic that starts 0.5 s later.
    await run(FFMPEG, ['-hide_banner', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=30:d=4', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo',
      '-t', '4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', path.join(dir, 'screen.native.mov')]);
    await run(FFMPEG, ['-hide_banner', '-y', '-f', 'lavfi', '-i', 'sine=f=440:d=3', '-c:a', 'libopus', path.join(dir, 'mic.raw.webm')]);
    const project = { id: 'nat', title: 'Native', hasCamera: false, status: 'recording', native: true };
    await finaliseRecording(dir, project, { micOffset: 0.5 });
    assert.equal(project.status, 'ready');
    assert.equal(project.screen.file, 'screen.mp4');
    assert.ok(project.screen.hasAudio);
    assert.ok(Math.abs(project.duration - 4) < 0.2, `duration ${project.duration}`);
    const sil = await detectSilences(path.join(dir, 'screen.mp4'), -35, 0.3);
    assert.ok(sil.length && sil[0].start < 0.05 && Math.abs(sil[0].end - 0.5) < 0.1, JSON.stringify(sil)); // quiet until the mic starts
    await assert.rejects(fs.stat(path.join(dir, 'screen.native.mov')));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function makeFixture(dir, { audio = true, camera = true } = {}) {
  // Screen: 1280x720, 8 s, a tone with a silent gap in the middle (3 s to 5 s).
  await run(FFMPEG, ['-hide_banner', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=30:d=8',
    ...(audio ? ['-f', 'lavfi', '-i', "sine=f=440:d=8,volume='if(between(t,3,5),0,1)':eval=frame"] : []),
    '-c:v', 'libvpx', '-b:v', '2M', '-deadline', 'realtime', ...(audio ? ['-c:a', 'libopus'] : []),
    path.join(dir, 'screen.raw.webm')]);
  if (camera) {
    await run(FFMPEG, ['-hide_banner', '-y', '-f', 'lavfi', '-i', 'testsrc=s=640x480:r=30:d=8',
      '-c:v', 'libvpx', '-b:v', '1M', '-deadline', 'realtime', path.join(dir, 'camera.raw.webm')]);
  }
}

async function waitJob(id) {
  for (;;) {
    const j = getJob(id);
    if (j.status !== 'running') return j;
    await new Promise((r) => setTimeout(r, 200));
  }
}

test('finalise and export with every effect', { timeout: 180000 }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-test-'));
  try {
    await makeFixture(dir);
    const project = { id: 'test', title: 'Test: export/1', hasCamera: true, status: 'recording' };
    await finaliseRecording(dir, project, { cameraOffset: 0.2 });
    assert.equal(project.status, 'ready');
    assert.ok(Math.abs(project.duration - 8) < 0.2, `duration ${project.duration}`);
    assert.equal(project.screen.w, 1280);
    assert.ok(project.screen.hasAudio);
    assert.ok(project.camera);
    assert.ok(project.thumbs.length > 0);
    assert.equal(project.wave, 'wave.png');
    assert.equal(project.poster, 'poster.jpg');

    const sil = await detectSilences(path.join(dir, project.screen.file), -35, 1);
    assert.equal(sil.length, 1);
    assert.ok(Math.abs(sil[0].start - 3) < 0.2 && Math.abs(sil[0].end - 5) < 0.2, JSON.stringify(sil));

    const e = defaultEdits(1280, 720);
    e.bubble.shape = 'rounded';
    e.bubble.mirror = true;
    e.cuts = [{ id: 'c', start: 3, end: 5 }];
    e.zooms = [{ id: 'z', start: 0.5, end: 2.5, scale: 2, x: 0.8, y: 0.3 }];
    e.spots = [{ id: 's', start: 5.5, end: 7, x: 0.1, y: 0.1, w: 0.4, h: 0.3 }];
    e.camera = [{ id: 'h', start: 5, end: 6, mode: 'hidden' }, { id: 'f', start: 7, end: 8, mode: 'full' }];
    project.edits = e;

    const plan = buildExportPlan(project, dir, dir, { resolution: '720' });
    assert.equal(plan.W, 1280);
    assert.ok(Math.abs(plan.outDuration - 6) < 0.05);

    const job = startExport(project, dir, { resolution: '720', quality: 'small' });
    const done = await waitJob(job.id);
    assert.equal(done.status, 'done', done.error);
    const out = await probe(path.join(dir, done.file));
    assert.equal(out.video.width, 1280);
    assert.equal(out.video.height, 720);
    assert.ok(out.audio);
    assert.ok(Math.abs(out.duration - 6) < 0.25, `output duration ${out.duration}`);

    // Keep a frame of each effect for eyeballing when LOOM_KEEP is set.
    if (process.env.LOOM_KEEP) {
      for (const t of [1.5, 3.5, 4.2, 5.5]) {
        await run(FFMPEG, ['-hide_banner', '-y', '-ss', String(t), '-i', path.join(dir, done.file), '-frames:v', '1',
          path.join(process.env.LOOM_KEEP, `frame-${t}.png`)]);
      }
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('export without audio or camera, downscaled', { timeout: 120000 }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-test-'));
  try {
    await makeFixture(dir, { audio: false, camera: false });
    const project = { id: 'test2', title: 'Plain', hasCamera: false, status: 'recording' };
    await finaliseRecording(dir, project);
    project.edits = defaultEdits(1280, 720);
    const job = startExport(project, dir, { resolution: '720' });
    const done = await waitJob(job.id);
    assert.equal(done.status, 'done', done.error);
    const out = await probe(path.join(dir, done.file));
    assert.equal(out.audio, null);
    assert.ok(Math.abs(out.duration - 8) < 0.25);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
