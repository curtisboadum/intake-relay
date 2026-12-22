#!/usr/bin/env node
// Build caption cues from the reviewed narration and per-scene Whisper word
// times. Every scripted word is aligned to the audio it was spoken from.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const timeline = JSON.parse(readFileSync(resolve(root, '.test-tmp-walkthrough/audio/timeline.json'), 'utf8'));
const whisperDir = resolve(root, '.test-tmp-walkthrough/audio/whisper-scenes');
const outputJson = resolve(root, '.test-tmp-walkthrough/audio/captions.json');
const vttPath = resolve(root, 'docs/media/v2/demo.vtt');
const transcriptPath = resolve(root, 'docs/media/v2/demo-transcript.txt');

const cueTexts = {
  problem: [
    'An enquiry comes in, and the customer hears nothing.',
    'A regular customer is treated like a stranger.',
    'Or two people pick up the same job.',
  ],
  outcome: ['Intake Relay version two changes that.'],
  customer: [
    'The customer fills in the form once.',
    'They send it, and the screen gives them a reference they can quote.',
  ],
  team: [
    'Only the team can open the staff inbox.',
    "Inside is one job, with the customer's message and a prepared reply.",
    'A member of staff checks that reply, then approves the exact wording.',
  ],
  record: [
    'Here, the reply is saved locally for testing.',
    'No email goes to a customer.',
    'Once that record is saved, the team can close the job.',
  ],
  repeat: [
    'An immediate resend returns the same reference and no second job.',
    'A repeat customer can still ask for something new.',
  ],
  'online-test': [
    'The separate online test went further.',
    'One made-up message was sent through Gmail to a throwaway test inbox,',
    'using a temporary secure web address.',
    'It was not a permanent public website, a real customer, or a paid provider.',
  ],
  limit: [
    "If a reply's outcome is unclear, the job is held for a person and not sent again automatically.",
    'That safety was tested locally, not in a live run.',
  ],
  close: [
    'One request. One job. One approved reply.',
    'A clear record of what happened.',
  ],
};

function normalizeWord(text, extra = {}) {
  let value = text.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (extra[value]) value = extra[value];
  return value;
}

function levenshtein(a, b) {
  const previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    let diagonal = previous[0];
    previous[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const saved = previous[j];
      previous[j] = Math.min(previous[j] + 1, previous[j - 1] + 1, diagonal + (a[i - 1] === b[j - 1] ? 0 : 1));
      diagonal = saved;
    }
  }
  return previous[b.length];
}

function alignWords(scriptWords, spokenWords, extraNumbers) {
  const a = scriptWords.map((word) => normalizeWord(word, extraNumbers));
  const b = spokenWords.map((word) => normalizeWord(word.word, extraNumbers));
  const n = a.length;
  const m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(Infinity));
  const back = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(''));
  dp[0][0] = 0;
  for (let i = 0; i <= n; i += 1) {
    for (let j = 0; j <= m; j += 1) {
      if (i < n && dp[i][j] + 1.1 < dp[i + 1][j]) { dp[i + 1][j] = dp[i][j] + 1.1; back[i + 1][j] = 'gapScript'; }
      if (j < m && dp[i][j] + 1.1 < dp[i][j + 1]) { dp[i][j + 1] = dp[i][j] + 1.1; back[i][j + 1] = 'gapWhisper'; }
      if (i < n && j < m) {
        const distance = levenshtein(a[i], b[j]);
        const allowed = distance <= Math.max(1, Math.floor(Math.max(a[i].length, b[j].length) / 3));
        const cost = distance === 0 ? 0 : (allowed ? 0.25 + distance * 0.2 : 2.5 + distance);
        if (dp[i][j] + cost < dp[i + 1][j + 1]) { dp[i + 1][j + 1] = dp[i][j] + cost; back[i + 1][j + 1] = 'match'; }
      }
    }
  }
  const mapping = new Array(n).fill(null);
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    const step = back[i][j];
    if (step === 'match') { mapping[i - 1] = j - 1; i -= 1; j -= 1; }
    else if (step === 'gapScript') { i -= 1; }
    else if (step === 'gapWhisper') { j -= 1; }
    else throw new Error(`alignment failed at ${i},${j}`);
  }
  // An unmatched script token is rare; give it the midpoint between neighbours.
  for (i = 0; i < n; i += 1) {
    if (mapping[i] !== null) continue;
    const next = mapping.slice(i + 1).find((value) => value !== null);
    const previous = mapping.slice(0, i).reverse().find((value) => value !== null);
    const start = previous !== undefined ? spokenWords[previous].end : 0;
    const end = next !== undefined ? spokenWords[next].start : spokenWords.at(-1).end;
    mapping[i] = { synthetic: true, start: Math.min(start, end), end: Math.max(start, end) };
  }
  return mapping.map((entry, index) => {
    if (typeof entry === 'number') {
      return { start: spokenWords[entry].start, end: spokenWords[entry].end, matched: normalizeWord(scriptWords[index], extraNumbers) === normalizeWord(spokenWords[entry].word, extraNumbers) };
    }
    return { ...entry, matched: false };
  });
}

