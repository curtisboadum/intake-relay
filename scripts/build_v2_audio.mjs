#!/usr/bin/env node
// Build the neutral local narration from the reviewed script using macOS say.
// This is a fresh synthetic voice track; it does not use the v1.1.0 recording.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const config = JSON.parse(readFileSync(resolve(root, 'docs/media/v2/demo-narration.json'), 'utf8'));
const outDir = resolve(root, '.test-tmp-walkthrough/audio');
const leadIn = 0.45;
mkdirSync(outDir, { recursive: true });

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options });
  if (result.status !== 0) throw new Error(`${command} failed: ${result.stderr || result.stdout}`);
  return result.stdout;
}

function duration(path) {
  return Number(run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', path]).trim());
}

const segments = [];
for (const scene of config.scenes) {
  const textPath = join(outDir, `${scene.id}.txt`);
  const wavPath = join(outDir, `${scene.id}.wav`);
  writeFileSync(textPath, scene.text + '\n');
  run('say', [
    '-v', config.voice, '-r', String(config.rateWordsPerMinute),
    '--file-format=WAVE', '--data-format=LEI16@48000',
    '-f', textPath, '-o', wavPath,
  ]);
  const seconds = duration(wavPath);
  segments.push({ ...scene, file: wavPath, duration: Number(seconds.toFixed(3)) });
}

// Concat with deterministic silence so scene boundaries and captions share one timeline.
const pieces = [];
let cursor = 0;
const addSilence = (seconds, name) => {
  const path = join(outDir, name);
  run('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono', '-t', String(seconds), '-c:a', 'pcm_s16le', path]);
  pieces.push(path);
  cursor += seconds;
};
const timelineScenes = [];
addSilence(leadIn, 'silence-lead.wav');
let index = 0;
for (const segment of segments) {
  const speechStart = cursor;
  pieces.push(segment.file);
  cursor += segment.duration;
  const speechEnd = cursor;
  timelineScenes.push({
    id: segment.id,
    text: segment.text,
    speechStart: Number(speechStart.toFixed(3)),
    speechEnd: Number(speechEnd.toFixed(3)),
    sceneStart: Number((index === 0 ? 0 : speechStart - 0.15).toFixed(3)),
    pauseAfter: segment.pauseAfter,
    audioFile: segment.file,
  });
  addSilence(segment.pauseAfter, `silence-after-${String(index + 1).padStart(2, '0')}.wav`);
  index += 1;
}
const listPath = join(outDir, 'concat.txt');
writeFileSync(listPath, pieces.map((path) => `file '${path.replace(/'/g, "'\\''")}'`).join('\n') + '\n');
const narrationPath = join(outDir, 'narration.wav');
run('ffmpeg', ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', listPath, '-c:a', 'pcm_s16le', narrationPath]);
const totalDuration = duration(narrationPath);
for (let i = 0; i < timelineScenes.length; i += 1) {
  const next = timelineScenes[i + 1];
  timelineScenes[i].sceneEnd = Number((next ? next.sceneStart : totalDuration).toFixed(3));
}
const narration = {
  engine: config.engine,
  voice: config.voice,
  rateWordsPerMinute: config.rateWordsPerMinute,
  label: config.label,
  totalDuration: Number(totalDuration.toFixed(3)),
  narrationFile: narrationPath,
  narrationSha256: createHash('sha256').update(readFileSync(narrationPath)).digest('hex'),
  scenes: timelineScenes.map(({ audioFile, ...rest }) => rest),
};
writeFileSync(join(outDir, 'timeline.json'), JSON.stringify(narration, null, 2) + '\n');
console.log(JSON.stringify(narration, null, 2));
