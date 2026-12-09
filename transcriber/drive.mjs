// Archive to bot@'s Google Drive. The server disk stays the fast copy; Drive is the archive.
//   My Drive / MeetBot/                       shared once with SHARE_WITH (writer)
//     2026-12-01 15:00 · Weekly sync (call_…)/
//       recording.mp4  transcript.md  transcript.json  notes.md  labels.json  chat.jsonl  events.jsonl
// Text files are re-uploaded when their content changes (sha1 per file in drive_files); the recording once.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { gapi, googleReady } from './google.mjs';

const API = 'https://www.googleapis.com/drive/v3';
const UP = 'https://www.googleapis.com/upload/drive/v3';
const ROOT_NAME = process.env.DRIVE_ROOT || 'MeetBot';
const SHARE_WITH = process.env.DRIVE_SHARE_WITH || '';
const EVERY_MS = Number(process.env.DRIVE_SYNC_MS || 5 * 60_000);
const FOLDER = 'application/vnd.google-apps.folder';

export function driveArchive({ db, ARCHIVE, one, all, exec, transcriptText, md, log = console.log }) {
  db.exec(`CREATE TABLE IF NOT EXISTS drive_files (meeting_id TEXT, name TEXT, file_id TEXT, sha TEXT, at INTEGER, PRIMARY KEY (meeting_id, name));
    CREATE TABLE IF NOT EXISTS drive_kv (k TEXT PRIMARY KEY, v TEXT);`);
  let lastRun = null, lastError = null, busy = false;
  const kv = (k, v) => (v === undefined ? one('SELECT v FROM drive_kv WHERE k = ?', k)?.v : exec('INSERT INTO drive_kv (k, v) VALUES (?,?) ON CONFLICT (k) DO UPDATE SET v = excluded.v', k, v));
  const q = (s) => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");

  async function folderId(name, parent) {
    const found = await gapi('GET', `${API}/files?${new URLSearchParams({ q: `name='${q(name)}' and mimeType='${FOLDER}' and trashed=false${parent ? ` and '${parent}' in parents` : " and 'root' in parents"}`, fields: 'files(id)' })}`);
    if (found.files?.[0]) return found.files[0].id;
    return (await gapi('POST', `${API}/files?fields=id`, { name, mimeType: FOLDER, ...(parent ? { parents: [parent] } : {}) })).id;
  }

  async function root() {
    let id = kv('root');
    if (!id) { id = await folderId(ROOT_NAME); kv('root', id); }
    if (SHARE_WITH && kv('shared') !== SHARE_WITH) {
      await gapi('POST', `${API}/files/${id}/permissions?sendNotificationEmail=true&emailMessage=${encodeURIComponent('MeetBot archive: recordings, transcripts and notes.')}`, { type: 'user', role: 'writer', emailAddress: SHARE_WITH });
      kv('shared', SHARE_WITH);
    }
    return id;
  }

  async function upload(meetingId, parent, name, data, mime) {
    const sha = crypto.createHash('sha1').update(data).digest('hex');
    const prev = one('SELECT * FROM drive_files WHERE meeting_id = ? AND name = ?', meetingId, name);
    if (prev?.sha === sha) return false;
    // resumable upload: works for big recordings too
    const meta = prev?.file_id ? {} : { name, parents: [parent] };
    const url = prev?.file_id ? `${UP}/files/${prev.file_id}?uploadType=resumable` : `${UP}/files?uploadType=resumable`;
    const start = await gapi(prev?.file_id ? 'PATCH' : 'POST', url, meta, { response: true, headers: { 'X-Upload-Content-Type': mime, 'X-Upload-Content-Length': String(data.length) } });
    if (!start.ok) throw new Error(`drive upload start ${name}: ${start.status} ${(await start.text()).slice(0, 200)}`);
    const put = await fetch(start.headers.get('location'), { method: 'PUT', headers: { 'content-type': mime, 'content-length': String(data.length) }, body: data });
    const d = await put.json().catch(() => ({}));
    if (!put.ok) throw new Error(`drive upload ${name}: ${put.status} ${d?.error?.message || ''}`);
    exec('INSERT INTO drive_files (meeting_id, name, file_id, sha, at) VALUES (?,?,?,?,?) ON CONFLICT (meeting_id, name) DO UPDATE SET file_id = excluded.file_id, sha = excluded.sha, at = excluded.at', meetingId, name, d.id || prev?.file_id, sha, Date.now());
    return true;
  }

  async function archiveMeeting(m, rootId) {
    const dir = path.join(ARCHIVE, m.folder);
    const call = (() => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'call.json'), 'utf8')); } catch { return {}; } })();
    const when = new Date(m.started_at || call.created_at || Date.now()).toISOString().slice(0, 16).replace('T', ' ');
    let fid = kv(`folder:${m.id}`);
    if (!fid) { fid = await folderId(`${when} · ${(call.title || m.title || m.platform || 'meeting').replace(/[/\\]/g, '-')} (${m.id})`, rootId); kv(`folder:${m.id}`, fid); }
    let n = 0;
    const rec = path.join(dir, 'recording.mp4');
    // the recording once, and again when it was rebuilt (a room / person session that got an upload later)
    const up = one("SELECT at FROM drive_files WHERE meeting_id = ? AND name = 'recording.mp4'", m.id);
    if (fs.existsSync(rec) && (!up || fs.statSync(rec).mtimeMs > up.at)) n += await upload(m.id, fid, 'recording.mp4', fs.readFileSync(rec), 'video/mp4');
    if (fs.existsSync(path.join(dir, 'trim.json'))) n += await upload(m.id, fid, 'trim.json', fs.readFileSync(path.join(dir, 'trim.json')), 'application/json');
    n += await upload(m.id, fid, 'transcript.md', Buffer.from(transcriptText(m.id, 'md')), 'text/markdown');
    n += await upload(m.id, fid, 'transcript.json', Buffer.from(JSON.stringify(transcriptText(m.id, 'json'), null, 2)), 'application/json');
    n += await upload(m.id, fid, 'notes.md', Buffer.from(md.notes.get(m.id).markdown || ''), 'text/markdown');
    n += await upload(m.id, fid, 'labels.json', Buffer.from(JSON.stringify(md.labels.list(m.id), null, 2)), 'application/json');
    for (const f of ['chat.jsonl', 'events.jsonl', 'participants.json']) if (fs.existsSync(path.join(dir, f))) n += await upload(m.id, fid, f, fs.readFileSync(path.join(dir, f)), 'application/json');
    return n;
  }

  async function run() {
    if (busy || !googleReady()) return;
    busy = true;
    try {
      const rootId = await root();
      // finished meetings whose transcription is done; also anything edited since its last upload
      const ms = all(`SELECT m.* FROM meetings m WHERE m.state IN ('ended','fatal_error') AND NOT EXISTS (SELECT 1 FROM lines l WHERE l.meeting_id = m.id AND l.status = 'pending')
        AND m.url NOT LIKE 'test://%' ORDER BY m.started_at DESC LIMIT 50`);
      let changed = 0;
      for (const m of ms) changed += await archiveMeeting(m, rootId);
      if (changed) log(`drive: ${changed} file(s) archived`);
      lastRun = Date.now(); lastError = null;
    } catch (e) { lastError = e.message; log('drive', e.message); }
    finally { busy = false; }
  }

  setInterval(() => run().catch(() => {}), EVERY_MS).unref();
  setTimeout(() => run().catch(() => {}), 20_000).unref();
  return { run, status: () => ({ connected: googleReady() && !lastError, last_run: lastRun, error: lastError, root: kv('root') ? `https://drive.google.com/drive/folders/${kv('root')}` : null, shared_with: kv('shared') || null }),
    link: (id) => { const f = kv(`folder:${id}`); return f ? `https://drive.google.com/drive/folders/${f}` : null; } };
}
