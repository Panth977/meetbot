// Meeting — shared UI helpers (icons, app shell, toasts, dialogs, command palette, segmented indicator, ripple, stagger).
// Copied into gateway/public and transcriber/public by deploy.sh. Plain script: exposes window.UI.
(() => {
  const P = {
    calendar: '<rect x="3" y="4.5" width="18" height="16" rx="3"/><path d="M3 9.5h18M8 2.5v4M16 2.5v4"/>',
    transcript: '<path d="M6 3h8.5L19 7.5V19a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z"/><path d="M14 3v5h5M8 13h8M8 17h5"/>',
    live: '<circle cx="12" cy="12" r="2"/><path d="M16.2 7.8a6 6 0 0 1 0 8.4M7.8 16.2a6 6 0 0 1 0-8.4M19 5a10 10 0 0 1 0 14M5 19A10 10 0 0 1 5 5"/>',
    users: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0M16 4.6a3.5 3.5 0 0 1 0 6.8M18 14.5a6.5 6.5 0 0 1 3.5 5.5"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
    left: '<path d="m15 18-6-6 6-6"/>', right: '<path d="m9 18 6-6-6-6"/>', down: '<path d="m6 9 6 6 6-6"/>', up: '<path d="m18 15-6-6-6 6"/>',
    refresh: '<path d="M20 11a8 8 0 0 0-14.6-4.5L4 8M4 4v4h4M4 13a8 8 0 0 0 14.6 4.5L20 16M20 20v-4h-4"/>',
    x: '<path d="M18 6 6 18M6 6l12 12"/>', check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
    play: '<path d="M7 4.8v14.4a1 1 0 0 0 1.5.9l11.4-7.2a1 1 0 0 0 0-1.7L8.5 3.9A1 1 0 0 0 7 4.8Z"/>',
    pause: '<rect x="6" y="4.5" width="4" height="15" rx="1.2"/><rect x="14" y="4.5" width="4" height="15" rx="1.2"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    link: '<path d="M10 14a4.5 4.5 0 0 0 6.4 0l3-3a4.5 4.5 0 0 0-6.4-6.4l-1 1"/><path d="M14 10a4.5 4.5 0 0 0-6.4 0l-3 3a4.5 4.5 0 0 0 6.4 6.4l1-1"/>',
    area: '<path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3"/><rect x="8.5" y="8.5" width="7" height="7" rx="1"/>',
    tag: '<path d="M3 12.2V4a1 1 0 0 1 1-1h8.2a1 1 0 0 1 .7.3l8 8a1 1 0 0 1 0 1.4l-8.2 8.2a1 1 0 0 1-1.4 0l-8-8a1 1 0 0 1-.3-.7Z"/><circle cx="7.5" cy="7.5" r="1.2"/>',
    note: '<path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16v4Z"/><path d="m13.5 6.5 4 4"/>',
    list: '<path d="M9 6h11M9 12h11M9 18h11"/><circle cx="4.5" cy="6" r=".6"/><circle cx="4.5" cy="12" r=".6"/><circle cx="4.5" cy="18" r=".6"/>',
    checklist: '<path d="m3.5 6 1.5 1.5L8 4.5M3.5 13l1.5 1.5L8 11.5M11 6h9.5M11 13h9.5M11 19.5h9.5"/>',
    bold: '<path d="M7 4.5h6a3.75 3.75 0 0 1 0 7.5H7zM7 12h7a3.75 3.75 0 0 1 0 7.5H7z"/>',
    heading: '<path d="M6 4v16M18 4v16M6 12h12"/>',
    video: '<rect x="2.5" y="6" width="13.5" height="12" rx="2.5"/><path d="m16 10.5 5-3v9l-5-3"/>',
    external: '<path d="M14 4h6v6M20 4l-9 9M18 14v4.5a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 4 18.5v-11A1.5 1.5 0 0 1 5.5 6H10"/>',
    mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/>',
    message: '<path d="M20 15a2 2 0 0 1-2 2H8l-4 4V6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2Z"/>',
    monitor: '<rect x="3" y="4" width="18" height="12.5" rx="2"/><path d="M8.5 20.5h7M12 16.5v4"/>',
    image: '<rect x="3" y="4" width="18" height="16" rx="2.5"/><circle cx="9" cy="10" r="1.8"/><path d="m21 16-5.2-5.2a1 1 0 0 0-1.4 0L5 20"/>',
    plus: '<path d="M12 5v14M5 12h14"/>', minus: '<path d="M5 12h14"/>',
    trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4.5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1V7"/>',
    history: '<path d="M3.5 12a8.5 8.5 0 1 0 2.5-6L3.5 8.5"/><path d="M3.5 4v4.5H8M12 8v4l3 2"/>',
    edit: '<path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16v4Z"/>',
    repeat: '<path d="m17 2.5 3 3-3 3"/><path d="M4 11.5v-1a5 5 0 0 1 5-5h11M7 21.5l-3-3 3-3"/><path d="M20 12.5v1a5 5 0 0 1-5 5H4"/>',
    ban: '<circle cx="12" cy="12" r="9"/><path d="m5.6 5.6 12.8 12.8"/>',
    undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h11a5 5 0 0 1 0 10h-3"/>',
    arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>', back: '<path d="M19 12H5M11 6l-6 6 6 6"/>',
    drive: '<path d="M8.5 3.5h7l6 10.5-3.5 6h-12L2.5 14z"/><path d="m8.5 3.5 6.2 10.5H21.5M15.5 3.5 9 14l-3 6M2.5 14h12.2"/>',
    download: '<path d="M12 4v11M7 10.5l5 5 5-5M4.5 19.5h15"/>',
    user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
    alert: '<path d="M10.3 3.9 2.4 17.5A2 2 0 0 0 4.1 20.5h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"/><path d="M12 9.5v4M12 17h.01"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5.5M12 7.8h.01"/>',
    send: '<path d="M21 3 10.5 13.5M21 3l-6.5 18-4-7.5L3 9.5Z"/>',
    login: '<path d="M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3M10 17l5-5-5-5M15 12H3"/>',
    logout: '<path d="M9 20H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h3M16 17l5-5-5-5M21 12H9"/>',
    bot: '<rect x="4" y="8" width="16" height="12" rx="3"/><path d="M12 8V4.5M9 13.5v1M15 13.5v1M2 13v2.5M22 13v2.5"/><circle cx="12" cy="3.5" r="1"/>',
    phone: '<path d="M5 4h3.5l1.8 4.5-2.3 1.4a11 11 0 0 0 6.1 6.1l1.4-2.3L20 15.5V19a1.5 1.5 0 0 1-1.6 1.5A16.5 16.5 0 0 1 3.5 5.6 1.5 1.5 0 0 1 5 4Z"/>',
    stop: '<rect x="6" y="6" width="12" height="12" rx="2"/>',
    eye: '<path d="M2.5 12s3.5-7 9.5-7 9.5 7 9.5 7-3.5 7-9.5 7-9.5-7-9.5-7Z"/><circle cx="12" cy="12" r="2.8"/>',
    globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>',
    lock: '<rect x="4.5" y="10.5" width="15" height="10" rx="2.5"/><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3"/>',
    wave: '<path d="M4 10v4M8 6v12M12 9v6M16 4v16M20 10v4"/>',
    merge: '<circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="12" r="2"/><path d="M6 7v10M6 9c0 3 3 3 6 3h4"/>',
    copy: '<rect x="8.5" y="8.5" width="12" height="12" rx="2.5"/><path d="M15.5 8.5V5.5A2 2 0 0 0 13.5 3.5h-8a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h3"/>',
    dots: '<circle cx="5.5" cy="12" r=".9"/><circle cx="12" cy="12" r=".9"/><circle cx="18.5" cy="12" r=".9"/>',
    sparkle: '<path d="M12 3.5 13.6 9a2 2 0 0 0 1.4 1.4l5.5 1.6-5.5 1.6a2 2 0 0 0-1.4 1.4L12 20.5 10.4 15A2 2 0 0 0 9 13.6L3.5 12 9 10.4A2 2 0 0 0 10.4 9Z"/>',
    flag: '<path d="M5 21V4.5M5 4.5h11.5l-2 4 2 4H5"/>',
    room: '<path d="M4 21V5.5A1.5 1.5 0 0 1 5.5 4H14l4 2v15M2.5 21h19"/><path d="M14 4v17M11 12.5h.01"/>',
    qr: '<rect x="3.5" y="3.5" width="6.5" height="6.5" rx="1"/><rect x="14" y="3.5" width="6.5" height="6.5" rx="1"/><rect x="3.5" y="14" width="6.5" height="6.5" rx="1"/><path d="M14 14h3v3h-3zM20.5 14v.01M17 20.5h3.5V17M14 20.5h.01"/>',
    camera: '<path d="M3 8.5A2.5 2.5 0 0 1 5.5 6H7l1.5-2h7L17 6h1.5A2.5 2.5 0 0 1 21 8.5v9a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5Z"/><circle cx="12" cy="12.5" r="3.5"/>',
    cpu: '<rect x="6" y="6" width="12" height="12" rx="2"/><path d="M9.5 9.5h5v5h-5zM9 2.5V6M15 2.5V6M9 18v3.5M15 18v3.5M2.5 9H6M2.5 15H6M18 9h3.5M18 15h3.5"/>',
    speaker: '<path d="M11 5 6 9H3v6h3l5 4Z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13"/>',
    keyboard: '<rect x="2.5" y="5.5" width="19" height="13" rx="2.5"/><path d="M6.5 9.5h.01M10 9.5h.01M13.5 9.5h.01M17 9.5h.01M7.5 14.5h9"/>',
  };
  const icon = (n, cls = '') => `<svg class="i ${cls}" viewBox="0 0 24 24" aria-hidden="true">${P[n] || ''}</svg>`;
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const COLORS = ['#8ea2ff', '#5ee0a0', '#f5b84a', '#ff8fc0', '#b69cff', '#5fd4e6', '#ff9a76', '#c4e48a'];
  const color = (id) => COLORS[Math.abs(+id || 0) % COLORS.length];
  const initials = (n) => { const p = String(n || '?').replace(/[^\p{L}\p{N} ]/gu, ' ').trim().split(/\s+/).filter(Boolean); return ((p[0]?.[0] || '?') + (p.length > 1 ? p[p.length - 1][0] : '')).toUpperCase(); };
  const avatar = (name, id, cls = '') => `<span class="avatar ${cls}" style="--c:${color(id)}" aria-hidden="true">${esc(initials(name))}</span>`;
  const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
  const PLAT = { google_meet: 'Google Meet', teams: 'Teams', zoom: 'Zoom', webex: 'Webex', room: 'Room' };

  // hydrate <i data-icon="name"> placeholders
  function hydrate(root = document) { for (const el of root.querySelectorAll('i[data-icon]')) el.outerHTML = icon(el.dataset.icon, el.className || ''); }

  // segmented / tabs indicator: container has .seg-ind + children with .on
  function seg(container, { instant } = {}) {
    let ind = container.querySelector(':scope > .seg-ind');
    if (!ind) { ind = document.createElement('span'); ind.className = 'seg-ind'; container.prepend(ind); }
    const on = container.querySelector(':scope > .on');
    if (!on) { ind.classList.remove('ready'); return; }
    if (instant || !ind.classList.contains('ready')) ind.style.transition = 'none';
    ind.style.width = on.offsetWidth + 'px';
    ind.style.transform = `translateX(${on.offsetLeft}px)`;
    if (on.offsetTop !== undefined) { ind.style.top = on.offsetTop + 'px'; ind.style.bottom = 'auto'; ind.style.height = on.offsetHeight + 'px'; }
    ind.classList.add('ready');
    if (ind.style.transition === 'none') requestAnimationFrame(() => requestAnimationFrame(() => (ind.style.transition = '')));
  }
  function bindSeg(container, onPick) {
    for (const b of container.querySelectorAll(':scope > button, :scope > a')) b.addEventListener('click', (e) => {
      if (onPick && onPick(b, e) === false) return;
      for (const x of container.querySelectorAll(':scope > button, :scope > a')) { x.classList.toggle('on', x === b); x.setAttribute('aria-selected', x === b); }
      seg(container);
    });
    seg(container, { instant: true });
    if (document.fonts?.ready) document.fonts.ready.then(() => seg(container, { instant: true }));
    // re-measure when it becomes visible or changes size (hidden tabs, font swap, responsive layout)
    if (window.ResizeObserver) new ResizeObserver(() => seg(container, { instant: true })).observe(container);
  }

  // stagger entry for children
  function stagger(el, max = 14) { if (!el) return; el.classList.remove('stagger'); [...el.children].forEach((c, i) => c.style.setProperty('--i', Math.min(i, max))); void el.offsetWidth; el.classList.add('stagger'); }

  // ripple on .btn press
  document.addEventListener('pointerdown', (e) => {
    const b = e.target.closest('.btn, .item, .ripple-host'); if (!b || reduced() || b.disabled) return;
    const r = b.getBoundingClientRect(), d = Math.max(r.width, r.height) * 2.2, s = document.createElement('span');
    s.className = 'ripple'; Object.assign(s.style, { width: d + 'px', height: d + 'px', left: e.clientX - r.left - d / 2 + 'px', top: e.clientY - r.top - d / 2 + 'px' });
    if (getComputedStyle(b).position === 'static') b.style.position = 'relative';
    if (!b.classList.contains('btn')) b.style.overflow = 'hidden';
    b.appendChild(s); setTimeout(() => s.remove(), 600);
  });

  // ── toasts ──────────────────────────────────────────────────────────────────────────────────────
  let toastBox;
  function toast(msg, { kind = 'ok', action, onAction, ms = 2800 } = {}) {
    if (!toastBox) { toastBox = document.createElement('div'); toastBox.className = 'toasts'; toastBox.setAttribute('role', 'status'); toastBox.setAttribute('aria-live', 'polite'); document.body.appendChild(toastBox); }
    const t = document.createElement('div'); t.className = `toast ${kind}`;
    t.innerHTML = `<span class="ti">${icon(kind === 'bad' ? 'alert' : kind === 'info' ? 'info' : 'check')}</span><span class="tmsg">${esc(msg)}</span>${action ? `<button class="btn sm">${esc(action)}</button>` : ''}`;
    const kill = () => { if (t.classList.contains('out')) return; t.classList.add('out'); setTimeout(() => t.remove(), 260); };
    if (action) t.querySelector('button').onclick = () => { kill(); onAction?.(); };
    toastBox.appendChild(t); while (toastBox.children.length > 4) toastBox.firstChild.remove();
    setTimeout(kill, action ? Math.max(ms, 5000) : ms);
    return kill;
  }
  const ok = (m) => toast(m), err = (m) => toast(m?.message || m, { kind: 'bad', ms: 4500 });

  // ── dialogs (replace prompt/confirm) ───────────────────────────────────────────────────────────
  function dialog({ title, text, input, value = '', placeholder = '', okText = 'OK', danger }) {
    return new Promise((resolve) => {
      const s = document.createElement('div'); s.className = 'scrim';
      const d = document.createElement('div'); d.className = 'dialog bezel'; d.setAttribute('role', 'dialog'); d.setAttribute('aria-modal', 'true'); d.setAttribute('aria-label', title);
      d.innerHTML = `<div class="core"><h3>${esc(title)}</h3>${text ? `<p>${esc(text)}</p>` : ''}${input ? `<input class="field" value="${esc(value)}" placeholder="${esc(placeholder)}">` : ''}
        <div class="acts"><button class="btn ghost" data-r="0">Cancel</button><button class="btn ${danger ? 'danger' : 'primary'}" data-r="1">${esc(okText)}</button></div></div>`;
      const prev = document.activeElement;
      const done = (v) => { s.classList.add('out'); d.classList.add('out'); setTimeout(() => { s.remove(); d.remove(); prev?.focus?.(); }, 220); removeEventListener('keydown', key, true); resolve(v); };
      const key = (e) => { if (e.key === 'Escape') { e.stopPropagation(); done(input ? null : false); } if (e.key === 'Enter' && (input || document.activeElement === d.querySelector('[data-r="1"]'))) { e.preventDefault(); e.stopPropagation(); done(input ? d.querySelector('input').value.trim() || null : true); } };
      d.querySelector('[data-r="0"]').onclick = () => done(input ? null : false);
      d.querySelector('[data-r="1"]').onclick = () => done(input ? d.querySelector('input').value.trim() || null : true);
      s.onclick = () => done(input ? null : false);
      addEventListener('keydown', key, true);
      document.body.append(s, d);
      setTimeout(() => (d.querySelector('input') || d.querySelector('[data-r="1"]')).focus(), 30);
    });
  }
  const ask = (title, o = {}) => dialog({ title, input: true, okText: 'Save', ...o });
  const confirm = (title, o = {}) => dialog({ title, okText: 'Confirm', ...o });

  // ── busy state for async buttons ───────────────────────────────────────────────────────────────
  async function busy(btn, fn) {
    if (!btn.querySelector('.spin')) btn.insertAdjacentHTML('afterbegin', '<span class="spin" aria-hidden="true"></span>');
    btn.classList.add('is-busy'); btn.setAttribute('aria-busy', 'true');
    try { return await fn(); } finally { btn.classList.remove('is-busy'); btn.removeAttribute('aria-busy'); }
  }
  function tickIn(host, { replace } = {}) {
    if (!host) return; host.querySelector('.tick')?.remove();
    const t = document.createElement('span'); t.className = 'tick'; t.innerHTML = icon('check'); t.setAttribute('aria-label', 'Saved');
    if (replace) host.replaceChildren(t); else host.appendChild(t);
    setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 400); }, 1600);
  }

  // ── command palette ────────────────────────────────────────────────────────────────────────────
  let cfg = {};
  function palette() {
    if (document.querySelector('.palette')) return;
    const s = document.createElement('div'); s.className = 'scrim';
    const d = document.createElement('div'); d.className = 'dialog bezel palette'; d.setAttribute('role', 'dialog'); d.setAttribute('aria-label', 'Search');
    d.innerHTML = `<div class="core"><div class="pin">${icon('search', 'i20')}<input placeholder="Search transcripts or jump to…" aria-label="Search" autocomplete="off"><kbd>esc</kbd></div><div class="pl" role="listbox"></div></div>`;
    const inp = d.querySelector('input'), pl = d.querySelector('.pl');
    const nav = [['calendar', 'Calendar', 'calendar'], ['transcripts', 'Transcripts', 'transcript'], ['calls', 'Live calls', 'live'], ['rooms', 'Rooms', 'room'], ['speakers', 'Speakers', 'users']];
    let items = [], at = 0;
    const draw = () => {
      const q = inp.value.trim();
      items = [];
      if (q) items.push({ g: 'Search', label: `Search transcripts for “${q}”`, ic: 'search', run: () => go(q) });
      for (const [k, label, ic] of nav) if (!q || label.toLowerCase().includes(q.toLowerCase())) items.push({ g: 'Go to', label, ic, hint: k === cfg.active ? 'current' : '', run: () => { location.href = cfg.links[k]; cfg.onNav?.(k); } });
      at = Math.min(at, Math.max(0, items.length - 1));
      let g = '';
      pl.innerHTML = items.map((it, i) => (it.g !== g ? `<div class="pg">${(g = it.g)}</div>` : '') + `<div class="po ${i === at ? 'on' : ''}" data-i="${i}" role="option">${icon(it.ic)}<span>${esc(it.label)}</span>${it.hint ? `<span class="hint">${it.hint}</span>` : ''}</div>`).join('');
      for (const o of pl.querySelectorAll('.po')) { o.onmouseenter = () => { at = +o.dataset.i; for (const x of pl.querySelectorAll('.po')) x.classList.toggle('on', x === o); }; o.onclick = () => { close(); items[+o.dataset.i].run(); }; }
    };
    const go = (q) => { if (cfg.onSearch) cfg.onSearch(q); else location.href = cfg.searchHref + encodeURIComponent(q); };
    const close = () => { s.classList.add('out'); d.classList.add('out'); setTimeout(() => { s.remove(); d.remove(); }, 220); };
    inp.oninput = () => { at = 0; draw(); };
    inp.onkeydown = (e) => {
      if (e.key === 'Escape') { close(); }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); at = (at + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length; draw(); }
      if (e.key === 'Enter' && items[at]) { e.preventDefault(); close(); items[at].run(); }
    };
    s.onclick = close;
    document.body.append(s, d); draw(); setTimeout(() => inp.focus(), 20);
  }

  // ── app shell ──────────────────────────────────────────────────────────────────────────────────
  // UI.shell({ active, root: '' (gateway pages) | '../' (transcriber pages), onSearch?, here: { transcripts: './' … } })
  function shell(o) {
    const g = o.root ?? '';
    cfg = { ...o, gw: g, links: { calendar: g || './', transcripts: g + 't/', calls: g + 'calls.html', rooms: g + 'rooms.html', speakers: g + 't/#s', ...(o.links || {}) } };
    cfg.searchHref = cfg.searchHref || cfg.links.transcripts + '#q=';
    const items = [['calendar', 'Calendar', 'calendar'], ['transcripts', 'Transcripts', 'transcript'], ['calls', 'Live calls', 'live'], ['rooms', 'Rooms', 'room'], ['speakers', 'Speakers', 'users']];
    const h = document.createElement('header'); h.className = 'topbar';
    h.innerHTML = `<a class="brand" href="${cfg.links.calendar}" aria-label="Meeting home"><span class="mark">${icon('wave')}</span><span>Meeting</span></a>
      <nav class="nav" id="appnav" aria-label="Main">${items.map(([k, l, ic]) => `<a href="${cfg.links[k]}" data-k="${k}" class="${k === o.active ? 'on' : ''}" ${k === o.active ? 'aria-current="page"' : ''}>${icon(ic)}<span>${l}</span></a>`).join('')}</nav>
      <div class="topbar-r"><button class="cmd" id="cmdk" aria-label="Search (Command K)">${icon('search')}<span>Search transcripts</span><kbd>⌘K</kbd></button><span class="chips" id="chips"></span><button class="me" id="me" aria-label="Account" aria-haspopup="menu" hidden></button></div>`;
    document.body.prepend(h);
    const nav = h.querySelector('#appnav');
    bindSeg(nav, (a, e) => { if (o.onNav && o.onNav(a.dataset.k, e) === false) return false; });
    h.querySelector('#cmdk').onclick = palette;
    addEventListener('keydown', (e) => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); palette(); } if (e.key === '/' && !e.target.closest('input,textarea,select,[contenteditable]')) { e.preventDefault(); palette(); } });
    statusChips();
    setInterval(statusChips, 30000);
    account(h.querySelector('#me'));
    return h;
  }
  // ── account menu: who is signed in, sign-in settings (admins), sign out ────────────────────────
  async function account(btn) {
    const g = cfg.gw ?? '';
    let me; try { me = await fetch(g + 'api/me').then((r) => (r.ok ? r.json() : null)); } catch {}
    if (!me) return;
    btn.innerHTML = avatar(me.name, me.email); btn.hidden = false; btn.title = `${me.name} · ${me.role}`;
    btn.onclick = (e) => {
      e.stopPropagation();
      const old = document.querySelector('.menu'); if (old) return old.remove();
      const m = document.createElement('div'); m.className = 'menu'; m.setAttribute('role', 'menu');
      const r = btn.getBoundingClientRect(); m.style.top = r.bottom + 8 + 'px'; m.style.right = Math.max(8, innerWidth - r.right) + 'px';
      m.innerHTML = `<div class="mh">${avatar(me.name, me.email, 'lg')}<div style="min-width:0"><div class="ellipsis" style="font-weight:600">${esc(me.name)}</div><div class="ellipsis mm">${esc(me.email === me.name ? (me.via === 'env' ? 'admin account (.env)' : me.via) : me.email)} · ${esc(me.role)}</div></div></div>
        ${me.role === 'admin' ? `<a role="menuitem" href="${g}settings.html">${icon('lock')}Sign-in settings</a>` : ''}
        ${me.via !== 'token' ? `<button role="menuitem" id="so">${icon('logout')}Sign out</button>` : ''}`;
      document.body.append(m);
      m.querySelector('#so')?.addEventListener('click', async () => { await fetch(g + 'api/logout', { method: 'POST' }); location.href = g || './'; });
      const close = (ev) => { if (!m.contains(ev.target)) { m.remove(); removeEventListener('click', close); } };
      setTimeout(() => addEventListener('click', close));
    };
  }
  function setActive(k) { const nav = document.getElementById('appnav'); if (!nav) return; for (const a of nav.children) if (a.dataset?.k) { a.classList.toggle('on', a.dataset.k === k); a.toggleAttribute('aria-current', a.dataset.k === k); } seg(nav); }
  const chipState = {};
  function chip(key, html) { chipState[key] = html; const c = document.getElementById('chips'); if (!c) return; c.innerHTML = ['ws', 'live', 'cal'].map((k) => chipState[k] || '').join(''); }
  async function statusChips() {
    const g = cfg.gw ?? '';
    try {
      const calls = await fetch(g + 'api/calls?limit=20').then((r) => (r.ok ? r.json() : []));
      const n = calls.filter((c) => c.live).length;
      chip('live', n ? `<a class="chip ok live" href="${cfg.links.calls}" title="${n} call${n > 1 ? 's' : ''} in progress"><span class="dot"></span><span class="lbl">${n} live</span></a>` : `<a class="chip" href="${cfg.links.calls}" title="No call in progress">${icon('bot', 'i12')}<span class="lbl">Bot idle</span></a>`);
    } catch {}
    if (cfg.active === 'calendar') return; // the calendar page reports its own status
    try {
      const now = new Date().toISOString();
      const d = await fetch(`${g}api/calendar?from=${now}&to=${now}`).then((r) => r.json());
      calStatus(d.status);
    } catch {}
  }
  function calStatus(s) {
    if (!s) return;
    chip('cal', s.connected ? `<span class="chip" title="Reading the calendar of ${esc(s.bot)}"><span class="dot" style="color:var(--ok)"></span><span class="lbl">Calendar</span></span>`
      : `<span class="chip bad" title="${esc(s.error || 'Calendar not connected')}">${icon('alert', 'i12')}<span class="lbl">Calendar offline</span></span>`);
  }

  // relative/clock helpers
  const fmt = (ms, o) => new Date(ms).toLocaleString([], o);
  const hm = (ms) => fmt(ms, { hour: 'numeric', minute: '2-digit' });
  const ago = (ms) => { const s = (Date.now() - ms) / 1000; if (s < 60) return 'just now'; if (s < 3600) return Math.round(s / 60) + ' min ago'; if (s < 86400) return Math.round(s / 3600) + ' h ago'; if (s < 7 * 86400) return Math.round(s / 86400) + ' d ago'; return fmt(ms, { month: 'short', day: 'numeric' }); };
  const dur = (ms) => { if (!(ms > 0)) return ''; const m = Math.round(ms / 60000); if (m < 1) return Math.round(ms / 1000) + ' s'; if (m < 60) return m + ' min'; return Math.floor(m / 60) + ' h' + (m % 60 ? ' ' + (m % 60) + ' min' : ''); };

  window.UI = { icon, esc, hydrate, seg, bindSeg, stagger, toast, ok, err, dialog, ask, confirm, busy, tickIn, shell, setActive, chip, calStatus, palette, color, COLORS, avatar, initials, fmt, hm, ago, dur, reduced, PLAT };
})();
