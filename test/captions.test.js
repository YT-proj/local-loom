import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { FFMPEG, run, probe, finaliseRecording } from '../lib/media.js';
import { startExport, getJob } from '../lib/export.js';
import { defaultEdits, sanitiseEdits } from '../public/js/effects.js';
import {
  syncWords, visibleText, fillerRanges, subtractRange, allWords, wordsRange, isFiller,
  groupWords, planSections, buildCards, toSrt, outputCaptions, toOutputTime, splitCaption, joinCaptions, replaceAll, ruleTitle,
} from '../public/js/captions.js';

const W = (t0, t1, w) => [t0, t1, w];

test('groups words into captions on pauses, sentence ends and length', () => {
  const words = [W(0, 0.2, 'Hello'), W(0.2, 0.5, 'there.'), W(0.6, 0.8, 'This'), W(0.8, 1, 'is'), W(1, 1.3, 'the'),
    W(1.3, 1.8, 'export'), W(1.8, 2.3, 'panel.'), W(3.5, 3.8, 'Next'), W(3.8, 4, 'up')];
  const caps = groupWords(words, 10);
  assert.deepEqual(caps.map((c) => c.text), ['Hello there. This is the export panel.', 'Next up']);
  assert.equal(caps[0].start, 0);
  assert.ok(caps[0].end <= caps[1].start);
  const long = Array.from({ length: 40 }, (_, i) => W(i * 0.2, i * 0.2 + 0.18, 'word'));
  for (const c of groupWords(long, 20)) assert.ok(c.text.length <= 64);
  // Long lines break at a comma rather than mid-phrase.
  const comma = 'Pick your microphone from the list, and check the level meter moves when you talk'.split(' ').map((w, i) => W(i * 0.3, i * 0.3 + 0.25, w));
  assert.deepEqual(groupWords(comma, 10).map((c) => c.text), ['Pick your microphone from the list,', 'and check the level meter moves when you talk']);
});

test('plans chapters at scene changes and long pauses', () => {
  const caps = [];
  for (let t = 0; t < 300; t += 3) caps.push({ id: `c${t}`, start: t, end: t + 2.5, text: `Words at ${t}.` });
  // Long pauses at 99 and 201, and a scene change at 201.
  caps.find((c) => c.start === 99).start = 101;
  caps.find((c) => c.start === 201).start = 203;
  const s = planSections(caps, [{ t: 202, score: 30 }], 300);
  assert.equal(s.length, 3); // only the two clear breaks, not every sentence
  assert.equal(s[0].start, 0);
  assert.equal(s.at(-1).end, 300);
  assert.ok(s.some((x) => x.start === 203));
  assert.ok(s.some((x) => x.start === 101));
  assert.equal(planSections(caps.slice(0, 10), [], 30).length, 1);
});

test('builds cards with AI wording or rules', () => {
  const sections = [{ start: 0, end: 60, text: 'So the export panel lets you pick a size' }, { start: 60, end: 120, text: 'Library basics.' }];
  const ai = buildCards(sections, { title: 'Exporting', subtitle: 'Pick a size', sections: [{ title: 'Export Panel', why: 'Sizes' }, { title: '', why: '' }] }, 120, 'My video');
  assert.equal(ai[0].kind, 'title');
  assert.equal(ai[0].title, 'Exporting');
  assert.equal(ai[1].start, ai[0].end); // first chapter waits for the title card
  assert.equal(ai[1].title, 'Export Panel');
  assert.equal(ai[2].title, 'Library Basics'); // rule fallback
  const rules = buildCards([{ start: 0, end: 20, text: '' }], null, 20, 'My video');
  assert.deepEqual(rules.map((c) => c.kind), ['title']);
  assert.equal(rules[0].title, 'My video');
  assert.equal(ruleTitle('um so, okay the export panel is here', 'x'), 'The Export Panel Is Here');
});

