// Intersect Messenger: main application logic.
import { h, $, toast, openSheet, ic, EMOJI, QUICK_REACTIONS, fmtTime, fmtDay, fmtDur, linkify, hexToRgb } from './ui.js';
import * as db from './db.js';
import { api, setCreds, getCreds, setDevice } from './api.js';
import { deriveKeys, normUser, randomPassword, newId, encryptJson, decryptJson, encryptFile, decryptFile, exportKeyB64, importKeyB64, lockBlob, unlockBlob } from './crypto.js';
import { LIMITS, fmtSize, compressImage, makeAvatar, videoMeta, VoiceRecorder, klipyPick, isKlipyUrl, renderTextImage, getPosition, osmTile } from './media.js';
import { applyVkb } from './vkb.js';
import { createRtc } from './rtc.js';

const ua = navigator.userAgent;
const isIOS = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isAndroid = /Android/.test(ua);
const isMobile = isIOS || isAndroid;
const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isTouch = matchMedia('(pointer: coarse)').matches;
const USER_RE = /^[a-z0-9][a-z0-9_.-]{2,23}$/;
// Guest room: a shared account with a publicly known password. Anyone can join; everything lands in one chat in the admin's list.
const GUEST_USER = 'guest', GUEST_PW = 'intersect-guest-room-public';
const isRoom = (c) => c === GUEST_USER;
const root = $('#root');

// glass: blur/transparency is OFF by default (heavy on many phones). vkb: private on-screen keyboard.
const DEFAULTS = { theme: 'auto', accent: '#7b8cff', bg: 'aurora', bgColor: '#05060a', retention: 0, glass: false, vkb: isMobile, vkbShuffle: false, vkbLayout: 'us', micBoost: 1 };
const S = { nick: '', settings: { ...DEFAULTS }, me: null, peer: null, users: [], conv: null, unread: {}, mutes: {}, ws: null, vapid: null, klipy: false };
const V = { conv: null, lastRec: null, msgsEl: null, count: 0, recs: new Map() }; // current chat view; recs: id -> rec
const inflight = new Set();
const urls = new Map();
const noKeyConvs = new Set(); // convs we hold messages for but can't decrypt (yet)
let deferredInstall = null;
let textAsImage = false;

// ======================================================= settings / theme
function applySettings() {
  const s = S.settings;
  const de = document.documentElement;
  de.dataset.theme = s.theme;
  de.style.setProperty('--accent', s.accent);
  de.style.setProperty('--accent-rgb', hexToRgb(s.accent));
  de.style.setProperty('--bg-custom', s.bgColor);
  document.body.dataset.bg = s.bg;
  document.body.dataset.glass = s.glass ? '1' : '0';
  applyVkb(s);
  $('#bg .pat').dataset.p = s.bg;
  const dark = s.theme === 'dark' || (s.theme === 'auto' && !matchMedia('(prefers-color-scheme: light)').matches);
  $('meta[name=theme-color]').content = s.bg === 'solid' ? s.bgColor : dark ? '#05060a' : '#eaeefa';
  if (s.bg === 'image') urlFor('bg:custom').then((u) => u && de.style.setProperty('--bg-image', `url(${u})`));
}
async function saveSettings() { await db.kvSet('settings', S.settings); applySettings(); }

// ======================================================= boot
async function init() {
  S.settings = { ...DEFAULTS, ...((await db.kvGet('settings')) || {}) };
  if (!S.settings.vkbSet) S.settings.vkb = isMobile; // private keyboard is on by default on phones until the user chooses otherwise
  applySettings();
  let dev = await db.kvGet('deviceId'); // identifies this browser/phone so admin messages reach every admin device
  if (!dev) { dev = newId(); await db.kvSet('deviceId', dev); }
  setDevice(dev);
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
  window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); deferredInstall = e; });
  if (window.visualViewport) {
    const vv = window.visualViewport;
    const fit = () => { document.documentElement.style.setProperty('--vvh', vv.height + 'px'); window.scrollTo(0, 0); };
    vv.addEventListener('resize', fit); fit();
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && getCreds()) { connectWS(); pullInbox(); flushOutbox(); if (S.conv) markRead(S.conv); refreshProfiles(); }
  });
  window.addEventListener('online', () => { connectWS(); pullInbox(); flushOutbox(); });
  setInterval(() => { if (getCreds() && document.visibilityState === 'visible') { pullInbox(); } }, 30000);
  setInterval(() => { if (S.conv && getCreds() && document.visibilityState === 'visible') rtc.peek(S.conv); }, 15000);

  if (isMobile && !standalone) return showInstallGate();
  const session = await db.kvGet('session');
  if (session) { setCreds(session); startApp(); } else showLogin();
}

function showInstallGate() {
  const steps = isIOS
    ? h('ol', { class: 'steps' }, h('li', {}, 'Tap the ', h('b', {}, 'Share'), ' button in Safari'), h('li', {}, 'Choose ', h('b', {}, 'Add to Home Screen')), h('li', {}, 'Open ', h('b', {}, 'Intersect'), ' from your Home Screen, then log in'))
    : h('ol', { class: 'steps' }, h('li', {}, 'Open the browser menu (⋮)'), h('li', {}, 'Tap ', h('b', {}, 'Install app'), ' / ', h('b', {}, 'Add to Home screen')), h('li', {}, 'Open the installed app and log in'));
  const card = h('div', { class: 'card glass' },
    h('div', { class: 'logo', html: ic.lock }),
    h('h1', {}, 'Install Intersect'),
    h('p', { class: 'sub' }, 'Install the app to log in and receive notifications.'),
    steps,
    isAndroid && h('button', { class: 'btn', style: { width: '100%', marginTop: '18px' }, onclick: async () => {
      if (deferredInstall) { deferredInstall.prompt(); await deferredInstall.userChoice; deferredInstall = null; } else toast('Use the browser menu → Install app');
    } }, 'Install'),
    isAndroid && h('a', { class: 'link', href: '#', onclick: (e) => { e.preventDefault(); db.kvGet('session').then((s) => { if (s) { setCreds(s); startApp(); } else showLogin(); }); } }, 'Continue in browser'));
  root.replaceChildren(h('div', { class: 'center-screen' }, card));
}

// ======================================================= login
function showLogin(msg = '', setupMode = false) {
  const user = h('input', { class: 'input', placeholder: 'Username', autocomplete: 'username', autocapitalize: 'none', autocorrect: 'off', spellcheck: 'false' });
  const pass = h('input', { class: 'input', type: 'password', placeholder: 'Password', autocomplete: 'current-password' });
  const setup = h('input', { class: 'input', type: 'password', placeholder: 'Setup key (from your Worker secret)' });
  const err = h('div', { class: 'err' }, msg);
  const btn = h('button', { class: 'btn', style: { width: '100%' }, type: 'submit' }, setupMode ? 'Create owner account' : 'Log in');
  const form = h('form', {
    onsubmit: async (e) => {
      e.preventDefault();
      err.textContent = '';
      if (!user.value.trim() || !pass.value) return (err.textContent = 'Enter username and password.');
      if (setupMode && pass.value.length < 8) return (err.textContent = 'Owner password needs at least 8 characters.');
      btn.disabled = true; btn.textContent = 'Deriving keys…';
      try { await doLogin(user.value, pass.value, setupMode ? setup.value : null); }
      catch (ex) {
        err.textContent = ex.status === 404 ? "That username doesn't exist." : ex.status === 401 ? 'Wrong password.' : ex.status === 403 ? 'Wrong setup key.' : ex.status === 409 ? 'Owner already set up.' : ex.status === 0 ? 'No connection.' : 'Something went wrong.';
        btn.disabled = false; btn.textContent = setupMode ? 'Create owner account' : 'Log in';
      }
    },
  }, h('div', { class: 'field' }, user), h('div', { class: 'field' }, pass), setupMode && h('div', { class: 'field' }, setup), err, btn);
  const card = h('div', { class: 'card glass' },
    h('button', { class: 'icon-btn vk-toggle', type: 'button', 'aria-label': 'Private keyboard', title: 'Private on-screen keyboard', html: ic.keyboard, style: { opacity: S.settings.vkb ? 1 : 0.55, background: S.settings.vkb ? 'rgba(var(--accent-rgb),.35)' : '' },
      onclick: async () => { S.settings.vkb = !S.settings.vkb; S.settings.vkbSet = true; await saveSettings(); showLogin(err.textContent, setupMode); } }),
    h('div', { class: 'logo', html: ic.lock }),
    h('h1', {}, setupMode ? 'Owner setup' : 'Intersect'),
    h('p', { class: 'sub' }, setupMode ? 'Create the admin account once.' : 'Private. End-to-end encrypted.'),
    form,
    !setupMode && h('button', { class: 'btn ghost', type: 'button', style: { width: '100%', marginTop: '12px' }, onclick: () => openGuestSheet(err) }, 'Log in as guest'),
    h('a', { class: 'link', href: '#', onclick: (e) => { e.preventDefault(); showLogin('', !setupMode); } }, setupMode ? 'Back to log in' : 'Owner setup'));
  root.replaceChildren(h('div', { class: 'center-screen' }, card));
  user.focus();
}

function openGuestSheet(errEl) {
  const nick = h('input', { class: 'input', placeholder: 'Your nickname', maxlength: 24, autocomplete: 'off' });
  db.kvGet('nick').then((n) => { if (n && !nick.value) nick.value = n; });
  const err = h('div', { class: 'err' }, '');
  const btn = h('button', { class: 'btn', style: { width: '100%' }, type: 'submit' }, 'Join the guest room');
  const sh = openSheet('Guest', h('form', {
    onsubmit: async (e) => {
      e.preventDefault(); err.textContent = '';
      const n = nick.value.trim().slice(0, 24);
      if (n.length < 2) return (err.textContent = 'Pick a nickname (2+ characters).');
      btn.disabled = true; btn.textContent = 'Joining…';
      try { await db.kvSet('nick', n); S.nick = n; await doLogin(GUEST_USER, GUEST_PW); sh.close(); }
      catch (ex) { err.textContent = ex.status === 404 ? 'The guest room is not open right now.' : 'Could not join. Connection?'; btn.disabled = false; btn.textContent = 'Join the guest room'; }
    },
  }, h('p', { class: 'muted' }, 'Guests all talk in one shared room with the owner. Everyone in the room can read it, and the room password is public, so treat it like a public chat.'),
    h('div', { class: 'field' }, nick), err, btn), { center: true });
  nick.focus();
}

async function doLogin(username, password, setupKey) {
  const u = normUser(username);
  const { key, authToken } = await deriveKeys(u, password);
  setCreds({ username: u, authToken });
  try {
    if (setupKey) await api.setup({ username: u, authToken, setupKey, displayName: u });
    const info = await api.me(); // 404 = no such user, 401 = wrong password: rejected before anything else happens
    const owner = await db.kvGet('cacheOwner');
    if (owner && owner !== u) { await db.msgsClear(); await db.blobsClear(); await db.keysClear(); await db.kvDel('unread'); }
    await db.kvSet('cacheOwner', u);
    await db.kvSet('session', { username: u, authToken });
    if (!info.me.isAdmin) await db.keySet(u, key);
    await startApp(info);
  } catch (e) { setCreds(null); throw e; }
}

async function logout(reason = '') {
  if (S.me && S.me.isAdmin && getCreds()) await api.deleteDevice().catch(() => {}); // stop holding messages for this device
  try { const reg = await navigator.serviceWorker.getRegistration(); const sub = reg && (await reg.pushManager.getSubscription()); if (sub && getCreds()) { await api.unsubscribe(sub.endpoint).catch(() => {}); await sub.unsubscribe(); } } catch {}
  if (S.ws) { const w = S.ws; S.ws = null; w.onclose = null; w.close(); }
  setCreds(null);
  await db.kvDel('session'); await db.kvDel('profile');
  if (!(S.me && S.me.isAdmin)) await db.keysClear(); // admin keys are irreplaceable (passwords aren't stored): keep them; use Export for backup
  document.querySelectorAll('.sheet-wrap').forEach((n) => n.remove());
  S.me = null; S.conv = null; V.conv = null;
  showLogin(reason);
}

// Wrong password (decrypt failed, or session no longer valid): 15 s to enter a new one, then logout.
let wpOpen = false;
function wrongPassword() {
  if (wpOpen || !S.me) return;
  wpOpen = true;
  const un = S.me.username;
  const pw = h('input', { class: 'input', type: 'password', placeholder: 'Password', autocomplete: 'current-password' });
  const err = h('div', { class: 'err' }, '');
  const bar = h('i', {});
  let left = 15;
  const timer = setInterval(() => { left--; bar.style.width = (left / 15) * 100 + '%'; if (left <= 0) { clearInterval(timer); wpOpen = false; sh.close(); logout('Wrong password. You were logged out.'); } }, 1000);
  const btn = h('button', { class: 'btn', style: { width: '100%' }, type: 'submit' }, 'Try again');
  const sh = openSheet('Wrong password', h('form', {
    onsubmit: async (e) => {
      e.preventDefault(); btn.disabled = true; err.textContent = '';
      const old = getCreds();
      try {
        const { key, authToken } = await deriveKeys(un, pw.value);
        setCreds({ username: un, authToken });
        await api.me();
        if (!S.me.isAdmin) { await archiveKey(un); await db.keySet(un, key); }
        await db.kvSet('session', { username: un, authToken });
        clearInterval(timer); wpOpen = false; sh.close(); toast('Password accepted');
        connectWS(); pullInbox(); flushOutbox();
      } catch (ex) { setCreds(old); err.textContent = ex.status === 404 ? 'Account no longer exists.' : 'Still wrong.'; btn.disabled = false; pw.value = ''; pw.focus(); }
    },
  }, h('p', { class: 'muted' }, "Messages can't be decrypted with this password. Enter the correct one within 15 seconds or you'll be logged out."), h('div', { class: 'countdown' }, bar), h('div', { class: 'field' }, pw), err, btn), { dismissable: false, center: true });
  pw.focus();
}

