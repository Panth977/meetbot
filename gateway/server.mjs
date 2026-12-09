// MeetBot gateway: the bot service. Four verbs over self-hosted Attendee (the meeting-bot engine):
//   join       POST /api/join {url}                     send a bot into a Meet / Teams / Zoom call
//   subscribe  WS   /api/calls/:id/subscribe?events=…   live events + audio (and send audio back)
//   emit       POST /api/calls/:id/emit {type,…}        speak / play audio / image / video / screen share
//   msg        POST /api/calls/:id/msg {text}           post in the meeting chat
// Everything a call produces is archived under ARCHIVE_DIR/<date>-<call id>/ as it happens:
//   call.json, events.jsonl, chat.jsonl, participants.json, audio/<participant>/<ms>.wav + utterances.jsonl,
//   recording.mp4 (when the call ends). The transcriber reads that folder.
// Mounted at /calls behind the edge router (prefix stripped). MCP: POST /mcp.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { WebSocketServer } from 'ws';
import { authed, checkLogin, sessionCookie, json, readJson, readBody, loginPage, handleMcp, pcmToWav } from './kit.mjs';
import { calendar } from './calendar.mjs';
import { rooms } from './rooms.mjs';
import { trimRecording, eventsOf } from './trim.mjs';

const run = promisify(execFile);
const PORT = Number(process.env.PORT || 8080);
const ATTENDEE = process.env.ATTENDEE_URL || 'http://app:8000/api/v1';
const API_KEY = process.env.ATTENDEE_API_KEY;
const ARCHIVE = process.env.ARCHIVE_DIR || '/archive';
const SELF = process.env.SELF_URL || 'http://gateway:8080';
const PUBLIC = (process.env.PUBLIC_BASE || '') + '/meeting';
const INGEST_KEY = process.env.INGEST_KEY || crypto.randomBytes(16).toString('hex');
const BOT_NAME = process.env.BOT_NAME || 'Notetaker';
const SARVAM = process.env.SARVAM_API_KEY;
const VERSION = '0.1.0';

// ── state ─────────────────────────────────────────────────────────────────────────────────────────
fs.mkdirSync(path.dirname(process.env.DB_PATH || '/state/gateway.db'), { recursive: true });
const db = new DatabaseSync(process.env.DB_PATH || '/state/gateway.db');
db.exec(`CREATE TABLE IF NOT EXISTS calls (
  id TEXT PRIMARY KEY, bot_id TEXT, url TEXT, platform TEXT, bot_name TEXT, state TEXT,
  created_at INTEGER, joined_at INTEGER, ended_at INTEGER, dir TEXT, error TEXT, options TEXT)`);
for (const col of ['title TEXT', 'calendar_event_id TEXT', 'recording_start_ms INTEGER']) { try { db.exec(`ALTER TABLE calls ADD COLUMN ${col}`); } catch {} }
const q = {
  insert: db.prepare('INSERT INTO calls (id,bot_id,url,platform,bot_name,state,created_at,dir,options) VALUES (?,?,?,?,?,?,?,?,?)'),
  get: db.prepare('SELECT * FROM calls WHERE id = ?'),
  byBot: db.prepare('SELECT * FROM calls WHERE bot_id = ?'),
  list: db.prepare('SELECT * FROM calls ORDER BY created_at DESC LIMIT ?'),
  state: db.prepare('UPDATE calls SET state = ? WHERE id = ?'),
  joined: db.prepare('UPDATE calls SET joined_at = COALESCE(joined_at, ?) WHERE id = ?'),
  ended: db.prepare('UPDATE calls SET ended_at = COALESCE(ended_at, ?) WHERE id = ?'),
  error: db.prepare('UPDATE calls SET error = ? WHERE id = ?'),
  botId: db.prepare('UPDATE calls SET bot_id = ? WHERE id = ?'),
};
const ENDED = new Set(['ended', 'fatal_error', 'data_deleted']);