test('SRT follows cuts', () => {
  const caps = [{ id: 'a', start: 1, end: 2, text: 'One' }, { id: 'b', start: 3, end: 4, text: 'Cut away' }, { id: 'c', start: 5, end: 6, text: 'Three' }];
  const cuts = [{ start: 2.5, end: 4.5 }];
  assert.equal(toOutputTime(5, cuts, 10), 3);
  assert.equal(toOutputTime(3, cuts, 10), null);
  assert.deepEqual(outputCaptions(caps, cuts, 10).map((c) => c.text), ['One', 'Three']);
  assert.equal(toSrt(caps, cuts, 10), '1\n00:00:01,000 --> 00:00:02,000\nOne\n\n2\n00:00:03,000 --> 00:00:04,000\nThree\n');
});

test('caption editing helpers', () => {
  const c = { id: 'a', start: 0, end: 4, text: 'hello world again' };
  const [x, y] = splitCaption(c, 6);
  assert.equal(x.text, 'hello');
  assert.equal(y.text, 'world again');
  assert.ok(x.end > 0 && x.end < 4 && y.start === x.end);
  assert.equal(splitCaption(c, 0), null);
  assert.equal(joinCaptions(x, y).text, 'hello world again');
  const r = replaceAll([{ text: 'Loom and loom, bloom' }, { text: 'nothing' }], 'loom', 'Local Loom');
  assert.equal(r.count, 2);
  assert.equal(r.captions[0].text, 'Local Loom and Local Loom, bloom');
});

test('sanitise keeps captions and cards tidy', () => {
  const e = sanitiseEdits({
    captions: [{ id: 'b', start: 5, end: 6, text: '  two\n words ' }, { id: 'a', start: 1, end: 2, text: 'one' }, { start: 3, end: 3.01, text: 'tiny' }],
    cards: [{ start: 0, end: 3, kind: 'bogus', title: 'T', sub: 'S' }],
    captionStyle: { show: false, size: 'xl' },
  }, 10, 1280, 720);
  assert.deepEqual(e.captions.map((c) => c.text), ['one', 'two words']);
  assert.equal(e.cards[0].kind, 'chapter');
  assert.deepEqual(e.captionStyle, { show: false, size: 'm' });
  assert.deepEqual(defaultEdits(1280, 720).captions, []);
});

