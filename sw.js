const C = 'obd-engine-v13';
const FILES = ['./', 'index.html', 'app.js', 'sampler.js', 'sounds/v8_idle.mp3', 'sounds/v8_mid.mp3', 'sounds/v8_high.mp3', 'sounds/t4_idle.mp3', 'sounds/t4_mid.mp3', 'sounds/t4_high.mp3', 'sounds/start.mp3', 'sounds/pops.mp3', 'sounds/bang.mp3', 'sounds/carhorn.mp3', 'sounds/tk_idle_2.mp3', 'sounds/tk_mid_1.mp3', 'sounds/tk_high_1.mp3', 'sounds/tr_idle_2.mp3', 'sounds/tr_mid_2.mp3', 'sounds/tr_high_1.mp3', 'sounds/tk_horn.mp3', 'sounds/tk_air.mp3', 'sounds/tk_start.mp3', 'sounds/tr_horn.mp3', 'dash.js', 'trips.js', 'codes.js', 'calib.js', 'engine-worklet.js', 'manifest.webmanifest', 'icon.svg', 'icon-192.png', 'icon-512.png', 'privacy.html'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(C).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' }))))); self.skipWaiting(); });
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((k) => Promise.all(k.filter((x) => x !== C).map((x) => caches.delete(x))))); });
self.addEventListener('fetch', (e) => {
  if (new URL(e.request.url).origin !== location.origin) return; // don't cache map tiles
  e.respondWith(fetch(e.request, { cache: 'no-cache' }).then((r) => { const cp = r.clone(); caches.open(C).then((c) => c.put(e.request, cp)); return r; }).catch(() => caches.match(e.request)));
});
