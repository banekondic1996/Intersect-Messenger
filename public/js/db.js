// Local persistence (IndexedDB). Messages are cached here "forever" unless the retention setting says otherwise.
// Stores: kv (settings/session), keys (non-extractable CryptoKeys per conversation), msgs, blobs (media), peers (profiles)

let dbp;
function open() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const r = indexedDB.open('intersect', 1);
    r.onupgradeneeded = () => {
      const db = r.result;
      db.createObjectStore('kv');
      db.createObjectStore('keys');
      db.createObjectStore('blobs');
      const m = db.createObjectStore('msgs', { keyPath: 'id' });
      m.createIndex('conv_ts', ['conv', 'ts']);
      m.createIndex('ts', 'ts');
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  return dbp;
}

async function tx(store, mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    let out;
    Promise.resolve(fn(t.objectStore(store), t)).then((v) => (out = v));
    t.oncomplete = () => resolve(out);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}
const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

export const kvGet = (k) => tx('kv', 'readonly', (s) => req(s.get(k)));
export const kvSet = (k, v) => tx('kv', 'readwrite', (s) => { s.put(v, k); });
export const kvDel = (k) => tx('kv', 'readwrite', (s) => { s.delete(k); });

export const keyGet = (u) => tx('keys', 'readonly', (s) => req(s.get(u)));
export const keySet = (u, k) => tx('keys', 'readwrite', (s) => { s.put(k, u); });
export const keyDel = (u) => tx('keys', 'readwrite', (s) => { s.delete(u); });
export const keysAll = () => tx('keys', 'readonly', (s) => { const a = req(s.getAllKeys()), b = req(s.getAll()); return Promise.all([a, b]).then(([ks, vs]) => ks.map((k, i) => [k, vs[i]])); });
export const keysClear = () => tx('keys', 'readwrite', (s) => { s.clear(); });

export const msgPut = (m) => tx('msgs', 'readwrite', (s) => { s.put(m); });
export const msgGet = (id) => tx('msgs', 'readonly', (s) => req(s.get(id)));
export const msgDelete = (id) => tx('msgs', 'readwrite', (s) => { s.delete(id); });
export const msgsClear = () => tx('msgs', 'readwrite', (s) => { s.clear(); });

export async function msgsByConv(conv, limit = 200, beforeTs = Infinity) {
  return tx('msgs', 'readonly', (s) => new Promise((resolve) => {
    const out = [];
    const range = IDBKeyRange.bound([conv, 0], [conv, beforeTs === Infinity ? Number.MAX_SAFE_INTEGER : beforeTs], false, true);
    const c = s.index('conv_ts').openCursor(range, 'prev');
    c.onsuccess = () => {
      const cur = c.result;
      if (cur && out.length < limit) { out.push(cur.value); cur.continue(); }
      else resolve(out.reverse());
    };
  }));
}

export async function lastMsg(conv) {
  const r = await msgsByConv(conv, 1);
  return r[0] || null;
}

export async function allMsgIdsBefore(ts) {
  return tx('msgs', 'readonly', (s) => new Promise((resolve) => {
    const out = [];
    const c = s.index('ts').openCursor(IDBKeyRange.upperBound(ts, true));
    c.onsuccess = () => { const cur = c.result; if (cur) { out.push(cur.value); cur.continue(); } else resolve(out); };
  }));
}

let blobHook = null;   // set by the screen lock: opens media that was sealed with the PIN
export const setBlobHook = (fn) => { blobHook = fn; };
export const blobGetRaw = (id) => tx('blobs', 'readonly', (s) => req(s.get(id)));
export const blobGet = async (id) => { const v = await blobGetRaw(id); return v && v.sealed && blobHook ? blobHook(v) : v; };
export const blobIds = () => tx('blobs', 'readonly', (s) => req(s.getAllKeys()));
export const msgsAll = () => tx('msgs', 'readonly', (s) => req(s.getAll()));
export const blobSet = (id, b) => tx('blobs', 'readwrite', (s) => { s.put(b, id); });
export const blobDel = (id) => tx('blobs', 'readwrite', (s) => { s.delete(id); });
export const blobsClear = () => tx('blobs', 'readwrite', (s) => { s.clear(); });
