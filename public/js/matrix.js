// Minimal Matrix client (Client-Server API over fetch). Used by normal users to chat with people other than the owner.
// Nothing here touches the Intersect server: the browser talks straight to the user's own Matrix homeserver.
// Rooms are plain (unencrypted) Matrix rooms. Privacy comes from an optional per-chat password: when set, the app
// encrypts every message with AES-GCM before it is handed to Matrix (see app.js), so the homeserver only sees ciphertext.

const FILTER = JSON.stringify({
  room: {
    timeline: { limit: 40, types: ['m.room.message', 'm.room.encrypted', 'org.intersect.ctrl', 'org.matrix.msc3381.poll.start', 'org.matrix.msc3381.poll.response', 'm.poll.start', 'm.poll.response'] },
    state: { lazy_load_members: true, types: ['m.room.member'] },
    ephemeral: { types: ['m.typing', 'm.receipt'] }, account_data: { types: [] },
  },
  presence: { types: [] }, account_data: { types: [] },
});

export class MxError extends Error { constructor(status, code, msg) { super(msg || code || 'matrix'); this.status = status; this.code = code; } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function createMatrix({ load, save }) {
  let st = null;            // { hs, userId, token, since }
  let running = false, abort = null;
  const enc = encodeURIComponent;

  const url = (path) => st.hs + path;
  // background lookups (avatars, member lists, downloads) run a few at a time, so a big room list can't exhaust the browser
  // (ERR_INSUFFICIENT_RESOURCES) or block the requests you wait for, like Chat details
  let active = 0; const waiting = [];
  let held = false;
  const pump = () => { while (waiting.length && active < 2 && !held) waiting.shift()(); };
  const hold = (v) => { held = !!v; if (!held) pump(); };   // something the user waits for (Chat details) pauses the background lookups
  const low = async (fn) => {
    while (active >= 2 || held) await new Promise((r) => waiting.push(r));
    active++;
    try { return await fn(); } finally { active--; pump(); }
  };
  const req = (method, path, body, opts = {}) => req0(method, path, body, opts);
  async function req0(method, path, body, { auth = true, raw = false, hs, signal, headers = {} } = {}) {
    const base = hs || (st && st.hs);
    if (auth && !st) throw new MxError(401, 'M_MISSING_TOKEN', 'not logged in'); // never send a request without a token (e.g. right after logout)
    let res;
    try {
      res = await fetch(base + path, {
        method, signal,
        headers: { ...(auth && st ? { Authorization: 'Bearer ' + st.token } : {}), ...(body && !(body instanceof Blob) ? { 'content-type': 'application/json' } : {}), ...headers },
        body: body === undefined ? undefined : body instanceof Blob ? body : JSON.stringify(body),
      });
    } catch (e) { if (e && e.name === 'AbortError') throw e; throw new MxError(0, 'offline'); }
    if (raw) return res;
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new MxError(res.status, data.errcode, data.error), { data });
    return data;
  }

  // "@alice:example.org" / "example.org" -> client API base URL (via .well-known, falling back to https://domain)
  async function discover(domain) {
    const explicit = /^https?:\/\//i.test(String(domain || '').trim()) ? String(domain).trim().replace(/\/+$/, '') : null; // self-hosted / testing: full URL
    if (explicit) return explicit;
    domain = String(domain || '').trim().replace(/\/+$/, '').toLowerCase();
    if (!domain) domain = 'matrix.org';
    if (domain === 'matrix.org') return 'https://matrix-client.matrix.org'; // well-known lookup is not needed (and matrix.org itself serves no client API)
    try {
      const r = await fetch(`https://${domain}/.well-known/matrix/client`);
      if (r.ok) { const j = await r.json(); const b = j && j['m.homeserver'] && j['m.homeserver'].base_url; if (b) return b.replace(/\/+$/, ''); }
    } catch {}
    return `https://${domain}`;
  }

