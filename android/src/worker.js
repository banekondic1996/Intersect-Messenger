import { SCHEMA } from './schema.js';
// Intersect Messenger: Cloudflare Worker (API) + Durable Object (realtime pings) + static assets.
// The server only ever sees ciphertext. Authentication uses a verifier (sha256 of a client-derived
// token) that is cryptographically independent of the AES key, so a DB leak cannot decrypt anything.

import { sendPush } from './push.js';
import { parseFcmInput, getFcm, setFcm, sendFcm, fcmUser, upSend, okEndpoint, pushDevices } from './fcm.js';

const MAX_BODY_CHARS = 24000;
const MAX_UPLOAD = 35 * 1024 * 1024 + 1024; // largest allowed (video) + encryption overhead
const FOREVER = 253402300799000;
const ID_RE = /^[A-Za-z0-9_-]{8,48}$/;
const USER_RE = /^[a-z0-9][a-z0-9_.-]{2,23}$/;
const DEVICE_RE = /^[A-Za-z0-9_-]{8,48}$/;
const ACTIVE_DEVICE_MS = 30 * 86400000;
const ROOM = 'guest';                       // special user: a shared room that any guest can join (see README)
const ROOM_ACTIVE_MS = 2 * 86400000;

const enc = new TextEncoder();
const json = (data, status = 200, extra = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...extra },
  });
const err = (status, code) => json({ error: code }, status);

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const sha256hex = async (s) => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));
const b64u = (buf) =>
  btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

// ---------- auth ----------
async function authenticate(request, env, login = false) {
  const u = (request.headers.get('X-User') || '').toLowerCase();
  const a = request.headers.get('X-Auth') || '';
  return authCheck(env, u, a, request.headers.get('CF-Connecting-IP') || 'x', login);
}
// Brute-force brake: after 2 wrong passwords for an account from one address, further attempts are refused for 10 s (HTTP 429).
// A per-isolate memory copy answers instantly; D1 keeps the count so it also holds across isolates (checked on failures and on login).
const LOCK_MS = 10000, lockMem = new Map();
async function lockLeft(env, key) {
  const m = lockMem.get(key); if (m && m > Date.now()) return m - Date.now();
  const r = await env.DB.prepare('SELECT v FROM kv WHERE k = ?').bind('lf:' + key).first();
  if (!r) return 0;
  const [c, t] = String(r.v).split('|').map(Number);
  return c >= 2 && t + LOCK_MS > Date.now() ? t + LOCK_MS - Date.now() : 0;
}
async function noteFail(env, key) {
  const now = Date.now(), r = await env.DB.prepare('SELECT v FROM kv WHERE k = ?').bind('lf:' + key).first();
  let c = 1;
  if (r) { const [pc, pt] = String(r.v).split('|').map(Number); if (now - pt < 60000 && !(pc >= 2 && pt + LOCK_MS < now)) c = pc + 1; }
  await env.DB.prepare('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)').bind('lf:' + key, c + '|' + now).run();
  if (c >= 2) lockMem.set(key, now + LOCK_MS);
  return c;
}
async function authCheck(env, u, a, ip = 'x', login = false) {
  if (!USER_RE.test(u) || !/^[0-9a-f]{64}$/.test(a)) return { status: 401 };
  const key = ip + ':' + u, mem = lockMem.get(key);
  if (mem && mem > Date.now()) return { status: 429, wait: Math.ceil((mem - Date.now()) / 1000) };
  const row = await env.DB.prepare('SELECT * FROM users WHERE username = ?').bind(u).first();
  if (!row) return { status: 404 };
  const vh = await sha256hex(a);
  if (!safeEqual(vh, row.verifier)) {
    const t = await env.DB.prepare('SELECT 1 FROM tokens WHERE username = ? AND verifier = ?').bind(u, vh).first(); // Google sign-in session
    if (!t) {
      const left = await lockLeft(env, key);
      if (left > 0) return { status: 429, wait: Math.ceil(left / 1000) };
      const c = await noteFail(env, key);
      return c >= 2 ? { status: 429, wait: 10, first: true } : { status: 401 };
    }
  }
  if (login) { const left = await lockLeft(env, key); if (left > 0) return { status: 429, wait: Math.ceil(left / 1000) }; }
  return { user: row };
}
async function getAdminName(env) {
  const r = await env.DB.prepare('SELECT username FROM users WHERE is_admin = 1 LIMIT 1').first();
  return r ? r.username : null;
}
async function googleFlags(env, u) {
  const g = await env.DB.prepare('SELECT pw_set FROM google_ids WHERE username = ?').bind(u).first();
  return g ? { google: true, pwSet: !!g.pw_set } : {};
}
const publicProfile = (r) => (r ? { username: r.username, displayName: r.display_name || r.username, avatar: r.avatar || null } : null);

