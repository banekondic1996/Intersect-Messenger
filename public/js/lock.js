// Screen lock: a PIN (4-10 digits) protects the app. While locked, every chat password key is encrypted with a key derived from the
// PIN (PBKDF2, 250k rounds) and removed from storage; they come back only after the right PIN is entered.
import * as db from './db.js';
import { exportKeyB64, importKeyB64 } from './crypto.js';
const te = new TextEncoder(), td = new TextDecoder();
const b64 = (u) => btoa(String.fromCharCode(...u));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
async function derive(pin, salt) {
  const base = await crypto.subtle.importKey('raw', te.encode(pin), 'PBKDF2', false, ['deriveBits']);
  const bits = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 250000 }, base, 512));
  const key = await crypto.subtle.importKey('raw', bits.slice(32), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  return { ver: bits.slice(0, 32), key };
}
const same = (a, b) => { let d = a.length ^ b.length; for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i]; return d === 0; };
export const getCfg = () => db.kvGet('lockcfg');
export async function setPin(pin) {
  const salt = crypto.getRandomValues(new Uint8Array(16)), d = await derive(pin, salt);
  await db.kvSet('lockcfg', { s: b64(salt), v: b64(d.ver) });
  return d.key;
}
export async function checkPin(pin) {
  const cfg = await getCfg(); if (!cfg) return null;
  const d = await derive(pin, unb64(cfg.s));
  return same(d.ver, unb64(cfg.v)) ? d.key : null;
}
export async function clearPin() { await db.kvDel('lockcfg'); }
const enc = async (key, bytes) => { const iv = crypto.getRandomValues(new Uint8Array(12)); return { i: b64(iv), c: await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes) }; };
const dec = (key, rec) => crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(rec.i) }, key, rec.c);
// Media stays sealed while the lock is on and is opened on demand; messages are opened again after unlocking.
export function enableBlobReads(key) { db.setBlobHook(async (v) => new Blob([await dec(key, v)], { type: v.t || '' })); }
async function sealMsgs(key) {
  let any = false;
  for (const r of await db.msgsAll()) {
    if (r.sealed) { any = true; continue; }
    const e = await enc(key, te.encode(JSON.stringify(r)));
    await db.msgPut({ id: r.id, sealed: 1, i: e.i, c: e.c }); any = true;
  }
  if (any) await db.kvSet('lockedMsgs', true);
}
async function sealBlobs(key) {
  for (const id of await db.blobIds()) {
    const v = await db.blobGetRaw(id);
    if (!(v instanceof Blob)) continue;
    const e = await enc(key, await v.arrayBuffer());
    await db.blobSet(id, { sealed: 1, t: v.type, i: e.i, c: e.c });
  }
}
async function openMsgs(key) {
  if (!(await db.kvGet('lockedMsgs'))) return;
  for (const r of await db.msgsAll()) if (r.sealed) await db.msgPut(JSON.parse(td.decode(await dec(key, r))));
  await db.kvDel('lockedMsgs');
}
export async function unsealAllBlobs(key) {   // when the screen lock is switched off
  for (const id of await db.blobIds()) { const v = await db.blobGetRaw(id); if (v && v.sealed) await db.blobSet(id, new Blob([await dec(key, v)], { type: v.t || '' })); }
  db.setBlobHook(null);
}
const asList = (v) => (Array.isArray(v) ? v : [v]);
// How many stored chat keys could not be exported (created non-extractable by an older version)
export async function unprotectable() {
  let n = 0;
  for (const [, v] of await db.keysAll()) for (const k of asList(v)) if (k && !k.extractable) n++;
  return n;
}
export async function sealKeys(key) {
  const plain = {}, done = [];
  for (const [name, v] of await db.keysAll()) {
    try {
      const list = asList(v); if (!list.length || list.some((k) => !k || !k.extractable)) continue;
      plain[name] = { a: Array.isArray(v), k: await Promise.all(list.map(exportKeyB64)) }; done.push(name);
    } catch {}
  }
  const kv = {};   // the login itself (Intersect session token, Matrix access token) is locked too
  for (const n of ['session', 'companion', 'matrix', 'profile', 'periods', 'mxrooms', 'mxinvites', 'mxRoomNames', 'mxmutes', 'mxav']) { const v = await db.kvGet(n); if (v) kv[n] = v; }
  if (done.length || Object.keys(kv).length) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, te.encode(JSON.stringify({ keys: plain, kv }))));
  await db.kvSet('lockedKeys', { i: b64(iv), c: b64(ct) });   // written first, so nothing is lost if we are interrupted
  for (const n of done) await db.keyDel(n);
  for (const n of Object.keys(kv)) await db.kvDel(n);
  }
  await sealMsgs(key);
  await sealBlobs(key);
}
export async function openKeys(key) {
  enableBlobReads(key);
  await openMsgs(key);
  const rec = await db.kvGet('lockedKeys'); if (!rec) return;
  const all = JSON.parse(td.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(rec.i) }, key, unb64(rec.c))));
  for (const [n, v] of Object.entries(all.kv || {})) await db.kvSet(n, v);
  for (const [name, e] of Object.entries(all.keys || {})) {
    const keys = await Promise.all(e.k.map((s) => importKeyB64(s, true)));
    await db.keySet(name, e.a ? keys : keys[0]);
  }
  await db.kvDel('lockedKeys');
}
