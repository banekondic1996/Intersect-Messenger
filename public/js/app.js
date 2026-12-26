// Intersect Messenger: main application logic.
import { h, $, toast, openSheet, ic, EMOJI, QUICK_REACTIONS, fmtTime, fmtDay, fmtDur, linkify, hexToRgb } from './ui.js';
import * as db from './db.js';
import * as cy from './cycle.js';
import * as lock from './lock.js';
import { api, setCreds, getCreds, setDevice, getDevice, checkPassword, setBase, getBase } from './api.js';
import { native, nat } from './native.js';
import { deriveKeys, normUser, randomPassword, newId, encryptJson, decryptJson, encryptFile, decryptFile, exportKeyB64, importKeyB64, lockBlob, unlockBlob } from './crypto.js';
import { LIMITS, fmtSize, compressImage, makeAvatar, videoMeta, VoiceRecorder, klipyPick, isKlipyUrl, renderTextImage, getPosition, osmTile } from './media.js';
import { applyVkb, resetKeyboardFocus, keyboardOpen, hideKeyboard } from './vkb.js';
import { createMatrix } from './matrix.js';
import { createRtc } from './rtc.js';
import { editImage, editorActive, editorCancel } from './storyedit.js';

const ua = navigator.userAgent;
const isIOS = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isAndroid = /Android/.test(ua);
const isMobile = isIOS || isAndroid;
const standalone = native || matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
if (isIOS && standalone) document.body.classList.add('ios-pwa');
const isTouch = matchMedia('(pointer: coarse)').matches;
const USER_RE = /^[a-z0-9][a-z0-9_.-]{2,23}$/;
// Guest room: a shared account with a publicly known password. Anyone can join; everything lands in one chat in the admin's list.
const GUEST_USER = 'guest', GUEST_PW = 'intersect-guest-room-public';
const isRoom = (c) => c === GUEST_USER;
const root = $('#root');

// glass: blur/transparency is OFF by default (heavy on many phones). vkb: private on-screen keyboard.
const DEFAULTS = { theme: 'auto', accent: '#7b8cff', bg: 'aurora', bgColor: '#05060a', retention: 0, glass: false, vkb: isMobile, vkbLayout: 'us', micBoost: 1.7, micPitch: 0, vkbGap: 6 };
const S = { nick: '', settings: { ...DEFAULTS }, me: null, peer: null, users: [], conv: null, unread: {}, mutes: {}, ws: null, vapid: null, klipy: false };
const V = { conv: null, lastRec: null, msgsEl: null, count: 0, recs: new Map() }; // current chat view; recs: id -> rec
const inflight = new Set();
const cancelled = new Set(); // messages deleted for everyone while they were still uploading
let tombs = null;
const tombLoad = async () => tombs || (tombs = new Set((await db.kvGet('tombs')) || []));
const tombHas = async (k) => (await tombLoad()).has(k);
async function tombAdd(k) { const t = await tombLoad(); t.add(k); const arr = [...t].slice(-500); tombs = new Set(arr); await db.kvSet('tombs', arr); }
const urls = new Map();
const noKeyConvs = new Set(); // convs we hold messages for but can't decrypt (yet)
let deferredInstall = null;
let textAsImage = false;

// ======================================================= settings / theme
const pitchLabel = (v) => { v = Number(v) || 0; return 'Microphone pitch: ' + (v > 0 ? '+' : '') + v.toFixed(2) + (Math.abs(v) < 0.02 ? ' (off)' : ` (≈ ${v > 0 ? '+' : ''}${(12 * Math.log2(1 + v)).toFixed(1)} semitones)`); };
// colour pickers fire continuously while dragging; apply at most once per second (and once more when it settles)
let slowT = 0, slowLast = 0;
function slowApply() {
  const now = Date.now(), wait = 1000 - (now - slowLast);
  if (wait <= 0) { slowLast = now; applySettings(); return; }
  clearTimeout(slowT); slowT = setTimeout(() => { slowLast = Date.now(); applySettings(); }, wait);
}
function applySettings() {
  const s = S.settings;
  const de = document.documentElement;
  de.dataset.theme = s.theme;
  const z = Math.min(2.5, Math.max(.5, Number(s.uiScale) || 1));
  if (z === 1) { de.removeAttribute('data-zoom'); de.style.removeProperty('--ui-zoom'); } else { de.dataset.zoom = '1'; de.style.setProperty('--ui-zoom', String(z)); }
  de.style.setProperty('--accent', s.accent);
  de.style.setProperty('--accent-rgb', hexToRgb(s.accent));
  de.style.setProperty('--bg-custom', s.bgColor);
  document.body.dataset.bg = s.bg;
  document.body.dataset.glass = s.glass ? '1' : '0';
  applyVkb(s);
  de.style.setProperty('--vkb-gap', (Number(s.vkbGap) || 0) + 'px');
  $('#bg .pat').dataset.p = s.bg;
  const dark = s.theme === 'dark' || (s.theme === 'auto' && !matchMedia('(prefers-color-scheme: light)').matches);
  $('meta[name=theme-color]').content = s.bg === 'solid' ? s.bgColor : dark ? '#05060a' : '#eaeefa';
  if (s.bg === 'image') urlFor('bg:custom').then((u) => u && de.style.setProperty('--bg-image', `url(${u})`));
}
async function saveSettings() { await db.kvSet('settings', S.settings); applySettings(); syncP2pItem(); }

// ======================================================= boot
async function init() {
  S.settings = { ...DEFAULTS, ...((await db.kvGet('settings')) || {}) };
  if (!S.settings.mbv2) { S.settings.micBoost = 1.7; S.settings.mbv2 = 1; db.kvSet('settings', S.settings); } // new default: 170%
  if (!S.settings.vkbSet) S.settings.vkb = isMobile; // private keyboard is on by default on phones until the user chooses otherwise
  applySettings();
  let dev = await db.kvGet('deviceId'); // identifies this browser/phone so admin messages reach every admin device
  if (!dev) { dev = newId(); await db.kvSet('deviceId', dev); }
  setDevice(dev);
  if (!native && 'serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
  window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); deferredInstall = e; });
  if (window.visualViewport) {
    const vv = window.visualViewport;
    const fit = () => { document.documentElement.style.setProperty('--vvh', vv.height + 'px'); window.scrollTo(0, 0); };
    vv.addEventListener('resize', fit); fit();
  }
  const settle = () => resetKeyboardFocus();
  window.addEventListener('pagehide', () => lockNow());
  window.addEventListener('pageshow', settle); window.addEventListener('focus', settle);
  let hiddenAt = Date.now();
  setInterval(() => { if (S.me && S.settings.cycleShare && document.visibilityState === 'visible') syncCycleName(); }, 1800000);   // new day, new emoji
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') { settle(); if (!S.locked) nat.uncover(); }
    if (document.visibilityState === 'hidden') { hiddenAt = Date.now(); lockNow(); }
    if (document.visibilityState === 'visible' && S.me && S.settings.cycleShare && Date.now() - (window.__cyAt || 0) > 1800000) { window.__cyAt = Date.now(); syncCycleName(); }
    if (document.visibilityState === 'visible' && S.me && S.me.matrixOnly) flushOutbox();
    if (document.visibilityState === 'visible' && getCreds()) { if (Date.now() - hiddenAt > 20000 && S.ws && !document.querySelector('.call')) { const old = S.ws; S.ws = null; try { old.close(); } catch {} } connectWS(); pullInbox(); flushOutbox(); if (S.conv) markRead(S.conv); if (Date.now() - lastProfiles > 300000) { lastProfiles = Date.now(); refreshProfiles(); } }
  });
  window.addEventListener('online', () => { connectWS(); pullInbox(); flushOutbox(); });
  setInterval(() => { if (S.me && S.me.matrixOnly) flushOutbox(); }, 20000); // retry Matrix messages that were queued while offline
  // Request budget: the live socket tells us when something new arrived, so polling is only a safety net (5 min while the
  // socket is up, 30 s only while it is down). Presence arrives by push, so no periodic peeks.
  setInterval(() => { if (getCreds() && document.visibilityState === 'visible') { const live = S.ws && S.ws.readyState === 1; if (!live || Date.now() - lastPull > 300000) pullInbox(); } }, 30000);

  // every password box gets a show/hide eye
  const eyeify = () => document.querySelectorAll('input[type=password]:not([data-eye])').forEach((inp) => {
    inp.dataset.eye = '1';
    const wrap = h('div', { class: 'pw-wrap' });
    inp.replaceWith(wrap);
    const b = h('button', { type: 'button', class: 'pw-eye', tabindex: '-1', 'aria-label': 'Show password', html: ic.eye, onpointerdown: (e) => e.preventDefault(), onclick: () => { const show = inp.type === 'password'; inp.type = show ? 'text' : 'password'; b.innerHTML = show ? ic.eyeOff : ic.eye; b.setAttribute('aria-label', show ? 'Hide password' : 'Show password'); } });
    wrap.append(inp, b);
  });
  new MutationObserver(eyeify).observe(document.body, { childList: true, subtree: true });
  if (isMobile && !standalone) return showInstallGate();
  resume();
}
const ssoToken = (u) => { try { return new URL(u).searchParams.get('loginToken') || ''; } catch { return ''; } };
async function finishSso(token) {
  let p = null; try { p = JSON.parse(localStorage.getItem('mx_sso') || 'null'); } catch {}
  try { localStorage.removeItem('mx_sso'); } catch {}
  if (!p || !token || Date.now() - p.t > 3600000) return false;
  try {
    await mx.loginToken(p.hs, token);
    document.querySelectorAll('.sheet-wrap').forEach((n) => n.remove());
    if (p.standalone) await startMatrixOnly(); else { await mxStart(); renderSidebar(); toast('Matrix connected'); }
    return true;
  } catch (ex) { toast('Single sign-on failed' + (ex && ex.message ? ': ' + ex.message : ''), 5000); return false; }
}
if (native) nat.onSso((u) => { const t = ssoToken(u || ''); if (t) finishSso(t); });
async function resume() {
  if (await lock.getCfg()) { lockOn = true; nat.privacy(true); S.locked = true; lockSeal = Promise.resolve(); await unlockScreen(); }
  // Matrix single sign-on: the homeserver sent us back with ?loginToken=… (website) or through intersect-messenger://sso (Android app)
  { const lt = new URLSearchParams(location.search).get('loginToken');
    if (lt) { history.replaceState(null, '', location.pathname); if (await finishSso(lt)) return; }
    if (native) { const pu = await nat.pendingSso(); const t = pu && ssoToken(pu); if (t && (await finishSso(t))) return; } }
  const session = await db.kvGet('session');
  if (session) { setCreds(session); startApp(); }
  else if ((await db.kvGet('mxOnly')) && (await mx.init())) startMatrixOnly();
  else if (native && !getBase()) showChooser();
  else showLogin();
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
    h('a', { class: 'link', href: '#', onclick: (e) => { e.preventDefault(); resume(); } }, 'Continue in browser'));
  root.replaceChildren(h('div', { class: 'center-screen' }, card));
}

