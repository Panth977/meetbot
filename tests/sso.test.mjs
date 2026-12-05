// Single sign-on (OIDC) tests against a mock identity provider. No network, no Docker.
//   sh prepare.sh && node --test tests/sso.test.mjs
// (prepare.sh copies shared/kit.mjs + shared/oidc.mjs next to gateway/sso.mjs.)
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

process.env.SESSION_SECRET = 'test-secret';
process.env.ADMIN_USER = 'root';
process.env.ADMIN_PASS = 'pw';
const { sso } = await import('../gateway/sso.mjs');
const { whoami, unseal, sessionCookie, json } = await import('../gateway/kit.mjs');

// ── mock identity provider ─────────────────────────────────────────────────────────────────────────
function mockIdp() {
  const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const idp = {
    user: { sub: 'u1', email: 'ana@acme.com', email_verified: true, name: 'Ana Lima', groups: ['staff'] },
    alg: 'RS256', tamper: {}, codes: new Map(), url: '', clientId: 'meetbot', clientSecret: 's3cr3t:+/',
  };
  const jwk = (k, kid, alg) => ({ ...k.publicKey.export({ format: 'jwk' }), kid, alg, use: 'sig' });
  const signJwt = (claims) => {
    const alg = idp.alg, kid = alg === 'ES256' ? 'ec1' : 'rsa1';
    const h = Buffer.from(JSON.stringify({ alg, kid, typ: 'JWT' })).toString('base64url');
    const p = Buffer.from(JSON.stringify(claims)).toString('base64url');
    const key = idp.tamper.wrongKey ? other.privateKey : alg === 'ES256' ? ec.privateKey : rsa.privateKey;
    const sig = crypto.sign('sha256', Buffer.from(`${h}.${p}`), alg === 'ES256' ? { key, dsaEncoding: 'ieee-p1363' } : key).toString('base64url');
    return `${h}.${p}.${sig}`;
  };
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, idp.url);
    const send = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (u.pathname === '/.well-known/openid-configuration') return send(200, {
      issuer: idp.tamper.issuer || idp.url, authorization_endpoint: `${idp.url}/auth`, token_endpoint: `${idp.url}/token`,
      jwks_uri: `${idp.url}/jwks`, userinfo_endpoint: `${idp.url}/userinfo`, token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
    });
    if (u.pathname === '/jwks') return send(200, { keys: [jwk(rsa, 'rsa1', 'RS256'), jwk(ec, 'ec1', 'ES256')] });
    if (u.pathname === '/auth') {
      const code = crypto.randomBytes(8).toString('hex');
      idp.codes.set(code, { nonce: u.searchParams.get('nonce'), challenge: u.searchParams.get('code_challenge'), redirect: u.searchParams.get('redirect_uri') });
      idp.lastAuth = Object.fromEntries(u.searchParams);
      const back = new URL(u.searchParams.get('redirect_uri'));
      back.searchParams.set('code', code); back.searchParams.set('state', u.searchParams.get('state'));
      res.writeHead(302, { location: back.toString() }); return res.end();
    }
    if (u.pathname === '/token') {
      let body = ''; for await (const c of req) body += c;
      const f = new URLSearchParams(body);
      const [id, secret] = Buffer.from((req.headers.authorization || '').replace(/^Basic /, ''), 'base64').toString().split(':').map((s) => decodeURIComponent(s.replace(/\+/g, ' ')));
      if (id !== idp.clientId || secret !== idp.clientSecret) return send(401, { error: 'invalid_client' });
      const c = idp.codes.get(f.get('code')); idp.codes.delete(f.get('code'));
      if (!c) return send(400, { error: 'invalid_grant' });
      if (crypto.createHash('sha256').update(f.get('code_verifier')).digest('base64url') !== c.challenge) return send(400, { error: 'invalid_grant', error_description: 'PKCE failed' });
      if (f.get('redirect_uri') !== c.redirect) return send(400, { error: 'invalid_grant', error_description: 'redirect_uri' });
      const now = Math.floor(Date.now() / 1000);
      const { groups, ...inToken } = idp.user; // groups only from userinfo, like many providers
      const claims = { iss: idp.url, aud: idp.tamper.aud || idp.clientId, iat: now, exp: idp.tamper.expired ? now - 3600 : now + 300, nonce: idp.tamper.nonce || c.nonce, ...inToken };
      return send(200, { access_token: 'at-' + idp.user.sub, token_type: 'Bearer', id_token: signJwt(claims) });
    }
    if (u.pathname === '/userinfo') return send(200, { sub: idp.user.sub, groups: idp.user.groups });
    send(404, {});
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => { idp.url = `http://127.0.0.1:${server.address().port}`; r({ idp, server }); }));
}

