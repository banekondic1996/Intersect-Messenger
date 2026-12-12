// Thin API client. Credentials: X-User + X-Auth (derived token, never the password).
let creds = null;
// Server origin. Empty on the website (same origin). In the Android app the user types the server address.
let base = '';
try { base = localStorage.getItem('intersect_base') || ''; } catch {}
export const setBase = (b) => { base = String(b || '').replace(/\/+$/, ''); try { if (base) localStorage.setItem('intersect_base', base); else localStorage.removeItem('intersect_base'); } catch {} };
export const getBase = () => base;
let deviceId = '';
export const setCreds = (c) => { creds = c; };
export const getCreds = () => creds;
export const setDevice = (d) => { deviceId = d; };

export const config = () => fetch(base + '/api/config', { cache: 'no-store' }).then((r) => r.json()).catch(() => ({}));
export const googleLogin = async (credential) => {
  const r = await fetch(base + '/api/auth/google', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ credential }) }).catch(() => null);
  if (!r) throw new ApiError(0, 'offline');
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new ApiError(r.status, d.error);
  return d;
};
// true when authToken is the right password-derived token for this user (used when a Google session has to unlock chats)
export const checkPassword = (username, authToken) => fetch(base + '/api/me', { headers: { 'X-User': username, 'X-Auth': authToken }, cache: 'no-store' }).then((r) => r.ok).catch(() => false);

export class ApiError extends Error {
  constructor(status, code) { super(code || String(status)); this.status = status; this.code = code; }
}

function headers(extra = {}) {
  return creds ? { 'X-User': creds.username, 'X-Auth': creds.authToken, 'X-Device': deviceId, ...extra } : extra;
}

async function call(method, path, body, opts = {}) {
  let res;
  try {
    res = await fetch(base + path, {
      method,
      headers: headers(body && !(body instanceof Blob) ? { 'content-type': 'application/json' } : {}),
      body: body === undefined ? undefined : body instanceof Blob ? body : JSON.stringify(body),
      cache: 'no-store',
      signal: (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) ? AbortSignal.timeout(opts.raw ? 120000 : 30000) : undefined, // a stalled request must never block the queue
      ...opts,
    });
  } catch {
    throw new ApiError(0, 'offline');
  }
  if (opts.raw) return res;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new ApiError(res.status, data.error), { wait: data.wait });
  return data;
}

export const api = {
  me: () => call('GET', '/api/me'),
  setup: (b) => call('POST', '/api/setup', b),
  saveProfile: (b) => call('POST', '/api/profile', b),
  listUsers: () => call('GET', '/api/admin/users'),
  createUser: (b) => call('POST', '/api/admin/users', b),
  resetUser: (b) => call('PUT', '/api/admin/users', b),
  deleteUser: (u) => call('DELETE', `/api/admin/users/${encodeURIComponent(u)}`),
  send: (b) => call('POST', '/api/messages', b),
  inbox: (exclude = []) => call('GET', '/api/messages' + (exclude.length ? `?exclude=${exclude.join(',')}` : '')),
  verifyUser: (b) => call('POST', '/api/admin/verify', b),
  deleteDevice: () => call('DELETE', '/api/device'),
  changePassword: (authToken) => call('POST', '/api/password', { authToken }),
  fcmRegister: (token) => call('POST', '/api/fcm/register', { token }),
  fcmUnregister: (token) => call('POST', '/api/fcm/unregister', { token }),
  upRegister: (endpoint) => call('POST', '/api/up/register', { endpoint }),
  upUnregister: (endpoint) => call('POST', '/api/up/unregister', { endpoint }),
  pushTest: () => call('POST', '/api/fcm/test', {}),
  adminFcm: () => call('GET', '/api/admin/fcm'),
  setAdminFcm: (b) => call('PUT', '/api/admin/fcm', b),
  delAdminFcm: () => call('DELETE', '/api/admin/fcm'),
  pushTest: (delay = 0) => call('POST', '/api/push/test' + (delay ? `?delay=${delay}` : '')),
  rtcIce: () => call('GET', '/api/rtc/ice'),
  rtcIcePublic: () => fetch(base + '/api/rtc/ice-public', { cache: 'no-store' }).then((r) => { if (!r.ok) throw new Error('ice'); return r.json(); }),
  ack: (ids) => call('POST', '/api/ack', { ids }),
  retract: (id) => call('DELETE', `/api/messages/${id}`),
  subscribe: (sub) => call('POST', '/api/push/subscribe', { sub }),
  unsubscribe: (endpoint) => call('POST', '/api/push/unsubscribe', { endpoint }),
  mute: (conv, ms) => call('POST', '/api/mute', { conv, ms }),
  mutes: () => call('GET', '/api/mutes'),
  klipy: (type, action, params) => (getCreds()
    ? call('GET', `/api/klipy/${type}/${action}?${new URLSearchParams(params)}`)
    : fetch(base + `/api/klipy-public/${type}/${action}?${new URLSearchParams(params)}`).then(async (r) => { const d = await r.json().catch(() => ({})); if (!r.ok) { const e = new Error(d.error || 'klipy'); e.code = d.error; e.status = r.status; throw e; } return d; })),
  download: async (conv, id) => {
    const res = await call('GET', `/api/media/${conv}/${id}`, undefined, { raw: true });
    if (!res.ok) throw new ApiError(res.status, 'gone');
    return res.arrayBuffer();
  },
  // XHR so we get upload progress
  upload(conv, id, blob, onProgress) {
    return new Promise((resolve, reject) => {
      const x = new XMLHttpRequest();
      x.open('PUT', base + `/api/upload/${conv}/${id}`);
      const h = headers();
      for (const k in h) x.setRequestHeader(k, h[k]);
      x.upload.onprogress = (e) => e.lengthComputable && onProgress && onProgress(e.loaded / e.total);
      x.onload = () => (x.status < 300 ? resolve() : reject(new ApiError(x.status, 'upload')));
      x.onerror = () => reject(new ApiError(0, 'offline'));
      x.send(blob);
    });
  },
  wsUrl() {
    const o = base ? new URL(base) : location;
    const p = o.protocol === 'https:' ? 'wss' : 'ws';
    return `${p}://${o.host}/api/ws?u=${encodeURIComponent(creds.username)}&a=${creds.authToken}&st=${encodeURIComponent(api.statusHint || 'auto')}`;
  },
};
