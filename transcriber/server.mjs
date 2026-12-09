// MeetBot transcriber: the long-lived "brain" that turns archived calls into transcripts.
// - Watches ARCHIVE_DIR (written by the gateway): every utterance is one WAV of one person.
// - Speech to text, local and free by default (speech service: faster-whisper + IndicConformer);
//   STT_ENGINE=sarvam switches to Sarvam.
// - Voiceprints: every utterance gets a speaker embedding (embedder service); speakers are people known
//   across meetings, matched by the platform name and by voice, with a running voice centroid.
// - Editor GUI at /transcript (fix lines, name/merge speakers, full history), MCP at /transcript/mcp.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { authed, checkLogin, sessionCookie, json, readJson, loginPage, handleMcp } from './kit.mjs';
import { meetingData } from './meetingdata.mjs';
import { driveArchive } from './drive.mjs';

const PORT = Number(process.env.PORT || 8081);
const ARCHIVE = process.env.ARCHIVE_DIR || '/archive';
const EMBEDDER = process.env.EMBEDDER_URL || 'http://embedder:8090';
const SARVAM = process.env.SARVAM_API_KEY;
const STT_ENGINE = process.env.STT_ENGINE || 'local'; // local (speech service) | sarvam
const STT_MODEL = process.env.STT_MODEL || 'saaras:v4';
const STT_LANG = process.env.STT_LANG || 'unknown';
const STT_MODE = process.env.STT_MODE || 'codemix';
const VOICE_MATCH = Number(process.env.VOICE_MATCH || 0.72);
const VERSION = '0.1.0';

// ── database ──────────────────────────────────────────────────────────────────────────────────────
fs.mkdirSync(path.dirname(process.env.DB_PATH || '/state/transcriber.db'), { recursive: true });
const db = new DatabaseSync(process.env.DB_PATH || '/state/transcriber.db');
db.exec(`PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS meetings (id TEXT PRIMARY KEY, folder TEXT, url TEXT, platform TEXT, title TEXT,
  started_at INTEGER, ended_at INTEGER, state TEXT, utt_offset INTEGER DEFAULT 0, updated_at INTEGER);
CREATE TABLE IF NOT EXISTS speakers (id INTEGER PRIMARY KEY, name TEXT, centroid BLOB, n INTEGER DEFAULT 0,
  created_at INTEGER, merged_into INTEGER);
CREATE TABLE IF NOT EXISTS meeting_speakers (meeting_id TEXT, participant_uuid TEXT, platform_name TEXT,
  speaker_id INTEGER, method TEXT, score REAL, PRIMARY KEY (meeting_id, participant_uuid));
CREATE TABLE IF NOT EXISTS lines (id INTEGER PRIMARY KEY, meeting_id TEXT, participant_uuid TEXT, speaker_id INTEGER,
  start_ms INTEGER, end_ms INTEGER, file TEXT UNIQUE, text TEXT, lang TEXT, status TEXT, edited INTEGER DEFAULT 0,
  embedding BLOB, error TEXT, tries INTEGER DEFAULT 0, updated_at INTEGER);
CREATE INDEX IF NOT EXISTS lines_meeting ON lines (meeting_id, start_ms);
CREATE INDEX IF NOT EXISTS lines_status ON lines (status);
CREATE TABLE IF NOT EXISTS history (id INTEGER PRIMARY KEY, line_id INTEGER, speaker_id INTEGER, at INTEGER,
  field TEXT, old TEXT, new TEXT, by TEXT);`);
try { db.exec('ALTER TABLE lines ADD COLUMN voice TEXT'); } catch {} // how the speaker was chosen
const one = (sql, ...a) => db.prepare(sql).get(...a);
const all = (sql, ...a) => db.prepare(sql).all(...a);
const exec = (sql, ...a) => db.prepare(sql).run(...a);

// ── vectors ───────────────────────────────────────────────────────────────────────────────────────
const toBlob = (v) => Buffer.from(new Float32Array(v).buffer);
const fromBlob = (b) => (b ? Array.from(new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4)) : null);
const cos = (a, b) => { let s = 0, x = 0, y = 0; for (let i = 0; i < a.length; i++) { s += a[i] * b[i]; x += a[i] * a[i]; y += b[i] * b[i]; } return s / (Math.sqrt(x * y) || 1); };
const norm = (v) => { const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1; return v.map((x) => x / n); };
function addToCentroid(speakerId, emb) {
  const s = one('SELECT centroid, n FROM speakers WHERE id = ?', speakerId);
  if (!s || !emb) return;
  const c = fromBlob(s.centroid), n = Math.min(s.n || 0, 200);
  const next = c ? norm(c.map((x, i) => x * n + emb[i])) : emb;
  exec('UPDATE speakers SET centroid = ?, n = ? WHERE id = ?', toBlob(next), (s.n || 0) + 1, speakerId);
}
function bestVoice(emb, exclude = new Set()) {
  let best = null;
  for (const s of all('SELECT id, name, centroid, n FROM speakers WHERE merged_into IS NULL AND centroid IS NOT NULL AND n >= 3')) {
    if (exclude.has(s.id)) continue;
    const sc = cos(emb, fromBlob(s.centroid));
    if (!best || sc > best.score) best = { id: s.id, name: s.name, score: sc };
  }
  return best;
}

