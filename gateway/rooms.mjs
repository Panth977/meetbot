// Rooms: meetings recorded by devices in a physical room (microphones, cameras, screens) instead of a bot in an
// online call. A room session is a call like any other (platform "room", id call_…): it writes the same archive
// folder (call.json, participants.json, events.jsonl, audio/<device>/<ms>.wav + utterances.jsonl, recording.mp4),
// so the transcriber, speakers, meeting view, notes, Drive archive and MCP work on it unchanged.
//
//   room      a place: name, mic mode (loudest | all), idle auto-stop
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
//   POST /api/dev/ack {seq, result}                               a command was carried out
//   GET  /api/dev/blob/<name>                                     files commands point at (speech audio)
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const RATE = 16000, SIL_MS = 700, MAX_MS = 25000, MIN_MS = 400, RMS_ON = 350;
const HOLD_MS = 3000;          // an utterance waits this long for overlapping ones from other mics
const KEEP_MS = 30_000;        // kept lines stay comparison partners this long (a far mic over a slow network closes late)
const ONLINE_MS = 45_000;      // a device is online when it polled / sent within this window
const GRACE_MS = 10_000;       // after Stop, devices still deliver their last chunks (MediaRecorder flushes on stop)
const TRACKS = new Set(['cam', 'screen', 'av', 'audio']);
const EXT = (mime) => (/mp4/.test(mime) ? 'mp4' : /ogg/.test(mime) ? 'ogg' : 'webm');
const id = (p) => `${p}_${crypto.randomBytes(6).toString('hex')}`;
const err = (code, m) => Object.assign(new Error(m), { code });

