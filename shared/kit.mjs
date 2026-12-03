// Shared by gateway and transcriber (copied into each image at build time).
// Auth: a signed session cookie for the admin GUI (same login for /calls and /transcript),
// or `Authorization: Bearer $MEETBOT_TOKEN` for programs and MCP clients.
// MCP: a minimal Streamable-HTTP server (JSON responses, no SSE), enough for Claude/Manager clients.
import crypto from 'node:crypto';

const SECRET = process.env.SESSION_SECRET || 'dev-secret';
const USER = process.env.ADMIN_USER || 'admin';
const PASS = process.env.ADMIN_PASS || '';
const TOKEN = process.env.MEETBOT_TOKEN || '';
const TTL = 30 * 24 * 3600 * 1000;

const eq = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
const sign = (s) => crypto.createHmac('sha256', SECRET).update(s).digest('base64url');

export function mintSession() {
  const p = Buffer.from(JSON.stringify({ u: USER, exp: Date.now() + TTL })).toString('base64url');
  return `${p}.${sign(p)}`;
}

export function cookies(req) {
  return Object.fromEntries((req.headers.cookie || '').split(';').map((c) => c.trim().split('=')).filter((x) => x[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]));
}

export function authed(req, url) {
  const tok = cookies(req).mb_sess;
  if (tok) {
    const [p, s] = tok.split('.');
    if (p && s && eq(sign(p), s)) {
      try { const { exp } = JSON.parse(Buffer.from(p, 'base64url').toString()); if (exp > Date.now()) return true; } catch {}
    }
  }
  const h = req.headers.authorization || '';
  if (TOKEN && h.startsWith('Bearer ') && eq(h.slice(7), TOKEN)) return true;
  // Websocket clients that cannot set headers may pass ?token=
  if (TOKEN && url?.searchParams.get('token') && eq(url.searchParams.get('token'), TOKEN)) return true;
  return false;
}

export function checkLogin(user, pass) {
  return PASS && eq(user || '', USER) && eq(pass || '', PASS);
}

export function sessionCookie() {
  return `mb_sess=${mintSession()}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${TTL / 1000}`;
}

export function json(res, code, body) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

export async function readBody(req, limit = 60 * 1024 * 1024) {
  const chunks = []; let n = 0;
  for await (const c of req) { n += c.length; if (n > limit) throw Object.assign(new Error('body too large'), { code: 413 }); chunks.push(c); }
  return Buffer.concat(chunks);
}

export async function readJson(req) {
  const b = await readBody(req);
  if (!b.length) return {};
  try { return JSON.parse(b.toString()); } catch { throw Object.assign(new Error('invalid JSON'), { code: 400 }); }
}