// ── archive watcher ───────────────────────────────────────────────────────────────────────────────
function readJsonSafe(f, d) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } }
function scan() {
  let dirs = [];
  try { dirs = fs.readdirSync(ARCHIVE); } catch { return; }
  for (const folder of dirs) {
    const dir = path.join(ARCHIVE, folder);
    const call = readJsonSafe(path.join(dir, 'call.json'), null);
    if (!call?.id) continue;
    let m = one('SELECT * FROM meetings WHERE id = ?', call.id);
    if (!m) {
      exec('INSERT INTO meetings (id, folder, url, platform, title, started_at, state, updated_at) VALUES (?,?,?,?,?,?,?,?)',
        call.id, folder, call.url, call.platform, null, call.joined_at || call.created_at, call.state, Date.now());
      m = one('SELECT * FROM meetings WHERE id = ?', call.id);
    }
    if (m && ((call.title && m.title == null) || (call.recording_start_ms && m.recording_start_ms !== call.recording_start_ms))) {
      exec('UPDATE meetings SET title = COALESCE(title, ?), recording_start_ms = ?, calendar_event_id = ? WHERE id = ?', call.title || null, call.recording_start_ms || null, call.calendar_event_id || null, call.id);
    }
    if (!m) {
      // created above
    } else if (m.state !== call.state || m.ended_at !== call.ended_at || (call.joined_at && m.started_at !== call.joined_at)) {
      exec('UPDATE meetings SET state = ?, ended_at = ?, started_at = COALESCE(?, started_at), updated_at = ? WHERE id = ?', call.state, call.ended_at, call.joined_at, Date.now(), call.id);
    }
    // participants → platform names
    const ppl = readJsonSafe(path.join(dir, 'participants.json'), {});
    for (const [uuid, p] of Object.entries(ppl)) {
      const ms = one('SELECT * FROM meeting_speakers WHERE meeting_id = ? AND participant_uuid = ?', call.id, uuid);
      if (!ms) exec('INSERT INTO meeting_speakers (meeting_id, participant_uuid, platform_name) VALUES (?,?,?)', call.id, uuid, p.name);
      else if (p.name && ms.platform_name !== p.name) exec('UPDATE meeting_speakers SET platform_name = ? WHERE meeting_id = ? AND participant_uuid = ?', p.name, call.id, uuid);
    }
    // new utterances
    const uf = path.join(dir, 'utterances.jsonl');
    let size = 0; try { size = fs.statSync(uf).size; } catch { continue; }
    if (size <= m.utt_offset) continue;
    const fd = fs.openSync(uf, 'r');
    const buf = Buffer.alloc(size - m.utt_offset);
    fs.readSync(fd, buf, 0, buf.length, m.utt_offset); fs.closeSync(fd);
    const text = buf.toString('utf8');
    const lastNl = text.lastIndexOf('\n');
    if (lastNl < 0) continue;
    for (const l of text.slice(0, lastNl).split('\n')) {
      if (!l.trim()) continue;
      let u; try { u = JSON.parse(l); } catch { continue; }
      const file = path.join(folder, u.file);
      if (one('SELECT 1 FROM lines WHERE file = ?', file)) continue;
      if (!one('SELECT 1 FROM meeting_speakers WHERE meeting_id = ? AND participant_uuid = ?', call.id, u.participant_uuid))
        exec('INSERT INTO meeting_speakers (meeting_id, participant_uuid, platform_name) VALUES (?,?,?)', call.id, u.participant_uuid, u.name);
      exec('INSERT INTO lines (meeting_id, participant_uuid, start_ms, end_ms, file, status, updated_at) VALUES (?,?,?,?,?,?,?)',
        call.id, u.participant_uuid, u.start_ms, u.end_ms, file, 'pending', Date.now());
    }
    exec('UPDATE meetings SET utt_offset = ? WHERE id = ?', m.utt_offset + Buffer.byteLength(text.slice(0, lastNl + 1)), call.id);
  }
}