function handleApiError(e) {
  if (e.status === 401) wrongPassword();
  else if (e.status === 404 && e.code === 'no_such_user') logout('Your account was removed.');
}

// ======================================================= app shell
async function startApp(info) {
  if (!info) {
    try { info = await api.me(); await db.kvSet('profile', info); }
    catch (e) {
      if (e.status === 404) return logout('Your account no longer exists.');
      info = await db.kvGet('profile');
      if (!info) return showLogin('No connection.');
      if (e.status === 401) { S.me = info.me; buildShell(); setTimeout(wrongPassword, 300); return; }
    }
  }
  await db.kvSet('profile', info);
  S.me = info.me; S.peer = info.peer; S.vapid = info.vapid; S.klipy = info.klipy;
  S.unread = (await db.kvGet('unread')) || {};
  S.nick = (await db.kvGet('nick')) || '';
  buildShell();
  if (S.me.isAdmin) { await refreshUsers(); await ensureGuestKey(); hintLocked(); } else openConv(S.me.username);
  connectWS(); pullInbox(); flushOutbox(); loadMutes(); applyRetention(); setInterval(applyRetention, 3600000);
  if (Notification.permission === 'granted') subscribePush().catch(() => {}); else maybePromptNotifications();
}

const initials = (n) => (n || '?').trim().slice(0, 1).toUpperCase();
function avatarEl(p, size = 44) {
  const a = h('div', { class: 'avatar', style: { width: size + 'px', height: size + 'px', fontSize: size * 0.42 + 'px' } });
  if (p && p.avatar) a.append(h('img', { src: p.avatar, alt: '' })); else a.textContent = initials(p && (p.displayName || p.username));
  return a;
}
function profileOf(conv) {
  if (S.me.isAdmin) return S.users.find((u) => u.username === conv) || { username: conv, displayName: conv };
  return S.peer || { username: 'owner', displayName: 'Owner' };
}

let sideEl, headEl, composerEl, drawerEl, menuEl, inputEl, sendBtn, appEl;
function buildShell() {
  const admin = S.me.isAdmin;
  appEl = h('div', { class: 'app' + (admin ? ' admin' : '') });
  if (admin) {
    sideEl = h('aside', { class: 'sidebar glass' });
    appEl.append(sideEl);
  }
  headEl = h('header', { class: 'chat-head glass' });
  V.msgsEl = h('div', { class: 'msgs' });
  V.msgsEl.addEventListener('scroll', () => { if (V.msgsEl.scrollTop < 60) loadMore(); }, { passive: true });
  V.msgsEl.addEventListener('pointerdown', () => closeDrawer(), { passive: true }); // only a real touch on the chat closes panels
  composerEl = buildComposer();
  const chat = h('main', { class: 'chat' }, headEl, V.msgsEl, composerEl.wrap);
  appEl.append(chat);
  root.replaceChildren(appEl);
  if (admin) { renderSidebar(); renderHead(null); V.msgsEl.replaceChildren(h('div', { class: 'nochat' }, 'Select a conversation')); }
}

