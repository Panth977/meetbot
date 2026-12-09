// bot@'s Google Calendar: anyone can invite the bot, but it only joins meetings the owner approved.
// - sync: every SYNC_MS, events from 30 days back to 30 days ahead land in cal_events (status pending /
//   approved / declined). A decision on a whole series (recurring meeting) is a cal_rules row and applies to
//   every instance, including future ones.
// - join: an approved event with a meeting link gets the bot JOIN_EARLY_MS before it starts.
// - approve also RSVPs "yes" on bot@'s calendar, decline RSVPs "no" (best effort).
// - followed calendars: someone shares their calendar with bot@ ("See all event details"); their meetings
//   (the ones they have not declined) show up too, without inviting the bot. Per calendar: "auto" (the bot
//   joins every one with a meeting link) or "ask" (waits for approval like an invite). An event that is on
//   both bot@'s and a followed calendar is joined once.
import { gapi, googleReady, botEmail } from './google.mjs';

const CAL = 'https://www.googleapis.com/calendar/v3/calendars/primary/events';
const CALS = 'https://www.googleapis.com/calendar/v3/calendars';
const SYNC_MS = Number(process.env.CAL_SYNC_MS || 60_000);
const JOIN_EARLY_MS = Number(process.env.CAL_JOIN_EARLY_MS || 60_000);
const LINK = /https:\/\/(meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}|teams\.(microsoft|live)\.com\/[^\s"<>]+|[\w.-]*zoom\.us\/j\/[^\s"<>]+)/i;