export function loginPage(base, title) {
  // Self-contained (static files need a session): same tokens as shared/ui.css.
  return `<!doctype html><html lang="en"><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="theme-color" content="#06070a"><title>${title} · sign in</title><link rel="icon" href="data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 viewBox=%270 0 32 32%27%3E%3Cdefs%3E%3ClinearGradient id=%27g%27 x1=%270%27 y1=%270%27 x2=%271%27 y2=%271%27%3E%3Cstop offset=%270%27 stop-color=%27%23a9b4ff%27/%3E%3Cstop offset=%271%27 stop-color=%27%235145d6%27/%3E%3C/linearGradient%3E%3C/defs%3E%3Crect width=%2732%27 height=%2732%27 rx=%279%27 fill=%27url(%23g)%27/%3E%3Cpath d=%27M8 14v4M12 10v12M16 13v6M20 8v16M24 14v4%27 stroke=%27white%27 stroke-width=%272.2%27 stroke-linecap=%27round%27/%3E%3C/svg%3E">
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Geist:wght@300..700&family=Geist+Mono:wght@400..600&display=swap">
<style>
*{box-sizing:border-box}
:root{--ease:cubic-bezier(.32,.72,0,1);--spring:cubic-bezier(.34,1.42,.64,1);--line:rgba(255,255,255,.07);--line2:rgba(255,255,255,.11);--fg:#ededf1;--fg2:#a3a5b2;--fg3:#6c6e7c;--acc:#8d9bff;--ring:rgba(141,155,255,.32)}
body{margin:0;min-height:100vh;min-height:100dvh;display:grid;place-items:center;padding:20px;font:400 14px/1.5 'Geist',ui-sans-serif,-apple-system,system-ui,sans-serif;letter-spacing:-.006em;color:var(--fg);-webkit-font-smoothing:antialiased;
background:radial-gradient(900px 520px at 20% -10%,rgba(124,140,255,.16),transparent 60%),radial-gradient(800px 500px at 100% 110%,rgba(182,156,255,.09),transparent 60%),#06070a}
.bez{width:min(380px,100%);padding:5px;border-radius:24px;background:linear-gradient(180deg,rgba(255,255,255,.05),rgba(255,255,255,.015));border:1px solid var(--line);box-shadow:0 2px 4px rgba(0,0,0,.35),0 30px 80px -24px rgba(0,0,0,.85);animation:in .6s var(--ease) both}
form{border-radius:19px;padding:30px 26px 24px;display:grid;gap:12px;background:linear-gradient(180deg,rgba(20,21,29,.94),rgba(13,14,19,.94));border:1px solid var(--line);box-shadow:inset 0 1px 0 rgba(255,255,255,.06)}
.mark{width:44px;height:44px;border-radius:13px;display:grid;place-items:center;margin-bottom:6px;background:radial-gradient(120% 120% at 20% 10%,#a9b4ff 0%,#6f7dff 45%,#5145d6 100%);box-shadow:inset 0 1px 0 rgba(255,255,255,.35),0 10px 26px -6px rgba(111,125,255,.6)}
svg{width:20px;height:20px;fill:none;stroke:#fff;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
h1{margin:0;font-size:22px;font-weight:600;letter-spacing:-.03em}
.sub{margin:-6px 0 8px;color:var(--fg3);font-size:13px}
label{display:grid;gap:6px;font-size:12px;font-weight:500;color:var(--fg2)}
input{font:inherit;font-size:14px;height:42px;padding:0 13px;border-radius:11px;border:1px solid var(--line2);background:rgba(0,0,0,.3);color:var(--fg);outline:none;box-shadow:inset 0 1px 2px rgba(0,0,0,.3);transition:border-color .2s var(--ease),box-shadow .2s var(--ease)}
input:focus{border-color:var(--acc);box-shadow:0 0 0 3px var(--ring)}
button{margin-top:6px;height:44px;border-radius:12px;border:1px solid rgba(160,172,255,.5);font-family:inherit;font-size:14px;font-weight:600;color:#fff;cursor:pointer;display:flex;align-items:center;justify-content:center;gap:8px;
background:linear-gradient(180deg,#98a5ff,#6f7dff 55%,#6372f2);box-shadow:inset 0 1px 0 rgba(255,255,255,.3),0 10px 26px -10px rgba(111,125,255,.8);transition:transform .15s var(--ease),box-shadow .25s var(--ease)}
button:hover{box-shadow:inset 0 1px 0 rgba(255,255,255,.35),0 12px 32px -8px rgba(111,125,255,.9)}button:active{transform:scale(.98)}button:disabled{opacity:.7}
button:focus-visible{outline:2px solid var(--acc);outline-offset:2px}
.spin{width:15px;height:15px;border-radius:99px;border:1.5px solid #fff;border-right-color:transparent;animation:sp .7s linear infinite;display:none}
.busy .spin{display:block}
p#e{margin:0;min-height:1.3em;color:#ff9a9a;font-size:13px;text-align:center}
.shake{animation:shake .45s var(--ease)}
@keyframes in{from{opacity:0;transform:translateY(14px) scale(.98)}}
@keyframes sp{to{transform:rotate(360deg)}}
@keyframes shake{20%{transform:translateX(-8px)}40%{transform:translateX(7px)}60%{transform:translateX(-4px)}80%{transform:translateX(2px)}}
@media (prefers-reduced-motion:reduce){*{animation-duration:1ms!important;transition-duration:1ms!important}}
</style>
<div class="bez" id="bz"><form onsubmit="event.preventDefault();var b=this.querySelector('button');b.disabled=true;b.classList.add('busy');e.textContent='';fetch('${base}/api/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:u.value,password:p.value})}).then(r=>{if(r.ok)return location.reload();e.textContent='Wrong user or password';bz.classList.remove('shake');void bz.offsetWidth;bz.classList.add('shake');p.select()}).catch(()=>{e.textContent='Could not reach the server'}).finally(()=>{b.disabled=false;b.classList.remove('busy')})">
<div class="mark"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 10v4M8 6v12M12 9v6M16 4v16M20 10v4"/></svg></div>
<h1>${title}</h1><div class="sub">Sign in to your meeting bot</div>
<label>User<input id=u autocomplete=username autofocus required></label>
<label>Password<input id=p type=password autocomplete=current-password required></label>
<button><span class="spin"></span>Sign in</button><p id=e role=alert></p></form></div></html>`;
}

// ── MCP (Streamable HTTP, JSON-only) ────────────────────────────────────────────────────────────
// tools: [{ name, description, inputSchema, run: async (args) => any }]
export async function handleMcp(req, res, { name, version, instructions, tools }) {
  if (req.method === 'GET') { res.writeHead(405, { allow: 'POST' }); return res.end(); }
  if (req.method === 'DELETE') { res.writeHead(200); return res.end(); }
  let msg;
  try { msg = await readJson(req); } catch (e) { return json(res, 400, rpcErr(null, -32700, e.message)); }
  const batch = Array.isArray(msg) ? msg : [msg];
  const out = [];
  for (const m of batch) {
    if (m.id === undefined || m.id === null) continue; // notification
    out.push(await rpc(m, { name, version, instructions, tools }));
  }
  if (!out.length) { res.writeHead(202); return res.end(); }
  const sid = req.headers['mcp-session-id'] || crypto.randomUUID();
  res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': sid });
  res.end(JSON.stringify(Array.isArray(msg) ? out : out[0]));
}

const rpcErr = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

async function rpc(m, { name, version, instructions, tools }) {
  const ok = (result) => ({ jsonrpc: '2.0', id: m.id, result });
  switch (m.method) {
    case 'initialize':
      return ok({ protocolVersion: m.params?.protocolVersion || '2025-06-18', capabilities: { tools: { listChanged: false } }, serverInfo: { name, version }, instructions });
    case 'ping': return ok({});
    case 'tools/list':
      return ok({ tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
    case 'tools/call': {
      const t = tools.find((x) => x.name === m.params?.name);
      if (!t) return rpcErr(m.id, -32602, `unknown tool ${m.params?.name}`);
      try {
        const r = await t.run(m.params.arguments || {});
        if (r && Array.isArray(r.mcpContent)) return ok({ content: r.mcpContent }); // e.g. images
        return ok({ content: [{ type: 'text', text: typeof r === 'string' ? r : JSON.stringify(r, null, 2) }] });
      } catch (e) {
        return ok({ content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true });
      }
    }
    default: return rpcErr(m.id, -32601, `method not found: ${m.method}`);
  }
}

export function pcmToWav(pcm, sampleRate = 16000) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVE', 8); h.write('fmt ', 12);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(sampleRate, 24);
  h.writeUInt32LE(sampleRate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}