const extraNumbers = { two: '2', one: '1' };
const cues = [];
let cueNumber = 0;
let transcriptLines = ['Intake Relay v2.0 plain-English walkthrough: transcript', '', 'Synthetic local test and separately labelled online test. Narrated with a neutral local synthetic voice.', ''];

for (const scene of timeline.scenes) {
  const words = scene.text.trim().split(/\s+/);
  const provided = cueTexts[scene.id];
  if (!provided) throw new Error(`missing cue texts for scene ${scene.id}`);
  const joined = provided.join(' ').replace(/\s+/g, ' ').trim();
  if (joined !== scene.text.trim()) throw new Error(`cue text does not exactly cover scene ${scene.id}`);
  const whisper = JSON.parse(readFileSync(resolve(whisperDir, `${scene.id}.json`), 'utf8'));
  const spokenWords = whisper.segments.flatMap((segment) => segment.words ?? []);
  if (!spokenWords.length) throw new Error(`no Whisper words for ${scene.id}`);
  const mapped = alignWords(words, spokenWords, extraNumbers);
  let cursor = 0;
  const sceneCues = [];
  for (const text of provided) {
    const count = text.trim().split(/\s+/).length;
    const slice = mapped.slice(cursor, cursor + count);
    if (slice.length !== count) throw new Error(`cue word count mismatch in ${scene.id}`);
    const start = Math.max(0, scene.speechStart + slice[0].start - 0.08);
    let end = Math.min(timeline.totalDuration, scene.speechStart + slice.at(-1).end + 0.14);
    sceneCues.push({ sceneId: scene.id, text, start, end, words: count, matchedWords: slice.filter((word) => word.matched).length });
    cursor += count;
  }
  for (let k = 0; k < sceneCues.length - 1; k += 1) {
    if (sceneCues[k].end > sceneCues[k + 1].start - 0.05) sceneCues[k].end = Math.max(sceneCues[k].start + 0.6, sceneCues[k + 1].start - 0.05);
  }
  const sceneLimit = scene.sceneEnd - 0.05;
  if (sceneCues.length && sceneCues.at(-1).end > sceneLimit) sceneCues.at(-1).end = sceneLimit;
  for (const cue of sceneCues) {
    cueNumber += 1;
    cues.push({ index: cueNumber, ...cue, start: Number(cue.start.toFixed(3)), end: Number(cue.end.toFixed(3)) });
  }
  transcriptLines.push(`[${formatClock(sceneCues[0].start)}] ${scene.text}`);
  transcriptLines.push('');
}

function formatClock(seconds) {
  const minutes = Math.floor(seconds / 60);
  const rest = seconds - minutes * 60;
  return `${String(minutes).padStart(2, '0')}:${rest.toFixed(1).padStart(4, '0')}`;
}

function vttTime(seconds) {
  const milliseconds = Math.round(seconds * 1000);
  const hours = Math.floor(milliseconds / 3_600_000);
  const minutes = Math.floor((milliseconds % 3_600_000) / 60_000);
  const secs = Math.floor((milliseconds % 60_000) / 1000);
  const millis = milliseconds % 1000;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(millis).padStart(3, '0')}`;
}

function wrapCaption(text) {
  const words = text.split(' ');
  if (text.length <= 46) return text;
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

const vtt = ['WEBVTT', '', 'NOTE Burned-in captions are present in demo.mp4; this file is the accessible text track.', ''];
for (const cue of cues) {
  vtt.push(String(cue.index), `${vttTime(cue.start)} --> ${vttTime(cue.end)}`, wrapCaption(cue.text), '');
}
writeFileSync(outputJson, JSON.stringify({ totalDuration: timeline.totalDuration, cues }, null, 2) + '\n');
writeFileSync(vttPath, vtt.join('\n'));
writeFileSync(transcriptPath, transcriptLines.join('\n').trimEnd() + '\n');
const matched = cues.reduce((sum, cue) => sum + cue.matchedWords, 0);
const totalWords = cues.reduce((sum, cue) => sum + cue.words, 0);
console.log(JSON.stringify({ cues: cues.length, totalDuration: timeline.totalDuration, words: totalWords, matchedWords: matched, first: cues[0], last: cues.at(-1) }, null, 2));
