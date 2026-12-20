'use strict';
// Trip recorder. Trips stay in this browser's storage; nothing is uploaded.
// The optional street map downloads OpenStreetMap tiles for the area of the route.

const loadTrips = () => { try { return JSON.parse(localStorage.getItem('trips') || '[]'); } catch (e) { return []; } };
function saveTrip(t) {
  const all = loadTrips().filter((o) => o.id !== t.id);
  all.unshift(t);
  try { localStorage.setItem('trips', JSON.stringify(all.slice(0, 20))); } catch (e) { log('trip not saved: ' + e.message); }
}

const rec = { trip: null, timer: null, watch: null, last: null, gps: null, braking: false, ticks: 0, shown: null, msg: '' };

function metres(a, b) {
  const R = 6371000, p = Math.PI / 180;
  const dLat = (b[0] - a[0]) * p, dLon = (b[1] - a[1]) * p;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * p) * Math.cos(b[0] * p) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function addPoint(lat, lon, t) {
  const p = [+lat.toFixed(5), +lon.toFixed(5), t];
  const pts = rec.trip.points, prev = pts[pts.length - 1];
  if (prev) {
    const d = metres(prev, p);
    if (d < 12) return; // GPS jitter while stopped
    if (t - prev[2] < 30000) rec.trip.gpsM += d; // don't draw distance across long dropouts
  }
  pts.push(p);
  if (pts.length > 1500) rec.trip.points = pts.filter((_, i) => i % 2 === 0 || i === pts.length - 1);
}

function onFix(pos) {
  const c = pos.coords;
  if (!rec.trip || rec.trip.demo || c.accuracy > 35) return;
  rec.msg = '';
  rec.gps = { kmh: c.speed === null ? null : c.speed * 3.6, at: Date.now() };
  addPoint(c.latitude, c.longitude, pos.timestamp);
}

function startTrip() {
  const demoTrip = V.source === 'demo';
  rec.trip = { id: Date.now(), demo: demoTrip, ms: 0, movingMs: 0, gpsM: 0, obdM: 0, top: 0, rpm: 0,
    accel: 0, brake: 0, turn: 0, hardBrakes: 0, points: [] };
  rec.last = Date.now(); rec.gps = null; rec.ticks = 0; rec.msg = '';
  rec.fake = { lat: 0, lon: 0, head: 0 };
  if (!demoTrip) {
    if (!navigator.geolocation) rec.msg = 'No GPS on this device.';
    else {
      rec.msg = 'Waiting for GPS…';
      rec.watch = navigator.geolocation.watchPosition(onFix,
        (e) => { rec.msg = 'GPS: ' + e.message + '. Distance comes from the car instead.'; },
        { enableHighAccuracy: true, maximumAge: 1000 });
    }
  }
  rec.timer = setInterval(tripTick, 500);
  rec.shown = rec.trip.id;
  keepAwake();
  renderTrips();
}

function tripTick() {
  const t = rec.trip, now = Date.now(), dt = now - rec.last; rec.last = now;
  const obdKmh = V.source ? V.speed : null;
  const gpsKmh = rec.gps && now - rec.gps.at < 3000 ? rec.gps.kmh : null;
  const kmh = obdKmh ?? gpsKmh ?? 0;
  t.ms += dt;
  if (kmh > 2) t.movingMs += dt;
  if (dt < 5000) t.obdM += (obdKmh ?? 0) / 3.6 * dt / 1000;
  t.top = Math.max(t.top, kmh);
  if (V.source) t.rpm = Math.max(t.rpm, Math.round(V.rpm));
  const useSensor = G.seen && !t.demo;
  const lon = useSensor ? G.lon : (V.speedG || 0), lat = useSensor ? G.lat : 0;
  if (kmh > 8) { // ignore the phone being handled while parked
    t.accel = Math.max(t.accel, lon); t.brake = Math.max(t.brake, -lon); t.turn = Math.max(t.turn, Math.abs(lat));
    if (lon < -0.35 && !rec.braking) { t.hardBrakes++; rec.braking = true; }
  }
  if (lon > -0.2) rec.braking = false;
  if (t.demo) { // made-up route so the map can be tried without driving
    const f = rec.fake; f.head += 0.04 + Math.sin(t.ms / 7000) * 0.09;
    f.lat += Math.cos(f.head) * kmh / 3.6 * dt / 1000 / 111320; f.lon += Math.sin(f.head) * kmh / 3.6 * dt / 1000 / 111320;
    addPoint(f.lat, f.lon, now);
  }
  if (++rec.ticks % 20 === 0) saveTrip(t); // survive a reload
  if (!$('#trips').hidden && rec.shown === t.id) renderTrips();
}

