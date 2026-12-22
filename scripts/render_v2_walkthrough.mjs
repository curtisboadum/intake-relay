#!/usr/bin/env node
// Compose the Codex-method v2.0 walkthrough: 1320x990 continuous take on the
// left, 440x990 four-word caption rail on the right, 1760x990 at 25 fps.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';

const root = resolve(import.meta.dirname, '..');
const FPS = 25;
const renderDir = resolve(root, '.test-tmp-walkthrough/render-v2');
const takePath = resolve(root, '.test-tmp-walkthrough/take/take.webm');
const audioPath = resolve(root, 'docs/media/v2/demo-narration.mp3');
const finalVideo = resolve(root, 'docs/media/v2/demo.mp4');
const finalPoster = resolve(root, 'docs/media/v2/demo-poster.png');
const map = JSON.parse(readFileSync(resolve(root, 'docs/media/v2/demo-captions.json'), 'utf8'));
const cues = map.cues;
const N = map.length;
if (map.fps !== FPS) throw new Error('caption map fps mismatch');
if (!existsSync(takePath)) throw new Error('missing recorded take');

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options });
  if (result.status !== 0) throw new Error(`${command} failed: ${result.stderr || result.stdout}`);
  return result.stdout;
}
function dataUrl(path, mime) { return `data:${mime};base64,${readFileSync(path).toString('base64')}`; }
function cueStart(caption) {
  const found = cues.find((cue) => cue.caption === caption);
  if (!found) throw new Error(`missing cue: ${caption}`);
  return found.start;
}
function markerFrame() {
  const result = spawnSync('ffmpeg', ['-v', 'error', '-i', takePath, '-vf', 'crop=8:8:0:0,format=rgb24', '-frames:v', '60', '-f', 'rawvideo', '-'], { maxBuffer: 4 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(result.stderr.toString());
  const bytes = result.stdout;
  const count = Math.floor(bytes.length / (8 * 8 * 3));
  const magenta = [];
  for (let i = 0; i < count; i += 1) {
    const offset = i * 8 * 8 * 3;
    if (bytes[offset] > 200 && bytes[offset + 1] < 80 && bytes[offset + 2] > 200) magenta.push(i);
  }
  if (magenta.length < 3) throw new Error('take start marker not found');
  return magenta.at(-1) + 1;
}

rmSync(renderDir, { recursive: true, force: true });
mkdirSync(join(renderDir, 'panels'), { recursive: true });
mkdirSync(join(renderDir, 'rail', 'panels'), { recursive: true });
mkdirSync(join(renderDir, 'evidence'), { recursive: true });

const t0Frame = markerFrame();
const s7 = cues.find((cue) => cue.section === 7).start;
const s8 = cues.find((cue) => cue.section === 8).start;
const flowStart = cueStart('One made-up message');
const negativesStart = cueStart("It wasn't");
const closeStart = cueStart('One request,');
const segments = [
  { type: 'source', start: 0, end: s7 },
  { type: 'panel', id: 'p7a', start: s7, end: flowStart },
  { type: 'panel', id: 'p7b', start: flowStart, end: negativesStart },
  { type: 'panel', id: 'p7c', start: negativesStart, end: s8 },
  { type: 'panel', id: 'p8a', start: s8, end: closeStart },
  { type: 'panel', id: 'p8b', start: closeStart, end: N },
];
let cursor = 0;
for (const segment of segments) {
  if (segment.start !== cursor) throw new Error(`EDL gap at ${cursor} (${segment.type})`);
  cursor = segment.end;
}
if (cursor !== N) throw new Error(`EDL ends at ${cursor}, expected ${N}`);
console.log('EDL', segments.map((s) => `${s.type === 'source' ? 'take' : s.id}:${s.end - s.start}`).join(' '));

const fontFraunces = dataUrl(resolve(root, 'docs/media/fonts/fraunces.woff2'), 'font/woff2');
const fontSans = dataUrl(resolve(root, 'docs/media/fonts/public-sans.woff2'), 'font/woff2');

// Extract the recorded closed-job frame for the closing evidence panel.
const closedShotPath = join(renderDir, 'closed-shot.png');
const closedAt = t0Frame / FPS + 40.95;
run('ffmpeg', ['-y', '-v', 'error', '-ss', closedAt.toFixed(3), '-i', takePath, '-frames:v', '1', '-vf', 'scale=900:-1', closedShotPath]);

const browser = await chromium.launch();
try {
  // 1. Evidence panels.
  const panelPage = await browser.newPage({ viewport: { width: 1320, height: 990 }, deviceScaleFactor: 1 });
  const panelTemplate = readFileSync(resolve(root, 'scripts/v2_evidence_panels.html.tpl'), 'utf8');
  const panelHtml = panelTemplate
    .replace('__FONT_FRAUNCES__', fontFraunces).replace('__FONT_SANS__', fontSans)
    .replace('__CLOSED_SHOT__', dataUrl(closedShotPath, 'image/png'));
  await panelPage.setContent(panelHtml, { waitUntil: 'load' });
  await panelPage.evaluate(() => document.fonts.ready);
  for (const id of ['p7a', 'p7b', 'p7c', 'p8a', 'p8b']) {
    await panelPage.evaluate((panelId) => window.showPanel(panelId), id);
    const overflow = await panelPage.evaluate(() => ({ w: document.documentElement.scrollWidth, h: document.documentElement.scrollHeight }));
    if (overflow.w !== 1320 || overflow.h !== 990) throw new Error(`${id} overflow ${JSON.stringify(overflow)}`);
    await panelPage.screenshot({ path: join(renderDir, 'panels', `${id}.png`) });
  }
  await panelPage.close();

  // 2. Four-word caption rail panels.
  const railPage = await browser.newPage({ viewport: { width: 440, height: 990 }, deviceScaleFactor: 1 });
  const railTemplate = readFileSync(resolve(root, 'scripts/v2_rail.html.tpl'), 'utf8').replace('__FONT_FRAUNCES__', fontFraunces).replace('__FONT_SANS__', fontSans);
  await railPage.setContent(railTemplate, { waitUntil: 'load' });
  await railPage.evaluate(() => document.fonts.ready);
  const railItems = cues.map((cue, i) => ({
    index: i, caption: cue.caption, section: cue.section, closing: cue.section === 8 && cue.start >= closeStart, start: cue.start, end: cue.end,
  }));
  railItems.push({ index: cues.length, caption: '', section: 8, closing: true, start: cues.at(-1).end, end: N });
  const concat = ['ffconcat version 1.0'];
  const railLog = [];
  for (const [i, item] of railItems.entries()) {
    await railPage.evaluate((data) => window.renderRail(data), item);
    const measured = await railPage.evaluate(() => window.measureRail());
    if (measured.caption !== item.caption) throw new Error(`rail caption mismatch ${i}`);
    if (measured.width !== 440 || measured.height !== 990) throw new Error(`rail overflow ${i}: ${measured.width}x${measured.height}`);
    if (item.caption && (measured.capRect.left < 28 || measured.capRect.right > 412 || measured.capRect.top < 300 || measured.capRect.bottom > 670)) throw new Error(`caption outside rail safe area: ${item.caption} ${JSON.stringify(measured.capRect)}`);
    const name = `panels/${String(i).padStart(3, '0')}.png`;
    await railPage.screenshot({ path: join(renderDir, 'rail', name) });
    concat.push(`file ${name}`, `duration ${((item.end - item.start) / FPS).toFixed(2)}`);
    railLog.push({ ...item, png: name, words: item.caption ? item.caption.split(/\s+/).length : 0, capRect: measured.capRect });
  }
  concat.push(`file ${railItems.at(-1).index ? `panels/${String(railItems.length - 1).padStart(3, '0')}.png` : 'panels/000.png'}`);
  writeFileSync(join(renderDir, 'rail', 'captions.ffconcat'), concat.join('\n') + '\n');
  writeFileSync(join(renderDir, 'rail', 'rail-map.json'), JSON.stringify({ fps: FPS, frames: N, items: railLog }, null, 2) + '\n');
  await railPage.close();
  console.log(`rail: ${railLog.length} panels, maxWords=${Math.max(...railLog.map((r) => r.words))}`);

  // 3. Final visual compositing.
  const args = ['-y', '-v', 'error', '-i', takePath];
  const sourceFrames = segments[0].end;
  const panels = segments.slice(1);
  for (const segment of panels) args.push('-loop', '1', '-framerate', String(FPS), '-i', join(renderDir, 'panels', `${segment.id}.png`));
  const railInputIndex = 1 + panels.length;
  args.push('-f', 'concat', '-safe', '0', '-i', join(renderDir, 'rail', 'captions.ffconcat'));
  const audioInputIndex = railInputIndex + 1;
  args.push('-i', audioPath);
  const filters = [];
  filters.push(`[0:v]trim=start_frame=${t0Frame}:end_frame=${t0Frame + sourceFrames},settb=1/25,setpts=N,fps=${FPS},scale=1320:990,setsar=1,format=yuv420p[v0]`);
  panels.forEach((segment, index) => {
    filters.push(`[${index + 1}:v]trim=end_frame=${segment.end - segment.start},settb=1/25,setpts=N,fps=${FPS},scale=1320:990,setsar=1,format=yuv420p[v${index + 1}]`);
  });
  filters.push(`${Array.from({ length: panels.length + 1 }, (_, i) => `[v${i}]`).join('')}concat=n=${panels.length + 1}:v=1:a=0,trim=end_frame=${N},setpts=PTS-STARTPTS[visual]`);
  filters.push(`[${railInputIndex}:v]fps=${FPS},scale=440:990,setsar=1,format=yuv420p[rail]`);
  filters.push('[visual][rail]hstack=inputs=2:shortest=1,format=yuv420p[v]');
  args.push(
    '-filter_complex', filters.join(';'),
    '-map', '[v]', '-map', `${audioInputIndex}:a:0`,
    '-af', 'apad=pad_dur=0.8', '-t', (N / FPS).toFixed(3),
    '-r', String(FPS), '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '160k', '-ar', '48000',
    '-movflags', '+faststart',
    '-metadata', 'title=Intake Relay v2.0 plain-English walkthrough',
    '-metadata', 'comment=Curtis Clone narration. Synthetic local capture; separate online test and limits labelled. 1320x990 take plus 440x990 four-word caption rail.',
    finalVideo,
  );
  run('ffmpeg', args);

  // 4. Poster frame from the finished film.
  run('ffmpeg', ['-y', '-v', 'error', '-ss', '32.90', '-i', finalVideo, '-frames:v', '1', finalPoster]);
  const hash = createHash('sha256').update(readFileSync(finalVideo)).digest('hex');
  writeFileSync(join(renderDir, 'edl.json'), JSON.stringify({ fps: FPS, frames: N, t0Frame, sourceFrames, segments, videoSha256: hash }, null, 2) + '\n');
  console.log(JSON.stringify({ ok: true, video: 'docs/media/v2/demo.mp4', poster: 'docs/media/v2/demo-poster.png', frames: N, fps: FPS, duration: N / FPS, t0Frame, videoSha256: hash }));
} finally {
  await browser.close();
}