// ======================================================= sidebar (admin)
async function refreshUsers() {
  try { S.users = (await api.listUsers()).users; await db.kvSet('users', S.users); }
  catch (e) { handleApiError(e); S.users = (await db.kvGet('users')) || S.users; }
  renderSidebar();
}
async function refreshProfiles() {
  if (!S.me) return;
  if (S.me.isAdmin) return refreshUsers();
  try { const i = await api.me(); S.peer = i.peer; S.me = i.me; renderHead(S.conv); } catch (e) { handleApiError(e); }
}
function previewOf(r) {
  if (!r) return 'No messages yet';
  const who = r.mine ? 'You: ' : '';
  if (r.type === 'text') return who + r.text;
  if (r.type === 'gif') return who + (r.kind === 'sticker' ? 'Sticker' : 'GIF');
  if (r.type === 'loc') return who + '📍 Location';
  return who + ({ image: '📷 Photo', video: '🎬 Video', voice: '🎤 Voice message', file: '📎 ' + (r.name || 'File') }[r.kind] || 'Attachment');
}
let sideTimer;
function renderSidebar() { clearTimeout(sideTimer); sideTimer = setTimeout(doRenderSidebar, 40); }
async function doRenderSidebar() {
  if (!sideEl) return;
  const q = (sideEl.querySelector('input')?.value || '').toLowerCase();
  const rows = await Promise.all(S.users.map(async (u) => ({ u, last: await db.lastMsg(u.username), locked: !(await db.keyGet(u.username)) || noKeyConvs.has(u.username) })));
  rows.sort((a, b) => (b.last?.ts || 0) - (a.last?.ts || 0));
  const list = h('div', { class: 'list' });
  rows.filter((r) => !q || r.u.username.includes(q) || (r.u.displayName || '').toLowerCase().includes(q)).forEach(({ u, last, locked }) => {
    const muted = (S.mutes[u.username] || 0) > Date.now();
    list.append(h('button', { class: 'item' + (S.conv === u.username ? ' active' : ''), onclick: () => openConv(u.username) },
      avatarEl(u, 50),
      h('div', { class: 'meta' },
        h('div', { class: 'name' }, h('span', { class: 'nm' }, u.displayName || u.username, h('small', { class: 'un' }, ' @' + u.username)), h('span', { class: 'time' }, last ? fmtTime(last.ts) : '')),
        h('div', { class: 'prev' }, h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis' } }, locked ? '🔒 Enter password to unlock' : previewOf(last)), h('span', { class: 'row-flex', style: { gap: '4px' } }, muted && h('span', { html: ic.bellOff, style: { opacity: .6, display: 'flex' } }), (S.unread[u.username] || 0) > 0 && h('span', { class: 'badge' }, S.unread[u.username]))))));
  });
  if (!S.users.length) list.append(h('div', { class: 'empty' }, 'No users yet. Tap + to create one.'));
  const search = sideEl.querySelector('input');
  const keep = search && document.activeElement === search;
  sideEl.replaceChildren(
    h('div', { class: 'side-head' }, h('div', { onclick: openSettings, style: { cursor: 'pointer' } }, avatarEl(S.me, 38)), h('h2', {}, 'Chats'),
      h('button', { class: 'icon-btn', 'aria-label': 'Add user', html: ic.userPlus, onclick: () => openUserSheet() }),
      h('button', { class: 'icon-btn', 'aria-label': 'Settings', html: ic.gear, onclick: openSettings })),
    h('div', { class: 'side-search' }, h('input', { class: 'input', placeholder: 'Search', value: q, oninput: renderSidebar })),
    list);
  if (keep) { const i = sideEl.querySelector('input'); i.focus(); i.setSelectionRange(i.value.length, i.value.length); }
  updateBadge();
}
function updateBadge() {
  const total = Object.values(S.unread).reduce((a, b) => a + b, 0);
  document.title = total ? `(${total}) Intersect` : 'Intersect Messenger';
  if (navigator.setAppBadge) (total ? navigator.setAppBadge(total) : navigator.clearAppBadge()).catch(() => {});
}
async function markRead(conv) { if (S.unread[conv]) { S.unread[conv] = 0; await db.kvSet('unread', S.unread); renderSidebar(); updateBadge(); } }

// ======================================================= chat view
function muteText(conv) {
  const u = S.mutes[S.me.isAdmin ? conv : S.me.username] || 0;
  if (u <= Date.now()) return null;
  return u > 4e12 ? 'Muted' : 'Muted until ' + fmtTime(u);
}
function renderHead(conv) {
  if (!conv) { headEl.style.display = S.me.isAdmin ? 'none' : ''; return; }
  headEl.style.display = '';
  const p = profileOf(conv);
  const mt = muteText(conv);
  const online = rtc.isOnline(conv);
  headEl.replaceChildren(
    h('button', { class: 'icon-btn back', 'aria-label': 'Back', html: ic.back, onclick: () => history.back() }),
    h('div', { onclick: !S.me.isAdmin ? openSettings : null, style: { cursor: S.me.isAdmin ? 'default' : 'pointer' } }, avatarEl(p, 40)),
    h('div', { class: 'who' }, h('div', { class: 'title' }, p.displayName || p.username), h('div', { class: 'status' }, mt ? mt : isRoom(conv) ? 'Guest room' : online ? h('span', { class: 'online' }, 'online') : 'offline')),
    rtc.supported && !isRoom(conv) && h('button', { class: 'icon-btn' + (online ? '' : ' dim'), 'aria-label': 'Voice call', html: ic.phone, onclick: () => rtc.startCall(conv, false) }),
    rtc.supported && !isRoom(conv) && h('button', { class: 'icon-btn' + (online ? '' : ' dim'), 'aria-label': 'Video call', html: ic.video, onclick: () => rtc.startCall(conv, true) }),
    h('button', { class: 'icon-btn', 'aria-label': 'Mute', html: mt ? ic.bellOff : ic.bell, onclick: () => openMuteSheet(conv) }),
    S.me.isAdmin ? h('button', { class: 'icon-btn', 'aria-label': 'More', html: ic.dots, onclick: () => openChatMenu(conv) }) : h('button', { class: 'icon-btn', 'aria-label': 'Settings', html: ic.gear, onclick: openSettings }));
}

async function openConv(conv) {
  S.conv = conv; V.conv = conv;
  doRenderSidebar(); // highlight the active chat right away
  rtc.peek(conv);
  if (S.me.isAdmin && !appEl.classList.contains('in-chat')) { appEl.classList.add('in-chat'); history.pushState({ chat: conv }, ''); }
  renderHead(conv);
  composerEl.wrap.style.display = '';
  await renderChat();
  markRead(conv);
  if (S.me.isAdmin && (!(await db.keyGet(conv)) || noKeyConvs.has(conv))) openExistingSheet(conv);
}
window.addEventListener('popstate', () => { if (appEl && appEl.classList.contains('in-chat')) closeChat(); });
function closeChat() {
  appEl.classList.remove('in-chat'); S.conv = null; V.conv = null;
  V.msgsEl.replaceChildren(h('div', { class: 'nochat' }, 'Select a conversation'));
  composerEl.wrap.style.display = 'none'; renderHead(null); renderSidebar();
}

async function renderChat() {
  const m = V.msgsEl;
  m.replaceChildren(h('div', { class: 'spacer' }));
  V.lastRec = null; V.count = 120; V.recs.clear();
  const recs = await db.msgsByConv(V.conv, V.count);
  if (!recs.length) m.append(helloEl());
  recs.forEach((r) => addRow(r));
  m.scrollTop = m.scrollHeight;
  updateSendBar();
}
const helloEl = () => h('div', { class: 'hello', id: 'hello' }, '🔒 Messages are encrypted on your device with your shared password. Nobody else can read them.');
let loadingMore = false;
async function loadMore() {
  if (loadingMore || !V.conv || V.count > 5000) return;
  const total = V.msgsEl.querySelectorAll('.row').length;
  if (total < V.count / 3) return;
  loadingMore = true;
  const before = V.msgsEl.scrollHeight;
  const next = V.count + 120;
  const recs = await db.msgsByConv(V.conv, next);
  if (recs.length > V.recs.size) {
    V.count = next;
    V.msgsEl.replaceChildren(h('div', { class: 'spacer' }));
    V.lastRec = null; V.recs.clear();
    recs.forEach((r) => addRow(r));
    V.msgsEl.scrollTop = V.msgsEl.scrollHeight - before;
  }
  loadingMore = false;
}

// A "unit" is one message, or an album (several photos sent together share a group id and render as one swipeable bubble).
const unitSel = (rec) => (rec.grp ? `.row[data-grp="${rec.grp}"]` : `.row[data-id="${rec.id}"]`);
const groupMembers = (grp) => [...V.recs.values()].filter((r) => r.grp === grp).sort((a, b) => (a.gi || 0) - (b.gi || 0));

function addRow(rec, { animate = null } = {}) {
  const m = V.msgsEl;
  $('#hello', m)?.remove();
  V.recs.set(rec.id, rec);
  if (rec.grp) {
    const existing = m.querySelector(unitSel(rec));
    if (existing) return replaceUnit(existing, rec); // another photo of an album we already show
  }
  const prev = V.lastRec;
  const newDay = !prev || new Date(prev.ts).toDateString() !== new Date(rec.ts).toDateString();
  if (newDay) m.append(h('div', { class: 'day' }, fmtDay(rec.ts)));
  const row = buildRow(rec);
  if (prev && prev.mine !== rec.mine && !newDay) row.classList.add('gap-top');
  m.append(row);
  V.lastRec = rec;
  if (animate) {
    m.scrollTop = m.scrollHeight;
    flyIn(row.querySelector('.bubble'), animate);
  }
  return row;
}
function replaceUnit(old, rec) {
  const left = old.querySelector('.alb-track')?.scrollLeft || 0; // keep the swipe position when an album re-renders
  const row = buildRow(rec, old.classList.contains('gap-top'));
  old.replaceWith(row);
  const t = row.querySelector('.alb-track');
  if (t && left) t.scrollLeft = left;
  return row;
}
function updateRow(rec) {
  if (!V.msgsEl || V.conv !== rec.conv) return;
  V.recs.set(rec.id, rec);
  const old = V.msgsEl.querySelector(unitSel(rec));
  if (old) replaceUnit(old, rec);
}
function removeRow(id) {
  const rec = V.recs.get(id);
  V.recs.delete(id);
  if (V.msgsEl) {
    if (rec && rec.grp) {
      const rest = groupMembers(rec.grp);
      const row = V.msgsEl.querySelector(unitSel(rec));
      if (row) { if (rest.length) replaceUnit(row, rest[0]); else row.remove(); }
    } else V.msgsEl.querySelector(`.row[data-id="${id}"]`)?.remove();
  }
  updateSendBar();
}

// Bubble animation: outgoing bubbles emerge from the input box; incoming ones glide in from the side.
// Blur is only animated when glass effects are on (it is expensive on weaker phones).
function flyIn(el, dir) {
  if (!el || !el.animate) return;
  const glass = document.body.dataset.glass === '1';
  const r = el.getBoundingClientRect();
  let from;
  if (dir === 'out') {
    const c = composerEl.wrap.getBoundingClientRect();
    from = { transform: `translate(${c.left + c.width * 0.35 - (r.left + r.width / 2)}px, ${c.top + c.height / 2 - (r.top + r.height / 2)}px) scale(.35)`, opacity: 0 };
  } else from = { transform: 'translate(-26px, 14px) scale(.8)', opacity: 0 };
  const to = { transform: 'none', opacity: 1 };
  if (glass) { from.filter = 'blur(12px)'; to.filter = 'blur(0)'; }
  el.animate([from, to], { duration: 520, easing: 'cubic-bezier(.2,.9,.25,1.12)' });
}

async function urlFor(id) {
  if (urls.has(id)) return urls.get(id);
  const b = await db.blobGet(id);
  if (!b) return null;
  const u = URL.createObjectURL(b);
  urls.set(id, u);
  return u;
}
const hash = (s) => { let x = 2166136261; for (let i = 0; i < s.length; i++) { x ^= s.charCodeAt(i); x = Math.imul(x, 16777619); } return x >>> 0; };
const EMOJI_ONLY = /^(?:\p{Extended_Pictographic}[\u{FE0F}\u{200D}\p{Extended_Pictographic}\u{1F3FB}-\u{1F3FF}]*\s*){1,3}$/u;

let audio = null, audioId = null;
function voiceEl(rec) {
  const bars = Array.from({ length: 30 }, (_, i) => h('i', { style: { height: 25 + (hash(rec.id + i) % 75) + '%' } }));
  const pbtn = h('button', { class: 'pbtn', html: ic.play, 'aria-label': 'Play' });
  const dur = h('span', { class: 'dur' }, fmtDur(rec.dur || 0));
  const bar = h('div', { class: 'bars' }, bars);
  const paint = (p) => bars.forEach((b, i) => b.classList.toggle('on', i / bars.length < p));
  pbtn.addEventListener('click', async (e) => {
    e.stopPropagation();
    if (audio && audioId === rec.id) { audio.paused ? audio.play() : audio.pause(); return; }
    if (audio) audio.pause();
    const u = await urlFor(rec.id);
    if (!u) return toast('Voice message expired');
    audio = new Audio(u); audioId = rec.id;
    audio.ontimeupdate = () => { paint(audio.currentTime / (audio.duration || rec.dur || 1)); dur.textContent = fmtDur(audio.currentTime); };
    audio.onplay = () => (pbtn.innerHTML = ic.pause);
    audio.onpause = () => (pbtn.innerHTML = ic.play);
    audio.onended = () => { paint(0); dur.textContent = fmtDur(rec.dur || 0); pbtn.innerHTML = ic.play; };
    audio.play().catch(() => toast("Can't play this audio format on this device"));
  });
  bar.addEventListener('click', (e) => { if (audio && audioId === rec.id && audio.duration) { const r = bar.getBoundingClientRect(); audio.currentTime = ((e.clientX - r.left) / r.width) * audio.duration; } });
  return h('div', { class: 'voice' }, pbtn, bar, dur);
}

const phaseLabel = (r) => ({ encrypting: 'Encrypting…', uploading: 'Uploading…', sending: 'Sending…', offline: 'Waiting for connection…' }[r.phase] || 'Queued');

function retryRec(rec) {
  rec.status = 'sending'; rec.progress = 0; rec.phase = 'queued';
  db.msgPut(rec); updateRow(rec); updateSendBar(); transmit(rec);
}

// Dark overlay on a photo/video while it uploads (ring + percent + phase), or a retry button if it failed.
function overlayEl(rec) {
  if (!rec.mine || (rec.status !== 'sending' && rec.status !== 'failed')) return null;
  if (rec.status === 'failed') return h('div', { class: 'upl fail', onclick: (e) => { e.stopPropagation(); retryRec(rec); } }, h('span', { html: ic.retry }), h('span', {}, 'Failed · tap to retry'));
  const pc = Math.round((rec.progress || 0) * 100);
  const ring = h('div', { class: 'ring' }, h('b', {}, pc + '%'));
  ring.style.setProperty('--p', pc);
  return h('div', { class: 'upl' }, ring, h('span', { class: 'lbl' }, phaseLabel(rec)));
}

// Live progress update without re-rendering the bubble.
function setProgress(rec, p, phase) {
  rec.progress = p; rec.phase = phase;
  const m = V.msgsEl;
  if (m && V.conv === rec.conv) {
    const ov = m.querySelector(`.mwrap[data-uid="${rec.id}"] .upl`);
    if (ov && !ov.classList.contains('fail')) {
      const pc = Math.round(p * 100);
      ov.querySelector('.ring').style.setProperty('--p', pc);
      ov.querySelector('b').textContent = pc + '%';
      ov.querySelector('.lbl').textContent = phaseLabel(rec);
    }
    const row = m.querySelector(`.row[data-id="${rec.id}"]`);
    if (row) {
      const pct = row.querySelector('.pct'); if (pct) pct.textContent = Math.round(p * 100) + '%';
      const bar = row.querySelector('.prog i'); if (bar) bar.style.width = p * 100 + '%';
    }
  }
  updateSendBar();
}

// Bar above the composer: "Sending 2 of 5 · 43%" / "2 failed to send · tap to retry".
const Batch = { total: 0, done: 0 };
let sendBar, sendBarLbl, sendBarFill;
function updateSendBar() {
  if (!sendBar) return;
  const mine = [...V.recs.values()].filter((r) => r.mine && r.type === 'media' && (r.status === 'sending' || r.status === 'failed'));
  const sending = mine.filter((r) => r.status === 'sending');
  const failed = mine.filter((r) => r.status === 'failed');
  if (!mine.length) { Batch.total = 0; Batch.done = 0; sendBar.classList.remove('on', 'bad'); return; }
  sendBar.classList.add('on');
  sendBar.classList.toggle('bad', !sending.length);
  if (sending.length) {
    const total = Math.max(Batch.total, sending.length + failed.length + Batch.done);
    const pct = Math.round(((Batch.done + sending.reduce((a, r) => a + (r.progress || 0), 0)) / total) * 100);
    sendBarLbl.textContent = `Sending ${Math.min(Batch.done + 1, total)} of ${total} · ${pct}%` + (failed.length ? ` · ${failed.length} failed` : '');
    sendBarFill.style.width = pct + '%';
  } else {
    sendBarLbl.textContent = `${failed.length} failed to send · tap to retry`;
    sendBarFill.style.width = '100%';
  }
}

const unitRecs = (rec) => (rec.grp ? groupMembers(rec.grp) : [rec]);
function footEl(rec, status) {
  const filey = rec.type === 'media' && rec.kind !== 'image' && rec.kind !== 'video';
  return h('span', { class: 'foot' }, fmtTime(rec.ts),
    rec.mine && filey && status === 'sending' && h('span', { class: 'pct' }, Math.round((rec.progress || 0) * 100) + '%'),
    rec.mine && (status === 'sending' ? h('span', { html: ic.clock }) : status === 'failed'
      ? h('span', { class: 'fail', html: ic.warn, title: 'Tap to retry', onclick: (e) => { e.stopPropagation(); unitRecs(rec).filter((r) => r.status === 'failed').forEach(retryRec); } })
      : h('span', { html: ic.check })));
}

function mediaBox(rec, inAlbum = false) {
  const style = !inAlbum && rec.w && rec.h ? { aspectRatio: `${rec.w}/${rec.h}`, width: Math.min(rec.w, 320) + 'px', maxWidth: '100%' } : {};
  const ph = h('div', { class: 'ph', style }, rec.expired ? 'Expired' : '…');
  const box = h('div', { class: 'mwrap', 'data-uid': rec.id }, ph);
  urlFor(rec.id).then((u) => {
    if (!u) { ph.textContent = 'Media no longer available'; return; }
    ph.replaceWith(rec.kind === 'image' ? h('img', { src: u, alt: 'photo', onclick: () => openViewer(rec) }) : h('video', { src: u, controls: true, playsinline: true, preload: 'metadata' }));
  });
  const ov = overlayEl(rec);
  if (ov) box.append(ov);
  return box;
}

function locEl(rec) {
  const map = h('div', { class: 'map' }, h('span', { class: 'pin', html: ic.pin }));
  const osm = `https://www.openstreetmap.org/?mlat=${rec.lat}&mlon=${rec.lon}#map=16/${rec.lat}/${rec.lon}`;
  // Nothing is requested from OpenStreetMap until the user taps "Show map".
  const show = h('button', { type: 'button', onclick: (e) => {
    e.stopPropagation();
    const t = osmTile(rec.lat, rec.lon, 15);
    const img = h('img', { class: 'tile', alt: '', src: `https://tile.openstreetmap.org/${t.z}/${t.tx}/${t.ty}.png` });
    img.style.left = map.clientWidth / 2 - t.fx * 256 + 'px';
    img.style.top = map.clientHeight / 2 - t.fy * 256 + 'px';
    map.prepend(img); show.remove();
  } }, 'Show map');
  return h('div', { class: 'loc' }, map,
    h('div', { class: 'coords' }, `📍 ${rec.lat.toFixed(5)}, ${rec.lon.toFixed(5)}` + (rec.acc ? ` (±${rec.acc} m)` : '')),
    h('div', { class: 'acts' }, show, h('a', { href: osm, target: '_blank', rel: 'noopener noreferrer' }, 'Open')));
}

function rowFor(bubble, rec, gap, extra = {}) {
  attachPress(bubble, rec);
  if (rec.nick && !rec.mine) bubble.prepend(h('div', { class: 'nick' }, rec.nick));
  const row = h('div', { class: 'row ' + (rec.mine ? 'mine' : 'theirs') + (gap ? ' gap-top' : ''), 'data-id': rec.id, ...extra }, bubble);
  const likes = Object.values(rec.liked_by || {});
  if (likes.length) { row.classList.add('has-chips'); row.append(h('div', { class: 'chips' }, likes.map((e) => h('span', { class: 'chip' }, e)))); }
  return row;
}

function buildAlbumRow(rec, gap) {
  const mem = groupMembers(rec.grp);
  const first = mem[0] || rec;
  const gn = Math.max(mem.length, ...mem.map((r) => r.gn || 0));
  const slides = [];
  for (let i = 0; i < gn; i++) {
    const r = mem.find((x) => (x.gi || 0) === i);
    slides.push(h('div', { class: 'alb-slide' }, r ? mediaBox(r, true) : h('div', { class: 'ph' }, 'Receiving…')));
  }
  const track = h('div', { class: 'alb-track' }, slides);
  const count = h('div', { class: 'alb-count' }, `1/${gn}`);
  const dots = h('div', { class: 'alb-dots' }, slides.map((_, i) => h('i', { class: i ? '' : 'on' })));
  track.addEventListener('scroll', () => {
    const i = Math.round(track.scrollLeft / (track.clientWidth || 1));
    count.textContent = `${i + 1}/${gn}`;
    dots.querySelectorAll('i').forEach((d, k) => d.classList.toggle('on', k === i));
  }, { passive: true });
  const st = mem.map((r) => r.status);
  const status = st.includes('failed') ? 'failed' : st.includes('sending') ? 'sending' : 'sent';
  const prev = h('button', { class: 'alb-nav prev', type: 'button', 'aria-label': 'Previous', html: '‹', onclick: () => track.scrollBy({ left: -track.clientWidth, behavior: 'smooth' }) });
  const next = h('button', { class: 'alb-nav next', type: 'button', 'aria-label': 'Next', html: '›', onclick: () => track.scrollBy({ left: track.clientWidth, behavior: 'smooth' }) });
  [prev, next].forEach((b) => ['pointerdown', 'touchstart', 'mousedown'].forEach((ev) => b.addEventListener(ev, (e) => e.stopPropagation())));
  const edges = () => { const i = Math.round(track.scrollLeft / (track.clientWidth || 1)); prev.classList.toggle('off', i <= 0); next.classList.toggle('off', i >= gn - 1); };
  track.addEventListener('scroll', edges, { passive: true }); edges();
  const bubble = h('div', { class: 'bubble media' }, h('div', { class: 'alb' }, track, count, prev, next), dots, footEl(first, status));
  return rowFor(bubble, first, gap, { 'data-grp': first.grp });
}

function buildRow(rec, gap = false) {
  if (rec.grp) return buildAlbumRow(rec, gap);
  const bubble = h('div', { class: 'bubble' });
  const foot = footEl(rec, rec.status);
  if (rec.type === 'text') {
    if (EMOJI_ONLY.test(rec.text.trim())) bubble.classList.add('big-emoji');
    bubble.append(h('span', { class: 'txt' }, linkify(rec.text)), foot);
  } else if (rec.type === 'gif') {
    bubble.classList.add(rec.kind === 'sticker' ? 'sticker' : 'media');
    if (isKlipyUrl(rec.url)) bubble.append(h('img', { src: rec.url, alt: rec.title || rec.kind, loading: 'lazy', class: rec.kind === 'sticker' ? '' : 'gifimg', width: rec.w || undefined, height: rec.h || undefined }));
    else bubble.append(h('div', { class: 'ph' }, 'Blocked source'));
    bubble.append(foot);
  } else if (rec.type === 'loc') {
    bubble.append(locEl(rec), foot);
  } else if (rec.type === 'media') {
    if (rec.kind === 'image' || rec.kind === 'video') {
      bubble.classList.add('media');
      bubble.append(mediaBox(rec), foot);
    } else if (rec.kind === 'voice') {
      bubble.append(voiceEl(rec), foot);
    } else {
      bubble.append(h('a', { class: 'file', href: '#', onclick: async (e) => { e.preventDefault(); e.stopPropagation(); const u = await urlFor(rec.id); if (!u) return toast('File expired'); const a = h('a', { href: u, download: rec.name || 'file' }); document.body.append(a); a.click(); a.remove(); } },
        h('div', { class: 'ficon', html: ic.file }), h('div', {}, h('div', { class: 'fname' }, rec.name || 'File'), h('div', { class: 'fsize' }, fmtSize(rec.size || 0)))), foot);
    }
    if (rec.mine && rec.status === 'sending' && rec.kind !== 'image' && rec.kind !== 'video') bubble.append(h('div', { class: 'prog' }, h('i', { style: { width: (rec.progress || 0) * 100 + '%' } })));
  } else bubble.append(h('span', { class: 'txt' }, '🔒 Message could not be decrypted'), foot);
  return rowFor(bubble, rec, gap);
}

// Photo viewer: zoom (wheel / pinch / double-tap), pan, and switch photos any time (arrows, swipe at 1x, keyboard).
async function openViewer(rec) {
  const list = (rec.grp ? groupMembers(rec.grp).filter((r) => r.kind === 'image') : [rec]).sort((a, b) => (a.gi || 0) - (b.gi || 0));
  const urlsL = (await Promise.all(list.map((r) => urlFor(r.id)))).filter(Boolean);
  if (!urlsL.length) return;
  let i = Math.max(0, list.findIndex((r) => r.id === rec.id)), sc = 1, tx = 0, ty = 0;
  const img = h('img', { class: 'vimg', draggable: 'false', alt: 'photo' });
  const cnt = h('div', { class: 'vcount' });
  const prev = h('button', { class: 'vnav prev', type: 'button', 'aria-label': 'Previous photo', html: '‹' });
  const next = h('button', { class: 'vnav next', type: 'button', 'aria-label': 'Next photo', html: '›' });
  const close = h('button', { class: 'vclose', type: 'button', 'aria-label': 'Close', html: ic.close });
  const lb = h('div', { class: 'lightbox' }, img, cnt, prev, next, close);
  const apply = () => { img.style.transform = `translate(${tx}px, ${ty}px) scale(${sc})`; };
  const clampPan = () => {
    const mx = Math.max(0, (img.clientWidth * sc - lb.clientWidth) / 2), my = Math.max(0, (img.clientHeight * sc - lb.clientHeight) / 2);
    tx = Math.max(-mx, Math.min(mx, tx)); ty = Math.max(-my, Math.min(my, ty));
  };
  const show = (n) => {
    i = (n + urlsL.length) % urlsL.length; sc = 1; tx = ty = 0; img.src = urlsL[i]; apply();
    cnt.textContent = urlsL.length > 1 ? `${i + 1} / ${urlsL.length}` : '';
    prev.style.display = next.style.display = urlsL.length > 1 ? '' : 'none';
  };
  const zoomTo = (v) => { sc = Math.max(1, Math.min(6, v)); if (sc === 1) tx = ty = 0; clampPan(); apply(); };
  const end = () => { lb.remove(); document.removeEventListener('keydown', key); };
  const key = (e) => { if (e.key === 'Escape') end(); else if (e.key === 'ArrowLeft') show(i - 1); else if (e.key === 'ArrowRight') show(i + 1); else if (e.key === '+' || e.key === '=') zoomTo(sc * 1.4); else if (e.key === '-') zoomTo(sc / 1.4); };
  document.addEventListener('keydown', key);
  prev.onclick = (e) => { e.stopPropagation(); show(i - 1); };
  next.onclick = (e) => { e.stopPropagation(); show(i + 1); };
  close.onclick = end;
  lb.addEventListener('wheel', (e) => { e.preventDefault(); zoomTo(sc * (e.deltaY < 0 ? 1.2 : 1 / 1.2)); }, { passive: false });
  // pointer handling: one finger pans (or swipes between photos at 1x), two fingers pinch, double tap zooms
  const ptrs = new Map(); let startD = 0, startSc = 1, sx = 0, sy = 0, moved = 0, lastTap = 0;
  lb.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.vnav, .vclose')) return;
    lb.setPointerCapture(e.pointerId); ptrs.set(e.pointerId, e); moved = 0; sx = e.clientX; sy = e.clientY;
    if (ptrs.size === 2) { const [a, b] = [...ptrs.values()]; startD = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY); startSc = sc; }
  });
  lb.addEventListener('pointermove', (e) => {
    if (!ptrs.has(e.pointerId)) return;
    const old = ptrs.get(e.pointerId); ptrs.set(e.pointerId, e);
    if (ptrs.size === 2) { const [a, b] = [...ptrs.values()]; zoomTo(startSc * (Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) / (startD || 1))); moved = 99; return; }
    moved += Math.abs(e.clientX - old.clientX) + Math.abs(e.clientY - old.clientY);
    if (sc > 1) { tx += e.clientX - old.clientX; ty += e.clientY - old.clientY; clampPan(); apply(); }
  });
  lb.addEventListener('pointerup', (e) => {
    if (!ptrs.has(e.pointerId)) return;
    const wasPinch = ptrs.size > 1;
    ptrs.delete(e.pointerId);
    if (ptrs.size || wasPinch) return;
    const dx = e.clientX - sx, dy = e.clientY - sy;
    if (sc === 1 && Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.4) return show(i + (dx < 0 ? 1 : -1));
    if (moved < 8) {
      const now = Date.now();
      if (e.target === img && now - lastTap < 320) { zoomTo(sc > 1 ? 1 : 2.5); lastTap = 0; return; }
      lastTap = now;
      if (e.target === lb && sc === 1) end(); // tap on the dark background closes
    }
  });
  lb.addEventListener('pointercancel', (e) => ptrs.delete(e.pointerId));
  document.body.append(lb);
  show(i);
}