function stopTrip() {
  clearInterval(rec.timer);
  if (rec.watch !== null) navigator.geolocation.clearWatch(rec.watch);
  rec.watch = null;
  saveTrip(rec.trip); rec.shown = rec.trip.id; rec.trip = null; rec.msg = '';
  renderTrips();
}

const tripKm = (t) => (!t.demo && t.points.length > 1 ? t.gpsM : t.obdM) / 1000;
const dist = (km) => (imperial() ? `${(km * 0.621371).toFixed(1)} mi` : `${km.toFixed(1)} km`);
const speedStr = (kmh) => `${Math.round(spd(kmh))} ${imperial() ? 'mph' : 'km/h'}`;
const dur = (ms) => { const s = Math.round(ms / 1000); return s >= 3600 ? `${Math.floor(s / 3600)}h ${Math.floor(s / 60) % 60}m` : `${Math.floor(s / 60)}m ${s % 60}s`; };
const when = (id) => new Date(id).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

// ---------- route drawing (Web Mercator) ----------
const tiles = new Map();
function drawRoute(t) {
  const cv = $('#route'), c = cv.getContext('2d');
  const dpr = window.devicePixelRatio || 1, w = cv.clientWidth, h = cv.clientHeight;
  cv.width = w * dpr; cv.height = h * dpr; c.setTransform(dpr, 0, 0, dpr, 0, 0);
  const withMap = $('#streetMap').checked && !t.demo;
  $('#osm').hidden = !withMap;
  if (t.points.length < 2) { c.fillStyle = '#6f7a88'; c.textAlign = 'center'; c.font = '13px system-ui'; c.fillText('No route yet', w / 2, h / 2); return; }
  const merc = ([lat, lon]) => { const s = Math.sin(lat * Math.PI / 180); return [(lon + 180) / 360, 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)]; };
  const pts = t.points.map(merc);
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  const scale = Math.min((w - 40) / Math.max(x1 - x0, 1e-7), (h - 40) / Math.max(y1 - y0, 1e-7), 256 * 2 ** 17);
  const ox = w / 2 - (x0 + x1) / 2 * scale, oy = h / 2 - (y0 + y1) / 2 * scale;
  if (withMap) {
    const z = clamp(Math.floor(Math.log2(scale / 256)), 1, 17), n = 2 ** z, size = scale / n;
    for (let tx = Math.floor(-ox / size); tx <= Math.floor((w - ox) / size); tx++) {
      for (let ty = Math.floor(-oy / size); ty <= Math.floor((h - oy) / size); ty++) {
        if (tx < 0 || ty < 0 || tx >= n || ty >= n) continue;
        const url = `https://tile.openstreetmap.org/${z}/${tx}/${ty}.png`;
        let img = tiles.get(url);
        if (!img) { img = new Image(); img.onload = () => renderTrips(); img.src = url; tiles.set(url, img); }
        if (img.complete && img.naturalWidth) c.drawImage(img, ox + tx * size, oy + ty * size, size, size);
      }
    }
  }
  c.lineJoin = c.lineCap = 'round'; c.lineWidth = 4; c.strokeStyle = withMap ? '#d94600' : '#ffb020';
  c.beginPath(); pts.forEach((p, i) => c[i ? 'lineTo' : 'moveTo'](ox + p[0] * scale, oy + p[1] * scale)); c.stroke();
  [[pts[0], '#1faa59'], [pts[pts.length - 1], '#e5352b']].forEach(([p, col]) => {
    c.fillStyle = col; c.beginPath(); c.arc(ox + p[0] * scale, oy + p[1] * scale, 6, 0, 7); c.fill();
  });
}