test('export lays the text layer over the video and writes an SRT', { timeout: 120000 }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'loom-text-'));
  try {
    await run(FFMPEG, ['-hide_banner', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=640x360:r=30:d=4',
      '-f', 'lavfi', '-i', 'sine=f=440:d=4', '-c:v', 'libvpx', '-b:v', '1M', '-c:a', 'libopus', path.join(dir, 'screen.raw.webm')]);
    const project = { id: 'text', title: 'Text', hasCamera: false, status: 'recording' };
    await finaliseRecording(dir, project);
    project.edits = defaultEdits(640, 360);
    project.edits.captions = [{ id: 'a', start: 1, end: 2, text: 'Hi' }];
    project.edits.cuts = [{ id: 'c', start: 0, end: 0.5 }];
    const tdir = path.join(dir, '.work', 'text-abcdefgh');
    await fs.mkdir(tdir, { recursive: true });
    await run(FFMPEG, ['-hide_banner', '-y', '-f', 'lavfi', '-i', 'color=c=black@0:s=640x360,format=rgba', '-frames:v', '1', path.join(tdir, 'blank.png')]);
    await run(FFMPEG, ['-hide_banner', '-y', '-f', 'lavfi', '-i', 'color=c=white:s=640x360,format=rgba', '-frames:v', '1', path.join(tdir, '0.png')]);
    const text = { dir: tdir, blank: path.join(tdir, 'blank.png'), items: [{ file: path.join(tdir, '0.png'), start: 1, end: 2 }] };
    const job = startExport(project, dir, { resolution: '360', text });
    let done;
    while ((done = getJob(job.id)).status === 'running') await new Promise((r) => setTimeout(r, 100));
    assert.equal(done.status, 'done', done.error);
    const file = path.join(dir, done.file);
    const out = await probe(file);
    assert.ok(Math.abs(out.duration - 3.5) < 0.2, `duration ${out.duration}`);
    // Output 1.0 s is source 1.5 s: white. Output 0.2 s is source 0.7 s: black.
    const lum = async (t) => {
      const { stdout } = await run(FFMPEG, ['-hide_banner', '-ss', String(t), '-i', file, '-frames:v', '1', '-vf', 'scale=1:1,format=gray', '-f', 'rawvideo', '-']);
      return stdout.charCodeAt(0);
    };
    assert.ok((await lum(1.0)) > 200, 'caption frame should be white');
    assert.ok((await lum(0.2)) < 40, 'before caption should be black');
    assert.ok((await lum(2.5)) < 40, 'after caption should be black');
    const srt = await fs.readFile(file.replace(/\.mp4$/, '.srt'), 'utf8');
    assert.match(srt, /00:00:00,500 --> 00:00:01,500\nHi/);
    await assert.rejects(fs.stat(tdir)); // cleaned up
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('word timings survive text fixes', () => {
  const c = { start: 0, end: 3, text: "There's a 32nd countdown", words: [[0, 0.4, "There's"], [0.4, 0.5, 'a'], [0.5, 1.2, '32nd'], [1.2, 2, 'countdown']] };
  const w = syncWords(c, "There's a 3 second countdown");
  assert.equal(w.length, 5);
  assert.deepEqual(w[0], [0, 0.4, "There's"]);
  assert.deepEqual(w[4], [1.2, 2, 'countdown']);
  assert.ok(w[2][0] >= 0.5 && w[3][1] <= 1.2, JSON.stringify(w)); // new words fill the old word's time
  const caps = groupWords([W(0, 0.2, 'So,'), W(0.3, 0.6, 'um,'), W(0.7, 1, 'hello.')], 5);
  assert.deepEqual(caps[0].words.map((x) => x[2]), ['So,', 'um,', 'hello.']);
});

test('cut words disappear from captions and SRT, and come back when restored', () => {
  const cap = { id: 'a', start: 0, end: 2, text: 'So, um, hello there.', words: [[0, 0.3, 'So,'], [0.4, 0.7, 'um,'], [0.9, 1.2, 'hello'], [1.2, 1.6, 'there.']] };
  assert.ok(isFiller('Um,') && isFiller('uh') && !isFiller('like'));
  const fr = fillerRanges([cap], []);
  assert.equal(fr.length, 1);
  assert.ok(fr[0].start >= 0.3 && fr[0].start < 0.4 && fr[0].end > 0.7 && fr[0].end <= 0.9, JSON.stringify(fr));
  const cuts = fr.map((r, i) => ({ id: `f${i}`, ...r }));
  assert.equal(visibleText(cap, cuts), 'So, hello there.');
  assert.equal(fillerRanges([cap], cuts).length, 0);
  assert.match(toSrt([cap], cuts, 2), /So, hello there\./);
  assert.equal(visibleText(cap, subtractRange(cuts, 0.3, 0.9)), 'So, um, hello there.');
  // Selecting the middle words cuts exactly them.
  const words = allWords([cap]);
  const r = wordsRange(words, 1, 2);
  assert.equal(visibleText(cap, [r]), 'So, there.');
});

test('subtractRange splits a cut around the restored part', () => {
  const out = subtractRange([{ id: 'x', start: 1, end: 5 }], 2, 3);
  assert.deepEqual(out.map((r) => [r.start, r.end]), [[1, 2], [3, 5]]);
  assert.deepEqual(subtractRange([{ id: 'x', start: 1, end: 2 }], 0, 3), []);
});

test('splitting a caption with word timings splits between words', () => {
  const c = { id: 'a', start: 0, end: 2, text: 'one two three', words: [[0, 0.5, 'one'], [0.6, 1, 'two'], [1.4, 1.8, 'three']] };
  const [x, y] = splitCaption(c, 8);
  assert.equal(x.text, 'one two');
  assert.equal(x.end, 1.2);
  assert.deepEqual(y.words, [[1.4, 1.8, 'three']]);
});