// ======================================================= long-press menu: react / copy / delete
function attachPress(el, rec) {
  let t, sx, sy;
  const cancel = () => clearTimeout(t);
  el.addEventListener('pointerdown', (e) => { sx = e.clientX; sy = e.clientY; t = setTimeout(() => { navigator.vibrate && navigator.vibrate(12); showMsgMenu(rec, el); }, 420); });
  el.addEventListener('pointermove', (e) => { if (Math.hypot(e.clientX - sx, e.clientY - sy) > 9) cancel(); });
  ['pointerup', 'pointercancel', 'pointerleave'].forEach((ev) => el.addEventListener(ev, cancel));
  el.addEventListener('contextmenu', (e) => { e.preventDefault(); cancel(); showMsgMenu(rec, el); });
  el.addEventListener('selectstart', (e) => e.preventDefault());
  el.addEventListener('dblclick', () => setReaction(rec, '❤️'));
}
function showMsgMenu(rec, el) {
  const myRole = S.me.isAdmin ? 'a' : 'u';
  const r = el.getBoundingClientRect();
  const wrap = h('div', { class: 'ctx-wrap', onpointerdown: (e) => { if (e.target === wrap) close(); } });
  const close = () => { wrap.classList.remove('in'); setTimeout(() => wrap.remove(), 200); };
  const rx = h('div', { class: 'ctx-rx rx glass' }, QUICK_REACTIONS.map((e) => h('button', { class: (rec.liked_by || {})[myRole] === e ? 'sel' : '', onclick: () => { close(); setReaction(rec, e); } }, e)));
  const acts = h('div', { class: 'acts glass' },
    rec.type === 'text' && h('button', { onclick: () => { close(); navigator.clipboard && navigator.clipboard.writeText(rec.text).then(() => toast('Copied')); } }, h('span', { html: ic.copy }), 'Copy'),
    h('button', { class: 'del', onclick: () => { close(); deleteMsg(rec, false); } }, h('span', { html: ic.trash }), 'Delete for me'),
    rec.mine && h('button', { class: 'del', onclick: () => { close(); deleteMsg(rec, true); } }, h('span', { html: ic.trash }), 'Delete for everyone'));
  const ctx = h('div', { class: 'ctx' }, rx, acts);
  const w = 240;
  let left = rec.mine ? r.right - w : r.left;
  left = Math.max(10, Math.min(left, innerWidth - w - 10));
  let top = Math.max(56, r.top - 60);
  const total = 60 + (rec.type === 'text' ? 3 : 2) * 46 + 20;
  if (top + total > innerHeight - 10) top = Math.max(10, innerHeight - total - 10);
  ctx.style.left = left + 'px'; ctx.style.top = top + 'px';
  wrap.addEventListener('selectstart', (e) => e.preventDefault());
  wrap.addEventListener('contextmenu', (e) => e.preventDefault());
  window.getSelection && window.getSelection().removeAllRanges(); // the long press must not leave a text selection behind
  wrap.append(ctx); document.body.append(wrap);
  requestAnimationFrame(() => wrap.classList.add('in'));
}
async function setReaction(rec, emoji) {
  const role = S.me.isAdmin ? 'a' : 'u';
  rec.liked_by = rec.liked_by || {};
  const next = rec.liked_by[role] === emoji ? null : emoji;
  if (next) rec.liked_by[role] = next; else delete rec.liked_by[role];
  await db.msgPut(rec); updateRow(rec);
  sendCtrl(rec.conv, { op: 'react', id: rec.id, emoji: next });
}
async function deleteMsg(rec, everyone) {
  const list = rec.grp ? groupMembers(rec.grp) : [rec]; // deleting an album removes every photo in it
  for (const r of list) {
    await db.msgDelete(r.id); await db.blobDel(r.id); urls.delete(r.id);
    removeRow(r.id);
    if (everyone && r.mine) { api.retract(r.id).catch(() => {}); sendCtrl(r.conv, { op: 'del', id: r.id }); }
  }
  renderSidebar();
}

// ======================================================= composer
let taiItem;
function buildComposer() {
  const wrap = h('div', { class: 'composer-wrap' });
  drawerEl = h('div', { class: 'drawer glass' });
  taiItem = h('button', { type: 'button', onclick: () => { menuEl.classList.remove('open'); setTextAsImage(!textAsImage); } });
  menuEl = h('div', { class: 'menu glass' },
    menuItem(ic.image, 'Photo or video', () => pickFile('image/*,video/*')),
    menuItem(ic.file, 'File', () => pickFile('')),
    menuItem(ic.pin, 'Location', shareLocation),
    rtc.supported && menuItem(ic.p2p, 'Send directly (P2P)', pickDirect),
    menuItem(ic.gif, 'GIF', () => openDrawer('gifs')),
    menuItem(ic.sticker, 'Sticker', () => openDrawer('stickers')),
    taiItem);
  setTaiLabel();
  inputEl = h('textarea', { rows: 1, placeholder: textAsImage ? 'Message (sent as image)' : 'Message', enterkeyhint: 'send', autocapitalize: 'sentences' });
  inputEl.addEventListener('input', () => { autoGrow(); syncSend(); });
  inputEl.addEventListener('focus', closeDrawer);
  // Enter sends on desktop; the on-screen private keyboard sends a synthetic (untrusted) Enter, which also sends.
  inputEl.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && (!isTouch || !e.isTrusted)) { e.preventDefault(); sendText(); } });
  sendBtn = h('button', { class: 'send mic', type: 'button', 'aria-label': 'Send', html: ic.mic });
  sendBtn.addEventListener('pointerdown', (e) => e.preventDefault()); // keep keyboard open
  sendBtn.addEventListener('click', () => (rec_ ? finishRecording() : inputEl.value.trim() ? sendText() : startRecording()));
  const recUI = h('div', { class: 'rec' }, h('span', { class: 'dot' }), h('span', { class: 't', id: 'rect' }, '0:00'), h('span', { class: 'hint' }, 'Recording…'),
    h('button', { class: 'icon-btn', type: 'button', html: ic.trash, 'aria-label': 'Cancel', onclick: cancelRecording }));
  const attach = h('button', { class: 'icon-btn', id: 'attachBtn', type: 'button', 'aria-label': 'Attach', html: ic.plus, onclick: () => { drawerEl.classList.remove('open'); menuEl.classList.toggle('open'); } });
  const emojiBtn = h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Emoji', html: ic.smile, onclick: () => openDrawer('emoji') });
  emojiBtn.addEventListener('pointerdown', (e) => e.preventDefault());
  sendBarLbl = h('span', {});
  sendBarFill = h('i', {});
  sendBar = h('div', { class: 'sendbar', onclick: () => { if (sendBar.classList.contains('bad')) [...V.recs.values()].filter((r) => r.mine && r.status === 'failed').forEach(retryRec); } }, sendBarLbl, h('div', { class: 'bar' }, sendBarFill));
  const form = h('form', { class: 'composer glass' + (textAsImage ? ' tai' : ''), onsubmit: (e) => e.preventDefault() }, attach, h('div', { class: 'inputwrap' }, inputEl, emojiBtn), recUI, sendBtn);
  wrap.append(menuEl, drawerEl, sendBar, form);
  if (S.me.isAdmin) wrap.style.display = 'none';
  return { wrap, form };
}
const menuItem = (icon, label, fn) => h('button', { type: 'button', onclick: () => { menuEl.classList.remove('open'); fn(); } }, h('span', { html: icon, style: { display: 'flex' } }), label);
function setTaiLabel() { taiItem.replaceChildren(h('span', { html: ic.textimg, style: { display: 'flex' } }), 'Text as image: ' + (textAsImage ? 'On' : 'Off')); }
function setTextAsImage(on) {
  textAsImage = on;
  setTaiLabel();
  if (composerEl) composerEl.form.classList.toggle('tai', on);
  inputEl.placeholder = on ? 'Message (sent as image)' : 'Message';
  toast(on ? 'Text will be sent as an image' : 'Text will be sent as normal text');
}
function autoGrow() { inputEl.style.height = 'auto'; inputEl.style.height = Math.min(inputEl.scrollHeight, 140) + 'px'; }
function syncSend() { const has = !!inputEl.value.trim(); sendBtn.classList.toggle('mic', !has); sendBtn.innerHTML = has ? ic.send : ic.mic; }
function closeDrawer() { drawerEl && drawerEl.classList.remove('open'); menuEl && menuEl.classList.remove('open'); }