function renderTrips() {
  if ($('#trips').hidden) return;
  $('#tripRec').textContent = rec.trip ? '■ Stop trip' : '● Start trip';
  $('#tripMsg').textContent = rec.msg;
  const all = loadTrips();
  const t = rec.trip && rec.shown === rec.trip.id ? rec.trip : all.find((o) => o.id === rec.shown) || rec.trip || all[0];
  $('#tripView').hidden = !t;
  const list = $('#tripList'); list.textContent = '';
  (rec.trip ? [rec.trip, ...all.filter((o) => o.id !== rec.trip.id)] : all).forEach((o) => {
    const b = document.createElement('button');
    b.className = 'item' + (t && o.id === t.id ? ' on' : '');
    b.textContent = `${when(o.id)} · ${dist(tripKm(o))} · ${dur(o.ms)}${o.demo ? ' · demo' : ''}${rec.trip && o.id === rec.trip.id ? ' · recording' : ''}`;
    b.onclick = () => { rec.shown = o.id; renderTrips(); };
    list.appendChild(b);
  });
  if (!t) return;
  rec.shown = t.id;
  const km = tripKm(t), avg = t.movingMs > 3000 ? km / (t.movingMs / 3600000) : 0;
  const stats = [['distance', dist(km)], ['time', dur(t.ms)], ['top speed', speedStr(t.top)], ['avg moving', speedStr(avg)],
    ['hardest brake', t.brake.toFixed(2) + ' g'], ['hard brakes', t.hardBrakes], ['best accel', t.accel.toFixed(2) + ' g'], ['peak rpm', t.rpm]];
  const box = $('#tripStats'); box.textContent = '';
  stats.forEach(([label, value]) => {
    const d = document.createElement('div'); d.className = 'tile';
    const b = document.createElement('b'), s = document.createElement('span');
    b.textContent = value; s.textContent = label; d.append(b, s); box.appendChild(d);
  });
  drawRoute(t);
  $('#tripDelete').hidden = !!(rec.trip && t.id === rec.trip.id);
}

function exportGpx() {
  const t = loadTrips().find((o) => o.id === rec.shown) || rec.trip;
  if (!t || t.demo || t.points.length < 2) { $('#tripMsg').textContent = 'No GPS route to export.'; return; }
  const body = t.points.map((p) => `<trkpt lat="${p[0]}" lon="${p[1]}"><time>${new Date(p[2]).toISOString()}</time></trkpt>`).join('');
  const gpx = `<?xml version="1.0" encoding="UTF-8"?><gpx version="1.1" creator="OBD Engine Sound" xmlns="http://www.topografix.com/GPX/1/1"><trk><trkseg>${body}</trkseg></trk></gpx>`;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([gpx], { type: 'application/gpx+xml' }));
  a.download = `trip-${new Date(t.id).toISOString().slice(0, 16).replace(':', '')}.gpx`;
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

$('#tripBtn').onclick = () => { $('#trips').hidden = false; renderTrips(); };
$('#tripClose').onclick = () => { $('#trips').hidden = true; };
$('#tripRec').onclick = () => (rec.trip ? stopTrip() : startTrip());
$('#tripExport').onclick = exportGpx;
$('#tripDelete').onclick = () => {
  if (!confirm('Delete this trip?')) return;
  localStorage.setItem('trips', JSON.stringify(loadTrips().filter((o) => o.id !== rec.shown)));
  rec.shown = null; renderTrips();
};
$('#streetMap').checked = !!cfg.map;
$('#streetMap').onchange = (e) => { cfg.map = e.target.checked; saveCfg(); renderTrips(); };
window.addEventListener('pagehide', () => { if (rec.trip) saveTrip(rec.trip); });
