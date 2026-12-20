const C = 'obd-engine-v5';
const FILES = ['./', 'index.html', 'app.js', 'dash.js', 'trips.js', 'codes.js', 'engine-worklet.js', 'manifest.webmanifest', 'icon.svg', 'icon-192.png', 'icon-512.png', 'privacy.html'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(C).then((c) => c.addAll(FILES))); self.skipWaiting(); });
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((k) => Promise.all(k.filter((x) => x !== C).map((x) => caches.delete(x))))); });
self.addEventListener('fetch', (e) => {
  if (new URL(e.request.url).origin !== location.origin) return; // don't cache map tiles
  e.respondWith(fetch(e.request).then((r) => { const cp = r.clone(); caches.open(C).then((c) => c.put(e.request, cp)); return r; }).catch(() => caches.match(e.request)));
});