function openDrawer(kind) {
  menuEl.classList.remove('open');
  if (drawerEl.classList.contains('open') && drawerEl.dataset.kind === kind) return closeDrawer();
  drawerEl.dataset.kind = kind;
  drawerEl.classList.add('open');
  if (kind === 'emoji') {
    const grid = h('div', { class: 'egrid' });
    const cats = Object.keys(EMOJI);
    const show = (c) => { grid.replaceChildren(...EMOJI[c].map((e) => h('button', { type: 'button', onclick: () => insertEmoji(e) }, e))); grid.scrollTop = 0; };
    const tabs = h('div', { class: 'tabs' }, cats.map((c, i) => h('button', { type: 'button', class: i ? '' : 'on', onclick: (ev) => { tabs.querySelectorAll('button').forEach((b) => b.classList.remove('on')); ev.currentTarget.classList.add('on'); show(c); } }, c)));
    drawerEl.replaceChildren(tabs, grid); show(cats[0]);
  } else gifPanel(kind);
}
function insertEmoji(e) {
  const s = inputEl.selectionStart ?? inputEl.value.length, t = inputEl.selectionEnd ?? s;
  inputEl.value = inputEl.value.slice(0, s) + e + inputEl.value.slice(t);
  inputEl.selectionStart = inputEl.selectionEnd = s + e.length;
  autoGrow(); syncSend();
  closeDrawer(); // picking an emoji drops it into the input and closes the panel
}

function gifPanel(kind) {
  const grid = h('div', { class: 'ggrid' + (kind === 'stickers' ? ' stk' : '') });
  let page = 1, q = '', busy = false, done = false, timer;
  const load = async (reset) => {
    if (busy || (done && !reset)) return;
    if (reset) { page = 1; done = false; grid.replaceChildren(); }
    busy = true;
    try {
      const r = await api.klipy(kind, q ? 'search' : 'trending', { q, page, per_page: 24 });
      const arr = Array.isArray(r) ? r : Array.isArray(r.data) ? r.data : Array.isArray(r.data?.data) ? r.data.data : [];
      const picks = arr.map(klipyPick).filter((p) => p && isKlipyUrl(p.url));
      picks.forEach((p) => grid.append(h('button', { type: 'button', class: 'g', onclick: () => { closeDrawer(); sendGif(p, kind === 'stickers' ? 'sticker' : 'gif'); } }, h('img', { src: p.thumb || p.url, loading: 'lazy', alt: p.title }))));
      if (!picks.length || arr.length < 24) { done = true; if (!grid.children.length) grid.append(h('div', { class: 'note' }, 'Nothing found')); }
      page++;
    } catch (e) { grid.append(h('div', { class: 'note' }, e.code === 'klipy_not_configured' ? 'KLIPY is not configured (set the KLIPY_KEY secret).' : 'Could not load. Check your connection.')); done = true; }
    busy = false;
  };
  grid.addEventListener('scroll', () => { if (grid.scrollTop + grid.clientHeight > grid.scrollHeight - 120) load(); }, { passive: true });
  const search = h('input', { class: 'input', placeholder: kind === 'stickers' ? 'Search stickers (KLIPY)' : 'Search GIFs (KLIPY)', oninput: (e) => { clearTimeout(timer); timer = setTimeout(() => { q = e.target.value.trim(); load(true); }, 350); } });
  drawerEl.replaceChildren(h('div', { class: 'gsearch' }, search), grid);
  load(true);
}

// ======================================================= sending
async function addOutgoing(rec) {
  await db.msgPut(rec);
  if (V.conv === rec.conv) addRow(rec, { animate: 'out' });
  renderSidebar();
  transmit(rec);
}
// The admin can only write to users whose key is on this device.
async function ensureKey() {
  if (!S.me.isAdmin || (await db.keyGet(V.conv))) return true;
  openExistingSheet(V.conv);
  return false;
}
async function sendText() {
  const text = inputEl.value.trim();
  if (!text || !V.conv) return;
  if (!(await ensureKey())) return;
  const conv = V.conv;
  inputEl.value = ''; autoGrow(); syncSend();
  if (textAsImage) {
    // "Text as image": the words never travel as text. They are drawn to a bitmap (WebP if possible), then encrypted like any photo.
    try {
      const { blob, w, h: hh, ext } = await renderTextImage(text, S.settings.accent);
      return sendMedia('image', blob, { w, h: hh, name: `text.${ext}`, conv });
    } catch { toast('Could not render the text as an image'); inputEl.value = text; syncSend(); return; }
  }
  addOutgoing({ id: newId(), conv, mine: true, ts: Date.now(), type: 'text', text, status: 'sending', liked_by: {} });
}
async function sendGif(p, kind) {
  if (!V.conv || !(await ensureKey())) return;
  addOutgoing({ id: newId(), conv: V.conv, mine: true, ts: Date.now(), type: 'gif', kind, url: p.url, thumb: p.thumb, w: p.w, h: p.h, title: p.title, status: 'sending', liked_by: {} });
}
async function shareLocation() {
  if (!V.conv || !(await ensureKey())) return;
  const conv = V.conv;
  toast('Getting your location…');
  let pos;
  try { pos = await getPosition(); } catch (e) { return toast(e && e.code === 1 ? 'Location permission denied' : 'Could not get your location'); }
  const sh = openSheet('Share your location?', h('div', {},
    h('p', { class: 'muted' }, 'Your current position will be sent end-to-end encrypted.'),
    h('div', { class: 'creds' }, `${pos.lat}, ${pos.lon}\nAccuracy ±${pos.acc} m`),
    h('button', { class: 'btn', style: { width: '100%', marginTop: '14px' }, onclick: () => { sh.close(); addOutgoing({ id: newId(), conv, mine: true, ts: Date.now(), type: 'loc', lat: pos.lat, lon: pos.lon, acc: pos.acc, status: 'sending', liked_by: {} }); } }, 'Send location'),
    h('button', { class: 'btn ghost', style: { width: '100%', marginTop: '10px' }, onclick: () => sh.close() }, 'Cancel')), { center: true });
}
async function sendMedia(kind, blob, meta = {}) {
  const conv = meta.conv || V.conv;
  if (!conv) return;
  const rec = { id: newId(), conv, mine: true, ts: Date.now(), type: 'media', kind, mime: blob.type || meta.mime || 'application/octet-stream', name: meta.name || blob.name || kind, size: blob.size, w: meta.w || 0, h: meta.h || 0, dur: meta.dur || 0, status: 'sending', progress: 0, phase: 'queued', uploaded: false, liked_by: {} };
  if (meta.grp) Object.assign(rec, { grp: meta.grp, gi: meta.gi, gn: meta.gn });
  Batch.total++;
  await db.blobSet(rec.id, blob);
  await addOutgoing(rec);
}

function pickFile(accept) {
  const input = h('input', { type: 'file', multiple: true, accept, style: { display: 'none' } });
  input.addEventListener('change', async () => { const files = [...input.files]; input.remove(); if (files.length) await handleFiles(files); });
  document.body.append(input); input.click();
}
async function prepareMedia(f) {
  if (f.type.startsWith('image/')) {
    const { blob, w, h: hh } = await compressImage(f);
    if (blob.size > LIMITS.photo) throw new Error('photo_big');
    return { kind: 'image', blob, meta: { w, h: hh, name: blob.name || f.name } };
  }
  if (f.size > LIMITS.video) throw new Error('video_big');
  return { kind: 'video', blob: f, meta: { ...(await videoMeta(f)), name: f.name } };
}
// Several photos/videos picked at once become one album (max 10 per album) so the receiver can swipe through them.
async function handleFiles(files) {
  if (!V.conv || !(await ensureKey())) return;
  const conv = V.conv;
  const media = files.filter((f) => f.type.startsWith('image/') || f.type.startsWith('video/'));
  const others = files.filter((f) => !media.includes(f));
  const prepared = [];
  if (media.length > 1) toast(`Preparing ${media.length} files…`);
  for (const f of media) {
    try { prepared.push(await prepareMedia(f)); }
    catch (e) { toast(e.message === 'video_big' ? `${f.name || 'Video'} is over ${fmtSize(LIMITS.video)}` : e.message === 'photo_big' || e.message === 'too_big' ? `${f.name || 'Photo'} is over ${fmtSize(LIMITS.photo)} even after compression` : 'Could not process a file'); }
  }
  for (let i = 0; i < prepared.length; i += 10) {
    const chunk = prepared.slice(i, i + 10);
    const grp = chunk.length > 1 ? newId() : null;
    for (let k = 0; k < chunk.length; k++) await sendMedia(chunk[k].kind, chunk[k].blob, { ...chunk[k].meta, conv, ...(grp ? { grp, gi: k, gn: chunk.length } : {}) });
  }
  for (const f of others) {
    if (f.size > LIMITS.file) { toast(`${f.name} is over ${fmtSize(LIMITS.file)}`); continue; }
    await sendMedia('file', f, { name: f.name, conv });
  }
}

// Voice
let rec_ = null, recTimer;
async function startRecording() {
  if (!navigator.mediaDevices || !window.MediaRecorder) return toast('Voice recording is not supported here');
  try {
    rec_ = new VoiceRecorder(); await rec_.start(S.settings.micBoost);
    composerEl.form.classList.add('recording');
    sendBtn.classList.remove('mic'); sendBtn.innerHTML = ic.send;
    recTimer = setInterval(() => { $('#rect').textContent = fmtDur(rec_.seconds); if (rec_.seconds >= LIMITS.voiceMaxSec) finishRecording(); }, 250);
  } catch { rec_ = null; toast('Microphone permission denied'); }
}
function resetRecUI() {
  clearInterval(recTimer); composerEl.form.classList.remove('recording'); $('#rect').textContent = '0:00';
  syncSend(); rec_ = null;
}
function cancelRecording() { rec_ && rec_.cancel(); resetRecUI(); }
async function finishRecording() {
  if (!rec_) return;
  const r = rec_; clearInterval(recTimer);
  const out = await r.stop(); resetRecUI();
  if (out.dur < 0.6) return;
  if (out.blob.size > LIMITS.voice) return toast('Voice message too large');
  const ext = out.mime.includes('mp4') ? 'm4a' : out.mime.includes('ogg') ? 'ogg' : 'webm';
  sendMedia('voice', out.blob, { dur: out.dur, name: `voice.${ext}`, mime: out.mime });
}

// ======================================================= transport
const getKey = (conv) => db.keyGet(S.me.isAdmin ? conv : S.me.username);

let slots = 2;
const waiters = [];
const acquire = () => (slots > 0 ? (slots--, Promise.resolve()) : new Promise((r) => waiters.push(r)));
const release = () => { const w = waiters.shift(); if (w) w(); else slots++; };

async function transmit(rec) {
  if (inflight.has(rec.id) || !getCreds()) return;
  inflight.add(rec.id);
  let held = false;
  const isMedia = rec.type === 'media';
  try {
    const key = await getKey(rec.conv);
    if (!key) { rec.status = 'failed'; await db.msgPut(rec); updateRow(rec); return; }
    if (isMedia && !rec.uploaded) {
      setProgress(rec, 0, 'queued');
      await acquire(); held = true;                       // at most 2 uploads at a time
      setProgress(rec, 0, 'encrypting');
      const blob = await db.blobGet(rec.id);
      if (!blob) throw Object.assign(new Error('lost'), { status: 400 });
      const packed = await encryptFile(key, blob, rec.id); // [ver][iv][ciphertext] raw bytes, no base64
      setProgress(rec, 0.02, 'uploading');
      await api.upload(rec.conv, rec.id, packed, (p) => setProgress(rec, Math.max(0.02, p * 0.97), 'uploading'));
      rec.uploaded = true; await db.msgPut(rec);
      release(); held = false;
    }
    if (isMedia) setProgress(rec, 0.98, 'sending');
    const payload = { t: rec.type, ts: rec.ts };
    if (isRoom(rec.conv)) payload.nick = (S.me.isAdmin ? S.me.displayName : S.nick) || '';
    if (rec.type === 'text') payload.text = rec.text;
    else if (rec.type === 'gif') Object.assign(payload, { kind: rec.kind, url: rec.url, thumb: rec.thumb, w: rec.w, h: rec.h, title: rec.title });
    else if (rec.type === 'loc') Object.assign(payload, { lat: rec.lat, lon: rec.lon, acc: rec.acc });
    else {
      Object.assign(payload, { kind: rec.kind, mime: rec.mime, name: rec.name, size: rec.size, w: rec.w, h: rec.h, dur: rec.dur });
      if (rec.grp) Object.assign(payload, { grp: rec.grp, gi: rec.gi, gn: rec.gn });
    }
    await api.send({ id: rec.id, conv: rec.conv, body: await encryptJson(key, payload, rec.id), media: isMedia });
    rec.status = 'sent'; rec.progress = 1; rec.phase = '';
    if (isMedia) Batch.done++;
    await db.msgPut(rec); updateRow(rec); updateSendBar();
  } catch (e) {
    if (e.status === 0) { if (isMedia) setProgress(rec, rec.progress || 0, 'offline'); return; } // offline: stays "sending", retried on reconnect
    rec.status = 'failed'; await db.msgPut(rec); updateRow(rec); updateSendBar();
    handleApiError(e);
  } finally { if (held) release(); inflight.delete(rec.id); }
}

