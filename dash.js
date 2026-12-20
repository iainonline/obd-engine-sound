'use strict';
// Full-screen dashboard: OBD data plus the phone's accelerometer (G-meter).

// ---------- units ----------
const imperial = () => cfg.imperial ?? /-US$/i.test(navigator.language);
const spd = (kmh) => (kmh === null ? null : imperial() ? kmh * 0.621371 : kmh);
const tmp = (c) => (c === null ? null : imperial() ? c * 9 / 5 + 32 : c);

// ---------- motion ----------
// Assumes the phone is mounted with the screen facing the driver (or lying flat,
// top edge forward). "Zero" captures which way is down; do it parked on level ground.
const G = { lat: 0, lon: 0, peakLat: 0, peakBrake: 0, peakAccel: 0, trail: [], seen: false,
  up: null, grav: [0, 0, 0] };
const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const unit = (a) => { const n = Math.hypot(...a) || 1; return a.map((v) => v / n); };
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

function vehicleAxes(up) {
  let f = [0, 0, -1];
  let h = f.map((v, i) => v - up[i] * dot3(f, up));
  if (Math.hypot(...h) < 0.5) { f = [0, 1, 0]; h = f.map((v, i) => v - up[i] * dot3(f, up)); }
  const fwd = unit(h);
  return { fwd, right: cross(fwd, up) };
}

function onMotion(e) {
  const g = e.accelerationIncludingGravity, a = e.acceleration;
  if (!g || g.x === null || !a || a.x === null) return;
  G.seen = true;
  G.grav = [g.x, g.y, g.z];
  if (!G.up) G.up = unit(G.grav);
  const { fwd, right } = vehicleAxes(G.up);
  const v = [a.x, a.y, a.z];
  G.lat += (dot3(v, right) / 9.81 - G.lat) * 0.15;
  G.lon += (dot3(v, fwd) / 9.81 - G.lon) * 0.15;
}
window.addEventListener('devicemotion', onMotion);

function zeroG() {
  if (G.seen) G.up = unit(G.grav);
  G.peakLat = G.peakBrake = G.peakAccel = 0; G.trail = [];
}

// ---------- drawing ----------
const dash = $('#dash'), dc = $('#dashCv'), x = dc.getContext('2d');
const COL = { dim: '#6f7a88', txt: '#f3f5f7', acc: '#ffb020', red: '#ff5a4d', track: '#1b2027', card: '#11151a', cool: '#4db5ff' };

function text(s, px, py, size, color = COL.txt, weight = 600) {
  x.fillStyle = color; x.font = `${weight} ${size}px system-ui`;
  x.textAlign = 'center'; x.textBaseline = 'middle'; x.fillText(s, px, py);
}
const fmt = (v, d = 0) => (v === null || v === undefined ? '–' : v.toFixed(d));

function arcGauge(cx, cy, r, frac, color, width) {
  const a0 = Math.PI * 0.75, span = Math.PI * 1.5;
  x.lineCap = 'round'; x.lineWidth = width;
  x.strokeStyle = COL.track; x.beginPath(); x.arc(cx, cy, r, a0, a0 + span); x.stroke();
  if (frac > 0.002) {
    x.strokeStyle = color; x.shadowColor = color; x.shadowBlur = width;
    x.beginPath(); x.arc(cx, cy, r, a0, a0 + span * Math.min(1, frac)); x.stroke();
    x.shadowBlur = 0;
  }
}

function tach(cx, cy, r) {
  const red = car().redline, max = Math.ceil(Math.max(red, V.maxRpm * 1.05) / 1000) * 1000;
  const rpm = V.rpmShown || 0;
  arcGauge(cx, cy, r, rpm / max, rpm > red * 0.9 ? COL.red : COL.acc, r * 0.11);
  for (let k = 0; k <= max; k += 1000) {
    const a = Math.PI * 0.75 + Math.PI * 1.5 * (k / max);
    text(k / 1000, cx + Math.cos(a) * r * 0.8, cy + Math.sin(a) * r * 0.8, r * 0.09, k >= red ? COL.red : COL.dim, 500);
  }
  text(fmt(spd(V.speed)), cx, cy - r * 0.08, r * 0.52);
  text(imperial() ? 'mph' : 'km/h', cx, cy + r * 0.24, r * 0.11, COL.dim);
  text(Math.round(rpm) + ' rpm' + (rev.on ? '  ·  R' : gearbox.gear ? '  ·  G' + gearbox.gear : ''), cx, cy + r * 0.54, r * 0.14, COL.acc);
}