// ── Attendee client ───────────────────────────────────────────────────────────────────────────────
async function attendee(method, p, body) {
  const r = await fetch(ATTENDEE + p, {
    method, headers: { Authorization: `Token ${API_KEY}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const t = await r.text();
  let d; try { d = JSON.parse(t); } catch { d = t; }
  if (!r.ok) throw Object.assign(new Error(`attendee ${method} ${p} → ${r.status}: ${typeof d === 'string' ? d.slice(0, 300) : JSON.stringify(d)}`), { code: r.status >= 500 ? 502 : 400 });
  return d;
}

function platformOf(url) {
  if (/meet\.google\.com/.test(url)) return 'google_meet';
  if (/teams\.(microsoft|live)\.com|teams\.cloud\.microsoft/.test(url)) return 'teams';
  if (/zoom\.(us|com)\//.test(url)) return 'zoom';
  if (/webex\.com/.test(url)) return 'webex';
  return 'unknown';
}

// ── archive ───────────────────────────────────────────────────────────────────────────────────────
const callDir = (c) => path.join(ARCHIVE, c.dir);
const append = (c, file, obj) => fs.appendFileSync(path.join(callDir(c), file), JSON.stringify(obj) + '\n');
function writeJson(c, file, obj) {
  const f = path.join(callDir(c), file);
  fs.writeFileSync(f + '.tmp', JSON.stringify(obj, null, 2)); fs.renameSync(f + '.tmp', f);
}
function readJsonFile(c, file, dflt) { try { return JSON.parse(fs.readFileSync(path.join(callDir(c), file), 'utf8')); } catch { return dflt; } }
function saveMeta(c) { writeJson(c, 'call.json', { ...publicCall(c), participants: undefined }); }

const participants = new Map(); // callId -> { uuid: {name, is_host, joined_at, left_at} }
function people(id) {
  if (!participants.has(id)) { const c = q.get.get(id); participants.set(id, c ? readJsonFile(c, 'participants.json', {}) : {}); }
  return participants.get(id);
}

function publicCall(c) {
  if (!c) return null;
  return {
    id: c.id, url: c.url, platform: c.platform, bot_name: c.bot_name, state: c.state, bot_id: c.bot_id, title: c.title || null,
    calendar_event_id: c.calendar_event_id || null, recording_start_ms: c.recording_start_ms || null, created_at: c.created_at, joined_at: c.joined_at, ended_at: c.ended_at, error: c.error, folder: c.dir,
    participants: people(c.id), live: c.platform === 'room' ? c.state === 'joined_recording' : hubs.has(c.id) && !!hubs.get(c.id).mixed,
    ...(c.platform === 'room' ? { room_id: c.room_id || null, started_by: c.started_by || null } : {}),
  };
}

// ── live hub per call: subscribers, the mixed-audio socket (for talking back), utterance segmenters ──
const hubs = new Map();
function hub(id) {
  if (!hubs.has(id)) hubs.set(id, { subs: new Set(), mixed: null, seg: new Map() });
  return hubs.get(id);
}
const globalSubs = new Set();

function publish(id, type, data) {
  const ev = { type, call_id: id, at: Date.now(), ...data };
  const s = JSON.stringify(ev);
  const h = hubs.get(id);
  for (const set of [h?.subs, globalSubs]) {
    if (!set) continue;
    for (const ws of set) if (ws.readyState === 1 && wants(ws, type)) ws.send(s);
  }
}
const wants = (ws, type) => ws.events.has('*') || ws.events.has(type) || ws.events.has(type.split('.')[0]);

// Utterances: cut each participant's audio stream at pauses, so the transcriber gets one file per
// spoken sentence with a known speaker. 16-bit mono PCM at 16 kHz.
const RATE = 16000, SIL_MS = 700, MAX_MS = 25000, MIN_MS = 400, RMS_ON = 350;
function rms(buf) {
  let s = 0; const n = buf.length >> 1;
  for (let i = 0; i < n; i++) { const v = buf.readInt16LE(i * 2); s += v * v; }
  return n ? Math.sqrt(s / n) : 0;
}
function feed(c, uuid, pcm, ts) {
  const h = hub(c.id);
  let st = h.seg.get(uuid);
  const loud = rms(pcm) > RMS_ON;
  const now = ts || Date.now();
  if (!st) { st = { parts: [], bytes: 0, start: 0, lastLoud: 0, open: false }; h.seg.set(uuid, st); }
  if (!st.open && !loud) return;
  if (!st.open) { st.open = true; st.start = now; st.parts = []; st.bytes = 0; }
  st.parts.push(pcm); st.bytes += pcm.length;
  if (loud) st.lastLoud = now;
  const durMs = (st.bytes / 2 / RATE) * 1000;
  if (now - st.lastLoud > SIL_MS || durMs > MAX_MS) closeUtt(c, uuid, st);
}
function closeUtt(c, uuid, st) {
  if (!st.open) return;
  st.open = false;
  const pcm = Buffer.concat(st.parts); st.parts = []; st.bytes = 0;
  const ms = (pcm.length / 2 / RATE) * 1000;
  if (ms < MIN_MS) return;
  const rel = path.join('audio', safe(uuid), `${st.start}.wav`);
  fs.mkdirSync(path.join(callDir(c), path.dirname(rel)), { recursive: true });
  fs.writeFileSync(path.join(callDir(c), rel), pcmToWav(pcm, RATE));
  const p = people(c.id)[uuid] || {};
  const u = { participant_uuid: uuid, name: p.name || null, start_ms: st.start, end_ms: Math.round(st.start + ms), file: rel };
  append(c, 'utterances.jsonl', u);
  publish(c.id, 'utterance', u);
}
const safe = (s) => String(s).replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 80);
// Close open utterances when a participant goes quiet and no more audio arrives.
setInterval(() => {
  const now = Date.now();
  for (const [id, h] of hubs) {
    const c = q.get.get(id); if (!c) continue;
    for (const [uuid, st] of h.seg) if (st.open && now - st.lastLoud > SIL_MS + 800) closeUtt(c, uuid, st);
  }
}, 500).unref();

// ── join ──────────────────────────────────────────────────────────────────────────────────────────
async function join({ url, name, view, video, record = true, share = false, title, calendar_event_id }) {
  if (!url || !/^https?:\/\//.test(url)) throw Object.assign(new Error('url is required (the meeting link)'), { code: 400 });
  const id = 'call_' + crypto.randomBytes(6).toString('hex');
  const platform = platformOf(url);
  const day = new Date().toISOString().slice(0, 10);
  const c = { id, url, platform, bot_name: name || BOT_NAME, state: 'joining', created_at: Date.now(), dir: `${day}-${id}` };
  fs.mkdirSync(callDir(c), { recursive: true });
  const k = `k=${INGEST_KEY}`;
  const body = {
    meeting_url: url,
    bot_name: c.bot_name,
    metadata: { call_id: id },
    recording_settings: record ? { format: 'mp4', view: `${view || 'gallery'}_view` } : { format: 'none' },
    websocket_settings: {
      audio: { url: `${SELF.replace(/^http/, 'ws')}/ingest/${id}/mixed?${k}`, sample_rate: 16000 },
      per_participant_audio: { url: `${SELF.replace(/^http/, 'ws')}/ingest/${id}/pp?${k}`, sample_rate: 16000 },
      ...(video ? { per_participant_video: { url: `${SELF.replace(/^http/, 'ws')}/ingest/${id}/video?${k}`, webcam_resolution: '360p', screenshare_resolution: '720p' } } : {}),
    },
    webhooks: [{
      url: `${SELF}/hook/${id}?${k}`,
      triggers: ['bot.state_change', 'chat_messages.update', 'participant_events.join_leave', 'participant_events.speech_start_stop', 'participant_events.screenshare_start_stop'],
    }],
  };
  // Page / screen-share streaming needs its browser reserved when the bot is created.
  if (share) body.voice_agent_settings = { reserve_resources: true };
  if (platform === 'teams' && process.env.TEAMS_LOGIN === 'true') body.teams_settings = { use_login: true, login_mode: 'only_if_required' };
  if (platform === 'google_meet' && process.env.GOOGLE_LOGIN === 'true') body.google_meet_settings = { use_login: true, login_mode: process.env.GOOGLE_LOGIN_MODE || 'always' };
  if (platform === 'zoom') body.zoom_settings = { sdk: process.env.ZOOM_SDK || 'web', ...(process.env.ZOOM_USER_ID ? { onbehalf_token: { zoom_oauth_connection_user_id: process.env.ZOOM_USER_ID } } : {}) };
  q.insert.run(id, null, url, platform, c.bot_name, 'joining', c.created_at, c.dir, JSON.stringify({ view, video, record, share }));
  if (title || calendar_event_id) db.prepare('UPDATE calls SET title = ?, calendar_event_id = ? WHERE id = ?').run(title || null, calendar_event_id || null, id);
  try {
    const b = await attendee('POST', '/bots', body);
    q.botId.run(b.id, id);
    q.state.run(b.state || 'joining', id);
  } catch (e) {
    q.state.run('fatal_error', id); q.error.run(e.message, id);
    saveMeta(q.get.get(id));
    throw e;
  }
  const row = q.get.get(id);
  saveMeta(row);
  append(row, 'events.jsonl', { type: 'join_requested', at: Date.now(), url });
  return publicCall(row);
}

function need(id) {
  const c = q.get.get(id);
  if (!c) throw Object.assign(new Error(`no call ${id}`), { code: 404 });
  return c;
}
function needLive(id) {
  const c = need(id);
  if (!c.bot_id) throw Object.assign(new Error('bot was never created'), { code: 409 });
  if (ENDED.has(c.state)) throw Object.assign(new Error(`call is ${c.state}`), { code: 409 });
  return c;
}

// ── emit / msg / leave ────────────────────────────────────────────────────────────────────────────
const SPEECH = process.env.EMBEDDER_URL || 'http://embedder:8090';
async function tts(text, lang = 'en', voice) {
  if ((process.env.TTS_ENGINE || 'local') !== 'sarvam') {
    // Local, free: Kokoro (English, Hindi). Returns a 24 kHz WAV (played through output_audio).
    const r = await fetch(SPEECH + '/tts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text, lang, voice }) });
    if (!r.ok) throw Object.assign(new Error(`local TTS: ${(await r.json().catch(() => ({}))).error || r.status}`), { code: 400 });
    return Buffer.from(await r.arrayBuffer());
  }
  if (!SARVAM) throw Object.assign(new Error('SARVAM_API_KEY not set'), { code: 500 });
  const code = { en: 'en-IN', gu: 'gu-IN', hi: 'hi-IN' }[lang] || lang;
  const r = await fetch('https://api.sarvam.ai/text-to-speech', {
    method: 'POST', headers: { 'api-subscription-key': SARVAM, 'content-type': 'application/json' },
    body: JSON.stringify({ text, target_language_code: code, speaker: voice || process.env.TTS_VOICE || 'shubh', model: 'bulbul:v3', speech_sample_rate: 16000 }),
  });
  if (!r.ok) throw Object.assign(new Error(`Sarvam TTS ${r.status}: ${(await r.text()).slice(0, 200)}`), { code: 502 });
  return Buffer.from((await r.json()).audios.join(''), 'base64'); // WAV
}

async function toMp3(buf, inExt = 'bin') {
  const dir = fs.mkdtempSync('/tmp/mb-');
  try {
    const i = path.join(dir, 'in.' + inExt), o = path.join(dir, 'out.mp3');
    fs.writeFileSync(i, buf);
    await run('ffmpeg', ['-loglevel', 'error', '-y', '-i', i, '-ar', '44100', '-ac', '1', '-b:a', '96k', o]);
    return fs.readFileSync(o);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

// Play a WAV into the call: straight down the realtime socket when it is open (lowest latency),
// otherwise through Attendee's output_audio (MP3).
async function playWav(c, wav) {
  const h = hubs.get(c.id);
  if (h?.mixed?.readyState === 1 && wav.readUInt32LE(24) === 16000) {
    const pcm = wav.subarray(44);
    const step = 16000 * 2 * 0.5; // 0.5 s per message
    for (let i = 0; i < pcm.length; i += step) {
      h.mixed.send(JSON.stringify({ trigger: 'realtime_audio.bot_output', data: { chunk: pcm.subarray(i, i + step).toString('base64'), sample_rate: 16000 } }));
    }
    return 'realtime';
  }
  await attendee('POST', `/bots/${c.bot_id}/output_audio`, { type: 'audio/mp3', data: (await toMp3(wav, 'wav')).toString('base64') });
  return 'output_audio';
}

async function fetchBytes(url) {
  const r = await fetch(url);
  if (!r.ok) throw Object.assign(new Error(`fetch ${url} → ${r.status}`), { code: 400 });
  return { buf: Buffer.from(await r.arrayBuffer()), type: r.headers.get('content-type') || '' };
}

async function emit(id, e) {
  { const rc = need(id); if (rooms_.isRoomCall(rc)) return rooms_.emitCall(rc, e); }
  const c = needLive(id);
  let how;
  switch (e.type) {
    case 'speak': {
      if (!e.text) throw Object.assign(new Error('text is required'), { code: 400 });
      how = await playWav(c, await tts(e.text, e.lang, e.voice));
      break;
    }
    case 'audio': {
      const { buf } = e.url ? await fetchBytes(e.url) : { buf: Buffer.from(e.data || '', 'base64') };
      if (!buf.length) throw Object.assign(new Error('data (base64) or url is required'), { code: 400 });
      const isMp3 = (e.mime || '').includes('mpeg') || buf.subarray(0, 3).toString() === 'ID3' || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0);
      await attendee('POST', `/bots/${c.bot_id}/output_audio`, { type: 'audio/mp3', data: (isMp3 ? buf : await toMp3(buf)).toString('base64') });
      how = 'output_audio';
      break;
    }
    case 'image': {
      let { buf, type } = e.url ? await fetchBytes(e.url) : { buf: Buffer.from(e.data || '', 'base64'), type: e.mime || '' };
      if (!buf.length) throw Object.assign(new Error('data (base64) or url is required'), { code: 400 });
      const png = type.includes('png') || buf.subarray(1, 4).toString() === 'PNG';
      await attendee('POST', `/bots/${c.bot_id}/output_image`, { type: png ? 'image/png' : 'image/jpeg', data: buf.toString('base64') });
      how = 'output_image';
      break;
    }
    case 'video': {
      if (!/^https:\/\/.+\.mp4(\?|$)/.test(e.url || '')) throw Object.assign(new Error('url must be an https link to an .mp4'), { code: 400 });
      await attendee('POST', `/bots/${c.bot_id}/output_video`, { url: e.url, loop: !!e.loop });
      how = 'output_video';
      break;
    }
    case 'screenshare':
    case 'page': {
      if (!/^https:\/\//.test(e.url || '')) throw Object.assign(new Error('url must be https'), { code: 400 });
      await attendee('PATCH', `/bots/${c.bot_id}/voice_agent_settings`, e.type === 'page' ? { url: e.url } : { screenshare_url: e.url });
      how = 'voice_agent_settings';
      break;
    }
    case 'stop_page': {
      await attendee('PATCH', `/bots/${c.bot_id}/voice_agent_settings`, { url: '' });
      how = 'voice_agent_settings';
      break;
    }
    default:
      throw Object.assign(new Error('type must be speak | audio | image | video | screenshare | page | stop_page'), { code: 400 });
  }
  const rec = { type: 'emit', kind: e.type, how, text: e.text, url: e.url, at: Date.now() };
  append(c, 'events.jsonl', rec);
  publish(id, 'emit', rec);
  return { ok: true, via: how };
}

async function msg(id, { text, to_user_uuid }) {
  { const rc = need(id); if (rooms_.isRoomCall(rc)) return rooms_.msgCall(rc, { text }); }
  const c = needLive(id);
  if (!text) throw Object.assign(new Error('text is required'), { code: 400 });
  await attendee('POST', `/bots/${c.bot_id}/send_chat_message`, to_user_uuid ? { message: text, to: 'specific_user', to_user_uuid } : { message: text, to: 'everyone' });
  const rec = { type: 'msg', text, at: Date.now(), from_bot: true };
  append(c, 'chat.jsonl', { ...rec, sender_name: c.bot_name });
  publish(id, 'chat', { text, sender_name: c.bot_name, from_bot: true });
  return { ok: true };
}

async function leave(id) {
  { const rc = need(id); if (rooms_.isRoomCall(rc)) return rooms_.leaveCall(rc); }
  const c = needLive(id);
  await attendee('POST', `/bots/${c.bot_id}/leave`);
  return { ok: true };
}

// ── webhooks from Attendee (private network only) ─────────────────────────────────────────────────
async function onHook(id, ev) {
  const c = q.get.get(id); if (!c) return;
  const d = ev.data || {};
  append(c, 'events.jsonl', { type: ev.trigger, at: Date.now(), data: d });
  switch (ev.trigger) {
    case 'bot.state_change': {
      q.state.run(d.new_state, id);
      if (d.new_state === 'joined_recording' || d.new_state === 'joined_not_recording') q.joined.run(Date.now(), id);
      if (ENDED.has(d.new_state)) { q.ended.run(Date.now(), id); finish(id).catch((e) => console.error('finish', id, e.message)); }
      if (d.new_state === 'fatal_error') q.error.run(`${d.event_type || ''} ${d.event_sub_type || ''}`.trim(), id);
      saveMeta(q.get.get(id));
      publish(id, 'state', { state: d.new_state, previous: d.old_state, event: d.event_type, sub: d.event_sub_type });
      break;
    }
    case 'chat_messages.update':
      append(c, 'chat.jsonl', { text: d.text, sender_name: d.sender_name, sender_uuid: d.sender_uuid, to: d.to, timestamp_ms: d.timestamp_ms });
      publish(id, 'chat', { text: d.text, sender_name: d.sender_name, sender_uuid: d.sender_uuid, to: d.to });
      break;
    default: {
      // participant_events.*: join / leave / speech_start / speech_stop / screenshare_start / screenshare_stop
      const p = people(id);
      const u = d.participant_uuid;
      if (u) {
        p[u] = { ...(p[u] || {}), name: d.participant_name, user_uuid: d.participant_user_uuid, is_host: d.participant_is_host };
        if (d.event_type === 'join') p[u].joined_at = Date.now();
        if (d.event_type === 'leave') p[u].left_at = Date.now();
        writeJson(c, 'participants.json', p);
      }
      const t = d.event_type?.startsWith('speech') ? 'speech' : d.event_type?.startsWith('screenshare') ? 'screenshare' : 'participant';
      publish(id, t, { event: d.event_type, participant_uuid: u, name: d.participant_name });
    }
  }
}

// After the call: close open utterances and copy the recording out of Attendee's store.
async function finish(id) {
  const c = q.get.get(id);
  const h = hubs.get(id);
  if (h) for (const [uuid, st] of h.seg) closeUtt(c, uuid, st);
  for (let i = 0; i < 40; i++) {
    try {
      const r = await attendee('GET', `/bots/${c.bot_id}/recording`);
      if (r.start_timestamp_ms) { db.prepare('UPDATE calls SET recording_start_ms = ? WHERE id = ?').run(r.start_timestamp_ms, id); saveMeta(q.get.get(id)); }
      if (r.url) {
        const resp = await fetch(r.url);
        if (resp.ok) {
          const out = path.join(callDir(c), 'recording.mp4'), raw = out + '.raw';
          fs.writeFileSync(raw, Buffer.from(await resp.arrayBuffer()));
          // Cut the stretches with nobody in the meeting before the recording lands in the archive
          // (the transcriber and Drive only ever see the trimmed file).
          let t = null;
          try { t = await trimRecording({ src: raw, dst: out + '.tmp', events: eventsOf(callDir(c)), t0: q.get.get(id).recording_start_ms }); }
          catch (e) { t = { skipped: `trim failed: ${String(e.message).slice(0, 200)}` }; }
          if (t.empty) {
            fs.rmSync(raw, { force: true });
            writeJson(c, 'trim.json', t);
            append(c, 'events.jsonl', { type: 'recording_dropped', at: Date.now(), reason: t.reason, seconds: t.original_s });
            publish(id, 'recording', { bytes: 0, dropped: t.reason });
            return;
          }
          if (t.segments) { fs.renameSync(out + '.tmp', out); fs.rmSync(raw, { force: true }); writeJson(c, 'trim.json', t); }
          else { fs.rmSync(out + '.tmp', { force: true }); fs.renameSync(raw, out); }
          const size = fs.statSync(out).size;
          append(c, 'events.jsonl', { type: 'recording_saved', at: Date.now(), bytes: size, ...(t.segments ? { trimmed_s: t.removed_s, pieces: t.segments.length } : { untrimmed: t.skipped }) });
          publish(id, 'recording', { bytes: size, ...(t.segments ? { trimmed_s: t.removed_s } : {}) });
          return;
        }
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 15000));
  }
  append(c, 'events.jsonl', { type: 'recording_missing', at: Date.now() });
}

// ── realtime ingest from Attendee (private network only) ──────────────────────────────────────────
const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });
function onIngest(ws, id, kind) {
  const c = q.get.get(id); if (!c) return ws.close();
  const h = hub(id);
  if (kind === 'mixed') h.mixed = ws;
  ws.on('message', (raw) => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    const d = m.data || {};
    if (m.trigger === 'realtime_audio.mixed') {
      if (h.subs.size || globalSubs.size) publish(id, 'audio.mixed', { pcm: d.chunk, sample_rate: d.sample_rate, ts: d.timestamp_ms });
    } else if (m.trigger === 'realtime_audio.per_participant') {
      const pcm = Buffer.from(d.chunk || '', 'base64');
      feed(c, d.participant_uuid, pcm, d.timestamp_ms);
      if (h.subs.size || globalSubs.size) publish(id, 'audio.participant', { participant_uuid: d.participant_uuid, pcm: d.chunk, sample_rate: d.sample_rate, ts: d.timestamp_ms });
    } else if (m.trigger?.startsWith('realtime_video')) {
      if (h.subs.size || globalSubs.size) publish(id, 'video', { ...d });
    }
  });
  ws.on('close', () => { if (h.mixed === ws) h.mixed = null; });
}

// ── subscribe (clients) ───────────────────────────────────────────────────────────────────────────
// events: comma list of state, chat, participant, speech, screenshare, utterance, emit, recording,
// audio.mixed, audio.participant, video — or * for everything. Default: everything except raw media.
const DEFAULT_EVENTS = 'state,chat,participant,speech,screenshare,utterance,emit,recording';
function onSubscribe(ws, id, url) {
  ws.events = new Set((url.searchParams.get('events') || DEFAULT_EVENTS).split(',').map((s) => s.trim()).filter(Boolean));
  const set = id ? hub(id).subs : globalSubs;
  set.add(ws);
  ws.send(JSON.stringify({ type: 'hello', call: id ? publicCall(q.get.get(id)) : null, events: [...ws.events] }));
  ws.on('message', async (raw) => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    const target = id || m.call_id;
    try {
      if (m.type === 'audio') {
        // Talk back in real time: 16-bit mono PCM, base64, 16 or 24 kHz.
        const h = hubs.get(target);
        if (h?.mixed?.readyState === 1) h.mixed.send(JSON.stringify({ trigger: 'realtime_audio.bot_output', data: { chunk: m.pcm, sample_rate: m.sample_rate || 16000 } }));
      } else if (m.type === 'msg') await msg(target, m);
      else if (m.type === 'emit') await emit(target, m);
    } catch (e) { ws.send(JSON.stringify({ type: 'error', message: e.message })); }
  });
  ws.on('close', () => set.delete(ws));
}

// ── MCP ───────────────────────────────────────────────────────────────────────────────────────────
const S = (props, required = []) => ({ type: 'object', properties: props, required, additionalProperties: false });
const cal = calendar({ db, join });
// Rooms: devices in a physical room record a meeting into the same archive (see rooms.mjs).
const rooms_ = rooms({ db, ARCHIVE, STATE_DIR: path.dirname(process.env.DB_PATH || '/state/gateway.db'), PUBLIC, q, callDir, append, writeJson, saveMeta, publish, people, tts });

const mcpTools = [
  { name: 'join_call', description: 'Send the bot into an online meeting (Google Meet, Microsoft Teams, Zoom). Only the link is needed; logins live on the server. The host may have to admit the bot. Returns the call id.',
    inputSchema: S({ url: { type: 'string', description: 'Meeting link' }, name: { type: 'string', description: `Bot display name (default "${BOT_NAME}")` }, view: { type: 'string', enum: ['gallery', 'speaker'] }, share: { type: 'boolean', description: 'Reserve a browser so share_screen works later in the call' } }, ['url']),
    run: (a) => join(a) },
  { name: 'list_calendar', description: "bot@'s calendar (anyone can invite the bot): events with status pending / approved / declined and the call they produced. from/to are ISO dates; default: today ± 7 days.",
    inputSchema: S({ from: { type: 'string' }, to: { type: 'string' } }),
    run: (a) => cal.list(a.from ? Date.parse(a.from) : Date.now() - 7 * 86400_000, a.to ? Date.parse(a.to) : Date.now() + 7 * 86400_000) },
  { name: 'follow_calendar', description: "Follow someone's Google Calendar (they must first share it with the bot account, \"See all event details\"): their meetings show up without inviting the bot. mode auto = join every meeting with a link they haven't declined; ask = wait for approval.",
    inputSchema: S({ id: { type: 'string', description: 'calendar id = the account email' }, mode: { type: 'string', enum: ['auto', 'ask'] } }, ['id']), run: (a) => cal.follow(a.id, a.mode) },
  { name: 'decide_meeting', description: 'Approve or decline a calendar meeting for the bot; scope "series" applies to every instance of a recurring meeting. Approved meetings are joined automatically at start time.',
    inputSchema: S({ event_id: { type: 'string' }, decision: { type: 'string', enum: ['approved', 'declined', 'pending'] }, scope: { type: 'string', enum: ['one', 'series'] } }, ['event_id', 'decision']),
    run: (a) => cal.decide(a.event_id, a.decision, a.scope) },
  { name: 'get_frame', description: 'A still image (JPEG) of the meeting recording at t seconds, e.g. to read a shared screen. width default 1280.',
    inputSchema: S({ call_id: { type: 'string' }, t: { type: 'number' }, width: { type: 'number' } }, ['call_id', 't']),
    run: async (a) => {
      const c = need(a.call_id); const f = path.join(callDir(c), 'recording.mp4');
      if (!fs.existsSync(f)) throw new Error('no recording for this call');
      const { stdout } = await run('ffmpeg', ['-loglevel', 'error', '-ss', String(Math.max(0, a.t)), '-i', f, '-frames:v', '1', '-vf', `scale=${Math.min(a.width || 1280, 1920)}:-2`, '-f', 'image2pipe', '-vcodec', 'mjpeg', '-q:v', '4', '-'], { encoding: 'buffer', maxBuffer: 20 * 1024 * 1024 });
      return { mcpContent: [{ type: 'image', data: stdout.toString('base64'), mimeType: 'image/jpeg' }, { type: 'text', text: `frame at ${a.t}s of ${a.call_id}` }] };
    } },
  { name: 'list_calls', description: 'Recent calls with state (joining, waiting_room, joined_recording, ended, fatal_error…).',
    inputSchema: S({ limit: { type: 'number' } }), run: (a) => q.list.all(Math.min(a.limit || 20, 200)).map(publicCall) },
  { name: 'get_call', description: 'One call: state, participants, last events and chat, archive folder.',
    inputSchema: S({ call_id: { type: 'string' } }, ['call_id']),
    run: (a) => { const c = need(a.call_id); return { ...publicCall(c), chat: tail(c, 'chat.jsonl', 30), events: tail(c, 'events.jsonl', 30) }; } },
  { name: 'send_chat', description: 'Post a message in the meeting chat.',
    inputSchema: S({ call_id: { type: 'string' }, text: { type: 'string' } }, ['call_id', 'text']), run: (a) => msg(a.call_id, a) },
  { name: 'speak', description: 'Say something out loud in the meeting (text to speech). lang: en or hi (local voice); gu only with Sarvam.',
    inputSchema: S({ call_id: { type: 'string' }, text: { type: 'string' }, lang: { type: 'string', enum: ['en', 'hi', 'gu'], description: 'en and hi use the free local voice; gu needs TTS_ENGINE=sarvam' }, voice: { type: 'string' } }, ['call_id', 'text']),
    run: (a) => emit(a.call_id, { type: 'speak', ...a }) },
  { name: 'show_image', description: "Show an image as the bot's camera. Give an image URL.",
    inputSchema: S({ call_id: { type: 'string' }, url: { type: 'string' } }, ['call_id', 'url']), run: (a) => emit(a.call_id, { type: 'image', url: a.url }) },
  { name: 'share_screen', description: "Share a web page (https) as the bot's screen. Use stop to end it. The call must have been joined with share: true.",
    inputSchema: S({ call_id: { type: 'string' }, url: { type: 'string' }, stop: { type: 'boolean' } }, ['call_id']),
    run: (a) => emit(a.call_id, a.stop ? { type: 'stop_page' } : { type: 'screenshare', url: a.url }) },
  { name: 'play_video', description: "Play an https .mp4 as the bot's camera (with sound).",
    inputSchema: S({ call_id: { type: 'string' }, url: { type: 'string' }, loop: { type: 'boolean' } }, ['call_id', 'url']), run: (a) => emit(a.call_id, { type: 'video', ...a }) },
  { name: 'leave_call', description: 'Make the bot leave the meeting. The recording is archived afterwards.',
    inputSchema: S({ call_id: { type: 'string' } }, ['call_id']), run: (a) => leave(a.call_id) },
  { name: 'list_rooms', description: 'Physical meeting rooms with their devices (mics, cameras, screens): online state, what each is sending, and the live session if any.',
    inputSchema: S({}), run: () => rooms_.list() },
  { name: 'list_people', description: 'People with devices they wear or carry (mic, camera, GoPro): one session per person per day, recordings made offline are uploaded into the day they were recorded on.',
    inputSchema: S({}), run: () => rooms_.list('person') },
  { name: 'get_room', description: 'One room or person (room_… / person_…): devices, sessions and recent uploads (newest first). A session id is a call id: get_transcript / get_frame / meeting view work on it.',
    inputSchema: S({ room_id: { type: 'string' } }, ['room_id']), run: (a) => rooms_.get(a.room_id) },
  { name: 'start_room_session', description: "Start recording a meeting in a room: every device of the room starts sending what it is set up for (audio / camera / screen). Returns the session (call id). Idempotent while one is live.",
    inputSchema: S({ room_id: { type: 'string' } }, ['room_id']), run: (a) => rooms_.start(a.room_id, 'agent') },
  { name: 'stop_room_session', description: 'Stop the live session of a room. The recording (recording.mp4) is put together afterwards; the transcript is already being written.',
    inputSchema: S({ room_id: { type: 'string' } }, ['room_id']), run: (a) => rooms_.stop(a.room_id, 'agent') },
  { name: 'send_device_command', description: 'Send a command to a room device (or every device of a room). Built in: speak {text, lang} (the device plays the speech), play {url}, message {text}, show {url}. Any other type is passed through to the device as-is.',
    inputSchema: S({ room_id: { type: 'string', description: 'every device of this room' }, device_id: { type: 'string', description: 'or one device' }, type: { type: 'string' }, text: { type: 'string' }, url: { type: 'string' }, lang: { type: 'string' }, data: { type: 'object', description: 'extra fields for your own command types' } }, ['type']),
    run: (a) => { const { room_id, device_id, data, ...rest } = a; if (!room_id && !device_id) throw new Error('room_id or device_id'); return rooms_.command(device_id ? { device: device_id } : { room: room_id }, { ...(data || {}), ...rest }); } },
  { name: 'admit_waiting', description: 'Admit everyone from the waiting room (only works when the bot is host).',
    inputSchema: S({ call_id: { type: 'string' } }, ['call_id']), run: async (a) => { const c = needLive(a.call_id); await attendee('POST', `/bots/${c.bot_id}/admit_from_waiting_room`); return { ok: true }; } },
];
function tail(c, file, n) {
  try { return fs.readFileSync(path.join(callDir(c), file), 'utf8').trim().split('\n').filter(Boolean).slice(-n).map((l) => JSON.parse(l)); } catch { return []; }
}

// ── HTTP ──────────────────────────────────────────────────────────────────────────────────────────
const STATIC = path.join(path.dirname(new URL(import.meta.url).pathname), 'public');
const viaEdge = (req) => !!req.headers['x-forwarded-for'];

function sendFile(req, res, file, type) {
  const st = fs.statSync(file);
  const range = req.headers.range?.match(/bytes=(\d*)-(\d*)/);
  if (range) {
    const start = range[1] ? +range[1] : 0, end = range[2] ? +range[2] : st.size - 1;
    res.writeHead(206, { 'content-type': type, 'content-range': `bytes ${start}-${end}/${st.size}`, 'accept-ranges': 'bytes', 'content-length': end - start + 1 });
    return fs.createReadStream(file, { start, end }).pipe(res);
  }
  res.writeHead(200, { 'content-type': type, 'content-length': st.size, 'accept-ranges': 'bytes', 'cache-control': /^text\/(html|javascript|css)|manifest/.test(type) ? 'private, no-cache' : 'private, max-age=3600' });
  fs.createReadStream(file).pipe(res);
}
const MIME = { '.mp4': 'video/mp4', '.wav': 'audio/wav', '.json': 'application/json', '.jsonl': 'application/x-ndjson', '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    // private: Attendee → gateway
    if (p.startsWith('/hook/')) {
      if (viaEdge(req) || url.searchParams.get('k') !== INGEST_KEY) return json(res, 403, { error: 'forbidden' });
      const ev = await readJson(req);
      json(res, 200, { ok: true });
      return void onHook(p.split('/')[2], ev).catch((e) => console.error('hook', e));
    }
    if (p === '/healthz') return json(res, 200, { ok: true, version: VERSION });
    // devices (their own tokens) and the example device page are outside the admin login
    if (await rooms_.deviceHttp(req, res, url)) return;
    if (req.method === 'GET' && (p === '/device' || p.startsWith('/device/'))) {
      if (p === '/device') { res.writeHead(301, { location: 'device/' }); return res.end(); }
      const f = path.join(STATIC, 'device', p === '/device/' ? 'index.html' : path.normalize(p.slice('/device/'.length)));
      if (f.startsWith(path.join(STATIC, 'device')) && fs.existsSync(f) && fs.statSync(f).isFile()) return sendFile(req, res, f, MIME[path.extname(f)] || 'application/octet-stream');
      return json(res, 404, { error: 'not found' });
    }
    if (p === '/api/login' && req.method === 'POST') {
      const { username, password } = await readJson(req);
      if (!checkLogin(username, password)) return json(res, 401, { error: 'wrong login' });
      res.setHeader('set-cookie', sessionCookie());
      return json(res, 200, { ok: true });
    }
    if (!authed(req, url)) {
      if (p.startsWith('/api') || p === '/mcp') return json(res, 401, { error: 'sign in or send Authorization: Bearer <MEETBOT_TOKEN>' });
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(loginPage('.', 'Meeting'));
    }
    if (p === '/mcp') return handleMcp(req, res, {
      name: 'meetbot-calls', version: VERSION, tools: mcpTools,
      instructions: 'MeetBot sends a bot into online meetings (Meet, Teams, Zoom). join_call with a link, then speak / send_chat / show_image / share_screen while it is in the call, and leave_call. Rooms: physical meeting rooms whose devices record a meeting (list_rooms, start_room_session, stop_room_session, send_device_command); a room session is a call like any other. People: devices a person wears (list_people, get_room), one session per day. Recordings and per-speaker audio are archived on the server; transcripts come from the separate meetbot-transcript server.',
    });
    if (p === '/api/join' && req.method === 'POST') return json(res, 200, await join(await readJson(req)));
    if (p.startsWith('/api/rooms') || p.startsWith('/api/people') || p.startsWith('/api/devices/')) { const r = await rooms_.appHttp(req, url, readJson); if (r !== undefined) return json(res, 200, r); }
    if (p === '/api/calendar' && req.method === 'GET') {
      await Promise.race([cal.fresh(), new Promise((r) => setTimeout(r, 4000))]);
      const from = Date.parse(url.searchParams.get('from') || '') || Date.now() - 7 * 86400_000;
      const to = Date.parse(url.searchParams.get('to') || '') || Date.now() + 7 * 86400_000;
      // Calls started by hand (no calendar invite) show up too, as recorded meetings.
      const manual = db.prepare('SELECT * FROM calls WHERE calendar_event_id IS NULL AND COALESCE(joined_at, created_at) BETWEEN ? AND ?').all(from, to)
        .filter((c) => (c.bot_id || c.platform === 'room') && !['fatal_error', 'data_deleted'].includes(c.state)).map((c) => ({ id: `call:${c.id}`, title: c.title || `${{ google_meet: 'Google Meet', teams: 'Teams', zoom: 'Zoom', room: 'Room' }[c.platform] || c.platform} call`, start_ms: c.joined_at || c.created_at,
          end_ms: c.ended_at || Math.max(Date.now(), (c.joined_at || c.created_at) + 15 * 60_000), meet_url: c.url, status: 'approved', decided_by: 'manual', call_id: c.id, call_state: c.state,
          attendees: [], recurring: false, manual: true, all_day: false, cancelled: false }));
      return json(res, 200, { status: cal.status(), events: [...cal.list(from, to), ...manual].sort((a, b) => a.start_ms - b.start_ms) });
    }
    if (p === '/api/calendar/sync' && req.method === 'POST') { await cal.sync(); return json(res, 200, cal.status()); }
    // calendars shared with bot@ that the bot follows: POST {id, mode: auto|ask}, PATCH /:id {mode}, DELETE /:id
    if (p === '/api/calendar/sources' && req.method === 'GET') return json(res, 200, cal.sources());
    if (p === '/api/calendar/sources' && req.method === 'POST') { const b = await readJson(req); return json(res, 200, await cal.follow(b.id, b.mode)); }
    { const sm = p.match(/^\/api\/calendar\/sources\/([^/]+)$/);
      if (sm && req.method === 'PATCH') return json(res, 200, cal.setMode(decodeURIComponent(sm[1]), (await readJson(req)).mode));
      if (sm && req.method === 'DELETE') return json(res, 200, cal.unfollow(decodeURIComponent(sm[1]))); }
    { const cm = p.match(/^\/api\/calendar\/([^/]+)\/decision$/);
      if (cm && req.method === 'POST') { const b = await readJson(req); return json(res, 200, await cal.decide(decodeURIComponent(cm[1]), b.decision, b.scope)); } }
    if (p === '/api/calls' && req.method === 'GET') return json(res, 200, q.list.all(Math.min(+url.searchParams.get('limit') || 50, 500)).map(publicCall));
    const m = p.match(/^\/api\/calls\/(call_[a-f0-9]+)(?:\/([a-z_]+))?$/);
    if (m) {
      const [, id, verb] = m;
      if (!verb && req.method === 'GET') { const c = need(id); return json(res, 200, { ...publicCall(c), chat: tail(c, 'chat.jsonl', 200), events: tail(c, 'events.jsonl', 200), utterances: tail(c, 'utterances.jsonl', 500) }); }
      if (verb === 'emit' && req.method === 'POST') return json(res, 200, await emit(id, await readJson(req)));
      if (verb === 'msg' && req.method === 'POST') return json(res, 200, await msg(id, await readJson(req)));
      if (verb === 'leave' && req.method === 'POST') return json(res, 200, await leave(id));
      if (verb === 'admit' && req.method === 'POST') { const c = needLive(id); await attendee('POST', `/bots/${c.bot_id}/admit_from_waiting_room`); return json(res, 200, { ok: true }); }
      if (verb === 'upload_image' && req.method === 'POST') {
        const buf = await readBody(req);
        return json(res, 200, await emit(id, { type: 'image', data: buf.toString('base64'), mime: req.headers['content-type'] }));
      }
      if (verb === 'file' && req.method === 'GET') {
        const c = need(id);
        const rel = path.normalize(url.searchParams.get('path') || '').replace(/^(\.\.(\/|$))+/, '');
        const f = path.join(callDir(c), rel);
        if (!f.startsWith(callDir(c) + path.sep) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) return json(res, 404, { error: 'no such file' });
        return sendFile(req, res, f, MIME[path.extname(f)] || 'application/octet-stream');
      }
    }
    // admin GUI
    if (req.method === 'GET') {
      // People is the Rooms page in person mode (same engine, same file)
      const f = path.join(STATIC, p === '/' ? 'calendar.html' : p === '/people.html' ? 'rooms.html' : path.normalize(p));
      if (f.startsWith(STATIC) && fs.existsSync(f) && fs.statSync(f).isFile()) return sendFile(req, res, f, MIME[path.extname(f)] || 'application/octet-stream');
    }
    json(res, 404, { error: 'not found' });
  } catch (e) {
    console.error(req.method, p, e.message);
    if (!res.headersSent) json(res, e.code && e.code >= 400 && e.code < 600 ? e.code : 500, { error: e.message });
  }
});

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://x');
  const ing = url.pathname.match(/^\/ingest\/(call_[a-f0-9]+)\/(mixed|pp|video)$/);
  if (ing) {
    if (viaEdge(req) || url.searchParams.get('k') !== INGEST_KEY) return socket.destroy();
    return wss.handleUpgrade(req, socket, head, (ws) => onIngest(ws, ing[1], ing[2]));
  }
  const dev = rooms_.deviceUpgrade(req, url);
  if (dev === false) return socket.destroy();
  if (dev) return wss.handleUpgrade(req, socket, head, dev);
  const sub = url.pathname.match(/^\/api\/(?:calls\/(call_[a-f0-9]+)\/)?subscribe$/);
  if (sub && authed(req, url)) return wss.handleUpgrade(req, socket, head, (ws) => onSubscribe(ws, sub[1] || null, url));
  socket.destroy();
});

if (!API_KEY) console.warn('ATTENDEE_API_KEY is not set: run ./bootstrap.sh');
server.listen(PORT, () => console.log(`meetbot gateway ${VERSION} on :${PORT} · public ${PUBLIC}`));
