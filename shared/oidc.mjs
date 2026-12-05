// OpenID Connect sign-in (authorization code flow + PKCE), no dependencies.
// Works with any standard identity provider: Okta, Microsoft Entra ID, Google Workspace, Keycloak,
// Authentik, Auth0, JumpCloud, OneLogin, Zitadel… The admin sets the issuer, client id and secret
// in the app; nothing here is specific to one provider.
//
//   const url = await authorizeUrl(cfg, { state, nonce, verifier })   → redirect the browser there
//   const who = await finish(cfg, { code, verifier, nonce })          → { sub, email, name, groups, claims }
//
// cfg = { issuer, client_id, client_secret, redirect_uri, scopes?, groups_claim? }
import crypto from 'node:crypto';

const TTL = 3600_000;
const cache = new Map(); // url → { at, value }

async function getJson(url, { fetchImpl = fetch, fresh = false } = {}) {
  const hit = cache.get(url);
  if (!fresh && hit && Date.now() - hit.at < TTL) return hit.value;
  const r = await fetchImpl(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`${url} answered ${r.status}`);
  const value = await r.json();
  cache.set(url, { at: Date.now(), value });
  return value;
}

export const trimIssuer = (s) => String(s || '').trim().replace(/\/+$/, '');

/** The provider's metadata (`/.well-known/openid-configuration`), cached for an hour. */
export async function discover(issuer, opts = {}) {
  const iss = trimIssuer(issuer);
  if (!/^https?:\/\//.test(iss)) throw new Error('the issuer must be a URL, e.g. https://login.example.com/realms/acme');
  const meta = await getJson(`${iss}/.well-known/openid-configuration`, opts);
  if (trimIssuer(meta.issuer) !== iss) throw new Error(`issuer mismatch: the provider calls itself ${meta.issuer}`);
  for (const k of ['authorization_endpoint', 'token_endpoint', 'jwks_uri']) if (!meta[k]) throw new Error(`the provider metadata has no ${k}`);
  return meta;
}

export const randomToken = (n = 32) => crypto.randomBytes(n).toString('base64url');
export const pkceChallenge = (verifier) => crypto.createHash('sha256').update(verifier).digest('base64url');

export async function authorizeUrl(cfg, { state, nonce, verifier, prompt }, opts = {}) {
  const meta = await discover(cfg.issuer, opts);
  const u = new URL(meta.authorization_endpoint);
  const q = {
    response_type: 'code', client_id: cfg.client_id, redirect_uri: cfg.redirect_uri,
    scope: cfg.scopes || 'openid email profile', state, nonce,
    code_challenge: pkceChallenge(verifier), code_challenge_method: 'S256',
  };
  if (prompt) q.prompt = prompt;
  for (const [k, v] of Object.entries(q)) u.searchParams.set(k, v);
  return u.toString();
}

/** Exchanges the code, checks the ID token and returns who signed in. Throws with a readable message. */
export async function finish(cfg, { code, verifier, nonce }, opts = {}) {
  const fetchImpl = opts.fetchImpl || fetch;
  const meta = await discover(cfg.issuer, opts);
  const body = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: cfg.redirect_uri, code_verifier: verifier });
  const headers = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };
  const methods = meta.token_endpoint_auth_methods_supported || ['client_secret_basic'];
  if (!cfg.client_secret) body.set('client_id', cfg.client_id); // public client (PKCE only)
  else if (methods.includes('client_secret_basic')) {
    const enc = (s) => encodeURIComponent(s).replace(/%20/g, '+'); // RFC 6749 §2.3.1
    headers.authorization = 'Basic ' + Buffer.from(`${enc(cfg.client_id)}:${enc(cfg.client_secret)}`).toString('base64');
  } else { body.set('client_id', cfg.client_id); body.set('client_secret', cfg.client_secret); }
  const r = await fetchImpl(meta.token_endpoint, { method: 'POST', headers, body, signal: AbortSignal.timeout(15_000) });
  const tok = await r.json().catch(() => ({}));
  if (!r.ok || !tok.id_token) throw new Error(`token exchange failed: ${tok.error_description || tok.error || r.status}`);
  const claims = await verifyIdToken(tok.id_token, { meta, client_id: cfg.client_id, nonce }, opts);
  // Some providers keep email / groups out of the ID token: ask the userinfo endpoint (same subject only).
  let info = {};
  const gc = cfg.groups_claim || 'groups';
  if ((!claims.email || claims[gc] === undefined) && meta.userinfo_endpoint && tok.access_token) {
    const u = await fetchImpl(meta.userinfo_endpoint, { headers: { authorization: `Bearer ${tok.access_token}`, accept: 'application/json' }, signal: AbortSignal.timeout(10_000) }).catch(() => null);
    if (u?.ok) { const j = await u.json().catch(() => ({})); if (j.sub === claims.sub) info = j; }
  }
  const all = { ...info, ...claims };
  const email = String(all.email || (String(all.preferred_username || all.upn || '').includes('@') ? all.preferred_username || all.upn : '')).toLowerCase();
  if (!email) throw new Error('the provider sent no email address: add the "email" scope or claim for this app');
  if (all.email && all.email_verified === false) throw new Error(`${email} is not verified at the provider`);
  let groups = getPath(all, gc);
  groups = Array.isArray(groups) ? groups.map(String) : typeof groups === 'string' ? groups.split(/[,\s]+/).filter(Boolean) : [];
  return { sub: String(claims.sub), email, name: String(all.name || [all.given_name, all.family_name].filter(Boolean).join(' ') || email), groups, claims: all };
}

