#!/usr/bin/env node
// Serve docs/ locally and run Playwright + axe viewport checks on the new v2
// landing page and the archived v1.1.0 history page.
import AxeBuilder from '@axe-core/playwright';
import { createServer } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import { chromium } from 'playwright';

const root = resolve(import.meta.dirname, '..');
const docs = join(root, 'docs');
const mime = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.mp4': 'video/mp4', '.vtt': 'text/vtt; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8', '.woff2': 'font/woff2',
};
const server = createServer((req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    let relative = decodeURIComponent(url.pathname);
    if (relative === '/') relative = '/index.html';
    const path = resolve(docs, '.' + relative);
    if (path !== docs && !path.startsWith(docs + sep)) { res.writeHead(403); res.end(); return; }
    if (!existsSync(path) || !statSync(path).isFile()) { res.writeHead(404); res.end('not found'); return; }
    const type = mime[extname(path)] ?? 'application/octet-stream';
    const stat = statSync(path);
    const range = req.headers.range;
    if (range && path.endsWith('.mp4')) {
      const match = /^bytes=(\d+)-(\d*)$/.exec(range);
      if (!match) { res.writeHead(416); res.end(); return; }
      const start = Number(match[1]);
      const end = match[2] ? Math.min(Number(match[2]), stat.size - 1) : stat.size - 1;
      if (start > end) { res.writeHead(416); res.end(); return; }
      res.writeHead(206, { 'content-type': type, 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${stat.size}`, 'accept-ranges': 'bytes' });
      res.end(readFileSync(path).subarray(start, end + 1));
      return;
    }
    res.writeHead(200, { 'content-type': type, 'content-length': stat.size, 'accept-ranges': 'bytes' });
    res.end(readFileSync(path));
  } catch (error) {
    res.writeHead(500); res.end(String(error));
  }
});
await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
const address = server.address();
const base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
const browser = await chromium.launch();
const results = [];
let playback = null;
try {
  for (const viewport of [{ name: 'desktop', width: 1440, height: 1000 }, { name: 'mobile', width: 390, height: 844 }]) {
    for (const target of [{ path: '/', name: 'v2 landing' }, { path: '/v1.html', name: 'v1 history' }]) {
      const context = await browser.newContext({ viewport: { width: viewport.width, height: viewport.height } });
      const page = await context.newPage();
      await page.goto(base + target.path, { waitUntil: 'load' });
      await page.evaluate(() => document.fonts.ready);
      const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze();
      const layout = await page.evaluate(() => ({
        title: document.title,
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        videoSources: Array.from(document.querySelectorAll('video source')).map((node) => node.getAttribute('src')),
        videoPosters: Array.from(document.querySelectorAll('video')).map((node) => node.getAttribute('poster')),
        videoAutoplay: Array.from(document.querySelectorAll('video')).some((node) => node.autoplay),
        videoControls: Array.from(document.querySelectorAll('video')).every((node) => node.controls),
        historyLinks: Array.from(document.querySelectorAll('a[href="v1.html"], a[href="./"]')).map((node) => ({ href: node.getAttribute('href'), text: node.textContent.trim().replace(/\s+/g, ' ') })),
        banner: document.querySelector('aside')?.textContent.trim().replace(/\s+/g, ' ') ?? '',
        bodyText: document.body.innerText.replace(/\s+/g, ' '),
        brokenImages: Array.from(document.images).filter((img) => img.complete && img.naturalWidth === 0).map((img) => img.src),
      }));
      if (axe.violations.length) throw new Error(`${target.name} ${viewport.name}: axe violations ${JSON.stringify(axe.violations.map((v) => ({ id: v.id, nodes: v.nodes.map((n) => n.target) })))}`);
      if (layout.scrollWidth > layout.innerWidth + 1) throw new Error(`${target.name} ${viewport.name}: horizontal overflow ${layout.scrollWidth} > ${layout.innerWidth}`);
      if (layout.brokenImages.length) throw new Error(`${target.name} ${viewport.name}: broken images ${layout.brokenImages.join(', ')}`);
      if (target.path === '/') {
        if (layout.videoSources.join() !== 'media/v2/demo.mp4') throw new Error('v2 landing does not embed the v2 MP4 only');
        if (layout.videoPosters.join() !== 'media/v2/demo-poster.png') throw new Error('v2 landing poster is wrong');
        if (layout.videoAutoplay || !layout.videoControls) throw new Error('v2 video controls/autoplay policy is wrong');
        if (!layout.bodyText.includes('No permanent public website')) throw new Error('public website limit missing');
        if (!layout.bodyText.includes('No live test of an unclear reply outcome was run')) throw new Error('no-live-test limit missing');
        if (!layout.historyLinks.some((link) => link.href === 'v1.html' && /v1\.1\.0/i.test(link.text))) throw new Error('v1 history link missing');
        if (viewport.name === 'desktop') {
          playback = await page.evaluate(async () => {
            const video = document.querySelector('video');
            video.muted = true;
            await video.play();
            await new Promise((resolveWait) => setTimeout(resolveWait, 1200));
            const advancedTo = video.currentTime;
            video.pause();
            return { advancedTo, duration: video.duration, videoWidth: video.videoWidth, videoHeight: video.videoHeight, readyState: video.readyState };
          });
          if (!(playback.advancedTo > 0.5) || playback.videoWidth !== 1920 || playback.videoHeight !== 1080) throw new Error(`v2 video did not play correctly: ${JSON.stringify(playback)}`);
        }
      } else {
        if (layout.videoSources.join() !== 'media/demo.mp4') throw new Error('v1 history page lost the v1 film');
        if (!/not evidence for v2/i.test(layout.banner)) throw new Error('v1 history page not clearly labelled');
        if (!layout.historyLinks.some((link) => link.href === './')) throw new Error('v1 history page missing link back to v2');
      }
      results.push({ page: target.name, viewport: viewport.name, axeViolations: 0, horizontalOverflow: false, brokenImages: 0, title: layout.title });
      await context.close();
    }
  }
  // Range request confirms the video URL serves playable bytes from the static site.
  const probe = await fetch(base + '/media/v2/demo.mp4', { headers: { range: 'bytes=0-1023' } });
  if (probe.status !== 206 || (await probe.arrayBuffer()).byteLength !== 1024) throw new Error('v2 MP4 range request failed');
  console.log(JSON.stringify({ ok: true, checks: results, playback, videoRangeStatus: probe.status, videoContentType: probe.headers.get('content-type') }, null, 2));
} finally {
  await browser.close();
  await new Promise((resolveClose) => server.close(resolveClose));
}
