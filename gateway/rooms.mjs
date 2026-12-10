// Rooms and People: meetings recorded by devices in a physical room (or worn by a person) (microphones, cameras, screens) instead of a bot in an
// online call. A room session is a call like any other (platform "room", id call_…): it writes the same archive
// folder (call.json, participants.json, events.jsonl, audio/<device>/<ms>.wav + utterances.jsonl, recording.mp4),
// so the transcriber, speakers, meeting view, notes, Drive archive and MCP work on it unchanged.
//
//   room      a place: name, mic mode (loudest | all), idle auto-stop
//   person    the same thing worn by someone (kind "person", id person_…): a microphone, a camera, a GoPro.
//             A person has one session per day (their day, TZ); devices that are switched on send into it
//             whenever they have something, and files recorded offline are uploaded into the day they were
//             recorded on.
//   upload    a file recorded earlier (historical feed): from a device (POST /api/dev/upload), dropped in the
//             web app, or picked up from a Drive folder. It is placed on the timeline by its capture time and
//             goes into the session of that time (a room: the session it overlaps, or a new one; a person: that day).
//   device    belongs to a room; capabilities audio / cam / screen; its own token (Bearer or ?token=)
//   session   one room meeting; any device or the web app starts / stops it; every other device of the room
//             learns it on its next poll (or at once over its websocket) and starts sending what it is asked for
//   track     what a device sends during a session: raw PCM audio (websocket or POST), or media chunks
//             (WebM / MP4 from MediaRecorder: cam, screen, av, audio) posted in order
//
// Device API (all under /api/dev, device token):
//   GET  /api/dev/poll?wait=25&session=<id|none>&after=<cmd seq>   long poll: state + pending commands
//   WS   /api/dev/ws                                              the same state, pushed; send {type:ack|hb|start|stop}
//   POST /api/dev/start · /api/dev/stop                           start / stop the room's session
//   POST /api/dev/hb {battery, rssi, level, streaming}            heartbeat (poll counts as one too)
//   WS   /api/dev/audio?session=&rate=16000                      binary frames: 16-bit LE mono PCM
//   POST /api/dev/audio?session=&rate=&t=                         the same, one chunk per request
//   POST /api/dev/media?session=&track=cam|screen|av|audio&seg=&seq=&t0=   body = next MediaRecorder chunk
//   POST /api/dev/media/end?session=&track=&seg=                 a media segment is finished
//   POST /api/dev/enable {on, caps?}                              the device switches itself on / off (Start / Stop on the device)
//   POST /api/dev/ack {seq, result}                               a command was carried out
//   GET  /api/dev/blob/<name>                                     files commands point at (speech audio)
//   POST /api/dev/upload?uid=&seq=&last=1&name=&mime=&t0=&last_modified=   a recorded file, in chunks (≤ 64 MB each,
//        in order, seq 0, 1, 2…; last=1 on the final one). t0 = when recording started (ms); else the file's own
//        creation time, else last_modified − duration. Same uid again = the same file (resumes / is not imported twice).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { gapi, googleReady, botEmail } from './google.mjs';
import { EMPTY_MS, PAD_MS } from './trim.mjs';