// ── speech to text + voiceprint per line ─────────────────────────────────────────────────────────
let lastStt = 0;
async function stt(wav) {
  if (STT_ENGINE !== 'sarvam') {
    // Local, free: faster-whisper for English / language ID, IndicConformer for Gujarati & Hindi.
    const r = await fetch(EMBEDDER + '/transcribe', { method: 'POST', body: wav, headers: { 'content-type': 'audio/wav' } });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`local stt ${r.status}: ${d.error || ''}`);
    return { text: (d.text || '').trim(), lang: d.lang || null, engine: d.engine || null };
  }
  if (!SARVAM) throw new Error('SARVAM_API_KEY not set');
  const wait = lastStt + 1100 - Date.now(); if (wait > 0) await new Promise((r) => setTimeout(r, wait)); // ≤ 60/min
  lastStt = Date.now();
  const form = new FormData();
  form.append('file', new Blob([wav], { type: 'audio/wav' }), 'line.wav');
  form.append('model', STT_MODEL);
  form.append('language_code', STT_LANG);
  if (STT_MODE && STT_MODEL.startsWith('saaras:v3')) form.append('mode', STT_MODE);
  const r = await fetch('https://api.sarvam.ai/speech-to-text', { method: 'POST', headers: { 'api-subscription-key': SARVAM }, body: form });
  const t = await r.text();
  if (!r.ok) throw new Error(`Sarvam ${r.status}: ${t.slice(0, 200)}`);
  const d = JSON.parse(t);
  return { text: (d.transcript || '').trim(), lang: d.language_code || null, engine: 'sarvam' };
}

async function embed(wav) {
  const r = await fetch(EMBEDDER + '/embed', { method: 'POST', body: wav, headers: { 'content-type': 'audio/wav' } });
  if (!r.ok) return null;
  return (await r.json()).embedding;
}

function participantDefault(line, emb) {
  const ms = one('SELECT * FROM meeting_speakers WHERE meeting_id = ? AND participant_uuid = ?', line.meeting_id, line.participant_uuid);
  if (ms?.speaker_id) return ms.speaker_id;
  const name = ms?.platform_name || null;
  const byName = name ? one("SELECT * FROM speakers WHERE merged_into IS NULL AND lower(name) = lower(?)", name) : null;
  const voice = emb ? bestVoice(emb) : null;
  let speakerId, method, score = voice?.score ?? null;
  if (byName && (!byName.centroid || (emb && cos(emb, fromBlob(byName.centroid)) >= 0.45))) { speakerId = byName.id; method = 'name'; }
  else if (voice && voice.score >= VOICE_MATCH) { speakerId = voice.id; method = 'voice'; }
  else {
    const n = one('SELECT COUNT(*) AS n FROM speakers').n + 1;
    speakerId = Number(exec('INSERT INTO speakers (name, created_at) VALUES (?, ?)', name || `Speaker ${n}`, Date.now()).lastInsertRowid);
    method = 'new';
  }
  exec(`INSERT INTO meeting_speakers (meeting_id, participant_uuid, platform_name, speaker_id, method, score) VALUES (?,?,?,?,?,?)
        ON CONFLICT (meeting_id, participant_uuid) DO UPDATE SET speaker_id = excluded.speaker_id, method = excluded.method, score = excluded.score`,
    line.meeting_id, line.participant_uuid, name, speakerId, method, score);
  return speakerId;
}

// Several people can share one meeting account (a room mic, a laptop passed around). So every line is also
// checked by voice against the voices already heard on that participant in this meeting:
//   ≥ VOICE_SAME   → that voice           (same person)
//   known person   → that speaker          (voice matches someone from earlier meetings, ≥ VOICE_MATCH)
//   < VOICE_SPLIT  → a new voice: "<name> · voice N" (rename it in the editor; it is remembered from then on)
//   in between     → the participant's main speaker (not sure: don't split)
// Lines shorter than MIN_SPLIT_MS keep the main speaker; their voiceprints are too noisy.
const VOICE_SAME = Number(process.env.VOICE_SAME || 0.5);
const VOICE_SPLIT = Number(process.env.VOICE_SPLIT || 0.3);
const MIN_SPLIT_MS = Number(process.env.MIN_SPLIT_MS || 1500);

function meetingVoices(line) {
  // speaker id -> centroid of this participant's lines in this meeting (falls back to the speaker's global print)
  const rows = all('SELECT speaker_id, embedding FROM lines WHERE meeting_id = ? AND participant_uuid = ? AND speaker_id IS NOT NULL AND embedding IS NOT NULL AND id != ?', line.meeting_id, line.participant_uuid, line.id);
  const acc = new Map();
  for (const r of rows) {
    const e = fromBlob(r.embedding); const a = acc.get(r.speaker_id);
    if (a) { a.forEach((v, i) => (a[i] = v + e[i])); } else acc.set(r.speaker_id, e.slice());
  }
  return [...acc].map(([id, sum]) => ({ id, c: norm(sum) }));
}

