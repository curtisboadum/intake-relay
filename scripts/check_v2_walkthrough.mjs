#!/usr/bin/env node
// Objective checks for the Codex-method v2.0 walkthrough: 1320x990 take plus
// 440x990 rail, four-word captions timed to ElevenLabs alignment, Curtis Clone.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const video = resolve(root, 'docs/media/v2/demo.mp4');
const poster = resolve(root, 'docs/media/v2/demo-poster.png');
const vttPath = resolve(root, 'docs/media/v2/demo.vtt');
const transcriptPath = resolve(root, 'docs/media/v2/demo-transcript.txt');
const narrationPath = resolve(root, 'docs/media/v2/demo-narration.txt');
const groupedPath = resolve(root, 'docs/media/v2/demo-grouped.txt');
const captionsPath = resolve(root, 'docs/media/v2/demo-captions.json');
const audioPath = resolve(root, 'docs/media/v2/demo-narration.mp3');
const audioEvidencePath = resolve(root, 'docs/evidence/v2/walkthrough-audio.json');
const alignmentPath = resolve(root, 'docs/evidence/v2/walkthrough-alignment.json');
const runPath = resolve(root, 'docs/evidence/v2/walkthrough-run.json');
const scratch = mkdtempSync(join(tmpdir(), 'intake-relay-video-check-'));

function run(command, args, options = {}) {
  return spawnSync(command, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options });
}
function requireOk(result, label) {
  if (result.status !== 0) throw new Error(`${label} failed: ${result.stderr || result.stdout}`);
  return result;
}
function sha256(path) { return createHash('sha256').update(readFileSync(path)).digest('hex'); }
function words(text) { return text.trim().split(/\s+/).filter(Boolean); }
function normalize(text) { return text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(); }
function vttSeconds(value) { const [h, m, rest] = value.split(':'); return Number(h) * 3600 + Number(m) * 60 + Number(rest); }
function pngSize(path) {
  const bytes = readFileSync(path);
  if (bytes.subarray(1, 4).toString('ascii') !== 'PNG') throw new Error(`${path} is not a PNG`);
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}
function parseVtt(text) {
  const cues = [];
  for (const block of text.replace(/\r/g, '').split(/\n{2,}/)) {
    const lines = block.split('\n');
    const timingIndex = lines.findIndex((line) => line.includes('-->'));
    if (timingIndex < 0) continue;
    const [startText, endText] = lines[timingIndex].split('-->').map((part) => part.trim().split(' ')[0]);
    cues.push({ start: vttSeconds(startText), end: vttSeconds(endText), text: lines.slice(timingIndex + 1).join(' ').replace(/\s+/g, ' ').trim() });
  }
  return cues;
}
function check(condition, message) { if (!condition) throw new Error(`FAIL: ${message}`); }