const RATE = 16000, SIL_MS = 700, MAX_MS = 25000, MIN_MS = 400, RMS_ON = 350;
const HOLD_MS = 3000;          // an utterance waits this long for overlapping ones from other mics
const KEEP_MS = 30_000;        // kept lines stay comparison partners this long (a far mic over a slow network closes late)
const ONLINE_MS = 45_000;      // a device is online when it polled / sent within this window
const GRACE_MS = 10_000;       // after Stop, devices still deliver their last chunks (MediaRecorder flushes on stop)
const TRACKS = new Set(['cam', 'screen', 'av', 'audio']);
const HI_RATE = 48000; // the recording's sound (full band); speech-to-text and raw device mics run at 16 kHz
const EXT = (mime) => (/mp4/.test(mime) ? 'mp4' : /ogg/.test(mime) ? 'ogg' : 'webm');
const id = (p) => `${p}_${crypto.randomBytes(6).toString('hex')}`;
const SPACE = '(?:room|person)_[a-f0-9]+';
// A person's day runs in this time zone.
const TZ = process.env.MEETBOT_TZ || process.env.TZ || 'Asia/Kolkata';
const dayOf = (ms) => new Date(ms).toLocaleDateString('en-CA', { timeZone: TZ });
function tzOffset(ms) {
  const p = new Intl.DateTimeFormat('en-US', { timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(ms));
  const g = (t) => +p.find((x) => x.type === t).value;
  return Date.UTC(g('year'), g('month') - 1, g('day'), g('hour'), g('minute'), g('second')) - Math.floor(ms / 1000) * 1000;
}
const dayStart = (day) => { const u = Date.parse(day + 'T00:00:00Z'); return u - tzOffset(u); };
const DAY_RE = /^day-(\d{4}-\d{2}-\d{2})$/;
const err = (code, m) => Object.assign(new Error(m), { code });

export function rooms({ db, ARCHIVE, STATE_DIR, PUBLIC, q, callDir, append, writeJson, saveMeta, publish, people, tts, log = console.log }) {
  db.exec(`CREATE TABLE IF NOT EXISTS rooms (id TEXT PRIMARY KEY, name TEXT, mic_mode TEXT DEFAULT 'loudest', idle_stop_min INTEGER DEFAULT 10, created_at INTEGER);
    CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, room_id TEXT, name TEXT, caps TEXT, gen INTEGER DEFAULT 1, created_at INTEGER, last_seen INTEGER, info TEXT);
    CREATE TABLE IF NOT EXISTS tracks (call_id TEXT, device_id TEXT, kind TEXT, seg TEXT, mime TEXT, file TEXT, start_ms INTEGER, end_ms INTEGER, bytes INTEGER DEFAULT 0, next_seq INTEGER DEFAULT 0,
      PRIMARY KEY (call_id, device_id, kind, seg));
    CREATE TABLE IF NOT EXISTS commands (seq INTEGER PRIMARY KEY AUTOINCREMENT, device_id TEXT, type TEXT, body TEXT, created_at INTEGER, acked_at INTEGER, result TEXT);`);
  for (const col of ['room_id TEXT', 'started_by TEXT']) { try { db.exec(`ALTER TABLE calls ADD COLUMN ${col}`); } catch {} }
  try { db.exec("ALTER TABLE rooms ADD COLUMN clean TEXT DEFAULT 'noise'"); } catch {}
  for (const col of ["kind TEXT DEFAULT 'room'", 'drive_folder TEXT', 'drive_name TEXT']) { try { db.exec(`ALTER TABLE rooms ADD COLUMN ${col}`); } catch {} }
  try { db.exec('ALTER TABLE devices ADD COLUMN enabled INTEGER DEFAULT 1'); } catch {}
  try { db.exec('ALTER TABLE calls ADD COLUMN day TEXT'); } catch {}
  db.exec(`CREATE TABLE IF NOT EXISTS imports (id TEXT PRIMARY KEY, room_id TEXT, device_id TEXT, source TEXT, ref TEXT, name TEXT, mime TEXT,
      status TEXT, error TEXT, call_id TEXT, start_ms INTEGER, end_ms INTEGER, bytes INTEGER, hint TEXT, created_at INTEGER, done_at INTEGER);
    CREATE UNIQUE INDEX IF NOT EXISTS imports_ref ON imports (source, ref);
    CREATE INDEX IF NOT EXISTS imports_room ON imports (room_id, created_at);`);
  // recording clean-up per room: off | noise (DeepFilterNet) | noise+echo (WPE dereverberation, then DeepFilterNet)
  const CLEAN = { off: 'none', noise: 'df', 'noise+echo': 'wpe+df' };
  const EMBEDDER = process.env.EMBEDDER_URL || 'http://embedder:8090';
  const one = (s, ...a) => db.prepare(s).get(...a);
  const all = (s, ...a) => db.prepare(s).all(...a);
  const exec = (s, ...a) => db.prepare(s).run(...a);
  const BLOBS = path.join(STATE_DIR, 'blobs');
  fs.mkdirSync(BLOBS, { recursive: true });

  // ── tokens: derived, so the QR on the wall stays the same until you rotate it ────────────────────
  const SECRET = process.env.DEVICE_SECRET || process.env.SESSION_SECRET || 'dev-secret';
  const mac = (dev, gen) => crypto.createHmac('sha256', SECRET).update(`device:${dev}:${gen}`).digest('base64url').slice(0, 32);
  const tokenOf = (d) => `mbd_${d.id.slice(4)}_${d.gen}_${mac(d.id, d.gen)}`;
  function deviceFor(token) {
    const m = /^mbd_([a-f0-9]{12})_(\d+)_([A-Za-z0-9_-]{32})$/.exec(token || '');
    if (!m) return null;
    const d = one('SELECT * FROM devices WHERE id = ?', 'dev_' + m[1]);
    if (!d || String(d.gen) !== m[2]) return null;
    const a = Buffer.from(mac(d.id, d.gen)), b = Buffer.from(m[3]);
    return a.length === b.length && crypto.timingSafeEqual(a, b) ? d : null;
  }
  const bearer = (req, url) => (req.headers.authorization || '').replace(/^Bearer /, '') || url.searchParams.get('token') || '';

  // ── model ─────────────────────────────────────────────────────────────────────────────────────────
  const caps = (d) => { try { return { audio: true, cam: false, screen: false, ...JSON.parse(d.caps || '{}') } } catch { return { audio: true, cam: false, screen: false }; } };
  const needRoom = (rid) => one('SELECT * FROM rooms WHERE id = ?', rid) || (() => { throw err(404, `no room or person ${rid}`); })();
  const isPerson = (r) => r?.kind === 'person';
  const kindOfCall = (c) => one('SELECT kind FROM rooms WHERE id = ?', c?.room_id)?.kind || 'room';
  const enabled = (d) => d.enabled !== 0;
  const needDev = (did) => one('SELECT * FROM devices WHERE id = ?', did) || (() => { throw err(404, `no device ${did}`); })();
  const liveSession = (rid) => one(`SELECT * FROM calls WHERE room_id = ? AND platform = 'room' AND state = 'joined_recording' ORDER BY created_at DESC LIMIT 1`, rid);

  const rt = new Map(); // device id → { waiters:Set, sockets:Set, level, streaming, lastData }
  const R = (did) => { if (!rt.has(did)) rt.set(did, { waiters: new Set(), sockets: new Set(), level: 0, streaming: {}, lastData: 0, info: {} }); return rt.get(did); };
  const online = (d) => (d.last_seen || 0) > Date.now() - ONLINE_MS || R(d.id).sockets.size > 0;
  const seen = (d) => exec('UPDATE devices SET last_seen = ? WHERE id = ?', Date.now(), d.id);

  // How noisy a mic is: background (10th percentile of the last 30 s of levels) vs speech (90th), in dB.
  // < 12 dB: speech barely above the room noise (fan, AC, traffic, a far phone hearing the room's echo).
  function noiseOf(r) {
    if (!r.hist || r.hist.length < 50) return null;
    const v = [...r.hist].sort((a, b) => a - b), lo = Math.max(1, v[Math.floor(v.length * 0.1)]), hi = Math.max(1, v[Math.floor(v.length * 0.9)]);
    const snr = Math.round(20 * Math.log10(hi / lo));
    return { snr_db: snr, floor: Math.round(lo), verdict: snr < 12 ? 'noisy' : snr < 20 ? 'fair' : 'clean' };
  }
  function publicDevice(d) {
    const r = R(d.id);
    let info = {}; try { info = JSON.parse(d.info || '{}'); } catch {}
    return { id: d.id, room_id: d.room_id, name: d.name, caps: caps(d), enabled: enabled(d), online: online(d), last_seen: d.last_seen, level: r.level, streaming: r.streaming, info, created_at: d.created_at, noise: r.streaming?.audio && online(d) ? noiseOf(r) : null };
  }
  function publicSession(c) {
    if (!c) return null;
    const tr = all('SELECT device_id, kind, seg, mime, start_ms, end_ms, bytes FROM tracks WHERE call_id = ? ORDER BY start_ms', c.id);
    const lines = (() => { try { return fs.readFileSync(path.join(callDir(c), 'utterances.jsonl'), 'utf8').split('\n').filter(Boolean).length; } catch { return 0; } })();
    const rec = fs.existsSync(path.join(callDir(c), 'recording.mp4'));
    return { id: c.id, room_id: c.room_id, day: c.day || null, title: c.title, state: c.state, live: c.state === 'joined_recording', started_at: c.joined_at || c.created_at, ended_at: c.ended_at, started_by: c.started_by, tracks: tr, utterances: lines, recording: rec, composing: composing.has(c.id), folder: c.dir };
  }
  function publicRoom(r, { sessions = 0 } = {}) {
    const devs = all('SELECT * FROM devices WHERE room_id = ? ORDER BY created_at', r.id).map(publicDevice);
    const out = { id: r.id, kind: r.kind || 'room', name: r.name, mic_mode: r.mic_mode, clean: r.clean || 'noise', idle_stop_min: r.idle_stop_min, created_at: r.created_at, devices: devs, live: publicSession(liveSession(r.id)),
      drive_folder: r.drive_folder || null, drive_name: r.drive_name || null, bot_email: botEmail || null, tz: TZ };
    if (sessions) {
      out.sessions = all(`SELECT * FROM calls WHERE room_id = ? AND platform = 'room' ORDER BY ${isPerson(r) ? 'day DESC, created_at DESC' : 'created_at DESC'} LIMIT ?`, r.id, sessions).map(publicSession);
      out.imports = all('SELECT id, device_id, source, name, status, error, call_id, start_ms, end_ms, bytes, created_at, done_at FROM imports WHERE room_id = ? ORDER BY created_at DESC LIMIT 30', r.id);
    }
    else out.session_count = one(`SELECT COUNT(*) AS n FROM calls WHERE room_id = ? AND platform = 'room'`, r.id).n;
    return out;
  }

  const list = (kind = 'room') => all("SELECT * FROM rooms WHERE COALESCE(kind, 'room') = ? ORDER BY created_at", kind).map((r) => publicRoom(r));
  const get = (rid) => publicRoom(needRoom(rid), { sessions: 100 });
  function create({ name, kind = 'room' }) {
    if (!name?.trim()) throw err(400, 'name is required');
    kind = kind === 'person' ? 'person' : 'room';
    const r = { id: id(kind), name: name.trim().slice(0, 80) };
    // a person: idle auto-stop off (their day ends at midnight), every mic kept (one voice, many devices = loudest still wins)
    exec('INSERT INTO rooms (id, name, kind, idle_stop_min, created_at) VALUES (?,?,?,?,?)', r.id, r.name, kind, kind === 'person' ? 0 : 10, Date.now());
    return get(r.id);
  }
  function update(rid, b) {
    const r = needRoom(rid);
    const name = b.name?.trim() ? b.name.trim().slice(0, 80) : r.name;
    const mode = ['loudest', 'all'].includes(b.mic_mode) ? b.mic_mode : r.mic_mode;
    const cl = Object.hasOwn(CLEAN, b.clean || '') ? b.clean : (r.clean || 'noise');
    const idle = Number.isFinite(+b.idle_stop_min) && b.idle_stop_min !== null && b.idle_stop_min !== undefined ? Math.max(0, Math.min(240, Math.round(+b.idle_stop_min))) : r.idle_stop_min;
    exec('UPDATE rooms SET name = ?, mic_mode = ?, idle_stop_min = ?, clean = ? WHERE id = ?', name, mode, idle, cl, rid);
    notifyRoom(rid);
    return get(rid);
  }
  // A Drive folder to watch for recordings (shared with the bot's Google account).
  async function setDrive(rid, folder) {
    needRoom(rid);
    if (!folder) { exec('UPDATE rooms SET drive_folder = NULL, drive_name = NULL WHERE id = ?', rid); return get(rid); }
    const fid = (/folders\/([\w-]{10,})/.exec(folder) || /[?&]id=([\w-]{10,})/.exec(folder) || /^([\w-]{10,})$/.exec(folder.trim()) || [])[1];
    if (!fid) throw err(400, 'paste a Drive folder link');
    if (!googleReady()) throw err(409, 'Google is not set up on this server (README › Calendar and Drive)');
    let f;
    try { f = await gapi('GET', `https://www.googleapis.com/drive/v3/files/${fid}?fields=id,name,mimeType&supportsAllDrives=true`); }
    catch (e) { throw err(400, `can't open that folder as ${botEmail}: share it with ${botEmail} (viewer is enough). ${e.message}`.slice(0, 300)); }
    if (f.mimeType !== 'application/vnd.google-apps.folder') throw err(400, 'that link is a file, not a folder');
    exec('UPDATE rooms SET drive_folder = ?, drive_name = ? WHERE id = ?', fid, f.name, rid);
    driveScan().catch(() => {});
    return get(rid);
  }
  function remove(rid) {
    needRoom(rid);
    if (liveSession(rid)) throw err(409, 'stop the live session first');
    for (const d of all('SELECT id FROM devices WHERE room_id = ?', rid)) removeDevice(d.id);
    exec('DELETE FROM rooms WHERE id = ?', rid);
    return { ok: true };
  }
  function addDevice(rid, { name, caps: c }) {
    needRoom(rid);
    const d = { id: id('dev'), name: (name || '').trim().slice(0, 80) || 'Device' };
    exec('INSERT INTO devices (id, room_id, name, caps, gen, created_at) VALUES (?,?,?,?,1,?)', d.id, rid, d.name, JSON.stringify(cleanCaps(c)), Date.now());
    return withToken(needDev(d.id));
  }
  const cleanCaps = (c = {}) => ({ audio: c.audio !== false, cam: !!c.cam, screen: !!c.screen });
  function updateDevice(did, b) {
    const d = needDev(did);
    if (b.room_id && b.room_id !== d.room_id) needRoom(b.room_id);
    const en = typeof b.enabled === 'boolean' ? (b.enabled ? 1 : 0) : (d.enabled ?? 1);
    exec('UPDATE devices SET name = ?, caps = ?, room_id = ?, enabled = ? WHERE id = ?', b.name?.trim() ? b.name.trim().slice(0, 80) : d.name, JSON.stringify(b.caps ? cleanCaps(b.caps) : caps(d)), b.room_id || d.room_id, en, did);
    notify(did);
    return publicDevice(needDev(did));
  }
  function removeDevice(did) {
    needDev(did);
    const r = R(did);
    for (const ws of r.sockets) try { ws.close(4001, 'device removed'); } catch {}
    for (const w of r.waiters) w();
    rt.delete(did);
    exec('DELETE FROM devices WHERE id = ?', did);
    exec('DELETE FROM commands WHERE device_id = ?', did);
    return { ok: true };
  }
  function rotate(did) {
    const d = needDev(did);
    exec('UPDATE devices SET gen = gen + 1 WHERE id = ?', did);
    for (const ws of R(did).sockets) try { ws.close(4001, 'token rotated'); } catch {}
    return withToken(needDev(d.id));
  }
  function withToken(d) {
    const token = tokenOf(d);
    // The example device page reads server + token from the fragment (never sent to a server or logged).
    const pageUrl = `${PUBLIC}/device/#${new URLSearchParams({ server: PUBLIC, token })}`;
    return { ...publicDevice(d), token, page_url: pageUrl };
  }

  // ── sessions ──────────────────────────────────────────────────────────────────────────────────────
  // A person's session for one day (created on first use). Today's runs live until the day is over; an
  // earlier day's is created ended (an upload of an old recording) and is rebuilt after new data.
  function daySession(r, day, by = 'device') {
    const c = one(`SELECT * FROM calls WHERE room_id = ? AND platform = 'room' AND day = ? ORDER BY created_at LIMIT 1`, r.id, day);
    if (c) return c;
    const cid = 'call_' + crypto.randomBytes(6).toString('hex'), now = Date.now(), t0 = dayStart(day), today = day === dayOf(now);
    const row0 = { id: cid, dir: `${day}-${cid}` };
    fs.mkdirSync(callDir(row0), { recursive: true });
    const title = `${r.name} · ${new Date(t0 + 12 * 3600_000).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: TZ })}`;
    q.insert.run(cid, null, `person:${r.id}`, 'room', r.name, today ? 'joined_recording' : 'ended', now, row0.dir, JSON.stringify({ person: r.id, day }));
    exec('UPDATE calls SET joined_at = ?, recording_start_ms = ?, title = ?, room_id = ?, started_by = ?, day = ?, ended_at = ? WHERE id = ?', t0, t0, title, r.id, by, day, today ? null : t0 + 86400_000, cid);
    const row = q.get.get(cid);
    saveMeta(row);
    append(row, 'events.jsonl', { type: 'bot.state_change', at: now, data: { new_state: row.state, old_state: 'ready', event_type: 'person_day', by } });
    publish(cid, 'state', { state: row.state, room_id: r.id, by });
    log(`person ${r.id}: day ${day} → ${cid}`);
    if (today) notifyRoom(r.id);
    return row;
  }
  // A room's session that covers [a, b], or a new (already ended) one for an uploaded recording.
  function roomSessionAt(r, a, b) {
    const c = one(`SELECT * FROM calls WHERE room_id = ? AND platform = 'room' AND joined_at <= ? AND COALESCE(ended_at, ?) >= ? ORDER BY joined_at DESC LIMIT 1`, r.id, b, Date.now(), a);
    if (c) return c;
    const cid = 'call_' + crypto.randomBytes(6).toString('hex');
    const row0 = { id: cid, dir: `${dayOf(a)}-${cid}` };
    fs.mkdirSync(callDir(row0), { recursive: true });
    const title = `${r.name} · ${new Date(a).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: TZ })} (uploaded)`;
    q.insert.run(cid, null, `room:${r.id}`, 'room', r.name, 'ended', Date.now(), row0.dir, JSON.stringify({ room: r.id, uploaded: true }));
    exec('UPDATE calls SET joined_at = ?, recording_start_ms = ?, title = ?, room_id = ?, started_by = ?, ended_at = ? WHERE id = ?', a, a, title, r.id, 'upload', b, cid);
    const row = q.get.get(cid);
    saveMeta(row);
    append(row, 'events.jsonl', { type: 'bot.state_change', at: Date.now(), data: { new_state: 'ended', old_state: 'ready', event_type: 'room_upload' } });
    return row;
  }
  function start(rid, by = 'app') {
    const r = needRoom(rid);
    if (isPerson(r)) { const c = daySession(r, dayOf(Date.now()), by); if (c.state !== 'joined_recording') reopen(c); return publicSession(q.get.get(c.id)); }
    const cur = liveSession(rid);
    if (cur) return publicSession(cur);
    const cid = 'call_' + crypto.randomBytes(6).toString('hex');
    const now = Date.now();
    const c = { id: cid, dir: `${new Date(now).toISOString().slice(0, 10)}-${cid}` };
    fs.mkdirSync(callDir(c), { recursive: true });
    const title = `${r.name} · ${new Date(now).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: process.env.TZ || 'Asia/Kolkata' })}`;
    q.insert.run(cid, null, `room:${rid}`, 'room', r.name, 'joined_recording', now, c.dir, JSON.stringify({ room: rid }));
    exec('UPDATE calls SET joined_at = ?, recording_start_ms = ?, title = ?, room_id = ?, started_by = ? WHERE id = ?', now, now, title, rid, by, cid);
    const row = q.get.get(cid);
    saveMeta(row);
    append(row, 'events.jsonl', { type: 'bot.state_change', at: now, data: { new_state: 'joined_recording', old_state: 'ready', event_type: 'room_session_start', by } });
    publish(cid, 'state', { state: 'joined_recording', room_id: rid, by });
    log(`room ${rid}: session ${cid} started by ${by}`);
    notifyRoom(rid);
    return publicSession(row);
  }
  // today's person session that was finished early takes data again
  function reopen(c) {
    if (c.day !== dayOf(Date.now())) return;
    exec(`UPDATE calls SET state = 'joined_recording', ended_at = NULL WHERE id = ?`, c.id);
    saveMeta(q.get.get(c.id)); notifyRoom(c.room_id);
  }
  function stop(rid, by = 'app') {
    needRoom(rid);
    const c = liveSession(rid);
    if (!c) throw err(409, 'no live session in this room');
    return stopCall(c, by);
  }
  function stopCall(c, by) {
    const now = Date.now();
    exec(`UPDATE calls SET state = 'ended', ended_at = ? WHERE id = ?`, now, c.id);
    const row = q.get.get(c.id);
    for (const [uuid, p] of Object.entries(people(c.id))) if (!p.left_at) { p.left_at = now; append(row, 'events.jsonl', { type: 'participant_events.join_leave', at: now, data: { event_type: 'leave', participant_uuid: uuid, participant_name: p.name } }); }
    writeJson(row, 'participants.json', people(c.id));
    append(row, 'events.jsonl', { type: 'bot.state_change', at: now, data: { new_state: 'ended', old_state: 'joined_recording', event_type: 'room_session_stop', by } });
    saveMeta(row);
    publish(c.id, 'state', { state: 'ended', room_id: c.room_id, by });
    log(`room ${c.room_id}: session ${c.id} stopped by ${by}`);
    notifyRoom(c.room_id);
    composing.add(c.id);
    setTimeout(() => finalize(c.id, now), GRACE_MS);
    return publicSession(q.get.get(c.id));
  }
  // After the grace window: close every input of the session, write the last lines, build the recording.
  function finalize(cid, endedAt) {
    for (const [k, s] of sinks) if (s.call === cid) { s.close(); sinks.delete(k); }
    for (const [k, dec] of decoders) if (k.startsWith(cid + '|')) { dec.end(); decoders.delete(k); }
    exec('UPDATE tracks SET end_ms = COALESCE(end_ms, ?) WHERE call_id = ?', endedAt, cid);
    setTimeout(() => {
      flushPending(cid, true);
      const row = q.get.get(cid);
      compose(cid).catch((e) => { log(`compose ${cid}: ${e.message}`); append(row, 'events.jsonl', { type: 'recording_missing', at: Date.now(), error: e.message.slice(0, 300) }); composing.delete(cid); });
    }, 1500);
  }
  function sessionFor(d, sid) {
    const r = one('SELECT * FROM rooms WHERE id = ?', d.room_id);
    if (isPerson(r)) {
      // "day-YYYY-MM-DD" (what the device was told) or a real session id of this person; today by default
      const m = DAY_RE.exec(sid || '');
      let c = m || !sid ? null : q.get.get(sid);
      if (c && c.room_id !== r.id) throw err(404, 'no such session for this person');
      if (!c) { const day = m?.[1] || dayOf(Date.now()); if (Math.abs(dayStart(day) - Date.now()) > 3 * 86400_000) throw err(409, 'live data only for today; upload older recordings'); c = daySession(r, day); }
      if (c.state !== 'joined_recording') dirty.set(c.id, Date.now());
      return c;
    }
    const c = sid ? q.get.get(sid) : liveSession(d.room_id);
    if (!c || c.room_id !== d.room_id) throw err(404, 'no such session for this room');
    // a session that just ended still takes the devices' last chunks for a few seconds
    if (c.state !== 'joined_recording' && !(c.ended_at && Date.now() - c.ended_at < GRACE_MS)) throw err(409, 'session has ended');
    return c;
  }

  // ── device state, long poll, websocket push ──────────────────────────────────────────────────────
  function stateFor(d, after = 0) {
    const r = one('SELECT * FROM rooms WHERE id = ?', d.room_id);
    const person = isPerson(r), on = enabled(d);
    const s = person ? null : liveSession(d.room_id);
    const c = caps(d);
    const today = dayOf(Date.now());
    const cmds = all('SELECT seq, type, body, created_at FROM commands WHERE device_id = ? AND acked_at IS NULL AND seq > ? AND created_at > ? ORDER BY seq LIMIT 20', d.id, after, Date.now() - 3600_000)
      .map((x) => ({ seq: x.seq, type: x.type, ...JSON.parse(x.body || '{}'), created_at: x.created_at }));
    return {
      type: 'state', server_time: Date.now(),
      device: { id: d.id, name: d.name, caps: c, enabled: on },
      room: r ? { id: r.id, name: r.name, kind: r.kind || 'room' } : null,
      // a person's devices send whenever they are switched on, into the day's session
      session: person ? (on ? { id: `day-${today}`, day: today, started_at: dayStart(today), started_by: 'day' } : null) : s ? { id: s.id, started_at: s.joined_at || s.created_at, started_by: s.started_by } : null,
      record: person ? on : !!s && on,
      enabled: on,
      want: Object.fromEntries(['audio', 'cam', 'screen'].map((k) => [k, (person ? on : !!s && on) && c[k]])),
      upload: { path: 'api/dev/upload', chunk_bytes: 8 << 20 },
      audio: { rate: RATE, format: 's16le', channels: 1 },
      commands: cmds,
    };
  }
  function notify(did) {
    const r = rt.get(did); if (!r) return;
    for (const w of r.waiters) w();
    r.waiters.clear();
    if (r.sockets.size) { const d = one('SELECT * FROM devices WHERE id = ?', did); if (d) { const s = JSON.stringify(stateFor(d)); for (const ws of r.sockets) if (ws.readyState === 1) ws.send(s); } }
  }
  function notifyRoom(rid) { for (const d of all('SELECT id FROM devices WHERE room_id = ?', rid)) notify(d.id); }

  async function poll(d, url) {
    seen(d);
    const wait = Math.max(0, Math.min(55, +url.searchParams.get('wait') || 0)) * 1000;
    const known = url.searchParams.get('session') ?? null;
    const after = +url.searchParams.get('after') || 0;
    let st = stateFor(d, after);
    const changed = () => known === null || (st.session?.id || 'none') !== known || st.commands.length > 0;
    if (!wait || changed()) return st;
    await new Promise((res) => {
      const r = R(d.id);
      const t = setTimeout(done, wait);
      function done() { clearTimeout(t); r.waiters.delete(done); res(); }
      r.waiters.add(done);
    });
    return stateFor(needDev(d.id), after);
  }

  function heartbeat(d, b = {}) {
    seen(d);
    const r = R(d.id);
    if (Number.isFinite(+b.level)) r.level = Math.max(0, Math.min(1, +b.level));
    if (b.streaming && typeof b.streaming === 'object') r.streaming = { audio: !!b.streaming.audio, cam: !!b.streaming.cam, screen: !!b.streaming.screen };
    const info = {};
    for (const k of ['battery', 'rssi', 'ua', 'firmware', 'ip', 'note']) if (b[k] !== undefined) info[k] = typeof b[k] === 'string' ? b[k].slice(0, 200) : b[k];
    if (Object.keys(info).length) { let old = {}; try { old = JSON.parse(d.info || '{}'); } catch {} exec('UPDATE devices SET info = ? WHERE id = ?', JSON.stringify({ ...old, ...info }), d.id); }
    return { ok: true, server_time: Date.now() };
  }

  function ack(d, { seq, result }) {
    const x = exec('UPDATE commands SET acked_at = ?, result = ? WHERE seq = ? AND device_id = ? AND acked_at IS NULL', Date.now(), result === undefined ? null : JSON.stringify(result).slice(0, 2000), +seq, d.id);
    return { ok: x.changes > 0 };
  }

  // ── commands to devices (from the app or an agent) ───────────────────────────────────────────────
  async function command(target, body = {}) {
    const type = String(body.type || '').trim();
    if (!/^[a-z][a-z0-9_.-]{0,40}$/.test(type)) throw err(400, 'type is required (e.g. speak, play, message, start, stop, or your own)');
    const { type: _t, to, ...rest } = body;
    let payload = rest;
    if (type === 'speak') {
      if (!rest.text) throw err(400, 'text is required');
      const wav = await tts(rest.text, rest.lang, rest.voice);
      const name = `${crypto.randomBytes(8).toString('hex')}.wav`;
      fs.writeFileSync(path.join(BLOBS, name), wav);
      payload = { text: rest.text, url: `api/dev/blob/${name}`, mime: 'audio/wav' };
    }
    const devs = target.device ? [needDev(target.device)] : all('SELECT * FROM devices WHERE room_id = ?', needRoom(target.room).id)
      .filter((d) => !to || (to === 'online' ? online(d) : caps(d)[to]));
    const out = [];
    for (const d of devs) {
      const r = exec('INSERT INTO commands (device_id, type, body, created_at) VALUES (?,?,?,?)', d.id, type === 'speak' ? 'play' : type, JSON.stringify(payload), Date.now());
      out.push({ device_id: d.id, seq: Number(r.lastInsertRowid) });
      notify(d.id);
    }
    const live = liveSession(devs[0]?.room_id || target.room);
    if (live) append(live, 'events.jsonl', { type: 'emit', kind: type, text: payload.text, at: Date.now(), devices: out.map((o) => o.device_id) });
    return { ok: true, sent: out };
  }
  const commandLog = (did, n = 30) => all('SELECT seq, type, body, created_at, acked_at, result FROM commands WHERE device_id = ? ORDER BY seq DESC LIMIT ?', did, n)
    .map((x) => ({ seq: x.seq, type: x.type, ...JSON.parse(x.body || '{}'), created_at: x.created_at, acked_at: x.acked_at, result: x.result ? JSON.parse(x.result) : null }));

  // ── audio: per-device segmenter + "loudest mic wins" across the room ─────────────────────────────
  // A sink turns one device's PCM into utterances (one WAV per spoken sentence) and keeps the whole stream
  // (media/<device>-mic-<start>.pcm) for the recording. Its clock is the sample count from the first frame,
  // re-anchored to the arrival time when the stream had a gap.
  const sinks = new Map(); // `${call}|${device}` → sink
  const pending = new Map(); // call → [{ u, rms, wav, dev, hold }]
  const kept = new Map();    // call → [{ u, rms, at }] lines already written, for late duplicates
  function sink(c, d) {
    const k = `${c.id}|${d.id}`;
    if (sinks.has(k)) return sinks.get(k);
    const s = { call: c.id, dev: d.id, anchor: 0, samples: 0, file: null, fd: null, seg: { open: false, parts: [], bytes: 0, start: 0, lastLoud: 0, sum: 0, n: 0 } };
    s.write = (pcm, arrival = Date.now(), at = null) => {
      if (pcm.length < 2) return;
      if (pcm.length & 1) pcm = pcm.subarray(0, pcm.length - 1);
      const dur = (pcm.length / 2 / RATE) * 1000;
      const expect = s.anchor + (s.samples / RATE) * 1000;
      const start = at ?? arrival - dur;
      if (!s.anchor || Math.abs(start - expect) > 1500) { // first frame or a gap: new anchor + new file
        closeSeg(c, d, s);
        s.anchor = Math.round(start); s.samples = 0;
        if (s.fd) fs.closeSync(s.fd);
        const rel = path.join('media', `${d.id}-mic-${s.anchor}.pcm`);
        fs.mkdirSync(path.join(callDir(c), 'media'), { recursive: true });
        s.fd = fs.openSync(path.join(callDir(c), rel), 'a'); s.file = rel;
        exec('INSERT OR IGNORE INTO tracks (call_id, device_id, kind, seg, mime, file, start_ms) VALUES (?,?,?,?,?,?,?)', c.id, d.id, 'mic', String(s.anchor), 'audio/L16;rate=16000', rel, s.anchor);
      }
      fs.writeSync(s.fd, pcm);
      const t = s.anchor + (s.samples / RATE) * 1000;
      s.samples += pcm.length / 2;
      exec('UPDATE tracks SET bytes = bytes + ?, end_ms = ? WHERE call_id = ? AND device_id = ? AND kind = ? AND seg = ?', pcm.length, Math.round(s.anchor + (s.samples / RATE) * 1000), c.id, d.id, 'mic', String(s.anchor));
      const r = R(d.id); r.lastData = Date.now();
      // 100 ms frames for the level meter and the segmenter
      for (let i = 0; i < pcm.length; i += 3200) {
        const fr = pcm.subarray(i, Math.min(i + 3200, pcm.length));
        const v = rms(fr);
        r.level = Math.min(1, v / 6000);
        (r.hist ||= []).push(v); if (r.hist.length > 300) r.hist.shift();   // last 30 s of 100 ms levels
        feedSeg(c, d, s, fr, v, t + (i / 2 / RATE) * 1000);
      }
      if ((!people(c.id)[d.id]?.joined_at || people(c.id)[d.id]?.left_at) && q.get.get(c.id)?.state === 'joined_recording') joined(c, d);
    };
    s.close = () => { closeSeg(c, d, s); if (s.fd) { fs.closeSync(s.fd); s.fd = null; } };
    sinks.set(k, s);
    return s;
  }
  function joined(c, d) {
    const p = people(c.id);
    p[d.id] = { ...(p[d.id] || {}), name: d.name, joined_at: p[d.id]?.joined_at || Date.now(), left_at: undefined, device: true };
    writeJson(c, 'participants.json', p);
    append(c, 'events.jsonl', { type: 'participant_events.join_leave', at: Date.now(), data: { event_type: 'join', participant_uuid: d.id, participant_name: d.name } });
    publish(c.id, 'participant', { event: 'join', participant_uuid: d.id, name: d.name });
  }
  function rms(buf) { let s = 0; const n = buf.length >> 1; for (let i = 0; i < n; i++) { const v = buf.readInt16LE(i * 2); s += v * v; } return n ? Math.sqrt(s / n) : 0; }
  function feedSeg(c, d, s, fr, v, t) {
    const g = s.seg, loud = v > RMS_ON;
    if (!g.open && !loud) return;
    if (!g.open) Object.assign(g, { open: true, start: t, parts: [], bytes: 0, sum: 0, n: 0 });
    g.parts.push(Buffer.from(fr)); g.bytes += fr.length; g.sum += v; g.n++;
    if (loud) g.lastLoud = t;
    if (t - g.lastLoud > SIL_MS || (g.bytes / 2 / RATE) * 1000 > MAX_MS) closeSeg(c, d, s);
  }
  function closeSeg(c, d, s) {
    const g = s.seg; if (!g.open) return;
    g.open = false;
    const pcm = Buffer.concat(g.parts); g.parts = []; g.bytes = 0;
    const ms = (pcm.length / 2 / RATE) * 1000;
    if (ms < MIN_MS) return;
    const u = { participant_uuid: d.id, name: d.name, start_ms: Math.round(g.start), end_ms: Math.round(g.start + ms) };
    if (!pending.has(c.id)) pending.set(c.id, []);
    pending.get(c.id).push({ u, pcm, rms: g.sum / Math.max(1, g.n), hold: Date.now() + HOLD_MS });
  }
  // Two mics in one room hear the same sentence. In "loudest" mode only the clearest copy is kept
  // (overlap ≥ 40 % of the shorter one); "all" keeps every mic.
  function flushPending(cid, force = false) {
    const list = pending.get(cid); if (!list?.length) return;
    const c = q.get.get(cid); if (!c) return pending.delete(cid);
    const room = one('SELECT mic_mode FROM rooms WHERE id = ?', c.room_id);
    const now = Date.now();
    const ready = list.filter((x) => force || x.hold <= now);
    if (!ready.length) return;
    const drop = new Set();
    if ((room?.mic_mode || 'loudest') === 'loudest') {
      const partners = [...list, ...(kept.get(cid) || [])];
      for (const a of ready) for (const b of partners) {
        if (a === b || a.u.participant_uuid === b.u.participant_uuid) continue;
        const ov = Math.min(a.u.end_ms, b.u.end_ms) - Math.max(a.u.start_ms, b.u.start_ms);
        const shorter = Math.min(a.u.end_ms - a.u.start_ms, b.u.end_ms - b.u.start_ms);
        if (ov > 0.4 * shorter && (b.rms > a.rms || (b.rms === a.rms && b.u.participant_uuid < a.u.participant_uuid))) drop.add(a);
      }
    }
    for (const x of ready) {
      if (drop.has(x)) { append(c, 'events.jsonl', { type: 'room.duplicate_dropped', at: now, data: { device: x.u.participant_uuid, start_ms: x.u.start_ms, end_ms: x.u.end_ms } }); continue; }
      const rel = path.join('audio', x.u.participant_uuid, `${x.u.start_ms}.wav`);
      fs.mkdirSync(path.join(callDir(c), path.dirname(rel)), { recursive: true });
      fs.writeFileSync(path.join(callDir(c), rel), wavOf(x.pcm));
      const u = { ...x.u, file: rel };
      if (!kept.has(cid)) kept.set(cid, []);
      kept.get(cid).push({ u: x.u, rms: x.rms, at: now });
      append(c, 'utterances.jsonl', u);
      publish(c.id, 'utterance', u);
    }
    kept.set(cid, (kept.get(cid) || []).filter((k) => now - k.at < KEEP_MS));
    const rest = list.filter((x) => !ready.includes(x));
    // keep ready ones a little longer as comparison partners for late arrivals
    pending.set(cid, rest);
  }
  function wavOf(pcm) {
    const h = Buffer.alloc(44);
    h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVE', 8); h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
    h.writeUInt32LE(RATE, 24); h.writeUInt32LE(RATE * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
    return Buffer.concat([h, pcm]);
  }
  setInterval(() => {
    for (const cid of pending.keys()) flushPending(cid);
    // close utterances of mics that went silent (no frames at all)
    for (const s of sinks.values()) if (s.seg.open && Date.now() - R(s.dev).lastData > SIL_MS + 800) { const c = q.get.get(s.call), d = one('SELECT * FROM devices WHERE id = ?', s.dev); if (c && d) closeSeg(c, d, s); }
  }, 400).unref();

  function audioIn(d, sid, pcm, at) {
    const c = sessionFor(d, sid);
    seen(d);
    const r = R(d.id); r.streaming = { ...r.streaming, audio: true };
    sink(c, d).write(pcm, Date.now(), at);
  }
  function audioSocket(ws, d, url) {
    let c;
    try { c = sessionFor(d, url.searchParams.get('session')); } catch (e) { ws.close(4004, e.message); return; }
    const rate = +url.searchParams.get('rate') || RATE;
    if (rate !== RATE) { ws.close(4000, `rate must be ${RATE}`); return; }
    // Timing: a device should send {"type":"clock","t":<server-clock ms of the next sample>,"n":<samples sent so far>}
    // before its first frame and now and then; samples are then placed by the device's own clock, so network
    // stalls and bursts do not shift the audio. Without it, arrival time is used.
    let n = 0, clk = null;
    ws.on('message', (data, isBinary) => {
      if (!isBinary) {
        try { const m = JSON.parse(data); if (m.type === 'clock' && Number.isFinite(+m.t)) clk = { t: +m.t, n: Number.isFinite(+m.n) ? +m.n : n }; } catch {}
        return;
      }
      const buf = Buffer.from(data);
      const at = clk ? clk.t + ((n - clk.n) / RATE) * 1000 : null;
      n += buf.length >> 1;
      try { audioIn(d, c.id, buf, at); } catch (e) { ws.close(4009, e.message); }
    });
    ws.on('close', () => { const r = R(d.id); r.streaming = { ...r.streaming, audio: false }; r.level = 0; const s = sinks.get(`${c.id}|${d.id}`); if (s) closeSeg(c, d, s); });
  }

  // ── media chunks (MediaRecorder WebM / MP4): cam, screen, av, audio ──────────────────────────────
  // Chunks of one segment are appended in order (seq 0, 1, 2…). Tracks with sound are also decoded live
  // (ffmpeg → 16 kHz PCM) into the device's audio sink, so they are transcribed like a raw mic.
  const decoders = new Map(); // `${call}|${device}|${kind}|${seg}` → ffmpeg stdin
  function mediaIn(d, url, body) {
    const kind = url.searchParams.get('track') || '';
    if (!TRACKS.has(kind)) throw err(400, 'track must be cam | screen | av | audio');
    const c = sessionFor(d, url.searchParams.get('session'));
    const seg = (url.searchParams.get('seg') || 'a').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || 'a';
    const seq = +url.searchParams.get('seq') || 0;
    const mime = (url.searchParams.get('mime') || 'video/webm').slice(0, 80);
    let t = one('SELECT * FROM tracks WHERE call_id = ? AND device_id = ? AND kind = ? AND seg = ?', c.id, d.id, kind, seg);
    if (!t) {
      if (seq !== 0) throw err(409, 'expected seq 0');
      const t0 = +url.searchParams.get('t0') || Date.now() - 1000;
      const rel = path.join('media', `${d.id}-${kind}-${seg}.${EXT(mime)}`);
      fs.mkdirSync(path.join(callDir(c), 'media'), { recursive: true });
      exec('INSERT INTO tracks (call_id, device_id, kind, seg, mime, file, start_ms) VALUES (?,?,?,?,?,?,?)', c.id, d.id, kind, seg, mime, rel, Math.round(t0));
      t = one('SELECT * FROM tracks WHERE call_id = ? AND device_id = ? AND kind = ? AND seg = ?', c.id, d.id, kind, seg);
      if (kind === 'screen') append(c, 'events.jsonl', { type: 'participant_events.screenshare', at: t0, data: { event_type: 'screenshare_start', participant_uuid: d.id, participant_name: d.name } });
      if ((!people(c.id)[d.id]?.joined_at || people(c.id)[d.id]?.left_at) && c.state === 'joined_recording') joined(c, d);
    }
    if (seq < t.next_seq) return { ok: true, duplicate: true, next_seq: t.next_seq };
    if (seq > t.next_seq) throw Object.assign(err(409, `expected seq ${t.next_seq}`), { body: { next_seq: t.next_seq } });
    fs.appendFileSync(path.join(callDir(c), t.file), body);
    // t1 = when the device recorded the chunk's end (a phone that was offline sends its chunks late); never in the future
    const t1 = Math.min(Date.now(), +url.searchParams.get('t1') || Date.now());
    exec('UPDATE tracks SET bytes = bytes + ?, next_seq = next_seq + 1, end_ms = MAX(COALESCE(end_ms, 0), ?) WHERE call_id = ? AND device_id = ? AND kind = ? AND seg = ?', body.length, Math.max(t.start_ms, t1), c.id, d.id, kind, seg);
    seen(d);
    const r = R(d.id); r.lastData = Date.now(); r.streaming = { ...r.streaming, [kind === 'av' ? 'cam' : kind]: true, ...(kind === 'av' || kind === 'audio' ? { audio: true } : {}) };
    if (kind === 'av' || kind === 'audio') decode(c, d, t).write(body);
    return { ok: true, next_seq: t.next_seq + 1 };
  }
  function decode(c, d, t) {
    const k = `${c.id}|${d.id}|${t.kind}|${t.seg}`;
    if (decoders.has(k)) return decoders.get(k);
    const ff = spawn('ffmpeg', ['-loglevel', 'error', '-i', 'pipe:0', '-vn', '-af', 'aresample=async=1:first_pts=0', '-ac', '1', '-ar', String(RATE), '-f', 's16le', 'pipe:1'], { stdio: ['pipe', 'pipe', 'ignore'] });
    let pos = 0; const base = t.start_ms;
    ff.stdout.on('data', (pcm) => { try { { const cc = q.get.get(c.id); if (!cc || (cc.state !== 'joined_recording' && Date.now() - (cc.ended_at || 0) > GRACE_MS && kindOfCall(cc) !== 'person')) return; } const s = sink(c, d); s.write(pcm, Date.now(), base + (pos / 2 / RATE) * 1000); pos += pcm.length; } catch {} });
    ff.on('error', (e) => log(`decoder ${k}: ${e.message}`));
    ff.stdin.on('error', () => {});
    const h = { write: (b) => ff.stdin.write(b), end: () => ff.stdin.end() };
    decoders.set(k, h);
    return h;
  }
  function mediaEnd(d, url) {
    const kind = url.searchParams.get('track') || '';
    const seg = (url.searchParams.get('seg') || 'a').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || 'a';
    const sid = url.searchParams.get('session');
    const c = DAY_RE.test(sid || '') ? sessionFor(d, sid) : sid ? q.get.get(sid) : liveSession(d.room_id);
    if (!c || c.room_id !== d.room_id) throw err(404, 'no such session');
    exec('UPDATE tracks SET end_ms = COALESCE(end_ms, ?) WHERE call_id = ? AND device_id = ? AND kind = ? AND seg = ?', Date.now(), c.id, d.id, kind, seg);
    const k = `${c.id}|${d.id}|${kind}|${seg}`;
    if (decoders.has(k)) { decoders.get(k).end(); decoders.delete(k); }
    if (kind === 'screen') append(c, 'events.jsonl', { type: 'participant_events.screenshare', at: Date.now(), data: { event_type: 'screenshare_stop', participant_uuid: d.id, participant_name: d.name } });
    const r = R(d.id); r.streaming = { ...r.streaming, [kind === 'av' ? 'cam' : kind]: false };
    return { ok: true };
  }

  // ── the recording: one MP4 from every track (screen big, cameras beside it; mics mixed) ─────────
  const composing = new Set();
  function ff(args) {
    return new Promise((res, rej) => {
      const p = spawn('nice', ['-n', '10', 'ffmpeg', ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
      let e = ''; p.stderr.on('data', (x) => (e += x).length > 4000 && (e = e.slice(-4000)));
      p.on('close', (code) => (code === 0 ? res() : rej(new Error(`ffmpeg ${code}: ${e.trim().slice(-600)}`))));
      p.on('error', rej);
    });
  }
  function probe(file) {
    return new Promise((res) => {
      const p = spawn('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', file], { stdio: ['ignore', 'pipe', 'ignore'] });
      let o = ''; p.stdout.on('data', (x) => (o += x));
      p.on('close', () => { const [w, h] = o.trim().split('\n')[0].split(',').map(Number); res(w && h ? { w, h } : null); });
      p.on('error', () => res(null));
    });
  }
  // raw PCM → WAV → embedder /denoise (5-minute blocks keep memory flat) → one cleaned WAV next to it
  async function cleanMic(pcmFile, mode) {
    const pcm = fs.readFileSync(pcmFile), block = RATE * 2 * 300, parts = [];
    for (let i = 0; i < pcm.length; i += block) {
      const r = await fetch(`${EMBEDDER}/denoise?mode=${encodeURIComponent(mode)}`, { method: 'POST', body: wavOf(pcm.subarray(i, i + block)), signal: AbortSignal.timeout(600_000) });
      if (!r.ok) throw new Error(`denoise ${r.status}: ${(await r.text()).slice(0, 200)}`);
      parts.push(Buffer.from(await r.arrayBuffer()).subarray(44));
    }
    const out = pcmFile.replace(/\.pcm$/, '.clean.wav');
    fs.writeFileSync(out, wavOf(Buffer.concat(parts)));
    return out;
  }
  // The recording covers only the stretches where something was recorded: video tracks, plus (rooms) mic
  // data or (people) speech — a person's always-on mic hears a whole day, the recording keeps what was said.
  // Gaps over EMPTY_MS are left out (PAD_MS kept on each side); trim.json maps the kept pieces to the clock.
  function islands(c, tr) {
    const person = kindOfCall(c) === 'person';
    const sp = tr.filter((t) => ['cam', 'screen', 'av'].includes(t.kind) || (!person && t.kind === 'mic')).map((t) => [t.start_ms, Math.max(t.start_ms, t.end_ms || t.start_ms)]);
    if (person) { try { for (const l of fs.readFileSync(path.join(callDir(c), 'utterances.jsonl'), 'utf8').split('\n').filter(Boolean)) { const u = JSON.parse(l); sp.push([u.start_ms, u.end_ms]); } } catch {} }
    sp.sort((a, b) => a[0] - b[0]);
    const out = [];
    for (const [a0, b0] of sp) {
      const a = a0 - PAD_MS, b = b0 + PAD_MS, last = out[out.length - 1];
      if (last && a - last[1] < EMPTY_MS) last[1] = Math.max(last[1], b); else out.push([a, b]);
    }
    // no padding past the first / last thing recorded (it would only add black)
    const lo = Math.min(...sp.map((x) => x[0])), hi = Math.max(...sp.map((x) => x[1]));
    return out.map(([a, b]) => [Math.round(Math.max(a, lo)), Math.round(Math.min(b, hi))]).filter(([a, b]) => b > a);
  }
  // One build at a time per session: a call that comes in while one runs (a live snapshot, then Stop)
  // waits and builds again afterwards, so the last build always sees every track.
  const building = new Map(); // call id → { again }
  async function compose(cid) {
    const b = building.get(cid);
    if (b) { b.again = true; composing.add(cid); return; }
    const me = { again: false }; building.set(cid, me);
    try {
      let failed = null;
      do { me.again = false; try { await composeOnce(cid); failed = null; } catch (e) { failed = e; } } while (me.again);
      if (failed) throw failed;
    } finally { building.delete(cid); composing.delete(cid); }
  }
  async function composeOnce(cid) {
    const c = q.get.get(cid); if (!c) return;
    const live = c.state === 'joined_recording';
    composing.add(cid);
    try {
      const dir = callDir(c);
      const tr = all('SELECT * FROM tracks WHERE call_id = ? AND bytes > 0 ORDER BY start_ms', cid).filter((t) => fs.existsSync(path.join(dir, t.file)));
      const vids = tr.filter((t) => ['cam', 'screen', 'av'].includes(t.kind));
      // A device that records sound and picture in one file (kind av, or audio alone) brings its own sound: it is
      // taken from that file (gaps filled by its timestamps), so lips and voice can't drift apart. Raw PCM mics
      // (ESP32s, browsers without WebM) keep their own track.
      const extracted = [];
      for (const t of tr.filter((x) => x.kind === 'av' || x.kind === 'audio')) {
        const pcm = path.join(dir, t.file + '.snd.pcm');
        try {
          // full band (48 kHz): the 16 kHz copy is only for speech-to-text
          await ff(['-loglevel', 'error', '-y', '-i', path.join(dir, t.file), '-vn', '-af', `aresample=async=1:first_pts=0`, '-ac', '1', '-ar', String(HI_RATE), '-f', 's16le', pcm]);
          const n = fs.statSync(pcm).size;
          if (n > HI_RATE) extracted.push({ ...t, kind: 'mic', rate: HI_RATE, file: path.relative(dir, pcm), end_ms: t.start_ms + Math.round((n / 2 / HI_RATE) * 1000) });
          else fs.rmSync(pcm, { force: true });
        } catch (e) { log(`sound of ${t.file}: ${e.message.slice(0, 200)}`); fs.rmSync(pcm, { force: true }); }
      }
      const ownSound = new Set(extracted.map((t) => t.device_id));
      const mics = [...tr.filter((t) => t.kind === 'mic' && !ownSound.has(t.device_id)), ...extracted];
      const room = one('SELECT mic_mode, clean FROM rooms WHERE id = ?', c.room_id);
      const parts = islands(c, tr);
      if (!parts.length) { append(c, 'events.jsonl', { type: 'recording_missing', at: Date.now(), error: 'nothing recorded' }); return; }
      // audio: in "loudest" mode the mic that won most lines; otherwise every mic
      let useMics = mics;
      if ((room?.mic_mode || 'loudest') === 'loudest' && mics.length) {
        const counts = {}; try { for (const l of fs.readFileSync(path.join(dir, 'utterances.jsonl'), 'utf8').split('\n').filter(Boolean)) { const u = JSON.parse(l); counts[u.participant_uuid] = (counts[u.participant_uuid] || 0) + 1; } } catch {}
        const best = Object.entries(counts).sort((a, b) => b[1] - a[1])[0]?.[0] || mics[0].device_id;
        useMics = mics.filter((m) => m.device_id === best);
      }
      // clean-up (noise / room echo) through the speech service, once per mic file; on any failure the raw mic is used
      const mode = CLEAN[room?.clean || 'noise'] || 'none', cleaned = new Map();
      for (const m of useMics) {
        const w = parts.some(([a, b]) => m.start_ms < b && (m.end_ms || m.start_ms) > a);
        if (w && mode !== 'none' && !m.rate) cleaned.set(m.file, await cleanMic(path.join(dir, m.file), mode).catch((e) => { log(`clean ${m.file}: ${e.message}`); return null; }));
      }
      const dims = {};
      for (const v of vids) dims[v.device_id + v.kind] ??= await probe(path.join(dir, v.file));
      // the canvas follows the pictures: phones held upright (and no screen share) give an upright video
      const camKeys = [...new Set(vids.filter((v) => v.kind !== 'screen').map((v) => v.device_id + v.kind))];
      const upright = !vids.some((v) => v.kind === 'screen') && camKeys.length > 0 && camKeys.every((k) => dims[k] && dims[k].h > dims[k].w);
      const camDevN = new Set(vids.filter((v) => v.kind !== 'screen').map((v) => v.device_id)).size;
      const canvas = upright && camDevN === 1 ? { W: 720, H: 1280 } : { W: 1280, H: 720 };
      const out = path.join(dir, 'recording.mp4'), files = [], segments = [];
      let at = 0;
      for (const [i, [a, b]] of parts.entries()) {
        const f = `${out}.part${i}.mp4`;
        await composeWindow({ dir, a, b, vids, mics: useMics, cleaned, dims, hasAudio: useMics.length > 0, out: f, ...canvas });
        files.push(f); segments.push({ from_ms: a, to_ms: b, at: Math.round(at * 1000) / 1000 }); at += (b - a) / 1000;
      }
      if (files.length === 1) fs.renameSync(files[0], out + '.tmp.mp4');
      else {
        const list = out + '.parts.txt';
        fs.writeFileSync(list, files.map((f) => `file '${f.replace(/'/g, "'\\''")}'`).join('\n') + '\n');
        await ff(['-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-movflags', '+faststart', out + '.tmp.mp4']);
        for (const f of [...files, list]) fs.rmSync(f, { force: true });
      }
      for (const f of cleaned.values()) if (f) fs.rmSync(f, { force: true });
      for (const t of extracted) fs.rmSync(path.join(dir, t.file), { force: true });
      fs.renameSync(out + '.tmp.mp4', out);
      const t0 = c.recording_start_ms || c.joined_at || c.created_at, span = ((c.ended_at || Date.now()) - t0) / 1000;
      writeJson(c, 'trim.json', { version: 1, t0, original_s: Math.round(span * 10) / 10, trimmed_s: Math.round(at * 10) / 10, removed_s: Math.max(0, Math.round((span - at) * 10) / 10), empty_s: EMPTY_MS / 1000, pad_s: PAD_MS / 1000, segments, at: Date.now() });
      const size = fs.statSync(out).size;
      // a live session's snapshot is not an event of the meeting; only the final build is
      if (!live) append(c, 'events.jsonl', { type: 'recording_saved', at: Date.now(), bytes: size, tracks: tr.length, pieces: parts.length });
      else snapAt.set(cid, Date.now());
      publish(cid, 'recording', { bytes: size });
      log(`room session ${cid}: ${live ? 'live snapshot ' : ''}recording.mp4 ${size} bytes, ${parts.length} piece(s), ${vids.length} video + ${useMics.length} audio tracks`);
    } finally { if (!building.get(cid)?.again) composing.delete(cid); }
  }
  // One piece [a, b] (wall ms) of the recording: screen big, cameras beside it; mics mixed. Two passes, then a
  // mux: with the WebM cameras and the raw mics in one filter graph ffmpeg starves the audio.
  async function composeWindow({ dir, a, b, vids: allV, mics: allM, cleaned, dims, hasAudio, out, W = 1280, H = 720 }) {
    const D = Math.max(1, (b - a) / 1000);
    const over = (t) => t.start_ms < b && (t.end_ms || t.start_ms) > a;
    const vids = allV.filter(over), mics = allM.filter(over);
    const seek = (t) => Math.max(0, (a - t.start_ms) / 1000), off = (t) => Math.max(0, (t.start_ms - a) / 1000);
    const tmpV = out + '.v.mp4', tmpA = out + '.a.m4a';
    const screens = vids.filter((v) => v.kind === 'screen');
    const camDevs = [...new Set(vids.filter((v) => v.kind !== 'screen').map((v) => v.device_id))];
    const portrait = camDevs.length && camDevs.every((d) => { const v = vids.find((x) => x.device_id === d && x.kind !== 'screen'); const m = dims[d + v.kind]; return m && m.h > m.w; });
    const box = (v) => {
      if (v.kind === 'screen') return camDevs.length ? { x: 0, y: 79, w: 1000, h: 562 } : { x: 0, y: 0, w: W, h: H };
      const i = camDevs.indexOf(v.device_id), N = camDevs.length;
      if (screens.length) return portrait ? { x: 1005 + (i % 2) * 137, y: 79 + Math.floor(i / 2) * 240, w: 132, h: 235 } : { x: 1005, y: 79 + i * 160, w: 270, h: 152 };
      if (N === 1) return { x: 0, y: 0, w: W, h: H };
      if (portrait) { const cols = Math.min(N, 4), rows = Math.ceil(N / cols), cw = Math.floor(W / cols), ch = Math.floor(H / rows); return { x: (i % cols) * cw, y: Math.floor(i / cols) * ch, w: cw, h: ch }; }
      if (N === 2) return { x: i * 640, y: 180, w: 640, h: 360 };
      return { x: (i % 2) * 640, y: Math.floor(i / 2) * 360, w: 640, h: 360 };
    };
    const vargs = ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `color=c=0x0b0c10:s=${W}x${H}:r=15:d=${D.toFixed(2)}`];
    const fl = []; let n = 1, last = '0:v';
    for (const v of vids) {
      if (seek(v) > 0) vargs.push('-ss', seek(v).toFixed(3));
      vargs.push('-i', path.join(dir, v.file));
      const bx = box(v);
      // an av file keeps its own clock (its sound is taken from the same zero), other video starts at its first frame
      fl.push(`[${n}:v]setpts=${v.kind === 'av' ? 'PTS' : 'PTS-STARTPTS'}+${off(v).toFixed(3)}/TB,fps=15,scale=${bx.w}:${bx.h}:force_original_aspect_ratio=decrease,pad=${bx.w}:${bx.h}:(ow-iw)/2:(oh-ih)/2:color=0x0b0c10[v${n}]`);
      fl.push(`[${last}][v${n}]overlay=${bx.x}:${bx.y}:eof_action=pass[o${n}]`);
      last = `o${n}`; n++;
    }
    if (fl.length) vargs.push('-filter_complex', fl.join(';'));
    vargs.push('-map', vids.length ? `[${last}]` : '0:v', '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-pix_fmt', 'yuv420p', '-t', D.toFixed(2), tmpV);
    await ff(vargs);
    if (hasAudio) {
      // every piece gets a sound track (silence when no mic covers it), so the pieces concatenate
      const aargs = ['-loglevel', 'error', '-y'], af = [], aIn = [];
      mics.forEach((m, i) => {
        if (seek(m) > 0) aargs.push('-ss', seek(m).toFixed(3));
        const cl = cleaned.get(m.file);
        if (cl) aargs.push('-i', cl); else aargs.push('-f', 's16le', '-ar', String(m.rate || RATE), '-ac', '1', '-i', path.join(dir, m.file));
        const o = Math.round(off(m) * 1000);
        af.push(`[${i}:a]aresample=${HI_RATE},adelay=${o}|${o}[a${i}]`); aIn.push(`[a${i}]`);
      });
      if (mics.length) af.push(`${aIn.join('')}amix=inputs=${aIn.length}:normalize=0:dropout_transition=0,apad[aout]`);
      else { aargs.push('-f', 'lavfi', '-i', `anullsrc=r=${HI_RATE}:cl=mono`); af.push('[0:a]anull[aout]'); }
      aargs.push('-filter_complex', af.join(';'), '-map', '[aout]', '-c:a', 'aac', '-ar', String(HI_RATE), '-ac', '1', '-b:a', '128k', '-t', D.toFixed(2), tmpA);
      await ff(aargs);
    }
    await ff(['-loglevel', 'error', '-y', '-i', tmpV, ...(hasAudio ? ['-i', tmpA, '-map', '0:v', '-map', '1:a'] : []), '-c', 'copy', out]);
    for (const f of [tmpV, tmpA]) fs.rmSync(f, { force: true });
  }

  // ── historical feeds: uploaded files (device, web app, Drive folder) ─────────────────────────────
  // A file is received in chunks (Cloudflare and friends cap one request at ~100 MB), probed for its length,
  // streams and capture time, moved into the session of the time it was recorded, and its sound is run
  // through the same per-device segmenter as live audio (so it is transcribed like a live mic). The
  // session's recording is rebuilt once nothing new has come in for a minute and a half.
  const UPDIR = path.join(STATE_DIR, 'uploads');
  fs.mkdirSync(UPDIR, { recursive: true });
  const dirty = new Map(); // call id → last change (data into a finished session)
  const DIRTY_MS = 90_000, CHUNK_MAX = 64 << 20;
  async function streamTo(req, file, limit) {
    let n = 0; const fd = fs.openSync(file, 'a');
    try { for await (const x of req) { n += x.length; if (n > limit) throw err(413, 'chunk too large (64 MB max)'); fs.writeSync(fd, x); } }
    finally { fs.closeSync(fd); }
    return n;
  }
  // owner = 'dev_…' or 'room_…/person_…' (web app); uid = the sender's id for this file
  async function uploadChunk(req, url, { r, d, by }) {
    const uid = (url.searchParams.get('uid') || '').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 80);
    if (!uid) throw err(400, 'uid is required (any id of this file, the same for all its chunks)');
    const ref = `${d?.id || r.id}:${uid}`;
    let done = one("SELECT * FROM imports WHERE source IN ('device','web') AND ref = ?", ref);
    if (done?.status === 'failed') { exec('DELETE FROM imports WHERE id = ?', done.id); done = null; }
    if (done) { for await (const _ of req); return { ok: true, duplicate: true, import: done }; }
    const key = crypto.createHash('sha1').update(ref).digest('hex').slice(0, 24);
    const part = path.join(UPDIR, key + '.part'), metaF = part + '.json';
    let m; try { m = JSON.parse(fs.readFileSync(metaF, 'utf8')); } catch { m = { next: 0, bytes: 0 }; fs.rmSync(part, { force: true }); }
    const seq = +url.searchParams.get('seq') || 0;
    if (seq < m.next) { for await (const _ of req); return { ok: true, duplicate: true, next_seq: m.next }; }
    if (seq > m.next) { for await (const _ of req); throw Object.assign(err(409, `expected seq ${m.next}`), { body: { next_seq: m.next } }); }
    m.bytes += await streamTo(req, part, CHUNK_MAX); m.next++;
    fs.writeFileSync(metaF, JSON.stringify(m));
    if (url.searchParams.get('last') !== '1') return { ok: true, next_seq: m.next };
    fs.rmSync(metaF, { force: true });
    const imp = queueImport({ r, d, source: d ? 'device' : 'web', ref, file: part, name: url.searchParams.get('name'), mime: url.searchParams.get('mime'),
      hint: { t0: +url.searchParams.get('t0') || null, last_modified: +url.searchParams.get('last_modified') || null }, bytes: m.bytes, by });
    return { ok: true, import: imp };
  }
  function queueImport({ r, d, source, ref, file, name, mime, hint = {}, bytes = 0 }) {
    const iid = id('imp');
    exec('INSERT INTO imports (id, room_id, device_id, source, ref, name, mime, status, bytes, hint, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      iid, r.id, d?.id || null, source, ref, String(name || 'recording').slice(0, 200), (mime || '').slice(0, 80), 'queued', bytes, JSON.stringify(hint), Date.now());
    const job = () => ingest(iid, file).catch((e) => { exec("UPDATE imports SET status = 'failed', error = ?, done_at = ? WHERE id = ?", e.message.slice(0, 500), Date.now(), iid); log(`import ${iid}: ${e.message}`); fs.rmSync(file, { force: true }); });
    importChain = importChain.then(job, job);
    return one('SELECT * FROM imports WHERE id = ?', iid);
  }
  let importChain = Promise.resolve();
  function probeFile(file) {
    return new Promise((res, rej) => {
      const p = spawn('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:format_tags=creation_time:stream=codec_type:stream_tags=creation_time', '-of', 'json', file], { stdio: ['ignore', 'pipe', 'pipe'] });
      let o = '', e = ''; p.stdout.on('data', (x) => (o += x)); p.stderr.on('data', (x) => (e += x));
      p.on('close', (code) => {
        if (code) return rej(err(400, `not a recording ffmpeg can read: ${e.trim().slice(0, 200)}`));
        const j = JSON.parse(o || '{}'), st = j.streams || [];
        const created = Date.parse(j.format?.tags?.creation_time || st.find((s) => s.tags?.creation_time)?.tags?.creation_time || '');
        res({ duration: +j.format?.duration || 0, video: st.some((s) => s.codec_type === 'video'), audio: st.some((s) => s.codec_type === 'audio'), created: created > Date.UTC(2005, 0) && created < Date.now() + 86400_000 ? created : null });
      });
      p.on('error', rej);
    });
  }
  function lastPts(file) {
    return new Promise((res) => {
      const p = spawn('ffprobe', ['-v', 'error', '-show_entries', 'packet=pts_time,duration_time', '-of', 'csv=p=0', file], { stdio: ['ignore', 'pipe', 'ignore'] });
      let max = 0, rest = '';
      p.stdout.on('data', (x) => { const ls = (rest + x).split('\n'); rest = ls.pop(); for (const l of ls) { const [t, d] = l.split(',').map(Number); if (t + (d || 0) > max) max = t + (d || 0); } });
      p.on('close', () => res(max)); p.on('error', () => res(0));
    });
  }
  async function ingest(iid, file) {
    const im = one('SELECT * FROM imports WHERE id = ?', iid);
    exec("UPDATE imports SET status = 'processing' WHERE id = ?", iid);
    const r = needRoom(im.room_id), d = im.device_id ? one('SELECT * FROM devices WHERE id = ?', im.device_id) : null;
    const info = await probeFile(file);
    if (!info.duration) info.duration = await lastPts(file);   // MediaRecorder WebM has no duration in its header
    if (!info.duration || (!info.video && !info.audio)) throw err(400, 'no sound or picture in this file');
    const hint = JSON.parse(im.hint || '{}'), dur = Math.round(info.duration * 1000);
    // capture time: what the sender says > the file's own creation time > modified time − length > now − length
    const start = Math.round(hint.t0 || info.created || (hint.last_modified ? hint.last_modified - dur : Date.now() - dur)), end = start + dur;
    const c = isPerson(r) ? daySession(r, dayOf(start)) : roomSessionAt(r, start, end);
    // its own participant: "<device> · upload" (a device), the person, or "Upload" (a room)
    const who = d ? { id: `${d.id}-up`, name: `${d.name} · upload` } : { id: `up-${r.id}`, name: isPerson(r) ? r.name : 'Upload' };
    const kind = info.video ? (info.audio ? 'av' : 'cam') : 'audio';
    const ext = (path.extname(im.name || '').slice(1).toLowerCase().replace(/[^a-z0-9]/g, '') || (info.video ? 'mp4' : 'm4a')).slice(0, 5);
    const seg = `up${start}`, rel = path.join('media', `${who.id}-${kind}-${seg}.${ext}`);
    fs.mkdirSync(path.join(callDir(c), 'media'), { recursive: true });
    try { fs.renameSync(file, path.join(callDir(c), rel)); } catch { fs.copyFileSync(file, path.join(callDir(c), rel)); fs.rmSync(file, { force: true }); }
    const bytes = fs.statSync(path.join(callDir(c), rel)).size;
    exec('INSERT OR REPLACE INTO tracks (call_id, device_id, kind, seg, mime, file, start_ms, end_ms, bytes, next_seq) VALUES (?,?,?,?,?,?,?,?,?,1)', c.id, who.id, kind, seg, im.mime || (info.video ? 'video/mp4' : 'audio/mp4'), rel, start, end, bytes);
    const p = people(c.id);
    if (!p[who.id]) { p[who.id] = { name: who.name, joined_at: start, left_at: end, device: true, upload: true }; writeJson(c, 'participants.json', p); }
    append(c, 'events.jsonl', { type: 'room.upload', at: Date.now(), data: { import: iid, source: im.source, name: im.name, start_ms: start, end_ms: end, kind } });
    if (info.audio) {
      // decode the sound (16 kHz mono) and feed it to the segmenter on the file's own clock
      const s = sink(c, who);
      await new Promise((res, rej) => {
        const f = spawn('nice', ['-n', '10', 'ffmpeg', '-loglevel', 'error', '-i', path.join(callDir(c), rel), '-vn', '-ac', '1', '-ar', String(RATE), '-f', 's16le', 'pipe:1'], { stdio: ['ignore', 'pipe', 'pipe'] });
        let pos = 0, e = '', carry = Buffer.alloc(0);
        f.stdout.on('data', (pcm) => { pcm = carry.length ? Buffer.concat([carry, pcm]) : pcm; const n = pcm.length & ~1; carry = pcm.subarray(n); if (!n) return; s.write(pcm.subarray(0, n), Date.now(), start + (pos / 2 / RATE) * 1000); pos += n; });
        f.stderr.on('data', (x) => (e += x).length > 2000 && (e = e.slice(-2000)));
        f.on('close', (code) => (code ? rej(err(500, `decode: ${e.trim().slice(-300)}`)) : res()));
        f.on('error', rej);
      });
      s.close(); sinks.delete(`${c.id}|${who.id}`);
      flushPending(c.id, true);
    }
    exec("UPDATE imports SET status = 'done', call_id = ?, start_ms = ?, end_ms = ?, bytes = ?, done_at = ? WHERE id = ?", c.id, start, end, bytes, Date.now(), iid);
    log(`import ${iid}: ${im.name} → ${c.id} (${Math.round(dur / 1000)} s, ${kind})`);
    if (q.get.get(c.id).state !== 'joined_recording') dirty.set(c.id, Date.now());
    notifyRoom(r.id);
  }
  // finished sessions that got new data: rebuild the recording once it has been quiet for a while
  setInterval(() => {
    for (const [cid, t] of dirty) {
      if (Date.now() - t < DIRTY_MS || composing.has(cid)) continue;
      if (one("SELECT 1 FROM imports WHERE call_id = ? AND status = 'processing'", cid)) continue;
      const c = q.get.get(cid); dirty.delete(cid);
      if (!c || c.state === 'joined_recording') continue;
      for (const [k, sk] of sinks) if (sk.call === cid) { sk.close(); sinks.delete(k); }
      flushPending(cid, true);
      compose(cid).catch((e) => { log(`compose ${cid}: ${e.message}`); composing.delete(cid); });
    }
  }, 15_000).unref();

  // Live sessions (a room left running, a person's day): the recording so far is rebuilt once the devices
  // have been quiet for LIVE_QUIET_MS after new data, or every LIVE_SNAP_MS while they keep streaming, so the
  // meeting view can play it before the session ends. The final build still runs on Stop / at midnight.
  const LIVE_QUIET_MS = Number(process.env.LIVE_QUIET_MS || 60_000), LIVE_SNAP_MS = Number(process.env.LIVE_SNAP_MS || 15 * 60_000);
  const snapAt = new Map(); // call id → last live snapshot
  setInterval(() => {
    for (const c of all(`SELECT * FROM calls WHERE platform = 'room' AND state = 'joined_recording'`)) {
      if (building.has(c.id)) continue;
      const last = one('SELECT MAX(end_ms) AS t FROM tracks WHERE call_id = ? AND bytes > 0', c.id)?.t;
      if (!last) continue;
      // no snapshot yet: count from when its data began (else a fresh session would be built on its first chunk)
      const snap = snapAt.get(c.id) ?? (() => { try { return fs.statSync(path.join(callDir(c), 'recording.mp4')).mtimeMs; } catch { return one('SELECT MIN(start_ms) AS t FROM tracks WHERE call_id = ? AND bytes > 0', c.id)?.t || Date.now(); } })();
      if (last <= snap) continue;
      const quiet = Date.now() - last > LIVE_QUIET_MS;
      if (!quiet && Date.now() - snap < LIVE_SNAP_MS) continue;
      snapAt.set(c.id, Date.now());
      compose(c.id).catch((e) => log(`live compose ${c.id}: ${e.message}`));
    }
  }, 20_000).unref();

  // Drive: every few minutes, new audio / video files in a watched folder are imported (each file once).
  const DRIVE_MS = Number(process.env.DRIVE_IMPORT_MS || 300_000);
  let driveBusy = false;
  async function driveScan() {
    if (driveBusy || !googleReady()) return;
    driveBusy = true;
    try {
      for (const r of all('SELECT * FROM rooms WHERE drive_folder IS NOT NULL')) {
        let pageToken;
        do {
          const qs = new URLSearchParams({ q: `'${r.drive_folder}' in parents and trashed = false and (mimeType contains 'video/' or mimeType contains 'audio/')`,
            fields: 'nextPageToken, files(id, name, mimeType, size, createdTime, modifiedTime)', pageSize: '200', supportsAllDrives: 'true', includeItemsFromAllDrives: 'true', ...(pageToken ? { pageToken } : {}) });
          const l = await gapi('GET', `https://www.googleapis.com/drive/v3/files?${qs}`);
          for (const f of l.files || []) {
            if (one("SELECT 1 FROM imports WHERE source = 'drive' AND ref = ?", `${r.id}:${f.id}`)) continue;
            const tmp = path.join(UPDIR, `drive-${f.id}`);
            const resp = await gapi('GET', `https://www.googleapis.com/drive/v3/files/${f.id}?alt=media&supportsAllDrives=true`, undefined, { response: true });
            if (!resp.ok) { log(`drive import ${f.name}: ${resp.status}`); continue; }
            const fd = fs.openSync(tmp, 'w');
            try { for await (const x of resp.body) fs.writeSync(fd, x); } finally { fs.closeSync(fd); }
            queueImport({ r, d: null, source: 'drive', ref: `${r.id}:${f.id}`, file: tmp, name: f.name, mime: f.mimeType, hint: { last_modified: Date.parse(f.modifiedTime) || null }, bytes: +f.size || 0 });
          }
          pageToken = l.nextPageToken;
        } while (pageToken);
      }
    } catch (e) { log(`drive import: ${e.message}`); }
    finally { driveBusy = false; }
  }
  setInterval(() => driveScan().catch(() => {}), DRIVE_MS).unref();
  setTimeout(() => driveScan().catch(() => {}), 30_000).unref();

  // idle auto-stop: no data from any device of the room for idle_stop_min minutes
  setInterval(() => {
    for (const c of all(`SELECT * FROM calls WHERE platform = 'room' AND state = 'joined_recording'`)) {
      const r = one('SELECT * FROM rooms WHERE id = ?', c.room_id);
      if (!r) { stopCall(c, 'room deleted'); continue; }
      if (isPerson(r)) {
        // the day is over (plus a quiet minute for the last chunks): finish it and build the recording
        const quiet = Date.now() - Math.max(0, ...all('SELECT id FROM devices WHERE room_id = ?', r.id).map((d) => R(d.id).lastData || 0));
        if (c.day && c.day < dayOf(Date.now()) && quiet > 60_000) stopCall(c, 'day over');
        continue;
      }
      if (!r.idle_stop_min) continue;
      const lastData = Math.max(c.joined_at || c.created_at, ...all('SELECT id FROM devices WHERE room_id = ?', r.id).map((d) => R(d.id).lastData || 0));
      if (Date.now() - lastData > r.idle_stop_min * 60_000) stopCall(c, 'idle');
    }
  }, 30_000).unref();
  // sessions that were live when the gateway restarted: finish them if nothing comes in (handled by idle stop)

  // ── HTTP + websocket routing ─────────────────────────────────────────────────────────────────────
  const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-max-age': '600' };
  const send = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...CORS }); res.end(JSON.stringify(body)); };
  async function body(req, limit = 32 * 1024 * 1024) { const ch = []; let n = 0; for await (const x of req) { n += x.length; if (n > limit) throw err(413, 'chunk too large'); ch.push(x); } return Buffer.concat(ch); }
  const jsonBody = async (req) => { const b = await body(req, 1 << 20); try { return b.length ? JSON.parse(b) : {}; } catch { throw err(400, 'bad JSON'); } };

  // device routes: return true when handled
  async function deviceHttp(req, res, url) {
    const p = url.pathname;
    if (!p.startsWith('/api/dev/')) return false;
    if (req.method === 'OPTIONS') { res.writeHead(204, CORS); res.end(); return true; }
    try {
      const d = deviceFor(bearer(req, url));
      if (!d) return send(res, 401, { error: 'device token missing or wrong (Authorization: Bearer mbd_…)' }), true;
      const verb = p.slice('/api/dev/'.length);
      if (verb === 'poll' && req.method === 'GET') return send(res, 200, await poll(d, url)), true;
      if (verb === 'me' && req.method === 'GET') return send(res, 200, stateFor(d)), true;
      if (verb === 'start' && req.method === 'POST') { seen(d); return send(res, 200, start(d.room_id, `device:${d.name}`)), true; }
      if (verb === 'stop' && req.method === 'POST') { seen(d); return send(res, 200, stop(d.room_id, `device:${d.name}`)), true; }
      if (verb === 'hb' && req.method === 'POST') return send(res, 200, heartbeat(d, await jsonBody(req))), true;
      if (verb === 'ack' && req.method === 'POST') return send(res, 200, ack(d, await jsonBody(req))), true;
      if (verb === 'audio' && req.method === 'POST') { audioIn(d, url.searchParams.get('session'), await body(req), +url.searchParams.get('t') || null); return send(res, 200, { ok: true }), true; }
      if (verb === 'media' && req.method === 'POST') return send(res, 200, mediaIn(d, url, await body(req))), true;
      if (verb === 'media/end' && req.method === 'POST') return send(res, 200, mediaEnd(d, url)), true;
      if (verb === 'upload' && req.method === 'POST') { seen(d); return send(res, 200, await uploadChunk(req, url, { r: needRoom(d.room_id), d })), true; }
      // the device switches itself on / off (and may say what to send): {on, caps?}
      if (verb === 'enable' && req.method === 'POST') { const b = await jsonBody(req); updateDevice(d.id, { enabled: !!b.on, ...(b.caps ? { caps: b.caps } : {}) }); return send(res, 200, stateFor(needDev(d.id))), true; }
      const bl = verb.match(/^blob\/([a-f0-9]{16}\.wav)$/);
      if (bl && req.method === 'GET') {
        const f = path.join(BLOBS, bl[1]);
        if (!fs.existsSync(f)) return send(res, 404, { error: 'gone' }), true;
        res.writeHead(200, { 'content-type': 'audio/wav', 'cache-control': 'private, max-age=3600', ...CORS });
        fs.createReadStream(f).pipe(res); return true;
      }
      send(res, 404, { error: 'not found' }); return true;
    } catch (e) {
      send(res, e.code >= 400 && e.code < 600 ? e.code : 500, { error: e.message, ...(e.body || {}) });
      return true;
    }
  }
  // device websockets: /api/dev/ws (state push) and /api/dev/audio (PCM in)
  function deviceUpgrade(req, url) {
    const m = url.pathname.match(/^\/api\/dev\/(ws|audio)$/);
    if (!m) return null;
    const d = deviceFor(bearer(req, url));
    if (!d) return false;
    return (ws) => {
      seen(d);
      if (m[1] === 'audio') return audioSocket(ws, d, url);
      const r = R(d.id); r.sockets.add(ws);
      ws.send(JSON.stringify(stateFor(d)));
      const ping = setInterval(() => { if (ws.readyState === 1) { ws.ping(); seen(d); } }, 20_000);
      ws.on('message', async (raw) => {
        let x; try { x = JSON.parse(raw); } catch { return; }
        try {
          if (x.type === 'ack') ack(d, x);
          else if (x.type === 'hb') heartbeat(needDev(d.id), x);
          else if (x.type === 'start') start(d.room_id, `device:${d.name}`);
          else if (x.type === 'stop') stop(d.room_id, `device:${d.name}`);
          else if (x.type === 'state') ws.send(JSON.stringify(stateFor(needDev(d.id))));
        } catch (e) { ws.send(JSON.stringify({ type: 'error', message: e.message })); }
      });
      ws.on('close', () => { clearInterval(ping); r.sockets.delete(ws); });
    };
  }

  // app routes (signed in): return undefined when not ours
  async function appHttp(req, url, readJson) {
    const p = url.pathname, M = req.method;
    if (p === '/api/rooms' && M === 'GET') return list('room');
    if (p === '/api/rooms' && M === 'POST') return create({ ...(await readJson(req)), kind: 'room' });
    if (p === '/api/people' && M === 'GET') return list('person');
    if (p === '/api/people' && M === 'POST') return create({ ...(await readJson(req)), kind: 'person' });
    let m = p.match(new RegExp(`^/api/(?:rooms|people)/(${SPACE})(?:/([a-z]+))?$`));
    if (m) {
      const [, rid, verb] = m;
      // the file is the raw request body, in chunks: ?uid=&seq=&last=1&name=&mime=&last_modified=&t0=
      if (verb === 'upload' && M === 'POST') return uploadChunk(req, url, { r: needRoom(rid), d: null });
      if (verb === 'drive' && M === 'POST') return setDrive(rid, (await readJson(req)).folder || '');
      if (!verb && M === 'GET') return get(rid);
      if (!verb && M === 'PATCH') return update(rid, await readJson(req));
      if (!verb && M === 'DELETE') return remove(rid);
      if (verb === 'devices' && M === 'POST') return addDevice(rid, await readJson(req));
      if (verb === 'start' && M === 'POST') return start(rid, 'app');
      if (verb === 'stop' && M === 'POST') return stop(rid, 'app');
      if (verb === 'commands' && M === 'POST') return command({ room: rid }, await readJson(req));
    }
    // rebuild a finished session's recording.mp4 (after a fix, or if it failed)
    m = p.match(/^\/api\/rooms\/sessions\/(call_[a-f0-9]+)\/recompose$/);
    if (m && M === 'POST') {
      const c = q.get.get(m[1]);
      if (!c || c.platform !== 'room') throw err(404, 'no such room session');
      if (c.state === 'joined_recording' || composing.has(c.id)) throw err(409, 'session is still live or being put together');
      compose(c.id).catch((e) => { log(`compose ${c.id}: ${e.message}`); composing.delete(c.id); });
      return { ok: true, composing: true };
    }
    m = p.match(/^\/api\/devices\/(dev_[a-f0-9]+)(?:\/([a-z]+))?$/);
    if (m) {
      const [, did, verb] = m;
      if (!verb && M === 'GET') return { ...withToken(needDev(did)), commands: commandLog(did) };
      if (!verb && M === 'PATCH') return updateDevice(did, await readJson(req));
      if (!verb && M === 'DELETE') return removeDevice(did);
      if (verb === 'rotate' && M === 'POST') return rotate(did);
      if (verb === 'commands' && M === 'POST') return command({ device: did }, await readJson(req));
    }
    return undefined;
  }

  // a room call can be stopped / spoken into through the normal call verbs too
  const isRoomCall = (c) => c?.platform === 'room';
  function leaveCall(c) { if (c.state !== 'joined_recording') throw err(409, `session is ${c.state}`); return stopCall(c, 'leave'); }
  async function emitCall(c, e) {
    if (c.state !== 'joined_recording') throw err(409, `session is ${c.state}`);
    if (e.type === 'speak') return command({ room: c.room_id, to: 'online' }, { type: 'speak', text: e.text, lang: e.lang, voice: e.voice });
    if (e.type === 'audio' && e.url) return command({ room: c.room_id, to: 'online' }, { type: 'play', url: e.url });
    if (e.type === 'image' && e.url) return command({ room: c.room_id, to: 'online' }, { type: 'show', url: e.url });
    throw err(400, 'room sessions support speak, audio {url} and image {url}');
  }
  const msgCall = (c, { text }) => command({ room: c.room_id, to: 'online' }, { type: 'message', text });

  return { list, get, create, update, remove, addDevice, updateDevice, removeDevice, rotate, start, stop, command, commandLog, compose,
    deviceHttp, deviceUpgrade, appHttp, isRoomCall, leaveCall, emitCall, msgCall, withToken, needDev };
}
