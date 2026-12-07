// Service worker: offline app shell + Web Push (payload-less pushes, so the push service never sees content).
// Push works while the app is closed / swiped away: the browser wakes this worker, not the page.
const VERSION = 'v6';
const SHELL = [
  '/', '/index.html', '/style.css', '/manifest.webmanifest',
  '/js/app.js', '/js/ui.js', '/js/db.js', '/js/api.js', '/js/crypto.js', '/js/media.js', '/js/vkb.js', '/js/rtc.js',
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
self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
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
