#!/usr/bin/env node
// Render the deterministic 1920x1080 walkthrough from the fresh capture and
// the reviewed narration timeline. Pass --stills to inspect key frames only.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';

const root = resolve(import.meta.dirname, '..');
const args = new Set(process.argv.slice(2));
const stillsOnly = args.has('--stills');
const captures = resolve(root, '.test-tmp-walkthrough/captures');
const renderDir = resolve(root, '.test-tmp-walkthrough/render');
const cropsDir = join(renderDir, 'crops');
const stillsDir = join(renderDir, 'stills');
const templatePath = resolve(root, 'scripts/v2_walkthrough_storyboard.html.tpl');
const timeline = JSON.parse(readFileSync(resolve(root, '.test-tmp-walkthrough/audio/timeline.json'), 'utf8'));
const captions = JSON.parse(readFileSync(resolve(root, '.test-tmp-walkthrough/audio/captions.json'), 'utf8'));
const narration = resolve(root, '.test-tmp-walkthrough/audio/narration.wav');
const finalVideo = resolve(root, 'docs/media/v2/demo.mp4');
const finalPoster = resolve(root, 'docs/media/v2/demo-poster.png');
const FPS = 24;

function run(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, { encoding: 'utf8', ...options });
  if (result.status !== 0) throw new Error(`${command} failed: ${result.stderr || result.stdout}`);
  return result.stdout;
}

function dataUrl(path, mime) {
  return `data:${mime};base64,${readFileSync(path).toString('base64')}`;
}

function wrapCaption(text) {
  if (text.length <= 46) return text;
  const words = text.split(' ');
  let best = 1;
  let score = Infinity;
  for (let i = 1; i < words.length; i += 1) {
    const a = words.slice(0, i).join(' ');
    const b = words.slice(i).join(' ');
    const candidate = Math.max(a.length, b.length, Math.abs(a.length - b.length) * 0.35);
    if (candidate < score) { score = candidate; best = i; }
  }
  return `${words.slice(0, best).join(' ')}\n${words.slice(best).join(' ')}`;
}

const cropPlan = {
  formTop: ['02-form-filled.png', 680, 880, 1540, 980],
  formSend: ['02-form-filled.png', 680, 2010, 1540, 710],
  receipt: ['04-receipt-panel.png', 0, 0, 1472, 444],
  staffLogin: ['05-staff-login.png', 900, 350, 1100, 900],
  staffJobs: ['06-staff-jobs.png', 0, 0, 2880, 760],
  reviewFull: ['08-review-top.png', 0, 0, 2752, 894],
  reviewDraft: ['08-review-top.png', 1390, 0, 1362, 894],
  approveButton: ['09-approve-action.png', 0, 0, 520, 96],
  deliveryTop: ['12-delivery-accepted.png', 0, 0, 1356, 338],
  closedTop: ['13-closed-full.png', 0, 0, 2880, 1250],
};

rmSync(renderDir, { recursive: true, force: true });
mkdirSync(cropsDir, { recursive: true });
const images = {};
for (const [key, [file, x, y, w, h]] of Object.entries(cropPlan)) {
  const input = join(captures, file);
  if (!existsSync(input)) throw new Error(`missing capture ${file}; run scripts/capture_v2_walkthrough.mjs first`);
  const out = join(cropsDir, `${key}.png`);
  run('ffmpeg', ['-y', '-v', 'error', '-i', input, '-vf', `crop=${w}:${h}:${x}:${y}`, out]);
  images[key] = dataUrl(out, 'image/png');
}

const data = {
  duration: timeline.totalDuration,
  scenes: timeline.scenes,
  cues: captions.cues.map((cue) => ({ ...cue, display: wrapCaption(cue.text) })),
  images,
};