// ── the app under test: sso routes + a protected page, like the gateway ─────────────────────────────
function app() {
  const db = new DatabaseSync(':memory:');
  const s = sso({ db, publicBase: 'http://127.0.0.1/meeting' });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    try {
      if (url.pathname === '/api/login') { res.setHeader('set-cookie', sessionCookie()); return json(res, 200, { ok: true }); }
      if (await s.http(req, res, url)) return;
      const who = whoami(req, url);
      if (!who || s.blocked(who)) return json(res, 401, { error: 'sign in' });
      if (await s.appHttp(req, res, url, who)) return;
      json(res, 200, { page: url.pathname, who });
    } catch (e) { json(res, e.code || 500, { error: e.message }); }
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, s, db, base: `http://127.0.0.1:${server.address().port}` })));
}

const cookieOf = (res, name) => (res.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).find((c) => c.startsWith(name + '='))?.slice(name.length + 1);

let idp, idpServer, A, admin;
test.before(async () => {
  ({ idp, server: idpServer } = await mockIdp());
  A = await app();
  admin = 'mb_sess=' + cookieOf(await fetch(A.base + '/api/login'), 'mb_sess');
});
test.after(() => { idpServer.close(); A.server.close(); });

const put = (body, cookie = admin) => fetch(A.base + '/api/settings/sso', { method: 'PUT', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) });
const configure = (extra = {}) => put({ enabled: true, label: 'Acme', issuer: idp.url, client_id: idp.clientId, client_secret: idp.clientSecret, redirect_uri: `${A.base}/api/sso/callback`, allowed_domains: 'acme.com', admin_emails: 'boss@acme.com', admin_group: '', member_group: '', ...extra });

/** Runs the whole browser round trip: start → provider → callback. Returns the final redirect + session. */
async function signIn(next = '/meeting/rooms.html') {
  const r1 = await fetch(`${A.base}/api/sso/start?next=${encodeURIComponent(next)}`, { redirect: 'manual' });
  assert.equal(r1.status, 302);
  const state = cookieOf(r1, 'mb_oidc');
  const r2 = await fetch(r1.headers.get('location'), { redirect: 'manual' });
  const cb = r2.headers.get('location');
  const r3 = await fetch(cb.replace(/^http:\/\/127\.0\.0\.1:\d+/, A.base), { redirect: 'manual', headers: { cookie: `mb_oidc=${state}` } });
  return { status: r3.status, location: r3.headers.get('location'), session: cookieOf(r3, 'mb_sess') };
}

test('SSO is off by default; settings need an admin', async () => {
  assert.deepEqual(await (await fetch(A.base + '/api/sso/info')).json(), { enabled: false, label: 'single sign-on' });
  assert.equal((await fetch(A.base + '/api/settings/sso')).status, 401);
  const r = await (await fetch(A.base + '/api/settings/sso', { headers: { cookie: admin } })).json();
  assert.equal(r.settings.enabled, false);
  assert.equal(r.settings.redirect_uri, 'http://127.0.0.1/meeting/api/sso/callback');
});

test('turning on checks the provider and needs a sign-in policy', async () => {
  let r = await put({ enabled: true, issuer: 'http://127.0.0.1:1', client_id: 'x', redirect_uri: 'https://a/cb', admin_emails: 'a@b' });
  assert.equal(r.status, 400); assert.match((await r.json()).error, /cannot reach the provider/);
  r = await put({ enabled: true, issuer: idp.url, client_id: 'x', redirect_uri: 'https://a/cb', admin_emails: '', allowed_domains: '', member_group: '', admin_group: '' });
  assert.equal(r.status, 400); assert.match((await r.json()).error, /who may sign in/);
  r = await configure();
  assert.equal(r.status, 200);
  const s = (await r.json()).settings;
  assert.equal(s.has_secret, true); assert.equal(s.client_secret, undefined); assert.equal(s.secret, undefined);
  const raw = A.db.prepare("SELECT v FROM settings WHERE k = 'sso'").get().v;
  assert.ok(!raw.includes(idp.clientSecret), 'client secret is encrypted at rest');
  assert.deepEqual(await (await fetch(A.base + '/api/sso/info')).json(), { enabled: true, label: 'Acme' });
});

test('happy path: PKCE + nonce, member session, back to the page', async () => {
  const r = await signIn('/meeting/rooms.html');
  assert.equal(r.status, 302); assert.equal(r.location, '/meeting/rooms.html');
  assert.equal(idp.lastAuth.code_challenge_method, 'S256'); assert.ok(idp.lastAuth.nonce); assert.equal(idp.lastAuth.scope, 'openid email profile');
  const s = unseal(r.session);
  assert.equal(s.u, 'ana@acme.com'); assert.equal(s.r, 'member'); assert.equal(s.via, 'sso'); assert.equal(s.n, 'Ana Lima');
  const me = await (await fetch(A.base + '/api/me', { headers: { cookie: 'mb_sess=' + r.session } })).json();
  assert.equal(me.role, 'member');
  assert.equal((await fetch(A.base + '/api/settings/sso', { headers: { cookie: 'mb_sess=' + r.session } })).status, 403, 'members cannot change sign-in');
  const users = (await (await fetch(A.base + '/api/settings/sso', { headers: { cookie: admin } })).json()).users;
  assert.equal(users[0].email, 'ana@acme.com'); assert.deepEqual(users[0].groups, ['staff'], 'groups from userinfo');
});