function assignSpeaker(line, emb) {
  const main = participantDefault(line, emb);
  if (!emb || (line.end_ms - line.start_ms) < MIN_SPLIT_MS) return { id: main, how: 'participant' };
  const voices = meetingVoices(line);
  if (!voices.some((v) => v.id === main)) {
    const g = fromBlob(one('SELECT centroid FROM speakers WHERE id = ?', main)?.centroid);
    if (!g) return { id: main, how: 'participant' };  // nothing to compare with yet: first lines set the main voice
    voices.push({ id: main, c: g });
  }
  let best = null;
  for (const v of voices) { const sc = cos(emb, v.c); if (!best || sc > best.score) best = { id: v.id, score: sc }; }
  if (best.score >= VOICE_SAME) return { id: best.id, how: 'same voice', score: best.score };
  const known = bestVoice(emb, new Set(voices.map((v) => v.id)));
  if (known && known.score >= VOICE_MATCH) return { id: known.id, how: 'known voice', score: known.score };
  if (best.score < VOICE_SPLIT) {
    const base = speakerName(main) || 'Speaker';
    const k = voices.length + 1;
    const id = Number(exec('INSERT INTO speakers (name, created_at) VALUES (?, ?)', `${base} · voice ${k}`, Date.now()).lastInsertRowid);
    return { id, how: 'new voice', score: best.score };
  }
  return { id: main, how: 'participant (unsure)', score: best.score };
}

async function processLine(line) {
  const f = path.join(ARCHIVE, line.file);
  const wav = fs.readFileSync(f);
  const emb = await embed(wav).catch(() => null);
  const who = assignSpeaker(line, emb);
  const speakerId = who.id;
  const { text, lang, engine } = await stt(wav);
  // a re-run (better speech model) keeps what the line said before in its history
  if (line.text && line.text !== text) exec('INSERT INTO history (line_id, at, field, old, new, by) VALUES (?,?,?,?,?,?)', line.id, Date.now(), 'text', line.text, text, `transcriber${engine ? ` (${engine})` : ''}`);
  exec('UPDATE lines SET text = ?, lang = ?, status = ?, speaker_id = ?, embedding = ?, voice = ?, error = NULL, updated_at = ? WHERE id = ?',
    text, lang, text ? 'done' : 'empty', speakerId, emb ? toBlob(emb) : null, who.how + (who.score != null ? ` ${who.score.toFixed(2)}` : ''), Date.now(), line.id);
  if (emb) addToCentroid(speakerId, emb);
}

// Transcribe a whole meeting again (after a better speech model is set up). Lines someone edited keep their text.
function retranscribe(id) {
  if (!one('SELECT 1 FROM meetings WHERE id = ?', id)) throw Object.assign(new Error(`no meeting ${id}`), { code: 404 });
  const n = exec("UPDATE lines SET status = 'pending', tries = 0, error = NULL WHERE meeting_id = ? AND COALESCE(edited, 0) = 0", id).changes;
  work().catch(() => {});
  return { requeued: n };
}

let busy = false;
async function work() {
  if (busy) return; busy = true;
  try {
    scan();
    // Local models need ~3 GB; on a small server, wait until no call is live so the bots keep their RAM.
    if (STT_ENGINE === 'local' && process.env.STT_DURING_CALLS !== 'true') {
      const live = one(`SELECT COUNT(*) AS n FROM meetings WHERE state NOT IN ('ended','fatal_error','data_deleted') AND COALESCE(platform, '') != 'room' AND updated_at > ?`, Date.now() - 3 * 3600_000).n;
      if (live) return;
    }
    for (;;) {
      const line = one("SELECT * FROM lines WHERE status = 'pending' OR (status = 'failed' AND tries < 3) ORDER BY start_ms LIMIT 1");
      if (!line) break;
      exec('UPDATE lines SET tries = tries + 1 WHERE id = ?', line.id);
      try { await processLine(line); }
      catch (e) { exec("UPDATE lines SET status = 'failed', error = ?, updated_at = ? WHERE id = ?", e.message.slice(0, 500), Date.now(), line.id); console.error('line', line.id, e.message); }
    }
  } finally { busy = false; }
}
setInterval(() => work().catch((e) => console.error('work', e)), 3000);

