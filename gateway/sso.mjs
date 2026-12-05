// Single sign-on for the web app (OpenID Connect). Off until an admin turns it on in Settings › Sign-in:
// the admin from .env (ADMIN_USER / ADMIN_PASS) signs in first, enters the provider's issuer URL, client id
// and secret, copies the callback URL into the provider, and from then on people sign in with their
// company account. The .env admin login keeps working as the way back in.
//
// Routes (gateway, mounted at /meeting):
//   GET  /api/sso/info            public: { enabled, label } for the sign-in page
//   GET  /api/sso/start?next=     public: redirect to the provider
//   GET  /api/sso/callback        public: the provider sends the browser back here
//   POST /api/logout              end this browser's session
//   GET  /api/me                  who is signed in
//   GET  /api/settings/sso        admin: settings (the client secret never leaves the server) + people
//   PUT  /api/settings/sso        admin: save (turning it on checks the provider first)
//   POST /api/settings/sso/test   admin: fetch the provider metadata for the given issuer
//   POST /api/settings/sso/users/:email  admin: { disabled } block or unblock one person
import { json, readJson, cookies, seal, unseal, sessionCookie, clearSessionCookie, whoami, encrypt, decrypt } from './kit.mjs';
import { discover, authorizeUrl, finish, decide, randomToken, trimIssuer } from './oidc.mjs';

const FIELDS = ['enabled', 'label', 'issuer', 'client_id', 'redirect_uri', 'scopes', 'groups_claim', 'allowed_domains', 'admin_emails', 'admin_group', 'member_group', 'session_hours'];
const DEFAULTS = { enabled: false, label: 'single sign-on', issuer: '', client_id: '', redirect_uri: '', scopes: 'openid email profile', groups_claim: 'groups', allowed_domains: '', admin_emails: '', admin_group: '', member_group: '', session_hours: 12 };
const STATE_COOKIE = 'mb_oidc';