try {
  for (const path of [video, poster, vttPath, transcriptPath, narrationPath, groupedPath, captionsPath, audioPath, audioEvidencePath, alignmentPath, runPath]) {
    check(existsSync(path), `missing ${path}`);
  }
  const probe = JSON.parse(requireOk(run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration,size,bit_rate:stream=index,codec_type,codec_name,profile,width,height,pix_fmt,r_frame_rate,nb_frames,sample_rate,channels,channel_layout,bit_rate', '-of', 'json', video]), 'ffprobe').stdout);
  const v = probe.streams.find((stream) => stream.codec_type === 'video');
  const a = probe.streams.find((stream) => stream.codec_type === 'audio');
  const duration = Number(probe.format.duration);
  check(duration >= 60 && duration <= 90, `duration ${duration}s outside 60-90s`);
  check(v?.codec_name === 'h264' && v?.width === 1760 && v?.height === 990 && v?.pix_fmt === 'yuv420p', 'video is not 1760x990 H.264 yuv420p');
  check(v?.r_frame_rate === '25/1', `unexpected frame rate ${v?.r_frame_rate}`);
  check(a?.codec_name === 'aac' && Number(a?.sample_rate) === 48000 && Number(a?.channels) === 1, 'audio is not AAC 48 kHz mono');
  const latin = readFileSync(video).toString('latin1');
  check(latin.indexOf('moov') > 0 && latin.indexOf('moov') < latin.indexOf('mdat'), 'moov atom is not before mdat (faststart)');
  const posterSize = pngSize(poster);
  check(posterSize.width === 1760 && posterSize.height === 990, `poster is ${posterSize.width}x${posterSize.height}`);

  const decodeA = join(scratch, 'a.md5');
  const decodeB = join(scratch, 'b.md5');
  requireOk(run('ffmpeg', ['-y', '-v', 'error', '-i', video, '-map', '0:v:0', '-f', 'framemd5', decodeA]), 'decode pass 1');
  requireOk(run('ffmpeg', ['-y', '-v', 'error', '-i', video, '-map', '0:v:0', '-f', 'framemd5', decodeB]), 'decode pass 2');
  const hashA = readFileSync(decodeA, 'utf8');
  const hashB = readFileSync(decodeB, 'utf8');
  check(hashA === hashB, 'two full video decodes produced different frame hashes');
  const decodedFrames = hashA.split('\n').filter((line) => line && !line.startsWith('#')).length;
  check(decodedFrames === Number(v.nb_frames), `decoded ${decodedFrames} frames, container reports ${v.nb_frames}`);
  requireOk(run('ffmpeg', ['-v', 'error', '-i', video, '-f', 'null', '-']), 'full audio/video decode');

  const loudResult = run('ffmpeg', ['-hide_banner', '-i', video, '-af', 'loudnorm=print_format=json', '-f', 'null', '-']);
  const loudMatch = loudResult.stderr.match(/\{[\s\S]*?"input_i"[\s\S]*?\}/);
  check(Boolean(loudMatch), 'could not read loudness report');
  const loudness = JSON.parse(loudMatch[0]);
  check(Number(loudness.input_tp) <= -1.0, `true peak ${loudness.input_tp} dBTP is too close to clipping`);

  const vtt = readFileSync(vttPath, 'utf8');
  const cues = parseVtt(vtt);
  check(cues.length === 74, `expected 74 caption cues, found ${cues.length}`);
  let previousEnd = 0;
  for (const [index, cue] of cues.entries()) {
    check(words(cue.text).length <= 4, `cue ${index + 1} exceeds four words: ${cue.text}`);
    check(cue.start >= previousEnd - 0.001, `cue ${index + 1} overlaps the previous cue`);
    check(cue.start >= 0 && cue.end <= duration && cue.end > cue.start, `cue ${index + 1} timing is outside the film`);
    previousEnd = cue.end;
  }
  const captionWords = words(cues.map((cue) => cue.text).join(' '));
  const narrationWords = words(readFileSync(narrationPath, 'utf8'));
  check(captionWords.length === 215 && narrationWords.length === 215, `word count caption=${captionWords.length} narration=${narrationWords.length}`);
  check(normalize(captionWords.join(' ')) === normalize(narrationWords.join(' ')), 'caption text does not match narration text');
  const grouped = readFileSync(groupedPath, 'utf8').trim().split('\n').flatMap((line) => line.split('|'));
  check(grouped.length === cues.length && grouped.every((part, index) => part === cues[index].text), 'VTT cues do not match the reviewed grouping');
  const map = JSON.parse(readFileSync(captionsPath, 'utf8'));
  check(map.fps === 25 && map.length === 2072 && map.cues.length === 74, 'caption map does not match the 25 fps / 2072-frame film');
  check(map.cues.every((cue, index) => cue.caption === cues[index].text && Math.abs(cue.start / 25 - cues[index].start) < 0.002 && Math.abs(cue.end / 25 - cues[index].end) < 0.002), 'caption map and VTT disagree');
  check(map.cues.every((cue) => cue.words <= 4), 'caption map contains a cue over four words');
  check(Math.min(...map.cues.map((cue) => cue.end - cue.start)) / 25 >= 0.72, 'caption below minimum readable duration');

  const audioEvidence = JSON.parse(readFileSync(audioEvidencePath, 'utf8'));
  check(audioEvidence.provider === 'ElevenLabs' && audioEvidence.voice?.name === 'Curtis Clone' && audioEvidence.voice?.voice_id === '3BmJa2CD7Ot7CF2vo1Zy', 'ElevenLabs Curtis Clone evidence is wrong');
  check(audioEvidence.engine === 'eleven_multilingual_v2 with-timestamps', 'wrong ElevenLabs model');
  check(audioEvidence.settings?.stability === 0.6 && audioEvidence.settings?.similarity_boost === 0.9 && audioEvidence.settings?.style === 0 && audioEvidence.settings?.speed === 1.1 && audioEvidence.settings?.use_speaker_boost === true, 'approved clone settings drifted');
  check(audioEvidence.gate?.approvedVoiceMatch === true && audioEvidence.gate?.remainingBefore > 3000 && audioEvidence.gate?.overageExtensionEnabled === false, 'voice/credit gate evidence failed');
  check(audioEvidence.file?.sha256 === sha256(audioPath), 'narration MP3 hash does not match evidence');
  const aligned = JSON.parse(readFileSync(alignmentPath, 'utf8'));
  check(aligned.voice_id === '3BmJa2CD7Ot7CF2vo1Zy' && aligned.model_id === 'eleven_multilingual_v2', 'alignment source mismatch');
  check(aligned.text === alignmentText(aligned), 'alignment text mismatch');
  check(aligned.alignment.characters.join('') === aligned.text, 'alignment character array mismatch');
  function alignmentText(value) { return value.alignment.characters.join(''); }

  const runData = JSON.parse(readFileSync(runPath, 'utf8'));
  check(runData.synthetic === true && runData.liveEmail === false && runData.mode === 'local-capture', 'capture evidence scope is wrong');
  check(runData.replay?.sameReference?.matchedOriginal === true && runData.replay?.countsAfterReplay?.jobs === 1 && runData.replay?.countsAfterReplay?.deliveries === 1, 'resend did not return the original reference with one job');
  check(runData.repeatNewRequest?.separateFromOriginal === true && runData.repeatNewRequest?.jobStatus === 'awaiting_review', 'repeat customer new request evidence failed');
  check(runData.repeatNewRequest?.countsAfterNewRequest?.jobs === 2 && runData.repeatNewRequest?.countsAfterNewRequest?.deliveries === 1, 'repeat customer new job counts failed');
  check(runData.persisted?.deliveryState === 'accepted' && runData.auditActions?.includes('job.closed'), 'original job closure evidence failed');

  const v1Hash = existsSync(resolve(root, 'docs/media/demo.mp4')) ? sha256(resolve(root, 'docs/media/demo.mp4')) : null;
  const report = {
    ok: true,
    durationSeconds: duration,
    sizeBytes: Number(probe.format.size),
    sizeMB: Number((Number(probe.format.size) / 1024 / 1024).toFixed(2)),
    video: { codec: v.codec_name, profile: v.profile, width: v.width, height: v.height, pixelFormat: v.pix_fmt, fps: v.r_frame_rate, frames: decodedFrames, bitrate: Number(v.bit_rate) },
    audio: { codec: a.codec_name, sampleRate: Number(a.sample_rate), channels: Number(a.channels), bitrate: Number(a.bit_rate), integratedLoudnessLUFS: Number(loudness.input_i), truePeakDBTP: Number(loudness.input_tp), loudnessRangeLU: Number(loudness.input_lra) },
    decodes: { passes: 2, frameHashSetsIdentical: true, decodedFrames, fullNullDecodeErrors: 0 },
    faststart: true,
    captions: { cues: cues.length, words: captionWords.length, maxWords: Math.max(...cues.map((cue) => words(cue.text).length)), minDurationSeconds: Number((Math.min(...map.cues.map((cue) => cue.end - cue.start)) / 25).toFixed(2)), firstStart: cues[0].start, lastEnd: cues.at(-1).end, monotonic: true },
    poster: { ...posterSize, bytes: readFileSync(poster).length, sha256: sha256(poster) },
    videoSha256: sha256(video),
    vttSha256: sha256(vttPath),
    transcriptSha256: sha256(transcriptPath),
    audioSha256: sha256(audioPath),
    v1FilmHashDifferent: v1Hash !== null && v1Hash !== sha256(video),
    voice: { provider: audioEvidence.provider, voice: audioEvidence.voice.name, voiceId: audioEvidence.voice.voice_id, model: audioEvidence.engine, remainingAfter: audioEvidence.gate.remainingAfter },
    capture: { reference: runData.reference, resendReference: runData.replay.sameReference.returnedReference, newRequestReference: runData.repeatNewRequest.requestReference, countsAfterReplay: runData.replay.countsAfterReplay, countsAfterNewRequest: runData.repeatNewRequest.countsAfterNewRequest, measuredMs: runData.measuredMs, synthetic: true, liveEmail: false },
  };
  console.log(JSON.stringify(report, null, 2));
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
