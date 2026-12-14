/* Ngobrol — service worker (PWA) */
const CACHE = 'ngobrol-v1';
const ASSETS = [
  '/',
  '/index.html',
  '/manifest.json',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/maskable-512.png',
  '/icons/apple-touch-icon.png',
  '/icons/favicon-64.png',
];

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(CACHE).then(c => c.addAll(ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  // API selalu langsung ke jaringan, tidak pernah di-cache.
  if (url.pathname.startsWith('/api/')) return;
  if (e.request.method !== 'GET') return;

  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    if (e.request.mode === 'navigate') {
      // Halaman: coba jaringan dulu (biar update cepat), fallback ke cache saat offline.
      try {
        const fresh = await fetch(e.request);
        if (fresh.ok) cache.put('/index.html', fresh.clone());
        return fresh;
      } catch (err) {
        return (await cache.match('/index.html')) || (await cache.match('/')) || Response.error();
      }
    }
    const hit = await cache.match(e.request);
    if (hit) return hit;
    try {
      const res = await fetch(e.request);
      if (res.ok && url.origin === self.location.origin) cache.put(e.request, res.clone());
      return res;
    } catch (err) {
      return (await cache.match('/index.html')) || Response.error();
    }
  })());
});