// ======================================================= accounts list
// Only names are remembered here (no passwords, no tokens): choosing an account always asks for its password again.
const ACC_KEY = 'intersect_accounts';
const accList = () => { try { return JSON.parse(localStorage.getItem(ACC_KEY) || '[]'); } catch { return []; } };
const accStore = (l) => { try { localStorage.setItem(ACC_KEY, JSON.stringify(l)); } catch {} };
const accSame = (a, b) => a.kind === b.kind && a.name === b.name && (a.server || '') === (b.server || '');
// "Remember passwords" (Accounts sheet, on by default): the password stays on this device so switching accounts is one tap
const PW_KEY = 'intersect_accpw', PWON_KEY = 'intersect_rememberpw';
const pwOn = () => { try { return localStorage.getItem(PWON_KEY) !== '0'; } catch { return true; } };
const pwKey = (a) => [a.kind, a.name, a.server || ''].join('|');
const pwAll = () => { try { return JSON.parse(localStorage.getItem(PW_KEY) || '{}'); } catch { return {}; } };
const pwStore = (o) => { try { localStorage.setItem(PW_KEY, JSON.stringify(o)); } catch {} };
function rememberPw(kind, name, server, pw) { if (!pwOn() || !pw) return; const o = pwAll(); o[pwKey({ kind, name, server })] = pw; pwStore(o); }
function forgetPw(a) { const o = pwAll(); delete o[pwKey(a)]; pwStore(o); }
function rememberAccount(kind, name, server, display, avatar) {
  const a = { kind, name, server: server || '', display: display || name, avatar: typeof avatar === 'string' && avatar.startsWith('data:') && avatar.length < 40000 ? avatar : '' };
  accStore([a, ...accList().filter((x) => !accSame(x, a))].slice(0, 12));
}
let loginPrefill = null;
function openAccounts() {
  const list = accList();
  const cur = S.me ? (S.me.matrixOnly ? { kind: 'matrix', name: (mx.account() || {}).userId } : { kind: 'intersect', name: S.me.username }) : null;
  const body = h('div', {});
  const draw = () => {
    body.replaceChildren(...accList().map((a) => {
      const isCur = cur && a.kind === cur.kind && a.name === cur.name;
      const row = h('div', { class: 'list-row acc-row', style: { cursor: 'pointer' }, onclick: () => { if (row._lp) return; sh.close(); if (!isCur) switchTo(a); } },
        avatarEl({ displayName: a.display || a.name, avatar: a.avatar }, 40),
        h('div', { style: { flex: 1, minWidth: 0, marginLeft: '10px' } }, h('div', { style: { fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis' } }, a.display || a.name),
          h('div', { class: 'muted', style: { fontSize: '12px', overflow: 'hidden', textOverflow: 'ellipsis' } }, (a.kind === 'matrix' ? 'Matrix · ' : 'Intersect · ') + (a.kind === 'matrix' ? a.name : a.name + (a.server ? ' · ' + a.server.replace(/^https?:\/\//, '') : '')))),
        isCur && h('span', { html: ic.check || '✓' }));
      longPress(row, () => confirmRemoveAccount(a, draw));
      return row;
    }), h('label', { class: 'list-row', style: { gap: '10px', cursor: 'pointer' } }, h('input', { type: 'checkbox', checked: pwOn(), onchange: (e) => { try { localStorage.setItem(PWON_KEY, e.target.checked ? '1' : '0'); } catch {} if (!e.target.checked) pwStore({}); } }), h('span', {}, 'Remember passwords on this device (switch accounts without typing them)')),
      h('div', { class: 'muted', style: { fontSize: '12px', margin: '8px 2px' } }, list.length ? 'Hold an account to remove it from this list.' : 'No accounts yet.'),
      h('button', { class: 'btn', style: { width: '100%' }, onclick: () => { sh.close(); addAccount(); } }, 'Add new account'));
  };
  const sh = openSheet('Accounts', body, { center: true });
  draw();
}
function confirmRemoveAccount(a, redraw) {
  const sh = openSheet('Remove account?', h('div', {},
    h('p', {}, (a.display || a.name) + ' is removed from this list only. The account itself is not deleted, and you can add it again by logging in.'),
    h('div', { class: 'row-flex', style: { marginTop: '10px' } },
      h('button', { class: 'btn ghost', style: { flex: 1 }, onclick: () => sh.close() }, 'Cancel'),
      h('button', { class: 'btn danger', style: { flex: 1 }, onclick: () => { accStore(accList().filter((x) => !accSame(x, a))); forgetPw(a); sh.close(); redraw && redraw(); } }, 'Remove'))), { center: true });
}
// Switching = log out of the current account, then open the login for the chosen one with the name filled in (password is asked again)
async function switchTo(a) {
  const pw = pwOn() ? pwAll()[pwKey(a)] : null;
  if (S.me) { toast('Switching account…'); await logout(); }
  if (pw) { // remembered password: log straight in
    try {
      if (a.kind === 'matrix') { await mx.login(a.name, pw, a.server || ''); return startMatrixOnly(); }
      if (native && a.server) setBase(a.server);
      return await doLogin(a.name, pw, null, {});
    } catch (ex) { toast('Saved password did not work, enter it again'); forgetPw(a); }
  }
  if (a.kind === 'matrix') return openMatrixLogin(null, { standalone: true, prefill: { user: a.name, hs: a.server } });
  if (native && a.server) setBase(a.server);
  loginPrefill = { user: a.name }; showLogin();
}
async function addAccount() {
  if (S.me) await logout();
  if (native) { setBase(''); showChooser(); } else showLogin();
}
// profile button for the login screens (top right, left of the keyboard button)
const accBtn = () => (accList().length ? h('button', { class: 'icon-btn acc-toggle', type: 'button', 'aria-label': 'Accounts', title: 'Accounts', html: ic.profile, onclick: openAccounts }) : null);

// ======================================================= app launch (Android app)
// First screen of the Android app: pick how to log in. Matrix needs no Intersect server at all.
function showChooser() {
  const card = h('div', { class: 'card glass' },
    accBtn(),
    h('div', { class: 'logo', html: ic.lock }),
    h('h1', {}, 'Intersect'),
    h('p', { class: 'sub' }, 'Choose how you want to log in.'),
    h('button', { class: 'btn', style: { width: '100%', marginBottom: '10px' }, onclick: () => openIntersectServer(() => showLogin()) }, 'Login via Intersect'),
    h('button', { class: 'btn ghost', style: { width: '100%' }, onclick: () => openMatrixLogin(null, { standalone: true }) }, 'Login via Matrix'));
  root.replaceChildren(h('div', { class: 'center-screen' }, card));
}
// Server address for the Intersect login (the app is not tied to one server)
const normBase = (v) => { let t = String(v || '').trim().replace(/\/+$/, ''); if (!t) return ''; if (!/^https?:\/\//i.test(t)) t = 'https://' + t; return t.replace(/\/api$/i, ''); };
function openIntersectServer(done, { keep = true } = {}) {
  const addr = h('input', { class: 'input', placeholder: 'Server address, e.g. chat.example.workers.dev', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', value: getBase().replace(/^https?:\/\//, '') });
  const err = h('div', { class: 'err' });
  const btn = h('button', { class: 'btn', type: 'submit' }, 'Continue');
  const sh = openSheet('Intersect server', h('form', { onsubmit: async (e) => {
    e.preventDefault(); err.textContent = '';
    const b = normBase(addr.value); if (!b) return (err.textContent = 'Enter the server address.');
    btn.disabled = true; btn.textContent = 'Checking…';
    try {
      const c = await fetch(b + '/api/config', { cache: 'no-store' }).then((r) => r.json()).catch(() => null);
      if (!c || c.app !== 'intersect') throw new Error('That address is not an Intersect server.');
      if (keep) setBase(b); sh.close(); done && done(b);
    } catch (ex) { err.textContent = ex.message || 'Could not reach that server.'; btn.disabled = false; btn.textContent = 'Continue'; }
  } }, h('p', { class: 'muted' }, 'The address of your Intersect server. You log in with your account there.'), addr, err, btn), { center: true });
  addr.focus();
}
// Matrix-only users can add an Intersect account later (chat with Intersect users, GIFs/stickers, TURN server for calls)
function openIntersectLogin() {
  // Nothing is contacted or remembered until the user has typed a server; it is only kept once the login succeeds.
  const prev = getBase();
  let ok = false;
  const go = (b) => {
    if (b) setBase(b);
    const user = h('input', { class: 'input', placeholder: 'Username', autocomplete: 'username', autocapitalize: 'none' });
    const pass = h('input', { class: 'input', type: 'password', placeholder: 'Password', autocomplete: 'current-password' });
    const err = h('div', { class: 'err' }); const btn = h('button', { class: 'btn', type: 'submit' }, 'Login');
    const sh = openSheet('Login to Intersect', h('form', { onsubmit: async (e) => {
      e.preventDefault(); err.textContent = ''; if (Date.now() < loginUntil) return;
      if (!user.value.trim() || !pass.value) return (err.textContent = 'Enter username and password.');
      btn.disabled = true; btn.textContent = 'Deriving keys…';
      try { await attachIntersect(user.value, pass.value); ok = true; if (native) nativeBoot(); document.querySelectorAll('.sheet-wrap').forEach((n) => n.remove()); toast('Intersect connected'); }
      catch (ex) {
        err.textContent = ex.status === 404 ? "That username doesn't exist." : ex.status === 401 || ex.status === 429 ? 'Wrong password.' : 'Could not reach the server.';
        if (ex.status === 401 || ex.status === 429) loginFails++;
        if (ex.status === 429 || loginFails >= 2) { const w = Math.max(1, Math.min(10, ex.wait || 10)); loginFails = 0; loginUntil = Date.now() + w * 1000; lockBtn(btn, 'Login', w); } else { btn.disabled = false; btn.textContent = 'Login'; }
      }
    } }, h('p', { class: 'muted' }, 'Your inbox stays on Matrix. This account only adds calls, GIFs and stickers, and notifications.'), user, pass, err, btn), { center: true, onClose: () => { if (!ok) setBase(prev); } });
    user.focus();
  };
  openIntersectServer(go, { keep: false });
}

// ======================================================= login
let loginFails = 0, loginUntil = 0;
// After 2 wrong attempts the button is locked for 10 s (the server enforces the same).
function lockBtn(btn, label, secs) {
  const end = Date.now() + secs * 1000; btn.disabled = true;
  const tick = () => { const left = Math.ceil((end - Date.now()) / 1000); if (left <= 0) { btn.disabled = false; btn.textContent = label; return; } btn.textContent = `Wait ${left}s`; setTimeout(tick, 250); };
  tick();
}
function showLogin(msg = '', setupMode = false) {
  const user = h('input', { class: 'input', placeholder: 'Username', autocomplete: 'username', autocapitalize: 'none', autocorrect: 'off', spellcheck: 'false' });
  const pass = h('input', { class: 'input', type: 'password', placeholder: 'Password', autocomplete: 'current-password' });
  const setup = h('input', { class: 'input', type: 'password', placeholder: 'Setup key (from your Worker secret)' });
  const err = h('div', { class: 'err' }, msg);
  if (loginPrefill) { user.value = loginPrefill.user; setTimeout(() => pass.focus(), 50); loginPrefill = null; }
  const btn = h('button', { class: 'btn', style: { width: '100%' }, type: 'submit' }, setupMode ? 'Create owner account' : 'Login');
  const form = h('form', {
    onsubmit: async (e) => {
      e.preventDefault();
      err.textContent = '';
      if (Date.now() < loginUntil) return;
      if (!user.value.trim() || !pass.value) return (err.textContent = 'Enter username and password.');
      if (setupMode && pass.value.length < 8) return (err.textContent = 'Owner password needs at least 8 characters.');
      btn.disabled = true; btn.textContent = 'Deriving keys…';
      try { await doLogin(user.value, pass.value, setupMode ? setup.value : null, {}); }
      catch (ex) {
        err.textContent = ex.status === 404 ? "That username doesn't exist." : ex.status === 401 || (ex.status === 429 && ex.code !== 'locked') ? 'Wrong password.' : ex.status === 403 ? 'Wrong setup key.' : ex.status === 409 ? 'Owner already set up.' : ex.status === 0 ? 'No connection.' : 'Something went wrong.';
        const label = setupMode ? 'Create owner account' : 'Login';
        if (ex.status === 401 || ex.status === 429) loginFails++;
        if (ex.status === 429 || loginFails >= 2) {
          const w = Math.max(1, Math.min(10, ex.wait || 10)); loginFails = 0; loginUntil = Date.now() + w * 1000;
          if (ex.code === 'locked') err.textContent = 'Too many attempts. Please wait a moment.';
          lockBtn(btn, label, w);
        } else { btn.disabled = false; btn.textContent = label; }
      }
    },
  }, h('div', { class: 'field' }, user), h('div', { class: 'field' }, pass), setupMode && h('div', { class: 'field' }, setup), err, btn);
  if (Date.now() < loginUntil) lockBtn(btn, setupMode ? 'Create owner account' : 'Login', Math.ceil((loginUntil - Date.now()) / 1000));
  const alt = h('div', { class: 'alt' });
  if (!setupMode) {
    // Matrix login works without any Intersect server: your own homeserver does all the work (like Element).
    alt.append(h('div', { class: 'or' }, 'or'));
    alt.append(h('button', { class: 'btn ghost', type: 'button', style: { width: '100%', marginBottom: '10px' }, onclick: () => openMatrixLogin(null, { standalone: true }) }, 'Login via Matrix'));
  }
  const card = h('div', { class: 'card glass' },
    accBtn(),
    h('button', { class: 'icon-btn vk-toggle', type: 'button', 'aria-label': 'Private keyboard', title: 'Private on-screen keyboard', html: ic.keyboard, style: { opacity: S.settings.vkb ? 1 : 0.55, background: S.settings.vkb ? 'rgba(var(--accent-rgb),.35)' : '' },
      onclick: async () => { S.settings.vkb = !S.settings.vkb; S.settings.vkbSet = true; await saveSettings(); showLogin(err.textContent, setupMode); } }),
    h('div', { class: 'logo', html: ic.lock }),
    h('h1', {}, setupMode ? 'Owner setup' : 'Intersect'),
    h('p', { class: 'sub' }, setupMode ? 'Create the admin account once.' : 'Private. End-to-end encrypted.'),
    form,
    !setupMode && alt,
    h('a', { class: 'link', href: '#', onclick: (e) => { e.preventDefault(); showLogin('', !setupMode); } }, setupMode ? 'Back to log in' : 'Owner setup'),
    !setupMode && !native && h('a', { class: 'link', href: '#', style: { display: 'block', marginTop: '8px' }, onclick: (e) => { e.preventDefault(); openServerSheet(); } }, 'Use another server'),
    native && h('a', { class: 'link', href: '#', style: { display: 'block', marginTop: '8px' }, onclick: (e) => { e.preventDefault(); showChooser(); } }, 'Back (server: ' + getBase().replace(/^https?:\/\//, '') + ')'));
  root.replaceChildren(h('div', { class: 'center-screen' }, card));
  user.focus();
}

function askChatPassword(u) {
  return new Promise((resolve, reject) => {
    let done = false;
    const pw = h('input', { class: 'input', type: 'password', placeholder: 'Chat password', autocomplete: 'current-password' });
    const err = h('div', { class: 'err' }, '');
    const btn = h('button', { class: 'btn', style: { width: '100%' }, type: 'submit' }, 'Unlock');
    const sh = openSheet('Chat password', h('form', {
      onsubmit: async (e) => {
        e.preventDefault(); err.textContent = ''; btn.disabled = true;
        const { key, authToken } = await deriveKeys(u, pw.value);
        if (await checkPassword(u, authToken)) { done = true; sh.close(); resolve(key); }
        else { err.textContent = 'Wrong password.'; btn.disabled = false; pw.value = ''; pw.focus(); }
      },
    }, h('p', { class: 'muted' }, 'You set a chat password for this account. Enter it to read your messages on this device.'), h('div', { class: 'field' }, pw), err, btn),
    { center: true, onClose: () => { if (!done) reject(new Error('cancelled')); } });
    pw.focus();
  });
}


async function doLogin(username, password, setupKey, { keepMatrix = false } = {}) {
  const u = normUser(username);
  const { key, authToken } = await deriveKeys(u, password);
  setCreds({ username: u, authToken });
  try {
    if (setupKey) await api.setup({ username: u, authToken, setupKey, displayName: u });
    const info = await api.me(); // 404 = no such user, 401 = wrong password: rejected before anything else happens
    const owner = await db.kvGet('cacheOwner');
    // A different person logs in on this device: nothing of the previous account (chats, keys, Matrix login) may stay.
    // The one exception is adding an Intersect account to a Matrix-only login (Settings), which keeps the Matrix chats.
    if (owner && owner !== u && !(keepMatrix && String(owner).startsWith('mx:'))) await wipeLocal();
    await db.kvSet('cacheOwner', u);
    await db.kvSet('session', { username: u, authToken });
    if (!info.me.isAdmin) await db.keySet(u, key);
    await startApp(info);
    rememberAccount('intersect', u, getBase(), info.me.displayName, info.me.avatar);
    rememberPw('intersect', u, getBase(), password);
  } catch (e) { setCreds(null); throw e; }
}

// Matrix login + Intersect account (Settings): the Matrix inbox stays exactly as it is; the Intersect account is only used for the
// server's features (calls/TURN, GIFs and stickers, direct transfers, push). No Intersect chats, keys or inbox are loaded.
async function attachIntersect(username, password) {
  const u = normUser(username);
  const { authToken } = await deriveKeys(u, password);
  setCreds({ username: u, authToken });
  try {
    const info = await api.me(); // 404 = no such user, 401 = wrong password
    await db.kvSet('companion', { username: u, authToken, base: getBase() });
    S.klipy = info.klipy; S.vapid = info.vapid; S.companion = u;
  } catch (e) { setCreds(null); throw e; }
}
async function detachIntersect() {
  if (fcmToken && getCreds()) await api.fcmUnregister(fcmToken).catch(() => {});
  if (upEp && getCreds()) await api.upUnregister(upEp).catch(() => {});
  fcmToken = ''; upEp = ''; setCreds(null); S.companion = null; S.klipy = false;
  await db.kvDel('companion'); setBase('');
  if (native) nativeBoot();
}
async function restoreCompanion() {
  const c = await db.kvGet('companion'); if (!c || !getBase()) return;
  setCreds({ username: c.username, authToken: c.authToken }); S.companion = c.username;
  api.me().then((i) => { S.klipy = i.klipy; S.vapid = i.vapid; }).catch((e) => { if (e.status === 401 || e.status === 404) { setCreds(null); S.companion = null; db.kvDel('companion'); toast('Your Intersect account no longer works here. Log in again in Settings.', 5000); } });
}

async function wipeLocal() {
  try { if (mx.account()) await mx.logout(); } catch {}
  await db.msgsClear(); await db.blobsClear(); await db.keysClear();
  for (const k of ['companion', 'unread', 'mxOnly', 'mxrooms', 'mxinvites', 'mxmutes', 'mxRoomNames', 'mxav', 'mxstoryseen', 'cacheOwner', 'periods']) await db.kvDel(k);
  mxRooms = {}; mxInvites = {}; S.unread = {}; periods = null; for (const k in mxAvCache) delete mxAvCache[k];
}

async function logout(reason = '') {
  const wasMx = !!(S.me && S.me.matrixOnly);
  if (wasMx) { try { await Promise.race([mx.logout(), new Promise((r) => setTimeout(r, 2500))]); } catch {} await db.kvDel('mxOnly'); await db.kvDel('mxrooms'); await db.kvDel('mxinvites'); await db.kvDel('mxstoryseen'); mxStorySeen = {}; mxRooms = {}; mxInvites = {}; await db.msgsClear(); await db.blobsClear(); await db.keysClear(); await db.kvDel('cacheOwner'); }
  if (S.me && S.me.isAdmin && getCreds()) await api.deleteDevice().catch(() => {}); // stop holding messages for this device
  try { const reg = await navigator.serviceWorker.getRegistration(); const sub = reg && (await reg.pushManager.getSubscription()); if (sub && getCreds()) { await api.unsubscribe(sub.endpoint).catch(() => {}); await sub.unsubscribe(); } } catch {}
  if (S.ws) { const w = S.ws; S.ws = null; w.onclose = null; w.close(); }
  if (native) { if (fcmToken && getCreds()) api.fcmUnregister(fcmToken).catch(() => {}); fcmToken = ''; if (upEp && getCreds()) api.upUnregister(upEp).catch(() => {}); upEp = ''; bgPoll(false); nat.clearNotifications(); }
  setCreds(null);
  await db.kvDel('session'); await db.kvDel('profile'); await db.kvDel('companion'); S.companion = null;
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
// Matrix-only mode: no Intersect account at all. Everything runs between this browser and the user's own Matrix homeserver.
async function startMatrixOnly() {
  const acc = mx.account(); if (!acc) return showLogin();
  const owner = await db.kvGet('cacheOwner');
  if (owner && owner !== 'mx:' + acc.userId) { await db.msgsClear(); await db.blobsClear(); await db.keysClear(); await db.kvDel('unread'); for (const k of ['mxrooms', 'mxinvites', 'mxmutes', 'mxRoomNames', 'mxav', 'mxstoryseen', 'periods']) await db.kvDel(k); mxStorySeen = {}; mxRooms = {}; mxInvites = {}; periods = null; }
  await db.kvSet('cacheOwner', 'mx:' + acc.userId); await db.kvSet('mxOnly', true);
  S.me = { username: 'matrix', displayName: acc.userId, isAdmin: false, matrixOnly: true }; S.peer = null;
  rememberAccount('matrix', acc.userId, acc.hs, acc.userId, '');
  await restoreCompanion();
  S.unread = (await db.kvGet('unread')) || {}; S.nick = '';
  mx.myProfile().then(async (p) => { if (p && p.displayname) S.me.displayName = p.displayname; if (p && p.avatar_url) S.me.avatar = await mxLoadOwnAvatar(p.avatar_url); renderSidebar(); }).catch(() => {});
  buildShell(); await mxStart(); renderSidebar(); flushOutbox(); syncCycleBtn(); syncCycleName();
  if (native) nativeBoot();
  applyRetention(); setInterval(applyRetention, 3600000);
  checkShare();
}
async function startApp(info) {
  if (!info) {
    try { info = await api.me(); await db.kvSet('profile', info); }
    catch (e) {
      if (e.status === 404) return logout('Your account no longer exists.');
      info = await db.kvGet('profile');
      if (!info || !info.me) return showLogin('No connection.');
      if (e.status === 401) { S.me = info.me; buildShell(); setTimeout(wrongPassword, 300); return; }
    }
  }
  if (!info || !info.me) { await db.kvDel('profile'); return showLogin('Could not read your account from the server. Check the server address and try again.'); }
  await db.kvSet('profile', info);
  S.me = info.me; S.peer = info.peer; S.vapid = info.vapid; S.klipy = info.klipy;
  S.unread = (await db.kvGet('unread')) || {};
  S.nick = (await db.kvGet('nick')) || '';
  buildShell(); setTimeout(() => { syncCycleBtn(); syncCycleName(); }, 1500);
  if (!S.me) return; // logged out while starting
  if (S.me.isAdmin) { await refreshUsers(); await ensureGuestKey(); hintLocked(); }
  mxStart();
  connectWS(); pullInbox(); flushOutbox(); loadMutes(); applyRetention(); setInterval(applyRetention, 3600000);
  if (native) nativeBoot(); else if (Notification.permission === 'granted') subscribePush().catch(() => {}); else maybePromptNotifications();
  checkShare();
}

const initials = (n) => (n || '?').trim().slice(0, 1).toUpperCase();
function avatarEl(p, size = 44) {
  const a = h('div', { class: 'avatar', style: { width: size + 'px', height: size + 'px', fontSize: size * 0.42 + 'px' } });
  if (p && p.avatar) a.append(h('img', { src: p.avatar, alt: '' })); else a.textContent = initials(p && (p.displayName || p.username));
  return a;
}
// Full-screen profile picture
function viewAvatar(p) {
  if (!p || !p.avatar) return toast('No profile picture yet');
  const lb = h('div', { class: 'lightbox', onclick: () => lb.remove() }, h('img', { src: p.avatar, class: 'avatar-big', alt: '' }), h('div', { class: 'vcount' }, p.displayName || p.username || ''),
    h('button', { class: 'vclose', type: 'button', 'aria-label': 'Close', html: ic.close }));
  document.body.append(lb);
}
function profileOf(conv) {
  if (isMx(conv)) { const r = mxRooms[mxRoomOf(conv)]; return { username: conv, displayName: (r && r.name) || 'Matrix chat', avatar: mxAvOf(r) }; }
  if (S.me.isAdmin) return S.users.find((u) => u.username === conv) || { username: conv, displayName: conv };
  return S.peer || { username: 'owner', displayName: 'Owner' };
}

let replyBar, sideEl, headEl, composerEl, drawerEl, menuEl, inputEl, sendBtn, appEl;
function buildShell() {
  appEl = h('div', { class: 'app admin' });
  sideEl = h('aside', { class: 'sidebar glass' }); wireStoriesSwipe(sideEl);
  appEl.append(sideEl);
  headEl = h('header', { class: 'chat-head glass' });
  V.msgsEl = h('div', { class: 'msgs' });
  V.pinned = true;
  V.forceUntil = 0;
  V.stick = () => { if (Date.now() < (V.keepUntil || 0) || (V.replyTo && !S.settings.replyScroll)) { V.pinned = false; return; } if (V.pinned || Date.now() < V.forceUntil) { V.pinned = true; V.msgsEl.scrollTop = V.msgsEl.scrollHeight; } };
  V.msgsEl.addEventListener('scroll', () => {
    V.pinned = V.msgsEl.scrollHeight - V.msgsEl.scrollTop - V.msgsEl.clientHeight < 140;
    if (V.pinned) hideToBottom();
    if (V.msgsEl.scrollTop < 60) loadMore();
  }, { passive: true });
  // stay glued to the newest message when the keyboard opens, images load or new rows arrive (unless the user scrolled up)
  if (window.ResizeObserver) new ResizeObserver(() => V.stick()).observe(V.msgsEl);
  new MutationObserver(() => V.stick()).observe(V.msgsEl, { childList: true });
  V.msgsEl.addEventListener('load', () => V.stick(), true);
  V.msgsEl.addEventListener('pointerdown', () => closeDrawer(), { passive: true }); // only a real touch on the chat closes panels
  composerEl = buildComposer();
  const chat = h('main', { class: 'chat' }, headEl, V.msgsEl, composerEl.wrap);
  appEl.append(chat);
  wireSwipe(chat); wireDrop(chat); wireReplySwipe(V.msgsEl);
  root.replaceChildren(appEl);
  renderSidebar(); renderHead(null); V.msgsEl.replaceChildren(h('div', { class: 'nochat' }, 'Select a conversation'));
}

// ======================================================= sidebar (admin)
async function refreshUsers() {
  try { S.users = (await api.listUsers()).users; await db.kvSet('users', S.users); }
  catch (e) { handleApiError(e); S.users = (await db.kvGet('users')) || S.users; }
  renderSidebar();
  await ensureGuestKey();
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
  if (r.type === 'call') return '📞 ' + callText(r);
  return who + ({ image: '📷 Photo', video: '🎬 Video', voice: '🎤 Voice message', file: '📎 ' + (r.name || 'File') }[r.kind] || 'Attachment');
}
let sideTimer;
function sideItems() {
  if (!S.me) return [];
  const rooms0 = Object.values(mxRooms).filter((r) => !r.story).map((r) => ({ username: MX + r.id, displayName: r.name || 'Matrix chat', avatar: mxAvOf(r) }));
  if (S.me.isAdmin) return [...S.users, ...rooms0];
  const owner = { username: S.me.username, displayName: (S.peer && S.peer.displayName) || 'Owner', avatar: S.peer && S.peer.avatar };
  const rooms = Object.values(mxRooms).filter((r) => !r.story).map((r) => ({ username: MX + r.id, displayName: r.name || 'Matrix chat', avatar: mxAvOf(r) }));
  return S.settings.hideOwner || S.me.matrixOnly ? rooms : [owner, ...rooms];
}
// chat list header: [Search] [All] [Unread] [Groups]; Search turns into a full-width search field until closed
let sideQ = '', sideSearching = false, sideFilter = 'all';
function openSideSearch() { sideSearching = true; renderSidebar(); setTimeout(() => { const i = sideEl && sideEl.querySelector('.side-search input'); if (i) i.focus(); }, 80); }
function closeSideSearch() { if (!sideSearching) return false; sideSearching = false; sideQ = ''; renderSidebar(); return true; }
const isGroupConv = (c) => isMx(c) && !!(mxRooms[mxRoomOf(c)] || {}).group;
function renderSidebar() {
  for (const r of Object.values(mxRooms)) if (!r.story && (isStoryName(r.rname) || isStoryName(r.name))) { r.story = true; r.group = false; }   // safety net: a story room never shows in the list
 clearTimeout(sideTimer); sideTimer = setTimeout(doRenderSidebar, 40); }
async function doRenderSidebar() {
  if (!sideEl) return;
  const q = sideQ.toLowerCase();
  const rows = await Promise.all(sideItems().map(async (u) => ({ u, last: await db.lastMsg(u.username), locked: S.me.isAdmin && !isMx(u.username) && (!(await db.keyGet(u.username)) || noKeyConvs.has(u.username)) })));
  rows.sort((a, b) => (b.last?.ts || 0) - (a.last?.ts || 0));
  const list = h('div', { class: 'list' });
  rows.filter((r) => (!q || r.u.username.includes(q) || (r.u.displayName || '').toLowerCase().includes(q)) && (sideFilter === 'all' || (sideFilter === 'unread' ? (S.unread[r.u.username] || 0) > 0 : isGroupConv(r.u.username)))).forEach(({ u, last, locked }) => {
    const muted = isMuted(u.username);
    const itemBtn = h('button', { class: 'item' + (S.conv === u.username ? ' active' : ''), 'data-conv': u.username, onclick: () => { if (itemBtn._lp) { itemBtn._lp = false; return; } if (Date.now() - sideOpened < 500) return; openConv(u.username); } },
      h('div', { class: 'avwrap', onclick: (e) => { if (u.avatar) { e.stopPropagation(); viewAvatar(u); } } }, avatarEl(u, 50)),
      h('div', { class: 'meta' },
        h('div', { class: 'name' }, h('span', { class: 'nm' }, u.displayName || u.username), h('span', { class: 'time' }, last ? fmtTime(last.ts) : '')),
        h('div', { class: 'prev' }, h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis' } }, locked ? '🔒 Enter password to unlock' : isMx(u.username) && mxTypingNow(u.username) ? typingEl(u.username) : previewOf(last)), h('span', { class: 'row-flex', style: { gap: '4px' } }, muted && h('span', { class: 'mute-tag' }, 'muted'), (S.unread[u.username] || 0) > 0 && h('span', { class: 'badge' }, S.unread[u.username])))));
    longPress(itemBtn, () => itemMenu(u));
    list.append(itemBtn);
  });
  if (S.me.isAdmin && !S.users.length && !Object.keys(mxRooms).length) list.append(h('div', { class: 'empty' }, 'No users yet. Tap + to create one.'));
  for (const id of Object.keys(mxInvites).filter((k) => !mxInvites[k].story)) list.prepend(h('button', { class: 'item invite', onclick: () => openInvite(id) }, h('div', { class: 'avwrap' }, avatarEl({ username: '✉' }, 50)), h('div', { class: 'meta' }, h('div', { class: 'name' }, h('span', { class: 'nm' }, 'Invitation from ' + (mxInvites[id].by || 'someone'))), h('div', { class: 'prev' }, 'Tap to accept or decline'))));
  if (sideSearching) {
    list.prepend(
      h('button', { class: 'item sq', type: 'button', onclick: () => openDirSearch('rooms') }, h('div', { class: 'avwrap' }, h('div', { class: 'sq-ic', html: ic.users })), h('div', { class: 'meta' }, h('div', { class: 'name' }, h('span', { class: 'nm' }, 'Search rooms')), h('div', { class: 'prev' }, h('span', {}, q ? 'Public Matrix rooms for “' + sideQ + '”' : 'Find public Matrix rooms')))),
      h('button', { class: 'item sq', type: 'button', onclick: () => openDirSearch('users') }, h('div', { class: 'avwrap' }, h('div', { class: 'sq-ic', html: ic.profile })), h('div', { class: 'meta' }, h('div', { class: 'name' }, h('span', { class: 'nm' }, 'Search users')), h('div', { class: 'prev' }, h('span', {}, q ? 'Matrix users for “' + sideQ + '”' : 'Find people on Matrix')))));
  }
  wireSideTap(); wirePullRefresh();
  const search = sideEl.querySelector('.side-search input');
  const keep = search && document.activeElement === search;
  sideEl.replaceChildren(
    h('div', { class: 'side-head' }, (() => { const d = h('div', { onclick: () => { if (!d._lp) openStories(); }, style: { cursor: 'pointer' } }, avatarEl(S.me, 38)); onHold(d, () => { d._lp = true; setTimeout(() => { d._lp = false; }, 700); openAccounts(); }); return d; })(), h('h2', {}, 'Intersect Messenger'),
      h('button', { class: 'icon-btn', 'aria-label': 'Add chat', html: ic.userPlus, onclick: () => (mxEnabled() || S.me.isAdmin ? openAddChat() : toast('Not available here')) }),
      h('button', { class: 'icon-btn', 'aria-label': 'Menu', html: ic.dotsV, onclick: sideMenu })),
    sideSearching
      ? h('div', { class: 'side-search' }, h('input', { class: 'input', placeholder: 'Search', value: sideQ, autocomplete: 'off', oninput: (e) => { sideQ = e.target.value; renderSidebar(); }, onkeydown: (e) => { if (e.key === 'Escape') closeSideSearch(); } }),
          h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Close search', html: ic.back, onclick: closeSideSearch }))
      : h('div', { class: 'side-tools' },
          ...[['all', 'All'], ['unread', 'Unread'], ['groups', 'Groups']].map(([k, l]) => h('button', { class: 'side-fbtn' + (sideFilter === k ? ' on' : ''), type: 'button', onclick: () => { sideFilter = k; renderSidebar(); } }, l)),
          h('button', { class: 'side-sbtn', type: 'button', onclick: openSideSearch, html: ic.search + '<span>Search</span>' })),
    list,
    );
  syncCycleBtn();
  if (keep) { const i = sideEl.querySelector('.side-search input'); if (i) { i.focus(); i.setSelectionRange(i.value.length, i.value.length); } }
  updateBadge();
}
// The list is re-rendered often (sync, unread counts). A tap whose button was replaced between press and release never became a
// "click", so the first tap after e.g. swiping back was lost. Open on pointerup using the conversation id captured at press time.
let sideTapWired = null, sideDown = null, sideOpened = 0;
function wireSideTap() {
  if (sideTapWired === sideEl) return; sideTapWired = sideEl;
  sideEl.addEventListener('pointerdown', (e) => { const b = e.target.closest && e.target.closest('.item[data-conv]'); sideDown = b ? { conv: b.dataset.conv, x: e.clientX, y: e.clientY, t: Date.now(), av: !!e.target.closest('.avwrap') } : null; });
  sideEl.addEventListener('pointerup', (e) => {
    const d = sideDown; sideDown = null;
    if (!d || Date.now() - d.t > 450 || Math.hypot(e.clientX - d.x, e.clientY - d.y) > 10) return;
    const b = e.target.closest && e.target.closest('.item[data-conv]');
    if (!b || b.dataset.conv !== d.conv || b._lp) return;
    if (d.av && b.querySelector('.avwrap img')) return; // avatar tap opens the photo instead
    sideOpened = Date.now(); openConv(d.conv);
  });
}
function updateBadge() {
  const total = Object.values(S.unread).reduce((a, b) => a + b, 0);
  document.title = total ? `(${total}) Intersect` : 'Intersect Messenger';
  if (navigator.setAppBadge) (total ? navigator.setAppBadge(total) : navigator.clearAppBadge()).catch(() => {});
}
async function markRead(conv) { if (S.unread[conv]) { S.unread[conv] = 0; await db.kvSet('unread', S.unread); renderSidebar(); updateBadge(); } }

// ======================================================= chat view
let mxMutes = {};
const isMuted = (conv) => (isMx(conv) ? mxMutes[conv] || 0 : S.mutes[conv] || 0) > Date.now();
function muteText(conv) {
  const u = isMx(conv) ? mxMutes[conv] || 0 : S.mutes[S.me.isAdmin ? conv : S.me.username] || 0;
  if (u <= Date.now()) return null;
  return u > 4e12 ? 'Muted' : 'Muted until ' + fmtTime(u);
}
// Matrix presence of the other person (polled; many homeservers, matrix.org included, have presence switched off)
const mxPres = {};
async function mxPollPresence(conv) {
  const peer = conv && isMx(conv) && mxPeerOf(conv); if (!peer || !mx.account()) return;
  if (mxPres[peer] && Date.now() - mxPres[peer].at < 20000) return;
  mxPres[peer] = { state: 'unknown', at: Date.now() };
  try { const r = await mx.presence(peer); mxPres[peer] = { state: r.presence || 'unknown', at: Date.now() }; } catch {}
  if (S.conv === conv) renderHead(conv);
}
setInterval(() => { if (S.conv && isMx(S.conv) && document.visibilityState === 'visible') mxPollPresence(S.conv); }, 30000);
const mxStatus = (conv) => {
  if (mxState === 'offline') return 'Matrix offline';
  const peer = mxPeerOf(conv); if (!peer) return 'Matrix room';
  const st = (mxPres[peer] || {}).state;
  return st === 'online' ? h('span', { class: 'online' }, 'online') : st === 'unavailable' ? h('span', { class: 'online busy' }, 'away') : st === 'offline' ? 'offline' : 'Matrix';
};
const keyCache = new Set();
const mxIdOf = (conv) => { const r = mxRooms[mxRoomOf(conv)] || {}; return r.peer || r.alias || mxRoomOf(conv); };
let showUn = false; // admin: tap the name in the chat header to reveal the @username
function renderHead(conv) {
  if (!conv) { headEl.style.display = 'none'; return; }
  headEl.style.display = '';
  const p = profileOf(conv);
  const mt = muteText(conv);
  const online = rtc.isOnline(conv);
  headEl.replaceChildren(...[
    h('button', { class: 'icon-btn back', 'aria-label': 'Back', html: ic.back, onclick: () => history.back() }),
    h('div', { onclick: () => viewAvatar(p), style: { cursor: 'zoom-in' }, 'aria-label': 'View profile picture' }, avatarEl(p, 40)),
    h('div', { class: 'who', style: S.me.isAdmin || isMx(conv) ? { cursor: 'pointer' } : {}, onclick: (S.me.isAdmin && !isRoom(conv)) || isMx(conv) ? () => { showUn = !showUn; renderHead(conv); } : null }, h('div', { class: 'title', onclick: () => setTimeout(() => marquee(headEl.querySelector('.title')), 40) }, p.displayName || p.username), h('div', { class: 'status' }, isMx(conv) ? (mxTypingNow(conv) ? typingEl(conv) : showUn ? mxIdOf(conv) : h('span', {}, mxStatus(conv), mt ? ' · ' + mt : null)) : showUn && S.me.isAdmin && !isRoom(conv) ? '@' + p.username : mt ? mt : isRoom(conv) ? 'Guest room' : online ? (rtc.isBusy(conv) ? h('span', { class: 'online busy' }, 'busy') : h('span', { class: 'online' }, 'online')) : 'offline')),
    rtc.supported && !isRoom(conv) && !(isMx(conv) && (mxRooms[mxRoomOf(conv)] || {}).group) && h('button', { class: 'icon-btn', 'aria-label': 'Voice call', html: ic.phone, onclick: () => rtc.startCall(conv, false) }),
    h('button', { class: 'icon-btn', 'aria-label': 'Menu', html: ic.dotsV, onclick: (e) => chatMenu(e, conv) })].filter(Boolean));
}
// Tap a title that is too long for the header: it slides sideways to show the rest, rests, then slides back.
function marquee(el) {
  if (!el || el._mq || el.scrollWidth <= el.clientWidth + 1) return;
  el._mq = true;
  const txt = el.textContent, sp = h('span', { class: 'mq' }, txt); el.replaceChildren(sp); el.style.textOverflow = 'clip';
  const over = sp.offsetWidth - el.clientWidth + 6;
  const done = () => { el._mq = false; el.style.textOverflow = ''; if (el.isConnected) el.replaceChildren(txt); };
  if (over <= 0) return done();
  (async () => {
    try {
      await sp.animate([{ transform: 'translateX(0)' }, { transform: `translateX(-${over}px)` }], { duration: 600 + over * 20, easing: 'linear', fill: 'forwards' }).finished;
      await new Promise((r) => setTimeout(r, 1500));
      await sp.animate([{ transform: `translateX(-${over}px)` }, { transform: 'translateX(0)' }], { duration: 500, easing: 'ease', fill: 'forwards' }).finished;
    } catch {}
    done();
  })();
}

async function openConv(conv) {
  showUn = false;
  S.conv = conv; V.conv = conv;
  doRenderSidebar(); // highlight the active chat right away
  if (!isMx(conv)) rtc.peek(conv);
  closeSearch(); closeMediaPanel(); clearReply();
  if (isMx(conv)) { if (await db.keyGet(conv)) keyCache.add(conv); else keyCache.delete(conv); }
  if (!appEl.classList.contains('in-chat')) { appEl.classList.add('in-chat'); history.pushState({ chat: conv }, ''); }
  renderHead(conv);
  composerEl.wrap.style.display = '';
  await renderChat();
  markRead(conv); mxSendReceipt(conv); mxPollPresence(conv);
  if (S.me.isAdmin && !isMx(conv) && (!(await db.keyGet(conv)) || noKeyConvs.has(conv))) openExistingSheet(conv);
}
// Back (phone) first dismisses whatever is on top of the chat: shared panel, search, emoji/attach drawer, keyboard. Only then it leaves the chat.
function dismissTop() {
  if (viewerEnd) { viewerEnd(); return true; }
  if (mediaPanel) { closeMediaPanel(); return true; }
  if (searchState) { closeSearch(); return true; }
  if (drawerEl && (drawerEl.classList.contains('open') || menuEl.classList.contains('open'))) { closeDrawer(); return true; }
  if (keyboardOpen()) { hideKeyboard(); return true; }
  return false;
}
// Outside a chat (login screen, chat list) the first Back closes the keyboard: give it a history entry when a field is focused.
document.addEventListener('focusin', (e) => {
  if (!e.target || !/^(INPUT|TEXTAREA)$/.test(e.target.tagName) || (appEl && appEl.classList.contains('in-chat'))) return;
  if (!(history.state && history.state.kb)) history.pushState({ kb: 1 }, '');
});
// Android: if the app was minimized while a chat was open, Back from that chat leaves the app instead of going to the chat list.
let reopenedInChat = false;
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden' && appEl && appEl.classList.contains('in-chat')) reopenedInChat = true; });
// Android hardware Back is handled natively and calls this: true = handled here, false = nothing to close, the app minimizes
// clicking outside a side panel closes it (computers)
document.addEventListener('pointerdown', (e) => {
  const t = e.target; if (!t || !t.closest || t.closest('.stories-btn, .side-head, .sheet-wrap, .pop, .lightbox, .story-view, .ctx-wrap, .lockscr')) return;
  if (storiesOpen() && !t.closest('.stories-panel')) closeStories();
  if (mediaPanel && !t.closest('.mpanel') && !isNarrow()) closeMediaPanel();
}, true);
window.__nativeBack = () => {
  if (document.querySelector('.lockscr')) return false;
  const sheets = document.querySelectorAll('.sheet-wrap');
  if (editorActive()) { editorCancel(); return true; }
  if (!sheets.length && storyEnd) { storyEnd(); return true; }
  if (sheets.length) { const w = sheets[sheets.length - 1]; w.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); return true; }
  if (appEl && appEl.classList.contains('in-chat')) {
    if (dismissTop()) return true;
    const leave = reopenedInChat;
    closeChat();
    return !leave;   // reopened after minimizing: close the chat and leave the app too
  }
  if (keyboardOpen()) { hideKeyboard(); return true; }
  if (storiesOpen()) return closeStories();
  if (sideSearching) return closeSideSearch();
  return false;
};
let ignorePop = false, swipeBack = false; // swipeBack: a swipe to the chat list leaves the chat in one go (keyboard included)
window.addEventListener('popstate', () => {
  if (ignorePop) { ignorePop = false; return; }
  if (!appEl || !appEl.classList.contains('in-chat')) { if (keyboardOpen()) hideKeyboard(); return; }
  // Something was on top (keyboard, emoji window, panel…): close just that and step forward again, so the chat's history entry is
  // restored without creating a new one (browsers may skip entries added without a tap, which made the 2nd back do nothing).
  if (swipeBack) { swipeBack = false; hideKeyboard(); closeDrawer(); closeChat(); return; }
  if (dismissTop()) { ignorePop = true; history.forward(); setTimeout(() => { ignorePop = false; }, 600); return; }
  const leave = native && reopenedInChat;
  closeChat();
  if (leave) nat.exitApp();
});
function stopMedia() { try { if (audio) audio.pause(); V.msgsEl && V.msgsEl.querySelectorAll('video, audio').forEach((m) => m.pause()); } catch {} }
function closeChat() {
  reopenedInChat = false; hideToBottom();
  stopMedia();
  closeSearch(); closeMediaPanel();
  appEl.classList.remove('in-chat'); S.conv = null; V.conv = null;
  renderSidebar();
  // let the slide-out animation finish before the chat content is cleared
  setTimeout(() => { if (S.conv) return; V.msgsEl.replaceChildren(h('div', { class: 'nochat' }, 'Select a conversation')); composerEl.wrap.style.display = 'none'; renderHead(null); }, 420);
}

async function renderChat() {
  stopMedia(); syncPollItem();
  const m = V.msgsEl;
  m.replaceChildren(h('div', { class: 'spacer' }));
  V.lastRec = null; V.count = 120; V.recs.clear();
  const recs = await db.msgsByConv(V.conv, V.count);
  if (!recs.length) m.append(helloEl());
  recs.forEach((r) => addRow(r));
  pinIdx = 0; renderPinBar();
  V.pinned = true; m.scrollTop = m.scrollHeight;
  requestAnimationFrame(() => { V.stick(); setTimeout(V.stick, 250); });
  updateSendBar();
  if (isMx(V.conv)) setTimeout(() => { if (V.conv && V.msgsEl.scrollHeight <= V.msgsEl.clientHeight + 80) loadMore(); }, 300);   // short chat: fetch older messages right away
}
const helloEl = () => h('div', { class: 'hello', id: 'hello' }, isMx(V.conv) ? 'Matrix chat. Messages are readable by the Matrix servers unless you set a chat password (⋮ menu).' : '🔒 Messages are encrypted on your device with your shared password. Nobody else can read them.');
let loadingMore = false;
async function mxLoadOlder(roomId) {   // 40 older messages from the server, stored like any other message
  const r = mxRooms[roomId]; if (!r || r.noMore) return 0;
  const conv = MX + roomId, before = (await db.msgsByConv(conv, 100000)).length;
  for (let tries = 0; tries < 5; tries++) {
    let j; try { j = await mx.historyPage(roomId, r.prevTok, 40); } catch { return 0; }
    const evs = (j.chunk || []).slice().reverse();
    if (!evs.length || !j.end) { r.noMore = true; break; }
    r.prevTok = j.end;
    for (const ev of evs) { try { await mxIncoming(roomId, ev, true); } catch {} }
    const now = (await db.msgsByConv(conv, 100000)).length;
    if (now > before) { await mxSave(); return now - before; }
  }
  await mxSave(); return 0;
}
async function loadMore() {
  if (loadingMore || !V.conv) return;
  loadingMore = true;
  const conv = V.conv;
  try {
    const total = V.msgsEl.querySelectorAll('.row').length;
    let recs = null, next = V.count;
    if (total >= V.count / 3 && V.count <= 5000) { next = V.count + 120; recs = await db.msgsByConv(conv, next); }
    if ((!recs || recs.length <= V.recs.size) && isMx(conv)) {   // nothing older on this device: ask the server, 40 at a time
      const added = await mxLoadOlder(mxRoomOf(conv));
      if (added) { next = V.recs.size + added + 5; recs = await db.msgsByConv(conv, next); }
    }
    if (conv === V.conv && recs && recs.length > V.recs.size) {
      const before = V.msgsEl.scrollHeight;
      V.count = Math.max(next, recs.length);
      V.msgsEl.replaceChildren(h('div', { class: 'spacer' }));
      V.lastRec = null; V.recs.clear();
      recs.forEach((r) => addRow(r));
      V.msgsEl.scrollTop = V.msgsEl.scrollHeight - before;
    }
  } finally { loadingMore = false; }
}

// A "unit" is one message, or an album (several photos sent together share a group id and render as one swipeable bubble).
const unitSel = (rec) => `.row[data-id="${rec.id}"]`;
const groupMembers = (grp) => [...V.recs.values()].filter((r) => r.grp === grp).sort((a, b) => (a.gi || 0) - (b.gi || 0));

function addRow(rec, { animate = null } = {}) {
  const m = V.msgsEl;
  $('#hello', m)?.remove();
  V.recs.set(rec.id, rec);
  const prev = V.lastRec;
  const newDay = !prev || new Date(prev.ts).toDateString() !== new Date(rec.ts).toDateString();
  if (newDay) m.append(h('div', { class: 'day' }, fmtDay(rec.ts)));
  const row = buildRow(rec);
  if (prev && prev.mine !== rec.mine && !newDay) row.classList.add('gap-top');
  m.append(row);
  V.lastRec = rec;
  if (animate && Date.now() >= (V.keepUntil || 0)) {   // (not while replying with auto-scroll off: that is where the jump to the newest message came from)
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
    if (true) V.msgsEl.querySelector(`.row[data-id="${id}"]`)?.remove();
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

let audio = null, audioId = null, earActive = false;
// optional setting: play voice messages through the earpiece (communication audio mode only while they play)
function earOn(on) {
  if (!native || (audio && audio._native)) return;
  if (on && S.settings.earpiece && !earActive) { earActive = true; nat.callMode(true); nat.setRoute('earpiece'); }
  else if (!on && earActive) { earActive = false; nat.callMode(false); }
}
// Audio-like wrapper around the native earpiece player (same members voiceEl uses)
async function nativeVoice(id) {
  const blob = await db.blobGet(id); if (!blob) return null;
  const a = { _native: true, paused: true, currentTime: 0, duration: 0, ontimeupdate: null, onplay: null, onpause: null, onended: null, _t: null, _blob: blob, _started: false };
  const poll = async () => {
    const st = await nat.voiceControl('state'); if (!st) return;
    if (st.dur > 0) a.duration = st.dur / 1000;
    if (st.pos != null) a.currentTime = st.pos / 1000;
    a.ontimeupdate && a.ontimeupdate();
    if (st.ended) { clearInterval(a._t); a.paused = true; a._started = false; a.currentTime = 0; a.onended && a.onended(); }
  };
  a.play = async () => {
    if (!a._started) { await nat.voicePlay(a._blob, Math.round(a.currentTime * 1000)); a._started = true; }
    else await nat.voiceControl('resume');
    a.paused = false; a.onplay && a.onplay(); clearInterval(a._t); a._t = setInterval(poll, 200);
  };
  a.pause = () => { if (a.paused) return; a.paused = true; clearInterval(a._t); nat.voiceControl(a._started ? 'pause' : 'stop'); if (!a._started) return; a.onpause && a.onpause(); };
  Object.defineProperty(a, 'seek', { value: (sec) => { a.currentTime = sec; if (a._started) nat.voiceControl('seek', { pos: Math.round(sec * 1000) }); } });
  return a;
}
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
    audio = null;
    if (native && S.settings.earpiece) { // earpiece: played natively with the voice-call audio usage (the WebView can't use the earpiece)
      const nv = await nativeVoice(rec.id); if (nv) audio = nv;
    }
    if (!audio) audio = new Audio(u);
    audioId = rec.id;
    audio.ontimeupdate = () => { paint(audio.currentTime / (audio.duration || rec.dur || 1)); dur.textContent = fmtDur(audio.currentTime); };
    audio.onplay = () => { pbtn.innerHTML = ic.pause; earOn(true); };
    audio.onpause = () => { pbtn.innerHTML = ic.play; earOn(false); };
    audio.onended = () => { earOn(false); paint(0); dur.textContent = fmtDur(rec.dur || 0); pbtn.innerHTML = ic.play; };
    audio.play().catch(() => { if (audio && audio._native) { audio = new Audio(u); audio.ontimeupdate = () => paint(audio.currentTime / (audio.duration || rec.dur || 1)); audio.onplay = () => (pbtn.innerHTML = ic.pause); audio.onpause = () => (pbtn.innerHTML = ic.play); audio.onended = () => { paint(0); pbtn.innerHTML = ic.play; }; return audio.play().catch(() => toast("Can't play this audio format on this device")); } toast("Can't play this audio format on this device"); });
  });
  bar.addEventListener('click', (e) => { if (audio && audioId === rec.id && audio.duration) { const r = bar.getBoundingClientRect(); const t = ((e.clientX - r.left) / r.width) * audio.duration; if (audio._native) audio.seek(t); else audio.currentTime = t; } });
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

const unitRecs = (rec) => [rec];
function footEl(rec, status) {
  const filey = rec.type === 'media' && rec.kind !== 'image' && rec.kind !== 'video';
  return h('span', { class: 'foot' }, fmtTime(rec.ts),
    rec.mine && filey && status === 'sending' && h('span', { class: 'pct' }, Math.round((rec.progress || 0) * 100) + '%'),
    rec.mine && (status === 'sending' ? h('span', { html: ic.clock }) : status === 'failed'
      ? h('span', { class: 'fail', html: ic.warn, title: 'Tap to retry', onclick: (e) => { e.stopPropagation(); unitRecs(rec).filter((r) => r.status === 'failed').forEach(retryRec); } })
      : status === 'read' && S.settings.mxReceipts !== false ? h('span', { class: 'rd', html: ic.check2 }) : h('span', { html: ic.check })));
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
  if (rec.reply) bubble.prepend(quoteEl(rec));
  const grp = !rec.mine && rec.sender && isMx(rec.conv) && mxRooms[mxRoomOf(rec.conv)] && mxRooms[mxRoomOf(rec.conv)].group;
  if ((rec.nick || grp) && !rec.mine) bubble.prepend(h('div', { class: 'nick' }, grp ? mxShort(rec.sender) : rec.nick));
  if (rec.redacted) bubble.classList.add('redacted');
  const row = h('div', { class: 'row ' + (rec.mine ? 'mine' : 'theirs') + (gap ? ' gap-top' : '') + (grp ? ' has-sav' : ''), 'data-id': rec.id, ...extra }, bubble);
  if (grp) { const av = mxUserAv(rec.sender, 30); av.classList.add('sav'); onHold(av, () => mxUserMenu(av, rec.sender, mxRoomOf(rec.conv))); row.prepend(av); }
  fadeWire(bubble, rec);
  if (rec.type === 'media' && rec.kind === 'image' && rec.status !== 'sending') { // heart button sits beside the photo, vertically centred
    const hearted = Object.values(rec.liked_by || {}).includes(quickRx()[0]);
    const heart = h('button', { type: 'button', class: 'mheart' + (hearted ? ' on' : ''), 'aria-label': 'React', html: hearted ? quickRx()[0] : '♡', onclick: (e) => { e.stopPropagation(); setReaction(rec, quickRx()[0]); } });
    const line = h('div', { class: 'brow' }, bubble, heart);
    row.prepend(line);
  }
  const likes = Object.values(rec.liked_by || {}).filter((e) => !(rec.type === 'media' && rec.kind === 'image' && rec.status !== 'sending' && e === quickRx()[0])); // that one is shown by the heart button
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
  { // a short or quick swipe is enough to change photo (the browser's own snapping needs a long drag)
    let ts = null;
    track.addEventListener('touchstart', (e) => { ts = e.touches.length === 1 ? { x: e.touches[0].clientX, l: track.scrollLeft, t: Date.now() } : null; }, { passive: true });
    track.addEventListener('touchend', (e) => {
      if (!ts) return; const o = ts; ts = null;
      const dx = e.changedTouches[0].clientX - o.x, w = track.clientWidth || 1, dt = Math.max(1, Date.now() - o.t);
      if (Math.abs(dx) < 14) return;
      if (Math.abs(dx) > Math.min(40, w * 0.08) || Math.abs(dx) / dt > 0.22) track.scrollTo({ left: Math.max(0, Math.min(gn - 1, Math.round(o.l / w) + (dx < 0 ? 1 : -1))) * w, behavior: 'smooth' });
    }, { passive: true });
  }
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
  const bubble = h('div', { class: 'bubble' });
  const foot = footEl(rec, rec.status);
  if (rec.type === 'text') {
    if (EMOJI_ONLY.test(rec.text.trim())) bubble.classList.add('big-emoji');
    bubble.append(h('span', { class: 'txt' }, linkify(rec.text)), foot);
    if (rec.edited) foot.prepend(h('span', { class: 'edited' }, 'edited '));
  } else if (rec.type === 'gif') {
    bubble.classList.add(rec.kind === 'sticker' ? 'sticker' : 'media');
    if (isKlipyUrl(rec.url)) bubble.append(h('img', { src: rec.url, alt: rec.title || rec.kind, class: rec.kind === 'sticker' ? '' : 'gifimg', width: rec.w || undefined, height: rec.h || undefined, onload: () => V.stick() }));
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
  } else if (rec.type === 'call') {
    bubble.classList.add('callmsg'); if (rec.res === 'missed') bubble.classList.add('missed');
    bubble.append(h('span', { class: 'cicon', html: rec.video ? ic.video : ic.phone }), h('span', { class: 'txt' }, callText(rec)), h('span', { class: 'foot' }, fmtTime(rec.ts)));
  } else if (rec.type === 'poll') {
    bubble.classList.add('poll');
    const meId = mx.account() && mx.account().userId, votes = rec.votes || {};
    const total = Object.values(votes).reduce((n, a) => n + a.length, 0), voters = Object.values(votes).filter((a) => a.length).length;
    bubble.append(h('div', { class: 'poll-q' }, '📊 ' + rec.q),
      ...rec.opts.map((o) => {
        const n = Object.values(votes).filter((a) => a.includes(o.id)).length, sel = (votes[meId] || []).includes(o.id);
        return h('button', { type: 'button', class: 'poll-opt' + (sel ? ' sel' : ''), onclick: (e) => { e.stopPropagation(); castVote(rec, o.id); } },
          h('i', { style: { width: (total ? Math.round((n / total) * 100) : 0) + '%' } }), h('span', { class: 'po-t' }, o.text), h('span', { class: 'po-n' }, String(n)));
      }),
      h('div', { class: 'poll-meta' }, `${voters} vote${voters === 1 ? '' : 's'}${rec.multi ? ' · multiple answers' : ' · one answer'}`), foot);
  } else if (rec.type === 'locked') bubble.append(h('span', { class: 'txt' }, '🔒 Encrypted message — set the chat password (⋮ menu) to read it'), foot);
  else bubble.append(h('span', { class: 'txt' }, '🔒 Message could not be decrypted'), foot);
  return rowFor(bubble, rec, gap);
}

// Photo viewer: zoom (wheel / pinch / double-tap), pan, and switch photos any time (arrows, swipe at 1x, keyboard).
let viewerEnd = null; // set while the full-screen photo viewer is open, so Back closes it first
async function openViewer(rec) {
  const list = (rec.grp ? groupMembers(rec.grp).filter((r) => r.kind === 'image') : [rec]).sort((a, b) => (a.gi || 0) - (b.gi || 0));
  const urlsL = (await Promise.all(list.map((r) => urlFor(r.id)))).filter(Boolean);
  if (!urlsL.length) return;
  let i = Math.max(0, list.findIndex((r) => r.id === rec.id)), sc = 1, tx = 0, ty = 0;
  const imgs = urlsL.map((u) => h('img', { class: 'vimg', draggable: 'false', alt: 'photo', src: u }));
  const track = h('div', { class: 'vtrack' }, imgs.map((im) => h('div', { class: 'vslide' }, im)));
  let img = imgs[0], dragX = 0;
  const cnt = h('div', { class: 'vcount' });
  const prev = h('button', { class: 'vnav prev', type: 'button', 'aria-label': 'Previous photo', html: '‹' });
  const next = h('button', { class: 'vnav next', type: 'button', 'aria-label': 'Next photo', html: '›' });
  const close = h('button', { class: 'vclose', type: 'button', 'aria-label': 'Close', html: ic.close });
  const lb = h('div', { class: 'lightbox' }, track, cnt, prev, next, close);
  const apply = () => { img.style.transform = `translate(${tx}px, ${ty}px) scale(${sc})`; };
  const clampPan = () => {
    const mx = Math.max(0, (img.clientWidth * sc - lb.clientWidth) / 2), my = Math.max(0, (img.clientHeight * sc - lb.clientHeight) / 2);
    tx = Math.max(-mx, Math.min(mx, tx)); ty = Math.max(-my, Math.min(my, ty));
  };
  const place = (animate) => {
    track.style.transition = animate ? 'transform .3s cubic-bezier(.22,.8,.3,1)' : 'none';
    track.style.transform = `translateX(calc(${-i * 100}% + ${dragX}px))`;
  };
  const show = (n, animate = true) => {
    const ni = Math.max(0, Math.min(urlsL.length - 1, n));
    if (ni !== i || !img) { img.style.transform = ''; }
    i = ni; img = imgs[i]; sc = 1; tx = ty = 0; dragX = 0; apply(); place(animate);
    cnt.textContent = urlsL.length > 1 ? `${i + 1} / ${urlsL.length}` : '';
    prev.style.display = urlsL.length > 1 && i > 0 ? '' : 'none'; next.style.display = urlsL.length > 1 && i < urlsL.length - 1 ? '' : 'none';
  };
  const zoomTo = (v) => { sc = Math.max(1, Math.min(6, v)); if (sc === 1) tx = ty = 0; clampPan(); apply(); };
  const end = () => {
    if (viewerEnd === end) viewerEnd = null;
    lb.remove(); document.removeEventListener('keydown', key);
    const eat = (ev) => { ev.stopPropagation(); ev.preventDefault(); }; // the tap that closed the viewer must not hit whatever is behind it
    document.addEventListener('click', eat, true); setTimeout(() => document.removeEventListener('click', eat, true), 450);
  };
  const key = (e) => { if (e.key === 'Escape') end(); else if (e.key === 'ArrowLeft') show(i - 1); else if (e.key === 'ArrowRight') show(i + 1); else if (e.key === '+' || e.key === '=') zoomTo(sc * 1.4); else if (e.key === '-') zoomTo(sc / 1.4); };
  document.addEventListener('keydown', key);
  prev.onclick = (e) => { e.stopPropagation(); show(i - 1); };
  next.onclick = (e) => { e.stopPropagation(); show(i + 1); };
  close.onclick = end;
  lb.addEventListener('wheel', (e) => { e.preventDefault(); zoomTo(sc * (e.deltaY < 0 ? 1.2 : 1 / 1.2)); }, { passive: false });
  // pointer handling: one finger pans (or swipes between photos at 1x), two fingers pinch, double tap zooms
  const ptrs = new Map(); let startD = 0, startSc = 1, sx = 0, sy = 0, moved = 0, lastTap = 0, tDown = 0;
  lb.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.vnav, .vclose')) return;
    lb.setPointerCapture(e.pointerId); ptrs.set(e.pointerId, e); moved = 0; sx = e.clientX; sy = e.clientY; tDown = Date.now();
    if (ptrs.size === 2) { const [a, b] = [...ptrs.values()]; startD = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY); startSc = sc; }
  });
  lb.addEventListener('pointermove', (e) => {
    if (!ptrs.has(e.pointerId)) return;
    const old = ptrs.get(e.pointerId); ptrs.set(e.pointerId, e);
    if (ptrs.size === 2) { const [a, b] = [...ptrs.values()]; zoomTo(startSc * (Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) / (startD || 1))); moved = 99; return; }
    moved += Math.abs(e.clientX - old.clientX) + Math.abs(e.clientY - old.clientY);
    if (sc > 1) { tx += e.clientX - old.clientX; ty += e.clientY - old.clientY; clampPan(); apply(); }
    else if (urlsL.length > 1 && Math.abs(e.clientX - sx) > Math.abs(e.clientY - sy)) { // finger-following swipe between photos
      let d = e.clientX - sx; if ((i === 0 && d > 0) || (i === urlsL.length - 1 && d < 0)) d *= 0.3;
      dragX = d; place(false);
    }
  });
  lb.addEventListener('pointerup', (e) => {
    if (!ptrs.has(e.pointerId)) return;
    const wasPinch = ptrs.size > 1;
    ptrs.delete(e.pointerId);
    if (ptrs.size || wasPinch) return;
    const dx = e.clientX - sx, dy = e.clientY - sy;
    if (sc === 1 && dragX) { const dt = Math.max(1, Date.now() - tDown), go = (Math.abs(dx) > Math.min(50, lb.clientWidth * 0.1) || Math.abs(dx) / dt > 0.25) && Math.abs(dx) > Math.abs(dy); dragX = 0; return show(go ? i + (dx < 0 ? 1 : -1) : i); } // a short or quick flick is enough
    if (moved < 8) {
      const now = Date.now();
      if (e.target === img && now - lastTap < 320) { zoomTo(sc > 1 ? 1 : 2.5); lastTap = 0; return; }
      lastTap = now;
      if (!e.target.closest('.vimg') && sc === 1) end(); // tap on the dark background closes
    }
  });
  lb.addEventListener('pointercancel', (e) => { ptrs.delete(e.pointerId); if (dragX) { dragX = 0; place(true); } });
  document.body.append(lb);
  viewerEnd = end;
  show(i, false);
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
  if (rec.type !== 'media' || rec.kind !== 'image') el.addEventListener('dblclick', () => setReaction(rec, quickRx()[0]));
}
const quickRx = () => (Array.isArray(S.settings.qr) && S.settings.qr.length === QUICK_REACTIONS.length ? S.settings.qr : QUICK_REACTIONS);
function pickEmoji(onPick) {
  const body = h('div', { class: 'emoji-pick' }, Object.entries(EMOJI).map(([k, list]) => h('div', {}, list.map((e) => h('button', { type: 'button', onclick: () => { sh.close(); onPick(e); } }, e)))));
  const sh = openSheet('Choose emoji', body);
}
function showMsgMenu(rec, el) {
  const myRole = roleOf(rec.conv);
  const r = el.getBoundingClientRect();
  const wrap = h('div', { class: 'ctx-wrap', onpointerdown: (e) => { if (e.target === wrap) close(); } });
  const close = () => { wrap.classList.remove('in'); setTimeout(() => wrap.remove(), 200); };
  const rx = h('div', { class: 'ctx-rx rx glass' }, quickRx().map((e, i) => { const b = h('button', { class: (rec.liked_by || {})[myRole] === e ? 'sel' : '', onclick: () => { if (b._lp) return; close(); setReaction(rec, e); } }, e); longPress(b, () => pickEmoji(async (n) => { const q = quickRx().slice(); q[i] = n; S.settings.qr = q; await saveSettings(); b.textContent = n; })); return b; }));
  const acts = h('div', { class: 'acts glass' },
    rec.type !== 'locked' && h('button', { onclick: () => { close(); startReply(rec); } }, h('span', { html: ic.reply }), 'Reply'),
    rec.mine && rec.type === 'text' && rec.status !== 'sending' && h('button', { onclick: () => { close(); startEdit(rec); } }, h('span', { html: ic.edit || ic.reply }), 'Edit'),
    rec.type === 'text' && h('button', { onclick: () => { close(); navigator.clipboard && navigator.clipboard.writeText(rec.text).then(() => toast('Copied')); } }, h('span', { html: ic.copy }), 'Copy'),
    rec.type !== 'locked' && h('button', { onclick: () => { close(); openForward(rec); } }, h('span', { html: ic.forward }), 'Forward'),
    h('button', { onclick: () => { close(); setPin(rec); } }, h('span', { html: ic.pushpin }), rec.pinned ? 'Unpin' : 'Pin'),
    h('button', { class: 'del', onclick: () => { close(); deleteMsg(rec, false); } }, h('span', { html: ic.trash }), 'Delete for me'),
    (rec.mine || (isMx(rec.conv) && rec.eid && isGroupConv(rec.conv))) && h('button', { class: 'del', onclick: () => { close(); deleteMsg(rec, true); } }, h('span', { html: ic.trash }), rec.mine ? 'Delete for everyone' : 'Delete for everyone (moderator)'));
  const ctx = h('div', { class: 'ctx' }, rx, acts);
  const w = 240;
  let left = rec.mine ? r.right - w : r.left;
  left = Math.max(10, Math.min(left, innerWidth - w - 10));
  let top = Math.max(56, r.top - 60);
  const total = 60 + (rec.type === 'text' ? 7 : 5) * 46 + 20;
  if (top + total > innerHeight - 10) top = Math.max(10, innerHeight - total - 10);
  ctx.style.left = left + 'px'; ctx.style.top = top + 'px';
  wrap.addEventListener('selectstart', (e) => e.preventDefault());
  wrap.addEventListener('contextmenu', (e) => e.preventDefault());
  window.getSelection && window.getSelection().removeAllRanges(); // the long press must not leave a text selection behind
  wrap.append(ctx); document.body.append(wrap);
  requestAnimationFrame(() => wrap.classList.add('in'));
}
// ---- pin / forward
async function setPin(rec, on = !rec.pinned, remote = false) {
  rec.pinned = !!on || undefined; if (!rec.pinned) delete rec.pinned;
  await db.msgPut(rec); updateRow(rec); renderPinBar();
  if (!remote) sendCtrl(rec.conv, { op: 'pin', id: rec.id, on: !!on });
}
let pinIdx = 0;
function renderPinBar() {
  if (!V.msgsEl) return;
  let bar = V.msgsEl.querySelector('.pinbar');
  const pins = [...V.recs.values()].filter((r) => r.pinned).sort((a, b) => a.ts - b.ts);
  if (!pins.length) { bar && bar.remove(); return; }
  pinIdx = ((pinIdx % pins.length) + pins.length) % pins.length;
  const r = pins[pinIdx];
  if (!bar) { bar = h('button', { type: 'button', class: 'pinbar glass' }); V.msgsEl.prepend(bar); }
  bar.onclick = () => {
    const row = V.msgsEl.querySelector(`.row[data-id="${r.id}"]`);
    if (row) { row.scrollIntoView({ block: 'center', behavior: 'smooth' }); row.classList.add('flash'); setTimeout(() => row.classList.remove('flash'), 1200); }
    pinIdx = (pinIdx + 1) % pins.length; setTimeout(renderPinBar, 300);
  };
  bar.replaceChildren(h('span', { html: ic.pushpin }), h('span', { class: 'ptxt' }, snipOf(r) || 'Message'), ...(pins.length > 1 ? [h('span', { class: 'pcnt' }, `${pinIdx + 1}/${pins.length}`)] : []));
}
function openForward(rec) {
  const items = sideItems().filter((u) => !isRoom(u.username));
  const sh = openSheet('Forward to…', h('div', { class: 'list' }, items.map((u) => h('button', { class: 'item', onclick: async () => { sh.close(); await forwardTo(rec, u.username); } },
    h('div', { class: 'avwrap' }, avatarEl(u, 44)), h('div', { class: 'meta' }, h('div', { class: 'name' }, h('span', { class: 'nm' }, u.displayName || u.username)))))), { center: true });
}
async function forwardTo(rec, conv) {
  if (S.me.isAdmin && !isMx(conv) && !(await db.keyGet(conv))) return toast('Enter their password first (open that chat)');
  const base = { id: newId(), conv, mine: true, ts: Date.now(), status: 'sending', liked_by: {} };
  try {
    if (rec.type === 'text') await addOutgoing({ ...base, type: 'text', text: rec.text });
    else if (rec.type === 'gif') await addOutgoing({ ...base, type: 'gif', kind: rec.kind, url: rec.url, thumb: rec.thumb, w: rec.w, h: rec.h, title: rec.title });
    else if (rec.type === 'loc') await addOutgoing({ ...base, type: 'loc', lat: rec.lat, lon: rec.lon, acc: rec.acc });
    else if (rec.type === 'media') {
      const blob = await db.blobGet(rec.id);
      if (!blob) return toast('That file is no longer on this device');
      await sendMedia(rec.kind, blob, { name: rec.name, w: rec.w, h: rec.h, dur: rec.dur, mime: rec.mime, conv });
    } else return toast('Cannot forward this');
    toast('Forwarded');
  } catch { toast('Could not forward'); }
}
async function setReaction(rec, emoji) {
  const role = roleOf(rec.conv);
  rec.liked_by = rec.liked_by || {};
  const next = rec.liked_by[role] === emoji ? null : emoji;
  if (next) rec.liked_by[role] = next; else delete rec.liked_by[role];
  await db.msgPut(rec); updateRow(rec);
  sendCtrl(rec.conv, { op: 'react', id: rec.id, emoji: next });
}
// a message removed from the room stays visible as "Message deleted" (like Element), for everybody
async function mxTombstone(rec) {
  const t = { id: rec.id, conv: rec.conv, mine: rec.mine, ts: rec.ts, eid: rec.eid, sender: rec.sender, nick: rec.nick, type: 'text', text: '🚫 Message deleted', redacted: true, status: rec.status, liked_by: {} };
  await db.msgPut(t); await db.blobDel(rec.id); urls.delete(rec.id);
  if (V.conv === rec.conv) { const old = V.msgsEl.querySelector(unitSel(rec)); V.recs.set(t.id, t); if (old) replaceUnit(old, t); }
  renderSidebar();
}
async function deleteMsg(rec, everyone) {
  const list = [rec];
  for (const r of list) {
    if (everyone && isMx(r.conv) && r.eid) {
      try { await mx.redact(mxRoomOf(r.conv), r.eid); } catch (ex) { toast(r.mine ? 'Could not remove it from the room' : 'You are not allowed to delete this for everyone'); continue; }
      await mxTombstone(r); continue;
    }
    if (everyone && r.mine) cancelled.add(r.id);
    await db.msgDelete(r.id); await db.blobDel(r.id); urls.delete(r.id);
    removeRow(r.id);
    if (everyone && isMx(r.conv) && r.eid) { mx.redact(mxRoomOf(r.conv), r.eid).catch((ex) => toast(r.mine ? 'Could not remove it from the room' : 'You are not allowed to delete this for everyone')); }
    if (everyone && r.mine) { api.retract(r.id).catch(() => {}); sendCtrl(r.conv, { op: 'del', id: r.id }); }
  }
  renderSidebar();
}

// ======================================================= composer
let taiItem, p2pItem, pollItem;
const syncPollItem = () => { if (pollItem) pollItem.style.display = V.conv && isMx(V.conv) ? '' : 'none'; };
const syncP2pItem = () => { if (p2pItem) p2pItem.style.display = S.settings.p2pAuto === false ? '' : 'none'; };
function buildComposer() {
  const wrap = h('div', { class: 'composer-wrap' });
  drawerEl = h('div', { class: 'drawer glass' });
  taiItem = h('button', { type: 'button', onclick: () => { menuEl.classList.remove('open'); setTextAsImage(!textAsImage); } });
  menuEl = h('div', { class: 'menu glass' },
    isTouch && menuItem(ic.image, 'Take picture', () => pickFile('image/*', 'environment')),
    menuItem(ic.image, 'Photo or video', () => pickFile('image/*,video/*')),
    menuItem(ic.file, 'File', () => pickFile('')),
    (pollItem = menuItem(ic.poll || ic.file, 'Poll', openPollSheet)),
    menuItem(ic.pin, 'Location', shareLocation),
    rtc.supported && (p2pItem = menuItem(ic.p2p, 'Send directly (P2P)', pickDirect)),
    menuItem(ic.gif, 'GIF', () => openDrawer('gifs')),
    menuItem(ic.sticker, 'Sticker', () => openDrawer('stickers')),
    taiItem);
  setTaiLabel(); syncP2pItem();
  inputEl = h('textarea', { rows: 1, placeholder: textAsImage ? 'Message (sent as image)' : 'Message', enterkeyhint: 'send', autocapitalize: 'sentences' });
  inputEl.addEventListener('input', () => { autoGrow(); syncSend(); mxTypePing(); if (menuEl && menuEl.classList.contains('open')) menuEl.classList.remove('open'); });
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
  wrap.style.display = 'none';
  replyBar = h('div', { class: 'replybar glass', style: { display: 'none' } });
  wrap.insertBefore(replyBar, form);
  toBottomBtn = h('button', { type: 'button', class: 'to-bottom', 'aria-label': 'Scroll to the newest message', html: ic.down, onclick: () => { hideToBottom(); V.pinned = true; V.forceUntil = Date.now() + 500; V.msgsEl.scrollTo({ top: V.msgsEl.scrollHeight, behavior: 'smooth' }); } });
  toBottomBtn.addEventListener('pointerdown', (e) => e.preventDefault()); // keep the keyboard open
  wrap.append(toBottomBtn);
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
function syncSend() { const has = !!inputEl.value.trim(); if (!has) mxTypeStop(); sendBtn.classList.toggle('mic', !has); sendBtn.innerHTML = has ? ic.send : ic.mic; }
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
  const keepPlace = rec.mine && V.replyTo && V.replyTo.conv === rec.conv && !S.settings.replyScroll;   // replying with "scroll down when replying" off: stay where you are
  if (keepPlace) { V.keepUntil = Date.now() + 6000; V.pinned = false; V.forceUntil = 0; }
  if (V.replyTo && V.replyTo.conv === rec.conv && rec.mine) { rec.reply = { id: V.replyTo.id, mineQuoted: V.replyTo.mine, snip: V.replyTo.snip }; clearReply(); }
  await db.msgPut(rec);
  if (V.conv === rec.conv) {
    if (keepPlace) { V.keepUntil = Date.now() + 6000; V.pinned = false; V.forceUntil = 0; addRow(rec, { animate: 'out' }); showToBottom(); }
    else { V.pinned = true; V.forceUntil = Date.now() + 5000; // images/GIFs load a moment later; keep following
      addRow(rec, { animate: 'out' }); V.stick(); } }
  renderSidebar();
  transmit(rec);
}
// The admin can only write to users whose key is on this device.
async function ensureKey() {
  if (!S.me.isAdmin || isMx(V.conv) || (await db.keyGet(V.conv))) return true;
  openExistingSheet(V.conv);
  return false;
}
async function sendText() {
  const text = inputEl.value.trim();
  if (!text || !V.conv) return;
  if (!(await ensureKey())) return;
  const conv = V.conv;
  if (V.edit) return doEdit(text);
  if (V.replyTo && !S.settings.replyScroll) { V.keepUntil = Date.now() + 6000; V.pinned = false; V.forceUntil = 0; }   // the composer shrinking must not drag the chat down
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

function pickFile(accept, capture) {
  const input = h('input', { type: 'file', multiple: !capture, accept, ...(capture ? { capture } : {}), style: { display: 'none' } });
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
  // Matrix chats go direct too when the Intersect server is set up (it provides the TURN relay) and they are not known to be offline.
  // Matrix groups and rooms never do.
  const mxDirect = isMx(conv) && !(mxRooms[mxRoomOf(conv)] || {}).group && !!getCreds() && ((mxPres[mxPeerOf(conv)] || {}).state || 'unknown') !== 'offline';
  const viaP2p = rtc.supported && S.settings.p2pAuto !== false && !isRoom(conv) && (isMx(conv) ? mxDirect : rtc.isOnline(conv));
  if (viaP2p) { // peer is online and direct transfer is on: send straight device-to-device, fall back to the server per file
    const rest = []; let p2pFailed = false;
    for (const f of files) {
      let blob = f, name = f.name, send = f;
      if (f.type.startsWith('image/')) { try { const c = await compressImage(f); blob = c.blob; send = c.blob; name = c.blob.name || f.name; } catch {} }
      if (p2pFailed) { rest.push(f); continue; }   // the peer did not answer: send the remaining files through the server
      const ok = await rtc.sendFile(conv, send, { auto: true, name, wait: isMx(conv) ? 7000 : undefined });
      if (!ok) { rest.push(f); p2pFailed = true; }
    }
    if (!rest.length) return;
    files = rest;
  }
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
    rec_ = new VoiceRecorder(); await rec_.start(S.settings.micBoost, S.settings.micPitch);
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
const getKey = (conv) => db.keyGet(S.me.isAdmin || isMx(conv) ? conv : S.me.username);

let slots = 2;
const waiters = [];
const acquire = () => (slots > 0 ? (slots--, Promise.resolve()) : new Promise((r) => waiters.push(r)));
const release = () => { const w = waiters.shift(); if (w) w(); else slots++; };

async function transmit(rec) {
  if (inflight.has(rec.id) || (!getCreds() && !isMx(rec.conv))) return;
  inflight.add(rec.id);
  let held = false;
  if (isMx(rec.conv)) {
    try { await mxTransmit(rec); if (rec.type === 'media') Batch.done++; }
    catch (e) { if (e.status === 0) { if (rec.type === 'media') setProgress(rec, rec.progress || 0, 'offline'); } else { rec.status = 'failed'; await db.msgPut(rec); updateRow(rec); updateSendBar(); toast(e.status === 413 ? 'File too large for your Matrix server' : 'Could not send over Matrix'); } }
    finally { inflight.delete(rec.id); }
    return;
  }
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
    if (cancelled.has(rec.id) || !(await db.msgGet(rec.id))) { api.retract(rec.id).catch(() => {}); return; } // deleted while uploading: never send it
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
    if (rec.reply) payload.reply = { id: rec.reply.id, by: rec.reply.mineQuoted ? 'me' : 'peer', snip: rec.reply.snip };
    await api.send({ id: rec.id, conv: rec.conv, body: await encryptJson(key, payload, rec.id), media: isMedia });
    if (cancelled.has(rec.id) || !(await db.msgGet(rec.id))) { api.retract(rec.id).catch(() => {}); sendCtrl(rec.conv, { op: 'del', id: rec.id }); return; } // deleted while the send was in flight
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
  if (isMx(conv)) return mxCtrl(conv, payload);
  const key = await getKey(conv);
  if (!key) return;
  const id = newId();
  const body = await encryptJson(key, { t: 'ctrl', ts: Date.now(), ...payload }, id);
  try { await api.send({ id, conv, body }); }
  catch (e) { if (e.status === 0) { const q = (await db.kvGet('ctrlq')) || []; q.push({ id, conv, body }); await db.kvSet('ctrlq', q); } else handleApiError(e); }
}

async function flushOutbox() {
  if (!S.me || (!getCreds() && !S.me.matrixOnly)) return;
  const q = getCreds() && !S.me.matrixOnly ? (await db.kvGet('ctrlq')) || [] : [];
  if (q.length) { await db.kvSet('ctrlq', []); for (const c of q) { try { await api.send(c); } catch (e) { if (e.status === 0) { const k = (await db.kvGet('ctrlq')) || []; k.push(c); await db.kvSet('ctrlq', k); } } } }
  const convs = [...(S.me.matrixOnly ? [] : S.me.isAdmin ? S.users.map((u) => u.username) : [S.me.username]), ...Object.keys(mxRooms).map((id) => MX + id)];
  for (const c of convs) for (const r of await db.msgsByConv(c, 40)) if (r.mine && r.status === 'sending') transmit(r);
}

// Receiving: pull -> decrypt -> store -> (media: download + decrypt) -> ack. Server copy is deleted on ack.
let pulling = false, again = false;
let pullStart = 0;
let lastPull = 0, lastProfiles = 0;
async function pullInbox() {
  if (!S.me || S.me.matrixOnly || !getCreds() || S.locked) return;
  if (pulling && Date.now() - pullStart < 45000) { again = true; return; } // a stuck pull (stalled request) must not block the queue forever
  pulling = true; pullStart = lastPull = Date.now();
  try {
    do {
      again = false;
      // Conversations we can't decrypt yet are skipped (and stay on the server) so they can't block the queue.
      const skip = new Set(noKeyConvs);
      if (S.me.isAdmin) for (const u of S.users) if (!(await db.keyGet(u.username))) skip.add(u.username);
      let { messages } = await api.inbox([...skip]);
      // a brand-new user (e.g. a Google sign-up) isn't in our list yet: refresh it so its key can be derived
      if (S.me.isAdmin && messages.some((m) => !S.users.some((u) => u.username === m.conv))) {
        await refreshUsers();
        const skip2 = new Set(noKeyConvs);
        for (const u of S.users) if (!(await db.keyGet(u.username))) skip2.add(u.username);
        ({ messages } = await api.inbox([...skip2]));
      }
      const ok = [];
      for (const m of messages) { try { if (await processIncoming(m)) ok.push(m.id); } catch (e) { if (e && e.status === 401) throw e; } } // one bad message never blocks the rest
      if (ok.length) await api.ack(ok);
      if (messages.length >= 50 && ok.length) again = true;
    } while (again);
  } catch (e) { handleApiError(e); }
  finally { pulling = false; }
}

// Current key first, then keys from before a password change.
async function keysFor(conv) {
  const name = S.me.isAdmin || isMx(conv) ? conv : S.me.username;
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
  if (await tombHas(m.conv + ':' + m.id)) return true; // the sender already deleted it for everyone: drop it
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
  const echo = !!m.echo; // sent by this account from another device
  const peerRole = echo ? 'a' : S.me.isAdmin ? 'u' : 'a';
  if (p.t === 'ctrl') {
    const r = await db.msgGet(p.id);
    if (r && r.conv === m.conv) {
      if (p.op === 'react') { r.liked_by = r.liked_by || {}; if (p.emoji) r.liked_by[peerRole] = String(p.emoji).slice(0, 8); else delete r.liked_by[peerRole]; await db.msgPut(r); if (V.conv === m.conv) updateRow(r); }
      else if (p.op === 'pin') { r.pinned = p.on ? true : undefined; if (!r.pinned) delete r.pinned; await db.msgPut(r); if (V.conv === m.conv) { updateRow(r); renderPinBar(); } }
      else if (p.op === 'edit' && r.type === 'text' && (echo ? r.mine : !r.mine) && typeof p.text === 'string') { r.text = p.text.slice(0, 8000); r.edited = true; await db.msgPut(r); if (V.conv === m.conv) updateRow(r); }
      else if (p.op === 'del' && (echo ? r.mine : !r.mine)) { await db.msgDelete(p.id); await db.blobDel(p.id); if (V.conv === m.conv) removeRow(p.id); renderSidebar(); }
    } else if (!r && p.op === 'del' && !echo) await tombAdd(m.conv + ':' + String(p.id)); // delete arrived before the message itself
    return true;
  }
  const rec = { id: m.id, conv: m.conv, mine: echo, ts: Number(p.ts) || m.createdAt, type: p.t, liked_by: {}, ...(echo ? { status: 'sent', progress: 1, uploaded: true } : {}) };
  if (isRoom(m.conv) && p.nick) rec.nick = String(p.nick).slice(0, 24);
  { const rp = cleanReply(p.reply, echo); if (rp) rec.reply = rp; }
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
      try { const bl = await decryptFile(key, await api.download(m.conv, m.id), m.id, rec.mime); await db.blobSet(rec.id, bl); autoSave(rec, bl); }
      catch (e) {
        if (e.status === 0) return false;                  // offline: retry later, don't ack
        if (e.status === 404) rec.expired = true;          // R2 object aged out (24 h lifecycle)
        else if (e.name === 'OperationError' || e.message === 'bad format') { if (!S.me.isAdmin) { wrongPassword(); return false; } rec.expired = true; }
        else return false;
      }
    } else rec.expired = true;
  } else rec.type = 'bad';
  await db.msgPut(rec);
  const open = V.conv === m.conv, seen = open && document.visibilityState === 'visible' && (!native || document.hasFocus());
  if (open) { const near = V.msgsEl.scrollHeight - V.msgsEl.scrollTop - V.msgsEl.clientHeight < 160; if (near || !seen) V.pinned = true; addRow(rec, { animate: seen ? 'in' : null }); V.stick(); }
  if (!seen && !echo) { S.unread[m.conv] = (S.unread[m.conv] || 0) + 1; db.kvSet('unread', S.unread); updateBadge(); playPing(); notifyNative(m.conv, m.conv, rec); }
  renderSidebar();
  return true;
}

// ======================================================= calls + direct transfer
// Incoming-message sound (the OS plays its own for push notifications; this covers the open app, e.g. on a PC)
let sndCtx = null, lastPing = 0;
const unlockSound = () => { try { sndCtx = sndCtx || new (window.AudioContext || window.webkitAudioContext)(); if (sndCtx.state === 'suspended') sndCtx.resume(); } catch {} };
['pointerdown', 'keydown'].forEach((ev) => window.addEventListener(ev, unlockSound, { passive: true }));
// ---- Android app: push wake-ups. Firebase when this APK was built with google-services.json AND the server has a Firebase key; otherwise UnifiedPush (a distributor app such as ntfy on the phone, nothing needed on the server);
// otherwise a check every 10 minutes.
let fcmToken = '', upEp = '', upProblem = '', fcmWhy = '';
const setPushStatus = (t) => { try { localStorage.setItem('push_status', t); } catch {} };
const pushStatus = () => { try { return localStorage.getItem('push_status') || ''; } catch { return ''; } };
async function registerFcmToken(token, base) {
  let ok = false;
  if (getCreds()) { try { await api.fcmRegister(token); ok = true; } catch (e) { setPushStatus('Firebase: the server refused the device (' + (e.message || e.status) + ')'); } }
  if (mx.account()) { try { await mx.setPusher(token, base + '/_matrix/push/v1/notify'); ok = true; } catch {} }
  return ok;
}
async function setupFcm() {
  if (!native) return false;
  const why = (t) => { fcmWhy = t; return false; };
  const token = await nat.fcmToken();
  if (!token) return why(/no firebase in this build/.test(nat.fcmError) ? 'this APK was built without google-services.json' : nat.fcmError || 'no token');
  const base = getBase(); if (!base) return why('no Intersect server set (Settings → Intersect account)');
  const c = await fetch(base + '/api/config', { cache: 'no-store' }).then((r) => r.json()).catch(() => null);
  if (!c) return why('could not reach the Intersect server');
  if (!c.fcm) return why('the Intersect server has no Firebase key (secret FCM_SERVICE_ACCOUNT missing or invalid)');
  fcmToken = token;
  const ok = await registerFcmToken(token, base);
  if (ok) { fcmWhy = 'active'; setPushStatus('Firebase: active'); } else why('the server refused this device');
  return ok;
}
async function registerUpEndpoint(ep) {
  if (!ep) return false;
  let ok = false, problem = '';
  if (getCreds()) { try { await api.upRegister(ep); ok = true; } catch (e) { problem = 'the Intersect server refused this device (' + (e.status || e.message || 'error') + ')'; } }
  if (mx.account()) {
    try {
      // a distributor that is itself a Matrix gateway can be used directly; otherwise the public UnifiedPush rewrite gateway forwards to it
      let url = 'https://matrix.gateway.unifiedpush.org/_matrix/push/v1/notify';
      try { const j = await fetch(ep).then((r) => r.json()); if (j && j.unifiedpush && j.unifiedpush.gateway === 'matrix') url = ep; } catch {}
      await mx.setPusher(ep, url, 'app.intersect.messenger.up'); ok = true;
    } catch (e) { problem = problem || 'the Matrix server refused the push registration (' + (e.status || e.message || 'error') + ')'; }
  }
  upProblem = ok ? problem : problem; // a partial failure is still shown
  return ok;
}
async function setupUp() {
  const st = await nat.upDistributors();
  if (!st.list.length) { setPushStatus('UnifiedPush: no distributor app installed (install ntfy); checking every 10 minutes instead'); return false; }
  let cur = st.list.some((d) => d.pkg === st.current) ? st.current : '';
  if (!cur) { cur = st.list[0].pkg; await nat.upRegister(cur); setPushStatus('UnifiedPush: waiting for ' + st.list[0].label + '…'); return false; } // the endpoint arrives through onUpEndpoint
  if (!st.endpoint) { await nat.upRegister(cur); setPushStatus('UnifiedPush: waiting for the distributor…'); return false; }
  upEp = st.endpoint;
  const ok = await registerUpEndpoint(st.endpoint);
  setPushStatus(ok ? 'UnifiedPush: active' + (upProblem ? ' – but ' + upProblem : '') : upProblem ? 'UnifiedPush: ' + upProblem : 'UnifiedPush: log in to an Intersect account or Matrix to register this device');
  return ok;
}
// Fallback: no permanent notification; Android wakes the app about every 10 minutes to check for new messages (no calls).
function pollCfg() {
  const c = {}; const m = mx.pollInfo(); if (m) c.mx = m;
  const cr = getCreds(); if (cr && S.me && !S.me.matrixOnly) c.is = { base: getBase(), user: cr.username, auth: cr.authToken, dev: getDevice() };
  return c.mx || c.is ? c : null;
}
function bgPoll(on) { nat.poll(on ? pollCfg() : null); }
async function dropPush() { // leaving Firebase / UnifiedPush: forget this device everywhere
  try {
    if (fcmToken) { if (getCreds()) await api.fcmUnregister(fcmToken).catch(() => {}); if (mx.account()) await mx.removePusher(fcmToken, 'app.intersect.messenger').catch(() => {}); fcmToken = ''; }
    const st = await nat.upDistributors(); const ep = upEp || st.endpoint;
    if (ep) { if (getCreds()) await api.upUnregister(ep).catch(() => {}); if (mx.account()) await mx.removePusher(ep, 'app.intersect.messenger.up').catch(() => {}); }
    if (st.current) await nat.upUnregister();
    upEp = '';
  } catch {}
}
let pushListening = false;
async function nativeBoot() {
  nat.permissions();
  if (!pushListening) {
    pushListening = true;
    nat.onFcmToken((t) => { if (t && t !== fcmToken) { fcmToken = t; registerFcmToken(t, getBase()); } });
    nat.onUpEndpoint(async (ep) => { if (ep) { upEp = ep; const ok = await registerUpEndpoint(ep); setPushStatus(ok ? 'UnifiedPush: active' + (upProblem ? ' – but ' + upProblem : '') : upProblem ? 'UnifiedPush: ' + upProblem : 'UnifiedPush: log in to register this device'); bgPoll(!ok); } });
  }
  const pref = (S.settings && S.settings.push) || 'auto'; // 'auto' = Firebase if available, else UnifiedPush; 'up' = UnifiedPush only; 'none' = check every 10 minutes only
  setPushStatus('');
  try {
    let ok = false;
    if (pref === 'none') { await dropPush(); setPushStatus('Checking for messages every 10 minutes'); }
    else {
      if (pref === 'auto') ok = await setupFcm().catch(() => false);
      if (!ok) ok = await setupUp().catch(() => false);
      if (!ok && !pushStatus()) setPushStatus('Checking for messages every 10 minutes');
    }
    bgPoll(!ok); // the 10-minute check only runs while no push channel works
  } catch { bgPoll(true); }
}
async function openPushSettings() {
  const s = S.settings; const err = h('div', { class: 'muted' }); const body = h('div', {});
  const pref = s.push || 'auto';
  const st = await nat.upDistributors();
  const choice = (val, title, sub) => h('button', { class: 'btn ' + (pref === val ? '' : 'ghost'), style: { width: '100%', textAlign: 'left', margin: '4px 0' }, onclick: async () => { s.push = val; await saveSettings(); await nativeBoot(); sh.close(); openPushSettings(); } }, title + (sub ? ' – ' + sub : ''));
  body.append(
    h('p', { class: 'muted' }, 'How the Android app is woken up when a message or call arrives while it is closed. Nothing readable is ever sent through these services.'),
    choice('auto', 'Automatic', 'Firebase if this app and the server have it, otherwise UnifiedPush'),
    choice('up', 'UnifiedPush only', 'your own distributor app, e.g. ntfy, no Google'),
    choice('none', 'Check every 10 minutes', 'no push service; no permanent notification; calls do not ring'));
  if (pref !== 'none') {
    body.append(h('div', { class: 'sec' }, 'UnifiedPush distributor app'));
    if (!st.list.length) body.append(h('p', { class: 'muted' }, 'No UnifiedPush distributor is installed. Install ntfy (F-Droid or Play Store), open it once, then reopen this app.'));
    for (const d of st.list) body.append(h('button', { class: 'btn ' + (st.current === d.pkg ? '' : 'ghost'), style: { width: '100%', margin: '4px 0' }, onclick: async () => { await nat.upRegister(d.pkg); setPushStatus('UnifiedPush: waiting for ' + d.label + '…'); toast('Registering with ' + d.label); sh.close(); setTimeout(nativeBoot, 1500); } }, d.label));
  }
  body.append(h('div', { class: 'muted', style: { margin: '10px 0' } }, 'Status: ' + (pushStatus() || 'not checked yet')));
  if (pref === 'auto') body.append(h('div', { class: 'muted', style: { margin: '4px 0 10px' } }, 'Firebase: ' + (fcmWhy === 'active' ? 'active' : fcmWhy ? 'not used – ' + fcmWhy : 'not checked yet')));
  if (getCreds()) body.append(h('button', { class: 'btn ghost', style: { width: '100%' }, onclick: async (e) => {
    e.target.disabled = true; err.textContent = 'Sending…';
    try {
      const r = await api.pushTest();
      err.textContent = !r.firebaseDevices && !r.upDevices ? 'No device of this account is registered for push on the Intersect server (' + (pushStatus() || 'no status') + (fcmWhy && fcmWhy !== 'active' ? '; Firebase not used – ' + fcmWhy : '') + '). Matrix chats can still use push without it.' : r.results.map((x) => x.via + ': ' + (x.status >= 200 && x.status < 300 ? 'sent' : 'failed ' + x.status + ' ' + x.detail)).join('\n');
    } catch (ex) { err.textContent = 'Test failed: ' + (ex.message || ex.status); }
    e.target.disabled = false;
  } }, 'Send test push to my devices'), err);
  err.style.whiteSpace = 'pre-wrap';
  const sh = openSheet('Push notifications', body, { center: true });
}
// Android app: a native notification when a message arrives while the app is in the background (no message content, same as the website)
function notifyNative(conv, tag, rec) {
  if (!native || S.settings.notify === false || (document.visibilityState === 'visible' && document.hasFocus()) || isMuted(conv)) return;   // split screen: visible but not focused still notifies
  if (S.settings.hideBody !== false || !rec) return nat.notify('Intersect Messenger', 'New message', tag || conv);
  // body shown: sender name and the message (media shows what it is)
  const who = (convPeer(conv) || {}).displayName || 'Intersect Messenger';
  const what = rec.type === 'text' ? String(rec.text || '').slice(0, 200) : rec.kind === 'image' ? '📷 Photo' : rec.kind === 'video' ? '🎬 Video' : rec.kind === 'audio' ? '🎤 Voice message' : rec.type === 'media' ? '📎 File' : 'New message';
  nat.notify(who, what, tag || conv);
}
// Android app: save received photos and videos to the gallery when the setting is on
function autoSave(rec, blob) {
  if (!native || !S.settings.autoSave || !blob || !(rec.kind === 'image' || rec.kind === 'video')) return;
  nat.saveToGallery(blob, rec.name || (rec.kind === 'video' ? 'video.mp4' : 'photo.jpg'));
}
function playPing() {
  if (S.settings.sound === false || Date.now() - lastPing < 800) return;
  lastPing = Date.now();
  try {
    unlockSound(); if (!sndCtx || sndCtx.state !== 'running') return;
    const t = sndCtx.currentTime, g = sndCtx.createGain(); g.connect(sndCtx.destination);
    g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.18, t + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.45);
    [880, 1320].forEach((f, i) => { const o = sndCtx.createOscillator(); o.type = 'sine'; o.frequency.value = f; o.connect(g); o.start(t + i * 0.12); o.stop(t + 0.45); });
  } catch {}
}
const rtc = createRtc({
  callBlock: () => (native && S.me && S.me.matrixOnly && !getCreds() ? 'You need to log in to an Intersect server to use calls (Settings → Intersect account).' : ''),
  send: (o) => { if (isMx(o.to)) return mxSig(o); const ws = S.ws; if (ws && ws.readyState === 1) { ws.send(JSON.stringify(o)); return true; } return false; },
  keys: async (conv) => { const k = await keysFor(conv); return isMx(conv) ? [...k, await mxCallKey(conv)] : k; },
  alwaysOnline: (conv) => isMx(conv),
  micGain: () => S.settings.micBoost || 1,
  micPitch: () => Number(S.settings.micPitch) || 0,
  setMic: async ({ gain, pitch }) => { S.settings.micBoost = gain; S.settings.micPitch = pitch; await db.kvSet('settings', S.settings); },
  ice: () => (getCreds() ? api.rtcIce() : api.rtcIcePublic()), // the Intersect server this page is served from provides the TURN relay
  name: (conv) => { try { return profileOf(conv).displayName || conv; } catch { return conv; } },
  onFile: (f) => p2pFile(f),
  autoAccept: () => S.settings.p2pAuto !== false,
  busy: () => myStatus() === 'busy',
  callLog: (o) => logCall(o),
  bgDefault: () => !!S.settings.bgRemove,
  changed: () => { if (S.conv && headEl) renderHead(S.conv); },
});
const callText = (r) => {
  const kind = r.video ? 'Video call' : 'Voice call';
  return { done: `${kind} · ${fmtDur(r.dur || 0)}`, missed: r.video ? 'Missed video call' : 'Missed call', declined: r.dir === 'in' ? 'Declined call' : 'Call declined', noanswer: 'No answer', busy: 'Busy', cancelled: 'Cancelled call' }[r.res] || kind;
};
async function logCall({ conv, dir, video, res, dur }) {
  if (!conv || !S.me) return;
  const rec = { id: 'c' + newId(), conv, mine: dir === 'out', ts: Date.now(), type: 'call', dir, video: !!video, res, dur: dur || 0, liked_by: {}, status: 'sent' };
  await db.msgPut(rec);
  if (V.conv === conv) { addRow(rec); V.stick(); }
  if (res === 'missed' && V.conv !== conv) { S.unread[conv] = (S.unread[conv] || 0) + 1; await db.kvSet('unread', S.unread); updateBadge(); }
  renderSidebar();
}
async function p2pFile({ conv, id, name, mime, size, blob, mine }) {
  const kind = mime.startsWith('image/') ? 'image' : mime.startsWith('video/') ? 'video' : 'file';
  const rec = { id, conv, mine, ts: Date.now(), type: 'media', kind, mime, name, size, w: 0, h: 0, dur: 0, liked_by: {}, p2p: true, ...(mine ? { status: 'sent', progress: 1, uploaded: true } : {}) };
  await db.blobSet(id, blob);
  await db.msgPut(rec);
  const open = V.conv === conv, seen = open && document.visibilityState === 'visible' && (!native || document.hasFocus());
  if (open) { V.pinned = true; addRow(rec, { animate: seen ? (mine ? 'out' : 'in') : null }); V.stick(); }
  if (!mine && !seen) { S.unread[conv] = (S.unread[conv] || 0) + 1; db.kvSet('unread', S.unread); playPing(); }
  renderSidebar();
}
function pickDirect() {
  if (!V.conv) return;
  if (isRoom(V.conv) || (isMx(V.conv) && ((mxRooms[mxRoomOf(V.conv)] || {}).group || !getCreds()))) return toast(isMx(V.conv) && !(mxRooms[mxRoomOf(V.conv)] || {}).group ? 'Login to an Intersect server first (Settings → Intersect account).' : 'Direct transfer is not available here');
  const conv = V.conv;
  const input = h('input', { type: 'file', style: { display: 'none' } });
  input.addEventListener('change', () => { const f = input.files[0]; input.remove(); if (f) rtc.sendFile(conv, f); });
  document.body.append(input); input.click();
}

function connectWS() {
  if (S.ws || !getCreds() || !S.me || S.me.matrixOnly || S.locked) return;
  let ws, hb;
  api.statusHint = myStatus();
  try { ws = new WebSocket(api.wsUrl()); } catch { return; }
  S.ws = ws;
  ws.onopen = () => { pullInbox(); flushOutbox(); if (S.conv) rtc.peek(S.conv); hb = setInterval(() => { try { ws.send('ping'); } catch {} }, 50000); };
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
    if (isMx(conv)) { if (ms) mxMutes[conv] = ms < 0 ? 9e15 : Date.now() + ms; else delete mxMutes[conv]; await db.kvSet('mxmutes', mxMutes); toast(ms ? `Muted ${label}` : 'Unmuted'); renderHead(S.conv); renderSidebar(); sh.close(); return; }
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
    h('button', { class: 'btn danger', style: { width: '100%' }, onclick: () => { sh.close(); deleteUserFlow(conv); } }, 'Delete user')), { center: true });
}
// Works without knowing the user's password (deleting only needs the admin login).
async function deleteUserFlow(conv) {
  if (!confirm(`Delete user "${conv}" and their pending messages? This cannot be undone.`)) return;
  try { await api.deleteUser(conv); await db.keyDel?.(conv); if (S.conv === conv) closeChat(); noKeyConvs.delete(conv); await refreshUsers(); toast('User deleted'); } catch { toast('Could not delete'); }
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
  hideKeyboard();
  const body = h('div', {});
  const sh = openSheet('Settings', body);
  const render = () => {
    const s = S.settings;
    const nameIn = h('input', { class: 'input', value: S.me.displayName || '', placeholder: S.me.matrixOnly ? 'Name' : 'Display name' });
    const nickIn = h('input', { class: 'input', value: S.nick || '', placeholder: 'Nickname', maxlength: 24 });
    const av = h('div', { style: { position: 'relative', cursor: 'pointer' }, onclick: () => {
      const i = h('input', { type: 'file', accept: 'image/*', style: { display: 'none' } });
      i.onchange = async () => { try { const a = await makeAvatar(i.files[0]); if (!S.me.matrixOnly) await api.saveProfile({ avatar: a }); if (mx.account()) await mxSetAvatar(a); S.me.avatar = a; toast('Photo updated'); render(); S.me.isAdmin ? renderSidebar() : renderHead(S.conv); } catch { toast('Could not set photo'); } i.remove(); };
      document.body.append(i); i.click();
    } }, avatarEl(S.me, 72));
    body.replaceChildren(...[
      h('div', { class: 'sec' }, 'Name'),
      S.me.matrixOnly ? h('div', {},
        h('div', { class: 'row-flex' }, av, h('div', { style: { flex: 1 } }, nameIn, h('div', { class: 'muted', style: { marginTop: '6px' } }, 'Tap the photo to change it.'))),
        h('div', { class: 'muted', style: { marginTop: '6px' } }, (mx.account() || {}).userId + ' · visible to the people you chat with'),
        h('button', { class: 'btn ghost', style: { marginTop: '10px' }, onclick: async () => { const n = nameIn.value.trim().slice(0, 34); if (!n) return toast('Enter a name'); try { const base = n.replace(cy.EMOJI_RE, '').trim() || n; await mx.setDisplayName(base); await db.kvSet('mxRoomNames', {}); S.me.displayName = base; await syncCycleName(true, true); toast('Saved'); renderSidebar(); render(); } catch { toast('Could not save'); } } }, 'Save name')) : isRoom(S.me.username) ? h('div', {},
        h('div', { class: 'muted' }, 'Shown next to your messages in the guest room'),
        h('div', { class: 'row-flex', style: { marginTop: '8px' } }, nickIn, h('button', { class: 'btn ghost', onclick: async () => { const n = nickIn.value.trim().slice(0, 24); if (n.length < 2) return toast('Nickname is too short'); S.nick = n; await db.kvSet('nick', n); toast('Saved'); } }, 'Save'))) : null,
      ...(isRoom(S.me.username) || S.me.matrixOnly ? [] : [
      h('div', { class: 'row-flex' }, av, h('div', { style: { flex: 1 } }, nameIn, h('div', { class: 'muted', style: { marginTop: '6px' } }, 'Tap the photo to change it. Name and photo are visible to the other side.'))),
      h('div', { class: 'list-row' }, h('div', {}, h('div', { class: 'muted' }, 'Username (used to log in)'), h('div', { class: 'uname' }, S.me.username)),
        h('button', { class: 'btn ghost', onclick: () => navigator.clipboard.writeText(S.me.username).then(() => toast('Copied')).catch(() => {}) }, 'Copy')),
      h('button', { class: 'btn ghost', style: { marginTop: '10px' }, onclick: async () => { try { await api.saveProfile({ displayName: nameIn.value }); S.me.displayName = nameIn.value.trim() || S.me.username; syncCycleName(true); toast('Saved'); S.me.isAdmin ? renderSidebar() : renderHead(S.conv); } catch { toast('Could not save'); } } }, 'Save name')
      ]),

      h('div', { class: 'sec' }, 'Appearance'),
      h('div', { class: 'seg' }, [['auto', 'Auto'], ['light', 'Light'], ['dark', 'Dark']].map(([v, l]) => h('button', { class: s.theme === v ? 'on' : '', onclick: async () => { s.theme = v; await saveSettings(); render(); } }, l))),
      h('div', { class: 'list-row' }, h('div', {}, h('div', { style: { fontWeight: 600 } }, 'Glass effects'), h('div', { class: 'muted' }, 'Blur and transparency. Looks nicer, but is heavy on some phones.')),
        h('button', { class: 'switch' + (s.glass ? ' on' : ''), role: 'switch', 'aria-checked': String(!!s.glass), onclick: async () => { s.glass = !s.glass; await saveSettings(); render(); } }, h('i', {}))),
      h('div', { class: 'sec' }, 'UI scale'),
      h('div', { class: 'muted' }, 'Size of the whole interface: ' + Math.round((Number(s.uiScale) || 1) * 100) + '%'),
      h('input', { type: 'range', class: 'range', min: 50, max: 250, step: 5, value: Math.round((Number(s.uiScale) || 1) * 100), 'aria-label': 'UI scale',
        oninput: (e) => { e.target.previousSibling.textContent = 'Size of the whole interface: ' + e.target.value + '%'; },
        onchange: async (e) => { s.uiScale = Number(e.target.value) / 100; await saveSettings(); } }),
      h('div', { class: 'sec' }, 'Accent color'),
      h('div', { class: 'swatches' }, ACCENTS.map((c) => h('button', { class: 'sw' + (s.accent === c ? ' on' : ''), style: { background: c }, 'aria-label': c, onclick: async () => { s.accent = c; await saveSettings(); render(); } })),
        h('input', { class: 'sw-color', type: 'color', value: s.accent, 'aria-label': 'Custom color', oninput: (e) => { s.accent = e.target.value; slowApply(); }, onchange: async () => { clearTimeout(slowT); applySettings(); await saveSettings(); render(); } })),
      h('div', { class: 'sec' }, 'Background'),
      h('div', { class: 'bgs' }, BGS.map(([v, l]) => h('button', { class: s.bg === v ? 'on' : '', onclick: async () => {
        if (v === 'image') {
          const i = h('input', { type: 'file', accept: 'image/*', style: { display: 'none' } });
          i.onchange = async () => { const f = i.files[0]; if (!f) return; const { blob } = await compressImage(f, 1920, 0.8).catch(() => ({ blob: f })); await db.blobSet('bg:custom', blob); urls.delete('bg:custom'); s.bg = 'image'; await saveSettings(); render(); i.remove(); };
          document.body.append(i); i.click(); return;
        }
        s.bg = v; await saveSettings(); render();
      } }, h('div', { class: 'thumb' }, v === 'solid' ? h('div', { class: 'pat thumb', style: { background: s.bgColor } }) : h('div', { class: 'pat thumb', 'data-p': v === 'image' ? 'none' : v, style: v === 'aurora' ? { background: `linear-gradient(135deg, rgba(${hexToRgb(s.accent)},.7), rgba(190,90,255,.6), rgba(40,200,220,.5))` } : v === 'image' ? { background: 'linear-gradient(135deg,#556,#889)' } : {} })), h('span', {}, l)))),
      s.bg === 'solid' && h('div', { class: 'row-flex', style: { marginTop: '10px' } }, h('span', { class: 'muted' }, 'Background color'), h('input', { class: 'sw-color', type: 'color', value: s.bgColor, oninput: (e) => { s.bgColor = e.target.value; slowApply(); }, onchange: () => { clearTimeout(slowT); applySettings(); saveSettings(); } })),

      h('div', { class: 'sec' }, 'Notifications'),
      h('div', { class: 'list-row' }, h('div', {}, h('div', { style: { fontWeight: 600 } }, 'Message sound'), h('div', { class: 'muted' }, 'Short sound for new messages while the app is open.')),
        h('button', { class: 'switch' + (s.sound !== false ? ' on' : ''), role: 'switch', 'aria-checked': String(s.sound !== false), onclick: async () => { s.sound = s.sound === false; await saveSettings(); if (s.sound !== false) playPing(); render(); } }, h('i', {}))),
      !native && h('div', { class: 'list-row' }, h('div', {}, h('div', { style: { fontWeight: 600 } }, 'Push notifications'), h('div', { class: 'muted' }, ('Notification' in window ? Notification.permission : 'unsupported'))), h('button', { class: 'btn ghost', onclick: async () => { await enablePush(); render(); } }, 'Enable')),
      native && h('div', { class: 'list-row' }, h('div', {}, h('div', { style: { fontWeight: 600 } }, 'Show notifications'), h('div', { class: 'muted' }, 'A notification (without the message text) when something arrives while the app is in the background.')),
        h('button', { class: 'switch' + (s.notify !== false ? ' on' : ''), role: 'switch', 'aria-checked': String(s.notify !== false), onclick: async () => { s.notify = s.notify === false; await saveSettings(); if (s.notify !== false) nat.permissions(); render(); } }, h('i', {}))),
      native && h('div', { class: 'list-row' }, h('div', {}, h('div', { style: { fontWeight: 600 } }, 'Save photos and videos to gallery'), h('div', { class: 'muted' }, 'Photos and videos you receive are also saved to your phone’s gallery (Pictures/Intersect).')),
        h('button', { class: 'switch' + (s.autoSave ? ' on' : ''), role: 'switch', 'aria-checked': String(!!s.autoSave), onclick: async () => { s.autoSave = !s.autoSave; await saveSettings(); render(); } }, h('i', {}))),
      native && h('div', { class: 'list-row' }, h('div', {}, h('div', { style: { fontWeight: 600 } }, 'Push notifications'), h('div', { class: 'muted' }, pushStatus() || 'Firebase, UnifiedPush or background connection')), h('button', { class: 'btn ghost', onclick: () => openPushSettings() }, 'Set up')),
      native && s.notify !== false && h('div', { class: 'list-row' }, h('div', {}, h('div', { style: { fontWeight: 600 } }, 'Hide message body in notifications'), h('div', { class: 'muted' }, 'On: notifications only say “New message”. Off: they show the sender’s name and the message.')),
        h('button', { class: 'switch' + (s.hideBody !== false ? ' on' : ''), role: 'switch', 'aria-checked': String(s.hideBody !== false), onclick: async () => { s.hideBody = s.hideBody === false; await saveSettings(); render(); } }, h('i', {}))),
      native && S.me.matrixOnly && h('div', { class: 'list-row' }, h('div', {}, h('div', { style: { fontWeight: 600 } }, 'Intersect account'), h('div', { class: 'muted' }, S.companion ? 'Connected as ' + S.companion + '. Your inbox stays on Matrix; this account provides calls, GIFs, stickers and notifications.' : 'Choose your Intersect server, then log in. Your inbox stays on Matrix; the account provides calls, GIFs, stickers and notifications.')), S.companion ? h('button', { class: 'btn ghost', onclick: async () => { if (!confirm('Disconnect the Intersect account? Your Matrix chats are not affected.')) return; await detachIntersect(); toast('Intersect disconnected'); render(); } }, 'Disconnect') : h('button', { class: 'btn ghost', onclick: () => openIntersectLogin() }, 'Login')),
      rtc.supported && h('div', { class: 'list-row' }, h('div', {}, h('div', { style: { fontWeight: 600 } }, 'Remove background during video call'), h('div', { class: 'muted' }, 'Replaces your background with a random wallpaper, processed on this device. You can also switch it on or off with the button in the call.')),
        h('button', { class: 'switch' + (s.bgRemove ? ' on' : ''), role: 'switch', 'aria-checked': String(!!s.bgRemove), onclick: async () => { s.bgRemove = !s.bgRemove; await saveSettings(); render(); } }, h('i', {}))),
      !S.me.matrixOnly && h('div', { class: 'list-row' }, h('div', { style: { fontWeight: 600 } }, S.me.isAdmin ? 'Mute everything' : 'Mute'), h('button', { class: 'btn ghost', onclick: () => { if (S.me.isAdmin) openMuteAll(); else openMuteSheet(S.me.username); } }, 'Options')),

      h('div', { class: 'list-row' }, h('div', {}, h('div', { style: { fontWeight: 600 } }, 'Test notification'), h('div', { class: 'muted' }, native ? 'Delayed test: tap, then minimize the app.' : 'Delayed test: tap, then close the app completely.')),
        h('div', { class: 'row-flex' }, h('button', { class: 'btn ghost', onclick: () => runPushTest(0) }, 'Now'), h('button', { class: 'btn ghost', onclick: () => runPushTest(15) }, 'In 15 s'))),
      native && h('p', { class: 'muted' }, 'If nothing arrives in the background, open Android Settings → Apps → Intersect Messenger → Battery and choose Unrestricted, and make sure Notifications are allowed.'),
      isAndroid && !native && h('p', { class: 'muted' }, 'Android: if nothing arrives after swiping the app away, open system Settings → Apps → Intersect → Battery and choose Unrestricted, and make sure notifications are allowed for Chrome/the installed app.'),

      mx.account() && h('div', { class: 'list-row' }, h('div', {}, h('div', { style: { fontWeight: 600 } }, 'Show read receipt'), h('div', { class: 'muted' }, 'Matrix chats: tell people when you read their messages, and show a double checkmark when they read yours.')),
        h('button', { class: 'switch' + (s.mxReceipts !== false ? ' on' : ''), role: 'switch', 'aria-checked': String(s.mxReceipts !== false), onclick: async () => { s.mxReceipts = s.mxReceipts === false; await saveSettings(); render(); } }, h('i', {}))),
      h('div', { class: 'list-row' }, h('div', {}, h('div', { style: { fontWeight: 600 } }, 'Scroll down when replying'), h('div', { class: 'muted' }, 'Off (default): the chat stays where it is and a button above the microphone takes you to the newest message.')),
        h('button', { class: 'switch' + (S.settings.replyScroll ? ' on' : ''), role: 'switch', 'aria-checked': String(!!S.settings.replyScroll), onclick: async () => { S.settings.replyScroll = !S.settings.replyScroll; await saveSettings(); render(); } }, h('i', {}))),
      native && h('div', { class: 'list-row' }, h('div', {}, h('div', { style: { fontWeight: 600 } }, 'Listen voice recordings via earpiece speaker'), h('div', { class: 'muted' }, 'Voice messages play through the phone earpiece (like a call) instead of the loudspeaker.')),
        h('button', { class: 'switch' + (S.settings.earpiece ? ' on' : ''), role: 'switch', 'aria-checked': String(!!S.settings.earpiece), onclick: async () => { S.settings.earpiece = !S.settings.earpiece; await saveSettings(); render(); } }, h('i', {}))),
      mx.account() && h('div', { class: 'list-row' }, h('div', {}, h('div', { style: { fontWeight: 600 } }, 'Show now typing'), h('div', { class: 'muted' }, 'Matrix chats: show three jumping dots when someone is typing, and let them see when you are.')),
        h('button', { class: 'switch' + (s.mxTyping !== false ? ' on' : ''), role: 'switch', 'aria-checked': String(s.mxTyping !== false), onclick: async () => { s.mxTyping = s.mxTyping === false; await saveSettings(); render(); } }, h('i', {}))),
      h('div', { class: 'sec' }, 'Hidden'),
      h('div', { class: 'list-row' }, h('div', {}, h('div', { style: { fontWeight: 600 } }, 'Hidden options'), h('div', { class: 'muted' }, 'Shows extra options in settings.')),
        h('button', { class: 'switch' + (s.hidden ? ' on' : ''), role: 'switch', 'aria-checked': String(!!s.hidden), onclick: async () => { s.hidden = !s.hidden; await saveSettings(); syncCycleBtn(); render(); } }, h('i', {}))),
      h('div', { class: 'list-row' }, h('div', {}, h('div', { style: { fontWeight: 600 } }, 'Fading messages'), h('div', { class: 'muted' }, 'Messages hide themselves a while after you have seen them. Tap a bubble to reveal it again.')),
        h('button', { class: 'switch' + (s.fading ? ' on' : ''), role: 'switch', 'aria-checked': String(!!s.fading), onclick: async () => { s.fading = !s.fading; await saveSettings(); if (S.conv) renderChat(); render(); } }, h('i', {}))),
      s.hidden && h('div', { class: 'sec' }, 'Menstrual calendar'),
      s.hidden && h('div', { class: 'list-row' }, h('div', {}, h('div', { style: { fontWeight: 600 } }, 'Menstrual calendar'), h('div', { class: 'muted' }, 'Adds a 🩸 button to the chat list. Your dates stay on this device only.')),
        h('button', { class: 'switch' + (s.cycle ? ' on' : ''), role: 'switch', 'aria-checked': String(!!s.cycle), onclick: async () => { s.cycle = !s.cycle; if (!s.cycle) s.cycleShare = false; await saveSettings(); syncCycleBtn(); syncCycleName(true, true); render(); } }, h('i', {}))),
      s.hidden && s.cycle && h('div', { class: 'list-row' }, h('div', {}, h('div', { style: { fontWeight: 600 } }, 'Share menstrual state'), h('div', { class: 'muted' }, 'Adds a mood emoji to the end of your name, based on where you are in your cycle.')),
        h('button', { class: 'switch' + (s.cycleShare ? ' on' : ''), role: 'switch', 'aria-checked': String(!!s.cycleShare), onclick: async () => { s.cycleShare = !s.cycleShare; await saveSettings(); syncCycleName(true, true); render(); } }, h('i', {}))),
      h('div', { class: 'sec' }, 'Privacy'),
      h('div', { class: 'list-row' }, h('div', {}, h('div', { style: { fontWeight: 600 } }, 'Screen lock'), h('div', { class: 'muted' }, 'Lock with a PIN when the app is minimised or closed. Chat passwords are encrypted with it while locked.')),
        h('button', { class: 'switch' + (lockOn ? ' on' : ''), role: 'switch', 'aria-checked': String(lockOn), onclick: async () => {
          if (!lockOn) { if (await lockSetup()) render(); return; }
          const k = await verifyPin('Enter PIN to turn off');
          if (k) { toast('Turning off…'); await lock.unsealAllBlobs(k).catch(() => {}); await lock.clearPin(); lockOn = false; nat.privacy(false); lockKey = null; syncLockBtn(); toast('Screen lock off'); render(); }
        } }, h('i', {}))),
      lockOn && h('div', { class: 'list-row' }, h('div', { style: { fontWeight: 600 } }, 'Change PIN'), h('button', { class: 'btn ghost', onclick: async () => {
        const old = await verifyPin('Enter current PIN'); if (!old) return; const pin = await askNewPin('New PIN'); if (!pin) return;
        toast('Changing PIN…'); await lock.unsealAllBlobs(old).catch(() => {}); lockKey = await lock.setPin(pin); lock.enableBlobReads(lockKey); toast('PIN changed'); } }, 'Change')),
      rtc.supported && h('div', { class: 'list-row' }, h('div', {}, h('div', { style: { fontWeight: 600 } }, 'Direct transfer (P2P)'), h('div', { class: 'muted' }, 'Photos, videos and files go straight device-to-device when both of you are online, without a prompt. Turn off to send only on request via the attach menu.')),
        h('button', { class: 'switch' + (s.p2pAuto !== false ? ' on' : ''), role: 'switch', 'aria-checked': String(s.p2pAuto !== false), onclick: async () => { s.p2pAuto = s.p2pAuto === false; await saveSettings(); render(); } }, h('i', {}))),
      h('div', { class: 'list-row' }, h('div', {}, h('div', { style: { fontWeight: 600 } }, 'Private keyboard'), h('div', { class: 'muted' }, 'Built-in on-screen keyboard. The system keyboard never sees what you type.')),
        h('button', { class: 'switch' + (s.vkb ? ' on' : ''), role: 'switch', 'aria-checked': String(!!s.vkb), onclick: async () => { s.vkb = !s.vkb; s.vkbSet = true; await saveSettings(); render(); } }, h('i', {}))),

      s.vkb && h('div', {}, h('div', { class: 'muted', style: { margin: '6px 0' } }, 'Keyboard layout'),
        h('div', { class: 'pill-row' }, [['us', 'English (US)'], ['sr', 'Srpski (latinica)'], ['cy', 'Српски (ћирилица)']].map(([v, l]) => h('button', { class: 'pill' + (s.vkbLayout === v ? ' on' : ''), onclick: async () => { s.vkbLayout = v; await saveSettings(); render(); } }, l)))),

      isIOS && s.vkb && h('div', {}, h('div', { class: 'muted', style: { margin: '10px 0 4px' } }, 'Keyboard under space: ' + (s.vkbGap ?? 6) + ' px'),
        h('input', { type: 'range', class: 'range', min: 0, max: 40, step: 1, value: s.vkbGap ?? 6, 'aria-label': 'Keyboard under space',
          oninput: (e) => { e.target.previousSibling.textContent = 'Keyboard under space: ' + e.target.value + ' px'; document.documentElement.style.setProperty('--vkb-gap', e.target.value + 'px'); },
          onchange: async (e) => { s.vkbGap = Number(e.target.value); await saveSettings(); } })),

      h('div', { class: 'sec' }, 'Microphone'),
      h('div', { class: 'muted' }, 'Boost for voice messages and calls: ' + Math.round((s.micBoost || 1) * 100) + '%'),
      h('input', { type: 'range', class: 'range', min: 1, max: 4, step: 0.05, value: s.micBoost || 1, 'aria-label': 'Microphone boost',
        oninput: (e) => { e.target.previousSibling.textContent = 'Boost for voice messages and calls: ' + Math.round(e.target.value * 100) + '%'; },
        onchange: async (e) => { s.micBoost = Number(e.target.value); await saveSettings(); } }),
      h('div', { class: 'muted', style: { marginTop: '12px' } }, pitchLabel(s.micPitch)),
      h('input', { type: 'range', class: 'range', min: -0.5, max: 0.5, step: 0.05, value: s.micPitch || 0, 'aria-label': 'Microphone pitch',
        oninput: (e) => { e.target.previousSibling.textContent = pitchLabel(Number(e.target.value)); },
        onchange: async (e) => { s.micPitch = Math.abs(Number(e.target.value)) < 0.02 ? 0 : Number(e.target.value); await saveSettings(); } }),
      h('p', { class: 'muted' }, 'Pitch changes your voice in calls and voice messages (0 = off), which makes it harder to reuse for voice cloning. Applies to the next call or recording. Very high boost can distort loud voices.'),

      mxEnabled() && h('div', { class: 'sec' }, 'Matrix'),
      mxEnabled() && (mx.account()
        ? h('div', {}, h('p', { class: 'muted' }, `Signed in as ${mx.account().userId}. Chats with other people use the Matrix network, not this app's server.`),
            !S.me.matrixOnly && h('button', { class: 'btn ghost', style: { width: '100%' }, onclick: async () => { if (!confirm('Log out of Matrix on this device? Chats stay stored here.')) return; await mx.logout(); mxState = 'off'; render(); } }, 'Log out of Matrix'))
        : h('div', {}, h('p', { class: 'muted' }, 'Chat with people other than the owner through Matrix. Your messages go straight to your Matrix homeserver, not through this app\'s server.'),
            h('button', { class: 'btn ghost', style: { width: '100%' }, onclick: () => { sh.close(); openMatrixLogin(); } }, 'Login to Matrix'))),


      S.me.isAdmin && h('div', { class: 'sec' }, 'Backup & other devices'),
      S.me.isAdmin && h('p', { class: 'muted' }, 'To use another device (e.g. your PC), log in with your admin account there, then import this backup or add users one by one.'),
      S.me.isAdmin && h('div', { class: 'row-flex' }, h('button', { class: 'btn ghost', style: { flex: 1 }, onclick: openExport }, 'Export users'), h('button', { class: 'btn ghost', style: { flex: 1 }, onclick: openImport }, 'Import users'), h('button', { class: 'btn ghost', style: { flex: 1 }, onclick: () => openExistingSheet() }, 'Add existing')),

      h('div', { class: 'sec' }, 'Storage'),
      h('div', { class: 'muted', style: { marginBottom: '8px' } }, 'Keep messages on this device for…'),
      h('div', { class: 'pill-row' }, RETENTION.map(([d, l]) => h('button', { class: 'pill' + (s.retention === d ? ' on' : ''), onclick: async () => { s.retention = d; await saveSettings(); applyRetention(); render(); } }, l))),
      h('p', { class: 'muted' }, 'Photos max 2.5 MB · videos 35 MB · files 10 MB. Media is removed from the server as soon as it is delivered (or after 24 h).'),

      h('div', { class: 'sec' }, 'Account'),
      S.me.google && h('p', { class: 'muted' }, 'Signed in with Google.' + (S.me.pwSet ? '' : ' Chat encryption uses your username until you set a chat password.')),
      !S.me.isAdmin && !isRoom(S.me.username) && !S.me.matrixOnly && h('button', { class: 'btn ghost', style: { width: '100%', marginBottom: '10px' }, onclick: openChangePassword }, S.me.google && !S.me.pwSet ? 'Set chat password' : 'Change password'),
      h('button', { class: 'btn danger', style: { width: '100%' }, onclick: () => { sh.close(); logout(); } }, 'Log out')].filter(Boolean));
  };
  render();
}
function openMuteAll() {
  const set = async (ms) => { try { const r = await api.mute('*', ms); if (r.until) S.mutes['*'] = r.until; else delete S.mutes['*']; toast(ms ? 'Muted all chats' : 'Unmuted'); s2.close(); } catch { toast('Failed'); } };
  const s2 = openSheet('Mute all chats', h('div', { class: 'pill-row' }, [['1 hour', 3600e3], ['5 hours', 5 * 3600e3], ['24 hours', 24 * 3600e3], ['Forever', -1], ['Unmute', 0]].map(([l, ms]) => h('button', { class: 'pill', onclick: () => set(ms) }, l))), { center: true });
}

// Keys the admin can derive on its own: the guest room (public password) and Google users who haven't set a chat password yet (password = username).
async function ensureGuestKey() {
  if (!S.me || !S.me.isAdmin) return;
  let changed = false;
  for (const u of S.users) {
    if (!(u.username === GUEST_USER || u.defaultPw) || (await db.keyGet(u.username))) continue;
    await db.keySet(u.username, (await deriveKeys(u.username, u.username === GUEST_USER ? GUEST_PW : u.username, { extractable: true })).key);
    noKeyConvs.delete(u.username); changed = true;
  }
  if (changed) renderSidebar();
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
    prefill && S.users.some((u) => u.username === prefill) && h('button', { class: 'btn danger', type: 'button', style: { width: '100%', marginTop: '10px' }, onclick: () => { sh.close(); deleteUserFlow(prefill); } }, 'Delete this user (no password needed)'),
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
  const defaultState = !!(S.me.google && !S.me.pwSet); // Google account still encrypting with its username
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
        if (!defaultState) {
          const old = await deriveKeys(un, cur.value);
          if (!(await checkPassword(un, old.authToken))) { err.textContent = 'Current password is wrong.'; btn.disabled = false; btn.textContent = 'Set password'; return; }
        }
        const nw = await deriveKeys(un, n1.value);
        await api.changePassword(nw.authToken);
        await archiveKey(un);                  // messages already on the device / in flight use the old key
        await db.keySet(un, nw.key);
        setCreds({ username: un, authToken: nw.authToken });
        await db.kvSet('session', { username: un, authToken: nw.authToken });
        S.me.pwSet = true;
        try { S.ws && S.ws.close(); } catch {}
        sh.close(); toast('Password changed. Tell the admin the new one.', 5000);
      } catch { err.textContent = 'Could not change password. Connection?'; btn.disabled = false; btn.textContent = 'Change password'; }
    },
  },
    h('p', { class: 'muted' }, "This changes the key used to encrypt and decrypt your messages. The admin must enter your new password on their device (Chat → ⋯ → Enter their password) to read new messages. Anything the admin sends before that can't be read by them."),
    defaultState && h('p', { class: 'muted' }, 'Right now your chat is encrypted with a key made from your username, which the owner already knows. Set a chat password to make it private to the two of you, then tell the owner the password.'),
    !defaultState && h('div', { class: 'field' }, cur), h('div', { class: 'field' }, n1), h('div', { class: 'field' }, n2), err, btn), { center: true });
  (defaultState ? n1 : cur).focus();
}

async function runPushTest(delay) {
  if (native) {   // the Android app has no web push: test the native notification instead
    if (S.settings.notify === false) return toast('Turn on “Show notifications” first.');
    await nat.permissions();
    if (delay) { toast(`Close the app now. A test notification arrives in ${delay} s.`, 6000); setTimeout(() => nat.notify('Intersect Messenger', 'Test notification', 'test'), delay * 1000); }
    else nat.notify('Intersect Messenger', 'Test notification', 'test');
    return;
  }
  try {
    const r = await api.pushTest(delay);
    if (r.scheduled) return toast(`Close the app now. A test notification arrives in ${r.scheduled} s.`, 6000);
    if (!r.subscriptions) return toast('This device has no push subscription yet. Tap Enable first.', 6000);
    const ok = r.results.filter((x) => x.status >= 200 && x.status < 300).length;
    toast(ok ? `Sent to ${ok} of ${r.results.length} subscription(s).` : `Push service refused: ${r.results.map((x) => x.status + ' ' + (x.text || '')).join(', ').slice(0, 140)}`, 7000);
  } catch { toast('Test failed. Connection?'); }
}

init();


// ======================================================= share target (Android/Chrome: "Share → Intersect")
async function checkShare() {
  if (!('caches' in window)) return;
  let meta, files = [];
  try {
    const c = await caches.open('intersect-share');
    const r = await c.match('/shared/meta');
    if (!r) return;
    meta = await r.json();
    for (const i of meta.files) {
      const fr = await c.match('/shared/' + i);
      if (fr) files.push(new File([await fr.blob()], decodeURIComponent(fr.headers.get('x-name') || 'file'), { type: fr.headers.get('content-type') || '' }));
    }
    await caches.delete('intersect-share');
  } catch { return; }
  history.replaceState(null, '', '/');
  const text = [meta.title, meta.text, meta.url].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join('\n').trim();
  if (!text && !files.length) return;
  const go = async (conv) => {
    await openConv(conv);
    if (files.length) await handleFiles(files);
    if (text) { inputEl.value = (inputEl.value ? inputEl.value + '\n' : '') + text; autoGrow(); syncSend(); if (!S.settings.vkb) inputEl.focus(); }
  };
  const what = [files.length && `${files.length} file${files.length > 1 ? 's' : ''}`, text && 'text'].filter(Boolean).join(' + ');
  if (!S.me.isAdmin) return go(S.me.username);
  const sh = openSheet(`Send ${what} to…`, h('div', { class: 'list' }, S.users.map((u) => h('button', { class: 'item', onclick: () => { sh.close(); go(u.username); } },
    h('div', { class: 'avwrap' }, avatarEl(u, 44)), h('div', { class: 'meta' }, h('div', { class: 'name' }, h('span', { class: 'nm' }, u.displayName || u.username)))))), { center: true });
}

// ======================================================= Matrix chats (normal users) — direct to the user's own homeserver
// Messages never touch the Intersect server. Rooms are ordinary Matrix rooms; an optional per-chat password encrypts
// every message in the browser (AES-GCM) before it is sent, so the homeserver only stores ciphertext.
const MX = 'mx:';
const isMx = (c) => typeof c === 'string' && c.startsWith(MX);
const mxRoomOf = (c) => c.slice(MX.length);
const mx = createMatrix({ load: () => db.kvGet('matrix'), save: (v) => (v ? db.kvSet('matrix', v) : db.kvDel('matrix')) });
let mxRooms = {}, mxInvites = {}, mxState = 'off';
let mxIgnored = new Set(), mxTyping = {}, mxLastRcpt = {}, mxTypingOn = 0, mxTypingT = 0, mxTypingRoom = null;
const mxPeerOf = (conv) => { const r = mxRooms[mxRoomOf(conv)] || {}; return !r.group && r.peer && /^@/.test(r.peer) ? r.peer : null; };
const mxTypingNow = (conv) => S.settings.mxTyping !== false && (mxTyping[mxRoomOf(conv)] || []).length > 0;
const mxNames = {}; // userId -> display name (filled from room members and profiles)
const mxShort = (u) => mxNames[u] || String(u).replace(/^@/, '').split(':')[0];
function typingText(conv) {
  const ids = mxTyping[mxRoomOf(conv)] || [], r = mxRooms[mxRoomOf(conv)];
  if (!ids.length) return '';
  if (r && !r.group) return 'typing';
  const n = ids.map(mxShort);
  return n.length === 1 ? n[0] + ' is typing' : n.length === 2 ? n[0] + ' and ' + n[1] + ' are typing' : n[0] + ', ' + n[1] + ' and ' + (n.length - 2) + ' more are typing';
}
const typingEl = (conv) => h('span', { class: 'typing-wrap' }, h('span', { class: 'typing', 'aria-label': 'typing' }, h('i'), h('i'), h('i')), conv ? h('span', { class: 'typing-who' }, typingText(conv)) : null);
// per-user profile pictures (group chats show them beside the bubbles)
const mxUserAvMxc = {}, mxProfAsked = {};
const mxUserAvOf = (u) => { const m = mxUserAvMxc[u], d = m && mxAvCache[m]; return d && d !== 'pending' && d !== 'fail' ? d : null; };
function mxNoteAv(u, mxc) {
  if (!u || !mxc || !/^mxc:\/\//.test(mxc)) return;
  mxUserAvMxc[u] = mxc;
  if (mxAvCache[mxc]) return;      // loaded, loading, or failed once this session: never ask again
  mxAvCache[mxc] = 'pending';
  mxLoadOwnAvatar(mxc).then((d) => {
    if (!d) { mxAvCache[mxc] = 'fail'; return; }
    mxAvCache[mxc] = d;
    document.querySelectorAll('.avatar[data-u]').forEach((el) => { if (el.dataset.u === u && !el.querySelector('img')) { el.textContent = ''; el.append(h('img', { src: d, alt: '' })); } });
  }).catch(() => { mxAvCache[mxc] = 'fail'; });
}
// a sender's picture is looked up only when one of their messages is on screen (once per person per session)
function mxWantAv(u) {
  if (mxUserAvMxc[u] || mxProfAsked[u] || !mx.account()) return;
  mxProfAsked[u] = true;
  mx.profileLow(u).then((p) => { if (p && p.displayname && !mxNames[u]) mxNames[u] = p.displayname; if (p && p.avatar_url) mxNoteAv(u, p.avatar_url); }).catch(() => {});
}
function mxUserAv(u, size) {
  mxWantAv(u);
  const a = avatarEl({ displayName: mxShort(u), avatar: mxUserAvOf(u) }, size); a.dataset.u = u; return a;
}
// press and hold (or right-click) an element
function onHold(el, fn) {
  let t, sx, sy;
  const cancel = () => clearTimeout(t);
  el.addEventListener('pointerdown', (e) => { sx = e.clientX; sy = e.clientY; t = setTimeout(() => { navigator.vibrate && navigator.vibrate(12); fn(); }, 420); });
  el.addEventListener('pointermove', (e) => { if (Math.hypot(e.clientX - sx, e.clientY - sy) > 9) cancel(); });
  ['pointerup', 'pointercancel', 'pointerleave'].forEach((ev) => el.addEventListener(ev, cancel));
  el.addEventListener('contextmenu', (e) => { e.preventDefault(); cancel(); fn(); });
  el.addEventListener('selectstart', (e) => e.preventDefault());
}
async function mxReportUser(roomId, uid) {
  const reason = prompt('Report ' + mxShort(uid) + ' to the server administrators. What is the problem?', '');
  if (reason === null) return;
  try { await mx.report(roomId, uid, reason.trim()); toast('Reported'); } catch (ex) { toast('Could not send the report' + (ex && ex.message ? ': ' + ex.message : '')); }
}
async function mxNewChatWith(uid) {
  try { const c = await mxCreate(uid, ''); openConv(c); } catch (ex) { toast((ex && ex.message) || 'Could not start the chat'); }
}
function mxUserMenu(anchor, uid, roomId) {
  if (!uid || (mx.account() && uid === mx.account().userId)) return;
  popMenu(anchor, [
    [ic.userPlus, 'New chat', () => mxNewChatWith(uid)],
    [ic.block, mxIgnored.has(uid) ? 'Unblock user' : 'Block user', () => mxToggleBlock(uid)],
    [ic.flag, 'Report', () => mxReportUser(roomId, uid)]]);
}

// ======================================================= Stories
// A story is a photo/video posted into the Matrix room "<name>-intersectstories". People you invited can see it for 24 hours,
// receipts tell the owner who saw it, replies arrive as a normal chat message. Those rooms never show up in the chat list.
const STORY_DAY = 864e5;
const isStoryName = (n) => /-intersectstories$/i.test(String(n || '').trim());
const storyPrefix = (r) => String((r && r.name) || '').trim().replace(/-intersectstories$/i, '').toLowerCase();
const myLocal = () => ((mx.account() && mx.account().userId) || '').replace(/^@/, '').split(':')[0].toLowerCase();
let mxStorySeen = {}, storiesEl = null, storyEnd = null, storyBusy = false;
async function mxStoryCheck(id, jr) {
  const r = mxRooms[id] || (mxRooms[id] = { id, name: null, peer: null });
  let nm = null;   // the name comes with the sync itself: no extra request per room (that made the first load take minutes)
  for (const ev of [...((jr && jr.state && jr.state.events) || []), ...((jr && jr.timeline && jr.timeline.events) || [])]) if (ev.type === 'm.room.name') nm = (ev.content || {}).name;
  if (r.story === undefined) r.story = nm != null && isStoryName(nm);
  else if (nm != null) r.story = isStoryName(nm);
  if (jr && jr.timeline && jr.timeline.prev_batch && r.prevTok === undefined) r.prevTok = jr.timeline.prev_batch;
  if (jr && jr.summary) { const sm = jr.summary; if (sm['m.joined_member_count'] != null) r.jc = sm['m.joined_member_count']; if (sm['m.heroes']) r.heroes = sm['m.heroes']; }
  if (nm != null) { r.rname = nm; if (nm) r.name = nm; }
  if (r.story && nm != null) r.name = nm;
  if (r.story) r.group = false;
  if (r.story === false && nm == null && !r.name && !mxNameAsked[id]) { // the sync did not carry the name: ask once, quietly
    mxNameAsked[id] = 1;
    mx.stateLow(id, 'm.room.name').then((j) => { if (j && isStoryName(j.name)) { r.story = true; r.name = j.name; r.group = false; renderSidebar(); if (storiesOpen()) paintStories(); } }).catch(() => {});
  }
}
const mxNameAsked = {};
async function storyReceipts(roomId, content, me) {
  const seen = mxStorySeen[roomId] || (mxStorySeen[roomId] = {});
  for (const [eid, types] of Object.entries(content || {})) for (const [u, v] of Object.entries((types && types['m.read']) || {})) if (u !== me) seen[u] = { eid, ts: (v && v.ts) || Date.now() };
  await db.kvSet('mxstoryseen', mxStorySeen);
}
async function storyItems(roomId) {
  const recs = (await db.msgsByConv(MX + roomId, 400)).filter((r) => r.type === 'media' && (r.kind === 'image' || r.kind === 'video') && !r.expired && r.status !== 'failed');
  return recs.sort((a, b) => a.ts - b.ts);
}
const SEEN_KEY = 'intersect_storyseen';
const storySeenMap = () => { try { return JSON.parse(localStorage.getItem(SEEN_KEY) || '{}'); } catch { return {}; } };
function storyMarkSeen(id) { const m = storySeenMap(), now = Date.now(); m[id] = now; for (const k in m) if (now - m[k] > 2 * STORY_DAY) delete m[k]; try { localStorage.setItem(SEEN_KEY, JSON.stringify(m)); } catch {} }
const storyAllSeen = (p) => { if (!p.items.length) return false; if (p.k === myLocal()) return true; const m = storySeenMap(); return p.items.every((r) => m[r.id]); };
const storyLive = (items) => items.filter((r) => Date.now() - r.ts < STORY_DAY);
// 24 hours later: the owner removes the post from the room, and every device drops its local copy
async function storyClean() {
  if (storyBusy) return; storyBusy = true;
  try {
    for (const r of Object.values(mxRooms)) {
      if (!r.story) continue;
      for (const rec of await storyItems(r.id)) {
        if (Date.now() - rec.ts < STORY_DAY) continue;
        if (rec.mine && rec.eid) await mx.redact(r.id, rec.eid).catch(() => {});
        await db.msgDelete(rec.id); await db.blobDel(rec.id); urls.delete(rec.id); if (V.conv === MX + r.id) removeRow(rec.id);
      }
    }
  } finally { storyBusy = false; }
}
setInterval(() => { if (mx.account()) storyClean(); }, 300000);
// everyone who can have a story: people from your chat list plus anybody whose story room you are in
async function storyPeople() {
  const me = mx.account() && mx.account().userId, out = new Map();
  const roomsBy = {}; for (const r of Object.values(mxRooms)) if (r.story) roomsBy[storyPrefix(r)] = r;
  const put = async (uid, name, avatarUser) => {
    const k = String(uid).replace(/^@/, '').split(':')[0].toLowerCase(); if (out.has(k)) return;
    const room = roomsBy[k], items = room ? storyLive(await storyItems(room.id)) : [];
    out.set(k, { uid, k, name, room, items });
  };
  if (me) await put(me, 'You');
  for (const r of Object.values(mxRooms)) if (!r.story && !r.group && r.peer && /^@/.test(r.peer)) await put(r.peer, r.name || mxShort(r.peer));
  for (const [k, room] of Object.entries(roomsBy)) {
    if (out.has(k)) continue;
    const items = storyLive(await storyItems(room.id)); if (!items.length && !mxInvites[room.id]) continue;
    const owner = (items[0] && items[0].sender) || (mxInvites[room.id] && mxInvites[room.id].by) || '@' + k + ':' + (me ? me.split(':').slice(1).join(':') : '');
    out.set(k, { uid: owner, k, name: mxShort(owner), room, items });
  }
  return [...out.values()].sort((a, b) => ((b.items.length > 0) || !!(b.room && mxInvites[b.room.id])) - ((a.items.length > 0) || !!(a.room && mxInvites[a.room.id])) || ((b.items.length ? b.items[b.items.length - 1].ts : 0) - (a.items.length ? a.items[a.items.length - 1].ts : 0)));
}
const storiesOpen = () => !!(storiesEl && storiesEl.classList.contains('in'));
function ensureStories() {
  if (!storiesEl) { storiesEl = h('div', { class: 'stories-panel glass' }); wireStoriesSwipe(storiesEl); }
  if (appEl && storiesEl.parentNode !== appEl) appEl.append(storiesEl);   // a sibling of the chat list, so its glass blurs the list and the chat behind it
  return storiesEl;
}
function openStories() {
  if (!mx.account()) return toast('Stories need a Matrix login (Settings)');
  ensureStories(); paintStories(); storiesBackfill();
  storiesEl.style.transition = ''; storiesEl.style.transform = '';
  requestAnimationFrame(() => requestAnimationFrame(() => storiesEl.classList.add('in')));
}
function closeStories() { if (!storiesEl) return false; storiesEl.style.transition = ''; storiesEl.style.transform = ''; storiesEl.classList.remove('in'); return true; }
// load the latest posts of every story room we joined (a freshly joined room only has what the sync happened to include)
const storyFilled = {};
async function storiesBackfill(only, force) {
  for (const r of Object.values(mxRooms)) {
    if (!r.story || mxInvites[r.id] || (only && only !== r.id) || storyFilled[r.id] === 'run') continue;
    if (storyFilled[r.id] && !(force && !storyFilled[r.id + 'f'])) continue;   // each room is read from the server once per session; after that the sync brings new posts
    storyFilled[r.id] = 'run';
    try { const evs = await mx.history(r.id, 40); for (const ev of evs.reverse()) { try { await mxIncoming(r.id, ev, true); } catch {} } } catch {}
    storyFilled[r.id] = Date.now(); if (force) storyFilled[r.id + 'f'] = 1;
  }
  if (storiesOpen()) paintStories();
}
async function joinStoryRoom(room) {
  const inv = mxInvites[room.id];
  if (inv) {
    if (!confirm(mxShort(inv.by) + ' wants to share their stories with you. Accept the invitation?')) return false;
    try { await mx.join(room.id, [String(inv.by || '').split(':').slice(1).join(':')]); } catch (ex) { toast('Could not open the story: ' + (ex.message || 'unknown error'), 5000); return false; }
    delete mxInvites[room.id]; await mxSave();
  }
  await storiesBackfill(room.id);
  return true;
}
async function paintStories() {
  if (!storiesEl) return;
  const mine = Object.values(mxRooms).find((r) => r.story && storyPrefix(r) === myLocal());
  const people = await storyPeople();
  const row = (p) => {
    const live = p.items.length > 0 || !!(p.room && mxInvites[p.room.id]);
    const b = h('button', { type: 'button', class: 'st-person' + (live ? (storyAllSeen(p) ? ' seen' : ' live') : ''), onclick: async () => {
      if (!live) return toast(p.k === myLocal() ? 'You have no story yet. Press New Story.' : p.name + ' has no story right now');
      if (p.room && mxInvites[p.room.id]) { if (!(await joinStoryRoom(p.room))) return; p.items = storyLive(await storyItems(p.room.id)); if (!p.items.length) { paintStories(); return toast(p.name + ' has no story right now'); } }
      if (p.room && !mxInvites[p.room.id] && !p.items.length) await storiesBackfill(p.room.id, true);   // nothing local yet: fetch once. New posts arrive through the sync
      const list = (await storyPeople()).filter((x) => x.items.length);
      if (!list.some((x) => x.k === p.k)) return toast(p.name + ' has no story right now');
      openStoryViewer(list, list.find((x) => x.k === p.k) || list[0]);
    } },
      (() => { const a = mxUserAv(p.uid, 56); a.classList.add('st-av'); return a; })(), h('span', { class: 'st-name' }, p.k === myLocal() ? 'You' : p.name));
    return b;
  };
  storiesEl.replaceChildren(
    h('div', { class: 'side-head' }, h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Close', html: ic.back, onclick: closeStories }), h('h2', {}, 'Stories')),
    h('div', { class: 'st-actions' },
      h('button', { class: 'btn st-plus', type: 'button', 'aria-label': 'New Story', title: 'New Story', onclick: openNewStory }, '+'),
      h('button', { class: 'btn ghost', type: 'button', onclick: async () => { const m = mxOwnStoryRoom() || (await findOwnStoryRoom()); if (!m) return toast('Press + first to create your story room'); closeStories(); openConv(MX + m.id); } }, 'My story room'),
      h('button', { class: 'btn ghost', type: 'button', onclick: openStoryRooms }, 'Stories room')),
    people.length ? h('div', { class: 'st-grid' }, people.map(row)) : h('div', { class: 'empty' }, 'Start a chat with somebody to see their stories here.'));
}
// all story rooms we are in, opened as a chat
function openStoryRooms() {
  const rooms = Object.values(mxRooms).filter((r) => r.story && !mxInvites[r.id]);
  const sh = openSheet('Story rooms', rooms.length ? h('div', { class: 'st-pick' }, rooms.map((r) => h('div', { class: 'row-flex', style: { gap: '6px', marginBottom: '6px' } }, h('button', { type: 'button', class: 'btn ghost', style: { flex: 1, textAlign: 'left' }, onclick: () => { sh.close(); closeStories(); openConv(MX + r.id); } }, r.name || 'Story room'), h('button', { type: 'button', class: 'btn danger', onclick: () => { sh.close(); mxDeleteChat(MX + r.id).then(paintStories); } }, 'Leave')))) : h('p', { class: 'muted' }, 'You have not joined any story room yet.'));
}
const mxOwnStoryRoom = () => Object.values(mxRooms).find((r) => r.story && !mxInvites[r.id] && storyPrefix(r) === myLocal());
// the stories room is created once and then always reused (its id is also kept in the Matrix account, so a new install finds it)
async function findOwnStoryRoom() {
  const local = mxOwnStoryRoom(); if (local) return local;
  let d = null; try { d = await mx.getData('org.intersect.stories'); } catch {}
  const id = d && d.room_id; if (!id) return null;
  try {
    await mx.join(id).catch(() => {});
    const nm = (await mx.state(id, 'm.room.name')).name;
    if (!isStoryName(nm)) return null;
    mxRooms[id] = { id, name: nm, peer: null, story: true }; await mxSave(); return mxRooms[id];
  } catch { return null; }
}
async function openNewStory() {
  if (!mx.account()) return;
  if (!mxOwnStoryRoom()) toast('Opening…', 1500);
  const mine = await findOwnStoryRoom();
  if (mine) return pickStoryFiles(mine.id);
  // first story: choose who may see it (people from your chat list)
  const peers = Object.values(mxRooms).filter((r) => !r.story && !r.group && r.peer && /^@/.test(r.peer)).map((r) => ({ id: r.peer, name: r.name || mxShort(r.peer) }));
  const chosen = new Set(); let term = '', found = [], seq = 0, tm = null;
  const list = h('div', { class: 'st-pick' });
  const paint = () => {
    const t = term.toLowerCase(), have = new Set(peers.map((p) => p.id));
    const rows = [...peers.filter((p) => !t || p.name.toLowerCase().includes(t) || p.id.toLowerCase().includes(t)), ...found.filter((u) => !have.has(u.id))];
    list.replaceChildren(...(rows.length ? rows.map((p) => { const cb = h('input', { type: 'checkbox', onchange: () => { cb.checked ? chosen.add(p.id) : chosen.delete(p.id); } }); cb.checked = chosen.has(p.id); return h('label', { class: 'st-pickrow' }, cb, mxUserAv(p.id, 34), h('span', {}, p.name, h('small', { class: 'muted', style: { display: 'block' } }, p.id))); }) : [h('div', { class: 'empty' }, term ? 'Nobody found' : 'No people in your chat list yet. Search by name or @user:server.')]));
  };
  const find = h('input', { class: 'input', type: 'search', placeholder: 'Search people', autocomplete: 'off', oninput: (e) => {
    term = e.target.value.trim(); paint(); clearTimeout(tm);
    if (term.length < 2) { found = []; return; }
    tm = setTimeout(async () => { const my = ++seq; let r = []; try { r = await mx.searchUsers(term); } catch {} if (my !== seq) return; found = r.map((u) => { if (u.avatar_url) mxNoteAv(u.user_id, u.avatar_url); if (u.display_name) mxNames[u.user_id] = u.display_name; return { id: u.user_id, name: u.display_name || u.user_id }; }); if (/^@[^:\s]+:[^\s]+$/.test(term) && !found.some((u) => u.id === term)) found.unshift({ id: term, name: term }); paint(); }, 350);
  } });
  paint();
  const sh = openSheet('Who can see your stories?', h('div', {}, h('p', { class: 'muted' }, 'A private room named “' + myLocal() + '-intersectstories” is created. It is hidden from your chat list.'), find, list,
    h('button', { class: 'btn', type: 'button', style: { width: '100%', marginTop: '12px' }, onclick: async (e) => {
      e.currentTarget.disabled = true;
      try {
        const id = await mx.createStories(myLocal() + '-intersectstories', [...chosen]);
        mxRooms[id] = { id, name: myLocal() + '-intersectstories', peer: null, story: true }; await mxSave(); mx.putData('org.intersect.stories', { room_id: id }).catch(() => {});
        sh.close(); toast('Stories room created'); paintStories(); pickStoryFiles(id);
      } catch (ex) { e.currentTarget.disabled = false; toast('Could not create it' + (ex && ex.message ? ': ' + ex.message : '')); }
    } }, 'Create and continue')));
}
function pickStoryFiles(roomId) {
  const input = h('input', { type: 'file', multiple: true, accept: 'image/*,video/*', style: { display: 'none' } });
  input.addEventListener('change', async () => {
    const files = [...input.files]; input.remove();
    for (let fi = 0; fi < files.length; fi++) {
      let f = files[fi];
      if (f.type.startsWith('image/')) { // edit first: crop, rotate, text, drawing
        const out = await editImage(f, { label: 'Post', step: files.length > 1 ? `${fi + 1} / ${files.length}` : '' });
        if (!out) continue;
        f = out instanceof File ? out : new File([out], (f.name || 'story').replace(/\.[^.]+$/, '') + '.jpg', { type: 'image/jpeg' });
      }
      try { const { kind, blob, meta } = await prepareMedia(f); await sendMedia(kind, blob, { ...meta, conv: MX + roomId }); } catch (ex) { toast(ex && /big/.test(ex.message) ? 'That file is too big' : 'Could not add ' + (f.name || 'file')); }
    }
    if (files.length) { toast('Story posted'); paintStories(); }
  });
  document.body.append(input); input.click();
}
function seenBy(entry, idx, items) {
  const seen = mxStorySeen[entry.room.id] || {}, order = items.map((r) => r.eid), out = [];
  for (const [u, v] of Object.entries(seen)) { const i = order.indexOf(v.eid); if (i >= idx) out.push(u); }
  return out;
}
async function openStoryViewer(entries, start) {
  if (storyEnd) storyEnd();
  let ei = Math.max(0, entries.indexOf(start)), ii = 0, timer = null, paused = false, t0 = 0, left = 5000, vid = null;
  const me = mx.account().userId;
  const bars = h('div', { class: 'sv-bars' }), stage = h('div', { class: 'sv-stage' }), head = h('div', { class: 'sv-head' });
  const reply = h('input', { class: 'input sv-reply', placeholder: 'Reply…', autocomplete: 'off', maxlength: 500 });
  const seenBtn = h('button', { type: 'button', class: 'sv-seen', onclick: () => showSeen() });
  const foot = h('div', { class: 'sv-foot' });
  const root = h('div', { class: 'story-view' }, bars, head, stage, foot);
  const end = () => { clearTimeout(timer); if (vid) try { vid.pause(); } catch {} root.remove(); if (storyEnd === end) storyEnd = null; };
  storyEnd = end;
  const entry = () => entries[ei], items = () => entry().items;
  const isMine = () => entry().k === myLocal();
  async function show() {
    clearTimeout(timer); vid = null;
    const e = entry(), its = items(), rec = its[ii];
    if (!rec) return next();
    bars.replaceChildren(...its.map((_, i) => h('i', {}, h('b', { style: { width: i < ii ? '100%' : '0%' } }))));
    head.replaceChildren(mxUserAv(e.uid, 34), h('div', { class: 'sv-who' }, h('b', {}, isMine() ? 'You' : e.name), h('span', {}, fmtAgo(rec.ts))), h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Close', html: ic.close, onclick: end }));
    const u = await urlFor(rec.id);
    if (entry() !== e || items()[ii] !== rec) return;
    stage.replaceChildren(u ? (rec.kind === 'video' ? (vid = h('video', { src: u, playsinline: '', autoplay: '', class: 'sv-media' })) : h('img', { src: u, alt: '', class: 'sv-media' })) : h('div', { class: 'empty' }, 'Not available'));
    foot.replaceChildren(isMine() ? seenBtn : h('form', { class: 'sv-form', onsubmit: (ev) => { ev.preventDefault(); sendReply(); } }, reply, h('button', { class: 'btn', type: 'submit' }, 'Send')));
    if (isMine()) { const n = seenBy(e, ii, its).length; seenBtn.textContent = '👁 ' + n + (n === 1 ? ' view' : ' views') + ' · swipe up'; }
    else { storyMarkSeen(rec.id); if (rec.eid) mx.receipt(e.room.id, rec.eid, false).catch(() => {}); }
    left = rec.kind === 'video' ? 0 : 5000;
    if (vid) { vid.onended = next; vid.onloadedmetadata = () => {}; }
    start1();
  }
  function start1() {
    const fill = bars.children[ii] && bars.children[ii].firstChild;
    clearTimeout(timer);
    if (vid) { const tick = () => { if (!storyEnd || storyEnd !== end) return; if (fill && vid.duration) fill.style.width = (vid.currentTime / vid.duration) * 100 + '%'; if (!vid.ended) requestAnimationFrame(tick); }; tick(); return; }
    t0 = Date.now(); if (fill) { fill.style.transition = 'none'; fill.style.width = (100 - (left / 5000) * 100) + '%'; void fill.offsetWidth; fill.style.transition = `width ${left}ms linear`; fill.style.width = '100%'; }
    timer = setTimeout(next, left);
  }
  function pause() { if (paused) return; paused = true; if (vid) vid.pause(); else { clearTimeout(timer); left = Math.max(0, left - (Date.now() - t0)); const f = bars.children[ii] && bars.children[ii].firstChild; if (f) { f.style.transition = 'none'; f.style.width = getComputedStyle(f).width; } } }
  function resume() { if (!paused) return; paused = false; if (vid) vid.play().catch(() => {}); else start1(); }
  function next() { if (ii + 1 < items().length) { ii++; return show(); } if (ei + 1 < entries.length) { ei++; ii = 0; return show(); } end(); }
  function prev() { if (ii > 0) { ii--; return show(); } if (ei > 0) { ei--; ii = Math.max(0, entries[ei].items.length - 1); return show(); } show(); }
  async function sendReply() {
    const text = reply.value.trim(); if (!text) return;
    const e = entry(); reply.value = '';
    try {
      let room = Object.values(mxRooms).find((r) => !r.story && !r.group && r.peer === e.uid);
      const conv = room ? MX + room.id : await mxCreate(e.uid, '');
      const srec = items()[ii];
      await addOutgoing({ id: newId(), conv, mine: true, ts: Date.now(), type: 'text', text, status: 'sending', liked_by: {}, ...(srec ? { reply: { id: srec.id, mineQuoted: false, snip: '📷 Story' } } : {}) });
      toast('Reply sent');
    } catch (ex) { toast('Could not send the reply'); reply.value = text; }
  }
  function showSeen() {
    if (!isMine()) return;
    pause();
    const e = entry(), who = seenBy(e, ii, items());
    const sh = openSheet('Seen by ' + who.length, who.length ? h('div', { class: 'st-pick' }, who.map((u) => h('div', { class: 'st-pickrow' }, mxUserAv(u, 34), h('span', {}, mxShort(u))))) : h('p', { class: 'muted' }, 'Nobody has seen this yet.'));
    const obs = new MutationObserver(() => { if (!document.querySelector('.sheet-wrap')) { obs.disconnect(); resume(); } }); obs.observe(document.body, { childList: true });
  }
  // gestures: tap left/right, hold to pause, swipe up (seen by / reply), swipe down (close)
  let sx = 0, sy = 0, st = 0, moved = false, holdT = null;
  stage.addEventListener('pointerdown', (ev) => { sx = ev.clientX; sy = ev.clientY; st = Date.now(); moved = false; holdT = setTimeout(pause, 220); });
  stage.addEventListener('pointermove', (ev) => { if (Math.hypot(ev.clientX - sx, ev.clientY - sy) > 12) moved = true; });
  stage.addEventListener('pointerup', (ev) => {
    clearTimeout(holdT); const dx = ev.clientX - sx, dy = ev.clientY - sy;
    if (Math.abs(dy) > 60 && Math.abs(dy) > Math.abs(dx)) { resume(); if (dy < 0) { if (isMine()) showSeen(); else reply.focus(); } else end(); return; }
    if (paused && Date.now() - st > 220) { resume(); return; }
    resume();
    if (moved) return;
    const r = stage.getBoundingClientRect(); (ev.clientX - r.left < r.width * 0.35) ? prev() : next();
  });
  stage.addEventListener('pointercancel', () => { clearTimeout(holdT); resume(); });
  reply.addEventListener('focus', pause); reply.addEventListener('blur', resume);
  document.body.append(root);
  show();
}
const fmtAgo = (ts) => { const m = Math.max(0, Math.round((Date.now() - ts) / 60000)); return m < 1 ? 'just now' : m < 60 ? m + ' min ago' : Math.round(m / 60) + ' h ago'; };
// swipe right in the chat list opens the stories sidebar (touch devices; on a computer there is the Stories button under the list)
function wireStoriesSwipe(side) {
  // like the shared-media panel: the sidebar follows the finger while opening and closing
  let x0 = 0, y0 = 0, t0 = 0, ok = false, mode = null, w = 0, last = 0, lastT = 0, vel = 0, pn = null;
  side.addEventListener('touchstart', (e) => {
    const t = e.touches[0]; x0 = last = t.clientX; y0 = t.clientY; t0 = lastT = Date.now(); mode = null; vel = 0;
    ok = e.touches.length === 1 && !e.target.closest('input, textarea, .pop, .sheet-wrap') && (!appEl.classList.contains('in-chat') || e.currentTarget !== sideEl);
  }, { passive: true });
  side.addEventListener('touchmove', (e) => {
    if (!ok) return;
    const t = e.touches[0], dx = t.clientX - x0, dy = t.clientY - y0, now = Date.now();
    if (!mode) {
      if (Math.abs(dy) > 14 && Math.abs(dy) > Math.abs(dx)) { ok = false; return; }
      if (Math.abs(dx) < 10 || Math.abs(dx) < Math.abs(dy) * 1.4) return;
      if (dx > 0 && !storiesOpen() && mx.account()) { pn = ensureStories(); paintStories(); storiesBackfill(); mode = 'open'; }
      else if (dx < 0 && storiesOpen()) { pn = storiesEl; mode = 'close'; }
      else { ok = false; return; }
      w = pn.offsetWidth || side.offsetWidth; pn.style.transition = 'none';
    }
    if (e.cancelable) e.preventDefault();
    const tx = mode === 'open' ? Math.max(0, Math.min(w, dx)) - w : Math.min(0, Math.max(-w, dx));
    pn.style.transform = `translateX(${tx}px)`;
    if (now > lastT) { vel = 0.4 * vel + 0.6 * ((t.clientX - last) / (now - lastT)); last = t.clientX; lastT = now; }
  }, { passive: false });
  const end = (e) => {
    if (!ok || !mode) { ok = false; return; }
    ok = false;
    const t = (e.changedTouches && e.changedTouches[0]) || { clientX: last }, dx = t.clientX - x0;
    const open = mode === 'open' ? (dx > w * 0.3 || vel > 0.5) && vel > -0.5 : !(-dx > w * 0.3 || vel < -0.5);
    pn.style.transition = ''; pn.style.transform = '';
    pn.classList.toggle('in', open); mode = null;
  };
  side.addEventListener('touchend', end, { passive: true });
  side.addEventListener('touchcancel', end, { passive: true });
}

async function mxToggleBlock(uid) {
  const blocked = mxIgnored.has(uid);
  if (!confirm(blocked ? `Unblock ${uid}?` : `Block ${uid}? You will stop receiving their messages and invitations (Matrix ignore list).`)) return;
  const next = new Set(mxIgnored); if (blocked) next.delete(uid); else next.add(uid);
  try { await mx.setIgnored([...next]); mxIgnored = next; toast(blocked ? 'Unblocked' : 'Blocked'); } catch { toast('Could not update the block list'); }
}
// typing notification (m.typing): sent while you type, shown as three jumping dots
function mxTypePing() {
  if (!S.conv || !isMx(S.conv) || S.settings.mxTyping === false || !mx.account()) return;
  if (!inputEl.value.trim()) return mxTypeStop();
  const room = mxRoomOf(S.conv);
  if (!mxTypingOn || mxTypingRoom !== room || Date.now() - mxTypingOn > 4000) { mxTypingOn = Date.now(); mxTypingRoom = room; mx.typing(room, true).catch(() => {}); }
  clearTimeout(mxTypingT); mxTypingT = setTimeout(mxTypeStop, 5000);
}
function mxTypeStop() {
  clearTimeout(mxTypingT);
  if (!mxTypingOn) return;
  const room = mxTypingRoom; mxTypingOn = 0; mxTypingRoom = null;
  if (room && mx.account()) mx.typing(room, false).catch(() => {});
}
// read receipts (m.read; m.read.private when you switched them off so the server still knows what you read)
async function mxSendReceipt(conv) {
  if (!isMx(conv) || !mx.account() || document.visibilityState !== 'visible') return;
  const roomId = mxRoomOf(conv);
  const last = (await db.msgsByConv(conv, 60)).filter((r) => !r.mine && r.eid && r.type !== 'call').sort((x, y) => y.ts - x.ts)[0];
  if (!last || mxLastRcpt[roomId] === last.eid) return;
  mxLastRcpt[roomId] = last.eid;
  try { await mx.receipt(roomId, last.eid, S.settings.mxReceipts === false); } catch {}
}
async function mxReceiptsIn(roomId, content, me) {
  if (S.settings.mxReceipts === false) return;
  const conv = MX + roomId, recs = await db.msgsByConv(conv, 2000);
  let best = 0;
  for (const [eid, types] of Object.entries(content || {})) {
    if (!Object.keys((types && types['m.read']) || {}).some((u) => u !== me)) continue;
    const r = recs.find((x) => x.eid === eid); if (r) best = Math.max(best, r.ts);
  }
  if (!best) return;
  for (const r of recs) if (r.mine && r.ts <= best && r.type !== 'call' && r.status !== 'read' && r.status !== 'sending' && r.status !== 'failed') { r.status = 'read'; await db.msgPut(r); if (V.conv === conv) updateRow(r); }
}
const mxSave = () => Promise.all([db.kvSet('mxrooms', mxRooms), db.kvSet('mxinvites', mxInvites)]);
const mxEnabled = () => !!S.me && !isRoom(S.me.username);
const roleOf = (conv) => (isMx(conv) ? 'u' : S.me.isAdmin ? 'a' : 'u'); // my side in liked_by / pins
const mxKey = (roomId) => db.keyGet(MX + roomId);

async function mxStart() {
  if (!mxEnabled()) return;
  mxRooms = (await db.kvGet('mxrooms')) || {}; mxInvites = (await db.kvGet('mxinvites')) || {}; mxStorySeen = (await db.kvGet('mxstoryseen')) || {};
  if (!(await mx.init())) return;
  mxMutes = (await db.kvGet('mxmutes')) || {};
  mxAvInit();
  mx.ignored().then((l) => { mxIgnored = new Set(l); }).catch(() => {}); applyStatus(false);
  if (!mx.isRunning()) mx.start(mxOnSync, (st) => { mxState = st; if (st === 'auth') { toast('Matrix session expired. Login again in Settings.', 5000); } });
}
async function mxName(userId) {
  const p = await mx.profile(userId);
  return (p && p.displayname) || userId;
}
async function mxResolve(roomId) {
  if (!mx.account()) return;
  const r = mxRooms[roomId] || (mxRooms[roomId] = { id: roomId, name: null, peer: null });
  if (r.rname === undefined) { try { r.rname = ((await mx.stateLow(roomId, 'm.room.name')) || {}).name || ''; } catch { r.rname = ''; } }   // an explicit room name wins over the other person's name
  if (isStoryName(r.rname)) { r.story = true; r.name = r.rname; r.group = false; return; }
  if (r.jc > 2) { // more than two people: it is a group, no need to download the member list (rooms can have thousands of people)
    r.group = true;
    if (!r.name) r.name = (r.heroes || []).slice(0, 3).map((u) => mxNames[u] || u.split(':')[0].replace(/^@/, '')).join(', ');
    mx.roomAvatar(roomId).then((u) => mxSetRoomAv(r, u));
    if (r.rname) r.name = r.rname;
    if (!r.name) r.name = 'Matrix chat';
    return;
  }
  try {
    const me = mx.account().userId, j = await mx.members(roomId);
    for (const [u, v] of Object.entries(j)) { if (v && v.display_name) mxNames[u] = v.display_name; if (v && v.avatar_url && Object.keys(j).length <= 12) mxNoteAv(u, v.avatar_url); }
    const others = Object.keys(j).filter((u) => u !== me);
    r.group = others.length > 1;
    if (others.length === 1) mxSetRoomAv(r, j[others[0]] && j[others[0]].avatar_url);
    if (others.length === 1 && !r.peer) { r.peer = others[0]; r.name = (j[others[0]] && j[others[0]].display_name) || others[0]; }
    else if (others.length > 1 && !r.name) r.name = others.map((u) => (j[u] && j[u].display_name) || u.split(':')[0].replace(/^@/, '')).slice(0, 3).join(', ');
  } catch {}
  if (r.group) mx.roomAvatar(roomId).then((u) => mxSetRoomAv(r, u));
  if (r.rname) r.name = r.rname;
  if (!r.name) r.name = r.peer || 'Matrix chat';
}
// Matrix avatars: mxc -> data URL (media needs auth on matrix.org, so <img src> can't point at it directly)
const mxAvCache = {};
let mxAvLoaded = false;
function mxSetRoomAv(r, mxc) {
  if (!mxc || !/^mxc:\/\//.test(mxc)) { if (r.avMxc) { r.avMxc = null; renderSidebar(); if (V.conv === MX + r.id) renderHead(MX + r.id); } return; }
  r.avMxc = mxc;
  if (mxAvCache[mxc]) return;
  mxAvCache[mxc] = 'pending';
  mxLoadOwnAvatar(mxc).then(async (d) => {
    if (!d) { delete mxAvCache[mxc]; return; }
    mxAvCache[mxc] = d;
    const store = (await db.kvGet('mxav')) || {}; store[mxc] = d; await db.kvSet('mxav', store);
    renderSidebar(); if (V.conv === MX + r.id) renderHead(MX + r.id);
  }).catch(() => { delete mxAvCache[mxc]; });
}
const mxAvOf = (r) => { const d = r && r.avMxc && mxAvCache[r.avMxc]; return d && d !== 'pending' ? d : null; };
async function mxAvInit() {
  if (mxAvLoaded) return; mxAvLoaded = true;
  Object.assign(mxAvCache, (await db.kvGet('mxav')) || {});
  let busy = false;
  const all = async () => { if (busy || !mx.account()) return; busy = true; try { for (const r of Object.values(mxRooms)) { if (!r.story && (r.group || r.peer || !r.name || r.name === 'Matrix chat')) await mxResolve(r.id).catch(() => {}); } } finally { busy = false; } };
  all(); setInterval(all, 300000);
}
async function mxOnSync(r, initial) {
  const rooms = r.rooms || {}, me = mx.account().userId;
  for (const [id, inv] of Object.entries(rooms.invite || {})) {
    if (((inv.invite_state && inv.invite_state.events) || []).some((e) => e.type === 'm.room.name' && isStoryName((e.content || {}).name))) { // someone shared their stories with you: join quietly
      const nm = ((inv.invite_state.events.find((e) => e.type === 'm.room.name') || {}).content || {}).name;
      const mem = inv.invite_state.events.find((e) => e.type === 'm.room.member' && e.state_key === me);
      mxRooms[id] = mxRooms[id] || { id, name: nm, peer: null, story: true };
      mxInvites[id] = { by: (mem && mem.sender) || 'someone', story: true, name: nm }; continue;
    }
    const ev = ((inv.invite_state && inv.invite_state.events) || []).find((e) => e.type === 'm.room.member' && e.state_key === me);
    mxInvites[id] = { by: (ev && ev.sender) || 'someone' };
  }
  for (const id of Object.keys(rooms.leave || {})) { delete mxRooms[id]; delete mxInvites[id]; if (S.conv === MX + id) closeChat(); }
  for (const [id, jr] of Object.entries(rooms.join || {})) {
    delete mxInvites[id];
    await mxStoryCheck(id, jr);
    if (mxRooms[id].story) { mxRooms[id].group = false; }
    else if (!mxRooms[id] || !mxRooms[id].name) { if (initial) mxResolve(id).then(() => renderSidebar()).catch(() => {}); else await mxResolve(id); }
    for (const ev of (jr.timeline && jr.timeline.events) || []) { try { await mxIncoming(id, ev, initial); } catch {} }
    for (const ev of (jr.ephemeral && jr.ephemeral.events) || []) {
      try {
        if (ev.type === 'm.typing') { const ids = ((ev.content || {}).user_ids || []).filter((u) => u !== me), was = (mxTyping[id] || []).length > 0; mxTyping[id] = ids; for (const u of ids) if (!mxNames[u]) mxName(u).then((n) => { if (n !== u) { mxNames[u] = n; if (S.conv === MX + id) renderHead(S.conv); renderSidebar(); } }).catch(() => {}); if (S.conv === MX + id) renderHead(S.conv); renderSidebar(); }
        else if (ev.type === 'm.receipt') { if (mxRooms[id].story) await storyReceipts(id, ev.content, me); else await mxReceiptsIn(id, ev.content, me); }
      } catch {}
    }
  }
  if (S.conv && isMx(S.conv)) mxSendReceipt(S.conv);
  await mxSave(); renderSidebar(); storyClean(); if (storiesOpen()) paintStories();
}
const mxDescribe = (p) => (p.t === 'gif' ? '[GIF]' : p.t === 'loc' ? '📍 Location' : p.t === 'media' ? `[${p.kind || 'file'}] ${p.name || ''}`.trim() : '');
async function mxIncoming(roomId, ev, initial) {
  const conv = MX + roomId, me = mx.account().userId, c = ev.content || {};
  if (ev.type === 'm.room.encrypted') {
    const id = 'e' + String(ev.event_id).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 46);
    if (await db.msgGet(id)) return;
    await db.msgPut({ id, conv, mine: ev.sender === me, ts: ev.origin_server_ts || Date.now(), type: 'text', text: '🔒 Matrix end-to-end encrypted message — this app cannot read those. Start a new chat from here instead.', liked_by: {} });
    return;
  }
  const POLL_START = ['org.matrix.msc3381.poll.start', 'm.poll.start'], POLL_RESP = ['org.matrix.msc3381.poll.response', 'm.poll.response'];
  if (ev.type === 'm.room.redaction') {
    const tgt = ev.redacts || c.redacts;
    if (tgt) { const hit = (await db.msgGet('e' + String(tgt).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 46))) || (initial ? null : (await db.msgsByConv(conv, 300)).find((x) => x.eid === tgt)); if (hit && !hit.redacted) await mxTombstone(hit); }
    return;
  }
  if (ev.type !== 'm.room.message' && ev.type !== 'org.intersect.ctrl' && !POLL_START.includes(ev.type) && !POLL_RESP.includes(ev.type)) return;
  const mine = ev.sender === me;
  if (POLL_RESP.includes(ev.type)) {
    const rr = c['m.relates_to'], ans = c['org.matrix.msc3381.poll.response'] || c['m.poll.response'];
    if (rr && rr.event_id && ans && Array.isArray(ans.answers)) {
      const pr = (await db.msgsByConv(conv, 1000)).find((x) => x.eid === rr.event_id && x.type === 'poll');
      if (pr) { applyVote(pr, ev.sender, ans.answers); await db.msgPut(pr); if (V.conv === conv) updateRow(pr); }
    }
    return;
  }
  const rel = c['m.relates_to'];
  if (ev.type === 'm.room.message' && rel && rel.rel_type === 'm.replace' && rel.event_id) { // someone edited a message (any Matrix app)
    const nc = c['m.new_content'];
    if (nc && typeof nc.body === 'string') {
      const r = (await db.msgsByConv(conv, 1000)).find((x) => x.eid === rel.event_id);
      if (r && r.type === 'text' && r.mine === mine) { r.text = nc.body.slice(0, 8000); r.edited = true; await db.msgPut(r); if (V.conv === conv) updateRow(r); }
    }
    return;
  }
  if (ev.type === 'org.intersect.ctrl' && Array.isArray(c['org.intersect.sig'])) {
    if (!mine && Date.now() - (ev.origin_server_ts || 0) < 90000) for (const it of c['org.intersect.sig'].slice(0, 40)) { try { rtc.onSignal({ conv, sid: String(it.sid), d: it.d }); } catch {} }
    return;
  }
  const id = cleanId(c['org.intersect.id']) || 'e' + String(ev.event_id).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 46);
  const key = await mxKey(roomId);
  let p = null, locked = null;
  if (c['org.intersect.enc']) {
    if (key) { try { p = await decryptJson(key, c['org.intersect.enc'], id); } catch { locked = c['org.intersect.enc']; } } else locked = c['org.intersect.enc'];
  } else if (c['org.intersect.p'] && typeof c['org.intersect.p'] === 'object') p = c['org.intersect.p'];
  else if (ev.type === 'm.room.message' && ['m.image', 'm.video', 'm.audio', 'm.file'].includes(c.msgtype) && typeof c.url === 'string' && c.url.startsWith('mxc://')) {
    const info = c.info || {}, g = c['org.intersect.grp'] || {};
    p = { t: 'media', ts: ev.origin_server_ts, kind: { 'm.image': 'image', 'm.video': 'video', 'm.audio': 'voice', 'm.file': 'file' }[c.msgtype], mime: info.mimetype || '', name: c.filename || c.body || 'file', size: info.size, w: info.w, h: info.h, dur: (info.duration || 0) / 1000, mxc: c.url, enc: false, grp: g.grp, gi: g.gi, gn: g.gn };
    if (p.kind === 'voice' && !c['org.matrix.msc3245.voice']) p.kind = 'file';
  } else if (ev.type === 'm.room.message' && c.msgtype === 'm.location' && /^geo:(-?[\d.]+),(-?[\d.]+)/.test(c.geo_uri || '')) { const g = /^geo:(-?[\d.]+),(-?[\d.]+)/.exec(c.geo_uri); p = { t: 'loc', lat: Number(g[1]), lon: Number(g[2]), ts: ev.origin_server_ts }; }
  else if (POLL_START.includes(ev.type)) {
    const pc = c['org.matrix.msc3381.poll.start'] || c['m.poll'] || c['m.poll.start'];
    const tx = (v) => (typeof v === 'string' ? v : Array.isArray(v) ? String((v[0] && v[0].body) || '') : '');
    if (pc && pc.question && Array.isArray(pc.answers)) {
      const q = tx(pc.question['org.matrix.msc1767.text']) || pc.question.body || tx(pc.question['m.text']);
      const opts = pc.answers.slice(0, 20).map((a) => ({ id: String(a.id || a['m.id'] || '').slice(0, 64), text: String(tx(a['org.matrix.msc1767.text']) || tx(a['m.text']) || a.body || '').slice(0, 200) })).filter((o) => o.id && o.text);
      if (q && opts.length) p = { t: 'poll', q: String(q).slice(0, 300), opts, multi: Number(pc.max_selections) > 1, ts: ev.origin_server_ts };
    }
  }
  else if (ev.type === 'm.room.message' && typeof c.body === 'string') p = { t: 'text', text: c.body.slice(0, 8000), ts: ev.origin_server_ts };
  if (p && p.t === 'ctrl') {
    const r = await db.msgGet(String(p.id));
    if (r && r.conv === conv) {
      const role = mine ? 'u' : 'a';
      if (p.op === 'react') { r.liked_by = r.liked_by || {}; if (p.emoji) r.liked_by[role] = String(p.emoji).slice(0, 8); else delete r.liked_by[role]; await db.msgPut(r); if (V.conv === conv) updateRow(r); }
      else if (p.op === 'pin') { r.pinned = p.on ? true : undefined; if (!r.pinned) delete r.pinned; await db.msgPut(r); if (V.conv === conv) { updateRow(r); renderPinBar(); } }
      else if (p.op === 'edit' && r.type === 'text' && (mine ? r.mine : !r.mine) && typeof p.text === 'string') { r.text = p.text.slice(0, 8000); r.edited = true; await db.msgPut(r); if (V.conv === conv) updateRow(r); }
      else if (p.op === 'vote' && r.type === 'poll' && Array.isArray(p.sel)) { applyVote(r, ev.sender, p.sel); await db.msgPut(r); if (V.conv === conv) updateRow(r); }
      else if (p.op === 'del' && (mine ? r.mine : !r.mine)) { await db.msgDelete(r.id); await db.blobDel(r.id); if (V.conv === conv) removeRow(r.id); }
    } else if (!r && p.op === 'del' && !mine) await tombAdd(conv + ':' + String(p.id));
    return;
  }
  if (ev.type === 'org.intersect.ctrl') return;
  if (await db.msgGet(id)) return;
  if (await tombHas(conv + ':' + id)) return;
  const rec = { eid: ev.event_id, id, conv, mine, ts: Number(p && p.ts) || ev.origin_server_ts || Date.now(), liked_by: {}, ...(mine ? { status: 'sent', progress: 1, uploaded: true } : {}) };
  const room = mxRooms[roomId];
  if (!mine) rec.sender = ev.sender; else rec.sender = ev.sender;
  if (!mine && room && room.group) rec.nick = String(ev.sender).split(':')[0].replace(/^@/, '').slice(0, 24);
  if (!room.peer && !mine && !room.group) { room.peer = ev.sender; }
  { const rp = cleanReply((p && p.reply) || c['org.intersect.reply'], mine); if (rp) rec.reply = rp; }
  if (locked) Object.assign(rec, { type: 'locked', raw: locked });
  else if (!p) return;
  else if (p.t === 'text') Object.assign(rec, { type: 'text', text: String(p.text || '') });
  else if (p.t === 'poll' && typeof p.q === 'string' && Array.isArray(p.opts)) Object.assign(rec, { type: 'poll', q: p.q.slice(0, 300), opts: p.opts.slice(0, 20).map((o) => ({ id: String(o.id).slice(0, 64), text: String(o.text).slice(0, 200) })), multi: !!p.multi, votes: {} });
  else if (p.t === 'gif') Object.assign(rec, { type: 'gif', kind: p.kind === 'sticker' ? 'sticker' : 'gif', url: String(p.url || ''), thumb: p.thumb, w: p.w, h: p.h, title: String(p.title || '').slice(0, 120) });
  else if (p.t === 'loc') { const lat = Number(p.lat), lon = Number(p.lon); if (Math.abs(lat) <= 90 && Math.abs(lon) <= 180) Object.assign(rec, { type: 'loc', lat, lon, acc: Math.max(0, Math.round(Number(p.acc) || 0)) }); else return; }
  else if (p.t === 'media') {
    const kind = ['image', 'video', 'voice', 'file'].includes(p.kind) ? p.kind : 'file';
    Object.assign(rec, { type: 'media', kind, mime: String(p.mime || ''), name: String(p.name || '').slice(0, 120), size: Number(p.size) || 0, w: Number(p.w) || 0, h: Number(p.h) || 0, dur: Number(p.dur) || 0 });
    const g = cleanId(p.grp);
    if (g && (kind === 'image' || kind === 'video') && Number.isInteger(p.gi) && Number.isInteger(p.gn) && p.gn > 1 && p.gn <= 10 && p.gi >= 0 && p.gi < p.gn) Object.assign(rec, { grp: g, gi: p.gi, gn: p.gn });
    try {
      const buf = await mx.download(String(p.mxc || ''));
      { const bl = p.enc ? await decryptFile(key, buf, rec.id, rec.mime) : new Blob([buf], { type: rec.mime }); await db.blobSet(rec.id, bl); autoSave(rec, bl); }
    } catch { rec.expired = true; }
  } else return;
  await db.msgPut(rec);
  const open = V.conv === conv, seen = open && document.visibilityState === 'visible';
  if (open) { const near = V.msgsEl.scrollHeight - V.msgsEl.scrollTop - V.msgsEl.clientHeight < 160; if (near || !seen) V.pinned = true; addRow(rec, { animate: seen && !initial ? 'in' : null }); V.stick(); }
  if (!seen && !mine && !initial && !(mxRooms[roomId] || {}).story) {
    S.unread[conv] = (S.unread[conv] || 0) + 1; db.kvSet('unread', S.unread); updateBadge(); if (!isMuted(conv)) playPing();
    if (native) notifyNative(conv, 'mx' + roomId, rec); else if (!isMuted(conv) && document.hidden && 'Notification' in window && Notification.permission === 'granted') navigator.serviceWorker.ready.then((reg) => reg.showNotification('Intersect Messenger', { body: 'New message', tag: 'mx' + roomId })).catch(() => {});
  }
}
async function mxTransmit(rec) {
  const roomId = mxRoomOf(rec.conv), key = await mxKey(roomId);
  const isMedia = rec.type === 'media';
  const payload = { t: rec.type, ts: rec.ts };
  if (rec.type === 'text') payload.text = rec.text;
  else if (rec.type === 'gif') Object.assign(payload, { kind: rec.kind, url: rec.url, thumb: rec.thumb, w: rec.w, h: rec.h, title: rec.title });
  else if (rec.type === 'loc') Object.assign(payload, { lat: rec.lat, lon: rec.lon, acc: rec.acc });
  else if (rec.type === 'poll') Object.assign(payload, { q: rec.q, opts: rec.opts, multi: !!rec.multi });
  else {
    if (!rec.mxc) {
      setProgress(rec, 0, 'encrypting');
      const blob = await db.blobGet(rec.id);
      if (!blob) throw Object.assign(new Error('lost'), { status: 400 });
      const body = key ? new Blob([await encryptFile(key, blob, rec.id)]) : blob;
      setProgress(rec, 0.1, 'uploading');
      rec.mxc = await mx.upload(body, key ? 'file.bin' : rec.name, key ? '' : rec.mime); rec.mxEnc = !!key; await db.msgPut(rec);
    }
    Object.assign(payload, { kind: rec.kind, mime: rec.mime, name: rec.name, size: rec.size, w: rec.w, h: rec.h, dur: rec.dur, mxc: rec.mxc, enc: rec.mxEnc });
    if (rec.grp) Object.assign(payload, { grp: rec.grp, gi: rec.gi, gn: rec.gn });
  }
  if (rec.reply) payload.reply = { id: rec.reply.id, by: rec.reply.mineQuoted ? 'me' : 'peer', snip: rec.reply.snip };
  // With a chat password: our own encrypted envelope. Without one: ordinary Matrix events every Matrix app understands.
  let content, evType = 'm.room.message';
  if (!key && rec.type === 'poll') {
    evType = 'org.matrix.msc3381.poll.start';
    content = { 'org.matrix.msc3381.poll.start': { question: { 'org.matrix.msc1767.text': rec.q, body: rec.q, msgtype: 'm.text' }, kind: 'org.matrix.msc3381.poll.disclosed', max_selections: rec.multi ? rec.opts.length : 1, answers: rec.opts.map((o) => ({ id: o.id, 'org.matrix.msc1767.text': o.text })) },
      'org.matrix.msc1767.text': rec.q + '\n' + rec.opts.map((o, i) => `${i + 1}. ${o.text}`).join('\n'), 'org.intersect.id': rec.id };
  } else if (key) content = { msgtype: 'm.notice', body: '🔒 Encrypted message', 'org.intersect.id': rec.id, 'org.intersect.enc': await encryptJson(key, payload, rec.id) };
  else if (rec.type === 'text') content = { msgtype: 'm.text', body: rec.text, 'org.intersect.id': rec.id };
  else if (rec.type === 'gif') content = { msgtype: 'm.text', body: rec.url, 'org.intersect.id': rec.id, 'org.intersect.p': payload };
  else if (rec.type === 'loc') content = { msgtype: 'm.location', body: 'Location', geo_uri: `geo:${rec.lat},${rec.lon}`, 'org.intersect.id': rec.id };
  else {
    const mt = { image: 'm.image', video: 'm.video', voice: 'm.audio' }[rec.kind] || 'm.file';
    content = { msgtype: mt, body: rec.name || 'file', filename: rec.name || undefined, url: rec.mxc, 'org.intersect.id': rec.id,
      info: { mimetype: rec.mime || undefined, size: rec.size || undefined, ...(rec.w ? { w: rec.w, h: rec.h } : {}), ...(rec.dur ? { duration: Math.round(rec.dur * 1000) } : {}) } };
    if (rec.kind === 'voice') content['org.matrix.msc3245.voice'] = {};
    if (rec.grp) content['org.intersect.grp'] = { grp: rec.grp, gi: rec.gi, gn: rec.gn };
  }
  if (rec.reply && !key) content['org.intersect.reply'] = payload.reply;
  rec.eid = await mx.send(roomId, evType, content, rec.id);
  rec.status = 'sent'; rec.progress = 1; rec.phase = '';
  await db.msgPut(rec); updateRow(rec); updateSendBar();
}
// ---- calls over Matrix: the WebRTC offer/answer/ICE messages travel as small encrypted custom events in the room
const callKeys = new Map();
async function mxCallKey(conv) { if (!callKeys.has(conv)) callKeys.set(conv, (await deriveKeys(conv, 'intersect-matrix-call')).key); return callKeys.get(conv); }
const sigQ = new Map();
function mxSig(o) {
  const roomId = mxRoomOf(o.to);
  let q = sigQ.get(roomId); if (!q) { q = { items: [], t: 0 }; sigQ.set(roomId, q); }
  q.items.push({ sid: o.sid, d: o.d });
  if (!q.t) q.t = setTimeout(async () => { const items = q.items.splice(0); q.t = 0; try { await mx.send(roomId, 'org.intersect.ctrl', { 'org.intersect.sig': items }, newId()); } catch {} }, 120); // batch ICE candidates
  return true;
}
async function mxCtrl(conv, payload) {
  const roomId = mxRoomOf(conv), key = await mxKey(roomId), id = newId();
  const p = { t: 'ctrl', ts: Date.now(), ...payload };
  const content = key ? { 'org.intersect.id': id, 'org.intersect.enc': await encryptJson(key, p, id) } : { 'org.intersect.id': id, 'org.intersect.p': p };
  try { await mx.send(roomId, 'org.intersect.ctrl', content, id); } catch {}
}
async function mxSetPassword(roomId, pw) {
  const conv = MX + roomId;
  if (!pw) { await db.keyDel(conv); return; }
  await db.keySet(conv, (await deriveKeys(conv, pw)).key);
  const key = await mxKey(roomId);
  let changed = 0;
  for (const r of await db.msgsByConv(conv, 100000)) {
    if (r.type !== 'locked') continue;
    try {
      const p = await decryptJson(key, r.raw, r.id);
      if (p.t === 'text') { Object.assign(r, { type: 'text', text: String(p.text || '') }); delete r.raw; await db.msgPut(r); changed++; }
    } catch {}
  }
  if (changed) toast(`Unlocked ${changed} message${changed > 1 ? 's' : ''}`);
}
async function mxCreate(userId, pw) {
  userId = userId.trim();
  if (!/^@[^:\s]+:[^\s]+$/.test(userId)) throw new Error('Use the form @name:server.org');
  const roomId = await mx.createDm(userId);
  mxRooms[roomId] = { id: roomId, name: userId, peer: userId };
  if (pw) await mxSetPassword(roomId, pw);
  await mxSave(); renderSidebar();
  mxName(userId).then((n) => { if (mxRooms[roomId] && n !== userId) { mxRooms[roomId].name = n; mxSave(); renderSidebar(); if (S.conv === MX + roomId) renderHead(S.conv); } });
  return MX + roomId;
}
function openMatrixLogin(then, { standalone = false, prefill = null } = {}) {
  const hs = h('input', { class: 'input', placeholder: 'Homeserver (default: matrix.org)', autocomplete: 'off' });
  const un = h('input', { class: 'input', placeholder: 'Matrix ID, e.g. @you:matrix.org', autocomplete: 'off' });
  const pw = h('input', { class: 'input', type: 'password', placeholder: 'Matrix account password' });
  const err = h('div', { class: 'err' });
  const btn = h('button', { class: 'btn', style: { flex: 1 }, type: 'submit' }, 'Login');
  const sso = h('button', { class: 'btn ghost', style: { flex: 1 }, type: 'button', onclick: async () => {
    err.textContent = ''; sso.disabled = true;
    try {
      const { hs: base, url } = await mx.ssoStart(hs.value, native ? 'intersect-messenger://sso' : location.origin + '/');
      try { localStorage.setItem('mx_sso', JSON.stringify({ hs: base, standalone, t: Date.now() })); } catch {}
      if (native) nat.openUrl(url); else location.href = url;
    } catch (ex) { err.textContent = ex.status === 0 && ex.code === 'offline' ? 'Could not reach the homeserver.' : (ex.message || 'Single sign-on is not available.'); }
    sso.disabled = false;
  } }, 'Login SSO');
  const sh = openSheet('Login to Matrix', h('form', { onsubmit: async (e) => {
    e.preventDefault(); if (Date.now() < loginUntil) return; err.textContent = ''; btn.disabled = true; btn.textContent = 'Logging in…';
    try { await mx.login(un.value, pw.value, hs.value); { const a = mx.account(); if (a) rememberPw('matrix', a.userId, a.hs, pw.value); } sh.close(); if (standalone) return startMatrixOnly(); await mxStart(); toast('Matrix connected'); renderSidebar(); then && then(); }
    catch (ex) { err.textContent = ex.status === 403 ? 'Wrong Matrix ID or password.' : ex.status === 0 ? 'Could not reach the homeserver' + (ex.hs ? ' (' + ex.hs + ')' : '') + '.' : (ex.message || 'Login failed') + (ex.hs ? ' (' + ex.hs + ')' : ''); if (ex.status === 403 || ex.status === 429) loginFails++; if (loginFails >= 2 || ex.status === 429) { loginFails = 0; loginUntil = Date.now() + 10000; lockBtn(btn, 'Login', 10); } else { btn.disabled = false; btn.textContent = 'Login'; } }
  } },
    h('p', { class: 'muted' }, 'Your messages with other people go straight to your Matrix homeserver, not through this app’s server. Your Matrix password is sent only to your homeserver and is not stored here.'),
    hs, un, pw, err, h('div', { class: 'row-flex' }, btn, sso)), { center: true });
  if (prefill) { un.value = prefill.user || ''; if (prefill.hs && !/matrix-client\.matrix\.org/.test(prefill.hs)) hs.value = prefill.hs; pw.focus(); } else un.focus();
}
function openMatrixNew(prefill) {
  if (!mx.account()) return openMatrixLogin(() => openMatrixNew(prefill));
  const who = h('input', { class: 'input', placeholder: '@friend:matrix.org', autocomplete: 'off', value: typeof prefill === 'string' ? prefill : '' });
  const pw = h('input', { class: 'input', type: 'password', placeholder: 'Chat password (optional, share it with them)' });
  const err = h('div', { class: 'err' });
  const btn = h('button', { class: 'btn', type: 'submit' }, 'Start chat');
  const sh = openSheet('New chat (Matrix)', h('form', { onsubmit: async (e) => {
    e.preventDefault(); err.textContent = ''; btn.disabled = true;
    try { const conv = await mxCreate(who.value, pw.value); sh.close(); openConv(conv); }
    catch (ex) { err.textContent = ex.status === 404 ? 'That user does not exist.' : (ex.message || 'Could not start the chat'); btn.disabled = false; }
  } },
    h('p', { class: 'muted' }, `Signed in as ${mx.account().userId}. The chat runs over the Matrix network. Without a chat password messages are readable by the homeservers; with one (you both enter the same password) they are encrypted on your device first.`),
    who, pw, err, btn), { center: true });
  who.focus();
}
function openInvite(id) {
  const inv = mxInvites[id] || {};
  const pw = h('input', { class: 'input', type: 'password', placeholder: 'Chat password (optional, leave empty if none)' });
  const sh = openSheet('Chat invitation', h('div', {},
    h('p', {}, inv.by || 'Someone', ' invited you to chat.'), pw,
    h('div', { class: 'row-flex', style: { marginTop: '10px' } },
      h('button', { class: 'btn', style: { flex: 1 }, onclick: async () => {
        try { await mx.join(id, [String(inv.by || '').split(':').slice(1).join(':')]); }
        catch (ex) { return toast('Could not join: ' + (ex.code ? ex.code + (ex.message && ex.message !== ex.code ? ' – ' + ex.message : '') : ex.message || 'unknown error'), 7000); }
        // joined: everything after this is best effort and must not report a failed join
        delete mxInvites[id];
        try { await mxResolve(id); } catch {}
        try { if (pw.value) await mxSetPassword(id, pw.value); } catch {}
        try { await mxSave(); } catch {}
        sh.close(); renderSidebar(); openConv(MX + id);
      } }, 'Accept'),
      h('button', { class: 'btn ghost', style: { flex: 1 }, onclick: async () => { try { await mx.leave(id); } catch {} delete mxInvites[id]; await mxSave(); sh.close(); renderSidebar(); } }, 'Decline'))), { center: true });
}
// ---- directory search from the chat list: public Matrix rooms / Matrix users
function openDirSearch(kind) {
  if (!mx.account()) return openMatrixLogin(() => openDirSearch(kind));
  const input = h('input', { class: 'input', placeholder: kind === 'rooms' ? 'Room name or topic' : 'Name or @user:server', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', value: sideQ });
  const out = h('div', { class: 'dir-list' }), note = h('div', { class: 'muted' });
  let timer = 0, seq = 0;
  const initial = (t) => h('div', { class: 'cd-av' }, String(t || '?').replace(/^[@#!]/, '').charAt(0).toUpperCase());
  const run = async () => {
    const term = input.value.trim(), my = ++seq; out.replaceChildren();
    if (!term) { note.textContent = kind === 'rooms' ? 'Type to search the public room directory of your homeserver.' : 'Type a name to search for people.'; return; }
    note.textContent = 'Searching…';
    try {
      const res = kind === 'rooms' ? await mx.searchRooms(term) : await mx.searchUsers(term);
      if (my !== seq) return;
      note.textContent = res.length ? '' : (kind === 'users' && /^@[^:\s]+:[^\s]+$/.test(term) ? '' : 'Nothing found.');
      if (kind === 'users' && /^@[^:\s]+:[^\s]+$/.test(term) && !res.some((u) => u.user_id === term)) res.unshift({ user_id: term, display_name: '' });
      for (const r of res) {
        const title = kind === 'rooms' ? (r.name || r.canonical_alias || r.room_id) : (r.display_name || r.user_id.replace(/^@/, '').split(':')[0]);
        const sub = kind === 'rooms' ? [r.canonical_alias, r.num_joined_members != null ? r.num_joined_members + ' people' : '', r.topic].filter(Boolean).join(' · ') : r.user_id;
        out.append(h('button', { type: 'button', class: 'dir-item', onclick: async (e) => {
          e.currentTarget.disabled = true;
          try {
            if (kind === 'users') { const conv = await mxCreate(r.user_id, ''); sh.close(); closeSideSearch(); openConv(conv); return; }
            const via = String(r.room_id).split(':').slice(1).join(':');
            const j = await mx.join(r.canonical_alias || r.room_id, via ? [via] : []);
            const id = j.room_id || r.room_id;
            mxRooms[id] = { ...(mxRooms[id] || { id, name: null, peer: null }), alias: r.canonical_alias };
            await mxResolve(id); mxRooms[id].group = true; if (r.name) mxRooms[id].name = r.name; await mxSave(); sh.close(); closeSideSearch(); renderSidebar(); openConv(MX + id);
          } catch (ex) { toast(ex.status === 403 ? 'You are not allowed to join that room.' : ex.status === 404 ? (kind === 'users' ? 'That user does not exist.' : 'Room not found.') : 'Could not open: ' + (ex.message || ex.errcode || 'error'), 4000); e.currentTarget.disabled = false; }
        } }, initial(title), h('div', { class: 'cd-mi' }, h('div', { class: 'cd-mn' }, title), h('div', { class: 'cd-mid' }, sub))));
      }
    } catch (ex) { if (my === seq) note.textContent = 'Search failed: ' + (ex.status === 403 ? 'your server does not allow it.' : (ex.message || 'error')); }
  };
  input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(run, 350); });
  const sh = openSheet(kind === 'rooms' ? 'Search rooms' : 'Search users', h('div', {}, input, note, out), { center: true });
  input.focus(); run();
}
// ---- pull down on the chat list to refresh
let ptrWired = null;
function wirePullRefresh() {
  if (ptrWired === sideEl) return; ptrWired = sideEl;
  const ind = h('div', { class: 'ptr' }, h('span', { class: 'ptr-spin' })); document.body.append(ind);
  let y0 = 0, x0 = 0, pull = 0, arm = false, busy = false;
  const set = (p, spin) => { ind.style.transform = `translate(-50%, ${Math.round(p - 70)}px)`; ind.style.opacity = String(Math.min(1, p / 30)); ind.classList.toggle('spin', !!spin); };
  sideEl.addEventListener('touchstart', (e) => {
    const list = e.target.closest && e.target.closest('.list'); arm = !busy && !!list && list.scrollTop <= 0 && e.touches.length === 1;
    y0 = e.touches[0].clientY; x0 = e.touches[0].clientX; pull = 0;
  }, { passive: true });
  sideEl.addEventListener('touchmove', (e) => {
    if (!arm) return;
    const dy = e.touches[0].clientY - y0, dx = e.touches[0].clientX - x0;
    if (dy <= 0 || Math.abs(dx) > Math.abs(dy)) { if (!pull) arm = dy > 0 || arm; return; }
    pull = Math.min(90, dy * 0.5); set(pull, false);
  }, { passive: true });
  const end = async () => {
    if (!arm) return; arm = false;
    if (pull < 38 || busy) { set(0); ind.style.opacity = '0'; pull = 0; return; }
    busy = true; set(60, true); pull = 0;
    try {
      await Promise.allSettled([
        S.me && !S.me.matrixOnly && getCreds() ? Promise.all([pullInbox(), refreshProfiles()]) : null,
        mx.account() ? (mx.poke(), mxLoadInvitesSoon()) : null,
        new Promise((r) => setTimeout(r, 700))]);
    } finally { busy = false; ind.style.opacity = '0'; ind.classList.remove('spin'); set(0); ind.style.opacity = '0'; renderSidebar(); }
  };
  sideEl.addEventListener('touchend', end, { passive: true });
  sideEl.addEventListener('touchcancel', end, { passive: true });
}
const mxLoadInvitesSoon = () => new Promise((r) => setTimeout(r, 400));
function openMxInvitePeople(roomId) {
  const who = h('input', { class: 'input', placeholder: '@name:server, @other:server', autocapitalize: 'none', spellcheck: 'false' }), err = h('div', { class: 'err' });
  const sh = openSheet('Invite people', h('form', { onsubmit: async (e) => {
    e.preventDefault(); err.textContent = '';
    const list = who.value.split(/[,\s]+/).filter(Boolean);
    if (!list.length || list.some((u) => !/^@[^:\s]+:[^\s]+$/.test(u))) return (err.textContent = 'Use @name:server');
    try { for (const u of list) await mx.invite(roomId, u); mxResolve(roomId).then(() => { mxRooms[roomId].group = true; mxSave(); renderSidebar(); }); sh.close(); toast('Invited'); }
    catch (ex) { err.textContent = ex.status === 403 ? 'You are not allowed to invite here.' : (ex.message || 'Could not invite'); }
  } }, who, err, h('button', { class: 'btn', type: 'submit', style: { width: '100%' } }, 'Send invitations')), { center: true });
}
// ---- Chat details (Matrix): name, description, who can join, history, members and moderation
const PL_ADMIN = 100, PL_MOD = 50;
function openChatDetails(roomId) {
  if (!V.conv || mediaPanel || !mx.account()) return;
  const me = mx.account().userId;
  const body = h('div', { class: 'mp-body cd-body' });
  let loadMore = null;   // set once the people list exists: 30 more people each time you scroll near the end
  body.addEventListener('scroll', () => { if (loadMore && body.scrollTop + body.clientHeight > body.scrollHeight - 240) loadMore(); }, { passive: true });
  const panel = mediaPanel = h('aside', { class: 'mpanel glass' },
    h('div', { class: 'mp-head' }, h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Close', html: ic.close, onclick: closeMediaPanel }), h('h3', {}, 'Chat details')), body);
  appEl.querySelector('.chat').append(panel);
  requestAnimationFrame(() => panel.classList.add('in'));
  const gone = () => mediaPanel !== panel;
  const fail = (ex) => toast(ex && ex.status === 403 ? 'You do not have permission for that here.' : 'Could not do that: ' + ((ex && (ex.message || ex.errcode)) || 'error'), 4000);
  let creators = new Set();
  const lvl = (pl, u) => (creators.has(u) ? 1e9 : pl.users && pl.users[u] != null ? pl.users[u] : (pl.users_default || 0));
  const need = (pl, type) => (pl.events && pl.events[type] != null ? pl.events[type] : (pl.state_default != null ? pl.state_default : 50));
  const roleOf = (l) => (l >= 1e9 ? 'Creator' : l >= PL_ADMIN ? 'Admin' : l >= PL_MOD ? 'Moderator' : '');
  async function load() {
    body.replaceChildren(h('div', { class: 'empty' }, 'Loading…'));
    let pl = {}, name = {}, topic = {}, jr = {}, hv = {}, cr = {}, mem = null;
    mx.hold(true); const rel = setTimeout(() => mx.hold(false), 8000);
    try { [pl, name, topic, jr, hv, cr] = await Promise.all([mx.state(roomId, 'm.room.power_levels'), mx.state(roomId, 'm.room.name'), mx.state(roomId, 'm.room.topic'), mx.state(roomId, 'm.room.join_rules'), mx.state(roomId, 'm.room.history_visibility'), mx.createEvent(roomId).catch(() => ({}))]); }
    catch (ex) { if (!gone()) body.replaceChildren(h('div', { class: 'empty' }, 'Could not load the details.'), h('button', { class: 'btn ghost', onclick: load }, 'Try again')); return; }
    clearTimeout(rel); mx.hold(false);
    if (gone()) return;
    creators = new Set(); { const rv = String(cr.room_version || '1'), v12 = /^\d+$/.test(rv) ? Number(rv) >= 12 : /hydra|12/.test(rv); if (v12 && cr.sender) { creators.add(cr.sender); (cr.additional_creators || []).forEach((u) => creators.add(u)); } else if (cr.creator) creators.add(cr.creator); }
    const mine = lvl(pl, me), can = (t) => mine >= need(pl, t);
    const rule = jr.join_rule || 'invite', hist = hv.history_visibility || 'shared';
    const sec = (t) => h('div', { class: 'sec' }, t);
    // name and description: centered title, the value below with an edit button
    const editable = (label, value, allowed, type, key, multiline) => {
      const box = h('div', { class: 'cd-edit' });
      const show = () => {
        const val = h('div', { class: 'cd-val' + (value ? '' : ' empty') }, value || (multiline ? 'No description' : 'No name'));
        box.replaceChildren(h('div', { class: 'cd-center sec' }, label),
          h('div', { class: 'cd-valrow' }, val, allowed ? h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Edit ' + label.toLowerCase(), html: ic.edit, onclick: edit }) : null));
      };
      const edit = () => {
        const inp = multiline ? h('textarea', { class: 'input', rows: 4, maxlength: 500 }) : h('input', { class: 'input', maxlength: 120 }); inp.value = value || '';
        box.replaceChildren(h('div', { class: 'cd-center sec' }, label), inp,
          h('div', { class: 'row-flex', style: { gap: '8px', marginTop: '8px' } },
            h('button', { class: 'btn ghost', type: 'button', style: { flex: 1 }, onclick: show }, 'Cancel'),
            h('button', { class: 'btn', type: 'button', style: { flex: 1 }, onclick: async (e) => { e.currentTarget.disabled = true; try { await mx.putState(roomId, type, { [key]: inp.value.trim() }); value = inp.value.trim(); if (type === 'm.room.name' && mxRooms[roomId]) { mxRooms[roomId].name = value; mxSave(); renderSidebar(); if (S.conv === MX + roomId) renderHead(S.conv); } toast('Saved'); show(); } catch (ex) { fail(ex); e.currentTarget.disabled = false; } } }, 'Save')));
        inp.focus();
      };
      show(); return box;
    };
    const noEdit = !can('m.room.name') && !can('m.room.topic') ? h('div', { class: 'muted cd-hint' }, 'Only moderators and admins of this room can change its name, description and settings. (Your level: ' + (mine >= 1e9 ? 'creator' : mine) + ', needed: ' + need(pl, 'm.room.name') + ')') : null;
    const nameBox = editable('Name', name.name || (mxRooms[roomId] && mxRooms[roomId].name) || '', can('m.room.name'), 'm.room.name', 'name', false);
    const topicBox = editable('Description', topic.topic || '', can('m.room.topic'), 'm.room.topic', 'topic', true);
    // access
    const opts = (cur, list, set, allowed) => list.map(([v, t, d]) => h('button', { type: 'button', class: 'cd-opt' + (cur === v ? ' on' : ''), disabled: !allowed, onclick: async () => { if (cur === v) return; try { await set(v); toast('Updated'); load(); } catch (ex) { fail(ex); } } }, h('span', { class: 'cd-dot' }), h('span', {}, h('b', {}, t), d ? h('small', {}, d) : null)));
    let members = [], invited = [], knocks = [], banned = [];
    const memberRow = (m) => {
      const l = lvl(pl, m.id), self = m.id === me, role = roleOf(l);
      const acts = [];
      if (!self) {
        if (mine >= need(pl, 'm.room.power_levels') && mine > l) {
          if (l !== PL_ADMIN && mine >= PL_ADMIN) acts.push([ic.users, 'Make admin', () => setLevel(m, PL_ADMIN)]);
          if (l !== PL_MOD) acts.push([ic.users, 'Make moderator', () => setLevel(m, PL_MOD)]);
          if (l >= PL_MOD) acts.push([ic.users, 'Remove role', () => setLevel(m, 0)]);
        }
        if (mine >= (pl.kick != null ? pl.kick : 50) && mine > l) acts.push([ic.userPlus, 'Kick', () => moderate(m, 'kick')]);
        if (mine >= (pl.ban != null ? pl.ban : 50) && mine > l) acts.push([ic.block, 'Ban', () => moderate(m, 'ban')]);
        acts.unshift([ic.userPlus, 'New chat', () => mxNewChatWith(m.id)]);
        acts.push([ic.block, mxIgnored.has(m.id) ? 'Unblock user' : 'Block user', () => mxToggleBlock(m.id)]);
        acts.push([ic.flag, 'Report', () => reportUser(m)]);
      }
      if (m.name) mxNames[m.id] = m.name;
      const mrow = h('div', { class: 'cd-member' }, (() => { const a = mxUserAv(m.id, 36); if (m.avatar) mxNoteAv(m.id, m.avatar); if (!self) onHold(a, () => mxUserMenu(a, m.id, roomId)); return a; })(),
        h('div', { class: 'cd-mi' }, h('div', { class: 'cd-mn' }, (m.name || m.id.replace(/^@/, '').split(':')[0]) + (self ? ' (you)' : '')), h('div', { class: 'cd-mid' }, m.id)),
        role ? h('span', { class: 'cd-role' }, role) : null,
        acts.length ? h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Actions', html: ic.dotsV, onclick: (e) => popMenu(e.currentTarget, acts) }) : null);
      if (!self) onHold(mrow, () => mxUserMenu(mrow, m.id, roomId));
      return mrow;
    };
    async function setLevel(m, level) { try { await mx.setPower(roomId, m.id, level); toast('Updated'); load(); } catch (ex) { fail(ex); } }
    async function moderate(m, what) {
      const reason = prompt((what === 'ban' ? 'Ban ' : 'Kick ') + (m.name || m.id) + '? Optional reason:', '');
      if (reason === null) return;
      try { await mx[what](roomId, m.id, reason.trim()); toast(what === 'ban' ? 'Banned' : 'Removed'); load(); } catch (ex) { fail(ex); }
    }
    async function reportUser(m) {
      const reason = prompt('Report ' + (m.name || m.id) + ' to the server administrators. What is the problem?', '');
      if (reason === null) return;
      try { await mx.report(roomId, m.id, reason.trim()); toast('Reported'); } catch (ex) { fail(ex); }
    }
    const peopleBox = h('div', { class: 'cd-people' }, sec('People'), h('div', { class: 'empty' }, 'Loading people…'));
    body.replaceChildren(...[
      nameBox, topicBox, noEdit,
      h('button', { class: 'btn ghost', style: { width: '100%', marginTop: '12px' }, onclick: () => openMxInvitePeople(roomId) }, 'Invite people'),
      sec('Access and visibility'),
      h('div', { class: 'muted' }, 'Who can join the room?'),
      h('div', { class: 'cd-opts' }, opts(rule, [['public', 'Anyone', 'Everyone who knows the address can join'], ['knock', 'Ask first', 'People ask and a moderator lets them in'], ['invite', 'Invite only', 'Only people you invite']], (v) => mx.putState(roomId, 'm.room.join_rules', { join_rule: v }), can('m.room.join_rules'))),
      h('div', { class: 'muted', style: { marginTop: '12px' } }, 'Chat history visibility'),
      h('div', { class: 'cd-opts' }, opts(hist, [['world_readable', 'Anyone', 'Anyone can read the history, even without joining'], ['shared', 'Members (full history)', 'All members can read everything, also from before they joined'], ['invited', 'Since invited', 'Members only see messages from when they were invited'], ['joined', 'Since joined', 'Members only see messages sent while they were in the room']], (v) => mx.putState(roomId, 'm.room.history_visibility', { history_visibility: v }), can('m.room.history_visibility'))),
      peopleBox,
      h('button', { class: 'btn danger', style: { width: '100%', marginTop: '16px' }, onclick: () => mxDeleteChat(MX + roomId) }, 'Leave room')].filter(Boolean));
    // people are loaded after everything else is on screen (big rooms are slow), listed 40 at a time and searchable
    let all;
    try { all = await mx.roomMembers(roomId); } catch (ex) { if (!gone()) peopleBox.replaceChildren(sec('People'), h('div', { class: 'empty' }, 'Could not load the people.'), h('button', { class: 'btn ghost', onclick: load }, 'Try again')); return; }
    if (gone()) return;
    members = all.filter((m) => m.membership === 'join').sort((a, b) => lvl(pl, b.id) - lvl(pl, a.id) || (a.name || a.id).localeCompare(b.name || b.id));
    invited = all.filter((m) => m.membership === 'invite'); knocks = all.filter((m) => m.membership === 'knock'); banned = all.filter((m) => m.membership === 'ban');
    const list = h('div', { class: 'cd-list' }); let shown = 30, q = '';
    const find = h('input', { class: 'input', type: 'search', placeholder: 'Search people', autocomplete: 'off', 'aria-label': 'Search people', oninput: (e) => { q = e.target.value.trim().toLowerCase(); shown = 30; paint(); } });
    const paint = () => {
      const f = q ? members.filter((m) => (m.name || '').toLowerCase().includes(q) || m.id.toLowerCase().includes(q)) : members;
      const more = f.length > shown ? h('button', { class: 'btn ghost', type: 'button', style: { width: '100%', margin: '8px 0' }, onclick: () => { shown += 30; paint(); } }, 'Load more (' + (f.length - shown) + ')') : null;
      list.replaceChildren(...[...f.slice(0, shown).map(memberRow), more, !f.length ? h('div', { class: 'empty' }, 'Nobody found') : null].filter(Boolean));
      list._total = f.length;
    };
    paint();
    peopleBox.replaceChildren(...[
      knocks.length ? sec('Asking to join (' + knocks.length + ')') : null,
      pager(knocks, (m) => h('div', { class: 'cd-member' }, h('div', { class: 'cd-mi' }, h('div', { class: 'cd-mn' }, m.name || m.id), h('div', { class: 'cd-mid' }, m.id)),
        h('button', { class: 'btn', style: { padding: '6px 12px' }, onclick: async () => { try { await mx.invite(roomId, m.id); toast('Invited'); load(); } catch (ex) { fail(ex); } } }, 'Let in'),
        h('button', { class: 'btn ghost', style: { padding: '6px 12px' }, onclick: async () => { try { await mx.kick(roomId, m.id); load(); } catch (ex) { fail(ex); } } }, 'Decline'))),
      sec('People (' + members.length + ')'), find, list,
      invited.length ? sec('Invited (' + invited.length + ')') : null,
      pager(invited, (m) => h('div', { class: 'cd-member' }, h('div', { class: 'cd-mi' }, h('div', { class: 'cd-mn' }, m.name || m.id), h('div', { class: 'cd-mid' }, m.id)), mine >= (pl.kick != null ? pl.kick : 50) ? h('button', { class: 'btn ghost', style: { padding: '6px 12px' }, onclick: async () => { try { await mx.kick(roomId, m.id); load(); } catch (ex) { fail(ex); } } }, 'Cancel') : null)),
      banned.length ? sec('Banned (' + banned.length + ')') : null,
      pager(banned, (m) => h('div', { class: 'cd-member' }, h('div', { class: 'cd-mi' }, h('div', { class: 'cd-mn' }, m.name || m.id), h('div', { class: 'cd-mid' }, m.reason || m.id)), mine >= (pl.ban != null ? pl.ban : 50) ? h('button', { class: 'btn ghost', style: { padding: '6px 12px' }, onclick: async () => { try { await mx.unban(roomId, m.id); load(); } catch (ex) { fail(ex); } } }, 'Unban') : null))
    ].filter(Boolean));
  }
  load();
}
// a list shown 30 at a time with a "Load more" button
function pager(arr, fn, step = 30) {
  let n = step; const box = h('div');
  const paint = () => box.replaceChildren(...[...arr.slice(0, n).map(fn), arr.length > n ? h('button', { class: 'btn ghost', type: 'button', style: { width: '100%', margin: '6px 0' }, onclick: () => { n += step; paint(); } }, 'Load more (' + (arr.length - n) + ')') : null].filter(Boolean));
  paint(); return box;
}
function openMxChatMenu(conv) {
  const id = mxRoomOf(conv), r = mxRooms[id] || {};
  const sh = openSheet(r.name || 'Matrix chat', h('div', {},
    h('button', { class: 'btn ghost', style: { width: '100%', marginBottom: '10px' }, onclick: () => { sh.close(); openMxPassword(id); } }, 'Chat password'),
    h('button', { class: 'btn ghost', style: { width: '100%', marginBottom: '10px' }, onclick: () => { sh.close(); openMxInvitePeople(id); } }, 'Invite people'),
    h('button', { class: 'btn ghost', style: { width: '100%', marginBottom: '10px' }, onclick: () => { sh.close(); clearLocalChat(conv); } }, 'Clear messages on this device'),
    h('button', { class: 'btn danger', style: { width: '100%' }, onclick: () => { sh.close(); mxDeleteChat(conv); } }, 'Leave chat')), { center: true });
}
function openMxPassword(id) {
  const pw = h('input', { class: 'input', type: 'password', placeholder: 'Chat password' });
  const sh = openSheet('Chat password', h('div', {},
    h('p', { class: 'muted' }, 'Both people enter the same password. Messages are then encrypted on your device before they are sent over Matrix. Messages sent without a password stay readable by the homeservers.'),
    pw,
    h('div', { class: 'row-flex', style: { marginTop: '10px' } },
      h('button', { class: 'btn', style: { flex: 1 }, onclick: async () => { if (!pw.value) return toast('Enter a password'); await mxSetPassword(id, pw.value); sh.close(); if (S.conv === MX + id) { renderChat(); renderHead(S.conv); } toast('Chat password set'); } }, 'Set'),
      h('button', { class: 'btn ghost', style: { flex: 1 }, onclick: async () => { await mxSetPassword(id, ''); sh.close(); if (S.conv === MX + id) renderHead(S.conv); toast('Password removed — new messages are not encrypted'); } }, 'Remove'))), { center: true });
  pw.focus();
}

// ======================================================= ⋮ menus, in-chat search, shared-media panel
function popMenu(anchor, items) {
  document.querySelectorAll('.pop').forEach((n) => n.remove());
  const r = anchor.getBoundingClientRect();
  const pop = h('div', { class: 'pop glass', style: { top: Math.round(r.bottom + 6) + 'px', right: Math.max(8, Math.round(innerWidth - r.right)) + 'px' } },
    items.filter(Boolean).map(([icon, label, fn]) => h('button', { type: 'button', onclick: () => { pop.remove(); fn(); } }, h('span', { html: icon }), label)));
  const off = (e) => { if (!pop.contains(e.target)) { pop.remove(); document.removeEventListener('pointerdown', off, true); } };
  setTimeout(() => document.addEventListener('pointerdown', off, true), 0);
  document.body.append(pop);
  const ph = pop.offsetHeight; // no room below the button (e.g. a member near the bottom of a panel): open upwards
  if (r.bottom + 6 + ph > innerHeight - 8) pop.style.top = Math.max(8, Math.round(r.top - ph - 6)) + 'px';
}
const STATUS_INFO = { auto: ['Auto', 'Shown as online while the app is open.'], busy: ['Busy', 'Incoming calls are declined automatically.'], invisible: ['Invisible', 'Others see you as offline. You still receive everything.'] };
const myStatus = () => (STATUS_INFO[S.settings.status] ? S.settings.status : 'auto');
function applyStatus(reconnect) {
  api.statusHint = myStatus();
  if (reconnect && S.ws) { const old = S.ws; S.ws = null; connectWS(); try { old.close(); } catch {} }
  if (mx.account()) mx.setPresence(myStatus() === 'invisible' ? 'offline' : myStatus() === 'busy' ? 'unavailable' : 'online').catch(() => {});
}
async function openBlocked() {
  const body = h('div', {}, h('p', { class: 'muted' }, 'Loading…'));
  const sh = openSheet('Blocked users', body, { center: true });
  const draw = () => body.replaceChildren(...(mxIgnored.size
    ? [...mxIgnored].map((u) => h('div', { class: 'list-row' }, h('div', { class: 'uname', style: { overflow: 'hidden', textOverflow: 'ellipsis' } }, u),
        h('button', { class: 'btn ghost', onclick: async () => { const next = new Set(mxIgnored); next.delete(u); try { await mx.setIgnored([...next]); mxIgnored = next; toast('Unblocked'); draw(); } catch { toast('Could not unblock'); } } }, 'Unblock')))
    : [h('p', { class: 'muted' }, 'You have not blocked anyone.')]));
  try { mxIgnored = new Set(await mx.ignored()); } catch {}
  draw();
}
function openStatus() {
  const sh = openSheet('Status', h('div', {}, ['auto', 'busy', 'invisible'].map((k) =>
    h('button', { type: 'button', class: 'btn ' + (myStatus() === k ? '' : 'ghost'), style: { width: '100%', marginBottom: '8px', textAlign: 'left' }, onclick: async () => { S.settings.status = k; await saveSettings(); applyStatus(true); sh.close(); toast('Status: ' + STATUS_INFO[k][0]); } },
      h('div', { style: { fontWeight: 700 } }, STATUS_INFO[k][0]), h('div', { style: { fontSize: '12px', opacity: .8, fontWeight: 400 } }, STATUS_INFO[k][1])))), { center: true });
}
function sideMenu(e) {
  popMenu(e.currentTarget, [
    S.conv && !isNarrow() && [ic.search, 'Search', openSearch],
    [`<svg viewBox="0 0 24 24" width="22" height="22"><circle cx="12" cy="12" r="6.5" fill="${{ auto: '#2fb36d', busy: '#e5484d', invisible: '#8a8f98' }[myStatus()]}"/></svg>`, 'Status: ' + STATUS_INFO[myStatus()][0], openStatus],
    [ic.qr, 'Share profile', openShareProfile],
    [ic.qr, 'Scan QR', openScanQr],
    mx.account() && [ic.lock, 'Sessions', openSessions],
    mx.account() && [ic.block, 'Blocked users', openBlocked],
    [ic.help, 'About', openAbout],
    [ic.gear, 'Settings', openSettings]]);
}
const isNarrow = () => matchMedia('(max-width: 820px)').matches;
function chatMenu(e, conv) {
  popMenu(e.currentTarget, [
    [ic.search, 'Search', openSearch],
    [ic.image, 'Shared media', () => openMediaPanel()],
    isMx(conv) && [ic.lock || ic.gear, 'Chat password', () => openMxPassword(mxRoomOf(conv))],
    isMx(conv) && [ic.users, 'Chat details', () => openChatDetails(mxRoomOf(conv))],
    isMx(conv) && mxPeerOf(conv) && [ic.block, mxIgnored.has(mxPeerOf(conv)) ? 'Unblock user' : 'Block user', () => mxToggleBlock(mxPeerOf(conv))],
    (!S.me.isAdmin || isMx(conv)) && [ic.trash, 'Clear chat', () => clearLocalChat(conv)],
    isMx(conv) && [ic.block, 'Leave room', () => mxDeleteChat(conv)],
    [muteText(conv) ? ic.bellOff : ic.bell, muteText(conv) ? 'Muted · change' : 'Mute notifications', () => openMuteSheet(conv)],
    S.me.isAdmin && !isMx(conv) && [ic.dotsV, 'Chat options', () => openChatMenu(conv)],
    [ic.gear, 'Settings', openSettings]]);
}

let searchState = null;
function closeSearch() {
  if (!searchState) return;
  searchState.bar.remove(); V.msgsEl.querySelectorAll('.hit').forEach((n) => n.classList.remove('hit', 'cur')); searchState = null;
}
function openSearch() {
  if (!V.conv) return toast('Open a chat first');
  if (searchState) { searchState.input.focus(); return; }
  const input = h('input', { class: 'input', placeholder: 'Search this chat', autocomplete: 'off' });
  const cnt = h('span', { class: 'muted scount' }, '');
  const up = h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Older match', html: ic.back, style: { transform: 'rotate(90deg)' } });
  const down = h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Newer match', html: ic.back, style: { transform: 'rotate(-90deg)' } });
  const x = h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Close search', html: ic.close, onclick: closeSearch });
  const bar = h('div', { class: 'searchbar glass' }, input, cnt, up, down, x);
  headEl.after(bar);
  const st = searchState = { bar, input, hits: [], i: -1, conv: V.conv };
  const textOf = (r) => [r.text, r.name, r.title, r.type === 'loc' ? 'location' : ''].filter(Boolean).join(' ').toLowerCase();
  const go = async (n) => {
    if (!st.hits.length) { cnt.textContent = input.value ? '0' : ''; return; }
    st.i = (n + st.hits.length) % st.hits.length; cnt.textContent = `${st.hits.length - st.i} / ${st.hits.length}`;
    const rec = st.hits[st.i];
    let row = V.msgsEl.querySelector(`.row[data-id="${rec.id}"]`) || (rec.grp && V.msgsEl.querySelector(`.row[data-grp="${rec.grp}"]`));
    if (!row) { // older than what is on screen: load everything, then look again
      const all = await db.msgsByConv(V.conv, 100000);
      V.count = all.length; V.msgsEl.replaceChildren(h('div', { class: 'spacer' })); V.lastRec = null; V.recs.clear(); all.forEach((r) => addRow(r));
      row = V.msgsEl.querySelector(`.row[data-id="${rec.id}"]`);
    }
    V.msgsEl.querySelectorAll('.hit').forEach((n) => n.classList.remove('hit', 'cur'));
    for (const h2 of st.hits) V.msgsEl.querySelector(`.row[data-id="${h2.id}"]`)?.classList.add('hit');
    if (row) { row.classList.add('hit', 'cur'); V.pinned = false; V.forceUntil = 0; row.scrollIntoView({ block: 'center', behavior: 'smooth' }); }
  };
  let t;
  input.addEventListener('input', () => {
    clearTimeout(t);
    t = setTimeout(async () => {
      const q = input.value.trim().toLowerCase();
      st.hits = q ? (await db.msgsByConv(st.conv, 100000)).filter((r) => textOf(r).includes(q)) : [];
      V.msgsEl.querySelectorAll('.hit').forEach((n) => n.classList.remove('hit', 'cur'));
      if (!q) { cnt.textContent = ''; return; }
      go(st.hits.length - 1); // newest match first
    }, 180);
  });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); go(st.i - (e.shiftKey ? -1 : 1)); } else if (e.key === 'Escape') closeSearch(); });
  up.onclick = () => go(st.i - 1); down.onclick = () => go(st.i + 1);
  input.focus();
}

let mediaPanel = null;
function closeMediaPanel() { if (!mediaPanel) return; const p = mediaPanel; mediaPanel = null; p.style.transform = ''; p.style.transition = ''; p.classList.remove('in'); setTimeout(() => p.remove(), 320); }
// Builds the panel right away (so it can follow a finger) and fills it in as soon as the data is read.
function openMediaPanel({ drag = false } = {}) {
  if (!V.conv || mediaPanel) return;
  const conv = V.conv;
  const body = h('div', { class: 'mp-body' });
  const tabs = [['media', 'Media'], ['links', 'Links'], ['files', 'Files']];
  let media = [], files = [], links = [];
  const show = (tab) => {
    tabEls.forEach((b, i) => b.classList.toggle('on', tabs[i][0] === tab));
    body.replaceChildren();
    if (tab === 'media') {
      if (!media.length) return body.append(h('div', { class: 'empty' }, 'No photos or videos yet'));
      const grid = h('div', { class: 'mp-grid' });
      body.append(grid);
      for (const r of media) {
        const cell = h('button', { class: 'mp-cell', type: 'button', 'aria-label': r.kind }, r.kind === 'video' ? h('span', { class: 'mp-play' }, '▶') : null);
        grid.append(cell);
        urlFor(r.id).then((u) => { if (!u) return cell.classList.add('gone'); cell.prepend(r.kind === 'image' ? h('img', { src: u, alt: '', loading: 'lazy' }) : h('video', { src: u + '#t=0.1', preload: 'metadata', muted: true, playsinline: true })); });
        cell.onclick = () => { if (r.kind === 'image') openViewer(r); else { const u = urls.get(r.id); if (u) { const v = h('div', { class: 'lightbox', onclick: (e) => { if (e.target === v) v.remove(); } }, h('video', { src: u, controls: true, autoplay: true, playsinline: true, style: { maxWidth: '100%', maxHeight: '100%' } }), h('button', { class: 'vclose', type: 'button', html: ic.close, onclick: () => v.remove() })); document.body.append(v); } } };
      }
    } else if (tab === 'links') {
      if (!links.length) return body.append(h('div', { class: 'empty' }, 'No links yet'));
      for (const l of links) { let host = l.url; try { host = new URL(l.url).hostname; } catch {} body.append(h('a', { class: 'mp-link', href: l.url, target: '_blank', rel: 'noopener noreferrer' }, h('div', { class: 'fname' }, host), h('div', { class: 'fsize' }, l.url), h('div', { class: 'fsize' }, fmtDay(l.ts)))); }
    } else {
      if (!files.length) return body.append(h('div', { class: 'empty' }, 'No files yet'));
      for (const r of files) body.append(h('a', { class: 'file mp-file', href: '#', onclick: async (e) => { e.preventDefault(); const u = await urlFor(r.id); if (!u) return toast('File expired'); const a = h('a', { href: u, download: r.name || 'file' }); document.body.append(a); a.click(); a.remove(); } },
        h('div', { class: 'ficon', html: ic.file }), h('div', {}, h('div', { class: 'fname' }, r.name || 'File'), h('div', { class: 'fsize' }, fmtSize(r.size || 0) + ' · ' + fmtDay(r.ts)))));
    }
  };
  const tabEls = tabs.map(([k, l]) => h('button', { class: 'mp-tab', type: 'button', onclick: () => show(k) }, l));
  const panel = mediaPanel = h('aside', { class: 'mpanel glass' },
    h('div', { class: 'mp-head' }, h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Close', html: ic.close, onclick: closeMediaPanel }), h('h3', {}, 'Shared')),
    h('div', { class: 'mp-tabs' }, ...tabEls), body);
  appEl.querySelector('.chat').append(panel);
  if (!drag) requestAnimationFrame(() => panel.classList.add('in'));
  db.msgsByConv(conv, 100000).then((all) => {
    media = all.filter((r) => r.type === 'media' && (r.kind === 'image' || r.kind === 'video') && !r.expired).reverse();
    files = all.filter((r) => r.type === 'media' && r.kind === 'file').reverse();
    for (const r of all.slice().reverse()) if (r.type === 'text') for (const u of (r.text.match(/https?:\/\/[^\s<>"']+/g) || [])) links.push({ url: u.replace(/[.,;:!?)]+$/, ''), ts: r.ts });
    show('media');
  });
  return panel;
}
// The panel follows the finger 1:1 while swiping (left opens, right closes) and settles with the finger's speed.
function wireSwipe(chat) {
  let x0 = 0, y0 = 0, t0 = 0, ok = false, mode = null, panel = null, w = 0, last = 0, lastT = 0, vel = 0;
  const settle = (open) => {
    if (!panel) return;
    panel.style.transition = ''; panel.style.transform = '';
    if (open) panel.classList.add('in'); else { const p = panel; if (mediaPanel === p) mediaPanel = null; p.classList.remove('in'); setTimeout(() => p.remove(), 320); }
  };
  chat.addEventListener('touchstart', (e) => {
    const t = e.touches[0]; x0 = last = t.clientX; y0 = t.clientY; t0 = lastT = Date.now(); mode = null; vel = 0;
    ok = e.touches.length === 1 && !!V.conv && !e.target.closest('.alb-track, .vkb, input, textarea, video, audio, .composer-wrap, .lightbox, .sheet-wrap, .searchbar, .mpanel .mp-body, .pop');
    if (!ok && e.touches.length === 1 && mediaPanel && e.target.closest('.mpanel')) ok = true; // allow closing from inside the panel header/tabs
  }, { passive: true });
  chat.addEventListener('touchmove', (e) => {
    if (!ok) return;
    const t = e.touches[0], dx = t.clientX - x0, dy = t.clientY - y0, now = Date.now();
    if (!mode) {
      if (Math.abs(dy) > 14 && Math.abs(dy) > Math.abs(dx)) { ok = false; return; }   // it's a vertical scroll
      if (Math.abs(dx) < 10 || Math.abs(dx) < Math.abs(dy) * 1.4) return;
      if (dx < 0 && !mediaPanel) { ok = false; return; } // swiping a message to the left now replies to it
      else if (dx > 0 && mediaPanel) { panel = mediaPanel; mode = 'close'; }
      else if (dx > 0 && !mediaPanel && isNarrow() && appEl.classList.contains('in-chat')) { mode = 'back'; w = chat.offsetWidth || innerWidth; chat.style.transition = 'none'; sideEl.style.transition = 'none'; sideEl.style.visibility = 'visible'; sideEl.style.pointerEvents = 'none'; }
      else { ok = false; return; }
      if (mode !== 'back') { w = panel.offsetWidth || 340; panel.style.transition = 'none'; }
    }
    if (mode && e.cancelable) e.preventDefault();
    if (mode === 'back') {
      const tx = Math.max(0, Math.min(w, dx));
      chat.style.transform = `translateX(${tx}px)`; sideEl.style.opacity = String(tx / w);
      if (now > lastT) { vel = 0.4 * vel + 0.6 * ((t.clientX - last) / (now - lastT)); last = t.clientX; lastT = now; }
      return;
    }
    const tx = mode === 'open' ? Math.max(0, Math.min(w, w + dx)) : Math.max(0, Math.min(w, dx));
    panel.style.transform = `translateX(${tx}px)`;
    if (now > lastT) { vel = 0.4 * vel + 0.6 * ((t.clientX - last) / (now - lastT)); last = t.clientX; lastT = now; }
  }, { passive: false });
  const end = (e) => {
    if (!ok || !mode) { ok = false; return; }
    ok = false;
    const t = (e.changedTouches && e.changedTouches[0]) || { clientX: last }, dx = t.clientX - x0;
    if (mode === 'back') {
      const tx = Math.max(0, Math.min(w, dx)), go = vel > 0.5 || tx > w * 0.4;
      mode = null;
      if (go) { // finish the slide-out from where the finger left it, so the chat never snaps back over the list (that swallowed the first tap)
        chat.style.transition = 'transform .22s ease-out'; sideEl.style.transition = 'opacity .22s'; void chat.offsetWidth;
        chat.style.transform = 'translateX(100%)'; sideEl.style.opacity = '1'; sideEl.style.pointerEvents = 'auto';
        chat.style.pointerEvents = 'none';
        // Leave the chat right now. Waiting for the async popstate let a quick tap on another chat open it, only for the late popstate to close it again.
        ignorePop = true; setTimeout(() => { ignorePop = false; }, 800);
        hideKeyboard(); closeDrawer(); closeChat();
        history.back();
        setTimeout(() => { chat.style.transition = chat.style.transform = chat.style.pointerEvents = ''; sideEl.style.transition = sideEl.style.opacity = sideEl.style.visibility = sideEl.style.pointerEvents = ''; }, 460);
      } else {
        chat.style.transition = ''; sideEl.style.transition = ''; void chat.offsetWidth;
        chat.style.transform = ''; sideEl.style.opacity = ''; sideEl.style.visibility = ''; sideEl.style.pointerEvents = '';
      }
      return;
    }
    const tx = mode === 'open' ? Math.max(0, Math.min(w, w + dx)) : Math.max(0, Math.min(w, dx));
    const open = Math.abs(vel) > 0.5 ? vel < 0 : tx < w * 0.5;
    settle(open); mode = null;
  };
  chat.addEventListener('touchend', end, { passive: true });
  chat.addEventListener('touchcancel', end, { passive: true });
}

// ======================================================= delete chats (long-press in the inbox, or ⋮ menu)
function longPress(el, fn) {
  let t, x = 0, y = 0, fired = 0;
  const cancel = () => clearTimeout(t);
  const fire = () => { if (Date.now() - fired < 1000) return; fired = Date.now(); el._lp = true; navigator.vibrate && navigator.vibrate(15); fn(); setTimeout(() => { el._lp = false; }, 600); };
  el.addEventListener('touchstart', (e) => { x = e.touches[0].clientX; y = e.touches[0].clientY; cancel(); t = setTimeout(fire, 500); }, { passive: true });
  el.addEventListener('touchmove', (e) => { if (Math.abs(e.touches[0].clientX - x) > 10 || Math.abs(e.touches[0].clientY - y) > 10) cancel(); }, { passive: true });
  ['touchend', 'touchcancel'].forEach((ev) => el.addEventListener(ev, cancel, { passive: true }));
  el.addEventListener('contextmenu', (e) => { e.preventDefault(); cancel(); fire(); });
}
function itemMenu(u) {
  const conv = u.username;
  if (isMx(conv)) return openMxChatMenu(conv);
  if (S.me.isAdmin) return openChatMenu(conv);
  const sh = openSheet(u.displayName || 'Chat', h('div', {},
    h('button', { class: 'btn danger', style: { width: '100%' }, onclick: () => { sh.close(); clearLocalChat(conv); } }, 'Clear chat'),
    mxEnabled() && h('button', { class: 'btn danger', style: { width: '100%', marginTop: '10px' }, onclick: () => { sh.close(); removeOwnerChat(); } }, 'Remove chat')), { center: true });
}
async function removeOwnerChat() {
  if (!confirm('Remove this chat from your list? Add it back any time with + → Intersect server and its address.')) return;
  S.settings.hideOwner = true; await saveSettings();
  if (S.conv === S.me.username) closeChat();
  renderSidebar(); toast('Chat removed');
}
// "+" for normal users: pick the network first.
function openAddChat() {
  const go = (fn) => () => { sh.close(); fn(); };
  const sh = openSheet('Add chat', h('div', { class: 'add-list' },
    h('button', { class: 'btn ghost', style: { width: '100%' }, onclick: go(openMatrixNew) }, 'Matrix user'),
    h('button', { class: 'btn ghost', style: { width: '100%' }, onclick: go(openMatrixRoom) }, 'Matrix room'),
    h('button', { class: 'btn ghost', style: { width: '100%' }, onclick: go(() => openServerSheet()) }, 'Intersect user'),
    S.me.isAdmin && h('button', { class: 'btn ghost', style: { width: '100%' }, onclick: go(() => openUserSheet()) }, 'Create user'),
    S.me.isAdmin && h('button', { class: 'btn ghost', style: { width: '100%' }, onclick: go(() => openExistingSheet()) }, 'Add existing user to this device')), { center: true });
}
const normServer = (v) => { v = String(v || '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '').toLowerCase(); const i = v.lastIndexOf(':'); return i > 0 && !/^\d+$/.test(v.slice(i + 1)) ? v.slice(i + 1) : v; }; // "user:server" or just "server"
// Connect to an Intersect server by address. Same server as this page: just show its chat again. Another server: the app lives
// on that server's address, so we verify it and open it there (you log in with your account on that server).
// "name:server" that points at the server we are on: no switching, just add / open that person here.
async function addOnThisServer(name) {
  name = String(name || '').toLowerCase();
  if (name && name === S.me.username) return toast('That is you');
  if (S.me.isAdmin) { if (name && S.users.some((u) => u.username === name)) { toast('Already in your list'); return openConv(name); } return openExistingSheet(name || undefined); }
  S.settings.hideOwner = false; await saveSettings(); renderSidebar(); toast('Chat added'); openConv(S.me.username);
}
const sameServer = (v) => { const t = String(v || '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '').toLowerCase(); const i = t.lastIndexOf(':'); const host = i > 0 && !/^\d+$/.test(t.slice(i + 1)) ? t.slice(i + 1) : t; return host === location.host.toLowerCase() ? { name: i > 0 && host !== t ? t.slice(0, i) : '' } : null; };
function openServerSheet(prefill) {
  const addr = h('input', { class: 'input', placeholder: 'username:server, e.g. anna:chat.example.workers.dev', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', value: typeof prefill === 'string' ? prefill : '' });
  const err = h('div', { class: 'err' });
  const btn = h('button', { class: 'btn', type: 'submit' }, 'Connect');
  const sh = openSheet('Intersect server', h('form', { onsubmit: async (e) => {
    e.preventDefault(); err.textContent = '';
    const host = normServer(addr.value);
    if (!host) return (err.textContent = 'Enter the server address.');
    const same = sameServer(addr.value);
    if (same) { sh.close(); return addOnThisServer(same.name); }
    btn.disabled = true; btn.textContent = 'Checking…';
    try {
      if (host === location.host.toLowerCase()) {
        sh.close(); if (S.me.isAdmin) return toast('That is this server'); S.settings.hideOwner = false; await saveSettings(); renderSidebar(); toast('Chat added'); return;
      }
      const c = await fetch(`https://${host}/api/config`, { cache: 'no-store' }).then((r) => r.json()).catch(() => null);
      if (!c || c.app !== 'intersect') throw new Error('That address is not an Intersect server.');
      sh.close();
      const go = openSheet('Open ' + host, h('div', {},
        h('p', {}, 'The app switches to that server’s address, where you log in with your account there. Your chats on this server stay here, and you can come back any time.'),
        h('button', { class: 'btn', style: { width: '100%' }, onclick: () => { location.href = `https://${host}/`; } }, 'Open and log in'),
        h('button', { class: 'btn ghost', style: { width: '100%', marginTop: '10px' }, onclick: () => go.close() }, 'Cancel')), { center: true });
    } catch (ex) { err.textContent = ex.message || 'Could not reach that server.'; btn.disabled = false; btn.textContent = 'Connect'; }
  } }, h('p', { class: 'muted' }, 'Enter the address of an Intersect server. Use this server’s own address to bring back a chat you removed.'), addr, err, btn), { center: true });
  addr.focus();
}
async function clearLocalChat(conv) {
  if (!confirm('Delete all messages of this chat from this device?')) return;
  for (const r of await db.msgsByConv(conv, 100000)) { await db.msgDelete(r.id); await db.blobDel(r.id); urls.delete(r.id); }
  if (S.conv === conv) renderChat();
  renderSidebar();
}
async function mxDeleteChat(conv) {
  const id = mxRoomOf(conv);
  const own = mxOwnStoryRoom() && mxOwnStoryRoom().id === id;
  if (!confirm(own ? 'Leave your story room? Everybody is removed from it first, so nobody can see your stories any more.' : 'Delete this chat? You leave the Matrix room and the messages are removed from this device.')) return;
  if (own) { // the owner empties the room before leaving
    try { const me = mx.account().userId; for (const m of await mx.roomMembers(id)) if (m.id !== me && (m.membership === 'join' || m.membership === 'invite')) await mx.kick(id, m.id, 'Stories room closed').catch(() => {}); } catch {}
    try { await mx.putData('org.intersect.stories', {}); } catch {}
  }
  try { await mx.leave(id); } catch (ex) { return toast('Could not leave: ' + ((ex && ex.message) || 'unknown error')); }
  delete mxInvites[id];
  for (const m of await db.msgsByConv(conv, 100000)) { await db.msgDelete(m.id); await db.blobDel(m.id); }
  await db.keyDel(conv); delete mxRooms[id]; await mxSave();
  if (S.conv === conv) closeChat();
  renderSidebar(); toast('Chat deleted');
}


// ======================================================= menstrual calendar
let periods = null; // ISO dates marked as period days (device only)
async function loadPeriods() { if (!periods) periods = (await db.kvGet('periods')) || []; return periods; }
// Matrix profile picture: upload to the homeserver's media repository, then point your profile at it
async function mxSetAvatar(dataUrl) {
  const blob = await (await fetch(dataUrl)).blob();
  await mx.setAvatar(await mx.upload(blob, 'avatar.jpg', blob.type || 'image/jpeg'));
  await db.kvDel('mxRoomNames');   // the server rewrites your per-chat names when the picture changes; the emoji is re-applied
  syncCycleName(true);
}
async function mxLoadOwnAvatar(mxc) {
  try { const buf = await mx.download(mxc); return await new Promise((res) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.readAsDataURL(new Blob([buf])); }); } catch { return null; }
}
// Drag files from the desktop onto a chat to send them
const hasFiles = (e) => !!e.dataTransfer && [...(e.dataTransfer.types || [])].includes('Files');
document.addEventListener('dragstart', (e) => { if (e.target && e.target.closest && e.target.closest('img, video, canvas, a, .bubble, .alb')) e.preventDefault(); });   // chat media can't be dragged out (that also triggered the drop zone)
['dragover', 'drop'].forEach((t) => document.addEventListener(t, (e) => { if (hasFiles(e)) e.preventDefault(); }));   // never let the browser open a dropped file
function wireDrop(chat) {
  let n = 0;
  const zone = h('div', { class: 'dropzone' }, h('div', {}, h('div', { class: 'dz-ic', html: ic.plus }), 'Drop to send'));
  chat.addEventListener('dragenter', (e) => { if (!hasFiles(e) || !V.conv) return; e.preventDefault(); if (++n === 1) chat.append(zone); });
  chat.addEventListener('dragover', (e) => { if (hasFiles(e) && V.conv) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
  chat.addEventListener('dragleave', (e) => { if (!hasFiles(e)) return; if (--n <= 0) { n = 0; zone.remove(); } });
  chat.addEventListener('drop', async (e) => {
    if (!hasFiles(e)) return; e.preventDefault(); n = 0; zone.remove();
    const files = [...e.dataTransfer.files].filter((f) => f.size > 0 || f.type);
    if (files.length && V.conv) await handleFiles(files);
  });
}
function syncLockBtn() {
  if (!sideEl) return;
  let b = sideEl.querySelector('.lock-fab');
  if (!(lockOn && isDesktop())) { b && b.remove(); return; }
  if (!b) { b = h('button', { class: 'cycle-fab lock-fab', type: 'button', 'aria-label': 'Lock', title: 'Lock now', html: ic.lock, onclick: () => lockNow(true) }); sideEl.append(b); }
  b.classList.toggle('stack', !!sideEl.querySelector('.cycle-fab:not(.lock-fab)'));
}
function syncCycleBtn() {
  if (!sideEl) return;
  let b = sideEl.querySelector('.cycle-fab');
  if (!(S.settings.cycle && S.settings.hidden)) { b && b.remove(); syncLockBtn(); return; }
  if (!b) { b = h('button', { class: 'cycle-fab', type: 'button', 'aria-label': 'Menstrual calendar', onclick: openCycle }, '🩸'); sideEl.append(b); }
  syncLockBtn();
}
// Keep the emoji at the end of the display name in step with the calendar (Intersect profile and Matrix profile).
async function syncCycleName(force = false, loud = false) {
  if (!S.me) return;
  await loadPeriods();
  const on = !!(S.settings.cycle && S.settings.cycleShare);
  const st = on ? cy.stateFor(cy.model(periods), cy.todayN()) : null;
  const em = st && st.emoji ? st.emoji : '';
  const withEm = (name) => { const base = String(name || '').replace(cy.EMOJI_RE, '').trim().slice(0, 34); return em ? `${base} ${em}` : base; };
  let failed = null, changed = false;
  if (!S.me.matrixOnly && getCreds()) {
    try {
      const want = withEm(S.me.displayName);
      if (want !== S.me.displayName) { await api.saveProfile({ displayName: want }); S.me.displayName = want; changed = true; renderSidebar(); }
    } catch (e) { failed = 'Intersect ' + ((e && (e.status || e.message)) || 'error'); }
  }
  const acc = mx.account();
  if (acc) {
    // Matrix: the global profile name stays as it is; the emoji only goes into your per-room name (m.room.member) in each chat.
    try {
      const prof = await mx.myProfile();
      const base = String((prof && prof.displayname) || '').replace(cy.EMOJI_RE, '').trim() || acc.userId.slice(1).split(':')[0];
      const want = withEm(base);
      if (S.me.matrixOnly && S.me.displayName !== want) { S.me.displayName = want; renderSidebar(); }
      const cache = (await db.kvGet('mxRoomNames')) || {};
      let hit = 0;
      for (const roomId of Object.keys(mxRooms)) {
        if (cache[roomId] === want || (cache[roomId] === undefined && !em)) continue;   // nothing to change
        try { await mx.setRoomName(roomId, want); cache[roomId] = want; changed = true; if (++hit % 4 === 0) await new Promise((r) => setTimeout(r, 400)); }
        catch (e) { failed = 'Matrix ' + ((e && (e.code || e.status || e.message)) || 'error'); if (e && e.status === 429) break; }
      }
      await db.kvSet('mxRoomNames', cache);
    } catch (e) { failed = 'Matrix ' + ((e && (e.code || e.status || e.message)) || 'error'); }
  }
  if (loud) { if (failed) toast(`Could not update your name (${failed})`, 4000); else if (changed) toast('Name updated'); }
}
// The shared name is updated once, when the calendar is closed (one request instead of one per tap).
let cyBusy = false, cyAgain = false, cyDirty = false;
function scheduleCycleName() { setTimeout(runCycleName, 0); }
async function runCycleName() {
  if (cyBusy) { cyAgain = true; return; }
  cyBusy = true;
  try { await syncCycleName(true, true); } finally { cyBusy = false; if (cyAgain) { cyAgain = false; scheduleCycleName(); } }
}
async function openCycle() {
  await loadPeriods();
  let view = new Date(); view = new Date(view.getFullYear(), view.getMonth(), 1);
  const title = h('div', { class: 'cy-title' }), grid = h('div', { class: 'cy-grid' }), status = h('div', { class: 'cy-status' });
  const persist = async () => { await db.kvSet('periods', periods); cyDirty = true; };
  const draw = () => {
    const m = cy.model(periods), today = cy.todayN();
    title.textContent = view.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
    const first = new Date(view.getFullYear(), view.getMonth(), 1), lead = (first.getDay() + 6) % 7, last = new Date(view.getFullYear(), view.getMonth() + 1, 0).getDate();
    const cells = [...['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'].map((d) => h('div', { class: 'cy-dow' }, d)), ...Array.from({ length: lead }, () => h('div'))];
    for (let d = 1; d <= last; d++) {
      const n = Math.floor(Date.UTC(view.getFullYear(), view.getMonth(), d) / 86400000), ph = cy.phaseOf(m, n), id = cy.iso(n);
      cells.push(h('button', { type: 'button', class: 'cy-day' + (ph ? ` ${ph.phase}${ph.pred ? ' pred' : ''}` : '') + (n === today ? ' today' : '') + (m.set.has(n) ? ' marked' : ''),
        onclick: async () => { const i = periods.indexOf(id); if (i >= 0) periods.splice(i, 1); else periods.push(id); periods.sort(); await persist(); draw(); } }, String(d)));
    }
    grid.replaceChildren(...cells);
    const st = cy.stateFor(m, today);
    if (!st) status.replaceChildren(h('div', {}, 'Tap the days of your period to start.'));
    else {
      const nx = new Date(st.next * 86400000);
      status.replaceChildren(h('div', { class: 'cy-now' }, `Today: ${st.label} phase${st.emoji ? ' ' + st.emoji : ''}`),
        h('div', { class: 'muted' }, `Day ${st.cycleDay} of your cycle · next period expected ${nx.toLocaleDateString(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' })}`));
    }
  };
  const nav = (dm) => { view = new Date(view.getFullYear(), view.getMonth() + dm, 1); draw(); };
  openSheet('Menstrual calendar', h('div', { class: 'cy' },
    h('div', { class: 'cy-nav' }, h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Previous month', onclick: () => nav(-1) }, '‹'), title, h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Next month', onclick: () => nav(1) }, '›')),
    grid, status,
    h('div', { class: 'cy-legend' }, [['mens', 'Menstruation'], ['fol', 'Follicular'], ['ovu', 'Ovulation'], ['lut', 'Luteal']].map(([c, l]) => h('span', {}, h('i', { class: c }), l))),
    h('p', { class: 'muted', style: { fontSize: '12px' } }, 'Tap a date to add or remove a period day. Lighter colours are predictions. Stored only on this device.')), { center: true, onClose: () => { if (cyDirty) { cyDirty = false; runCycleName(); } } });
  draw();
}


// ===== fading messages: after a bubble has been on screen for a while it blanks out (text transparent, photos black); tap reveals it again for the same time
const fadedIds = new Set();
const fadeIO = 'IntersectionObserver' in window ? new IntersectionObserver((es) => { for (const e of es) if (e.isIntersecting && e.target._fadeStart) e.target._fadeStart(); else if (e.target._fadeStop) e.target._fadeStop(); }, { threshold: 0.6 }) : null;
function fadeMs(rec) { const n = rec.type === 'text' ? String(rec.text || '').length : rec.type === 'poll' ? String(rec.q || '').length : 40; return Math.min(30000, Math.max(3000, 2000 + n * 70)); }
function fadeWire(bubble, rec) {
  if (!S.settings.fading || !rec || rec.type === 'locked' || rec.type === 'sticker') return;
  const key = String(rec.id || ''), ms = fadeMs(rec); let t = 0, visible = false;
  const hide = () => { t = 0; bubble.classList.add('fade'); fadedIds.add(key); };
  const arm = () => { clearTimeout(t); t = setTimeout(hide, ms); };
  if (fadedIds.has(key)) bubble.classList.add('fade');
  bubble._fadeStart = () => { visible = true; if (!fadedIds.has(key) && !t && document.visibilityState === 'visible') arm(); };
  bubble._fadeStop = () => { visible = false; };
  bubble.addEventListener('click', (e) => { if (!bubble.classList.contains('fade')) return; e.stopPropagation(); e.preventDefault(); bubble.classList.remove('fade'); fadedIds.delete(key); arm(); }, true);
  if (fadeIO) fadeIO.observe(bubble); else bubble._fadeStart();
}


// ======================================================= screen lock
let lockKey = null, lockOn = false, lockSeal = Promise.resolve();
const lockOpen = () => !!document.querySelector('.lockscr');
// Number pad. check(pin) -> {ok, value?, msg?}. The pad never shows how many digits were typed; the user confirms with ✓ / Enter.
function pinPad({ title, sub = '', cancellable = false, check }) {
  return new Promise((resolve) => {
    let pin = '', fails = 0, until = 0, busy = false;
    const msg = h('div', { class: 'lk-msg' }, sub);
    const ind = h('div', { class: 'lk-dots' });
    const paint = () => { while (ind.children.length < pin.length) ind.append(h('i')); while (ind.children.length > pin.length) ind.lastChild.remove(); };
    const press = (d) => { if (busy || Date.now() < until || pin.length >= 10) return; pin += d; paint(); navigator.vibrate && navigator.vibrate(8); };
    const back = () => { if (busy) return; pin = pin.slice(0, -1); paint(); };
    const shake = (text) => { msg.textContent = text; msg.classList.add('err'); pad.classList.remove('shake'); void pad.offsetWidth; pad.classList.add('shake'); navigator.vibrate && navigator.vibrate([40, 40, 40]); setTimeout(() => msg.classList.remove('err'), 1200); };
    const submit = async () => {
      if (busy || !pin) return;
      if (Date.now() < until) return shake(`Wait ${Math.ceil((until - Date.now()) / 1000)}s`);
      busy = true; ind.classList.add('work');
      const r = await check(pin).catch(() => ({ ok: false, msg: 'Error' }));
      ind.classList.remove('work'); busy = false;
      if (r.ok) { finish(r.value); return; }
      pin = ''; paint();
      if (r.soft) { msg.textContent = r.msg || ''; return; }
      fails++;
      if (fails >= 5) { until = Date.now() + 30000; fails = 0; const tick = () => { const left = Math.ceil((until - Date.now()) / 1000); if (left > 0) { msg.textContent = `Too many attempts · wait ${left}s`; setTimeout(tick, 500); } else msg.textContent = sub; }; shake('Too many attempts'); setTimeout(tick, 1200); }
      else shake(r.msg || 'Wrong PIN');
    };
    const finish = (value) => {
      document.removeEventListener('keydown', onKey, true);
      el.classList.add('out'); root.classList.add('unlocking');
      setTimeout(() => { el.remove(); root.classList.remove('unlocking'); }, 650);
      resolve(value === undefined ? true : value);
    };
    const cancel = () => { document.removeEventListener('keydown', onKey, true); el.classList.add('out'); setTimeout(() => el.remove(), 300); resolve(null); };
    const onKey = (e) => {
      if (/^[0-9]$/.test(e.key)) press(e.key); else if (e.key === 'Backspace') back(); else if (e.key === 'Enter') submit(); else if (e.key === 'Escape' && cancellable) cancel(); else return;
      e.preventDefault(); e.stopPropagation();
    };
    const key = (label, fn, cls = '') => h('button', { type: 'button', class: 'lk-key ' + cls, onpointerdown: (e) => { e.preventDefault(); fn(); const r = h('span', { class: 'lk-rip' }); e.currentTarget.append(r); setTimeout(() => r.remove(), 600); } }, label);
    const pad = h('div', { class: 'lk-pad' },
      ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => key(String(n), () => press(String(n)))),
      key('', back, 'fn'), key('0', () => press('0')), key('', submit, 'fn ok'));
    pad.children[9].innerHTML = '<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 5H9l-6 7 6 7h12z"/><path d="M12 9.5l5 5M17 9.5l-5 5"/></svg>';
    pad.children[11].innerHTML = '<svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
    const el = h('div', { class: 'lockscr' },
      cancellable && h('button', { class: 'lk-cancel', type: 'button', onclick: cancel }, 'Cancel'),
      h('div', { class: 'lk-top' }, h('div', { class: 'lk-lock', html: ic.lock }), h('div', { class: 'lk-title' }, title), msg, ind), pad);
    document.addEventListener('keydown', onKey, true);
    nat.uncover();   // the native privacy cover can go: the lock screen itself is opaque
    document.body.append(el);
  });
}
const PIN_OK = (p) => /^\d{4,10}$/.test(p);
async function askNewPin(title = 'New PIN') {
  let first = null;
  return pinPad({ title, sub: '4 to 10 digits, then press ✓', cancellable: true, check: async (pin) => {
    if (!PIN_OK(pin)) return { ok: false, msg: 'Use 4 to 10 digits' };
    if (first === null) { first = pin; document.querySelector('.lockscr .lk-title').textContent = 'Repeat PIN'; document.querySelector('.lockscr .lk-msg').textContent = 'Enter it once more'; return { ok: false, soft: true, msg: 'Enter it once more' }; }
    return pin === first ? { ok: true, value: pin } : (first = null, document.querySelector('.lockscr .lk-title').textContent = title, { ok: false, msg: 'PINs did not match' });
  } });
}
const verifyPin = (title = 'Enter PIN') => pinPad({ title, cancellable: true, check: async (pin) => { const k = await lock.checkPin(pin); return k ? { ok: true, value: k } : { ok: false, msg: 'Wrong PIN' }; } });
async function unlockScreen() {
  const k = await pinPad({ title: 'Enter PIN', check: async (pin) => { const k = await lock.checkPin(pin); return k ? { ok: true, value: k } : { ok: false, msg: 'Wrong PIN' }; } });
  lockKey = k;
  try { await lockSeal; await lock.openKeys(k); } catch {}
  if (S.me) { location.reload(); return; }   // the app was torn down while locked: start it again with the restored login
  S.locked = false;
}
async function refreshKeyCache() { keyCache.clear(); try { for (const u of S.users || []) if (await db.keyGet(u.username)) keyCache.add(u.username); } catch {} }
function lockResume() {
  if (S.me && getCreds()) { connectWS(); pullInbox(); flushOutbox(); }
  if (mx.account() && !mx.isRunning()) mx.start(mxOnSync, (st) => { mxState = st; });
  if (S.conv) { try { renderChat(); } catch {} }
  renderSidebar();
}
// Called when the app is minimised / closed
// On a PC (mouse + large window) nothing locks automatically; the lock button in the chat list does it.
const isDesktop = () => matchMedia('(hover: hover) and (pointer: fine)').matches && innerWidth > 820;
function lockNow(manual = false) {
  if (!lockOn || !lockKey || S.locked || lockOpen() || (rtc.active && rtc.active() && !manual)) return;
  if (!manual && (isDesktop() || Date.now() < (window.__pickUntil || 0))) return;   // PC, or a file picker / camera sheet is open
  S.locked = true; const k = lockKey;
  try { const w = S.ws; S.ws = null; w && w.close(); } catch {}
  try { mx.stop(); } catch {}
  stopMedia();
  root.replaceChildren();   // nothing of the chat stays on screen or in memory
  lockSeal = lock.sealKeys(k).catch(() => {}).then(() => { try { mx.stop(); } catch {} location.reload(); });
  unlockScreen();
}
{ const click = HTMLInputElement.prototype.click; HTMLInputElement.prototype.click = function () { if (this.type === 'file') window.__pickUntil = Date.now() + 90000; return click.call(this); }; }
async function lockSetup() {   // toggle on
  const pin = await askNewPin(); if (!pin) return false;
  lockKey = await lock.setPin(pin); lockOn = true; nat.privacy(true); lock.enableBlobReads(lockKey); syncLockBtn();
  const n = await lock.unprotectable();
  toast(n ? `Screen lock on. ${n} older chat key${n > 1 ? 's' : ''} cannot be locked until you enter that chat password again.` : 'Screen lock on', n ? 6000 : 2500);
  return true;
}

// ======================================================= polls
function applyVote(r, sender, ids) {
  const ok = new Set(r.opts.map((o) => o.id));
  const sel = [...new Set(ids.map(String))].filter((i) => ok.has(i)).slice(0, r.multi ? 20 : 1);
  r.votes = r.votes || {}; if (sel.length) r.votes[sender] = sel; else delete r.votes[sender];
}
async function castVote(rec, optId) {
  const meId = mx.account() && mx.account().userId; if (!meId) return;
  const cur = (rec.votes || {})[meId] || [];
  const sel = rec.multi ? (cur.includes(optId) ? cur.filter((x) => x !== optId) : [...cur, optId]) : (cur.includes(optId) ? [] : [optId]);
  applyVote(rec, meId, sel); await db.msgPut(rec); updateRow(rec);
  const roomId = mxRoomOf(rec.conv);
  if (rec.eid && !(await mxKey(roomId))) { try { await mx.send(roomId, 'org.matrix.msc3381.poll.response', { 'm.relates_to': { rel_type: 'm.reference', event_id: rec.eid }, 'org.matrix.msc3381.poll.response': { answers: sel } }, newId()); } catch { toast('Could not send your vote'); } }
  else mxCtrl(rec.conv, { op: 'vote', id: rec.id, sel });
}
function openPollSheet() {
  if (!V.conv || !isMx(V.conv)) return;
  const conv = V.conv;
  const q = h('input', { class: 'input', placeholder: 'Ask a question', maxlength: 200 });
  const optsBox = h('div', { class: 'poll-edit' });
  const addOpt = () => { if (optsBox.children.length < 10) optsBox.append(h('input', { class: 'input', placeholder: 'Option ' + (optsBox.children.length + 1), maxlength: 100, style: { marginTop: '6px' } })); };
  addOpt(); addOpt();
  let multi = false;
  const sw = h('button', { type: 'button', class: 'switch', role: 'switch', 'aria-checked': 'false', onclick: () => { multi = !multi; sw.classList.toggle('on', multi); sw.setAttribute('aria-checked', String(multi)); } }, h('i', {}));
  const err = h('div', { class: 'err' });
  const sh = openSheet('Create poll', h('div', {}, q, optsBox,
    h('button', { class: 'btn ghost', type: 'button', style: { width: '100%', marginTop: '8px' }, onclick: addOpt }, 'Add option'),
    h('div', { class: 'list-row' }, h('div', {}, 'Allow multiple answers'), sw), err,
    h('button', { class: 'btn', style: { width: '100%' }, onclick: async () => {
      const texts = [...optsBox.querySelectorAll('input')].map((i) => i.value.trim()).filter(Boolean);
      if (!q.value.trim()) return (err.textContent = 'Write a question.');
      if (texts.length < 2) return (err.textContent = 'Add at least two options.');
      sh.close();
      await addOutgoing({ id: newId(), conv, mine: true, ts: Date.now(), type: 'poll', q: q.value.trim(), opts: texts.map((t, i) => ({ id: 'o' + (i + 1), text: t })), multi, votes: {}, status: 'sending', liked_by: {} });
    } }, 'Send poll')), { center: true });
  q.focus();
}

// ======================================================= about / Matrix sessions / Matrix rooms
const APP_VERSION = '54';
function openAbout() {
  openSheet('About', h('div', { style: { textAlign: 'center' } }, h('div', { class: 'logo', html: ic.lock, style: { margin: '0 auto 10px' } }),
    h('h2', { style: { margin: '0 0 4px' } }, 'Intersect Messenger'), h('div', { class: 'muted' }, 'Version ' + APP_VERSION), h('p', { style: { marginTop: '14px' } }, 'Created by Bane Kondic')), { center: true });
}
async function openSessions() {
  const list = h('div', { class: 'list' }, h('div', { class: 'muted', style: { padding: '8px' } }, 'Loading…'));
  const sh = openSheet('Sessions', h('div', {}, h('p', { class: 'muted' }, 'Where this Matrix account is logged in.'), list), { center: true });
  try {
    const [me, devs] = await Promise.all([mx.whoami().catch(() => ({})), mx.devices()]);
    devs.sort((a, b) => (b.last_seen_ts || 0) - (a.last_seen_ts || 0));
    list.replaceChildren(...devs.map((d) => {
      const cur = d.device_id === me.device_id;
      return h('div', { class: 'list-row' }, h('div', { style: { minWidth: 0 } },
        h('div', { style: { fontWeight: 600 } }, (d.display_name || d.device_id) + (cur ? ' (this device)' : '')),
        h('div', { class: 'muted' }, [d.last_seen_ts ? new Date(d.last_seen_ts).toLocaleString() : 'never seen', d.last_seen_ip].filter(Boolean).join(' · '))),
        !cur && h('button', { class: 'btn ghost', onclick: () => confirmLogoutDevice(d, sh) }, 'Log out'));
    }));
  } catch (e) { list.replaceChildren(h('div', { class: 'err' }, e.status === 0 ? 'Could not reach the homeserver.' : 'Could not load sessions: ' + (e.message || e.code || ''))); }
}
function confirmLogoutDevice(d, parent) {
  const pw = h('input', { class: 'input', type: 'password', placeholder: 'Your Matrix password' }), err = h('div', { class: 'err' });
  const sh = openSheet('Log out session', h('form', { onsubmit: async (e) => {
    e.preventDefault(); err.textContent = '';
    try { await mx.deleteDevice(d.device_id, pw.value); sh.close(); parent.close(); toast('Session logged out'); openSessions(); }
    catch (ex) { err.textContent = ex.status === 401 || ex.status === 403 ? 'Wrong password.' : 'This homeserver does not allow it here. Manage sessions in your account settings on its website.'; }
  } }, h('p', {}, (d.display_name || d.device_id)), pw, err, h('button', { class: 'btn danger', type: 'submit', style: { width: '100%' } }, 'Log out')), { center: true });
}
function openMatrixRoom() {
  if (!mx.account()) return openMatrixLogin(() => openMatrixRoom());
  const alias = h('input', { class: 'input', placeholder: '#room:matrix.org or !id:server', autocapitalize: 'none', spellcheck: 'false' });
  const name = h('input', { class: 'input', placeholder: 'New room name', style: { marginTop: '2px' } });
  const addr = h('input', { class: 'input', placeholder: 'Address (optional), e.g. my-room', autocapitalize: 'none', spellcheck: 'false', style: { display: 'none', marginTop: '2px' } });
  let rule = 'invite';
  const seg = h('div', { class: 'seg', style: { margin: '8px 0' } }, [['invite', 'Invite only'], ['public', 'Public']].map(([v, l]) => h('button', { type: 'button', class: v === rule ? 'on' : '', onclick: (e) => { rule = v; seg.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b === e.currentTarget)); addr.style.display = v === 'public' ? '' : 'none'; hint.textContent = v === 'public' ? 'Anyone who knows the room address or ID can join without an invitation.' : 'Only people you invite later (chat ⋮ menu → Invite people) can join.'; } }, l)));
  const hint = h('div', { class: 'muted' }, 'Only people you invite later (chat ⋮ menu → Invite people) can join.');
  const err = h('div', { class: 'err' });
  const done = async (roomId, extra = {}) => { mxRooms[roomId] = { ...(mxRooms[roomId] || { id: roomId, name: null, peer: null }), ...extra }; await mxResolve(roomId); mxRooms[roomId].group = true; if (extra.name) mxRooms[roomId].name = extra.name; await mxSave(); sh.close(); renderSidebar(); openConv(MX + roomId); };
  const sh = openSheet('Matrix room', h('div', {},
    h('div', { class: 'sec' }, 'Join a room'), alias,
    h('button', { class: 'btn ghost', style: { width: '100%', margin: '8px 0 14px' }, onclick: async (e) => { err.textContent = ''; const a = alias.value.trim(); if (!/^[#!][^:\s]+:[^\s]+$/.test(a)) return (err.textContent = 'Use #room:server or !id:server'); e.currentTarget.disabled = true; try { const r = await mx.join(a); await done(r.room_id || a, { alias: a }); } catch (ex) { err.textContent = ex.status === 403 ? 'You are not allowed to join that room.' : ex.status === 404 ? 'Room not found.' : (ex.message || 'Could not join'); e.currentTarget.disabled = false; } } }, 'Join room'),
    h('div', { class: 'sec' }, 'Create a room'), name, seg, addr, hint,
    h('button', { class: 'btn', style: { width: '100%', marginTop: '10px' }, onclick: async (e) => { err.textContent = ''; if (!name.value.trim()) return (err.textContent = 'Give the room a name.'); const al = addr.value.trim().toLowerCase().replace(/^#/, '').replace(/:.*$/, ''); if (rule === 'public' && al && !/^[a-z0-9._=-]+$/.test(al)) return (err.textContent = 'Address: letters, numbers and . _ - only'); e.currentTarget.disabled = true; try { const id = await mx.createRoom(name.value.trim(), rule, rule === 'public' ? al : ''); await done(id, { name: name.value.trim() }); } catch (ex) { err.textContent = ex.errcode === 'M_ROOM_IN_USE' || ex.code === 'M_ROOM_IN_USE' ? 'That address is taken.' : (ex.message || 'Could not create the room'); e.currentTarget.disabled = false; } } }, 'Create room'),
    err), { center: true });
}

// ======================================================= share profile / scan QR
async function qrSvg(text) {
  const { default: qrcode } = await import('./vendor/qrcode.mjs');
  const q = qrcode(0, 'M'); q.addData(text); q.make();
  return q.createSvgTag({ cellSize: 6, margin: 3, scalable: true });
}
function openShareProfile() {
  const ids = [[`${S.me.username}:${location.host}`, 'Intersect']];
  const acc = mx.account(); if (acc) ids.push([acc.userId, 'Matrix']);
  const box = h('div', { class: 'qr-box' }), label = h('div', { class: 'qr-id' });
  const show = async (i) => { const [id] = ids[i]; label.textContent = id; box.innerHTML = await qrSvg(id); };
  const tabs = ids.length > 1 && h('div', { class: 'seg' }, ids.map(([, n], i) => h('button', { class: i ? '' : 'on', onclick: (e) => { tabs.querySelectorAll('button').forEach((b) => b.classList.remove('on')); e.currentTarget.classList.add('on'); show(i); } }, n)));
  const sh = openSheet('Share profile', h('div', { class: 'qr-wrap' }, tabs, box, label,
    h('p', { class: 'muted', style: { textAlign: 'center' } }, 'Ask them to scan this with “Scan QR” in the chat list menu.'),
    h('button', { class: 'btn ghost', style: { width: '100%' }, onclick: () => { const id = label.textContent; if (navigator.share) navigator.share({ text: id }).catch(() => {}); else navigator.clipboard && navigator.clipboard.writeText(id).then(() => toast('Copied')); } }, navigator.share ? 'Share as text' : 'Copy')), { center: true });
  show(0);
}
function handleScanned(text) {
  const t = String(text || '').trim();
  if (!t) return false;
  if (/^@[^:\s]+:[^\s]+$/.test(t)) { if (!mxEnabled()) return false; openMatrixNew(t); return true; }
  if (/^[^\s:@]+:[^\s:@/]+\.[^\s]+$|^[^\s:@/]+\.[^\s]+$/.test(t.replace(/^https?:\/\//i, ''))) { const same = sameServer(t); if (same) addOnThisServer(same.name); else openServerSheet(t); return true; }
  return false;
}
function openScanQr() {
  const video = h('video', { class: 'qr-video', playsinline: true, muted: true, autoplay: true });
  const manual = h('input', { class: 'input', placeholder: 'or type @user:matrix.org / username:server', autocapitalize: 'none', spellcheck: 'false' });
  const note = h('div', { class: 'muted', style: { textAlign: 'center', margin: '6px 0' } }, 'Point the camera at their QR code.');
  let stream, stop = false;
  const done = () => { stop = true; try { stream && stream.getTracks().forEach((t) => t.stop()); } catch {} };
  const sh = openSheet('Scan QR', h('div', {}, video, note, h('form', { onsubmit: (e) => { e.preventDefault(); if (handleScanned(manual.value)) { done(); sh.close(); } else note.textContent = 'Not a valid address.'; } }, manual)), { center: true, onClose: done });
  (async () => {
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } } });
      video.srcObject = stream; await video.play();
      let det = null;
      if ('BarcodeDetector' in window) { try { det = new BarcodeDetector({ formats: ['qr_code'] }); } catch {} }
      if (!det) await new Promise((res, rej) => { const sc = document.createElement('script'); sc.src = '/js/vendor/jsQR.js'; sc.onload = res; sc.onerror = rej; document.head.append(sc); });
      const cv = document.createElement('canvas'), cx = cv.getContext('2d', { willReadFrequently: true });
      const tick = async () => {
        if (stop) return;
        let text = '';
        try {
          if (det) { const r = await det.detect(video); text = r[0] ? r[0].rawValue : ''; }
          else if (video.videoWidth) { const k = Math.min(1, 480 / video.videoWidth); cv.width = video.videoWidth * k; cv.height = video.videoHeight * k; cx.drawImage(video, 0, 0, cv.width, cv.height); const r = window.jsQR(cx.getImageData(0, 0, cv.width, cv.height).data, cv.width, cv.height); text = r ? r.data : ''; }
        } catch {}
        if (text) { if (handleScanned(text)) { done(); sh.close(); return; } note.textContent = 'That QR code is not a chat address.'; }
        setTimeout(tick, 250);
      };
      tick();
    } catch { note.textContent = 'Camera not available. Type the address below instead.'; }
  })();
}

// ======================================================= reply to a message
const snipOf = (r) => r.type === 'text' ? r.text.replace(/\s+/g, ' ').slice(0, 80)
  : r.type === 'gif' ? (r.kind === 'sticker' ? 'Sticker' : 'GIF')
  : r.type === 'loc' ? '📍 Location'
  : r.type === 'poll' ? '📊 ' + (r.q || 'Poll')
  : r.type === 'media' ? (r.kind === 'image' ? '📷 Photo' : r.kind === 'video' ? '🎬 Video' : r.kind === 'voice' ? '🎤 Voice message' : '📎 ' + (r.name || 'File'))
  : 'Message';
// reply info as it travels: by = who wrote the quoted message from the SENDER's point of view
function cleanReply(r, fromMe) {
  if (!r || typeof r !== 'object' || !cleanId(r.id)) return null;
  return { id: cleanId(r.id), mineQuoted: fromMe ? r.by === 'me' : r.by === 'peer', snip: String(r.snip || '').slice(0, 80) };
}
// ---- swipe a message to the left to reply to it
function wireReplySwipe(box) {
  let row = null, rec = null, x0 = 0, y0 = 0, mode = 0, hit = false, ico = null;
  const reset = (anim) => {
    if (!row) return; const r = row, i = ico; row = null; ico = null;
    r.style.transition = anim ? 'transform .18s ease-out' : ''; r.style.transform = '';
    setTimeout(() => { r.style.transition = ''; if (i) i.remove(); }, 220);
  };
  box.addEventListener('touchstart', (e) => {
    row = null; mode = 0; hit = false;
    if (e.touches.length !== 1 || !V.conv) return;
    const t = e.target; if (t.closest('.alb-track, a, button, input, textarea, video, audio, .poll-opt, .mheart, .quote, .chips')) return;
    const r = t.closest('.row[data-id]'); if (!r) return;
    rec = V.recs.get(r.dataset.id); if (!rec || rec.status === 'sending' || rec.deleted) return;
    row = r; x0 = e.touches[0].clientX; y0 = e.touches[0].clientY;
  }, { passive: true });
  box.addEventListener('touchmove', (e) => {
    if (!row) return;
    const dx = e.touches[0].clientX - x0, dy = e.touches[0].clientY - y0;
    if (!mode) {
      if (Math.abs(dy) > 12 && Math.abs(dy) > Math.abs(dx)) { row = null; return; } // vertical scroll
      if (dx > -10 || Math.abs(dx) < Math.abs(dy) * 1.3) return;
      mode = 1; ico = h('span', { class: 'swipe-ico', html: ic.reply }); row.append(ico); row.style.transition = 'none';
    }
    const d = Math.max(-96, dx * 0.85);
    row.style.transform = `translateX(${d}px)`;
    const now = d <= -56; if (now !== hit) { hit = now; ico.classList.toggle('on', now); if (now && navigator.vibrate) navigator.vibrate(10); }
  }, { passive: true });
  const end = () => { if (row && mode && hit && rec) startReply(rec); reset(true); mode = 0; hit = false; };
  box.addEventListener('touchend', end, { passive: true });
  box.addEventListener('touchcancel', () => { reset(true); mode = 0; hit = false; }, { passive: true });
}
// ---- after replying without scrolling: round "down" button above the mic that jumps to the newest message
let toBottomBtn = null;
function hideToBottom() { if (toBottomBtn) toBottomBtn.classList.remove('show'); }
function showToBottom() { if (toBottomBtn) toBottomBtn.classList.add('show'); }
function startReply(rec) {
  const msgs = V.msgsEl, keepTop = msgs.scrollTop, wasAtBottom = msgs.scrollHeight - msgs.scrollTop - msgs.clientHeight < 140;
  V.edit = null;
  V.replyTo = { id: rec.id, conv: rec.conv, mine: !!rec.mine, snip: snipOf(rec) };
  const who = rec.mine ? 'yourself' : (rec.nick || profileOf(rec.conv).displayName || 'them');
  replyBar.replaceChildren(h('div', { class: 'rb-body' }, h('div', { class: 'rb-who' }, 'Replying to ' + who), h('div', { class: 'rb-snip' }, V.replyTo.snip)),
    h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Cancel reply', html: ic.close, onclick: clearReply }));
  replyBar.style.display = '';
  replyBar.querySelector('button').addEventListener('pointerdown', (e) => e.preventDefault());
  if (!S.settings.vkb) inputEl.focus(); else inputEl.focus({ preventScroll: true });
  if (S.settings.replyScroll) { V.pinned = true; V.forceUntil = Date.now() + 700; V.stick(); }   // setting: jump to the newest message
  else if (!wasAtBottom) { // default: the chat stays exactly where it is, and a button offers the way down
    V.pinned = false; V.forceUntil = 0;
    const keep = () => { msgs.scrollTop = keepTop; };
    requestAnimationFrame(() => { keep(); setTimeout(keep, 120); setTimeout(keep, 350); });
    showToBottom();
  }
}
// ---- edit own text messages (Matrix: standard m.replace edit that every Matrix app shows; password chats / Intersect: encrypted control message)
function startEdit(rec) {
  clearReply(); V.edit = { id: rec.id, conv: rec.conv };
  replyBar.replaceChildren(h('div', { class: 'rb-body' }, h('div', { class: 'rb-who' }, 'Editing message'), h('div', { class: 'rb-snip' }, snipOf(rec))),
    h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Cancel edit', html: ic.close, onclick: () => { clearReply(); inputEl.value = ''; autoGrow(); syncSend(); } }));
  replyBar.style.display = '';
  replyBar.querySelector('button').addEventListener('pointerdown', (e) => e.preventDefault());
  inputEl.value = rec.text; autoGrow(); syncSend();
  if (!S.settings.vkb) inputEl.focus(); else inputEl.focus({ preventScroll: true });
}
async function doEdit(text) {
  const ed = V.edit; clearReply(); inputEl.value = ''; autoGrow(); syncSend();
  const rec = ed && await db.msgGet(ed.id);
  if (!rec || rec.text === text) return;
  rec.text = text.slice(0, 8000); rec.edited = true;
  await db.msgPut(rec); V.recs.set(rec.id, rec); updateRow(rec);
  if (isMx(rec.conv) && rec.eid && !(await mxKey(mxRoomOf(rec.conv)))) {
    const n = newId();
    try { await mx.send(mxRoomOf(rec.conv), 'm.room.message', { msgtype: 'm.text', body: '* ' + rec.text, 'm.new_content': { msgtype: 'm.text', body: rec.text }, 'm.relates_to': { rel_type: 'm.replace', event_id: rec.eid }, 'org.intersect.id': n }, n); } catch { toast('Could not send the edit'); }
  } else sendCtrl(rec.conv, { op: 'edit', id: rec.id, text: rec.text });
}
function clearReply() { V.edit = null; V.replyTo = null; if (replyBar) { replyBar.style.display = 'none'; replyBar.replaceChildren(); } }
function quoteEl(rec) {
  const rp = rec.reply;
  const who = rp.mineQuoted ? 'You' : (rec.mine ? (profileOf(rec.conv).displayName || 'Them') : (rec.nick || profileOf(rec.conv).displayName || 'Them'));
  const q = h('div', { class: 'quote ' + (rp.mineQuoted ? 'q-mine' : 'q-theirs'), onclick: async (e) => {
    e.stopPropagation();
    if (q._story) { if (q._story.kind === 'image') return openViewer(q._story); }   // an answered story: just show the photo
    let row = V.msgsEl.querySelector(`.row[data-id="${rp.id}"]`);
    if (!row) { // older than what is on screen
      const all = await db.msgsByConv(V.conv, 100000);
      if (!all.some((r) => r.id === rp.id)) return toast('Original message is no longer available');
      V.count = all.length; V.msgsEl.replaceChildren(h('div', { class: 'spacer' })); V.lastRec = null; V.recs.clear(); all.forEach((r) => addRow(r));
      row = V.msgsEl.querySelector(`.row[data-id="${rp.id}"]`);
    }
    if (!row) return;
    V.pinned = false; V.forceUntil = 0; row.scrollIntoView({ block: 'center', behavior: 'smooth' });
    row.classList.add('flash'); setTimeout(() => row.classList.remove('flash'), 1400);
  } }, h('div', { class: 'q-who' }, who), h('div', { class: 'q-snip' }, rp.snip || 'Message'));
  // a story being answered: show that photo/video straight from the stories room (nothing is uploaded again)
  db.msgGet(rp.id).then(async (o) => { if (o && o.conv !== rec.conv && o.type === 'media' && (o.kind === 'image' || o.kind === 'video')) { const u = await urlFor(o.id); if (u) { q._story = o; q.insertBefore(o.kind === 'video' ? h('video', { src: u + '#t=0.1', class: 'q-thumb', muted: '', preload: 'metadata', playsinline: '' }) : h('img', { src: u, class: 'q-thumb', alt: '' }), q.firstChild); } } }).catch(() => {});
  return q;
}

// Sliders in Settings must not move while the page is being scrolled: a touch that starts during/turns into a scroll is ignored and the value restored.
(() => {
  let lastScroll = 0, active = null;
  const st = new WeakMap();
  const isR = (t) => t && t.tagName === 'INPUT' && t.type === 'range';
  document.addEventListener('scroll', () => { lastScroll = Date.now(); if (active && st.get(active)) st.get(active).bad = true; }, true);
  document.addEventListener('wheel', () => { lastScroll = Date.now(); }, { capture: true, passive: true });
  document.addEventListener('touchstart', (e) => { const t = e.target; if (!isR(t)) return; const p = e.touches[0]; active = t; st.set(t, { x: p.clientX, y: p.clientY, v: t.value, bad: Date.now() - lastScroll < 350 }); }, { capture: true, passive: true });
  document.addEventListener('touchmove', (e) => {
    const o = active && st.get(active); if (!o || o.bad) return; const p = e.touches[0];
    const dy = Math.abs(p.clientY - o.y), dx = Math.abs(p.clientX - o.x);
    if (dy > 6 && dy > dx) o.bad = true; // vertical drag = scrolling, not sliding
  }, { capture: true, passive: true });
  const end = () => { const t = active; active = null; if (t) setTimeout(() => st.delete(t), 80); };
  document.addEventListener('touchend', end, true); document.addEventListener('touchcancel', end, true);
  const block = (e) => { const t = e.target; if (!isR(t)) return; const o = st.get(t); if (o && o.bad) { t.value = o.v; e.stopImmediatePropagation(); } };
  document.addEventListener('input', block, true); document.addEventListener('change', block, true);
})();