// ── reads ─────────────────────────────────────────────────────────────────────────────────────────
const speakerName = (id) => one('SELECT name FROM speakers WHERE id = ?', id)?.name;
function meetingSummary(m) {
  const c = one("SELECT COUNT(*) AS n, SUM(status = 'pending') AS pending, SUM(status = 'failed') AS failed, MIN(start_ms) AS first, MAX(end_ms) AS last FROM lines WHERE meeting_id = ?", m.id);
  const people = all('SELECT DISTINCT s.id, s.name FROM meeting_speakers ms JOIN speakers s ON s.id = ms.speaker_id WHERE ms.meeting_id = ?', m.id);
  return { id: m.id, url: m.url, platform: m.platform, title: m.title, state: m.state, started_at: m.started_at || c.first, ended_at: m.ended_at, lines: c.n, pending: c.pending || 0, failed: c.failed || 0, speakers: people };
}
function meeting(id) {
  const m = one('SELECT * FROM meetings WHERE id = ?', id);
  if (!m) throw Object.assign(new Error(`no meeting ${id}`), { code: 404 });
  const lines = all('SELECT id, participant_uuid, speaker_id, start_ms, end_ms, text, lang, status, edited, error, voice FROM lines WHERE meeting_id = ? ORDER BY start_ms', id);
  const participants = all('SELECT participant_uuid, platform_name, speaker_id, method, score FROM meeting_speakers WHERE meeting_id = ?', id);
  const speakers = all('SELECT id, name FROM speakers WHERE merged_into IS NULL ORDER BY name');
  return { ...meetingSummary(m), folder: m.folder, participants, speakers, lines };
}
function transcriptText(id, format = 'md') {
  const m = meeting(id);
  const t0 = m.started_at || m.lines[0]?.start_ms || 0;
  const ts = (ms) => { const s = Math.max(0, Math.round((ms - t0) / 1000)); return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; };
  const rows = m.lines.filter((l) => l.text).map((l) => ({ t: ts(l.start_ms), who: speakerName(l.speaker_id) || '?', text: l.text }));
  if (format === 'json') return { ...m, lines: m.lines.map((l) => ({ ...l, speaker: speakerName(l.speaker_id) })) };
  // merge consecutive lines by the same speaker
  const merged = [];
  for (const r of rows) { const p = merged.at(-1); if (p && p.who === r.who) p.text += ' ' + r.text; else merged.push({ ...r }); }
  const head = `# ${m.title || m.platform + ' meeting'} · ${new Date(t0).toISOString().slice(0, 16).replace('T', ' ')} UTC\n${m.url}\n\n`;
  return format === 'txt' ? merged.map((r) => `[${r.t}] ${r.who}: ${r.text}`).join('\n') : head + merged.map((r) => `**${r.who}** [${r.t}]: ${r.text}`).join('\n\n');
}