async function sendCtrl(conv, payload) {
  const key = await getKey(conv);
  if (!key) return;
  const id = newId();
  const body = await encryptJson(key, { t: 'ctrl', ts: Date.now(), ...payload }, id);
  try { await api.send({ id, conv, body }); }
  catch (e) { if (e.status === 0) { const q = (await db.kvGet('ctrlq')) || []; q.push({ id, conv, body }); await db.kvSet('ctrlq', q); } else handleApiError(e); }
}

async function flushOutbox() {
  if (!S.me || !getCreds()) return;
  const q = (await db.kvGet('ctrlq')) || [];
  if (q.length) { await db.kvSet('ctrlq', []); for (const c of q) { try { await api.send(c); } catch (e) { if (e.status === 0) { const k = (await db.kvGet('ctrlq')) || []; k.push(c); await db.kvSet('ctrlq', k); } } } }
  const convs = S.me.isAdmin ? S.users.map((u) => u.username) : [S.me.username];
  for (const c of convs) for (const r of await db.msgsByConv(c, 40)) if (r.mine && r.status === 'sending') transmit(r);
}

// Receiving: pull -> decrypt -> store -> (media: download + decrypt) -> ack. Server copy is deleted on ack.
let pulling = false, again = false;
async function pullInbox() {
  if (!S.me || !getCreds()) return;
  if (pulling) { again = true; return; }
  pulling = true;
  try {
    do {
      again = false;
      // Conversations we can't decrypt yet are skipped (and stay on the server) so they can't block the queue.
      const skip = new Set(noKeyConvs);
      if (S.me.isAdmin) for (const u of S.users) if (!(await db.keyGet(u.username))) skip.add(u.username);
      const { messages } = await api.inbox([...skip]);
      const ok = [];
      for (const m of messages) if (await processIncoming(m)) ok.push(m.id);
      if (ok.length) await api.ack(ok);
      if (messages.length >= 50 && ok.length) again = true;
    } while (again);
  } catch (e) { handleApiError(e); }
  finally { pulling = false; }
}

// Current key first, then keys from before a password change.
async function keysFor(conv) {
  const name = S.me.isAdmin ? conv : S.me.username;
  const cur = await db.keyGet(name);
  const prev = (await db.keyGet(name + '~prev')) || [];
  return [cur, ...prev].filter(Boolean);
}
async function archiveKey(name) {
  const old = await db.keyGet(name);
  if (!old) return;
  const prev = (await db.keyGet(name + '~prev')) || [];
  prev.unshift(old);
  await db.keySet(name + '~prev', prev.slice(0, 5));
}
const cleanId = (x) => (typeof x === 'string' && /^[A-Za-z0-9_-]{8,48}$/.test(x) ? x : null);

async function processIncoming(m) {
  if (await db.msgGet(m.id)) return true;
  const keys = await keysFor(m.conv);
  if (!keys.length) { noKeyConvs.add(m.conv); renderSidebar(); return false; }
  let p, key;
  for (const k of keys) { try { p = await decryptJson(k, m.body, m.id); key = k; break; } catch {} }
  if (!p) {
    if (!S.me.isAdmin) { wrongPassword(); return false; }
    // Admin: the user probably changed their password. Keep the message on the server until the new one is entered.
    if (!noKeyConvs.has(m.conv)) toast(`Can't decrypt messages from ${m.conv}. Enter their new password.`, 6000);
    noKeyConvs.add(m.conv); renderSidebar();
    return false;
  }
  const peerRole = S.me.isAdmin ? 'u' : 'a';
  if (p.t === 'ctrl') {
    const r = await db.msgGet(p.id);
    if (r && r.conv === m.conv) {
      if (p.op === 'react') { r.liked_by = r.liked_by || {}; if (p.emoji) r.liked_by[peerRole] = String(p.emoji).slice(0, 8); else delete r.liked_by[peerRole]; await db.msgPut(r); if (V.conv === m.conv) updateRow(r); }
      else if (p.op === 'del' && !r.mine) { await db.msgDelete(p.id); await db.blobDel(p.id); if (V.conv === m.conv) removeRow(p.id); renderSidebar(); }
    }
    return true;
  }
  const rec = { id: m.id, conv: m.conv, mine: false, ts: Number(p.ts) || m.createdAt, type: p.t, liked_by: {} };
  if (isRoom(m.conv) && p.nick) rec.nick = String(p.nick).slice(0, 24);
  if (p.t === 'text') rec.text = String(p.text || '');
  else if (p.t === 'gif') Object.assign(rec, { kind: p.kind === 'sticker' ? 'sticker' : 'gif', url: String(p.url || ''), thumb: p.thumb, w: p.w, h: p.h, title: String(p.title || '').slice(0, 120) });
  else if (p.t === 'loc') {
    const lat = Number(p.lat), lon = Number(p.lon);
    if (Math.abs(lat) <= 90 && Math.abs(lon) <= 180) Object.assign(rec, { lat, lon, acc: Math.max(0, Math.round(Number(p.acc) || 0)) }); else rec.type = 'bad';
  } else if (p.t === 'media') {
    const kind = ['image', 'video', 'voice', 'file'].includes(p.kind) ? p.kind : 'file';
    Object.assign(rec, { kind, mime: String(p.mime || ''), name: String(p.name || '').slice(0, 120), size: Number(p.size) || 0, w: Number(p.w) || 0, h: Number(p.h) || 0, dur: Number(p.dur) || 0 });
    const g = cleanId(p.grp);
    if (g && (kind === 'image' || kind === 'video') && Number.isInteger(p.gi) && Number.isInteger(p.gn) && p.gn > 1 && p.gn <= 10 && p.gi >= 0 && p.gi < p.gn) Object.assign(rec, { grp: g, gi: p.gi, gn: p.gn });
    if (m.media) {
      try { await db.blobSet(rec.id, await decryptFile(key, await api.download(m.conv, m.id), m.id, rec.mime)); }
      catch (e) {
        if (e.status === 0) return false;                  // offline: retry later, don't ack
        if (e.status === 404) rec.expired = true;          // R2 object aged out (24 h lifecycle)
        else if (e.name === 'OperationError' || e.message === 'bad format') { if (!S.me.isAdmin) { wrongPassword(); return false; } rec.expired = true; }
        else return false;
      }
    } else rec.expired = true;
  } else rec.type = 'bad';
  await db.msgPut(rec);
  const open = V.conv === m.conv, seen = open && document.visibilityState === 'visible';
  if (open) { const near = V.msgsEl.scrollHeight - V.msgsEl.scrollTop - V.msgsEl.clientHeight < 160; addRow(rec, { animate: seen ? 'in' : null }); if (near || !seen) V.msgsEl.scrollTop = V.msgsEl.scrollHeight; }
  if (!seen) { S.unread[m.conv] = (S.unread[m.conv] || 0) + 1; db.kvSet('unread', S.unread); updateBadge(); }
  renderSidebar();
  return true;
}

// ======================================================= calls + direct transfer
const rtc = createRtc({
  send: (o) => { const ws = S.ws; if (ws && ws.readyState === 1) { ws.send(JSON.stringify(o)); return true; } return false; },
  keys: (conv) => keysFor(conv),
  micGain: () => S.settings.micBoost || 1,
  ice: () => api.rtcIce(),
  name: (conv) => { try { return profileOf(conv).displayName || conv; } catch { return conv; } },
  onFile: (f) => p2pFile(f),
  changed: () => { if (S.conv && headEl) renderHead(S.conv); },
});
async function p2pFile({ conv, id, name, mime, size, blob, mine }) {
  const kind = mime.startsWith('image/') ? 'image' : mime.startsWith('video/') ? 'video' : 'file';
  const rec = { id, conv, mine, ts: Date.now(), type: 'media', kind, mime, name, size, w: 0, h: 0, dur: 0, liked_by: {}, p2p: true, ...(mine ? { status: 'sent', progress: 1, uploaded: true } : {}) };
  await db.blobSet(id, blob);
  await db.msgPut(rec);
  const open = V.conv === conv, seen = open && document.visibilityState === 'visible';
  if (open) { addRow(rec, { animate: seen ? (mine ? 'out' : 'in') : null }); V.msgsEl.scrollTop = V.msgsEl.scrollHeight; }
  if (!mine && !seen) { S.unread[conv] = (S.unread[conv] || 0) + 1; db.kvSet('unread', S.unread); }
  renderSidebar();
}
function pickDirect() {
  if (!V.conv) return;
  if (isRoom(V.conv)) return toast('Direct transfer is not available in the guest room');
  const conv = V.conv;
  const input = h('input', { type: 'file', style: { display: 'none' } });
  input.addEventListener('change', () => { const f = input.files[0]; input.remove(); if (f) rtc.sendFile(conv, f); });
  document.body.append(input); input.click();
}

function connectWS() {
  if (S.ws || !getCreds() || !S.me) return;
  let ws, hb;
  try { ws = new WebSocket(api.wsUrl()); } catch { return; }
  S.ws = ws;
  ws.onopen = () => { pullInbox(); flushOutbox(); if (S.conv) rtc.peek(S.conv); hb = setInterval(() => { try { ws.send('ping'); } catch {} }, 25000); };
  ws.onmessage = (e) => {
    if (e.data === 'n') return pullInbox();
    if (typeof e.data === 'string' && e.data[0] === '{') {
      try { const m = JSON.parse(e.data); if (m.t === 'sig') rtc.onSignal(m); else if (m.t === 'presence') rtc.onPresence(m); } catch {}
    }
  };
  ws.onclose = () => { clearInterval(hb); rtc.reset(); if (S.ws === ws) S.ws = null; if (getCreds()) setTimeout(connectWS, 3000 + Math.random() * 3000); };
  ws.onerror = () => { try { ws.close(); } catch {} };
}

// ======================================================= retention
async function applyRetention() {
  const days = S.settings.retention;
  if (!days) return;
  const old = await db.allMsgIdsBefore(Date.now() - days * 86400000);
  for (const r of old) { await db.msgDelete(r.id); await db.blobDel(r.id); urls.delete(r.id); removeRow(r.id); }
  if (old.length) renderSidebar();
}

// ======================================================= push + mute
const urlB64 = (s) => { const p = '='.repeat((4 - (s.length % 4)) % 4); const b = (s + p).replace(/-/g, '+').replace(/_/g, '/'); return Uint8Array.from(atob(b), (c) => c.charCodeAt(0)); };
async function subscribePush() {
  if (!S.vapid || !('PushManager' in window)) return false;
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlB64(S.vapid) });
  await api.subscribe(sub.toJSON());
  return true;
}
async function enablePush() {
  if (!('Notification' in window)) { toast('Notifications are not supported here'); return false; }
  if (!S.vapid) { toast('Push is not configured on the server (VAPID keys)'); return false; }
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') { toast('Notifications blocked. Enable them in system settings.'); return false; }
  try { await subscribePush(); toast('Notifications enabled'); return true; } catch { toast('Could not subscribe to push'); return false; }
}
async function maybePromptNotifications() {
  if (!('Notification' in window) || Notification.permission !== 'default' || (isMobile && !standalone)) return;
  if (await db.kvGet('notifAsked')) return;
  const sh = openSheet('Stay in the loop', h('div', {},
    h('p', { class: 'muted' }, 'Get a notification when a new message arrives. Notifications never contain message content.'),
    h('button', { class: 'btn', style: { width: '100%', marginTop: '8px' }, onclick: async () => { await db.kvSet('notifAsked', true); sh.close(); enablePush(); } }, 'Enable notifications'),
    h('button', { class: 'btn ghost', style: { width: '100%', marginTop: '10px' }, onclick: async () => { await db.kvSet('notifAsked', true); sh.close(); } }, 'Not now')), { center: true });
}
async function loadMutes() {
  try { S.mutes = {}; (await api.mutes()).mutes.forEach((m) => (S.mutes[m.conv] = m.until)); if (S.conv) renderHead(S.conv); renderSidebar(); } catch {}
}
function openMuteSheet(conv) {
  const target = S.me.isAdmin ? conv : S.me.username;
  const set = async (ms, label) => {
    try { const r = await api.mute(target, ms); if (r.until) S.mutes[target] = r.until; else delete S.mutes[target]; toast(ms ? `Muted ${label}` : 'Unmuted'); renderHead(S.conv); renderSidebar(); sh.close(); } catch (e) { toast('Could not change mute'); }
  };
  const sh = openSheet('Mute notifications', h('div', { class: 'pill-row' },
    [['1 hour', 3600e3], ['5 hours', 5 * 3600e3], ['24 hours', 24 * 3600e3], ['Forever', -1]].map(([l, ms]) => h('button', { class: 'pill', onclick: () => set(ms, l) }, l)),
    muteText(conv) && h('button', { class: 'pill on', onclick: () => set(0) }, 'Unmute')), { center: true });
}

