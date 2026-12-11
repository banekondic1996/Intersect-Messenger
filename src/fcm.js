// Firebase Cloud Messaging (optional). The server owner sets the Worker secret FCM_SERVICE_ACCOUNT (a Firebase service account key) when deploying.
// The Worker signs a short-lived OAuth token with it and sends DATA-ONLY messages (never message content) through the FCM HTTP v1 API.
// The Android app is built with google-services.json, asks /api/config whether the server can push, and registers its token.
const enc = new TextEncoder();
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

// ---- config: the Firebase service account JSON is a Worker secret named FCM_SERVICE_ACCOUNT (set when deploying the server; no login or in-app setup) ----
let cache = { raw: null, v: null };
export async function getFcm(env) {
  const raw = env.FCM_SERVICE_ACCOUNT;
  if (!raw || typeof raw !== 'string') return null;
  if (cache.raw === raw) return cache.v;
  let v = null;
  try {
    const sa = JSON.parse(raw);
    if (typeof sa.client_email === 'string' && typeof sa.private_key === 'string' && sa.private_key.includes('BEGIN PRIVATE KEY') && sa.project_id) v = { sa: { client_email: sa.client_email, private_key: sa.private_key, token_uri: sa.token_uri || 'https://oauth2.googleapis.com/token' }, client: { projectId: String(sa.project_id) } };
  } catch {}
  cache = { raw, v };
  return v;
}

// ---- OAuth access token from the service account (JWT bearer, RS256) ----
async function accessToken(env, cfg) {
  const row = await env.DB.prepare("SELECT v FROM kv WHERE k = 'fcmtok'").first();
  if (row) { const t = JSON.parse(row.v); if (t.exp > Date.now() + 60000) return t.token; }
  const now = Math.floor(Date.now() / 1000);
  const head = b64u(enc.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const claims = b64u(enc.encode(JSON.stringify({ iss: cfg.sa.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging', aud: cfg.sa.token_uri, iat: now, exp: now + 3600 })));
  const pem = cfg.sa.private_key.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = b64u(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, enc.encode(`${head}.${claims}`)));
  const res = await fetch(cfg.sa.token_uri, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `grant_type=${encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer')}&assertion=${head}.${claims}.${sig}` });
  const j = await res.json().catch(() => ({}));
  if (!j.access_token) throw new Error('oauth: ' + (j.error_description || j.error || res.status));
  await env.DB.prepare("INSERT OR REPLACE INTO kv (k, v) VALUES ('fcmtok', ?)").bind(JSON.stringify({ token: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 })).run();
  return j.access_token;
}

// data: flat string map, e.g. { kind: 'msg', conv: 'alice' }. Returns { status, gone } (gone = token no longer valid).
export async function sendFcm(env, token, data) {
  const cfg = await getFcm(env);
  if (!cfg) return { status: 0, gone: false, text: 'not configured' };
  try {
    const res = await fetch(`https://fcm.googleapis.com/v1/projects/${cfg.client.projectId}/messages:send`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + (await accessToken(env, cfg)), 'content-type': 'application/json' },
      body: JSON.stringify({ message: { token, data, android: { priority: 'HIGH', ttl: '3600s' } } }),
    });
    const text = res.ok ? '' : (await res.text().catch(() => '')).slice(0, 300);
    if (!res.ok) console.log('fcm failed', res.status, text);
    return { status: res.status, gone: res.status === 404 || (res.status === 400 && /INVALID_ARGUMENT|UNREGISTERED/.test(text)), text };
  } catch (e) { console.log('fcm error', String(e && e.message || e)); return { status: 0, gone: false, text: String((e && e.message) || e) }; }
}

// All devices of one user (messages and call rings)
export async function fcmUser(env, username, data) {
  if (!(await getFcm(env))) return [];
  const { results } = await env.DB.prepare('SELECT token FROM fcm_tokens WHERE username = ?').bind(username).all();
  return Promise.all(results.map(async ({ token }) => {
    const r = await sendFcm(env, token, data);
    if (r.gone) await env.DB.prepare('DELETE FROM fcm_tokens WHERE token = ?').bind(token).run();
    return r;
  }));
}

// ---- UnifiedPush: a plain HTTPS POST to the endpoint URL the user's distributor (e.g. ntfy) gave the app. Content-free, like Firebase. ----
export function okEndpoint(u) {
  try {
    const x = new URL(u); const h = x.hostname;
    if (x.protocol !== 'https:' || u.length > 600 || x.username || x.password) return false;
    if (!h.includes('.') || /^[\d.]+$/.test(h) || h.startsWith('[') || /(^|\.)(localhost|local|internal|lan|home|corp)$/i.test(h)) return false;
    return true;
  } catch { return false; }
}
export async function upSend(endpoint, data) {
  if (!okEndpoint(endpoint)) return { status: 0, gone: true, text: 'bad endpoint' };
  try {
    const res = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json', ttl: '3600', urgency: 'high' }, body: JSON.stringify(data) });
    return { status: res.status, gone: res.status === 404 || res.status === 410, text: res.ok ? '' : (await res.text().catch(() => '')).slice(0, 200) };
  } catch (e) { return { status: 0, gone: false, text: String((e && e.message) || e) }; }
}
export async function upUser(env, username, data) {
  const { results } = await env.DB.prepare('SELECT endpoint FROM up_endpoints WHERE username = ?').bind(username).all();
  return Promise.all(results.map(async ({ endpoint }) => {
    const r = await upSend(endpoint, data);
    if (r.gone) await env.DB.prepare('DELETE FROM up_endpoints WHERE endpoint = ?').bind(endpoint).run();
    return r;
  }));
}
// every push channel of one user
export async function pushDevices(env, username, data) {
  const a = await fcmUser(env, username, data).catch(() => []);
  const b = await upUser(env, username, data).catch(() => []);
  return [...a, ...b];
}
