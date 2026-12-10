// Vantage Remote Control PWA Service Worker.
// Security invariant: caches static shell assets ONLY — NEVER /api/ requests, tokens, or
// conversation content. Handles Web Push notifications carrying Vantage's own words only.

const CACHE = 'vantage-remote-shell-v1';

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(['/', '/manifest.webmanifest'])).catch(() => undefined),
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // Never cache API endpoints or anything outside static shell files.
  if (url.pathname.startsWith('/api/')) return;
  if (url.pathname !== '/' && url.pathname !== '/manifest.webmanifest' && !url.pathname.startsWith('/assets/')) return;

  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok && url.pathname.startsWith('/assets/')) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => undefined);
        }
        return res;
      })
      .catch(() => caches.match(req)),
  );
});

self.addEventListener('push', (event) => {
  let title = 'Vantage';
  let body = 'A session waits for you';
  try {
    const data = event.data ? event.data.json() : null;
    if (data && typeof data.title === 'string') title = data.title;
    if (data && typeof data.body === 'string') body = data.body;
  } catch {
    // Fallback to Vantage's fixed wording.
  }
  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      tag: 'vantage-waiting',
      renotify: true,
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if (client.url.startsWith(self.location.origin) && 'focus' in client) {
          return client.focus();
        }
      }
      if (self.clients.openWindow) return self.clients.openWindow('/');
    }),
  );
});