// ── writes (every change is in history) ───────────────────────────────────────────────────────────
function editLine(id, { text, speaker_id, speaker_name }, by = 'owner') {
  if (speaker_name && speaker_id === undefined) {
    speaker_id = one('SELECT id FROM speakers WHERE merged_into IS NULL AND lower(name) = lower(?)', speaker_name)?.id
      ?? Number(exec('INSERT INTO speakers (name, created_at) VALUES (?, ?)', speaker_name, Date.now()).lastInsertRowid);
  }
  const l = one('SELECT * FROM lines WHERE id = ?', id);
  if (!l) throw Object.assign(new Error(`no line ${id}`), { code: 404 });
  if (text !== undefined && text !== l.text) {
    exec('INSERT INTO history (line_id, at, field, old, new, by) VALUES (?,?,?,?,?,?)', id, Date.now(), 'text', l.text, text, by);
    exec('UPDATE lines SET text = ?, edited = 1, status = ?, updated_at = ? WHERE id = ?', text, text ? 'done' : 'empty', Date.now(), id);
  }
  if (speaker_id !== undefined && Number(speaker_id) !== l.speaker_id) {
    if (!one('SELECT 1 FROM speakers WHERE id = ?', speaker_id)) throw Object.assign(new Error(`no speaker ${speaker_id}`), { code: 404 });
    exec('INSERT INTO history (line_id, at, field, old, new, by) VALUES (?,?,?,?,?,?)', id, Date.now(), 'speaker', speakerName(l.speaker_id), speakerName(speaker_id), by);
    exec('UPDATE lines SET speaker_id = ?, edited = 1, updated_at = ? WHERE id = ?', speaker_id, Date.now(), id);
    addToCentroid(Number(speaker_id), fromBlob(l.embedding)); // teach the voiceprint
  }
  return one('SELECT id, speaker_id, text, edited FROM lines WHERE id = ?', id);
}
// A participant of one meeting is someone: assign all their (un-edited) lines to a speaker, or a new one.
function setParticipant(meetingId, uuid, { speaker_id, name }, by = 'owner') {
  let sid = speaker_id ? Number(speaker_id) : null;
  if (!sid && name) sid = one('SELECT id FROM speakers WHERE merged_into IS NULL AND lower(name) = lower(?)', name)?.id
    ?? Number(exec('INSERT INTO speakers (name, created_at) VALUES (?, ?)', name, Date.now()).lastInsertRowid);
  if (!sid) throw Object.assign(new Error('speaker_id or name is required'), { code: 400 });
  const prev = one('SELECT speaker_id FROM meeting_speakers WHERE meeting_id = ? AND participant_uuid = ?', meetingId, uuid)?.speaker_id;
  exec("UPDATE meeting_speakers SET speaker_id = ?, method = 'manual' WHERE meeting_id = ? AND participant_uuid = ?", sid, meetingId, uuid);
  // Only the participant's main voice moves; other voices found on the same account keep their own speaker.
  const lines = all('SELECT id, speaker_id, embedding FROM lines WHERE meeting_id = ? AND participant_uuid = ? AND edited = 0 AND (speaker_id IS ? OR speaker_id IS NULL)', meetingId, uuid, prev ?? null);
  for (const l of lines) {
    if (l.speaker_id === sid) continue;
    exec('INSERT INTO history (line_id, at, field, old, new, by) VALUES (?,?,?,?,?,?)', l.id, Date.now(), 'speaker', speakerName(l.speaker_id), speakerName(sid), by);
    exec('UPDATE lines SET speaker_id = ?, updated_at = ? WHERE id = ?', sid, Date.now(), l.id);
    addToCentroid(sid, fromBlob(l.embedding));
  }
  return { speaker_id: sid, lines: lines.length };
}
function renameSpeaker(id, name, by = 'owner') {
  const s = one('SELECT * FROM speakers WHERE id = ?', id);
  if (!s) throw Object.assign(new Error(`no speaker ${id}`), { code: 404 });
  exec('INSERT INTO history (speaker_id, at, field, old, new, by) VALUES (?,?,?,?,?,?)', id, Date.now(), 'speaker_name', s.name, name, by);
  exec('UPDATE speakers SET name = ? WHERE id = ?', name, id);
  return { id, name };
}
function mergeSpeaker(from, into, by = 'owner') {
  const a = one('SELECT * FROM speakers WHERE id = ?', from), b = one('SELECT * FROM speakers WHERE id = ?', into);
  if (!a || !b || from === into) throw Object.assign(new Error('bad speakers'), { code: 400 });
  exec('UPDATE lines SET speaker_id = ? WHERE speaker_id = ?', into, from);
  exec('UPDATE meeting_speakers SET speaker_id = ? WHERE speaker_id = ?', into, from);
  const ca = fromBlob(a.centroid), cb = fromBlob(b.centroid);
  if (ca && cb) exec('UPDATE speakers SET centroid = ?, n = ? WHERE id = ?', toBlob(norm(cb.map((x, i) => x * (b.n || 1) + ca[i] * (a.n || 1)))), (a.n || 0) + (b.n || 0), into);
  else if (ca) exec('UPDATE speakers SET centroid = ?, n = ? WHERE id = ?', a.centroid, a.n, into);
  exec('UPDATE speakers SET merged_into = ? WHERE id = ?', into, from);
  exec('INSERT INTO history (speaker_id, at, field, old, new, by) VALUES (?,?,?,?,?,?)', from, Date.now(), 'merge', a.name, b.name, by);
  return { merged: from, into };
}
function speakers() {
  return all(`SELECT s.id, s.name, s.n AS voice_samples, s.created_at,
    (SELECT COUNT(*) FROM lines l WHERE l.speaker_id = s.id) AS lines,
    (SELECT COUNT(DISTINCT meeting_id) FROM lines l WHERE l.speaker_id = s.id) AS meetings,
    (SELECT MAX(start_ms) FROM lines l WHERE l.speaker_id = s.id) AS last_heard
    FROM speakers s WHERE merged_into IS NULL ORDER BY last_heard DESC`);
}
function search(qs, limit = 50) {
  return all(`SELECT l.id, l.meeting_id, l.start_ms, l.text, s.name AS speaker FROM lines l LEFT JOIN speakers s ON s.id = l.speaker_id
    WHERE l.text LIKE ? ORDER BY l.start_ms DESC LIMIT ?`, `%${qs}%`, limit);
}

// ── MCP ───────────────────────────────────────────────────────────────────────────────────────────
const S = (props, required = []) => ({ type: 'object', properties: props, required, additionalProperties: false });
const md = meetingData({ db, ARCHIVE, one, all, exec });
const drive = driveArchive({ db, ARCHIVE, one, all, exec, transcriptText, md });