// ---------- Google sign-in (ID token verified against Google's public keys) ----------
let jwksCache = { at: 0, keys: null };
async function googleKeys(env, force) {
  if (!force && jwksCache.keys && Date.now() - jwksCache.at < 3600e3) return jwksCache.keys;
  const r = await fetch(env.GOOGLE_JWKS_URL || 'https://www.googleapis.com/oauth2/v3/certs');
  if (!r.ok) throw new Error('jwks');
  jwksCache = { at: Date.now(), keys: (await r.json()).keys || [] };
  return jwksCache.keys;
}
const b64uBytes = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '=')), (c) => c.charCodeAt(0));
const b64uJson = (s) => JSON.parse(new TextDecoder().decode(b64uBytes(s)));
async function verifyGoogleToken(env, token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new Error('format');
  const header = b64uJson(parts[0]);
  if (header.alg !== 'RS256') throw new Error('alg');
  let jwk = (await googleKeys(env)).find((k) => k.kid === header.kid);
  if (!jwk) jwk = (await googleKeys(env, true)).find((k) => k.kid === header.kid);
  if (!jwk) throw new Error('kid');
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  if (!(await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64uBytes(parts[2]), enc.encode(parts[0] + '.' + parts[1])))) throw new Error('signature');
  const c = b64uJson(parts[1]);
  if (!['accounts.google.com', 'https://accounts.google.com'].includes(c.iss)) throw new Error('iss');
  if (!env.GOOGLE_CLIENT_ID || c.aud !== env.GOOGLE_CLIENT_ID) throw new Error('aud');
  if (!(c.exp * 1000 > Date.now()) || !c.sub) throw new Error('exp');
  if (c.email_verified === false) throw new Error('email');
  return c;
}
const fold = (x) => String(x || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
function googleUsername(c) {
  let base = fold(c.given_name) + fold(c.family_name);
  if (!base) base = fold(c.name);
  if (!base) base = 'user';
  return base.slice(0, 16) + String(100 + (crypto.getRandomValues(new Uint32Array(1))[0] % 9900));
}
const randHex = (n) => hex(crypto.getRandomValues(new Uint8Array(n)));

// ---------- Web Push ----------
async function pushAll(env, username, { respectMute = true, conv = '*' } = {}) {
  if (!env.VAPID_PRIVATE_JWK || !env.VAPID_PUBLIC) return [{ status: 0, text: 'VAPID keys are not configured on the server', host: '' }];
  if (respectMute) {
    const muted = await env.DB.prepare('SELECT 1 FROM mutes WHERE owner = ? AND conv IN (?, ?) AND until > ? LIMIT 1')
      .bind(username, conv, '*', Date.now()).first();
    if (muted) return [];
  }
  const { results } = await env.DB.prepare('SELECT endpoint FROM push_subs WHERE username = ?').bind(username).all();
  return Promise.all(
    results.map(async ({ endpoint }) => {
      const r = await sendPush(endpoint, env);
      if (r.status === 404 || r.status === 410) await env.DB.prepare('DELETE FROM push_subs WHERE endpoint = ?').bind(endpoint).run();
      return r;
    })
  );
}
const pushTo = async (env, username, conv) => {
  const web = await pushAll(env, username, { conv });
  // Firebase (Android app), if the owner set it up: data only, no content
  try {
    const muted = await env.DB.prepare('SELECT 1 FROM mutes WHERE owner = ? AND conv IN (?, ?) AND until > ? LIMIT 1').bind(username, conv, '*', Date.now()).first();
    if (!muted) await pushDevices(env, username, { kind: 'msg', conv: String(conv).slice(0, 64) });
  } catch {}
  return web;
};

async function ping(env, usernames) {
  try {
    const stub = env.HUB.get(env.HUB.idFromName('hub'));
    await stub.fetch('https://hub/notify', { method: 'POST', body: JSON.stringify({ to: usernames }) });
  } catch {}
}

// ---------- helpers ----------
function canAccessConv(user, conv) {
  return user.is_admin ? true : user.username === conv;
}
async function convExists(env, conv) {
  return !!(await env.DB.prepare('SELECT 1 FROM users WHERE username = ? AND is_admin = 0').bind(conv).first());
}
const mutedUntil = (n) => (n === -1 ? FOREVER : Number(n) > 0 ? Date.now() + Number(n) : 0);

// ---------- routes ----------
async function handleApi(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;

  // TURN for Matrix calls from people who have no account on this server (Matrix-only login). Short-lived credentials, light rate limit per IP.
  if (path === '/api/rtc/ice-public' && method === 'GET') {
    const ip = request.headers.get('CF-Connecting-IP') || 'x', now = Date.now();
    const rl = (globalThis.__iceRl ||= new Map()); const hits = (rl.get(ip) || []).filter((t) => now - t < 600000);
    if (hits.length >= 12) return json({ error: 'slow down' }, 429);
    hits.push(now); rl.set(ip, hits); if (rl.size > 2000) rl.clear();
    return iceResponse(env, 3600, { 'Access-Control-Allow-Origin': '*' });
  }
  // GIF/sticker search for Matrix-only users (no account here). Same proxy, rate limited per IP.
  const kp = path.match(/^\/api\/klipy-public\/(gifs|stickers)\/(trending|search)$/);
  if (kp && method === 'GET') {
    if (!env.KLIPY_KEY) return err(503, 'klipy_not_configured');
    const ip = request.headers.get('CF-Connecting-IP') || 'x', now = Date.now();
    const rl = (globalThis.__kpRl ||= new Map()); const hits = (rl.get(ip) || []).filter((t) => now - t < 600000);
    if (hits.length >= 80) return json({ error: 'slow down' }, 429);
    hits.push(now); rl.set(ip, hits); if (rl.size > 2000) rl.clear();
    const up = new URL(`https://api.klipy.com/api/v1/${encodeURIComponent(env.KLIPY_KEY)}/${kp[1]}/${kp[2]}`);
    const q = url.searchParams.get('q'); if (q) up.searchParams.set('q', q.slice(0, 80));
    up.searchParams.set('page', String(Math.max(1, parseInt(url.searchParams.get('page') || '1', 10) || 1)));
    up.searchParams.set('per_page', String(Math.min(36, parseInt(url.searchParams.get('per_page') || '24', 10) || 24)));
    up.searchParams.set('customer_id', (await sha256hex(ip)).slice(0, 32));
    const res = await fetch(up.toString(), { headers: { accept: 'application/json' } });
    return new Response(res.body, { status: res.status, headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=60', 'Access-Control-Allow-Origin': '*' } });
  }
  // Public settings the login screen needs
  if (path === '/api/config' && method === 'GET') {
    const g = await env.DB.prepare('SELECT 1 FROM users WHERE username = ?').bind(ROOM).first();
    const fcmCfg = await getFcm(env).catch(() => null);
    return new Response(JSON.stringify({ app: 'intersect', guest: false, fcm: fcmCfg ? fcmCfg.client : null }), { headers: { 'content-type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' } });
  }

  // One-time owner setup
  if (path === '/api/setup' && method === 'POST') {
    const b = await request.json().catch(() => ({}));
    if (!env.SETUP_KEY || !b.setupKey || !safeEqual(String(b.setupKey), env.SETUP_KEY)) return err(403, 'bad_setup_key');
    if (await getAdminName(env)) return err(409, 'already_setup');
    const u = String(b.username || '').toLowerCase();
    if (!USER_RE.test(u) || !/^[0-9a-f]{64}$/.test(b.authToken || '')) return err(400, 'bad_input');
    let fcmCfg = null;
    if (b.fcm) { try { fcmCfg = parseFcmInput(b.fcm); } catch (e) { return json({ error: 'bad_fcm', detail: String(e.message || e) }, 400); } }
    await env.DB.prepare('INSERT INTO users (username, is_admin, verifier, display_name, created_at) VALUES (?, 1, ?, ?, ?)')
      .bind(u, await sha256hex(b.authToken), String(b.displayName || u).slice(0, 40), Date.now()).run();
    if (fcmCfg) await setFcm(env, fcmCfg);
    return json({ ok: true });
  }

  // WebSocket (browsers cannot set headers on WS, so credentials come via query string)
  if (path === '/api/ws') {
    if (request.headers.get('Upgrade') !== 'websocket') return err(426, 'upgrade_required');
    const a = await authCheck(env, (url.searchParams.get('u') || '').toLowerCase(), url.searchParams.get('a') || '', request.headers.get('CF-Connecting-IP') || 'x');
    if (!a.user) return err(a.status, 'auth');
    const h = new Headers(request.headers);
    h.set('X-User', a.user.username);
    h.set('X-Role', a.user.is_admin ? 'admin' : 'user');
    h.set('X-Status', ['busy', 'invisible'].includes(url.searchParams.get('st')) ? url.searchParams.get('st') : 'auto');
    return env.HUB.get(env.HUB.idFromName('hub')).fetch(new Request('https://hub/connect', { headers: h }));
  }

  const auth = await authenticate(request, env, path === '/api/me');
  if (!auth.user) return auth.status === 429 ? json({ error: auth.first ? 'wrong_password' : 'locked', wait: auth.wait }, 429, { 'retry-after': String(auth.wait || 10) }) : err(auth.status, auth.status === 404 ? 'no_such_user' : 'wrong_password');
  const me = auth.user;
  const isAdmin = !!me.is_admin;

  if (path === '/api/me' && method === 'GET') {
    const admin = isAdmin ? me : await env.DB.prepare('SELECT * FROM users WHERE is_admin = 1').first();
    return json({
      me: { ...publicProfile(me), isAdmin, ...(await googleFlags(env, me.username)) },
      peer: isAdmin ? null : publicProfile(admin),
      vapid: env.VAPID_PUBLIC || null,
      klipy: !!env.KLIPY_KEY,
    });
  }

  if (path === '/api/profile' && method === 'POST') {
    if (me.username === ROOM) return err(403, 'room_profile'); // shared account: guests use per-message nicknames
    const b = await request.json().catch(() => ({}));
    const sets = [], vals = [];
    if (typeof b.displayName === 'string') { sets.push('display_name = ?'); vals.push(b.displayName.trim().slice(0, 40) || me.username); }
    if (typeof b.avatar === 'string') {
      if (b.avatar !== '' && (!/^data:image\/(jpeg|png|webp);base64,/.test(b.avatar) || b.avatar.length > 80000)) return err(400, 'bad_avatar');
      sets.push('avatar = ?'); vals.push(b.avatar || null);
    }
    if (sets.length) await env.DB.prepare(`UPDATE users SET ${sets.join(', ')} WHERE username = ?`).bind(...vals, me.username).run();
    return json({ ok: true });
  }

  // ----- admin: manage users -----
  if (path === '/api/admin/users') {
    if (!isAdmin) return err(403, 'admin_only');
    if (method === 'GET') {
      const { results } = await env.DB.prepare('SELECT u.username, u.display_name, u.avatar, u.created_at, g.pw_set AS gpw FROM users u LEFT JOIN google_ids g ON g.username = u.username WHERE u.is_admin = 0 ORDER BY u.created_at DESC').all();
      return json({ users: results.map((r) => ({ username: r.username, displayName: r.display_name || r.username, avatar: r.avatar, createdAt: r.created_at, ...(r.gpw === null ? {} : { google: true, defaultPw: !r.gpw }) })) });
    }
    if (method === 'POST' || method === 'PUT') {
      const b = await request.json().catch(() => ({}));
      const u = String(b.username || '').toLowerCase();
      if (!USER_RE.test(u) || !/^[0-9a-f]{64}$/.test(b.authToken || '')) return err(400, 'bad_input');
      const verifier = await sha256hex(b.authToken);
      const exists = await env.DB.prepare('SELECT is_admin FROM users WHERE username = ?').bind(u).first();
      if (method === 'POST') {
        if (exists) return err(409, 'exists');
        await env.DB.prepare('INSERT INTO users (username, is_admin, verifier, display_name, created_at) VALUES (?, 0, ?, ?, ?)')
          .bind(u, verifier, String(b.displayName || u).slice(0, 40), Date.now()).run();
      } else {
        if (!exists || exists.is_admin) return err(404, 'no_such_user');
        await env.DB.prepare('UPDATE users SET verifier = ? WHERE username = ?').bind(verifier, u).run();
      }
      return json({ ok: true });
    }
  }
  // Check a user's password hash without changing anything (used to add an existing user on another admin device).
  if (path === '/api/admin/verify' && method === 'POST') {
    if (!isAdmin) return err(403, 'admin_only');
    const b = await request.json().catch(() => ({}));
    const u = String(b.username || '').toLowerCase();
    if (!USER_RE.test(u) || !/^[0-9a-f]{64}$/.test(b.authToken || '')) return err(400, 'bad_input');
    const row = await env.DB.prepare('SELECT verifier FROM users WHERE username = ? AND is_admin = 0').bind(u).first();
    if (!row) return err(404, 'no_such_user');
    if (!safeEqual(await sha256hex(b.authToken), row.verifier)) return err(401, 'wrong_password');
    return json({ ok: true });
  }
  if (path === '/api/device' && method === 'DELETE') {
    const dev = request.headers.get('X-Device') || '';
    if (isAdmin && DEVICE_RE.test(dev)) {
      await env.DB.batch([env.DB.prepare('DELETE FROM acks WHERE device = ?').bind(dev), env.DB.prepare('DELETE FROM devices WHERE id = ? AND username = ?').bind(dev, me.username)]);
    }
    return json({ ok: true });
  }
  if (path.startsWith('/api/admin/users/') && method === 'DELETE') {
    if (!isAdmin) return err(403, 'admin_only');
    const u = decodeURIComponent(path.split('/').pop()).toLowerCase();
    if (!(await convExists(env, u))) return err(404, 'no_such_user');
    const list = await env.MEDIA.list({ prefix: `${u}/` });
    if (list.objects.length) await env.MEDIA.delete(list.objects.map((o) => o.key));
    await env.DB.batch([
      env.DB.prepare('DELETE FROM acks WHERE msg_id IN (SELECT id FROM messages WHERE conv = ?)').bind(u),
      env.DB.prepare('DELETE FROM messages WHERE conv = ?').bind(u),
      env.DB.prepare('DELETE FROM echoes WHERE conv = ?').bind(u),
      env.DB.prepare('DELETE FROM push_subs WHERE username = ?').bind(u),
      env.DB.prepare('DELETE FROM mutes WHERE owner = ? OR conv = ?').bind(u, u),
      env.DB.prepare('DELETE FROM tokens WHERE username = ?').bind(u),
      env.DB.prepare('DELETE FROM google_ids WHERE username = ?').bind(u),
      env.DB.prepare('DELETE FROM users WHERE username = ?').bind(u),
    ]);
    return json({ ok: true });
  }

  // ----- messages -----
  if (path === '/api/messages' && method === 'POST') {
    const b = await request.json().catch(() => ({}));
    const id = String(b.id || '');
    const body = String(b.body || '');
    if (!ID_RE.test(id) || !body || body.length > MAX_BODY_CHARS) return err(400, 'bad_input');
    const conv = isAdmin ? String(b.conv || '').toLowerCase() : me.username;
    if (isAdmin && !(await convExists(env, conv))) return err(404, 'no_such_user');
    const isRoom = !isAdmin && me.username === ROOM;
    const dev = request.headers.get('X-Device') || '';
    if (isRoom && !DEVICE_RE.test(dev)) return err(400, 'device');
    let r2Key = null;
    if (b.media) {
      r2Key = `${conv}/${id}.enc`;
      if (!(await env.MEDIA.head(r2Key))) return err(400, 'media_missing');
    }
    const res = await env.DB.prepare('INSERT OR IGNORE INTO messages (id, conv, from_admin, body, r2_key, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(id, conv, isAdmin ? 1 : 0, body, r2Key, Date.now()).run();
    if (res.meta.changes) {
      if (isRoom) await env.DB.prepare('INSERT OR IGNORE INTO acks (device, msg_id) VALUES (?, ?)').bind(dev, id).run(); // the sender already has it
      let echoed = false;
      if (isAdmin && DEVICE_RE.test(dev)) {
        // Mirror the admin's own message to the admin's other devices (phone <-> PC). The sending device already has it.
        const other = await env.DB.prepare('SELECT 1 FROM devices WHERE username = ? AND id != ? AND last_seen > ? LIMIT 1').bind(me.username, dev, Date.now() - ACTIVE_DEVICE_MS).first();
        if (other) {
          await env.DB.batch([
            env.DB.prepare('INSERT OR IGNORE INTO echoes (id, conv, body, r2_key, created_at) VALUES (?, ?, ?, ?, ?)').bind(id, conv, body, r2Key, Date.now()),
            env.DB.prepare('INSERT OR IGNORE INTO acks (device, msg_id) VALUES (?, ?)').bind(dev, id),
          ]);
          echoed = true;
        }
      }
      const recipient = isAdmin ? conv : await getAdminName(env);
      if (echoed) ctx.waitUntil(ping(env, [me.username]));
      if (recipient) {
        ctx.waitUntil(Promise.all([ping(env, isRoom ? [recipient, ROOM] : [recipient]), pushTo(env, recipient, conv)]));
      }
    }
    return json({ ok: true });
  }

  if (path === '/api/messages' && method === 'GET') {
    let q;
    if (isAdmin) {
      const dev = request.headers.get('X-Device') || '';
      if (!DEVICE_RE.test(dev)) return err(400, 'device');
      await env.DB.prepare('INSERT INTO devices (id, username, last_seen) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET last_seen = excluded.last_seen, username = excluded.username WHERE devices.last_seen < excluded.last_seen - 3600000 OR devices.username != excluded.username') // at most one write per device per hour (ACTIVE_DEVICE_MS is 30 days)
        .bind(dev, me.username, Date.now()).run();
      // convs this device has no key for are skipped so they can't starve the queue
      const ex = (url.searchParams.get('exclude') || '').split(',').filter((c) => USER_RE.test(c)).slice(0, 50);
      const exSql = ex.length ? ` AND conv NOT IN (${ex.map(() => '?').join(',')})` : '';
      const exE = ex.length ? ` AND conv NOT IN (${ex.map(() => '?').join(',')})` : '';
      q = env.DB.prepare(`SELECT id, conv, body, r2_key, created_at, 0 AS echo FROM messages WHERE from_admin = 0 AND id NOT IN (SELECT msg_id FROM acks WHERE device = ?)${exSql}
        UNION ALL SELECT id, conv, body, r2_key, created_at, 1 AS echo FROM echoes WHERE id NOT IN (SELECT msg_id FROM acks WHERE device = ?)${exE}
        ORDER BY created_at ASC LIMIT 50`).bind(dev, ...ex, dev, ...ex);
    } else if (me.username === ROOM) {
      const dev = request.headers.get('X-Device') || '';
      if (!DEVICE_RE.test(dev)) return err(400, 'device');
      await env.DB.prepare('INSERT INTO devices (id, username, last_seen) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET last_seen = excluded.last_seen, username = excluded.username WHERE devices.last_seen < excluded.last_seen - 3600000 OR devices.username != excluded.username') // at most one write per device per hour (ACTIVE_DEVICE_MS is 30 days)
        .bind(dev, me.username, Date.now()).run();
      q = env.DB.prepare('SELECT id, conv, body, r2_key, created_at FROM messages WHERE conv = ? AND id NOT IN (SELECT msg_id FROM acks WHERE device = ?) ORDER BY created_at ASC LIMIT 50').bind(ROOM, dev);
    } else {
      q = env.DB.prepare('SELECT id, conv, body, r2_key, created_at FROM messages WHERE conv = ? AND from_admin = 1 ORDER BY created_at ASC LIMIT 50').bind(me.username);
    }
    const { results } = await q.all();
    return json({ messages: results.map((m) => ({ id: m.id, conv: m.conv, body: m.body, media: !!m.r2_key, createdAt: m.created_at, ...(m.echo ? { echo: true } : {}) })) });
  }

  if (path === '/api/ack' && method === 'POST') {
    const b = await request.json().catch(() => ({}));
    const ids = (Array.isArray(b.ids) ? b.ids : []).filter((i) => ID_RE.test(i)).slice(0, 100);
    if (!ids.length) return json({ ok: true });
    const marks = ids.map(() => '?').join(',');
    if (isAdmin || me.username === ROOM) {
      const dev = request.headers.get('X-Device') || '';
      if (!DEVICE_RE.test(dev)) return err(400, 'device');
      if (isAdmin) {
        const { results: ech } = await env.DB.prepare(`SELECT id FROM echoes WHERE id IN (${marks})`).bind(...ids).all();
        if (ech.length) {
          await env.DB.batch(ech.map((r) => env.DB.prepare('INSERT OR IGNORE INTO acks (device, msg_id) VALUES (?, ?)').bind(dev, r.id)));
          for (const r of ech) {
            const waitingE = await env.DB.prepare('SELECT 1 FROM devices d WHERE d.username = ? AND d.last_seen > ? AND NOT EXISTS (SELECT 1 FROM acks a WHERE a.device = d.id AND a.msg_id = ?) LIMIT 1')
              .bind(me.username, Date.now() - ACTIVE_DEVICE_MS, r.id).first();
            if (waitingE) continue;
            const e = await env.DB.prepare('SELECT r2_key FROM echoes WHERE id = ?').bind(r.id).first();
            const orig = await env.DB.prepare('SELECT 1 FROM messages WHERE id = ?').bind(r.id).first();
            if (e && e.r2_key && !orig) await env.MEDIA.delete(e.r2_key);
            await env.DB.batch([env.DB.prepare('DELETE FROM echoes WHERE id = ?').bind(r.id), ...(orig ? [] : [env.DB.prepare('DELETE FROM acks WHERE msg_id = ?').bind(r.id)])]);
          }
        }
      }
      const sel = isAdmin ? 'from_admin = 0' : 'conv = ?';
      const { results: rows } = await env.DB.prepare(`SELECT id, conv, from_admin, r2_key FROM messages WHERE id IN (${marks}) AND ${sel}`).bind(...ids, ...(isAdmin ? [] : [ROOM])).all();
      if (rows.length) await env.DB.batch(rows.map((r) => env.DB.prepare('INSERT OR IGNORE INTO acks (device, msg_id) VALUES (?, ?)').bind(dev, r.id)));
      const adminName = isAdmin ? me.username : await getAdminName(env);
      const now = Date.now();
      for (const r of rows) {
        // still waiting: an active admin device (for messages sent by users) or, in the guest room, an active guest device
        const waiting = await env.DB.prepare(`SELECT 1 FROM devices d WHERE NOT EXISTS (SELECT 1 FROM acks a WHERE a.device = d.id AND a.msg_id = ?)
          AND ((? = 0 AND d.username = ? AND d.last_seen > ?) OR (? = ? AND d.username = ? AND d.last_seen > ?)) LIMIT 1`)
          .bind(r.id, r.from_admin, adminName, now - ACTIVE_DEVICE_MS, r.conv, ROOM, ROOM, now - ROOM_ACTIVE_MS).first();
        if (waiting) continue;
        if (r.r2_key) await env.MEDIA.delete(r.r2_key);
        await env.DB.batch([env.DB.prepare('DELETE FROM messages WHERE id = ?').bind(r.id), env.DB.prepare('DELETE FROM acks WHERE msg_id = ?').bind(r.id)]);
      }
      return json({ ok: true });
    }
    const cond = isAdmin ? 'from_admin = 0' : 'from_admin = 1 AND conv = ?';
    const args = isAdmin ? ids : [...ids, me.username];
    const { results } = await env.DB.prepare(`SELECT id, r2_key FROM messages WHERE id IN (${marks}) AND ${cond}`).bind(...args).all();
    const { results: held } = await env.DB.prepare(`SELECT id FROM echoes WHERE id IN (${marks})`).bind(...ids).all();
    const heldIds = new Set(held.map((r) => r.id));
    const keys = results.filter((r) => !heldIds.has(r.id)).map((r) => r.r2_key).filter(Boolean);
    if (keys.length) await env.MEDIA.delete(keys);
    if (results.length) {
      const found = results.map((r) => r.id);
      await env.DB.prepare(`DELETE FROM messages WHERE id IN (${found.map(() => '?').join(',')})`).bind(...found).run();
    }
    return json({ ok: true });
  }

  // Sender retracts a not-yet-delivered message
  if (path.startsWith('/api/messages/') && method === 'DELETE') {
    const id = path.split('/').pop();
    if (!ID_RE.test(id)) return err(400, 'bad_input');
    const row = await env.DB.prepare('SELECT r2_key, conv, from_admin FROM messages WHERE id = ?').bind(id).first();
    if (row && ((isAdmin && row.from_admin === 1) || (!isAdmin && row.from_admin === 0 && row.conv === me.username))) {
      if (row.r2_key) await env.MEDIA.delete(row.r2_key);
      await env.DB.batch([env.DB.prepare('DELETE FROM messages WHERE id = ?').bind(id), env.DB.prepare('DELETE FROM echoes WHERE id = ?').bind(id)]);
    }
    return json({ ok: true });
  }

  // ----- media (always encrypted blobs: [ver(1)][iv(12)][ciphertext]) -----
  const mediaMatch = path.match(/^\/api\/(upload|media)\/([a-z0-9_.-]+)\/([A-Za-z0-9_-]+)$/);
  if (mediaMatch) {
    const [, kind, conv, id] = mediaMatch;
    if (!ID_RE.test(id) || !canAccessConv(me, conv)) return err(403, 'forbidden');
    const key = `${conv}/${id}.enc`;
    if (kind === 'upload' && method === 'PUT') {
      if (isAdmin && !(await convExists(env, conv))) return err(404, 'no_such_user');
      const declared = Number(request.headers.get('content-length') || 0);
      if (declared > MAX_UPLOAD) return err(413, 'too_large');
      const buf = await request.arrayBuffer();
      if (buf.byteLength > MAX_UPLOAD || buf.byteLength < 30) return err(413, 'too_large');
      await env.MEDIA.put(key, buf, { httpMetadata: { contentType: 'application/octet-stream' } });
      return json({ ok: true });
    }
    if (kind === 'media' && method === 'GET') {
      const obj = await env.MEDIA.get(key);
      if (!obj) return err(404, 'gone');
      return new Response(obj.body, { headers: { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' } });
    }
  }

  // ----- push + mute -----
  if (path === '/api/push/subscribe' && method === 'POST') {
    const b = await request.json().catch(() => ({}));
    const s = b.sub;
    if (!s || typeof s.endpoint !== 'string' || !s.endpoint.startsWith('https://')) return err(400, 'bad_input');
    await env.DB.prepare('INSERT INTO push_subs (endpoint, username, sub) VALUES (?, ?, ?) ON CONFLICT(endpoint) DO UPDATE SET username = excluded.username, sub = excluded.sub')
      .bind(s.endpoint, me.username, JSON.stringify(s)).run();
    return json({ ok: true });
  }
  if (path === '/api/push/unsubscribe' && method === 'POST') {
    const b = await request.json().catch(() => ({}));
    await env.DB.prepare('DELETE FROM push_subs WHERE endpoint = ? AND username = ?').bind(String(b.endpoint || ''), me.username).run();
    return json({ ok: true });
  }
  if (path === '/api/rtc/ice' && method === 'GET') return iceResponse(env, 14400);

  // ----- Firebase (optional, Android app) -----
  if (path === '/api/fcm/register' && method === 'POST') {
    const b = await request.json().catch(() => ({}));
    if (typeof b.token !== 'string' || b.token.length < 20 || b.token.length > 400 || !(await getFcm(env))) return err(400, 'bad_input');
    await env.DB.prepare('INSERT INTO fcm_tokens (token, username, created_at) VALUES (?, ?, ?) ON CONFLICT(token) DO UPDATE SET username = excluded.username').bind(b.token, me.username, Date.now()).run();
    return json({ ok: true });
  }
  if (path === '/api/fcm/unregister' && method === 'POST') {
    const b = await request.json().catch(() => ({}));
    await env.DB.prepare('DELETE FROM fcm_tokens WHERE token = ? AND username = ?').bind(String(b.token || ''), me.username).run();
    return json({ ok: true });
  }
  if (path === '/api/up/register' && method === 'POST') {
    const b = await request.json().catch(() => ({}));
    if (!okEndpoint(String(b.endpoint || ''))) return err(400, 'bad_input');
    await env.DB.prepare('INSERT INTO up_endpoints (endpoint, username, created_at) VALUES (?, ?, ?) ON CONFLICT(endpoint) DO UPDATE SET username = excluded.username').bind(b.endpoint, me.username, Date.now()).run();
    return json({ ok: true });
  }
  if (path === '/api/up/unregister' && method === 'POST') {
    const b = await request.json().catch(() => ({}));
    await env.DB.prepare('DELETE FROM up_endpoints WHERE endpoint = ? AND username = ?').bind(String(b.endpoint || ''), me.username).run();
    return json({ ok: true });
  }
  // Sends a real test push to this account's Android devices and reports what Firebase / the distributor answered.
  if (path === '/api/fcm/test' && method === 'POST') {
    const cfg = await getFcm(env);
    const { results: toks } = await env.DB.prepare('SELECT token FROM fcm_tokens WHERE username = ?').bind(me.username).all();
    const { results: eps } = await env.DB.prepare('SELECT endpoint FROM up_endpoints WHERE username = ?').bind(me.username).all();
    const out = [];
    for (const t of toks) { const r = await sendFcm(env, t.token, { kind: 'msg', conv: 'test' }); out.push({ via: 'firebase', status: r.status, detail: r.text }); }
    for (const e of eps) { const r = await upSend(e.endpoint, { kind: 'msg', conv: 'test' }); out.push({ via: 'unifiedpush', status: r.status, detail: r.text }); }
    return json({ configured: !!cfg, firebaseDevices: toks.length, upDevices: eps.length, results: out });
  }
  if (path === '/api/admin/fcm') {
    if (!isAdmin) return err(403, 'forbidden');
    if (method === 'GET') { const c = await getFcm(env); const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM fcm_tokens WHERE username = ?').bind(me.username).first(); return json({ configured: !!c, projectId: c ? c.client.projectId : null, devices: n ? n.n : 0 }); }
    if (method === 'DELETE') { await setFcm(env, null); return json({ ok: true }); }
    if (method === 'PUT') {
      const b = await request.json().catch(() => ({}));
      try { await setFcm(env, parseFcmInput(b)); } catch (e) { return json({ error: 'bad_fcm', detail: String(e.message || e) }, 400); }
      return json({ ok: true });
    }
  }

  // Diagnostics: sends a real push to this user's own subscriptions and reports what the push service answered.
  if (path === '/api/push/test' && method === 'POST') {
    const { results: subs } = await env.DB.prepare('SELECT COUNT(*) AS n FROM push_subs WHERE username = ?').bind(me.username).all();
    const delay = Math.min(60, Math.max(0, Number(new URL(request.url).searchParams.get('delay')) || 0));
    if (delay) { // lets you close the app first, then see whether the push wakes the phone
      ctx.waitUntil(new Promise((r) => setTimeout(r, delay * 1000)).then(() => pushAll(env, me.username, { respectMute: false })));
      return json({ subscriptions: subs[0].n, scheduled: delay });
    }
    const res = await pushAll(env, me.username, { respectMute: false });
    return json({ subscriptions: subs[0].n, results: res });
  }

  // Change own password: the client derives a new auth token; the server keeps only its hash.
  if (path === '/api/password' && method === 'POST') {
    const b = await request.json().catch(() => ({}));
    if (!/^[0-9a-f]{64}$/.test(b.authToken || '') || me.username === ROOM) return err(400, 'bad_input');
    await env.DB.batch([
      env.DB.prepare('UPDATE users SET verifier = ? WHERE username = ?').bind(await sha256hex(b.authToken), me.username),
      env.DB.prepare('UPDATE google_ids SET pw_set = 1 WHERE username = ?').bind(me.username),
    ]);
    return json({ ok: true });
  }

  if (path === '/api/mute' && method === 'POST') {
    const b = await request.json().catch(() => ({}));
    const conv = isAdmin ? String(b.conv || '*') : me.username;
    const until = mutedUntil(b.ms);
    if (until === 0) await env.DB.prepare('DELETE FROM mutes WHERE owner = ? AND conv = ?').bind(me.username, conv).run();
    else await env.DB.prepare('INSERT INTO mutes (owner, conv, until) VALUES (?, ?, ?) ON CONFLICT(owner, conv) DO UPDATE SET until = excluded.until').bind(me.username, conv, until).run();
    return json({ ok: true, until });
  }
  if (path === '/api/mutes' && method === 'GET') {
    const { results } = await env.DB.prepare('SELECT conv, until FROM mutes WHERE owner = ? AND until > ?').bind(me.username, Date.now()).all();
    return json({ mutes: results });
  }

  // ----- KLIPY proxy (keeps the API key off the client) -----
  const k = path.match(/^\/api\/klipy\/(gifs|stickers)\/(trending|search)$/);
  if (k && method === 'GET') {
    if (!env.KLIPY_KEY) return err(503, 'klipy_not_configured');
    const up = new URL(`https://api.klipy.com/api/v1/${encodeURIComponent(env.KLIPY_KEY)}/${k[1]}/${k[2]}`);
    const q = url.searchParams.get('q');
    if (q) up.searchParams.set('q', q.slice(0, 80));
    up.searchParams.set('page', String(Math.max(1, parseInt(url.searchParams.get('page') || '1', 10) || 1)));
    up.searchParams.set('per_page', String(Math.min(36, parseInt(url.searchParams.get('per_page') || '24', 10) || 24)));
    up.searchParams.set('customer_id', (await sha256hex(me.username)).slice(0, 32));
    const res = await fetch(up.toString(), { headers: { accept: 'application/json' } });
    return new Response(res.body, { status: res.status, headers: { 'content-type': 'application/json', 'cache-control': 'private, max-age=60' } });
  }

  return err(404, 'not_found');
}

// First request after a deploy: create the tables and (if no VAPID secret is set) generate Web Push keys, so "Deploy to Cloudflare" works with no manual steps.
let readyP = null, genVapid = null;
const b64uBuf = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
function ensureReady(env) {
  return (readyP ||= (async () => {
    await env.DB.batch(SCHEMA.map((q) => env.DB.prepare(q)));
    if (!env.VAPID_PRIVATE_JWK || !env.VAPID_PUBLIC || env.VAPID_PUBLIC.startsWith('REPLACE')) {
      const row = await env.DB.prepare("SELECT v FROM kv WHERE k = 'vapid'").first();
      if (row) genVapid = JSON.parse(row.v);
      else {
        const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
        const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
        genVapid = { VAPID_PUBLIC: b64uBuf(await crypto.subtle.exportKey('raw', kp.publicKey)), VAPID_PRIVATE_JWK: JSON.stringify({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d }) };
        await env.DB.prepare("INSERT OR IGNORE INTO kv (k, v) VALUES ('vapid', ?)").bind(JSON.stringify(genVapid)).run();
        const again = await env.DB.prepare("SELECT v FROM kv WHERE k = 'vapid'").first(); if (again) genVapid = JSON.parse(again.v);
      }
    }
  })().catch((e) => { readyP = null; throw e; }));
}
const withKeys = (env) => (genVapid ? Object.assign(Object.create(env), genVapid) : env);

// ICE servers for WebRTC calls / direct transfers: Cloudflare TURN (if configured) + free public STUN as fallback.
async function iceResponse(env, ttl, extra = {}) {
  const stun = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
  const out = (o) => new Response(JSON.stringify(o), { headers: { 'content-type': 'application/json', 'Cache-Control': 'no-store', ...extra } });
  if (!env.TURN_KEY_ID || !env.TURN_KEY_API_TOKEN) return out({ iceServers: stun, turn: false });
  try {
    const r = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(env.TURN_KEY_ID)}/credentials/generate-ice-servers`, {
      method: 'POST', headers: { Authorization: `Bearer ${env.TURN_KEY_API_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ ttl }),
    });
    if (!r.ok) throw new Error('turn ' + r.status);
    const d = await r.json();
    const list = Array.isArray(d.iceServers) ? d.iceServers : d.iceServers ? [d.iceServers] : [];
    if (!list.length) throw new Error('empty');
    return out({ iceServers: [...list, ...stun], turn: true });
  } catch { return out({ iceServers: stun, turn: false }); }
}

export default {
  async fetch(request, env0, ctx) {
    const url = new URL(request.url);
    let env = env0;
    if (url.pathname.startsWith('/api/')) { try { await ensureReady(env0); env = withKeys(env0); } catch (e) { return json({ error: 'init', detail: String(e && e.message || e) }, 500); } }
    if (url.pathname.startsWith('/api/')) {
      // The Android app is served from its own origin (https://localhost), so the API must allow cross-origin calls.
      // Auth is by header (never cookies), so '*' exposes nothing a page without the credentials could use.
      const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'content-type, x-user, x-auth, x-device', 'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS', 'Access-Control-Max-Age': '86400' };
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
      let res;
      try {
        res = await handleApi(request, env, ctx);
      } catch (e) {
        res = json({ error: 'server', detail: String(e && e.message || e) }, 500);
      }
      if (res.status === 101 || res.headers.get('Access-Control-Allow-Origin')) return res; // websocket upgrade / already has CORS
      res = new Response(res.body, res);
      for (const k in CORS) res.headers.set(k, CORS[k]);
      return res;
    }
    // Matrix push gateway: lets Matrix homeservers wake the Android app through Firebase (content never passes through here)
    if (url.pathname === '/_matrix/push/v1/notify' && request.method === 'POST') {
      await ensureReady(env0);
      const b = await request.json().catch(() => null);
      const n = b && b.notification;
      if (!n || !Array.isArray(n.devices)) return new Response(JSON.stringify({ rejected: [] }), { headers: { 'content-type': 'application/json' } });
      const hasFcm = !!(await getFcm(env));
      const rejected = [];
      for (const d of n.devices.slice(0, 10)) {
        if (typeof d.pushkey !== 'string') continue;
        const data = { kind: 'mx', room: String(n.room_id || '').slice(0, 128), call: n.type === 'm.call.invite' ? '1' : '' };
        if (d.app_id === 'app.intersect.messenger.up') { const r = await upSend(d.pushkey, data); if (r.gone) rejected.push(d.pushkey); continue; }
        if (d.app_id !== 'app.intersect.messenger' || !hasFcm) { rejected.push(d.pushkey); continue; }
        const r = await sendFcm(env, d.pushkey, data);
        if (r.gone) rejected.push(d.pushkey);
      }
      return new Response(JSON.stringify({ rejected }), { headers: { 'content-type': 'application/json' } });
    }
    return env.ASSETS.fetch(request);
  },

  // Safety net: undelivered messages are dropped after 30 days (R2 objects expire via lifecycle rule).
  async scheduled(_event, env0) {
    await ensureReady(env0); const env = withKeys(env0);
    // media is normally deleted on delivery; this sweeps anything left behind for more than a day
    try { let cursor; do { const l = await env.MEDIA.list({ cursor, limit: 500 }); const old = l.objects.filter((o) => Date.now() - new Date(o.uploaded).getTime() > 86400000).map((o) => o.key); if (old.length) await env.MEDIA.delete(old); cursor = l.truncated ? l.cursor : null; } while (cursor); } catch {}
    await env.DB.batch([
      env.DB.prepare('DELETE FROM messages WHERE created_at < ?').bind(Date.now() - 30 * 86400000),
      env.DB.prepare('DELETE FROM messages WHERE conv = ? AND created_at < ?').bind(ROOM, Date.now() - 7 * 86400000),
      env.DB.prepare('DELETE FROM echoes WHERE created_at < ?').bind(Date.now() - 7 * 86400000),
      env.DB.prepare('DELETE FROM acks WHERE msg_id NOT IN (SELECT id FROM messages UNION SELECT id FROM echoes)'),
      env.DB.prepare('DELETE FROM devices WHERE last_seen < ?').bind(Date.now() - 90 * 86400000),
    ]);
  },
};

// Realtime: clients keep a hibernating WebSocket open and get a 1-byte "n" ping when something is waiting.
// They then fetch /api/messages. Nothing sensitive ever travels over this socket.
export class Hub {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.state.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/connect') {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      const me = request.headers.get('X-User') || 'x', admin = request.headers.get('X-Role') === 'admin';
      const st = request.headers.get('X-Status');
      this.state.acceptWebSocket(server, [me, admin ? 'role:admin' : 'role:user', ...(st === 'invisible' ? ['inv'] : st === 'busy' ? ['busy'] : [])]);
      this.presence(me, admin, true, server);
      return new Response(null, { status: 101, webSocket: client });
    }
    if (url.pathname === '/notify') {
      const { to } = await request.json();
      for (const u of to || []) for (const ws of this.state.getWebSockets(u)) { try { ws.send('n'); } catch {} }
      return new Response('ok');
    }
    return new Response('not found', { status: 404 });
  }
  // Signaling relay for calls / direct file transfer. Payloads are opaque: the clients encrypt SDP + ICE with the chat key,
  // so this server only sees who talks to whom. A user can only reach the admin; the admin can reach any user.
  webSocketMessage(ws, msg) {
    if (typeof msg !== 'string' || msg.length > 24000 || msg[0] !== '{') return;
    let m; try { m = JSON.parse(msg); } catch { return; }
    const tags = this.state.getTags(ws), me = tags[0], isAdmin = tags.includes('role:admin');
    if (isAdmin && typeof m.to !== 'string') return;
    const conv = isAdmin ? m.to.toLowerCase() : me;
    const targets = isAdmin ? this.state.getWebSockets(conv) : this.state.getWebSockets('role:admin');   // calls still reach hidden (invisible) devices
    const seen = targets.filter((x) => !this.state.getTags(x).includes('inv'));
    const send = (sock, o) => { try { sock.send(JSON.stringify(o)); } catch {} };
    if (m.t === 'peek') return send(ws, { t: 'presence', conv, online: seen.length > 0, busy: seen.some((x) => this.state.getTags(x).includes('busy')) });
    if (m.t === 'sig' && typeof m.sid === 'string' && /^[A-Za-z0-9_-]{8,48}$/.test(m.sid) && typeof m.d === 'string') {
      const out = { t: 'sig', conv, sid: m.sid, d: m.d };
      for (const t of targets) send(t, out);
      // nobody is connected for an incoming call: wake the phone through Firebase
      if (m.ring === true && targets.length === 0) this.state.waitUntil((async () => { try { const to = isAdmin ? conv : await getAdminName(this.env); if (to) await pushDevices(this.env, to, { kind: 'call', conv: isAdmin ? me : conv }); } catch {} })());
      if (m.echo) for (const t of this.state.getWebSockets(me)) if (t !== ws) send(t, { ...out, echo: true }); // e.g. "answered on another device"
    }
  }
  // Tell the other side when someone comes online / goes offline (used to enable the call buttons).
  presence(me, admin, online, self) {
    const send = (sock, o) => { try { sock.send(JSON.stringify(o)); } catch {} };
    const vis = (l) => l.filter((x) => !this.state.getTags(x).includes('inv'));
    const tagsOf = self ? this.state.getTags(self) : [];
    const busy = tagsOf.includes('busy');
    if (!tagsOf.includes('inv')) {   // an invisible device never announces itself
      if (admin) { for (const u of this.state.getWebSockets('role:user')) if (u !== self) send(u, { t: 'presence', conv: this.state.getTags(u)[0], online, busy }); }
      else for (const a of this.state.getWebSockets('role:admin')) send(a, { t: 'presence', conv: me, online, busy });
    }
    if (online && self) {   // tell the connecting device who is around
      if (admin) return;
      const adm = vis(this.state.getWebSockets('role:admin'));
      send(self, { t: 'presence', conv: me, online: adm.length > 0, busy: adm.some((x) => this.state.getTags(x).includes('busy')) });
    }
  }
  gone(ws) {
    try {
      const tags = this.state.getTags(ws), me = tags[0], admin = tags.includes('role:admin');
      const stillVisible = this.state.getWebSockets(me).some((x) => x !== ws && x.readyState === 1 && !this.state.getTags(x).includes('inv'));
      if (!tags.includes('inv') && !stillVisible) this.presence(me, admin, false, ws);
    } catch {}
    try { ws.close(); } catch {}
  }
  webSocketClose(ws) { this.gone(ws); }
  webSocketError(ws) { this.gone(ws); }
}
