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
  async function req(method, path, body, { auth = true, raw = false, hs, signal, headers = {} } = {}) {
    const base = hs || (st && st.hs);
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
  const members = (roomId) => req('GET', `/_matrix/client/v3/rooms/${enc(roomId)}/joined_members`).then((r) => r.joined || {});
  const roomAvatar = (roomId) => req('GET', `/_matrix/client/v3/rooms/${enc(roomId)}/state/m.room.avatar`).then((r) => r && r.url).catch(() => null);
  const profile = (userId) => req('GET', `/_matrix/client/v3/profile/${enc(userId)}`, undefined, { auth: false }).catch(() => ({}));
  // joinRule 'invite' (private_chat) or 'public' (anyone who knows the address / id can join; not listed in the directory)
  const createRoom = (name, joinRule = 'invite', alias) => req('POST', '/_matrix/client/v3/createRoom', { name, preset: joinRule === 'public' ? 'public_chat' : 'private_chat', visibility: 'private', ...(alias ? { room_alias_name: alias } : {}) }).then((r) => r.room_id);
  const invite = (roomId, userId) => req('POST', `/_matrix/client/v3/rooms/${enc(roomId)}/invite`, { user_id: userId });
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
      const res = await req('GET', p, undefined, { raw: true });
      if (res.ok) return res.arrayBuffer();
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

  return { init, account, login, setPusher, removePusher, pollInfo, ssoStart, loginToken, logout, discover, createDm, join, leave, members, roomAvatar, profile, myProfile, setDisplayName, typing, receipt, ignored, setIgnored, setPresence, presence, setRoomName, setAvatar, createRoom, invite, whoami, devices, deleteDevice, send, upload, download, start, stop, isRunning: () => running };
}