export function sso({ db, publicBase, fetchImpl }) {
  db.exec(`CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT)`);
  db.exec(`CREATE TABLE IF NOT EXISTS sso_users (email TEXT PRIMARY KEY, sub TEXT, name TEXT, role TEXT, groups TEXT,
    first_at INTEGER, last_at INTEGER, logins INTEGER DEFAULT 0, disabled INTEGER DEFAULT 0)`);
  const getS = db.prepare('SELECT v FROM settings WHERE k = ?'), putS = db.prepare('INSERT INTO settings (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v');
  const q = {
    user: db.prepare('SELECT * FROM sso_users WHERE email = ?'),
    users: db.prepare('SELECT * FROM sso_users ORDER BY last_at DESC LIMIT 500'),
    upsert: db.prepare(`INSERT INTO sso_users (email, sub, name, role, groups, first_at, last_at, logins) VALUES (?, ?, ?, ?, ?, ?, ?, 1)
      ON CONFLICT(email) DO UPDATE SET sub = excluded.sub, name = excluded.name, role = excluded.role, groups = excluded.groups, last_at = excluded.last_at, logins = logins + 1`),
    disable: db.prepare('UPDATE sso_users SET disabled = ? WHERE email = ?'),
  };
  const opts = fetchImpl ? { fetchImpl } : {};
  const defaultRedirect = () => `${publicBase}/api/sso/callback`;

  const load = () => {
    let c = {};
    try { c = JSON.parse(getS.get('sso')?.v || '{}'); } catch {}
    return { ...DEFAULTS, redirect_uri: defaultRedirect(), ...c };
  };
  const secret = (c) => { try { return c.secret ? decrypt(c.secret) : ''; } catch { return ''; } };
  const view = (c) => { const o = {}; for (const k of FIELDS) o[k] = c[k]; o.has_secret = !!c.secret; o.default_redirect_uri = defaultRedirect(); return o; };
  const clientCfg = (c) => ({ issuer: c.issuer, client_id: c.client_id, client_secret: secret(c), redirect_uri: c.redirect_uri || defaultRedirect(), scopes: c.scopes, groups_claim: c.groups_claim });
  const isAdmin = (who) => who && who.r === 'admin';
  // Only same-app paths: never send the browser to another site after sign-in.
  const safeNext = (n) => (typeof n === 'string' && n.startsWith('/') && !n.startsWith('//') && !n.includes('\\') ? n : `${new URL(publicBase, 'http://x').pathname.replace(/\/$/, '')}/`);
  const home = (msg) => `${new URL(publicBase, 'http://x').pathname.replace(/\/$/, '')}/${msg ? `?sso_error=${encodeURIComponent(msg)}` : ''}`;
  const redirect = (res, to, cookie) => { res.writeHead(302, { location: to, 'cache-control': 'no-store', ...(cookie ? { 'set-cookie': cookie } : {}) }); res.end(); };

  async function save(body) {
    const cur = load(), next = { ...cur };
    for (const k of FIELDS) if (body[k] !== undefined) next[k] = typeof DEFAULTS[k] === 'boolean' ? !!body[k] : typeof DEFAULTS[k] === 'number' ? Math.min(Math.max(Number(body[k]) || DEFAULTS[k], 1), 24 * 30) : String(body[k]).trim();
    next.issuer = trimIssuer(next.issuer);
    if (body.client_secret) next.secret = encrypt(String(body.client_secret).trim());
    if (body.clear_secret) delete next.secret;
    if (next.enabled) {
      if (!next.issuer || !next.client_id) throw Object.assign(new Error('issuer and client id are needed to turn single sign-on on'), { code: 400 });
      if (!/^https:\/\//.test(next.redirect_uri) && !/^http:\/\/(localhost|127\.0\.0\.1)(:|\/)/.test(next.redirect_uri)) throw Object.assign(new Error('the callback URL must be https'), { code: 400 });
      try { await discover(next.issuer, { ...opts, fresh: true }); } catch (e) { throw Object.assign(new Error(`cannot reach the provider: ${e.message}`), { code: 400 }); }
      if (!next.admin_emails && !next.admin_group && !next.allowed_domains && !next.member_group) throw Object.assign(new Error('say who may sign in: allowed domains, a member group, or at least admin emails'), { code: 400 });
    }
    putS.run('sso', JSON.stringify(next));
    return view(next);
  }

  /** Returns true when it answered the request. */
  async function http(req, res, url) {
    const p = url.pathname;
    if (p === '/api/sso/info' && req.method === 'GET') { const c = load(); return json(res, 200, { enabled: !!c.enabled, label: c.label || DEFAULTS.label }), true; }
    if (p === '/api/sso/start' && req.method === 'GET') {
      const c = load();
      if (!c.enabled) return redirect(res, home('Single sign-on is off')), true;
      const st = { state: randomToken(), nonce: randomToken(), verifier: randomToken(48), next: safeNext(url.searchParams.get('next')) };
      try {
        const to = await authorizeUrl(clientCfg(c), st, opts);
        redirect(res, to, `${STATE_COOKIE}=${seal(st, 10 * 60_000)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600`);
      } catch (e) { console.error('sso start', e.message); redirect(res, home(`Cannot reach the sign-in provider (${e.message})`)); }
      return true;
    }
    if (p === '/api/sso/callback' && req.method === 'GET') {
      const st = unseal(cookies(req)[STATE_COOKIE]);
      const clear = `${STATE_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
      const fail = (msg) => { console.warn('sso callback:', msg); redirect(res, home(msg), clear); return true; };
      const c = load();
      if (!c.enabled) return fail('Single sign-on is off');
      if (url.searchParams.get('error')) return fail(`The provider said: ${url.searchParams.get('error_description') || url.searchParams.get('error')}`);
      if (!st || !url.searchParams.get('state') || st.state !== url.searchParams.get('state')) return fail('This sign-in link expired or was opened in another browser. Try again.');
      let who;
      try { who = await finish(clientCfg(c), { code: url.searchParams.get('code'), verifier: st.verifier, nonce: st.nonce }, opts); } catch (e) { return fail(`Sign-in failed: ${e.message}`); }
      const d = decide(c, who);
      if (!d.ok) return fail(`Not allowed: ${d.why}. Ask your admin.`);
      const known = q.user.get(who.email);
      if (known?.disabled) return fail(`Not allowed: ${who.email} is blocked in this app. Ask your admin.`);
      q.upsert.run(who.email, who.sub, who.name, d.role, JSON.stringify(who.groups), Date.now(), Date.now());
      const ttl = (Number(c.session_hours) || DEFAULTS.session_hours) * 3600_000;
      res.writeHead(302, { location: st.next, 'cache-control': 'no-store', 'set-cookie': [sessionCookie({ u: who.email, n: who.name, r: d.role, via: 'sso' }, ttl), clear] });
      res.end();
      return true;
    }
    return false;
  }

  /** Routes that need a signed-in caller. `who` from whoami(). Returns true when it answered. */
  async function appHttp(req, res, url, who) {
    const p = url.pathname;
    if (p === '/api/logout' && req.method === 'POST') { res.setHeader('set-cookie', clearSessionCookie()); return json(res, 200, { ok: true }), true; }
    if (p === '/api/me' && req.method === 'GET') return json(res, 200, { email: who.u, name: who.n, role: who.r, via: who.via, sso: !!load().enabled }), true;
    if (!p.startsWith('/api/settings/sso')) return false;
    if (!isAdmin(who)) return json(res, 403, { error: 'only an admin can change sign-in settings' }), true;
    if (p === '/api/settings/sso' && req.method === 'GET') {
      const users = q.users.all().map((u) => ({ email: u.email, name: u.name, role: u.role, groups: JSON.parse(u.groups || '[]'), first_at: u.first_at, last_at: u.last_at, logins: u.logins, disabled: !!u.disabled }));
      return json(res, 200, { settings: view(load()), users }), true;
    }
    if (p === '/api/settings/sso' && req.method === 'PUT') return json(res, 200, { settings: await save(await readJson(req)) }), true;
    if (p === '/api/settings/sso/test' && req.method === 'POST') {
      const b = await readJson(req);
      try {
        const m = await discover(b.issuer || load().issuer, { ...opts, fresh: true });
        return json(res, 200, { ok: true, issuer: m.issuer, authorization_endpoint: m.authorization_endpoint, token_endpoint: m.token_endpoint, userinfo_endpoint: m.userinfo_endpoint || null, scopes_supported: m.scopes_supported || null }), true;
      } catch (e) { return json(res, 200, { ok: false, error: e.message }), true; }
    }
    const um = p.match(/^\/api\/settings\/sso\/users\/([^/]+)$/);
    if (um && req.method === 'POST') { const b = await readJson(req); q.disable.run(b.disabled ? 1 : 0, decodeURIComponent(um[1]).toLowerCase()); return json(res, 200, { ok: true }), true; }
    return false;
  }

  /** A blocked person's session stops at the gateway right away (the transcriber honours it when the session ends). */
  const blocked = (who) => who?.via === 'sso' && !!q.user.get(who.u)?.disabled;

  return { http, appHttp, blocked, load };
}

export { whoami };
