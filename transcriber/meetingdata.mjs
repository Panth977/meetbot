// Everything the meeting view needs besides the transcript lines:
//   media     — where the recording is and the clock it runs on (t0 = recording start, epoch ms)
//   timeline  — chat messages, joins/leaves, screen shares, bot actions, as seconds into the recording
//   captions  — WebVTT built from the (edited) transcript, "Speaker: text"
//   labels    — markers the owner (or an agent) puts on the timeline
//   notes     — one Markdown document per meeting; links like [text](#t=754) or [text](#t=754&box=.1,.2,.3,.2)
//               jump the video to 12:34 (and outline a part of the frame)
import fs from 'node:fs';
import path from 'node:path';

export function meetingData({ db, ARCHIVE, one, all, exec }) {
  db.exec(`CREATE TABLE IF NOT EXISTS labels (id INTEGER PRIMARY KEY, meeting_id TEXT, t REAL, dur REAL DEFAULT 0, text TEXT,
      color TEXT, by TEXT, created_at INTEGER, updated_at INTEGER);
    CREATE INDEX IF NOT EXISTS labels_meeting ON labels (meeting_id, t);
    CREATE TABLE IF NOT EXISTS notes (meeting_id TEXT PRIMARY KEY, markdown TEXT, updated_at INTEGER, by TEXT);`);
  for (const col of ['recording_start_ms INTEGER', 'calendar_event_id TEXT']) { try { db.exec(`ALTER TABLE meetings ADD COLUMN ${col}`); } catch {} }

  const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
  const readJsonl = (f) => { try { return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return []; } };

  function folder(id) {
    const m = one('SELECT folder FROM meetings WHERE id = ?', id);
    if (!m) throw Object.assign(new Error(`no meeting ${id}`), { code: 404 });
    return path.join(ARCHIVE, m.folder);
  }

  // The recording's clock. Attendee reports when the first frame was captured; older calls fall back to
  // the join time (good to a few seconds).
  function t0(id) {
    const m = one('SELECT recording_start_ms, started_at FROM meetings WHERE id = ?', id);
    const call = readJson(path.join(folder(id), 'call.json'), {});
    return m?.recording_start_ms || call.recording_start_ms || call.joined_at || m?.started_at || call.created_at || 0;
  }

  function media(id) {
    const dir = folder(id);
    const call = readJson(path.join(dir, 'call.json'), {});
    const has = fs.existsSync(path.join(dir, 'recording.mp4'));
    return { t0: t0(id), recording: has ? `../api/calls/${id}/file?path=recording.mp4` : null, title: call.title || null, url: call.url, platform: call.platform, calendar_event_id: call.calendar_event_id || null, state: call.state };
  }

  function timeline(id) {
    const dir = folder(id), base = t0(id), out = [];
    const sec = (ms) => Math.max(0, (ms - base) / 1000);
    for (const c of readJsonl(path.join(dir, 'chat.jsonl'))) out.push({ t: sec(c.timestamp_ms || c.at), kind: 'chat', who: c.sender_name || '', text: c.text });
    for (const e of readJsonl(path.join(dir, 'events.jsonl'))) {
      const d = e.data || {};
      if (e.type?.startsWith('participant_events')) {
        const ev = d.event_type;
        if (['join', 'leave', 'screenshare_start', 'screenshare_stop'].includes(ev)) out.push({ t: sec(e.at), kind: ev, who: d.participant_name || '', text: { join: 'joined', leave: 'left', screenshare_start: 'started sharing the screen', screenshare_stop: 'stopped sharing' }[ev] });
      } else if (e.type === 'emit') out.push({ t: sec(e.at), kind: 'bot', who: 'MeetBot', text: `${e.kind}${e.text ? `: ${e.text}` : ''}` });
      else if (e.type === 'bot.state_change' && ['joined_recording', 'ended'].includes(d.new_state)) out.push({ t: sec(e.at), kind: 'state', who: 'MeetBot', text: d.new_state === 'ended' ? 'call ended' : 'started recording' });
    }
    return out.sort((a, b) => a.t - b.t);
  }

  const ts = (s) => { const ms = Math.max(0, Math.round(s * 1000)); const h = Math.floor(ms / 3600000), m = Math.floor(ms / 60000) % 60, x = Math.floor(ms / 1000) % 60; return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`; };
  function captions(id) {
    const base = t0(id);
    const rows = all('SELECT l.start_ms, l.end_ms, l.text, s.name FROM lines l LEFT JOIN speakers s ON s.id = l.speaker_id WHERE l.meeting_id = ? AND length(l.text) > 0 ORDER BY l.start_ms', id);
    const cues = rows.map((r, i) => `${i + 1}\n${ts((r.start_ms - base) / 1000)} --> ${ts((r.end_ms - base) / 1000 + 0.6)}\n<v ${(r.name || '?').replace(/[<>]/g, '')}>${(r.name || '?').replace(/[<>]/g, '')}: ${r.text.replace(/-->/g, '→')}`);
    return `WEBVTT\n\n${cues.join('\n\n')}\n`;
  }

  const labels = {
    list: (id) => all('SELECT * FROM labels WHERE meeting_id = ? ORDER BY t', id),
    add: (id, { t, dur = 0, text, color = '#f5a524' }, by = 'owner') => {
      if (typeof t !== 'number' || !text) throw Object.assign(new Error('t (seconds) and text are required'), { code: 400 });
      const r = exec('INSERT INTO labels (meeting_id, t, dur, text, color, by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)', id, t, dur, text, color, by, Date.now(), Date.now());
      return one('SELECT * FROM labels WHERE id = ?', Number(r.lastInsertRowid));
    },
    edit: (lid, b) => { const l = one('SELECT * FROM labels WHERE id = ?', lid); if (!l) throw Object.assign(new Error('no label'), { code: 404 });
      exec('UPDATE labels SET t = ?, dur = ?, text = ?, color = ?, updated_at = ? WHERE id = ?', b.t ?? l.t, b.dur ?? l.dur, b.text ?? l.text, b.color ?? l.color, Date.now(), lid); return one('SELECT * FROM labels WHERE id = ?', lid); },
    remove: (lid) => { exec('DELETE FROM labels WHERE id = ?', lid); return { ok: true }; },
  };

  const notes = {
    get: (id) => one('SELECT markdown, updated_at, by FROM notes WHERE meeting_id = ?', id) || { markdown: '', updated_at: null, by: null },
    set: (id, markdown, by = 'owner') => { exec('INSERT INTO notes (meeting_id, markdown, updated_at, by) VALUES (?,?,?,?) ON CONFLICT (meeting_id) DO UPDATE SET markdown = excluded.markdown, updated_at = excluded.updated_at, by = excluded.by', id, markdown ?? '', Date.now(), by); return notes.get(id); },
  };

  return { media, timeline, captions, labels, notes, t0, folder };
}