// ======================================================= admin dialogs
function openChatMenu(conv) {
  const p = profileOf(conv);
  const sh = openSheet(p.displayName || conv, h('div', {},
    h('button', { class: 'btn ghost', style: { width: '100%', marginBottom: '10px' }, onclick: () => { sh.close(); openExistingSheet(conv); } }, 'Enter their password (on this device)'),
    h('button', { class: 'btn ghost', style: { width: '100%', marginBottom: '10px' }, onclick: () => { sh.close(); openUserSheet(conv); } }, 'Reset password (changes it on the server)'),
    h('button', { class: 'btn ghost', style: { width: '100%', marginBottom: '10px' }, onclick: async () => { sh.close(); if (!confirm('Delete all cached messages for this chat on this device?')) return; for (const r of await db.msgsByConv(conv, 100000)) { await db.msgDelete(r.id); await db.blobDel(r.id); } renderChat(); renderSidebar(); } }, 'Clear local chat'),
    h('button', { class: 'btn danger', style: { width: '100%' }, onclick: async () => { sh.close(); if (!confirm(`Delete user "${conv}" and their pending messages? This cannot be undone.`)) return; try { await api.deleteUser(conv); closeChat(); await refreshUsers(); toast('User deleted'); } catch { toast('Could not delete'); } } }, 'Delete user')), { center: true });
}

function openUserSheet(resetFor) {
  const un = h('input', { class: 'input', placeholder: 'e.g. anna', autocapitalize: 'none', autocorrect: 'off', value: resetFor || '', disabled: !!resetFor });
  const dn = h('input', { class: 'input', placeholder: 'Display name (optional)' });
  const pw = h('input', { class: 'input', value: randomPassword(), autocapitalize: 'none', spellcheck: 'false' });
  const err = h('div', { class: 'err' }, '');
  const btn = h('button', { class: 'btn', style: { width: '100%' }, type: 'submit' }, resetFor ? 'Set new password' : 'Create user');
  const form = h('form', {
    onsubmit: async (e) => {
      e.preventDefault(); err.textContent = '';
      const u = normUser(un.value);
      if (!USER_RE.test(u)) return (err.textContent = '3–24 chars: a–z, 0–9, dot, dash, underscore.');
      if (pw.value.length < 6) return (err.textContent = 'Password needs at least 6 characters.');
      btn.disabled = true; btn.textContent = 'Deriving keys…';
      try {
        const { key, authToken } = await deriveKeys(u, pw.value, { extractable: true });
        const body = { username: u, authToken, displayName: dn.value.trim() || u };
        if (resetFor) await api.resetUser(body); else await api.createUser(body);
        if (resetFor) await archiveKey(u);
        await db.keySet(u, key); // kept extractable so the admin can export a backup; the password itself is not stored
        noKeyConvs.delete(u);
        await refreshUsers();
        sh.close(); showCreds(u, pw.value);
      } catch (ex) { err.textContent = ex.status === 409 ? 'That username already exists.' : 'Could not save. Check your connection.'; btn.disabled = false; btn.textContent = resetFor ? 'Set new password' : 'Create user'; }
    },
  },
    h('div', { class: 'field' }, h('label', {}, 'Username'), un),
    !resetFor && h('div', { class: 'field' }, h('label', {}, 'Display name'), dn),
    h('div', { class: 'field' }, h('label', {}, 'Password'), pw, h('button', { class: 'link', type: 'button', onclick: () => (pw.value = randomPassword()) }, 'Generate another')),
    h('p', { class: 'muted' }, 'The password is never stored. Only a hash lives on this device and the server keeps a hash of a different hash. Write it down to hand over.'),
    err, btn,
    !resetFor && h('button', { class: 'link', type: 'button', style: { marginTop: '12px' }, onclick: () => { sh.close(); openExistingSheet(); } }, 'Add an existing user to this device instead'));
  const sh = openSheet(resetFor ? 'Reset password' : 'New user', form, { center: true });
  (resetFor ? pw : un).focus();
}
function showCreds(u, p) {
  const text = `Intersect Messenger\nLink: ${location.origin}\nUsername: ${u}\nPassword: ${p}`;
  const sh = openSheet('Share with user', h('div', {},
    h('p', { class: 'muted' }, 'This is the only time the password is shown.'),
    h('div', { class: 'creds' }, text),
    h('button', { class: 'btn', style: { width: '100%', marginTop: '14px' }, onclick: () => navigator.clipboard.writeText(text).then(() => toast('Copied')) }, 'Copy'),
    h('button', { class: 'btn ghost', style: { width: '100%', marginTop: '10px' }, onclick: () => sh.close() }, 'Done')), { center: true });
}

// ======================================================= settings
const ACCENTS = ['#7b8cff', '#a66bff', '#ff6b9d', '#ff7a59', '#ffb020', '#2fd18f', '#22c3e6', '#4d9bff'];
const BGS = [['aurora', 'Aurora'], ['dots', 'Dots'], ['grid', 'Grid'], ['waves', 'Waves'], ['diamonds', 'Diamond'], ['stripes', 'Stripes'], ['solid', 'Solid'], ['image', 'Photo']];
const RETENTION = [[0, 'Forever'], [1, '1 day'], [7, '7 days'], [30, '30 days'], [90, '90 days'], [365, '1 year']];

function openSettings() {
  const body = h('div', {});
  const sh = openSheet('Settings', body);
  const render = () => {
    const s = S.settings;
    const nameIn = h('input', { class: 'input', value: S.me.displayName || '', placeholder: 'Display name' });
    const nickIn = h('input', { class: 'input', value: S.nick || '', placeholder: 'Nickname', maxlength: 24 });
    const av = h('div', { style: { position: 'relative', cursor: 'pointer' }, onclick: () => {
      const i = h('input', { type: 'file', accept: 'image/*', style: { display: 'none' } });
      i.onchange = async () => { try { const a = await makeAvatar(i.files[0]); await api.saveProfile({ avatar: a }); S.me.avatar = a; toast('Photo updated'); render(); S.me.isAdmin ? renderSidebar() : renderHead(S.conv); } catch { toast('Could not set photo'); } i.remove(); };
      document.body.append(i); i.click();
    } }, avatarEl(S.me, 72));
    body.replaceChildren(...[
      h('div', { class: 'sec' }, 'Profile'),
      isRoom(S.me.username) ? h('div', {},
        h('div', { class: 'muted' }, 'Shown next to your messages in the guest room'),
        h('div', { class: 'row-flex', style: { marginTop: '8px' } }, nickIn, h('button', { class: 'btn ghost', onclick: async () => { const n = nickIn.value.trim().slice(0, 24); if (n.length < 2) return toast('Nickname is too short'); S.nick = n; await db.kvSet('nick', n); toast('Saved'); } }, 'Save'))) : null,
      ...(isRoom(S.me.username) ? [] : [
      h('div', { class: 'row-flex' }, av, h('div', { style: { flex: 1 } }, nameIn, h('div', { class: 'muted', style: { marginTop: '6px' } }, 'Tap the photo to change it. Name and photo are visible to the other side.'))),
      h('div', { class: 'list-row' }, h('div', {}, h('div', { class: 'muted' }, 'Username (used to log in)'), h('div', { class: 'uname' }, S.me.username)),
        h('button', { class: 'btn ghost', onclick: () => navigator.clipboard.writeText(S.me.username).then(() => toast('Copied')).catch(() => {}) }, 'Copy')),
      h('button', { class: 'btn ghost', style: { marginTop: '10px' }, onclick: async () => { try { await api.saveProfile({ displayName: nameIn.value }); S.me.displayName = nameIn.value.trim() || S.me.username; toast('Saved'); S.me.isAdmin ? renderSidebar() : renderHead(S.conv); } catch { toast('Could not save'); } } }, 'Save name')
      ]),

      h('div', { class: 'sec' }, 'Appearance'),
      h('div', { class: 'seg' }, [['auto', 'Auto'], ['light', 'Light'], ['dark', 'Dark']].map(([v, l]) => h('button', { class: s.theme === v ? 'on' : '', onclick: async () => { s.theme = v; await saveSettings(); render(); } }, l))),
      h('div', { class: 'list-row' }, h('div', {}, h('div', { style: { fontWeight: 600 } }, 'Glass effects'), h('div', { class: 'muted' }, 'Blur and transparency. Looks nicer, but is heavy on some phones.')),
        h('button', { class: 'switch' + (s.glass ? ' on' : ''), role: 'switch', 'aria-checked': String(!!s.glass), onclick: async () => { s.glass = !s.glass; await saveSettings(); render(); } }, h('i', {}))),
      h('div', { class: 'sec' }, 'Accent color'),
      h('div', { class: 'swatches' }, ACCENTS.map((c) => h('button', { class: 'sw' + (s.accent === c ? ' on' : ''), style: { background: c }, 'aria-label': c, onclick: async () => { s.accent = c; await saveSettings(); render(); } })),
        h('input', { class: 'sw-color', type: 'color', value: s.accent, 'aria-label': 'Custom color', oninput: (e) => { s.accent = e.target.value; applySettings(); }, onchange: async () => { await saveSettings(); render(); } })),
      h('div', { class: 'sec' }, 'Background'),
      h('div', { class: 'bgs' }, BGS.map(([v, l]) => h('button', { class: s.bg === v ? 'on' : '', onclick: async () => {
        if (v === 'image') {
          const i = h('input', { type: 'file', accept: 'image/*', style: { display: 'none' } });
          i.onchange = async () => { const f = i.files[0]; if (!f) return; const { blob } = await compressImage(f, 1920, 0.8).catch(() => ({ blob: f })); await db.blobSet('bg:custom', blob); urls.delete('bg:custom'); s.bg = 'image'; await saveSettings(); render(); i.remove(); };
          document.body.append(i); i.click(); return;
        }
        s.bg = v; await saveSettings(); render();
      } }, h('div', { class: 'thumb' }, v === 'solid' ? h('div', { class: 'pat thumb', style: { background: s.bgColor } }) : h('div', { class: 'pat thumb', 'data-p': v === 'image' ? 'none' : v, style: v === 'aurora' ? { background: `linear-gradient(135deg, rgba(${hexToRgb(s.accent)},.7), rgba(190,90,255,.6), rgba(40,200,220,.5))` } : v === 'image' ? { background: 'linear-gradient(135deg,#556,#889)' } : {} })), h('span', {}, l)))),
      s.bg === 'solid' && h('div', { class: 'row-flex', style: { marginTop: '10px' } }, h('span', { class: 'muted' }, 'Background color'), h('input', { class: 'sw-color', type: 'color', value: s.bgColor, oninput: (e) => { s.bgColor = e.target.value; applySettings(); }, onchange: saveSettings })),

      h('div', { class: 'sec' }, 'Notifications'),
      h('div', { class: 'list-row' }, h('div', {}, h('div', { style: { fontWeight: 600 } }, 'Push notifications'), h('div', { class: 'muted' }, ('Notification' in window ? Notification.permission : 'unsupported'))), h('button', { class: 'btn ghost', onclick: async () => { await enablePush(); render(); } }, 'Enable')),
      h('div', { class: 'list-row' }, h('div', { style: { fontWeight: 600 } }, S.me.isAdmin ? 'Mute everything' : 'Mute'), h('button', { class: 'btn ghost', onclick: () => { if (S.me.isAdmin) openMuteAll(); else openMuteSheet(S.me.username); } }, 'Options')),

      h('div', { class: 'list-row' }, h('div', {}, h('div', { style: { fontWeight: 600 } }, 'Test notification'), h('div', { class: 'muted' }, 'Delayed test: tap, then close the app completely.')),
        h('div', { class: 'row-flex' }, h('button', { class: 'btn ghost', onclick: () => runPushTest(0) }, 'Now'), h('button', { class: 'btn ghost', onclick: () => runPushTest(15) }, 'In 15 s'))),
      isAndroid && h('p', { class: 'muted' }, 'Android: if nothing arrives after swiping the app away, open system Settings → Apps → Intersect → Battery and choose Unrestricted, and make sure notifications are allowed for Chrome/the installed app.'),

      h('div', { class: 'sec' }, 'Privacy'),
      h('div', { class: 'list-row' }, h('div', {}, h('div', { style: { fontWeight: 600 } }, 'Private keyboard'), h('div', { class: 'muted' }, 'Built-in on-screen keyboard. The system keyboard never sees what you type.')),
        h('button', { class: 'switch' + (s.vkb ? ' on' : ''), role: 'switch', 'aria-checked': String(!!s.vkb), onclick: async () => { s.vkb = !s.vkb; s.vkbSet = true; await saveSettings(); render(); } }, h('i', {}))),
      s.vkb && h('div', { class: 'list-row' }, h('div', {}, h('div', { style: { fontWeight: 600 } }, 'Shuffle keys'), h('div', { class: 'muted' }, 'Random letter layout each time it opens.')),
        h('button', { class: 'switch' + (s.vkbShuffle ? ' on' : ''), role: 'switch', 'aria-checked': String(!!s.vkbShuffle), onclick: async () => { s.vkbShuffle = !s.vkbShuffle; await saveSettings(); render(); } }, h('i', {}))),

      s.vkb && h('div', {}, h('div', { class: 'muted', style: { margin: '6px 0' } }, 'Keyboard layout'),
        h('div', { class: 'pill-row' }, [['us', 'English (US)'], ['sr', 'Srpski (latinica)'], ['cy', 'Српски (ћирилица)']].map(([v, l]) => h('button', { class: 'pill' + (s.vkbLayout === v ? ' on' : ''), onclick: async () => { s.vkbLayout = v; await saveSettings(); render(); } }, l)))),

      h('div', { class: 'sec' }, 'Microphone'),
      h('div', { class: 'muted' }, 'Boost for voice messages and calls: ' + Math.round((s.micBoost || 1) * 100) + '%'),
      h('input', { type: 'range', class: 'range', min: 1, max: 4, step: 0.25, value: s.micBoost || 1, 'aria-label': 'Microphone boost',
        oninput: (e) => { e.target.previousSibling.textContent = 'Boost for voice messages and calls: ' + Math.round(e.target.value * 100) + '%'; },
        onchange: async (e) => { s.micBoost = Number(e.target.value); await saveSettings(); } }),
      h('p', { class: 'muted' }, 'Applies to the next call or recording. Very high values can distort loud voices.'),

      S.me.isAdmin && h('div', { class: 'sec' }, 'Guest room'),
      S.me.isAdmin && h('div', { class: 'list-row' }, h('div', {}, h('div', { style: { fontWeight: 600 } }, 'Allow guests'), h('div', { class: 'muted' }, 'Adds a "Log in as guest" room. All guests share one chat in your list. The room password is public.')),
        h('button', { class: 'switch' + (S.users.some((u) => u.username === GUEST_USER) ? ' on' : ''), role: 'switch', onclick: async () => { const on = !S.users.some((u) => u.username === GUEST_USER); try { await setGuestRoom(on); toast(on ? 'Guest room is open' : 'Guest room closed'); } catch { toast('Could not change that'); } render(); } }, h('i', {}))),

      S.me.isAdmin && h('div', { class: 'sec' }, 'Backup & other devices'),
      S.me.isAdmin && h('p', { class: 'muted' }, 'To use another device (e.g. your PC), log in with your admin account there, then import this backup or add users one by one.'),
      S.me.isAdmin && h('div', { class: 'row-flex' }, h('button', { class: 'btn ghost', style: { flex: 1 }, onclick: openExport }, 'Export users'), h('button', { class: 'btn ghost', style: { flex: 1 }, onclick: openImport }, 'Import users'), h('button', { class: 'btn ghost', style: { flex: 1 }, onclick: () => openExistingSheet() }, 'Add existing')),

      h('div', { class: 'sec' }, 'Storage'),
      h('div', { class: 'muted', style: { marginBottom: '8px' } }, 'Keep messages on this device for…'),
      h('div', { class: 'pill-row' }, RETENTION.map(([d, l]) => h('button', { class: 'pill' + (s.retention === d ? ' on' : ''), onclick: async () => { s.retention = d; await saveSettings(); applyRetention(); render(); } }, l))),
      h('p', { class: 'muted' }, 'Photos max 2.5 MB · videos 35 MB · files 10 MB. Media is removed from the server as soon as it is delivered (or after 24 h).'),

      h('div', { class: 'sec' }, 'Account'),
      !S.me.isAdmin && !isRoom(S.me.username) && h('button', { class: 'btn ghost', style: { width: '100%', marginBottom: '10px' }, onclick: openChangePassword }, 'Change password'),
      h('button', { class: 'btn danger', style: { width: '100%' }, onclick: () => { sh.close(); logout(); } }, 'Log out')].filter(Boolean));
  };
  render();
}
function openMuteAll() {
  const set = async (ms) => { try { const r = await api.mute('*', ms); if (r.until) S.mutes['*'] = r.until; else delete S.mutes['*']; toast(ms ? 'Muted all chats' : 'Unmuted'); s2.close(); } catch { toast('Failed'); } };
  const s2 = openSheet('Mute all chats', h('div', { class: 'pill-row' }, [['1 hour', 3600e3], ['5 hours', 5 * 3600e3], ['24 hours', 24 * 3600e3], ['Forever', -1], ['Unmute', 0]].map(([l, ms]) => h('button', { class: 'pill', onclick: () => set(ms) }, l))), { center: true });
}