export function rooms({ db, ARCHIVE, STATE_DIR, PUBLIC, q, callDir, append, writeJson, saveMeta, publish, people, tts, log = console.log }) {
  db.exec(`CREATE TABLE IF NOT EXISTS rooms (id TEXT PRIMARY KEY, name TEXT, mic_mode TEXT DEFAULT 'loudest', idle_stop_min INTEGER DEFAULT 10, created_at INTEGER);
    CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, room_id TEXT, name TEXT, caps TEXT, gen INTEGER DEFAULT 1, created_at INTEGER, last_seen INTEGER, info TEXT);
    CREATE TABLE IF NOT EXISTS tracks (call_id TEXT, device_id TEXT, kind TEXT, seg TEXT, mime TEXT, file TEXT, start_ms INTEGER, end_ms INTEGER, bytes INTEGER DEFAULT 0, next_seq INTEGER DEFAULT 0,
      PRIMARY KEY (call_id, device_id, kind, seg));
    CREATE TABLE IF NOT EXISTS commands (seq INTEGER PRIMARY KEY AUTOINCREMENT, device_id TEXT, type TEXT, body TEXT, created_at INTEGER, acked_at INTEGER, result TEXT);`);
  for (const col of ['room_id TEXT', 'started_by TEXT']) { try { db.exec(`ALTER TABLE calls ADD COLUMN ${col}`); } catch {} }
  try { db.exec("ALTER TABLE rooms ADD COLUMN clean TEXT DEFAULT 'noise'"); } catch {}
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
  const needRoom = (rid) => one('SELECT * FROM rooms WHERE id = ?', rid) || (() => { throw err(404, `no room ${rid}`); })();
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
    return { id: d.id, room_id: d.room_id, name: d.name, caps: caps(d), online: online(d), last_seen: d.last_seen, level: r.level, streaming: r.streaming, info, created_at: d.created_at, noise: noiseOf(r) };
  }
  function publicSession(c) {
    if (!c) return null;
    const tr = all('SELECT device_id, kind, seg, mime, start_ms, end_ms, bytes FROM tracks WHERE call_id = ? ORDER BY start_ms', c.id);
    const lines = (() => { try { return fs.readFileSync(path.join(callDir(c), 'utterances.jsonl'), 'utf8').split('\n').filter(Boolean).length; } catch { return 0; } })();
    const rec = fs.existsSync(path.join(callDir(c), 'recording.mp4'));
    return { id: c.id, room_id: c.room_id, title: c.title, state: c.state, live: c.state === 'joined_recording', started_at: c.joined_at || c.created_at, ended_at: c.ended_at, started_by: c.started_by, tracks: tr, utterances: lines, recording: rec, composing: composing.has(c.id), folder: c.dir };
  }
  function publicRoom(r, { sessions = 0 } = {}) {
    const devs = all('SELECT * FROM devices WHERE room_id = ? ORDER BY created_at', r.id).map(publicDevice);
    const out = { id: r.id, name: r.name, mic_mode: r.mic_mode, clean: r.clean || 'noise', idle_stop_min: r.idle_stop_min, created_at: r.created_at, devices: devs, live: publicSession(liveSession(r.id)) };
    if (sessions) out.sessions = all(`SELECT * FROM calls WHERE room_id = ? AND platform = 'room' ORDER BY created_at DESC LIMIT ?`, r.id, sessions).map(publicSession);
    else out.session_count = one(`SELECT COUNT(*) AS n FROM calls WHERE room_id = ? AND platform = 'room'`, r.id).n;
    return out;
  }

  const list = () => all('SELECT * FROM rooms ORDER BY created_at').map((r) => publicRoom(r));
  const get = (rid) => publicRoom(needRoom(rid), { sessions: 100 });
  function create({ name }) {
    if (!name?.trim()) throw err(400, 'name is required');
    const r = { id: id('room'), name: name.trim().slice(0, 80) };
    exec('INSERT INTO rooms (id, name, created_at) VALUES (?,?,?)', r.id, r.name, Date.now());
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
    exec('UPDATE devices SET name = ?, caps = ?, room_id = ? WHERE id = ?', b.name?.trim() ? b.name.trim().slice(0, 80) : d.name, JSON.stringify(b.caps ? cleanCaps(b.caps) : caps(d)), b.room_id || d.room_id, did);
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
  function start(rid, by = 'app') {
    const r = needRoom(rid);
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
    const c = sid ? q.get.get(sid) : liveSession(d.room_id);
    if (!c || c.room_id !== d.room_id) throw err(404, 'no such session for this room');
    // a session that just ended still takes the devices' last chunks for a few seconds
    if (c.state !== 'joined_recording' && !(c.ended_at && Date.now() - c.ended_at < GRACE_MS)) throw err(409, 'session has ended');
    return c;
  }

  // ── device state, long poll, websocket push ──────────────────────────────────────────────────────
  function stateFor(d, after = 0) {
    const r = one('SELECT * FROM rooms WHERE id = ?', d.room_id);
    const s = liveSession(d.room_id);
    const c = caps(d);
    const cmds = all('SELECT seq, type, body, created_at FROM commands WHERE device_id = ? AND acked_at IS NULL AND seq > ? AND created_at > ? ORDER BY seq LIMIT 20', d.id, after, Date.now() - 3600_000)
      .map((x) => ({ seq: x.seq, type: x.type, ...JSON.parse(x.body || '{}'), created_at: x.created_at }));
    return {
      type: 'state', server_time: Date.now(),
      device: { id: d.id, name: d.name, caps: c },
      room: r ? { id: r.id, name: r.name } : null,
      session: s ? { id: s.id, started_at: s.joined_at || s.created_at, started_by: s.started_by } : null,
      record: !!s,
      want: { audio: !!s && c.audio, cam: !!s && c.cam, screen: !!s && c.screen },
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
    exec('UPDATE tracks SET bytes = bytes + ?, next_seq = next_seq + 1, end_ms = ? WHERE call_id = ? AND device_id = ? AND kind = ? AND seg = ?', body.length, Date.now(), c.id, d.id, kind, seg);
    seen(d);
    const r = R(d.id); r.lastData = Date.now(); r.streaming = { ...r.streaming, [kind === 'av' ? 'cam' : kind]: true, ...(kind === 'av' || kind === 'audio' ? { audio: true } : {}) };
    if (kind === 'av' || kind === 'audio') decode(c, d, t).write(body);
    return { ok: true, next_seq: t.next_seq + 1 };
  }
  function decode(c, d, t) {
    const k = `${c.id}|${d.id}|${t.kind}|${t.seg}`;
    if (decoders.has(k)) return decoders.get(k);
    const ff = spawn('ffmpeg', ['-loglevel', 'error', '-i', 'pipe:0', '-vn', '-ac', '1', '-ar', String(RATE), '-f', 's16le', 'pipe:1'], { stdio: ['pipe', 'pipe', 'ignore'] });
    let pos = 0; const base = t.start_ms;
    ff.stdout.on('data', (pcm) => { try { { const cc = q.get.get(c.id); if (!cc || (cc.state !== 'joined_recording' && Date.now() - (cc.ended_at || 0) > GRACE_MS)) return; } const s = sink(c, d); s.write(pcm, Date.now(), base + (pos / 2 / RATE) * 1000); pos += pcm.length; } catch {} });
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
    const c = sid ? q.get.get(sid) : liveSession(d.room_id);
    if (!c || c.room_id !== d.room_id) throw err(404, 'no such session');
    exec('UPDATE tracks SET end_ms = ? WHERE call_id = ? AND device_id = ? AND kind = ? AND seg = ?', Date.now(), c.id, d.id, kind, seg);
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
  async function compose(cid) {
    const c = q.get.get(cid); if (!c) return;
    composing.add(cid);
    const dir = callDir(c), t0 = c.recording_start_ms || c.joined_at || c.created_at;
    const D = Math.max(1, ((c.ended_at || Date.now()) - t0) / 1000);
    const tr = all('SELECT * FROM tracks WHERE call_id = ? AND bytes > 0 ORDER BY start_ms', cid).filter((t) => fs.existsSync(path.join(dir, t.file)));
    const vids = tr.filter((t) => ['cam', 'screen', 'av'].includes(t.kind));
    const mics = tr.filter((t) => t.kind === 'mic');
    const room = one('SELECT mic_mode, clean FROM rooms WHERE id = ?', c.room_id);
    // audio: in "loudest" mode the mic that won most lines; otherwise every mic
    let useMics = mics;
    if ((room?.mic_mode || 'loudest') === 'loudest' && mics.length) {
      const counts = {}; try { for (const l of fs.readFileSync(path.join(dir, 'utterances.jsonl'), 'utf8').split('\n').filter(Boolean)) { const u = JSON.parse(l); counts[u.participant_uuid] = (counts[u.participant_uuid] || 0) + 1; } } catch {}
      const best = Object.entries(counts).sort((a, b) => b[1] - a[1])[0]?.[0] || mics[0].device_id;
      useMics = mics.filter((m) => m.device_id === best);
    }
    // Two passes, then a mux: with the WebM cameras and the raw mics in one filter graph ffmpeg starves the
    // audio (a 60 s session came out with 12 s of sound).
    const W = 1280, H = 720, out = path.join(dir, 'recording.mp4'), tmpV = out + '.v.mp4', tmpA = out + '.a.m4a';
    const screens = vids.filter((v) => v.kind === 'screen');
    const camDevs = [...new Set(vids.filter((v) => v.kind !== 'screen').map((v) => v.device_id))];
    const dims = {};
    for (const v of vids) dims[v.device_id + v.kind] ??= await probe(path.join(dir, v.file));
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
      const off = Math.max(0, (v.start_ms - t0) / 1000);
      vargs.push('-i', path.join(dir, v.file));
      const b = box(v);
      fl.push(`[${n}:v]setpts=PTS-STARTPTS+${off.toFixed(3)}/TB,fps=15,scale=${b.w}:${b.h}:force_original_aspect_ratio=decrease,pad=${b.w}:${b.h}:(ow-iw)/2:(oh-ih)/2:color=0x0b0c10[v${n}]`);
      fl.push(`[${last}][v${n}]overlay=${b.x}:${b.y}:eof_action=pass[o${n}]`);
      last = `o${n}`; n++;
    }
    if (fl.length) vargs.push('-filter_complex', fl.join(';'));
    vargs.push('-map', vids.length ? `[${last}]` : '0:v', '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-pix_fmt', 'yuv420p', '-t', D.toFixed(2), tmpV);
    await ff(vargs);
    let hasAudio = false;
    if (useMics.length) {
      const aargs = ['-loglevel', 'error', '-y'], af = [], aIn = [];
      // clean-up (noise / room echo) through the speech service; on any failure the raw mic is used
      const mode = CLEAN[room?.clean || 'noise'] || 'none';
      const cleaned = [];
      for (const m of useMics) cleaned.push(mode === 'none' ? null : await cleanMic(path.join(dir, m.file), mode).catch((e) => { log(`clean ${m.file}: ${e.message}`); return null; }));
      useMics.forEach((m, i) => {
        if (cleaned[i]) aargs.push('-i', cleaned[i]);
        else aargs.push('-f', 's16le', '-ar', String(RATE), '-ac', '1', '-i', path.join(dir, m.file));
        const off = Math.max(0, m.start_ms - t0);
        af.push(`[${i}:a]adelay=${off}|${off}[a${i}]`); aIn.push(`[a${i}]`);
      });
      af.push(`${aIn.join('')}amix=inputs=${aIn.length}:normalize=0:dropout_transition=0,apad[aout]`);
      aargs.push('-filter_complex', af.join(';'), '-map', '[aout]', '-c:a', 'aac', '-b:a', '96k', '-t', D.toFixed(2), tmpA);
      await ff(aargs);
      hasAudio = true;
    }
    await ff(['-loglevel', 'error', '-y', '-i', tmpV, ...(hasAudio ? ['-i', tmpA, '-map', '0:v', '-map', '1:a'] : []), '-c', 'copy', '-movflags', '+faststart', out + '.tmp.mp4']);
    for (const f of [tmpV, tmpA]) fs.rmSync(f, { force: true });
    for (const f of fs.readdirSync(path.join(dir, 'media')).filter((x) => x.endsWith('.clean.wav'))) fs.rmSync(path.join(dir, 'media', f), { force: true });
    fs.renameSync(out + '.tmp.mp4', out);
    const size = fs.statSync(out).size;
    append(c, 'events.jsonl', { type: 'recording_saved', at: Date.now(), bytes: size, tracks: tr.length });
    publish(cid, 'recording', { bytes: size });
    composing.delete(cid);
    log(`room session ${cid}: recording.mp4 ${size} bytes from ${vids.length} video + ${useMics.length} audio tracks`);
  }

  // idle auto-stop: no data from any device of the room for idle_stop_min minutes
  setInterval(() => {
    for (const c of all(`SELECT * FROM calls WHERE platform = 'room' AND state = 'joined_recording'`)) {
      const r = one('SELECT * FROM rooms WHERE id = ?', c.room_id);
      if (!r) { stopCall(c, 'room deleted'); continue; }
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
    if (p === '/api/rooms' && M === 'GET') return list();
    if (p === '/api/rooms' && M === 'POST') return create(await readJson(req));
    let m = p.match(/^\/api\/rooms\/(room_[a-f0-9]+)(?:\/([a-z]+))?$/);
    if (m) {
      const [, rid, verb] = m;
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