const getPath = (o, p) => String(p).split('.').reduce((x, k) => (x == null ? x : x[k]), o);

const ALG = {
  RS256: ['sha256'], RS384: ['sha384'], RS512: ['sha512'],
  PS256: ['sha256', 'pss'], PS384: ['sha384', 'pss'], PS512: ['sha512', 'pss'],
  ES256: ['sha256', 'ec'], ES384: ['sha384', 'ec'], ES512: ['sha512', 'ec'],
  EdDSA: [null],
};

export async function verifyIdToken(jwt, { meta, client_id, nonce, now = Date.now(), skew = 120 }, opts = {}) {
  const parts = String(jwt).split('.');
  if (parts.length !== 3) throw new Error('the ID token is not a JWT');
  const [h, p, s] = parts;
  const header = JSON.parse(Buffer.from(h, 'base64url'));
  const claims = JSON.parse(Buffer.from(p, 'base64url'));
  const spec = ALG[header.alg];
  if (!spec) throw new Error(`unsupported ID token algorithm ${header.alg}`); // never "none" / HS* with a public key
  const key = await findKey(meta.jwks_uri, header, opts);
  const [hash, kind] = spec;
  const verifyKey = kind === 'pss' ? { key, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST }
    : kind === 'ec' ? { key, dsaEncoding: 'ieee-p1363' } : key;
  if (!crypto.verify(hash, Buffer.from(`${h}.${p}`), verifyKey, Buffer.from(s, 'base64url'))) throw new Error('the ID token signature is invalid');
  const t = Math.floor(now / 1000);
  if (trimIssuer(claims.iss) !== trimIssuer(meta.issuer)) throw new Error('the ID token comes from another issuer');
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(client_id)) throw new Error('the ID token was issued for another client');
  if (aud.length > 1 && claims.azp && claims.azp !== client_id) throw new Error('the ID token azp is another client');
  if (!(claims.exp > t - skew)) throw new Error('the ID token has expired (check the server clock)');
  if (claims.iat && claims.iat > t + skew) throw new Error('the ID token is from the future (check the server clock)');
  if (nonce && claims.nonce !== nonce) throw new Error('the ID token nonce does not match this sign-in');
  if (!claims.sub) throw new Error('the ID token has no subject');
  return claims;
}

async function findKey(jwksUri, header, opts) {
  const pick = (jwks) => (jwks.keys || []).find((k) => (!header.kid || k.kid === header.kid) && (!k.use || k.use === 'sig') && (!k.alg || k.alg === header.alg));
  let jwk = pick(await getJson(jwksUri, opts));
  if (!jwk) jwk = pick(await getJson(jwksUri, { ...opts, fresh: true })); // keys rotated
  if (!jwk) throw new Error('no signing key at the provider matches the ID token');
  return crypto.createPublicKey({ key: jwk, format: 'jwk' });
}

/** Who may sign in and as what. policy = { allowed_domains, admin_emails, admin_group, member_group } */
export function decide(policy, who) {
  const list = (s) => String(s || '').split(/[\s,;]+/).map((x) => x.trim().toLowerCase()).filter(Boolean);
  const domain = who.email.split('@')[1] || '';
  const groups = who.groups.map((g) => g.toLowerCase());
  const admin = list(policy.admin_emails).includes(who.email) || (policy.admin_group && groups.includes(policy.admin_group.toLowerCase()));
  if (admin) return { ok: true, role: 'admin' };
  const domains = list(policy.allowed_domains).map((d) => d.replace(/^@/, ''));
  if (domains.length && !domains.includes(domain)) return { ok: false, why: `${who.email} is not in an allowed domain` };
  if (policy.member_group && !groups.includes(policy.member_group.toLowerCase())) return { ok: false, why: `${who.email} is not in the group ${policy.member_group}` };
  return { ok: true, role: 'member' };
}