async function ensureGuestKey() {
  if (!S.me.isAdmin || !S.users.some((u) => u.username === GUEST_USER) || (await db.keyGet(GUEST_USER))) return;
  await db.keySet(GUEST_USER, (await deriveKeys(GUEST_USER, GUEST_PW, { extractable: true })).key);
  renderSidebar();
}
async function setGuestRoom(on) {
  if (on) {
    const { key, authToken } = await deriveKeys(GUEST_USER, GUEST_PW, { extractable: true });
    await api.createUser({ username: GUEST_USER, authToken, displayName: 'Guest room' });
    await db.keySet(GUEST_USER, key);
  } else await api.deleteUser(GUEST_USER);
  await refreshUsers();
}

// ======================================================= admin: existing users, backup, password change
function hintLocked() {
  Promise.all(S.users.map((u) => db.keyGet(u.username))).then((ks) => {
    const miss = ks.filter((k) => !k).length;
    if (miss) toast(`${miss} user${miss > 1 ? 's need' : ' needs'} a password on this device. Tap them, or use Settings → Backup → Import.`, 6000);
  });
}

// Add a user that already exists on the server to THIS device only (nothing is created or changed on the server).
function openExistingSheet(prefill) {
  const un = h('input', { class: 'input', placeholder: 'username', autocapitalize: 'none', autocorrect: 'off', value: prefill || '' });
  const pw = h('input', { class: 'input', type: 'password', placeholder: "Their current password", autocomplete: 'off' });
  const err = h('div', { class: 'err' }, '');
  const btn = h('button', { class: 'btn', style: { width: '100%' }, type: 'submit' }, 'Add to this device');
  const sh = openSheet('Add existing user', h('form', {
    onsubmit: async (e) => {
      e.preventDefault(); err.textContent = '';
      const u = normUser(un.value);
      if (!USER_RE.test(u)) return (err.textContent = 'Enter a valid username.');
      if (!pw.value) return (err.textContent = 'Enter the password.');
      btn.disabled = true; btn.textContent = 'Checking…';
      try {
        const { key, authToken } = await deriveKeys(u, pw.value, { extractable: true });
        await api.verifyUser({ username: u, authToken });
        const cur = await db.keyGet(u);
        if (cur) await archiveKey(u);
        await db.keySet(u, key);
        noKeyConvs.delete(u);
        await refreshUsers();
        sh.close(); toast(`${u} added to this device`);
        pullInbox();
        if (S.conv === u) renderChat();
      } catch (ex) {
        err.textContent = ex.status === 404 ? 'No such user on the server.' : ex.status === 401 ? 'Wrong password.' : 'Could not check. Connection?';
        btn.disabled = false; btn.textContent = 'Add to this device'; pw.value = ''; pw.focus();
      }
    },
  },
    h('p', { class: 'muted' }, 'Use this on a new device (e.g. your PC) or after a user changed their password. The server is only asked to confirm the password; nothing is created or changed there.'),
    h('div', { class: 'field' }, h('label', {}, 'Username'), un),
    h('div', { class: 'field' }, h('label', {}, 'Password'), pw),
    err, btn,
    h('button', { class: 'link', type: 'button', style: { marginTop: '12px' }, onclick: () => { sh.close(); openImport(); } }, 'Import many from a backup file')), { center: true });
  (prefill ? pw : un).focus();
}

function download(name, text) {
  const a = h('a', { href: URL.createObjectURL(new Blob([text], { type: 'application/json' })), download: name });
  document.body.append(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

async function openExport() {
  const names = S.users.map((u) => u.username);
  const keys = [];
  for (const u of names) {
    const k = await db.keyGet(u);
    if (!k) continue;
    try { keys.push({ u, k: await exportKeyB64(k), p: (await db.keyGet(u + '~prev') || []).length ? await Promise.all((await db.keyGet(u + '~prev')).map(exportKeyB64).map((x) => x.catch(() => null))) : [] }); } catch {}
  }
  if (!keys.length) return toast('Nothing to export yet.');
  const p1 = h('input', { class: 'input', type: 'password', placeholder: 'Backup passphrase', autocomplete: 'new-password' });
  const p2 = h('input', { class: 'input', type: 'password', placeholder: 'Repeat passphrase', autocomplete: 'new-password' });
  const err = h('div', { class: 'err' }, '');
  const btn = h('button', { class: 'btn', style: { width: '100%' }, type: 'submit' }, 'Export');
  const sh = openSheet('Export user list', h('form', {
    onsubmit: async (e) => {
      e.preventDefault(); err.textContent = '';
      if (p1.value.length < 8) return (err.textContent = 'Passphrase needs at least 8 characters.');
      if (p1.value !== p2.value) return (err.textContent = "Passphrases don't match.");
      btn.disabled = true; btn.textContent = 'Encrypting…';
      try {
        const txt = await lockBlob({ v: 1, users: keys.map((x) => ({ ...x, p: (x.p || []).filter(Boolean) })) }, p1.value);
        download(`intersect-users-${new Date().toISOString().slice(0, 10)}.json`, txt);
        sh.close(); toast(`Exported ${keys.length} user${keys.length > 1 ? 's' : ''}`);
      } catch { err.textContent = 'Export failed.'; btn.disabled = false; btn.textContent = 'Export'; }
    },
  },
    h('p', { class: 'muted' }, `${keys.length} user${keys.length > 1 ? 's' : ''}. Passwords are not stored anywhere, so the file contains the derived encryption keys, locked with your passphrase (PBKDF2 + AES-GCM). Keep the file and passphrase private: together they can read your chats.`),
    h('div', { class: 'field' }, p1), h('div', { class: 'field' }, p2), err, btn), { center: true });
  p1.focus();
}

function openImport() {
  const file = h('input', { class: 'input', type: 'file', accept: '.json,application/json' });
  const pp = h('input', { class: 'input', type: 'password', placeholder: 'Backup passphrase', autocomplete: 'off' });
  const err = h('div', { class: 'err' }, '');
  const btn = h('button', { class: 'btn', style: { width: '100%' }, type: 'submit' }, 'Import');
  const sh = openSheet('Import user list', h('form', {
    onsubmit: async (e) => {
      e.preventDefault(); err.textContent = '';
      if (!file.files[0]) return (err.textContent = 'Choose the backup file.');
      btn.disabled = true; btn.textContent = 'Decrypting…';
      try {
        const data = await unlockBlob(await file.files[0].text(), pp.value);
        if (!data || !Array.isArray(data.users)) throw new Error('format');
        let n = 0;
        for (const x of data.users) {
          const u = normUser(x.u);
          if (!USER_RE.test(u) || typeof x.k !== 'string') continue;
          await db.keySet(u, await importKeyB64(x.k));
          const prev = [];
          for (const k of x.p || []) { try { prev.push(await importKeyB64(k)); } catch {} }
          if (prev.length) await db.keySet(u + '~prev', prev.slice(0, 5));
          noKeyConvs.delete(u); n++;
        }
        sh.close(); toast(`Imported ${n} user${n === 1 ? '' : 's'}`);
        await refreshUsers(); pullInbox(); if (S.conv) renderChat();
      } catch (ex) { err.textContent = ex.name === 'OperationError' ? 'Wrong passphrase.' : 'Not a valid backup file.'; btn.disabled = false; btn.textContent = 'Import'; }
    },
  },
    h('p', { class: 'muted' }, 'Users must already exist on the server. This only restores keys on this device; nothing is written to the server. Old chat history stays on the device it was received on.'),
    h('div', { class: 'field' }, h('label', {}, 'Backup file'), file), h('div', { class: 'field' }, h('label', {}, 'Passphrase'), pp), err, btn), { center: true });
}

function openChangePassword() {
  const cur = h('input', { class: 'input', type: 'password', placeholder: 'Current password', autocomplete: 'current-password' });
  const n1 = h('input', { class: 'input', type: 'password', placeholder: 'New password (min 6)', autocomplete: 'new-password' });
  const n2 = h('input', { class: 'input', type: 'password', placeholder: 'Repeat new password', autocomplete: 'new-password' });
  const err = h('div', { class: 'err' }, '');
  const btn = h('button', { class: 'btn', style: { width: '100%' }, type: 'submit' }, 'Change password');
  const sh = openSheet('Change password', h('form', {
    onsubmit: async (e) => {
      e.preventDefault(); err.textContent = '';
      const un = S.me.username;
      if (n1.value.length < 6) return (err.textContent = 'New password needs at least 6 characters.');
      if (n1.value !== n2.value) return (err.textContent = "New passwords don't match.");
      btn.disabled = true; btn.textContent = 'Working…';
      try {
        const old = await deriveKeys(un, cur.value);
        if (old.authToken !== getCreds().authToken) { err.textContent = 'Current password is wrong.'; btn.disabled = false; btn.textContent = 'Change password'; return; }
        const nw = await deriveKeys(un, n1.value);
        await api.changePassword(nw.authToken);
        await archiveKey(un);                  // messages already on the device / in flight use the old key
        await db.keySet(un, nw.key);
        setCreds({ username: un, authToken: nw.authToken });
        await db.kvSet('session', { username: un, authToken: nw.authToken });
        try { S.ws && S.ws.close(); } catch {}
        sh.close(); toast('Password changed. Tell the admin the new one.', 5000);
      } catch { err.textContent = 'Could not change password. Connection?'; btn.disabled = false; btn.textContent = 'Change password'; }
    },
  },
    h('p', { class: 'muted' }, "This changes the key used to encrypt and decrypt your messages. The admin must enter your new password on their device (Chat → ⋯ → Enter their password) to read new messages. Anything the admin sends before that can't be read by them."),
    h('div', { class: 'field' }, cur), h('div', { class: 'field' }, n1), h('div', { class: 'field' }, n2), err, btn), { center: true });
  cur.focus();
}

async function runPushTest(delay) {
  try {
    const r = await api.pushTest(delay);
    if (r.scheduled) return toast(`Close the app now. A test notification arrives in ${r.scheduled} s.`, 6000);
    if (!r.subscriptions) return toast('This device has no push subscription yet. Tap Enable first.', 6000);
    const ok = r.results.filter((x) => x.status >= 200 && x.status < 300).length;
    toast(ok ? `Sent to ${ok} of ${r.results.length} subscription(s).` : `Push service refused: ${r.results.map((x) => x.status + ' ' + (x.text || '')).join(', ').slice(0, 140)}`, 7000);
  } catch { toast('Test failed. Connection?'); }
}

init();