function gMeter(cx, cy, r) {
  // without a motion sensor (desktop / demo) fall back to speed change
  const lat = G.seen && !demo.on ? G.lat : 0;
  const lon = G.seen && !demo.on ? G.lon : (V.speedG || 0);
  G.peakLat = Math.max(G.peakLat, Math.abs(lat));
  G.peakAccel = Math.max(G.peakAccel, lon);
  G.peakBrake = Math.max(G.peakBrake, -lon);
  const full = 0.8, k = r / full;
  x.lineWidth = 1; x.strokeStyle = '#29313c';
  for (const ring of [0.2, 0.4, 0.6, 0.8]) { x.beginPath(); x.arc(cx, cy, ring * k, 0, 7); x.stroke(); }
  x.beginPath(); x.moveTo(cx - r, cy); x.lineTo(cx + r, cy); x.moveTo(cx, cy - r); x.lineTo(cx, cy + r); x.stroke();
  const clip = (v) => clamp(v, -full, full);
  const px = cx + clip(lat) * k, py = cy - clip(lon) * k;
  G.trail.push([px - cx, py - cy]); if (G.trail.length > 45) G.trail.shift();
  G.trail.forEach(([tx, ty], i) => {
    x.fillStyle = `rgba(77,181,255,${(i / G.trail.length) * 0.35})`;
    x.beginPath(); x.arc(cx + tx, cy + ty, r * 0.04, 0, 7); x.fill();
  });
  x.fillStyle = COL.cool; x.shadowColor = COL.cool; x.shadowBlur = 14;
  x.beginPath(); x.arc(px, py, r * 0.085, 0, 7); x.fill(); x.shadowBlur = 0;
  text(Math.hypot(lat, lon).toFixed(2) + ' g', cx, cy + r + 16, 16);
  text(`accel ${G.peakAccel.toFixed(2)}   brake ${G.peakBrake.toFixed(2)}   turn ${G.peakLat.toFixed(2)}`, cx, cy + r + 36, 11, COL.dim, 500);
}

function tile(px, py, w, h, label, value, warn) {
  x.fillStyle = COL.card; x.beginPath(); x.roundRect(px, py, w, h, 10); x.fill();
  text(value, px + w / 2, py + h * 0.42, Math.min(h * 0.42, w * 0.26), warn ? COL.red : COL.txt);
  text(label, px + w / 2, py + h * 0.78, Math.min(12, w * 0.12), COL.dim, 500);
}

function drawDash() {
  if (dash.hidden) return;
  const dpr = window.devicePixelRatio || 1, w = dc.clientWidth, h = dc.clientHeight;
  if (dc.width !== Math.round(w * dpr) || dc.height !== Math.round(h * dpr)) { dc.width = Math.round(w * dpr); dc.height = Math.round(h * dpr); }
  x.setTransform(dpr, 0, 0, dpr, 0, 0);
  x.clearRect(0, 0, w, h);

  const boost = V.map !== null && V.map !== undefined ? (V.map - (V.baro ?? 101)) * (imperial() ? 0.145038 : 0.01) : null;
  const tiles = [
    [imperial() ? 'boost psi' : 'boost bar', fmt(boost, 1)],
    ['coolant °' + (imperial() ? 'F' : 'C'), fmt(tmp(V.coolant)), V.coolant > 110],
    ['intake °' + (imperial() ? 'F' : 'C'), fmt(tmp(V.intake ?? null))],
    ['battery V', fmt(V.volts, 1), V.volts !== null && V.volts < 11.8],
    ['fuel %', fmt(V.fuel), V.fuel !== null && V.fuel < 12],
    ['throttle %', fmt(V.thr)],
    ['load %', fmt(V.load)],
    ['peak rpm', fmt(V.maxRpm || null)],
  ];

  const land = w > h;
  if (land) {
    tach(w * 0.27, h * 0.45, Math.min(w * 0.23, h * 0.4));
    gMeter(w * 0.73, h * 0.34, Math.min(w * 0.17, h * 0.25));
  } else {
    tach(w / 2, h * 0.23, Math.min(w * 0.42, h * 0.2));
    gMeter(w / 2, h * 0.56, Math.min(w * 0.26, h * 0.12));
  }
  const gap = 8, tw = (w - gap * 5) / 4, th = Math.min(68, h * 0.09);
  const top = h - th * 2 - gap * 2;
  tiles.forEach(([l, v, warn], i) => tile(gap + (i % 4) * (tw + gap), top + Math.floor(i / 4) * (th + gap), tw, th, l, v, warn));
}
(function loop() { drawDash(); requestAnimationFrame(loop); })();

// longitudinal g estimated from vehicle speed (demo mode / no motion sensor)
let lastSpd = null, lastSpdAt = 0;
setInterval(() => {
  const now = performance.now();
  if (lastSpd !== null && V.speed !== null) V.speedG = (V.speedG || 0) * 0.6 + 0.4 * ((V.speed - lastSpd) / 3.6 / ((now - lastSpdAt) / 1000) / 9.81);
  if (V.speed === null) V.speedG = 0;
  lastSpd = V.speed; lastSpdAt = now;
}, 500);

$('#dashBtn').onclick = () => {
  dash.hidden = false;
  keepAwake();
  dash.requestFullscreen?.().catch(() => {});
};
$('#dashClose').onclick = () => { dash.hidden = true; if (document.fullscreenElement) document.exitFullscreen(); };
$('#dashZero').onclick = zeroG;
$('#dashUnits').onclick = () => { cfg.imperial = !imperial(); saveCfg(); };
