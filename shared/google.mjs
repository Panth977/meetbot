// Google APIs as the bot's Workspace user (GOOGLE_BOT_EMAIL), through a service account with domain-wide
// delegation (key file mounted at /google/sa.json, never committed). No SDK: a signed JWT is
// swapped for an access token, cached until shortly before it expires.
import crypto from 'node:crypto';
import fs from 'node:fs';

const KEY_FILE = process.env.GOOGLE_SA_FILE || '/google/sa.json';
const SUBJECT = process.env.GOOGLE_BOT_EMAIL || '';
const SCOPES = ['https://www.googleapis.com/auth/calendar', 'https://www.googleapis.com/auth/drive'];
let cached = null;

export const googleReady = () => !!SUBJECT && fs.existsSync(KEY_FILE);
export const botEmail = SUBJECT;

async function token() {
  if (cached && cached.exp > Date.now() + 60_000) return cached.token;
  const key = JSON.parse(fs.readFileSync(KEY_FILE, 'utf8'));
  const now = Math.floor(Date.now() / 1000);
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iss: key.client_email, sub: SUBJECT, scope: SCOPES.join(' '), aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 })}`;
  const sig = crypto.createSign('RSA-SHA256').update(unsigned).sign(key.private_key).toString('base64url');
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${sig}` }),
  });
  const d = await r.json();
  if (!r.ok) throw new Error(`google token: ${d.error || r.status} ${d.error_description || ''}`.trim());
  cached = { token: d.access_token, exp: Date.now() + d.expires_in * 1000 };
  return cached.token;
}

// gapi('GET', 'https://www.googleapis.com/calendar/v3/…', body?, { raw, headers })
export async function gapi(method, url, body, opt = {}) {
  const headers = { Authorization: `Bearer ${await token()}`, ...(opt.headers || {}) };
  let payload = body;
  if (body !== undefined && !opt.raw) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body); }
  const r = await fetch(url, { method, headers, body: payload });
  if (opt.response) return r;
  const t = await r.text();
  let d; try { d = t ? JSON.parse(t) : {}; } catch { d = t; }
  if (!r.ok) throw Object.assign(new Error(`google ${method} ${url.split('?')[0]} → ${r.status}: ${(d?.error?.message || t).toString().slice(0, 200)}`), { status: r.status });
  return d;
}
