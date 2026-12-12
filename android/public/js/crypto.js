// Client-side crypto. The password never leaves the device and is never stored.
//
//   password --PBKDF2(salt "enc")--> AES-256-GCM key   (stored as an AES CryptoKey; extractable only so the screen lock can encrypt it with the PIN while the app is locked)
//   password --PBKDF2(salt "auth")-> authToken (hex)   (sent to the server; server stores sha256(authToken))
//
// The two derivations use different salts, so the authToken reveals nothing about the AES key.
// Packed binary format (text and files alike): [version(1)] [iv(12)] [ciphertext+tag]
// No base64 for media: uploads are raw bytes. Text bodies are base64 only because they ride in JSON.

const te = new TextEncoder();
const td = new TextDecoder();
const ITER = 200000;

export const normUser = (u) => String(u || '').trim().toLowerCase();

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

async function pbkdf2(password, salt) {
  const base = await crypto.subtle.importKey('raw', te.encode(password), 'PBKDF2', false, ['deriveBits']);
  return crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: te.encode(salt), iterations: ITER }, base, 256);
}

// extractable=true is only used for the admin's per-user keys so they can be exported as an encrypted backup.
export async function deriveKeys(username, password, { extractable = true } = {}) {
  const u = normUser(username);
  const [encBits, authBits] = await Promise.all([
    pbkdf2(password, `intersect/v1/enc/${u}`),
    pbkdf2(password, `intersect/v1/auth/${u}`),
  ]);
  const key = await crypto.subtle.importKey('raw', encBits, { name: 'AES-GCM' }, extractable, ['encrypt', 'decrypt']);
  return { key, authToken: hex(authBits) };
}

// ---- encrypted backup of keys (passphrase protected; the file alone is useless without the passphrase) ----
const b64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export async function exportKeyB64(key) { return b64(new Uint8Array(await crypto.subtle.exportKey('raw', key))); }
export const importKeyB64 = (s, extractable = true) => crypto.subtle.importKey('raw', unb64(s), { name: 'AES-GCM' }, extractable, ['encrypt', 'decrypt']);

async function backupKey(pass, salt) {
  const base = await crypto.subtle.importKey('raw', te.encode(pass), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 300000 }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
export async function lockBlob(obj, pass) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await backupKey(pass, salt), te.encode(JSON.stringify(obj))));
  return JSON.stringify({ app: 'intersect', v: 1, s: b64(salt), i: b64(iv), c: b64(ct) });
}
export async function unlockBlob(text, pass) {
  const f = JSON.parse(text);
  if (f.app !== 'intersect' || f.v !== 1) throw new Error('not a backup');
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(f.i) }, await backupKey(pass, unb64(f.s)), unb64(f.c));
  return JSON.parse(td.decode(plain));
}

export function randomPassword(len = 14) {
  const abc = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const r = crypto.getRandomValues(new Uint8Array(len));
  return [...r].map((b) => abc[b % abc.length]).join('');
}

export function newId() {
  const r = crypto.getRandomValues(new Uint8Array(15));
  return btoa(String.fromCharCode(...r)).replace(/\+/g, '-').replace(/\//g, '_');
}

export async function encryptBytes(key, bytes, aad = '') {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: te.encode(aad) }, key, bytes));
  const out = new Uint8Array(13 + ct.length);
  out[0] = 1;
  out.set(iv, 1);
  out.set(ct, 13);
  return out;
}

export async function decryptBytes(key, packed, aad = '') {
  if (packed.length < 30 || packed[0] !== 1) throw new Error('bad format');
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: packed.slice(1, 13), additionalData: te.encode(aad) }, key, packed.slice(13)));
}

const toB64 = (u8) => {
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000));
  return btoa(s);
};
const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export async function encryptJson(key, obj, id) {
  return toB64(await encryptBytes(key, te.encode(JSON.stringify(obj)), id));
}
export async function decryptJson(key, b64, id) {
  return JSON.parse(td.decode(await decryptBytes(key, fromB64(b64), id)));
}

// Files: returns a Blob already in the packed binary layout, ready to upload.
export async function encryptFile(key, blob, id) {
  const packed = await encryptBytes(key, new Uint8Array(await blob.arrayBuffer()), id);
  return new Blob([packed], { type: 'application/octet-stream' });
}
export async function decryptFile(key, packedBuf, id, mime) {
  const plain = await decryptBytes(key, new Uint8Array(packedBuf), id);
  return new Blob([plain], { type: mime || 'application/octet-stream' });
}