const mcpTools = [
  { name: 'list_meetings', description: 'Recorded meetings, newest first, with speakers and transcription progress.',
    inputSchema: S({ limit: { type: 'number' } }), run: (a) => all('SELECT * FROM meetings ORDER BY started_at DESC LIMIT ?', Math.min(a.limit || 20, 200)).map(meetingSummary) },
  { name: 'get_transcript', description: 'Transcript of one meeting (meeting id = call id). format md (default, merged turns), txt, or json (every line with ids, for editing).',
    inputSchema: S({ meeting_id: { type: 'string' }, format: { type: 'string', enum: ['md', 'txt', 'json'] } }, ['meeting_id']), run: (a) => transcriptText(a.meeting_id, a.format) },
  { name: 'search_transcripts', description: 'Find lines containing text across all meetings.',
    inputSchema: S({ query: { type: 'string' }, limit: { type: 'number' } }, ['query']), run: (a) => search(a.query, a.limit) },
  { name: 'get_timeline', description: 'Events of a meeting in seconds from the start of the recording: chat messages, joins/leaves, screen shares, bot actions, plus labels.',
    inputSchema: S({ meeting_id: { type: 'string' } }, ['meeting_id']), run: (a) => ({ media: md.media(a.meeting_id), events: md.timeline(a.meeting_id), labels: md.labels.list(a.meeting_id) }) },
  { name: 'get_notes', description: "The meeting's Markdown notes.", inputSchema: S({ meeting_id: { type: 'string' } }, ['meeting_id']), run: (a) => md.notes.get(a.meeting_id) },
  { name: 'set_notes', description: 'Replace the meeting notes (Markdown). Link a moment of the video with [text](#t=SECONDS); outline part of the frame with [text](#t=SECONDS&box=x,y,w,h) using fractions 0–1 of the frame.',
    inputSchema: S({ meeting_id: { type: 'string' }, markdown: { type: 'string' } }, ['meeting_id', 'markdown']), run: (a) => md.notes.set(a.meeting_id, a.markdown, 'mcp') },
  { name: 'add_label', description: 'Mark a moment (t = seconds into the recording) with a short label on the meeting timeline.',
    inputSchema: S({ meeting_id: { type: 'string' }, t: { type: 'number' }, dur: { type: 'number' }, text: { type: 'string' }, color: { type: 'string' } }, ['meeting_id', 't', 'text']), run: (a) => md.labels.add(a.meeting_id, a, 'mcp') },
  { name: 'list_speakers', description: 'People known by voice: name, lines, meetings, last heard.',
    inputSchema: S({}), run: () => speakers() },
  { name: 'rename_speaker', description: 'Give a speaker a (new) name everywhere.',
    inputSchema: S({ speaker_id: { type: 'number' }, name: { type: 'string' } }, ['speaker_id', 'name']), run: (a) => renameSpeaker(a.speaker_id, a.name, 'mcp') },
  { name: 'merge_speakers', description: 'Two speaker entries are the same person: move everything from one into the other.',
    inputSchema: S({ from_id: { type: 'number' }, into_id: { type: 'number' } }, ['from_id', 'into_id']), run: (a) => mergeSpeaker(a.from_id, a.into_id, 'mcp') },
  { name: 'edit_line', description: 'Fix one transcript line: its text and/or its speaker. Kept in history.',
    inputSchema: S({ line_id: { type: 'number' }, text: { type: 'string' }, speaker_id: { type: 'number' } }, ['line_id']), run: (a) => editLine(a.line_id, a, 'mcp') },
  { name: 'set_meeting_title', description: 'Name a meeting.',
    inputSchema: S({ meeting_id: { type: 'string' }, title: { type: 'string' } }, ['meeting_id', 'title']),
    run: (a) => { exec('UPDATE meetings SET title = ? WHERE id = ?', a.title, a.meeting_id); return { ok: true }; } },
];

