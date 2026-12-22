#!/usr/bin/env node
// Build <=4-word caption cues from the ElevenLabs character alignment and the
// reviewed `|` grouping. Timing follows the same Codex recording method as v1.1.0.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const aligned = JSON.parse(readFileSync(resolve(root, 'docs/evidence/v2/walkthrough-alignment.json'), 'utf8'));
const x = aligned.alignment;
const s = x.characters.join('');
const groups = readFileSync(resolve(root, 'docs/media/v2/demo-grouped.txt'), 'utf8').trim().split('\n');
const steps = [1, 1, 2, 3, 4, 5, 6, 7, 8];
if (groups.length !== steps.length) throw new Error(`expected ${steps.length} groups, found ${groups.length}`);
const joined = groups.map((group) => group.replace(/\|/g, ' ')).join(' ');
if (s !== joined) throw new Error('grouped narration does not match the ElevenLabs alignment text');
const FPS = 25;
const audioDuration = Number(readFileSync(resolve(root, '.test-tmp-walkthrough/eleven/duration.txt'), 'utf8').trim());
const tailSeconds = 0.8;
const N = Math.ceil((audioDuration + tailSeconds) * FPS);
const cues = [];
let q = 0;
for (const [j, line] of groups.entries()) {
  for (const part of line.split('|')) {
    const st = x.character_start_times_seconds[q];
    const en = x.character_end_times_seconds[q + part.length - 1];
    if (part !== s.slice(q, q + part.length)) throw new Error(`cue out of alignment at group ${j + 1}: ${part}`);
    q += part.length + 1;
    const words = part.split(/\s+/);
    if (words.length > 4) throw new Error(`caption exceeds four words: ${part}`);
    cues.push({
      t0: Number(st.toFixed(3)), t1: Number(en.toFixed(3)), group: j + 1, section: steps[j],
      caption: part, start: Math.max(0, Math.round(st * FPS) - 2), words: words.length,
    });
  }
}
// Keep pauses short and leave meaningful time for the viewer to finish a phrase.
const mins = cues.map((cue) => Math.max(18, Math.min(27, Math.round(((cue.caption.length + 1) * FPS) / 22.5))));
for (let sweep = 0; sweep < 26; sweep += 1) {
  for (let i = 0; i < cues.length - 1; i += 1) {
    const a = cues[i];
    const b = cues[i + 1];
    const late = mins[i] - (b.start - a.start);
    if (late > 0) {
      const gap = i ? Math.max(0, a.start - cues[i - 1].start - mins[i - 1]) : 0;
      const shift = Math.min(gap, Math.ceil(late * 0.5));
      a.start -= shift;
      b.start += late - shift;
    }
  }
}
for (let j = 0; j < cues.length; j += 1) {
  const c = cues[j];
  c.end = j + 1 < cues.length ? cues[j + 1].start : N - 8;
  if (!(c.end > c.start)) throw new Error(`invalid cue duration: ${c.caption}`);
}
const offsets = cues.map((c) => ({ offset: Number((c.start / FPS - c.t0).toFixed(3)), caption: c.caption }));
const maxOffset = offsets.reduce((best, row) => (Math.abs(row.offset) > Math.abs(best.offset) ? row : best), offsets[0]);
const minDuration = Math.min(...cues.map((c) => c.end - c.start)) / FPS;
const sectionStarts = cues.filter((c, i) => i === 0 || c.section !== cues[i - 1].section).map((c) => ({ section: c.section, atSeconds: Number((c.start / FPS).toFixed(2)), caption: c.caption }));

function stamp(frame) {
  const totalMs = frame * 40;
  const minutes = Math.floor(totalMs / 60000);
  const rest = totalMs - minutes * 60000;
  const seconds = Math.floor(rest / 1000);
  const millis = rest % 1000;
  return `00:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(millis).padStart(3, '0')}`;
}
const vtt = ['WEBVTT', ''];
for (const c of cues) vtt.push(stamp(c.start) + ' --> ' + stamp(c.end), c.caption, '');
writeFileSync(resolve(root, 'docs/media/v2/demo.vtt'), vtt.join('\n'));

const map = { fps: FPS, audioDuration, tailSeconds, length: N, durationSeconds: N / FPS, cues };
writeFileSync(resolve(root, 'docs/media/v2/demo-captions.json'), JSON.stringify(map, null, 2) + '\n');

const transcript = [
  'Intake Relay v2.0 plain-English walkthrough: transcript',
  '',
  'Curtis Clone narration with burned-in captions of at most four words. Synthetic local test and separately labelled online test.',
  '',
];
let lastGroup = 0;
for (const c of cues) {
  if (c.group !== lastGroup) {
    if (lastGroup) transcript.push('');
    transcript.push(`[${stamp(c.start).slice(3, 8)}]`);
    lastGroup = c.group;
  }
  transcript.push(`  ${c.caption}`);
}
writeFileSync(resolve(root, 'docs/media/v2/demo-transcript.txt'), transcript.join('\n') + '\n');
console.log(JSON.stringify({ totalFrames: N, durationSeconds: N / FPS, cues: cues.length, maxWords: Math.max(...cues.map((c) => c.words)), minDurationSeconds: Number(minDuration.toFixed(2)), maxOffset, sectionStarts }, null, 2));
