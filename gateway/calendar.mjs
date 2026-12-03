// bot@'s Google Calendar: anyone can invite the bot, but it only joins meetings the owner approved.
// - sync: every SYNC_MS, events from 30 days back to 30 days ahead land in cal_events (status pending /
//   approved / declined). A decision on a whole series (recurring meeting) is a cal_rules row and applies to
//   every instance, including future ones.
// - join: an approved event with a meeting link gets the bot JOIN_EARLY_MS before it starts.
// - approve also RSVPs "yes" on bot@'s calendar, decline RSVPs "no" (best effort).
import { gapi, googleReady, botEmail } from './google.mjs';

const CAL = 'https://www.googleapis.com/calendar/v3/calendars/primary/events';
const SYNC_MS = Number(process.env.CAL_SYNC_MS || 60_000);
const JOIN_EARLY_MS = Number(process.env.CAL_JOIN_EARLY_MS || 60_000);
const LINK = /https:\/\/(meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}|teams\.(microsoft|live)\.com\/[^\s"<>]+|[\w.-]*zoom\.us\/j\/[^\s"<>]+)/i;

export function calendar({ db, join, log = console.log }) {
  db.exec(`CREATE TABLE IF NOT EXISTS cal_events (id TEXT PRIMARY KEY, series_id TEXT, title TEXT, start_ms INTEGER,
      end_ms INTEGER, all_day INTEGER, meet_url TEXT, organizer TEXT, attendees TEXT, status TEXT DEFAULT 'pending',
      decided_by TEXT, call_id TEXT, cancelled INTEGER DEFAULT 0, html_link TEXT, updated_at INTEGER);
    CREATE INDEX IF NOT EXISTS cal_events_start ON cal_events (start_ms);
    CREATE TABLE IF NOT EXISTS cal_rules (series_id TEXT PRIMARY KEY, decision TEXT, at INTEGER);`);
  const one = (sql, ...a) => db.prepare(sql).get(...a);
  const all = (sql, ...a) => db.prepare(sql).all(...a);
  const exec = (sql, ...a) => db.prepare(sql).run(...a);
  let lastSync = null, lastError = null;

  function linkOf(ev) {
    if (ev.hangoutLink) return ev.hangoutLink;
    const ep = ev.conferenceData?.entryPoints?.find((e) => e.entryPointType === 'video');
    if (ep?.uri) return ep.uri;
    const m = `${ev.location || ''} ${ev.description || ''}`.match(LINK);
    return m ? m[0].replace(/[).,]+$/, '') : null;
  }

  async function sync() {
    if (!googleReady()) { lastError = 'no service-account key'; return; }
    try {
      const timeMin = new Date(Date.now() - 30 * 86400_000).toISOString();
      const timeMax = new Date(Date.now() + 30 * 86400_000).toISOString();
      let pageToken, seen = new Set();
      do {
        const q = new URLSearchParams({ singleEvents: 'true', orderBy: 'startTime', timeMin, timeMax, maxResults: '250', showDeleted: 'true', ...(pageToken ? { pageToken } : {}) });
        const d = await gapi('GET', `${CAL}?${q}`);
        for (const ev of d.items || []) {
          seen.add(ev.id);
          const start = Date.parse(ev.start?.dateTime || ev.start?.date), end = Date.parse(ev.end?.dateTime || ev.end?.date);
          const series = ev.recurringEventId || null;
          const prev = one('SELECT * FROM cal_events WHERE id = ?', ev.id);
          const rule = series ? one('SELECT decision FROM cal_rules WHERE series_id = ?', series) : null;
          let status = prev?.status || 'pending', decidedBy = prev?.decided_by || null;
          if (rule && (!prev || prev.decided_by !== 'event')) { status = rule.decision; decidedBy = 'series'; }
          exec(`INSERT INTO cal_events (id, series_id, title, start_ms, end_ms, all_day, meet_url, organizer, attendees, status, decided_by, cancelled, html_link, updated_at)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT (id) DO UPDATE SET series_id=excluded.series_id, title=excluded.title,
                start_ms=excluded.start_ms, end_ms=excluded.end_ms, all_day=excluded.all_day, meet_url=excluded.meet_url, organizer=excluded.organizer,
                attendees=excluded.attendees, status=excluded.status, decided_by=excluded.decided_by, cancelled=excluded.cancelled,
                html_link=excluded.html_link, updated_at=excluded.updated_at`,
            ev.id, series, ev.summary || '(no title)', start, end, ev.start?.date ? 1 : 0, linkOf(ev), ev.organizer?.email || null,
            JSON.stringify((ev.attendees || []).map((a) => ({ email: a.email, name: a.displayName, response: a.responseStatus, self: !!a.self }))),
            status, decidedBy, ev.status === 'cancelled' ? 1 : 0, ev.htmlLink || null, Date.now());
        }
        pageToken = d.nextPageToken;
      } while (pageToken);
      lastSync = Date.now(); lastError = null;
    } catch (e) { lastError = e.message; log('calendar sync', e.message); }
  }

  async function rsvp(id, response) {
    try {
      const ev = await gapi('GET', `${CAL}/${encodeURIComponent(id)}`);
      const attendees = (ev.attendees || []).map((a) => (a.self || a.email === botEmail ? { ...a, responseStatus: response } : a));
      await gapi('PATCH', `${CAL}/${encodeURIComponent(id)}?sendUpdates=none`, { attendees });
    } catch (e) { log('rsvp', id, e.message); }
  }

  async function decide(id, decision, scope = 'one') {
    if (!['approved', 'declined', 'pending'].includes(decision)) throw Object.assign(new Error('decision: approved | declined | pending'), { code: 400 });
    const ev = one('SELECT * FROM cal_events WHERE id = ?', id);
    if (!ev) throw Object.assign(new Error(`no calendar event ${id}`), { code: 404 });
    if (scope === 'series' && ev.series_id) {
      if (decision === 'pending') exec('DELETE FROM cal_rules WHERE series_id = ?', ev.series_id);
      else exec('INSERT INTO cal_rules (series_id, decision, at) VALUES (?,?,?) ON CONFLICT (series_id) DO UPDATE SET decision = excluded.decision, at = excluded.at', ev.series_id, decision, Date.now());
      exec("UPDATE cal_events SET status = ?, decided_by = 'series' WHERE series_id = ? AND start_ms >= ? AND (decided_by IS NULL OR decided_by != 'event' OR id = ?)", decision, ev.series_id, Date.now() - 3600_000, id);
    } else {
      exec("UPDATE cal_events SET status = ?, decided_by = 'event' WHERE id = ?", decision, id);
    }
    if (decision !== 'pending' && ev.start_ms > Date.now() - 3600_000) rsvp(id, decision === 'approved' ? 'accepted' : 'declined');
    return list(ev.start_ms - 1, ev.start_ms + 1).find((e) => e.id === id);
  }

  // Join approved meetings when they start.
  async function tick() {
    const now = Date.now();
    for (const ev of all("SELECT * FROM cal_events WHERE status = 'approved' AND cancelled = 0 AND call_id IS NULL AND meet_url IS NOT NULL AND start_ms - ? <= ? AND end_ms > ?", JOIN_EARLY_MS, now, now)) {
      try {
        exec('UPDATE cal_events SET call_id = ? WHERE id = ?', 'joining', ev.id);
        const c = await join({ url: ev.meet_url, title: ev.title, calendar_event_id: ev.id });
        exec('UPDATE cal_events SET call_id = ? WHERE id = ?', c.id, ev.id);
        log(`calendar: joined "${ev.title}" → ${c.id}`);
      } catch (e) { exec('UPDATE cal_events SET call_id = NULL WHERE id = ?', ev.id); log('calendar join', ev.id, e.message); }
    }
  }

  function list(from, to) {
    return all('SELECT e.*, c.state AS call_state FROM cal_events e LEFT JOIN calls c ON c.id = e.call_id WHERE e.start_ms < ? AND e.end_ms > ? ORDER BY e.start_ms', to, from)
      .map((e) => ({ ...e, attendees: JSON.parse(e.attendees || '[]'), cancelled: !!e.cancelled, all_day: !!e.all_day, recurring: !!e.series_id,
        series_rule: e.series_id ? one('SELECT decision FROM cal_rules WHERE series_id = ?', e.series_id)?.decision || null : null }));
  }

  setInterval(() => sync().catch(() => {}), SYNC_MS).unref();
  setInterval(() => tick().catch(() => {}), 20_000).unref();
  sync().catch(() => {});
  // Opening the calendar reads Google again when the copy is older than 20 s (a fresh invite shows at once).
  let inflight = null;
  const fresh = () => (Date.now() - (lastSync || 0) < 20_000 ? null : (inflight ||= sync().finally(() => { inflight = null; })));
  return { sync, fresh, decide, list, status: () => ({ connected: googleReady() && !lastError, last_sync: lastSync, error: lastError, bot: botEmail }) };
}
