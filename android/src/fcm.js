// Firebase Cloud Messaging (optional). The owner pastes a Firebase service account key when creating the server.
// The Worker signs a short-lived OAuth token with it and sends DATA-ONLY messages (never message content) through the FCM HTTP v1 API.
// The Android app gets the public client config from /api/config and registers its token.
const enc = new TextEncoder();
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

// ---- config (kept in D1 table kv, key "fcm") ----
export function parseFcmInput(b) {
  const sa = typeof b.serviceAccount === 'string' ? JSON.parse(b.serviceAccount) : b.serviceAccount;
  const c = b.client || {};
  if (!sa || typeof sa.client_email !== 'string' || typeof sa.private_key !== 'string' || !sa.private_key.includes('BEGIN PRIVATE KEY')) throw new Error('The service account key is not valid (needs client_email and private_key).');
  const projectId = String(c.projectId || sa.project_id || '');
  const appId = String(c.appId || ''), apiKey = String(c.apiKey || ''), senderId = String(c.senderId || '');
  if (!/^[a-z0-9-]{4,}$/i.test(projectId) || !/^1:\d+:android:[0-9a-f]+$/.test(appId) || !/^[\w-]{20,}$/.test(apiKey) || !/^\d{6,}$/.test(senderId)) throw new Error('The Firebase app settings are not valid (project id, app id, API key, sender id).');
  return { sa: { client_email: sa.client_email, private_key: sa.private_key, token_uri: sa.token_uri || 'https://oauth2.googleapis.com/token' }, client: { projectId, appId, apiKey, senderId } };
}
let cache = { at: 0, v: null };
export async function getFcm(env) {
  if (Date.now() - cache.at < 30000) return cache.v;
  const r = await env.DB.prepare("SELECT v FROM kv WHERE k = 'fcm'").first();
  cache = { at: Date.now(), v: r ? JSON.parse(r.v) : null };
  return cache.v;
}
export async function setFcm(env, cfg) {
  if (cfg) await env.DB.prepare("INSERT OR REPLACE INTO kv (k, v) VALUES ('fcm', ?)").bind(JSON.stringify(cfg)).run();
  else { await env.DB.prepare("DELETE FROM kv WHERE k = 'fcm'").run(); await env.DB.prepare("DELETE FROM kv WHERE k = 'fcmtok'").run(); }
  cache = { at: 0, v: null };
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