const template = readFileSync(templatePath, 'utf8');
const fonts = {
  fraunces: dataUrl(resolve(root, 'docs/media/fonts/fraunces.woff2'), 'font/woff2'),
  sans: dataUrl(resolve(root, 'docs/media/fonts/public-sans.woff2'), 'font/woff2'),
};
const html = template
  .replace('__FONT_FRAUNCES__', fonts.fraunces)
  .replace('__FONT_SANS__', fonts.sans)
  .replace('__WALKTHROUGH_DATA__', JSON.stringify(data).replace(/<\/script/gi, '<\\/script'));
const htmlPath = join(renderDir, 'storyboard.html');
writeFileSync(htmlPath, html);

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1, reducedMotion: 'reduce' });
const pageErrors = [];
page.on('pageerror', (error) => pageErrors.push(String(error)));
try {
  await page.goto('file://' + htmlPath);
  await page.waitForFunction(() => window.__ready === true, null, { timeout: 30_000 });
  if (pageErrors.length) throw new Error('storyboard page errors: ' + pageErrors.join('; '));

  const stillTimes = [1.0, 4.8, 7.5, 10.2, 13.2, 15.05, 16.7, 19.8, 22.8, 26.2, 28.5, 31.8, 33.9, 36.8, 40.6, 44.5, 48.0, 51.0, 54.2, 58.5, 63.5, 68.8, 73.2, 77.0];
  if (stillsOnly) {
    mkdirSync(stillsDir, { recursive: true });
    for (const t of stillTimes) {
      await page.evaluate((value) => window.renderAt(value), t);
      await page.screenshot({ path: join(stillsDir, `t-${t.toFixed(2).padStart(5, '0')}.png`) });
    }
    console.log(JSON.stringify({ ok: true, stills: stillTimes.length, directory: '.test-tmp-walkthrough/render/stills' }));
  } else {
    const totalFrames = Math.ceil(timeline.totalDuration * FPS);
    const ffmpeg = spawn('ffmpeg', [
      '-y', '-v', 'error',
      '-f', 'image2pipe', '-framerate', String(FPS), '-vcodec', 'png', '-i', '-',
      '-i', narration,
      '-map', '0:v:0', '-map', '1:a:0',
      '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-pix_fmt', 'yuv420p', '-r', String(FPS),
      '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2',
      '-movflags', '+faststart', '-shortest',
      '-metadata', 'title=Intake Relay v2.0 plain-English walkthrough',
      '-metadata', 'comment=Synthetic local capture; separate online test labelled in the film. Not a real customer outcome.',
      finalVideo,
    ], { cwd: root, stdio: ['pipe', 'inherit', 'pipe'] });
    let ffmpegError = '';
    ffmpeg.stderr.on('data', (chunk) => { ffmpegError += chunk; });
    const started = Date.now();
    for (let frame = 0; frame < totalFrames; frame += 1) {
      const t = frame / FPS;
      await page.evaluate((value) => window.renderAt(value), t);
      const buffer = await page.screenshot({ type: 'png' });
      if (!ffmpeg.stdin.write(buffer)) await once(ffmpeg.stdin, 'drain');
      if (frame % 144 === 0 || frame === totalFrames - 1) {
        const elapsed = ((Date.now() - started) / 1000).toFixed(0);
        console.log(`frame ${frame + 1}/${totalFrames} · t=${t.toFixed(2)}s · ${elapsed}s elapsed`);
      }
    }
    ffmpeg.stdin.end();
    const [code] = await once(ffmpeg, 'close');
    if (code !== 0) throw new Error(`ffmpeg failed (${code}): ${ffmpegError}`);
    await page.evaluate(() => window.renderAt(10.25));
    await page.screenshot({ path: finalPoster });
    const hash = createHash('sha256').update(readFileSync(finalVideo)).digest('hex');
    console.log(JSON.stringify({ ok: true, video: 'docs/media/v2/demo.mp4', poster: 'docs/media/v2/demo-poster.png', frames: totalFrames, fps: FPS, duration: timeline.totalDuration, sha256: hash }));
  }
} finally {
  await browser.close();
}