  async function init() { st = (await load()) || null; return st; }
  const account = () => st && { userId: st.userId, hs: st.hs };

  async function login(userInput, password, hsInput) {
    let user = String(userInput || '').trim(), domain = String(hsInput || '').trim();
    const m = /^@?([^:]+):(.+)$/.exec(user);
    if (m) { user = m[1]; if (!domain) domain = m[2]; }
    user = user.replace(/^@/, '').toLowerCase();
    const hs = await discover(domain);
    let r;
    try { r = await req('POST', '/_matrix/client/v3/login', { type: 'm.login.password', identifier: { type: 'm.id.user', user }, password, initial_device_display_name: 'Intersect' }, { auth: false, hs }); } catch (e) { e.hs = hs.replace(/^https?:\/\//, ''); throw e; }
    st = { hs: (r.well_known && r.well_known['m.homeserver'] && r.well_known['m.homeserver'].base_url || hs).replace(/\/+$/, ''), userId: r.user_id, token: r.access_token, since: null };
    await save(st);
    return account();
  }
  // Single sign-on (Google etc. on the homeserver's own page): returns the page to open, then loginToken() finishes it
  // Matrix push: the homeserver tells our gateway (the Intersect server) about new events, which wakes the phone through Firebase
  const setPusher = (pushkey, url, appId = 'app.intersect.messenger') => req('POST', '/_matrix/client/v3/pushers/set', { kind: 'http', app_id: appId, app_display_name: 'Intersect Messenger', device_display_name: 'Android', pushkey, lang: 'en', data: { url, format: 'event_id_only' }, append: false });
  const removePusher = (pushkey, appId) => req('POST', '/_matrix/client/v3/pushers/set', { kind: null, app_id: appId, pushkey });
  const pollInfo = () => (st ? { hs: st.hs, token: st.token } : null);
  async function ssoStart(hsInput, redirect) {
    const hs = await discover(String(hsInput || '').trim());
    const flows = await req('GET', '/_matrix/client/v3/login', undefined, { auth: false, hs });
    if (!(flows.flows || []).some((f) => f.type === 'm.login.sso')) throw new MxError(0, 'nosso', 'This homeserver does not offer single sign-on.');
    return { hs, url: `${hs}/_matrix/client/v3/login/sso/redirect?redirectUrl=${encodeURIComponent(redirect)}` };
  }
  async function loginToken(hs, token) {
    const r = await req('POST', '/_matrix/client/v3/login', { type: 'm.login.token', token, initial_device_display_name: 'Intersect' }, { auth: false, hs });
    st = { hs: (r.well_known && r.well_known['m.homeserver'] && r.well_known['m.homeserver'].base_url || hs).replace(/\/+$/, ''), userId: r.user_id, token: r.access_token, since: null };
    await save(st);
    return account();
  }
  async function logout() {
    stop();
    if (st) { try { await req('POST', '/_matrix/client/v3/logout', {}); } catch {} }
    st = null; await save(null);
  }

  // ---- rooms
  const createDm = (userId) => req('POST', '/_matrix/client/v3/createRoom', { is_direct: true, invite: [userId], preset: 'trusted_private_chat', visibility: 'private' }).then((r) => r.room_id);
  const join = (roomId, via = []) => { const servers = [...new Set([...via, roomId.split(':').slice(1).join(':')].filter(Boolean))]; return req('POST', `/_matrix/client/v3/join/${enc(roomId)}${servers.length ? '?' + servers.map((s) => 'server_name=' + encodeURIComponent(s)).join('&') : ''}`, {}); };
  const leave = (roomId) => req('POST', `/_matrix/client/v3/rooms/${enc(roomId)}/leave`, {}).then(() => req('POST', `/_matrix/client/v3/rooms/${enc(roomId)}/forget`, {}).catch(() => {}));
  const members = (roomId) => low(() => req('GET', `/_matrix/client/v3/rooms/${enc(roomId)}/joined_members`)).then((r) => r.joined || {});
  const roomAvatar = (roomId) => low(() => req('GET', `/_matrix/client/v3/rooms/${enc(roomId)}/state/m.room.avatar`)).then((r) => r && r.url).catch(() => null);
  const profile = (userId) => req('GET', `/_matrix/client/v3/profile/${enc(userId)}`, undefined, { auth: false }).catch(() => ({}));
  // joinRule 'invite' (private_chat) or 'public' (anyone who knows the address / id can join; not listed in the directory)
  const createRoom = (name, joinRule = 'invite', alias) => req('POST', '/_matrix/client/v3/createRoom', { name, preset: joinRule === 'public' ? 'public_chat' : 'private_chat', visibility: 'private', ...(alias ? { room_alias_name: alias } : {}) }).then((r) => r.room_id);
  const createStories = (name, invite) => req('POST', '/_matrix/client/v3/createRoom', { name, topic: 'Intersect Messenger stories', preset: 'private_chat', visibility: 'private', invite }).then((r) => r.room_id);
  const history = (roomId, limit = 40) => req('GET', `/_matrix/client/v3/rooms/${enc(roomId)}/messages?dir=b&limit=${limit}`).then((r) => r.chunk || []);
  const getData = (type) => req('GET', `/_matrix/client/v3/user/${enc(st.userId)}/account_data/${enc(type)}`).catch((e) => (e && e.status === 404 ? null : Promise.reject(e)));
  const putData = (type, content) => req('PUT', `/_matrix/client/v3/user/${enc(st.userId)}/account_data/${enc(type)}`, content);
  const historyPage = (roomId, from, limit = 40) => req('GET', `/_matrix/client/v3/rooms/${enc(roomId)}/messages?dir=b&limit=${limit}${from ? '&from=' + enc(from) : ''}&filter=${enc(JSON.stringify({ lazy_load_members: true }))}`);
  // the create event (its sender is the room's creator; rooms of version 12 and later give the creator top power without listing them)
  const createEvent = async (roomId) => {
    const c = await state(roomId, 'm.room.create'); const out = { ...c };
    if (/^!/.test(roomId) && !/:/.test(roomId)) { try { const ev = await req('GET', `/_matrix/client/v3/rooms/${enc(roomId)}/event/${enc('$' + roomId.slice(1))}`); out.sender = ev.sender; } catch {} }
    else if (!out.creator) { try { const j = await req('GET', `/_matrix/client/v3/rooms/${enc(roomId)}/messages?dir=f&limit=1&filter=${enc(JSON.stringify({ types: ['m.room.create'] }))}`); const ev = (j.chunk || [])[0]; if (ev) out.sender = ev.sender; } catch {} }
    return out;
  };
  const redact = (roomId, eventId) => req('PUT', `/_matrix/client/v3/rooms/${enc(roomId)}/redact/${enc(eventId)}/${enc('r' + Date.now() + Math.random().toString(36).slice(2, 8))}`, {});
  const invite = (roomId, userId) => req('POST', `/_matrix/client/v3/rooms/${enc(roomId)}/invite`, { user_id: userId });
  // ---- room details: state, members, moderation, reports
  const state = (roomId, type, key = '') => req('GET', `/_matrix/client/v3/rooms/${enc(roomId)}/state/${enc(type)}/${enc(key)}`).catch((e) => (e && e.status === 404 ? {} : Promise.reject(e)));
  const putState = (roomId, type, content, key = '') => req('PUT', `/_matrix/client/v3/rooms/${enc(roomId)}/state/${enc(type)}/${enc(key)}`, content);
  const roomMembers = (roomId) => req('GET', `/_matrix/client/v3/rooms/${enc(roomId)}/members`).then((r) => (r.chunk || []).map((e) => ({ id: e.state_key, membership: (e.content || {}).membership, name: (e.content || {}).displayname || '', avatar: (e.content || {}).avatar_url || '', reason: (e.content || {}).reason || '' })));
  const kick = (roomId, userId, reason) => req('POST', `/_matrix/client/v3/rooms/${enc(roomId)}/kick`, { user_id: userId, ...(reason ? { reason } : {}) });
  const ban = (roomId, userId, reason) => req('POST', `/_matrix/client/v3/rooms/${enc(roomId)}/ban`, { user_id: userId, ...(reason ? { reason } : {}) });
  const unban = (roomId, userId) => req('POST', `/_matrix/client/v3/rooms/${enc(roomId)}/unban`, { user_id: userId });
  async function setPower(roomId, userId, level) {
    const pl = await state(roomId, 'm.room.power_levels');
    const users = { ...(pl.users || {}) };
    if (level === (pl.users_default || 0)) delete users[userId]; else users[userId] = level;
    return putState(roomId, 'm.room.power_levels', { ...pl, users });
  }
  // Matrix report API: a user (spec 1.14), falling back to the room report (1.13) and finally to a message report
  async function report(roomId, userId, reason, eventId) {
    const body = { reason: String(reason || '').slice(0, 500) };
    if (eventId) return req('POST', `/_matrix/client/v3/rooms/${enc(roomId)}/report/${enc(eventId)}`, { ...body, score: -100 });
    try { return await req('POST', `/_matrix/client/v3/users/${enc(userId)}/report`, body); }
    catch (e) { if (e.status !== 404 && e.status !== 405 && e.errcode !== 'M_UNRECOGNIZED') throw e; }
    return req('POST', `/_matrix/client/v3/rooms/${enc(roomId)}/report`, { reason: (userId ? userId + ': ' : '') + body.reason });
  }
  const searchUsers = (term) => req('POST', '/_matrix/client/v3/user_directory/search', { search_term: term, limit: 25 }).then((r) => r.results || []);
  const searchRooms = (term) => req('POST', '/_matrix/client/v3/publicRooms', { filter: { generic_search_term: term }, limit: 25 }).then((r) => r.chunk || []);
  const poke = () => { try { abort && abort.abort(); } catch {} }; // ends the waiting sync request so the next one starts right away
  const whoami = () => req('GET', '/_matrix/client/v3/account/whoami');
  const devices = () => req('GET', '/_matrix/client/v3/devices').then((r) => r.devices || []);
  async function deleteDevice(id, password) { // needs "user-interactive auth": first call returns a session, second proves the password
    try { await req('DELETE', `/_matrix/client/v3/devices/${enc(id)}`, {}); return; } catch (e) {
      if (e.status !== 401 || !e.data || !e.data.session) throw e;
      const user = st.userId.replace(/^@/, '').split(':')[0];
      await req('DELETE', `/_matrix/client/v3/devices/${enc(id)}`, { auth: { type: 'm.login.password', identifier: { type: 'm.id.user', user }, password, session: e.data.session } });
    }
  }
  const myProfile = () => req('GET', `/_matrix/client/v3/profile/${enc(st.userId)}`);
  const setDisplayName = (name) => req('PUT', `/_matrix/client/v3/profile/${enc(st.userId)}/displayname`, { displayname: name });
  const typing = (roomId, on) => req('PUT', `/_matrix/client/v3/rooms/${enc(roomId)}/typing/${enc(st.userId)}`, on ? { typing: true, timeout: 6000 } : { typing: false });
  const receipt = (roomId, eventId, priv) => req('POST', `/_matrix/client/v3/rooms/${enc(roomId)}/receipt/${priv ? 'm.read.private' : 'm.read'}/${enc(eventId)}`, {});
  const ignored = () => req('GET', `/_matrix/client/v3/user/${enc(st.userId)}/account_data/m.ignored_user_list`).then((r) => Object.keys(r.ignored_users || {})).catch((e) => (e && e.status === 404 ? [] : Promise.reject(e)));
  const setIgnored = (list) => req('PUT', `/_matrix/client/v3/user/${enc(st.userId)}/account_data/m.ignored_user_list`, { ignored_users: Object.fromEntries(list.map((u) => [u, {}])) });
  // your display name inside one room only (leaves the global profile untouched)
  const setRoomName = async (roomId, name) => {
    const path = `/_matrix/client/v3/rooms/${enc(roomId)}/state/m.room.member/${enc(st.userId)}`;
    const cur = await req('GET', path).catch(() => ({}));
    return req('PUT', path, { ...cur, membership: 'join', displayname: name });
  };
  const setAvatar = (mxc) => req('PUT', `/_matrix/client/v3/profile/${enc(st.userId)}/avatar_url`, { avatar_url: mxc });
  const presence = (userId) => req('GET', `/_matrix/client/v3/presence/${enc(userId)}/status`);
  const setPresence = (p) => req('PUT', `/_matrix/client/v3/presence/${enc(st.userId)}/status`, { presence: p });
  const send = (roomId, type, content, txn) => req('PUT', `/_matrix/client/v3/rooms/${enc(roomId)}/send/${enc(type)}/${enc(txn)}`, content).then((r) => r.event_id);

  // ---- media
  async function upload(blob, name, mime) {
    const r = await req('POST', `/_matrix/media/v3/upload?filename=${enc(name || 'file')}`, blob, { headers: { 'content-type': mime || 'application/octet-stream' } });
    return r.content_uri;
  }
  async function download(mxc) {
    const m = /^mxc:\/\/([^/]+)\/(.+)$/.exec(mxc || '');
    if (!m) throw new MxError(400, 'M_BAD', 'bad mxc');
    for (const p of [`/_matrix/client/v1/media/download/${enc(m[1])}/${enc(m[2])}`, `/_matrix/media/v3/download/${enc(m[1])}/${enc(m[2])}`]) {
      const res = await low(() => req('GET', p, undefined, { raw: true }));
      if (res.ok) return res.arrayBuffer();
      const e = await res.clone().json().catch(() => ({}));
      if (e.errcode === 'M_NOT_FOUND') break; // the file is really gone: no point in asking the old endpoint too
    }
    throw new MxError(404, 'M_NOT_FOUND', 'gone');
  }

  // ---- sync loop
  async function start(onSync, onState) {
    if (running || !st) return;
    running = true;
    let backoff = 2000;
    while (running && st) {
      abort = new AbortController();
      try {
        const q = `/_matrix/client/v3/sync?filter=${enc(FILTER)}&timeout=${st.since ? 25000 : 0}${st.since ? '&since=' + enc(st.since) : ''}`;
        const r = await req('GET', q, undefined, { signal: abort.signal });
        await onSync(r, !st.since);
        st.since = r.next_batch; await save(st);
        backoff = 2000; onState && onState('ok');
      } catch (e) {
        if (!running) break;
        if (e && e.name === 'AbortError') continue;
        if (e.status === 401) { running = false; onState && onState('auth'); break; }
        onState && onState('offline');
        await sleep(backoff); backoff = Math.min(30000, backoff * 1.7);
      }
    }
    running = false;
  }
  function stop() { running = false; try { abort && abort.abort(); } catch {} }

  return { historyPage, createEvent, stateLow: (roomId, type) => low(() => state(roomId, type)), profileLow: (u) => low(() => profile(u)), hold, getData, putData, history, createStories, redact, init, account, login, searchUsers, searchRooms, poke, setPusher, removePusher, pollInfo, state, putState, roomMembers, kick, ban, unban, setPower, report, ssoStart, loginToken, logout, discover, createDm, join, leave, members, roomAvatar, profile, myProfile, setDisplayName, typing, receipt, ignored, setIgnored, setPresence, presence, setRoomName, setAvatar, createRoom, invite, whoami, devices, deleteDevice, send, upload, download, start, stop, isRunning: () => running };
}