test('admin by email and by group', async () => {
  idp.user = { ...idp.user, sub: 'u2', email: 'boss@acme.com', name: 'Boss' };
  assert.equal(unseal((await signIn()).session).r, 'admin');
  await configure({ admin_group: 'it-admins' });
  idp.user = { ...idp.user, sub: 'u3', email: 'ops@acme.com', groups: ['it-admins'] };
  assert.equal(unseal((await signIn()).session).r, 'admin');
});

test('policy: other domain and missing group are refused', async () => {
  await configure();
  idp.user = { ...idp.user, sub: 'u4', email: 'eve@evil.com', groups: [] };
  let r = await signIn();
  assert.equal(r.session, undefined); assert.match(decodeURIComponent(r.location), /not in an allowed domain/);
  await configure({ member_group: 'meetbot' });
  idp.user = { ...idp.user, sub: 'u5', email: 'bob@acme.com', groups: ['staff'] };
  r = await signIn();
  assert.equal(r.session, undefined); assert.match(decodeURIComponent(r.location), /not in the group meetbot/);
  idp.user.groups = ['meetbot'];
  assert.equal(unseal((await signIn()).session).r, 'member');
  await configure();
});

test('blocked person cannot sign in and their session stops', async () => {
  idp.user = { sub: 'u6', email: 'zed@acme.com', email_verified: true, name: 'Zed', groups: [] };
  const r = await signIn();
  const c = 'mb_sess=' + r.session;
  assert.equal((await fetch(A.base + '/api/me', { headers: { cookie: c } })).status, 200);
  await fetch(A.base + '/api/settings/sso/users/zed%40acme.com', { method: 'POST', headers: { cookie: admin }, body: JSON.stringify({ disabled: true }) });
  assert.equal((await fetch(A.base + '/api/me', { headers: { cookie: c } })).status, 401);
  assert.match(decodeURIComponent((await signIn()).location), /blocked/);
});

test('rejects tampered tokens', async () => {
  idp.user = { sub: 'u7', email: 'kim@acme.com', email_verified: true, name: 'Kim', groups: [] };
  for (const [k, v, msg] of [['wrongKey', true, /signature is invalid/], ['aud', 'someone-else', /another client/], ['expired', true, /expired/], ['nonce', 'n0', /nonce/]]) {
    idp.tamper = { [k]: v };
    const r = await signIn();
    assert.equal(r.session, undefined, k); assert.match(decodeURIComponent(r.location), msg);
  }
  idp.tamper = {};
  idp.user.email_verified = false;
  assert.match(decodeURIComponent((await signIn()).location), /not verified/);
  idp.user.email_verified = true;
});

test('ES256 ID tokens work too', async () => {
  idp.alg = 'ES256';
  assert.equal(unseal((await signIn()).session).u, 'kim@acme.com');
  idp.alg = 'RS256';
});

test('state must match the browser that started; no open redirect', async () => {
  const r1 = await fetch(`${A.base}/api/sso/start?next=${encodeURIComponent('//evil.com/x')}`, { redirect: 'manual' });
  const r2 = await fetch(r1.headers.get('location'), { redirect: 'manual' });
  const cb = r2.headers.get('location').replace(/^http:\/\/127\.0\.0\.1:\d+/, A.base);
  // another browser (no state cookie)
  let r3 = await fetch(cb, { redirect: 'manual' });
  assert.equal(cookieOf(r3, 'mb_sess'), undefined); assert.match(decodeURIComponent(r3.headers.get('location')), /expired or was opened in another browser/);
  // a code the provider never issued, with a stale state cookie
  const stale = cookieOf(r1, 'mb_oidc');
  r3 = await fetch(cb.replace(/state=[^&]+/, 'state=forged'), { redirect: 'manual', headers: { cookie: `mb_oidc=${stale}` } });
  assert.equal(cookieOf(r3, 'mb_sess'), undefined);
  // same browser: allowed, but next=//evil.com falls back to the app
  const r4 = await fetch(cb, { redirect: 'manual', headers: { cookie: `mb_oidc=${stale}` } });
  assert.equal(r4.headers.get('location'), '/meeting/');
});

test('issuer mismatch in discovery is refused', async () => {
  idp.tamper = { issuer: 'https://impostor' };
  const r = await fetch(A.base + '/api/settings/sso/test', { method: 'POST', headers: { cookie: admin }, body: JSON.stringify({ issuer: idp.url }) });
  const j = await r.json();
  assert.equal(j.ok, false); assert.match(j.error, /issuer mismatch/);
  idp.tamper = {};
});

test('the .env admin login keeps working with SSO on; logout clears', async () => {
  const me = await (await fetch(A.base + '/api/me', { headers: { cookie: admin } })).json();
  assert.deepEqual([me.email, me.role, me.via, me.sso], ['root', 'admin', 'env', true]);
  const out = await fetch(A.base + '/api/logout', { method: 'POST', headers: { cookie: admin } });
  assert.match(out.headers.get('set-cookie'), /mb_sess=;.*Max-Age=0/);
});