// ── HTTP ──────────────────────────────────────────────────────────────────────────────────────────
const STATIC = path.join(path.dirname(new URL(import.meta.url).pathname), 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.wav': 'audio/wav', '.js': 'text/javascript', '.css': 'text/css' };
function sendFile(res, f, type) {
  res.writeHead(200, { 'content-type': type, 'content-length': fs.statSync(f).size, 'cache-control': /^text\/(html|javascript|css)|manifest/.test(type) ? 'private, no-cache' : 'private, max-age=3600' });
  fs.createReadStream(f).pipe(res);
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    if (p === '/healthz') return json(res, 200, { ok: true, version: VERSION, pending: one("SELECT COUNT(*) AS n FROM lines WHERE status = 'pending'").n });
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
      name: 'meetbot-transcript', version: VERSION, tools: mcpTools,
      instructions: 'Transcripts of meetings recorded by MeetBot (meeting id = the call id from meetbot-calls). Speakers are people known across meetings by name and voice. Use get_transcript to read, edit_line / rename_speaker / merge_speakers to fix.',
    });
    let mm;
    if ((mm = p.match(/^\/api\/meetings\/(call_[a-f0-9]+)\/(media|timeline|captions\.vtt|labels|notes)$/))) {
      const [, id, what] = mm;
      if (what === 'media') return json(res, 200, { ...md.media(id), drive: drive.link(id) });
      if (what === 'timeline') return json(res, 200, md.timeline(id));
      if (what === 'captions.vtt') { res.writeHead(200, { 'content-type': 'text/vtt; charset=utf-8', 'cache-control': 'no-store' }); return res.end(md.captions(id)); }
      if (what === 'labels') return json(res, 200, req.method === 'POST' ? md.labels.add(id, await readJson(req)) : md.labels.list(id));
      if (what === 'notes') return json(res, 200, req.method === 'PUT' ? md.notes.set(id, (await readJson(req)).markdown) : md.notes.get(id));
    }
    if ((mm = p.match(/^\/api\/labels\/(\d+)$/))) return json(res, 200, req.method === 'DELETE' ? md.labels.remove(+mm[1]) : md.labels.edit(+mm[1], await readJson(req)));
    if (p === '/api/drive') return json(res, 200, req.method === 'POST' ? (await drive.run(), drive.status()) : drive.status());
    if (p === '/api/meetings') return json(res, 200, all('SELECT * FROM meetings ORDER BY started_at DESC LIMIT 200').map(meetingSummary));
    let m;
    if ((m = p.match(/^\/api\/meetings\/(call_[a-f0-9]+)$/))) {
      if (req.method === 'PATCH') { const b = await readJson(req); exec('UPDATE meetings SET title = ? WHERE id = ?', b.title ?? null, m[1]); }
      return json(res, 200, meeting(m[1]));
    }
    if ((m = p.match(/^\/api\/meetings\/(call_[a-f0-9]+)\/export$/))) {
      const f = url.searchParams.get('format') || 'md';
      const out = transcriptText(m[1], f);
      res.writeHead(200, { 'content-type': f === 'json' ? 'application/json' : 'text/plain; charset=utf-8', 'content-disposition': `inline; filename="${m[1]}.${f}"` });
      return res.end(typeof out === 'string' ? out : JSON.stringify(out, null, 2));
    }
    if ((m = p.match(/^\/api\/meetings\/(call_[a-f0-9]+)\/participants\/([^/]+)$/)) && req.method === 'POST')
      return json(res, 200, setParticipant(m[1], decodeURIComponent(m[2]), await readJson(req)));
    if ((m = p.match(/^\/api\/lines\/(\d+)$/)) && req.method === 'PATCH') return json(res, 200, editLine(+m[1], await readJson(req)));
    if ((m = p.match(/^\/api\/meetings\/(call_[a-f0-9]+)\/retranscribe$/)) && req.method === 'POST') return json(res, 200, retranscribe(m[1]));
    if (p === '/api/lines/retry_failed' && req.method === 'POST') { const n = exec("UPDATE lines SET status = 'pending', tries = 0, error = NULL WHERE status = 'failed'").changes; work(); return json(res, 200, { requeued: n }); }
    if ((m = p.match(/^\/api\/lines\/(\d+)\/retry$/)) && req.method === 'POST') { exec("UPDATE lines SET status = 'pending', tries = 0 WHERE id = ?", +m[1]); work(); return json(res, 200, { ok: true }); }
    if ((m = p.match(/^\/api\/lines\/(\d+)\/history$/))) return json(res, 200, all('SELECT * FROM history WHERE line_id = ? ORDER BY at DESC', +m[1]));
    if ((m = p.match(/^\/api\/lines\/(\d+)\/audio$/))) {
      const l = one('SELECT file FROM lines WHERE id = ?', +m[1]);
      const f = l && path.join(ARCHIVE, l.file);
      if (!f || !f.startsWith(ARCHIVE + '/') || !fs.existsSync(f)) return json(res, 404, { error: 'no audio' });
      return sendFile(res, f, 'audio/wav');
    }
    if (p === '/api/speakers') return json(res, 200, speakers());
    if ((m = p.match(/^\/api\/speakers\/(\d+)$/)) && req.method === 'PATCH') return json(res, 200, renameSpeaker(+m[1], (await readJson(req)).name));
    if ((m = p.match(/^\/api\/speakers\/(\d+)\/merge$/)) && req.method === 'POST') return json(res, 200, mergeSpeaker(+m[1], +(await readJson(req)).into));
    if (p === '/api/search') return json(res, 200, search(url.searchParams.get('q') || ''));
    if (req.method === 'GET') {
      const f = path.join(STATIC, p === '/' ? 'transcript.html' : path.normalize(p));
      if (f.startsWith(STATIC) && fs.existsSync(f) && fs.statSync(f).isFile()) return sendFile(res, f, MIME[path.extname(f)] || 'application/octet-stream');
    }
    json(res, 404, { error: 'not found' });
  } catch (e) {
    console.error(req.method, p, e.message);
    if (!res.headersSent) json(res, e.code >= 400 && e.code < 600 ? e.code : 500, { error: e.message });
  }
}).listen(PORT, () => console.log(`meetbot transcriber ${VERSION} on :${PORT}`));
work().catch(() => {});
