#!/usr/bin/env node
// Generate the v2.0 narration with Curtis's approved ElevenLabs clone.
// The API key is read from the macOS Keychain in memory and never printed.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const outDir = resolve(root, '.test-tmp-walkthrough/eleven');
const audioPath = resolve(outDir, 'narration.mp3');
const finalAudioPath = resolve(root, 'docs/media/v2/demo-narration.mp3');
const alignmentPath = resolve(root, 'docs/evidence/v2/walkthrough-alignment.json');
const audioEvidencePath = resolve(root, 'docs/evidence/v2/walkthrough-audio.json');
const narrationPath = resolve(root, 'docs/media/v2/demo-narration.txt');
const voiceId = '3BmJa2CD7Ot7CF2vo1Zy';
const modelId = 'eleven_multilingual_v2';
const voiceSettings = { stability: 0.6, similarity_boost: 0.9, style: 0.0, use_speaker_boost: true, speed: 1.1 };

function key() {
  const value = execFileSync('security', ['find-generic-password', '-s', 'brain', '-a', 'elevenlabs', '-w'], { encoding: 'utf8' }).trim();
  if (!value) throw new Error('ElevenLabs credential is unavailable');
  return value;
}
async function api(path, apiKey, payload) {
  const response = await fetch(`https://api.elevenlabs.io/v1/${path}`, {
    method: payload === undefined ? 'GET' : 'POST',
    headers: { 'xi-api-key': apiKey, accept: 'application/json', ...(payload === undefined ? {} : { 'content-type': 'application/json' }) },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  if (!response.ok) {
    let status = 'request_failed';
    try { status = (await response.json())?.detail?.status ?? status; } catch { /* no structured status */ }
    throw new Error(`ElevenLabs HTTP ${response.status} ${String(status).slice(0, 80)}`);
  }
  return { body: await response.json(), cost: response.headers.get('character-cost'), requestId: response.headers.get('request-id') };
}
function duration(path) {
  return Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', path], { encoding: 'utf8' }).trim());
}

if (existsSync(alignmentPath) && !process.argv.includes('--force')) throw new Error('alignment already exists; pass --force only for an approved rerecord');
const text = readFileSync(narrationPath, 'utf8').trim().replace(/\s+/g, ' ');
if (text.length > 1400 || /[@]|https?:\/\//.test(text)) throw new Error('narration exceeds the single-request guards');
mkdirSync(outDir, { recursive: true });
const apiKey = key();
const voice = (await api(`voices/${voiceId}?with_settings=false`, apiKey)).body;
const before = (await api('user/subscription', apiKey)).body;
const fineTuning = voice?.fine_tuning?.state?.[modelId] ?? voice?.fine_tuning?.state ?? null;
if (voice?.voice_id !== voiceId || String(voice?.name ?? '').trim().toLowerCase() !== 'curtis clone') throw new Error('approved clone identity did not match');
if (voice?.category !== 'professional' || fineTuning !== 'fine_tuned') throw new Error('approved clone is not ready for the locked model');
const remainingBefore = Number(before.character_limit) - Number(before.character_count);
if (before.status !== 'active' || !(remainingBefore > Math.max(3000, text.length * 2))) throw new Error('account or credit guard failed');
if (before.can_extend_character_limit === true) throw new Error('overage extension is enabled; refusing to spend');
const sentAt = new Date().toISOString();
const generated = await api(`text-to-speech/${voiceId}/with-timestamps?output_format=mp3_44100_128`, apiKey, { text, model_id: modelId, voice_settings: voiceSettings });
const alignment = generated.body.alignment;
if (!alignment?.characters || alignment.characters.length !== alignment.character_start_times_seconds.length || alignment.characters.length !== alignment.character_end_times_seconds.length) throw new Error('ElevenLabs returned an invalid alignment');
if (alignment.characters.join('').trim() !== text) throw new Error('alignment text does not match the reviewed script');
const audio = Buffer.from(generated.body.audio_base64, 'base64');
writeFileSync(audioPath, audio);
writeFileSync(finalAudioPath, audio);
writeFileSync(alignmentPath, JSON.stringify({ text, voice_id: voiceId, model_id: modelId, alignment }, null, 2) + '\n');
const after = (await api('user/subscription', apiKey)).body;
const seconds = duration(audioPath);
const audioEvidence = {
  generatedAt: new Date().toISOString(),
  synthetic: true,
  provider: 'ElevenLabs',
  engine: `${modelId} with-timestamps`,
  voice: { name: voice.name, voice_id: voiceId, category: voice.category, owned: voice.is_owner !== false, model_state: fineTuning, accent: voice.labels?.accent ?? 'en-british' },
  settings: voiceSettings,
  gate: {
    checkedAt: sentAt,
    accountTier: before.tier,
    accountStatus: before.status,
    creditsBefore: Number(before.character_count),
    creditLimit: Number(before.character_limit),
    remainingBefore,
    remainingAfter: Number(after.character_limit) - Number(after.character_count),
    remainingAfterNote: `Immediate subscription read still returned ${Number(after.character_limit) - Number(after.character_count)}; ElevenLabs reported a character-cost header of ${generated.cost} for the request.`,
    overageExtensionEnabled: before.can_extend_character_limit === true,
    approvedVoiceMatch: true,
    approvedSettingsSource: 'approved Voice Clone Settings reference (locked values recorded above)',
  },
  request: { characters: text.length, characterCost: generated.cost, requestId: generated.requestId },
  file: { path: 'docs/media/v2/demo-narration.mp3', bytes: audio.length, sha256: createHash('sha256').update(audio).digest('hex'), durationSeconds: Number(seconds.toFixed(3)) },
  label: 'Curtis Clone narration generated fresh for v2.0 with the approved ElevenLabs clone. No v1.1.0 audio was reused.',
  alignment: { characters: alignment.characters.length, startSeconds: alignment.character_start_times_seconds[0], endSeconds: alignment.character_end_times_seconds.at(-1) },
};
writeFileSync(audioEvidencePath, JSON.stringify(audioEvidence, null, 2) + '\n');
console.log(JSON.stringify({ ok: true, voice: voice.name, durationSeconds: Number(seconds.toFixed(3)), characters: text.length, creditsBefore: before.character_count, remainingAfter: audioEvidence.gate.remainingAfter, audioSha256: audioEvidence.file.sha256, alignmentEnd: audioEvidence.alignment.endSeconds }, null, 2));
