// Service worker: offline app shell + Web Push (payload-less pushes, so the push service never sees content).
// Push works while the app is closed / swiped away: the browser wakes this worker, not the page.
const VERSION = 'v54t';
const SHELL = [
  '/', '/index.html', '/style.css', '/manifest.webmanifest',
  '/js/app.js', '/js/ui.js', '/js/db.js', '/js/api.js', '/js/crypto.js', '/js/media.js', '/js/vkb.js', '/js/rtc.js', '/js/matrix.js', '/js/vendor/qrcode.mjs', '/js/cycle.js', '/js/bgfx.js', '/js/lock.js', '/js/storyedit.js',
  '/icons/icon-192.png', '/icons/icon-512.png', '/icons/apple-touch-icon.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k)))).then(() => self.clients.claim())
  );
});

// Network-first for the shell (so updates show up), cache fallback offline. Never touch /api.
// Share target: other apps hand us text/files with a POST. Park them in the cache and open the app, which asks who to send them to.
async function takeShare(req) {
  try {
    const f = await req.formData();
    const c = await caches.open('intersect-share');
    for (const k of await c.keys()) await c.delete(k);
    const meta = { title: String(f.get('title') || ''), text: String(f.get('text') || ''), url: String(f.get('url') || ''), files: [] };
    let i = 0;
    for (const file of f.getAll('files')) {
      if (!(file instanceof File)) continue;
      await c.put('/shared/' + i, new Response(file, { headers: { 'content-type': file.type || 'application/octet-stream', 'x-name': encodeURIComponent(file.name || 'file') } }));
      meta.files.push(i++);
    }
    await c.put('/shared/meta', new Response(JSON.stringify(meta), { headers: { 'content-type': 'application/json' } }));
  } catch {}
  return Response.redirect('/?shared=1', 303);
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method === 'POST' && url.origin === location.origin && url.pathname === '/share-target') return e.respondWith(takeShare(req));
  if (req.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/')) return;
  e.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(VERSION).then((c) => c.put(req, copy)); }
        return res;
      })
      .catch(() => caches.match(req).then((r) => r || caches.match('/index.html')))
  );
});

self.addEventListener('push', (e) => {
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    // If the app is open and visible the WebSocket already delivered it; skip the banner.
    if (wins.some((w) => w.visibilityState === 'visible')) return;
    await self.registration.showNotification('Intersect', {
      body: 'New message',
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      tag: 'intersect-msg',
      renotify: true,
      vibrate: [80, 40, 80],
    });
  })());
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (wins.length) return wins[0].focus();
    return self.clients.openWindow('/');
  })());
});

// Browsers rotate push subscriptions now and then. Re-subscribe and tell the server without opening the app.
function idbGet(store, key) {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open('intersect');
    r.onerror = () => reject(r.error);
    r.onsuccess = () => {
      try {
        const q = r.result.transaction(store, 'readonly').objectStore(store).get(key);
        q.onsuccess = () => resolve(q.result);
        q.onerror = () => reject(q.error);
      } catch (err) { reject(err); }
    };
  });
}
const urlB64 = (s) => { const b = (s + '='.repeat((4 - (s.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/'); return Uint8Array.from(atob(b), (c) => c.charCodeAt(0)); };
self.addEventListener('pushsubscriptionchange', (e) => {
  e.waitUntil((async () => {
    const session = await idbGet('kv', 'session');
    const profile = await idbGet('kv', 'profile');
    if (!session || !profile || !profile.vapid) return;
    const sub = await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlB64(profile.vapid) });
    await fetch('/api/push/subscribe', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-User': session.username, 'X-Auth': session.authToken },
      body: JSON.stringify({ sub: sub.toJSON() }),
    });
  })().catch(() => {}));
});
