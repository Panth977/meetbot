// Trim a call recording: cut every stretch where no person (other than the bot) was in the meeting
// for longer than TRIM_EMPTY_S — the wait before anyone joins, a break where everyone left, and the
// tail after the last person left. Cuts are made on keyframes with stream copy (no re-encode), so a
// one-hour recording trims in seconds and the picture is untouched.
//
// The archive keeps the meeting's real clock: trim.json lists the kept pieces as
//   { from_ms, to_ms } (wall clock, ms)  →  at (seconds into the trimmed recording)
// and the transcriber maps every timestamp through it (meetingdata.mjs mediaTime).
//
// Env: TRIM_EMPTY=off disables it; TRIM_EMPTY_S (default 10) is the shortest empty stretch to cut;
// TRIM_PAD_S (default 2) is how much of an empty stretch is kept next to people;
// TRIM_IGNORE_NAMES is a comma list of name fragments that do not count as people (other notetakers).
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
export const EMPTY_MS = Number(process.env.TRIM_EMPTY_S || 10) * 1000;
export const PAD_MS = Number(process.env.TRIM_PAD_S || 2) * 1000;
const IGNORE = (process.env.TRIM_IGNORE_NAMES || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

const readJsonl = (f) => { try { return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return []; } };

// Intervals [from, to] (wall ms) when at least one person was in the meeting, from the join/leave
// webhooks Attendee sends (it never sends them for the bot itself). null = no presence data at all.
export function presence(events, endMs) {
  const live = new Map(); // participant uuid → joined count (a person can join twice from two tabs)
  const out = []; let n = 0, since = null, seen = false;
  const evs = events
    .filter((e) => e.type === 'participant_events.join_leave' && e.data?.participant_uuid)
    .map((e) => ({ t: e.data.timestamp_ms || e.at, kind: e.data.event_type, uuid: e.data.participant_uuid, name: (e.data.participant_name || '').toLowerCase() }))
    .filter((e) => !IGNORE.some((w) => e.name.includes(w)))
    .sort((a, b) => a.t - b.t);
  for (const e of evs) {
    seen = true;
    const k = live.get(e.uuid) || 0;
    if (e.kind === 'join') { live.set(e.uuid, k + 1); if (k === 0) { if (n === 0) since = e.t; n++; } }
    else if (e.kind === 'leave' && k > 0) { live.set(e.uuid, k - 1); if (k === 1) { n--; if (n === 0) { out.push([since, e.t]); since = null; } } }
  }
  if (n > 0) out.push([since, endMs]);
  return seen ? out : null;
}

// Kept pieces of [t0, t1] (wall ms): presence plus PAD_MS around it; empty gaps shorter than
// EMPTY_MS are kept whole.
export function keepSpans(people, t0, t1) {
  const spans = [];
  for (const [a, b] of people) {
    const s = Math.max(t0, a - PAD_MS), e = Math.min(t1, b + PAD_MS);
    if (e <= s) continue;
    const last = spans[spans.length - 1];
    if (last && s - last[1] < EMPTY_MS) last[1] = Math.max(last[1], e); else spans.push([s, e]);
  }
  if (!spans.length) return [];
  if (spans[0][0] - t0 < EMPTY_MS) spans[0][0] = t0;
  if (t1 - spans[spans.length - 1][1] < EMPTY_MS) spans[spans.length - 1][1] = t1;
  return spans;
}

async function probe(file) {
  const { stdout: d } = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]);
  const { stdout: k } = await run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-skip_frame', 'nokey', '-show_entries', 'packet=pts_time,flags', '-of', 'csv=p=0', file], { maxBuffer: 64 * 1024 * 1024 });
  const keys = k.split('\n').map((l) => l.split(',')).filter((p) => p[1]?.includes('K')).map((p) => Number(p[0])).filter(Number.isFinite).sort((a, b) => a - b);
  return { duration: Number(d.trim()), keys };
}

// Trims `src` into `dst`. Returns the trim record (also what goes into trim.json), or
// { skipped: reason } when nothing was cut (dst is then untouched; the caller keeps src), or
// { empty: true } when nobody but the bot was ever there (the caller drops the recording).
export async function trimRecording({ src, dst, events, t0 }) {
  if (process.env.TRIM_EMPTY === 'off') return { skipped: 'disabled' };
  if (!t0) return { skipped: 'no recording start time' };
  const { duration, keys } = await probe(src);
  if (!duration || !keys.length) return { skipped: 'could not read the recording' };
  const t1 = t0 + Math.round(duration * 1000);
  const people = presence(events, t1);
  // No join/leave at all while the webhooks clearly worked (state changes arrived): nobody came.
  if (!people) return events.some((e) => e.type === 'bot.state_change') ? { empty: true, reason: 'nobody joined', original_s: Math.round(duration * 10) / 10, at: Date.now() } : { skipped: 'no events' };
  const spans = keepSpans(people, t0, t1);
  if (!spans.length) return { empty: true, reason: 'nobody joined', original_s: Math.round(duration * 10) / 10, at: Date.now() };
  // Snap each piece's start back to a keyframe (stream copy can only start there); the record keeps
  // the snapped wall time, so the clock mapping is exact.
  const pieces = [];
  for (const [a, b] of spans) {
    const want = (a - t0) / 1000;
    let ks = 0; for (const k of keys) { if (k <= want + 0.001) ks = k; else break; }
    const s = Math.max(0, ks), e = (b - t0) / 1000;
    const prev = pieces[pieces.length - 1];
    if (prev && s <= prev.e) prev.e = Math.max(prev.e, e); else pieces.push({ s, e });
  }
  const kept = pieces.reduce((n, p) => n + (p.e - p.s), 0);
  if (duration - kept < EMPTY_MS / 1000) return { skipped: 'nothing long enough to cut' };
  const tmp = path.resolve(`${dst}.parts`);
  fs.rmSync(tmp, { recursive: true, force: true }); fs.mkdirSync(tmp, { recursive: true });
  try {
    const list = [];
    for (const [i, p] of pieces.entries()) {
      const f = path.join(tmp, `${i}.mp4`);
      await run('nice', ['-n', '10', 'ffmpeg', '-v', 'error', '-y', '-ss', p.s.toFixed(3), '-to', p.e.toFixed(3), '-i', src, '-map', '0', '-c', 'copy', '-avoid_negative_ts', 'make_zero', f]);
      list.push(`file '${f.replace(/'/g, "'\\''")}'`);
    }
    fs.writeFileSync(path.join(tmp, 'list.txt'), list.join('\n') + '\n');
    await run('nice', ['-n', '10', 'ffmpeg', '-v', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', path.join(tmp, 'list.txt'), '-map', '0', '-c', 'copy', '-movflags', '+faststart', dst]);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  // Where each piece really starts in the output: measured, not assumed.
  let at = 0; const segments = [];
  for (const p of pieces) { segments.push({ from_ms: t0 + Math.round(p.s * 1000), to_ms: t0 + Math.round(p.e * 1000), at: Math.round(at * 1000) / 1000 }); at += p.e - p.s; }
  const out = (await probe(dst)).duration;
  return { version: 1, t0, original_s: Math.round(duration * 10) / 10, trimmed_s: Math.round(out * 10) / 10, removed_s: Math.round((duration - out) * 10) / 10, empty_s: EMPTY_MS / 1000, pad_s: PAD_MS / 1000, segments, at: Date.now() };
}

export const eventsOf = (dir) => readJsonl(path.join(dir, 'events.jsonl'));