export function calendar({ db, join, log = console.log }) {
  db.exec(`CREATE TABLE IF NOT EXISTS cal_events (id TEXT PRIMARY KEY, series_id TEXT, title TEXT, start_ms INTEGER,
      end_ms INTEGER, all_day INTEGER, meet_url TEXT, organizer TEXT, attendees TEXT, status TEXT DEFAULT 'pending',
      decided_by TEXT, call_id TEXT, cancelled INTEGER DEFAULT 0, html_link TEXT, updated_at INTEGER);
    CREATE INDEX IF NOT EXISTS cal_events_start ON cal_events (start_ms);
    CREATE TABLE IF NOT EXISTS cal_rules (series_id TEXT PRIMARY KEY, decision TEXT, at INTEGER);
    CREATE TABLE IF NOT EXISTS cal_sources (id TEXT PRIMARY KEY, name TEXT, mode TEXT DEFAULT 'auto', added_at INTEGER, error TEXT, last_sync INTEGER);`);
  try { db.exec('ALTER TABLE cal_events ADD COLUMN source TEXT'); } catch {}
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

  // one calendar: bot@'s own (src null, ids as Google's) or a followed one (src = its id, ids "<src>|<event id>")
  async function syncCal(src) {
    const timeMin = new Date(Date.now() - 30 * 86400_000).toISOString();
    const timeMax = new Date(Date.now() + 30 * 86400_000).toISOString();
    const mode = src ? one('SELECT mode FROM cal_sources WHERE id = ?', src.id)?.mode || 'ask' : null;
    let pageToken;
    do {
      const q = new URLSearchParams({ singleEvents: 'true', orderBy: 'startTime', timeMin, timeMax, maxResults: '250', showDeleted: 'true', ...(pageToken ? { pageToken } : {}) });
      const d = await gapi('GET', `${src ? `${CALS}/${encodeURIComponent(src.id)}/events` : CAL}?${q}`);
      for (const ev of d.items || []) {
        // on a followed calendar, "self" is that calendar's owner: skip what they declined
        const me = (ev.attendees || []).find((a) => a.self);
        const declined = src && me?.responseStatus === 'declined';
        const eid = src ? `${src.id}|${ev.id}` : ev.id;
        const start = Date.parse(ev.start?.dateTime || ev.start?.date), end = Date.parse(ev.end?.dateTime || ev.end?.date);
        const series = ev.recurringEventId ? (src ? `${src.id}|${ev.recurringEventId}` : ev.recurringEventId) : null;
        const prev = one('SELECT * FROM cal_events WHERE id = ?', eid);
        const rule = series ? one('SELECT decision FROM cal_rules WHERE series_id = ?', series) : null;
        let status = prev?.status || 'pending', decidedBy = prev?.decided_by || null;
        if (rule && (!prev || prev.decided_by !== 'event')) { status = rule.decision; decidedBy = 'series'; }
        else if (src && (!prev || !['event', 'series'].includes(prev.decided_by))) { status = declined ? 'declined' : mode === 'auto' ? 'approved' : 'pending'; decidedBy = 'source'; }
        exec(`INSERT INTO cal_events (id, series_id, title, start_ms, end_ms, all_day, meet_url, organizer, attendees, status, decided_by, cancelled, html_link, updated_at, source)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT (id) DO UPDATE SET series_id=excluded.series_id, title=excluded.title,
              start_ms=excluded.start_ms, end_ms=excluded.end_ms, all_day=excluded.all_day, meet_url=excluded.meet_url, organizer=excluded.organizer,
              attendees=excluded.attendees, status=excluded.status, decided_by=excluded.decided_by, cancelled=excluded.cancelled,
              html_link=excluded.html_link, updated_at=excluded.updated_at, source=excluded.source`,
          eid, series, ev.summary || '(no title)', start, end, ev.start?.date ? 1 : 0, linkOf(ev), ev.organizer?.email || null,
          JSON.stringify((ev.attendees || []).map((a) => ({ email: a.email, name: a.displayName, response: a.responseStatus, self: !src && !!a.self }))),
          status, decidedBy, ev.status === 'cancelled' || (src && declined) ? 1 : 0, ev.htmlLink || null, Date.now(), src?.id || null);
      }
      pageToken = d.nextPageToken;
    } while (pageToken);
  }
  async function sync() {
    if (!googleReady()) { lastError = 'no service-account key'; return; }
    try { await syncCal(null); lastSync = Date.now(); lastError = null; }
    catch (e) { lastError = e.message; log('calendar sync', e.message); }
    for (const src of all('SELECT * FROM cal_sources')) {
      try { await syncCal(src); exec('UPDATE cal_sources SET error = NULL, last_sync = ? WHERE id = ?', Date.now(), src.id); }
      catch (e) { exec('UPDATE cal_sources SET error = ? WHERE id = ?', e.message.slice(0, 300), src.id); log('calendar sync', src.id, e.message); }
    }
  }

  // ── followed calendars ─────────────────────────────────────────────────────────────────────────
  const sources = () => all('SELECT * FROM cal_sources ORDER BY added_at');
  async function follow(idIn, mode = 'auto') {
    const cid = String(idIn || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+$/.test(cid)) throw Object.assign(new Error('the calendar id is the account email (or the id under Settings › Integrate calendar)'), { code: 400 });
    if (!googleReady()) throw Object.assign(new Error('Google is not set up on this server'), { code: 409 });
    let c;
    try { c = await gapi('GET', `${CALS}/${encodeURIComponent(cid)}`); }
    catch (e) { throw Object.assign(new Error(`${botEmail} can't see ${cid}'s calendar yet. In Google Calendar (as ${cid}): Settings › your calendar › Share with specific people › add ${botEmail} with "See all event details". (${e.message.slice(0, 120)})`), { code: 400 }); }
    exec('INSERT INTO cal_sources (id, name, mode, added_at) VALUES (?,?,?,?) ON CONFLICT (id) DO UPDATE SET mode = excluded.mode, name = excluded.name', cid, c.summary || cid, mode === 'ask' ? 'ask' : 'auto', Date.now());
    // put it in bot@'s calendar list too, so it shows in bot@'s Google Calendar (best effort)
    gapi('POST', 'https://www.googleapis.com/calendar/v3/users/me/calendarList', { id: cid }).catch(() => {});
    await syncCal(one('SELECT * FROM cal_sources WHERE id = ?', cid)).then(() => exec('UPDATE cal_sources SET error = NULL, last_sync = ? WHERE id = ?', Date.now(), cid))
      .catch((e) => exec('UPDATE cal_sources SET error = ? WHERE id = ?', e.message.slice(0, 300), cid));
    return sources();
  }
  function setMode(cid, mode) {
    if (!one('SELECT 1 FROM cal_sources WHERE id = ?', cid)) throw Object.assign(new Error('not followed'), { code: 404 });
    exec('UPDATE cal_sources SET mode = ? WHERE id = ?', mode === 'ask' ? 'ask' : 'auto', cid);
    // re-apply to future events that nobody decided by hand
    exec(`UPDATE cal_events SET status = ? WHERE source = ? AND decided_by = 'source' AND start_ms > ? AND status != 'declined'`, mode === 'ask' ? 'pending' : 'approved', cid, Date.now());
    return sources();
  }
  function unfollow(cid) {
    exec('DELETE FROM cal_sources WHERE id = ?', cid);
    exec('DELETE FROM cal_events WHERE source = ? AND call_id IS NULL', cid);
    return sources();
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
    if (decision !== 'pending' && ev.start_ms > Date.now() - 3600_000 && !ev.source) rsvp(id, decision === 'approved' ? 'accepted' : 'declined');
    return list(ev.start_ms - 1, ev.start_ms + 1).find((e) => e.id === id);
  }

  // Join approved meetings when they start.
  async function tick() {
    const now = Date.now();
    for (const ev of all("SELECT * FROM cal_events WHERE status = 'approved' AND cancelled = 0 AND call_id IS NULL AND meet_url IS NOT NULL AND start_ms - ? <= ? AND end_ms > ?", JOIN_EARLY_MS, now, now)) {
      // the same meeting on bot@'s and a followed calendar (or two followed ones): join once
      const twin = one("SELECT call_id FROM cal_events WHERE id != ? AND meet_url = ? AND ABS(start_ms - ?) < 900000 AND call_id IS NOT NULL", ev.id, ev.meet_url, ev.start_ms);
      if (twin) { if (twin.call_id !== 'joining') exec('UPDATE cal_events SET call_id = ? WHERE id = ?', twin.call_id, ev.id); continue; }
      try {
        exec('UPDATE cal_events SET call_id = ? WHERE id = ?', 'joining', ev.id);
        const c = await join({ url: ev.meet_url, title: ev.title, calendar_event_id: ev.id });
        exec('UPDATE cal_events SET call_id = ? WHERE id = ?', c.id, ev.id);
        log(`calendar: joined "${ev.title}" → ${c.id}`);
      } catch (e) { exec('UPDATE cal_events SET call_id = NULL WHERE id = ?', ev.id); log('calendar join', ev.id, e.message); }
    }
  }

  function list(from, to) {
    const rows = all('SELECT e.*, c.state AS call_state, s.name AS source_name FROM cal_events e LEFT JOIN calls c ON c.id = e.call_id LEFT JOIN cal_sources s ON s.id = e.source WHERE e.start_ms < ? AND e.end_ms > ? AND NOT (e.source IS NOT NULL AND e.cancelled = 1) ORDER BY e.start_ms', to, from);
    // one card per meeting: bot@'s own invite wins over a followed copy, the first followed copy over later ones
    const seenKey = new Set(), keep = [];
    for (const e of [...rows.filter((x) => !x.source), ...rows.filter((x) => x.source)]) { const k = e.meet_url ? `${e.meet_url}|${Math.round(e.start_ms / 900000)}` : e.id; if (seenKey.has(k)) continue; seenKey.add(k); keep.push(e); }
    return keep.sort((a, b) => a.start_ms - b.start_ms)
      .map((e) => ({ ...e, attendees: JSON.parse(e.attendees || '[]'), cancelled: !!e.cancelled, all_day: !!e.all_day, recurring: !!e.series_id,
        series_rule: e.series_id ? one('SELECT decision FROM cal_rules WHERE series_id = ?', e.series_id)?.decision || null : null }));
  }

  setInterval(() => sync().catch(() => {}), SYNC_MS).unref();
  setInterval(() => tick().catch(() => {}), 20_000).unref();
  sync().catch(() => {});
  // Opening the calendar reads Google again when the copy is older than 20 s (a fresh invite shows at once).
  let inflight = null;
  const fresh = () => (Date.now() - (lastSync || 0) < 20_000 ? null : (inflight ||= sync().finally(() => { inflight = null; })));
  return { sync, fresh, decide, list, sources, follow, setMode, unfollow, status: () => ({ connected: googleReady() && !lastError, last_sync: lastSync, error: lastError, bot: botEmail, sources: sources() }) };
}
