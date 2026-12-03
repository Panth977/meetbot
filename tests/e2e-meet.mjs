// End-to-end test on the server. The hosted Chromium (CDP :9222, signed in to Google) starts a fresh
// Google Meet as host, admits two MeetBot bots ("Notetaker" records, "Speaker" talks), exercises
// speak / chat / image, then everyone leaves. Afterwards check the archive + /transcript.
// Usage (on the server): node tests/e2e-meet.mjs
import fs from 'node:fs';
const { Page, sleep } = await import(process.env.CDP_TOOLS || '/opt/cdp-tools/cdp.mjs');

const env = Object.fromEntries(fs.readFileSync(new URL('../.env', import.meta.url), 'utf8').split('\n').filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const API = process.env.MEETBOT_API || `https://${env.PUBLIC_HOST}/meeting/api`;
const H = { Authorization: `Bearer ${env.MEETBOT_TOKEN}`, 'content-type': 'application/json' };
const api = async (p, body) => { const r = await fetch(API + p, { method: body ? 'POST' : 'GET', headers: H, body: body && JSON.stringify(body) }); const d = await r.json(); if (!r.ok) throw new Error(`${p}: ${JSON.stringify(d)}`); return d; };
const log = (...a) => console.log(new Date().toTimeString().slice(0, 8), ...a);

const page = await Page.open('https://meet.google.com/new');
let url = '';
for (let i = 0; i < 30 && !/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}/.test(url); i++) { await sleep(1000); url = await page.eval('location.href'); }
url = url.split('?')[0];
log('meeting', url);
if (!/[a-z]{3}-[a-z]{4}-[a-z]{3}/.test(url)) { await page.shot('/tmp/e2e-new.png'); throw new Error('could not create a meeting (signed in?) see /tmp/e2e-new.png'); }

// Meet ignores synthetic .click() on some controls; send real mouse events through CDP.
async function realClick(re) {
  const r = JSON.parse(await page.eval(`(() => { const re = new RegExp(${JSON.stringify(re)}, 'i'); const b = [...document.querySelectorAll('button,[role=button]')].find((x) => x.offsetParent && re.test((x.getAttribute('aria-label') || '') + ' ' + (x.innerText || ''))); if (!b) return 'null'; const q = b.getBoundingClientRect(); return JSON.stringify({ x: q.x + q.width / 2, y: q.y + q.height / 2, t: (b.getAttribute('aria-label') || b.innerText).trim() }); })()`));
  if (!r) return null;
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await page.send('Input.dispatchMouseEvent', { type, x: r.x, y: r.y, button: 'left', clickCount: 1 });
  return r.t;
}
let panelOpenedAt = 0;
async function admitBots() {
  // Per-guest buttons are labelled "Admit <name>". Open the "N guests waiting" panel once (clicking it
  // again closes it), then admit each guest with real mouse events.
  const visible = await page.eval(`[...document.querySelectorAll('button')].some((b) => b.offsetParent && /^Admit (?!all)/.test(b.getAttribute('aria-label') || ''))`);
  if (!visible && Date.now() - panelOpenedAt > 15000) {
    if (await realClick('guests? waiting|asking to join')) { panelOpenedAt = Date.now(); await sleep(2500); }
  }
  for (let i = 0; i < 4; i++) { const c = await realClick('^Admit (?!all)'); if (!c) break; log('host:', c); await sleep(2500); }
  // The same Google account knocking a second time shows only "Deny" + "More actions"; Admit is in that menu.
  const more = JSON.parse(await page.eval(`(() => { const d = [...document.querySelectorAll('button')].find(b => b.offsetParent && /^Deny /.test(b.getAttribute('aria-label')||'')); if (!d) return 'null';
    let row = d.parentElement; for (let k = 0; k < 6 && row.querySelectorAll('button').length < 2; k++) row = row.parentElement;
    const m = [...row.querySelectorAll('button')].find(b => /more actions/i.test(b.getAttribute('aria-label')||'')); if (!m) return 'null'; const q = m.getBoundingClientRect(); return JSON.stringify({ x: q.x + q.width/2, y: q.y + q.height/2 }); })()`));
  if (more) {
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await page.send('Input.dispatchMouseEvent', { type, x: more.x, y: more.y, button: 'left', clickCount: 1 });
    await sleep(1200);
    const item = JSON.parse(await page.eval(`(() => { const e = [...document.querySelectorAll('[role=menuitem]')].find(e => e.offsetParent && /admit/i.test(e.innerText)); if (!e) return 'null'; const q = e.getBoundingClientRect(); return JSON.stringify({ x: q.x + q.width/2, y: q.y + q.height/2 }); })()`));
    if (item) { for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await page.send('Input.dispatchMouseEvent', { type, x: item.x, y: item.y, button: 'left', clickCount: 1 }); log('host: Admit entry'); await sleep(2500); }
  }
}
const clickText = (re) => page.eval(`(() => { const re = new RegExp(${JSON.stringify(re)}, 'i');
  const b = [...document.querySelectorAll('button, [role=button]')].find((x) => re.test(x.innerText || x.getAttribute('aria-label') || '') && x.offsetParent);
  if (b) { b.click(); return (b.innerText || b.getAttribute('aria-label')).trim(); } return null; })()`);
for (let i = 0; i < 20; i++) { const c = await clickText('^(join now|start now|join)$'); if (c) { log('host clicked', c); break; } await sleep(1000); }
await sleep(4000);

const a = await api('/join', { url, name: 'MeetBot Notetaker' });
const b = await api('/join', { url, name: 'MeetBot Speaker', record: false });
log('bots', a.id, b.id);

const state = async (id) => (await api('/calls/' + id)).state;
const live = (s) => s?.startsWith('joined');
for (let i = 0; i < 120; i++) {
  const [sa, sb] = [await state(a.id), await state(b.id)];
  if (i % 5 === 0) log('states', sa, sb);
  if (live(sa) && live(sb)) break;
  if ([sa, sb].includes('fatal_error')) { await page.shot('/tmp/e2e-host.png'); throw new Error('a bot failed: ' + JSON.stringify(await api('/calls/' + (sa === 'fatal_error' ? a.id : b.id)).then((c) => c.error))); }
  await admitBots();
  await sleep(3000);
  if (i === 119) throw new Error('bots were not admitted in time');
}
log('both bots in the call');
await sleep(3000);
await api(`/calls/${b.id}/emit`, { type: 'speak', text: 'Hello everyone. This is a MeetBot test. We will review the sales numbers on Friday and Alex will send the report.', lang: 'en' });
await sleep(11000);
await api(`/calls/${b.id}/emit`, { type: 'speak', text: 'नमस्ते, आज हम नए प्रोजेक्ट के बारे में बात करेंगे.', lang: 'hi' });
await sleep(8000);
await api(`/calls/${a.id}/msg`, { text: 'MeetBot test: recording this call for notes.' });
await sleep(3000);
await page.shot('/tmp/e2e-host.png');
await api(`/calls/${b.id}/leave`, {});
await sleep(4000);
await api(`/calls/${a.id}/leave`, {});
await sleep(3000);
await clickText('^(leave call|leave)$');
await page.close();
log('done', a.id, b.id);
