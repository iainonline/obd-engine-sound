'use strict';
const $ = (s) => document.querySelector(s);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

const ENGINES = [
  ['van', '★ Iain\'s sport van'], ['v8real', 'V8 (recorded)'], ['t4real', 'Turbo 4 (recorded)'],
  ['truck', 'Diesel truck'], ['train', 'Steam train'],
  ['i4', 'Inline-4'], ['turbo4', 'Turbo 4'], ['v6', 'V6'], ['i6', 'Inline-6'],
  ['v8', 'V8 muscle'], ['v8flat', 'V8 supercar'], ['flat6', 'Flat-6'], ['v10', 'Race V10'],
  ['hothatch', 'Hot hatch (light bass)'], ['rally', 'Rally 5-cyl (light bass)'], ['bike', 'Sports bike (light bass)'],
  ['electric', 'Electric'], ['spaceship', 'Spaceship'], ['jet', 'Jet'],
];

// Redlines are approximate; they only set the gauge and the demo shift points.
const CARS = {
  metris2021: { name: 'Van, 2.0L turbo petrol', redline: 6250, engine: 't4real',
    // 9-speed automatic ratios; perKmh = assumed engine rpm per km/h in a 1:1 gear (self-corrects)
    gears: [5.35, 3.24, 2.25, 1.64, 1.21, 1.0, 0.865, 0.717, 0.601], perKmh: 29 },
  other: { name: 'Other car', redline: 6800, engine: null, gears: [3.6, 2.1, 1.45, 1.1, 0.87, 0.72], perKmh: 34 },
};

// ---------- settings ----------
// spdVol: how much quieter it is when stopped (0 = same at all speeds); spdTop: km/h where it reaches full volume
// lowcut: nothing below this many Hz goes to the speakers; launch: pull-away growl; launchLo/Hi: effort for a gentle / hard pull-away
const defaults = { car: 'metris2021', engine: 'v8real', vol: 0.8, pitch: 0.85, rasp: 0.4, burble: 0, bass: 8, reverse: true, bg: false, startup: false, shifts: 'off',
  spdVol: 0.45, spdTop: 97, lowcut: 70, launch: 0.6, launchLo: 0.15, launchHi: 0.6, whine: 0.4 };
const saved = JSON.parse(localStorage.getItem('cfg') || '{}');
if (!saved.car) delete saved.engine; // settings from before the car option: take the car's sound
if (!(saved.sound >= 2)) { delete saved.pitch; delete saved.rasp; delete saved.bg; } // new sound model: new defaults
if (saved.sound !== 3) delete saved.engine; // switch to the recorded sounds once
if (!saved.quiet) delete saved.startup; // start-up sound is now off unless you turn it on
if (!saved.plain) { delete saved.burble; delete saved.shifts; delete saved.pitch; delete saved.bass; } // back to the first recorded sound, once
const cfg = Object.assign({}, defaults, saved, { sound: 3, quiet: 1, plain: 1 });
const car = () => CARS[cfg.car] || CARS.other;
const saveCfg = () => localStorage.setItem('cfg', JSON.stringify(cfg));

// ---------- logging ----------
const logEl = $('#log');
function log(m) {
  logEl.textContent += m + '\n';
  if (logEl.textContent.length > 20000) logEl.textContent = logEl.textContent.slice(-12000);
  logEl.scrollTop = logEl.scrollHeight;
}

// ---------- vehicle state ----------
const V = {
  source: null, // 'obd' | 'demo'
  rpm: 0, rpmVel: 0, rpmAt: 0,
  speed: null, thr: null, load: null, coolant: null,
  map: null, baro: null, intake: null, fuel: null, volts: null,
  thrMin: 100, thrMax: 0,
  effort: 0, effortHist: [],
  burbleAmt: 0, lastHard: 0,
  maxRpm: 0, muted: false,
};

function setRpmSample(r) {
  const now = performance.now();
  if (V.rpmAt) {
    const dt = (now - V.rpmAt) / 1000;
    if (dt > 0.02 && dt < 1.5) V.rpmVel = V.rpmVel * 0.5 + ((r - V.rpm) / dt) * 0.5;
  }
  V.rpm = r; V.rpmAt = now;
  V.maxRpm = Math.max(V.maxRpm, r);
}

// ---------- gear estimate ----------
// The car doesn't report its gear, so match rpm / speed against the gearbox ratios.
const gearbox = { gear: null, perKmh: null, car: null, cand: null, seen: 0 };
function estimateGear(rpm, kmh) {
  const c = car();
  if (gearbox.car !== cfg.car) Object.assign(gearbox, { car: cfg.car, gear: null, perKmh: Number(localStorage.getItem('perKmh.' + cfg.car)) || c.perKmh });
  if (kmh === null || kmh < 6 || rpm < 500) { gearbox.gear = null; return; }
  const ratio = rpm / kmh / gearbox.perKmh;
  let best = 0, err = Infinity;
  c.gears.forEach((g, i) => { const e = Math.log(ratio / g); if (Math.abs(e) < Math.abs(err)) { err = e; best = i; } });
  if (Math.abs(err) > 0.12) return; // shifting or converter slip: keep the last gear
  if (best + 1 !== gearbox.cand) { gearbox.cand = best + 1; gearbox.seen = 0; }
  if (++gearbox.seen >= 6) gearbox.gear = gearbox.cand; // steady for about 1/4 second
  // learn the real tyre / final-drive figure from steady cruising
  if (gearbox.seen > 25 && kmh > 30 && Math.abs(err) < 0.1) {
    gearbox.perKmh = clamp(gearbox.perKmh * Math.exp(err * 0.01), c.perKmh * 0.8, c.perKmh * 1.2);
    if (gearbox.seen % 100 === 0) localStorage.setItem('perKmh.' + cfg.car, gearbox.perKmh.toFixed(2));
  }
}

// ---------- reverse ----------
// OBD speed has no direction, so watch which way the phone is pushed when the car moves off.
const rev = { on: false, pushes: [], startedAt: 0, decided: false };
function detectReverse(now, kmh) {
  if (V.source === 'demo') { rev.on = $('#demoRev').checked; return; }
  if (!V.source || kmh === null || !G.seen) { rev.on = false; return; }
  rev.pushes.push([now, G.lon]);
  while (rev.pushes.length && now - rev.pushes[0][0] > 1800) rev.pushes.shift();
  if (kmh === 0) { rev.on = false; rev.decided = false; rev.startedAt = 0; return; }
  if (rev.decided) { if (kmh > 25) rev.on = false; return; }
  rev.startedAt = rev.startedAt || now;
  if (now - rev.startedAt < 500) return;
  const push = rev.pushes.reduce((s, p) => s + p[1], 0) / rev.pushes.length;
  rev.on = push < -0.03 && kmh < 25;
  rev.decided = true;
}

// quiet gear whine; deliberately no beeper, which people outside couldn't hear
function reverseSound(kmh, audible) {
  if (!A.whine) {
    const o = A.ctx.createOscillator(), g = A.ctx.createGain();
    o.type = 'triangle'; g.gain.value = 0; o.connect(g).connect(A.mix); o.start();
    A.whine = { o, g };
  }
  const t = A.ctx.currentTime, on = audible && rev.on && cfg.reverse && kmh > 0;
  A.whine.o.frequency.setTargetAtTime(260 + kmh * 38, t, 0.08);
  A.whine.g.gain.setTargetAtTime(on ? 0.08 * cfg.vol : 0, t, 0.06);
}

// ---------- audio ----------
const A = { ctx: null, node: null, dest: null, el: $('#sink') };
const calib = { duck: 1 }; // calib.js mutes the engine briefly through this while it measures

// EQ for weight, a short synthetic "exhaust/cabin" reverb for body, then a limiter
function masterChain(ctx, src) {
  const eq = (type, frequency, gain, Q) => {
    const f = ctx.createBiquadFilter();
    f.type = type; f.frequency.value = frequency; f.gain.value = gain; if (Q) f.Q.value = Q;
    return f;
  };
  // steep (24 dB/octave) low cut so small speakers aren't asked for bass they can't play
  const hp = eq('highpass', cfg.lowcut, 0, 0.54), hp2 = eq('highpass', cfg.lowcut, 0, 1.31);
  const bass = eq('lowshelf', 130, cfg.bass), mid = eq('peaking', 2400, -4, 0.8), top = eq('highshelf', 4500, -8);
  src.connect(hp).connect(hp2).connect(bass).connect(mid).connect(top);
  // "virtual bass": the cut-off lows are turned into their overtones, which the ear hears as the
  // missing low note (how phones and laptops fake bass). Only what's above the cut-off reaches the speakers.
  const vbLow = eq('lowpass', cfg.lowcut * 1.6, 0, 0.7), vbShape = ctx.createWaveShaper(), vbHp = eq('highpass', cfg.lowcut, 0, 0.54), vbHp2 = eq('highpass', cfg.lowcut, 0, 1.31), vbGain = ctx.createGain();
  vbShape.curve = Float32Array.from({ length: 1025 }, (_, i) => { const v = (i / 512 - 1) * 4; return Math.tanh(v) * 0.9 + 0.25 * Math.abs(Math.tanh(v)); });
  vbShape.oversample = '2x';
  src.connect(vbLow).connect(vbShape).connect(vbHp).connect(vbHp2).connect(vbGain).connect(bass);
  const len = Math.floor(ctx.sampleRate * 0.22), ir = ctx.createBuffer(2, len, ctx.sampleRate);
  for (let ch = 0; ch < 2; ch++) {
    const d = ir.getChannelData(ch);
    let lp = 0;
    for (let i = 0; i < len; i++) { lp += 0.12 * (Math.random() * 2 - 1 - lp); d[i] = lp * Math.exp(-i / (len * 0.22)); }
  }
  // intake / supercharger whine: a pitched tone plus breathy air, all mid-to-treble, no bass
  const wGain = ctx.createGain(), wBand = eq('bandpass', 2000, 0, 6), wO1 = ctx.createOscillator(), wO2 = ctx.createOscillator(), wO2g = ctx.createGain();
  wGain.gain.value = 0; wO1.type = 'sine'; wO2.type = 'triangle'; wO2g.gain.value = 0.25;
  const nb = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate), nd = nb.getChannelData(0);
  for (let i = 0; i < nd.length; i++) nd[i] = Math.random() * 2 - 1;
  const air = ctx.createBufferSource(), airG = ctx.createGain();
  air.buffer = nb; air.loop = true; airG.gain.value = 0.35;
  wO1.connect(wGain); wO2.connect(wO2g).connect(wGain); air.connect(wBand).connect(airG).connect(wGain);
  wGain.connect(mid);
  wO1.start(); wO2.start(); air.start();
  const whine = (hz, level) => {
    const t = ctx.currentTime;
    wO1.frequency.setTargetAtTime(hz, t, 0.05); wO2.frequency.setTargetAtTime(hz * 2.01, t, 0.05);
    wBand.frequency.setTargetAtTime(hz * 1.5, t, 0.05);
    wGain.gain.setTargetAtTime(level, t, 0.08);
  };
  const verb = ctx.createConvolver(), wet = ctx.createGain(), out = ctx.createDynamicsCompressor();
  verb.buffer = ir; wet.gain.value = 0.35;
  out.threshold.value = -10; out.knee.value = 8; out.ratio.value = 8; out.attack.value = 0.005; out.release.value = 0.12;
  // make-up gain: cutting bass removes most of the energy, so lift the rest to keep the loudness
  const makeup = ctx.createGain();
  top.connect(makeup); makeup.connect(out); makeup.connect(verb).connect(wet).connect(out);
  // safety limiter: transparent below 0.8, rounds off spikes the compressor misses
  const pre = ctx.createGain(), clip = ctx.createWaveShaper();
  pre.gain.value = 0.5; // the shaper only accepts -1..1, so feed it at half level
  clip.curve = Float32Array.from({ length: 2049 }, (_, i) => {
    const v = (i / 1024 - 1) * 2, a = Math.abs(v);
    return a <= 0.8 ? v : Math.sign(v) * (0.8 + 0.18 * Math.tanh((a - 0.8) / 0.18));
  });
  out.connect(pre).connect(clip);
  const chain = { bass, out: clip, comp: out, whine, setLowcut(hz) {
    const t = ctx.currentTime;
    [hp, hp2, vbHp, vbHp2].forEach((f) => f.frequency.setTargetAtTime(hz, t, 0.05));
    vbLow.frequency.setTargetAtTime(hz * 1.6, t, 0.05);
    vbGain.gain.setTargetAtTime(clamp((hz - 45) / 110, 0, 1) * 0.55, t, 0.05); // more fake bass the more real bass is cut
    bass.frequency.setTargetAtTime(Math.max(130, hz * 1.5), t, 0.05); // keep the bass boost above the cut-off
    makeup.gain.setTargetAtTime(Math.pow(10, clamp((hz - 40) * 0.08, 0, 9) / 20), t, 0.05);
  } };
  chain.setLowcut(cfg.lowcut);
  return chain;
}

async function initAudio() {
  if (A.ctx) { await A.ctx.resume(); return; }
  const ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'interactive' });
  await ctx.audioWorklet.addModule('engine-worklet.js');
  const node = new AudioWorkletNode(ctx, 'engine', { numberOfInputs: 0, outputChannelCount: [2] });
  A.ctx = ctx; A.node = node;
  const mix = ctx.createGain();
  node.connect(mix);
  A.sampler = createSampler(ctx, mix);
  A.mix = mix;
  A.chain = masterChain(ctx, mix);
  A.dest = ctx.createMediaStreamDestination();
  routeAudio();
  selectEngine();
  sendAudioSettings();
  if ('mediaSession' in navigator) {
    navigator.mediaSession.metadata = new MediaMetadata({ title: 'Engine sound', artist: 'OBD Engine' });
    navigator.mediaSession.setActionHandler('pause', () => setMute(true));
    navigator.mediaSession.setActionHandler('play', () => setMute(false));
  }
}

function routeAudio() {
  if (!A.node) return;
  const out = A.chain.out;
  out.disconnect();
  if (cfg.bg) {
    out.connect(A.dest);
    A.el.srcObject = A.dest.stream;
    A.el.play().catch((e) => log('audio el: ' + e.message));
  } else {
    A.el.pause(); A.el.srcObject = null;
    out.connect(A.ctx.destination);
  }
}

// switch voice: recorded loops or the built-in synth
function selectEngine() {
  if (!A.node) return;
  A.node.port.postMessage({ profile: cfg.engine });
  const recorded = !!SAMPLE_SETS[cfg.engine];
  A.chain.bass.gain.value = recorded ? cfg.bass * 0.5 : cfg.bass;
  A.sampler.select(cfg.engine).catch((e) => { log(e.message); setStatus('Could not load sounds. Check your internet and pick the engine again.', 'err'); });
}

function sendAudioSettings() {
  if (!A.node) return;
  A.chain.bass.gain.value = SAMPLE_SETS[cfg.engine] ? cfg.bass * 0.5 : cfg.bass;
  A.node.port.postMessage({ vol: cfg.vol, rasp: cfg.rasp, burble: cfg.burble });
}

function setMute(m) {
  V.muted = m;
  $('#mute').textContent = m ? 'Unmute' : 'Mute';
}

let wasMoving = false;
function showLink() {
  const linked = !!(obd && obd.alive);
  $('#connect').hidden = linked;
  $('#allDevRow').hidden = linked;
  $('#demo').hidden = linked;
  $('#linked').hidden = !linked;
  if (linked) $('#linked').textContent = (V.source === 'obd' ? '✓ Connected to ' : 'Connecting to ') + (obd.dev.name || 'reader');
  $('#stop').hidden = !linked && !demo.on;
}

// one gear change: sound now, and for downshifts a short rev-match blip
function gearChange(dir, now) {
  if (cfg.shifts === 'off' || !A.node || now - (V.shiftAt || 0) < (dir === 'up' ? 900 : 1500)) return;
  V.shiftAt = now;
  if (dir === 'down') V.blipAt = now;
  if (SAMPLE_SETS[cfg.engine]) { if (cfg.engine !== 'train') A.sampler.shift(dir, cfg.shifts === 'sport'); }
  else if (dir === 'up') A.node.port.postMessage({ shift: true });
}
// extra revs (and throttle) during a downshift blip: quick rise, slower fall
function blip(now) {
  const t = (now - (V.blipAt ?? -1e9)) / 1000;
  if (t > 0.7 || cfg.engine === 'train') return 0;
  return (cfg.shifts === 'sport' ? 1100 : 550) * (t < 0.12 ? t / 0.12 : Math.max(0, 1 - (t - 0.12) / 0.58));
}

// 25 Hz: turn vehicle data into synth parameters
function audioTick() {
  showLink();
  // air brakes hiss when the truck comes to a stop
  if (V.source && !V.muted && wasMoving && V.speed === 0) A.sampler && A.sampler.play('brake');
  if (V.speed > 8) wasMoving = true; else if (V.speed === 0 || V.speed === null) wasMoving = false;
  const now = performance.now();
  // dead-reckon RPM between OBD samples
  let rpm = V.rpm;
  if (V.source === 'obd') {
    const since = Math.min(0.25, (now - V.rpmAt) / 1000);
    rpm = Math.max(0, V.rpm + V.rpmVel * since);
    if (now - V.rpmAt > 900) rpm = 0; // no fresh RPM (engine off) -> silence
  }
  V.rpmShown = rpm;

  // throttle "effort" 0..1 from throttle position and engine load
  let eff = 0;
  if (V.thr !== null) {
    V.thrMin = Math.min(V.thrMin, V.thr);
    V.thrMax = Math.max(V.thrMax, V.thr);
    const span = Math.max(V.thrMax - V.thrMin, 35);
    const t = clamp((V.thr - V.thrMin) / span, 0, 1);
    const l = V.load !== null ? clamp((V.load - 15) / 70, 0, 1) : t;
    eff = V.load !== null ? t * 0.75 + l * 0.25 : t;
  } else if (V.load !== null) {
    eff = clamp((V.load - 20) / 70, 0, 1);
  } else {
    eff = clamp(V.rpmVel / 4000 + 0.15, 0, 1); // last resort: accelerating = effort
  }
  V.effort = eff;

  // lift-off detection -> overrun pops / blow-off
  V.effortHist.push([now, eff]);
  while (V.effortHist.length && now - V.effortHist[0][0] > 500) V.effortHist.shift();
  const peak = Math.max(...V.effortHist.map((h) => h[1]));
  if (eff > 0.45) V.lastHard = now;
  if (peak > 0.5 && eff < 0.1 && V.liftArmed !== false) {
    A.node && A.node.port.postMessage({ blow: true });
    V.liftArmed = false;
  }
  if (eff > 0.3) V.liftArmed = true;
  if (V.popArmed && peak > 0.22 && eff < 0.12 && rpm > 1200 && A.sampler && !V.muted && SAMPLE_SETS[cfg.engine]) {
    A.sampler.crackle(cfg.burble * clamp(peak * 1.4, 0.35, 1));
    V.popArmed = false;
  }
  if (eff > 0.2) V.popArmed = true;
  const sinceHard = (now - V.lastHard) / 1000;
  const coasting = eff < 0.15 && rpm > 1200 && (V.speed ?? 20) > 8;
  const idling = rpm > 400 && rpm <= 1200 && eff < 0.15;
  const target = coasting ? (sinceHard < 5 ? 1 : 0.5) : idling ? 0.06 : 0;
  V.burbleAmt += (target - V.burbleAmt) * (target > V.burbleAmt ? 0.15 : 0.08);

  // start-up sound after real silence only, so stop/start at lights doesn't replay it
  const running = !!V.source && rpm > 300;
  if (running) {
    if (cfg.startup && now - (V.ranAt ?? -1e9) > 45000 && A.node) {
      if (SAMPLE_SETS[cfg.engine]) A.sampler.start(); else A.node.port.postMessage({ start: true });
    }
    V.ranAt = now;
  }
  // gear change: revs fall sharply while driving under power
  V.rpmHist = (V.rpmHist || []).filter((h) => now - h[0] < 450);
  V.rpmHist.push([now, rpm]);
  if (running && gearbox.gear === null && !rev.on && V.speed > 8 && peak > 0.2 &&
      Math.max(...V.rpmHist.map((h) => h[1])) - rpm > 500) {
    V.rpmHist = [];
    gearChange('up', now);
  }

  // gear: from the simulator in demo mode, otherwise estimated
  if (V.source === 'demo') gearbox.gear = V.speed > 3 ? demo.gear : null;
  else if (V.source) estimateGear(rpm, V.speed); else gearbox.gear = null;
  detectReverse(now, V.speed);
  const gear = rev.on ? null : gearbox.gear, kmh = V.speed || 0;
  if (A.ctx) reverseSound(kmh, !V.muted && !!V.source && rpm > 200);
  // low gears pull harder, tall gears sound relaxed; easy highway cruising is a bit quieter
  const top = car().gears.length;
  const pull = gear === null ? 1 : 1.18 - 0.36 * ((gear - 1) / (top - 1));
  const tone = clamp(eff * pull, 0, 1);
  const cruise = 1 - 0.25 * clamp((kmh - 60) / 50, 0, 1) * (1 - eff);
  // gear changes reported by the estimator
  if (running && gear !== null && V.lastGear != null && gear !== V.lastGear && kmh > 8) gearChange(gear > V.lastGear ? 'up' : 'down', now);
  const extra = blip(now);
  // pull-away: from a standstill, while in 1st or 2nd, the engine works hard and sounds more like a truck
  if (kmh <= 2) V.fromStop = true;
  if (kmh > 50 || (gear !== null && gear >= 3)) V.fromStop = false;
  if (running && gear !== null && V.lastGear != null && gear > V.lastGear && V.launch > 0.2 && cfg.shifts === 'off') A.sampler && A.sampler.dip(gear);
  if (gear !== null) V.lastGear = gear; else if (kmh < 6) V.lastGear = null;
  const pushing = clamp((eff - cfg.launchLo) / Math.max(0.1, cfg.launchHi - cfg.launchLo), 0, 1);
  const lowGear = gear === null ? 1 : gear === 1 ? 1 : gear === 2 ? 0.65 : 0;
  const launchT = running && !rev.on && V.fromStop && kmh < 50 && rpm > 850
    ? cfg.launch * (0.25 + 0.75 * pushing) * lowGear * (1 - clamp((kmh - 30) / 20, 0, 1)) * (eff > cfg.launchLo * 0.6 ? 1 : 0) : 0;
  V.launch = (V.launch || 0) + (launchT - (V.launch || 0)) * (launchT > (V.launch || 0) ? 0.25 : 0.06);
  // louder as you go faster, to stay above road noise
  V.spdGain = 1 - cfg.spdVol * 0.85 * (1 - clamp(kmh / Math.max(20, cfg.spdTop), 0, 1));

  if (A.node) {
    const recorded = !!SAMPLE_SETS[cfg.engine];
    const audible = !V.muted && !!V.source && rpm > 200;
    const g = V.spdGain * (1 + 0.3 * V.launch) * (calib.duck ?? 1);
    A.node.port.postMessage({
      rpm: (rpm + extra) * cfg.pitch, eff: Math.max(tone, extra / 1400, Math.min(1, tone + V.launch * 0.35)), burbleAmt: V.burbleAmt,
      gain: !recorded && audible ? g : 0,
    });
    // the train chuffs with road speed, not engine revs
    const voiceRpm = cfg.engine === 'train' && V.speed !== null ? Math.min(4600, 850 + kmh * 42) : rpm;
    const asRecorded = cfg.engine === 'v8real' || cfg.engine === 't4real';
    A.sampler.update({ rpm: voiceRpm + extra, eff: Math.max(asRecorded ? eff : tone, extra / 1400, Math.min(1, (asRecorded ? eff : tone) + V.launch * 0.3)), on: recorded && audible,
      vol: cfg.vol * g * (asRecorded ? 1 : cruise) * (rev.on ? 0.5 : 1), pitch: cfg.pitch / 0.85, burble: V.burbleAmt * cfg.burble, launch: V.launch });
    // intake whine: rises with revs, loudest when pulling away and at low speed
    const lowSpd = 1 - clamp((kmh - 25) / 40, 0, 1);
    A.chain.whine(500 + rpm * 0.75, audible && cfg.engine !== 'train' ? cfg.whine * cfg.vol * g * 0.05 * (0.15 + 0.5 * eff * lowSpd + 1.1 * V.launch) : 0);
  }
}

// ---------- ELM327 over BLE ----------
const BLE_SERVICES = [0xfff0, 0xffe0, 0xffe5, 0xffb0, 0xfee0, 0x18f0,
  '000018f0-0000-1000-8000-00805f9b34fb',
  'e7810a71-73ae-499d-8c15-faa9aef0c3f2',
  '49535343-fe7d-4ae5-8fa9-9fafd205e455',
  'ba11f08c-5f14-0b0d-1080-007cbe238851'];

const short = (u) => u.replace(/^0000(\w{4})-0000-1000-8000-00805f9b34fb$/, '$1');

class Obd {
  constructor() {
    this.dec = new TextDecoder(); this.enc = new TextEncoder();
    this.buf = ''; this.pending = null; this.q = Promise.resolve(); this.alive = false; this.cw = null; this.noResp = false;
  }
  async connect(device) {
    this.dev = device;
    const server = await device.gatt.connect();
    const notifies = [], writes = [];
    for (const svc of await server.getPrimaryServices()) {
      let chars = [];
      try { chars = await svc.getCharacteristics(); } catch (e) { continue; }
      for (const c of chars) {
        const p = c.properties;
        const flags = ['read', 'write', 'writeWithoutResponse', 'notify', 'indicate'].filter((k) => p[k]);
        log(`chr ${short(c.uuid)} (svc ${short(svc.uuid)}) ${flags.join(',')}`);
        if (p.notify || p.indicate) notifies.push(c);
        if (p.write || p.writeWithoutResponse) writes.push(c);
      }
    }
    for (const c of notifies) {
      try {
        await c.startNotifications();
        c.addEventListener('characteristicvaluechanged', (e) => this.onNotify(e));
      } catch (e) { log(`notify ${short(c.uuid)}: ${e.message}`); }
    }
    this.alive = true;
    await this.findWriter(writes);
  }
  // Try each writable characteristic until the reader actually answers.
  async findWriter(writes) {
    // write-only characteristics first, the usual TX side of a BLE serial link
    writes.sort((a, b) => Number(a.properties.notify) - Number(b.properties.notify));
    for (const c of writes) {
      for (const noResp of [true, false]) {
        if (noResp ? !c.properties.writeWithoutResponse : !c.properties.write) continue;
        this.cw = c; this.noResp = noResp;
        try {
          const r = await this.send('ATI', 2000);
          log(`using ${short(c.uuid)}: ${r.replace(/\n/g, ' ')}`);
          return;
        } catch (e) { log(`no answer on ${short(c.uuid)}${noResp ? ' (no response)' : ''}`); }
      }
    }
    this.alive = false;
    throw new Error('reader did not answer. Unplug it, plug it back in and retry');
  }
  onNotify(e) {
    this.buf += this.dec.decode(e.target.value);
    const i = this.buf.indexOf('>');
    if (i >= 0) {
      const r = this.buf.slice(0, i); this.buf = this.buf.slice(i + 1);
      if (this.pending) {
        clearTimeout(this.pending.t);
        const p = this.pending; this.pending = null;
        p.res(r.replace(/\r/g, '\n').trim());
      }
    }
  }
  async write(str) {
    const data = this.enc.encode(str);
    for (let i = 0; i < data.length; i += 20) {
      const chunk = data.slice(i, i + 20);
      if (this.noResp) await this.cw.writeValueWithoutResponse(chunk);
      else await this.cw.writeValue(chunk);
    }
  }
  // one command at a time: polling and code reading share the link
  send(cmd, timeout = 2500) {
    const p = this.q.then(() => this.sendNow(cmd, timeout));
    this.q = p.catch(() => {});
    return p;
  }
  sendNow(cmd, timeout) {
    return new Promise((res, rej) => {
      if (this.pending) return rej(new Error('busy'));
      const t = setTimeout(() => { this.pending = null; rej(new Error('timeout ' + cmd)); }, timeout);
      this.pending = { res, t };
      this.buf = '';
      this.write(cmd + '\r').catch((e) => { clearTimeout(t); this.pending = null; rej(e); });
    });
  }
  disconnect() { this.alive = false; try { this.dev.gatt.disconnect(); } catch (e) { /* */ } }
}

function parsePid(resp, pid) {
  const lines = resp.split('\n').map((l) => l.trim()).filter((l) => /^[0-9A-Fa-f ]+$/.test(l));
  const c = lines.join('').replace(/ /g, '').toUpperCase();
  const k = c.indexOf('41' + pid);
  if (k < 0) return null;
  const h = c.slice(k + 4), b = [];
  for (let i = 0; i + 1 < h.length; i += 2) b.push(parseInt(h.substr(i, 2), 16));
  return b.length ? b : null;
}

let obd = null, session = 0;

async function connectObd() {
  if (!navigator.bluetooth) {
    setStatus('Web Bluetooth not available. Use Chrome on Android over HTTPS.', 'err'); return;
  }
  stopDemo();
  await initAudio();
  let dev;
  try {
    const which = $('#allDev').checked
      ? { acceptAllDevices: true }
      : { filters: ['vLinker', 'VLinker', 'V-LINK', 'Vlink', 'IOS-Vlink', 'Android-Vlink', 'OBD'].map((namePrefix) => ({ namePrefix })) };
    dev = await navigator.bluetooth.requestDevice({ ...which, optionalServices: BLE_SERVICES });
    log('picked: ' + (dev.name || '(no name)'));
  } catch (e) { log('chooser: ' + e.message); return; }
  const my = ++session;
  const attempt = async (n) => {
    setStatus(n ? `Reconnecting (${n})…` : 'Connecting to ' + (dev.name || 'reader') + '…', 'warn');
    obd = new Obd();
    await obd.connect(dev);
    dev.addEventListener('gattserverdisconnected', onDisc);
  };
  const onDisc = async () => {
    dev.removeEventListener('gattserverdisconnected', onDisc);
    if (my !== session) return;
    obd.alive = false; V.source = null;
    for (let n = 1; n <= 4 && my === session; n++) {
      try { await sleep(1500); await attempt(n); await initElm(my); pollLoop(my); return; } catch (e) { log('reconnect: ' + e.message); }
    }
    if (my === session) setStatus('Reader disconnected', 'err');
  };
  try {
    await attempt(0);
    await initElm(my);
    pollLoop(my);
  } catch (e) {
    log('connect: ' + e.message);
    const name = dev.name || 'unnamed device';
    setStatus(/no services/i.test(e.message)
      ? `"${name}" has no reader channel. If there is another vLinker entry, try that one.`
      : `Connect to "${name}" failed: ${e.message}`, 'err');
    if (obd) obd.disconnect();
  }
}

async function initElm(my) {
  setStatus('Initialising reader…', 'warn');
  const cmds = [['ATZ', 4000], ['ATE0'], ['ATL0'], ['ATS0'], ['ATH0'], ['ATAT1'], ['ATSP0']];
  for (const [c, t] of cmds) {
    try { const r = await obd.send(c, t || 2500); log(`> ${c}\n< ${r.replace(/\n/g, ' ')}`); }
    catch (e) { log(`> ${c} failed: ${e.message}`); if (c === 'ATZ') await sleep(500); }
  }
  // first query triggers protocol auto-detect (needs ignition on)
  setStatus('Looking for the car (ignition on)…', 'warn');
  for (let i = 0; i < 6 && my === session; i++) {
    try {
      const r = await obd.send('010C', 12000);
      log('< ' + r.replace(/\n/g, ' '));
      if (parsePid(r, '0C')) break;
    } catch (e) { log(e.message); }
    await sleep(500);
  }
}

async function pollLoop(my) {
  V.source = 'obd';
  setStatus('Live — ' + (obd.dev.name || 'reader'), 'ok');
  const slow = ['0B', '05', '0B', '0F', '0B', '2F', '0B', '33', '0B', 'RV'];
  const seq = ['0C', '11', '0C', '0D', '0C', '04', '0C', '0D', '0C', 'slow'];
  let n = 0;
  const fails = {};
  let i = 0, ok = 0;
  let one = '1'; // "one reply expected": the reader answers without waiting for more
  while (my === session && obd.alive) {
    let pid = seq[i++ % seq.length];
    if (pid === 'slow') pid = slow[n++ % slow.length];
    if ((fails[pid] || 0) >= 4 && pid !== '0C' && i % 60 !== 0) { await sleep(0); continue; }
    try {
      if (pid === 'RV') { // battery voltage, measured by the reader itself
        const v = parseFloat(await obd.send('ATRV', 2500));
        if (v > 0) V.volts = v;
        continue;
      }
      const r = await obd.send('01' + pid + one, 2500);
      if (one && r.trim().endsWith('?')) { one = ''; continue; }
      const b = parsePid(r, pid);
      if (!b) { fails[pid] = (fails[pid] || 0) + 1; if (pid === '0C') { setRpmSample(0); V.rpmVel = 0; setStatus('No RPM from car — ignition on / engine running?', 'warn'); await sleep(300); } continue; }
      fails[pid] = 0;
      if (pid === '0C' && b.length >= 2) { setRpmSample((b[0] * 256 + b[1]) / 4); if (!ok++) setStatus('Live — ' + (obd.dev.name || 'reader'), 'ok'); }
      else if (pid === '0D') V.speed = b[0];
      else if (pid === '11') V.thr = b[0] * 100 / 255;
      else if (pid === '04') V.load = b[0] * 100 / 255;
      else if (pid === '05') V.coolant = b[0] - 40;
      else if (pid === '0B') V.map = b[0];
      else if (pid === '0F') V.intake = b[0] - 40;
      else if (pid === '2F') V.fuel = b[0] * 100 / 255;
      else if (pid === '33') V.baro = b[0];
    } catch (e) {
      log(e.message);
      if (!obd.alive) break;
      await sleep(200);
    }
  }
}

// forget the last readings so they can't leak into the next session
function resetReadings() {
  Object.assign(V, { rpm: 0, rpmVel: 0, rpmAt: 0, speed: null, thr: null, load: null, coolant: null,
    map: null, baro: null, intake: null, fuel: null, volts: null, speedG: 0, thrMin: 100, thrMax: 0 });
}

function disconnectAll() {
  session++;
  if (obd) obd.disconnect();
  V.source = null; stopDemo(); resetReadings();
  setStatus('Not connected', '');
}

// ---------- demo simulator ----------
const demo = { on: false, timer: null, speed: 0, gear: 1, rpm: 900, thr: 0, auto: false, t0: 0 };
const RATIO = [0, 120, 72, 50, 38, 30, 25]; // rpm per km/h
const ACCEL = [0, 24, 17, 12.5, 9.5, 7.5, 6];

function startDemo() {
  if (obd) { session++; obd.disconnect(); }
  resetReadings();
  demo.on = true; demo.speed = 0; demo.gear = 1; demo.rpm = 900; V.source = 'demo';
  V.thr = 0; V.load = 25; V.coolant = 88; V.intake = 31; V.fuel = 62; V.volts = 14.1; V.baro = 101; V.thrMin = 0; V.thrMax = 100;
  $('#demoBox').hidden = false;
  setStatus('Demo mode — no car needed', 'ok');
  let last = performance.now();
  demo.timer = setInterval(() => {
    const now = performance.now(), dt = Math.min(0.1, (now - last) / 1000); last = now;
    let thr = parseFloat($('#thr').value) / 100;
    if (demo.auto) {
      const t = ((now - demo.t0) / 1000) % 22;
      thr = t < 7 ? 1 : t < 10 ? 0 : t < 14 ? 0.25 : t < 17 ? 0.9 : t < 20 ? 0 : 0.1;
      $('#thr').value = thr * 100;
    }
    demo.thr = thr;
    const idle = 850, red = car().redline;
    const accel = demo.gear > 0 ? ACCEL[demo.gear] : 0;
    demo.speed += (thr * accel - (2.2 + demo.speed * 0.025) * (1 - thr * 0.8)) * dt;
    demo.speed = Math.max(0, demo.speed);
    let coupled = demo.speed * RATIO[demo.gear];
    if (demo.gear === 1 && demo.speed < 18) coupled = Math.max(coupled, idle + thr * 3600);
    const target = Math.max(idle, coupled);
    demo.rpm += (target - demo.rpm) * (1 - Math.exp(-dt * (thr > 0.5 ? 9 : 5)));
    if (demo.rpm > red - 500 && demo.gear < 6) { demo.gear++; demo.rpm *= 0.68; }
    else if (demo.gear > 1 && ((demo.speed * RATIO[demo.gear - 1] < red - 800 && demo.rpm < 1400) || (thr > 0.8 && demo.rpm < 2600))) { demo.gear--; demo.rpm = Math.min(red, demo.speed * RATIO[demo.gear]); }
    const r = Math.min(red, demo.rpm);
    setRpmSample(Math.round(r / 4) * 4);
    V.speed = Math.round(demo.speed);
    V.map = 35 + thr * 150;
    V.thr = 5 + thr * 90; V.thrMin = 5; V.thrMax = 95;
    V.load = clamp(20 + thr * 70 - (demo.rpm > 1500 && thr < 0.05 ? 15 : 0), 5, 100);
  }, 40);
}

function stopDemo() {
  if (demo.timer) clearInterval(demo.timer);
  demo.timer = null; demo.on = false; demo.auto = false;
  $('#demoBox').hidden = true;
  $('#auto').classList.remove('on');
  if (V.source === 'demo') V.source = null;
}

// ---------- UI ----------
function setStatus(msg, kind) {
  $('#status').textContent = msg;
  $('#dot').className = 'dot ' + (kind || '');
}

const chips = $('#engines');
ENGINES.forEach(([k, n]) => {
  const b = document.createElement('button');
  b.className = 'chip'; b.textContent = n; b.dataset.k = k;
  b.onclick = () => { cfg.engine = k; saveCfg(); markEngine(); selectEngine(); };
  chips.appendChild(b);
});
function markEngine() { chips.querySelectorAll('.chip').forEach((b) => b.classList.toggle('on', b.dataset.k === cfg.engine)); }
markEngine();

const sel = $('#car');
Object.entries(CARS).forEach(([k, c]) => sel.add(new Option(c.name, k)));
sel.value = cfg.car;
sel.onchange = () => {
  cfg.car = sel.value;
  if (car().engine) cfg.engine = car().engine;
  saveCfg(); markEngine(); selectEngine();
};

function showSliderText() {
  const sp = (k) => (imperial() ? Math.round(k / 1.609) + ' mph' : Math.round(k) + ' km/h');
  $('#lowcutTxt').textContent = `Nothing below ${cfg.lowcut} Hz. Raise it if your speakers rattle or distort.`;
  $('#spdTxt').textContent = cfg.spdVol < 0.02 ? 'Same volume at every speed.'
    : `${Math.round(100 - cfg.spdVol * 85)}% volume when stopped, full volume at ${sp(cfg.spdTop)}.`;
}
function syncSliders() {
  ['vol', 'bass', 'pitch', 'rasp', 'burble', 'whine', 'launch', 'lowcut', 'spdVol', 'spdTop'].forEach((k) => { $('#' + k).value = cfg[k]; });
  showSliderText();
}
['vol', 'bass', 'pitch', 'rasp', 'burble', 'whine', 'launch', 'lowcut', 'spdVol', 'spdTop'].forEach((key) => {
  const el = $('#' + key);
  el.oninput = () => {
    cfg[key] = parseFloat(el.value); saveCfg(); sendAudioSettings(); showSliderText();
    if (key === 'lowcut' && A.chain) A.chain.setLowcut(cfg.lowcut);
  };
});
window.addEventListener('load', syncSliders);
$('#shifts').value = cfg.shifts;
$('#shifts').onchange = (e) => { cfg.shifts = e.target.value; saveCfg(); };
['startup', 'reverse'].forEach((k) => {
  const el = $('#' + k + 'Fx');
  el.checked = cfg[k];
  el.onchange = () => { cfg[k] = el.checked; saveCfg(); };
});
$('#bg').checked = cfg.bg;
$('#bg').onchange = (e) => { cfg.bg = e.target.checked; saveCfg(); routeAudio(); };

$('#horn').onclick = $('#dashHorn').onclick = async () => {
  if (V.muted) return;
  await initAudio();
  await A.sampler.loaded;
  A.sampler.play('horn');
};
$('#connect').onclick = connectObd;
$('#demo').onclick = async () => { await initAudio(); startDemo(); keepAwake(); };
$('#stop').onclick = disconnectAll;
$('#mute').onclick = () => setMute(!V.muted);
$('#auto').onclick = () => { demo.auto = !demo.auto; demo.t0 = performance.now(); $('#auto').classList.toggle('on', demo.auto); };
$('#logBtn').onclick = () => { logEl.hidden = !logEl.hidden; };
$('#connect').addEventListener('click', keepAwake);

let wl = null;
async function keepAwake() {
  try { if ('wakeLock' in navigator) wl = await navigator.wakeLock.request('screen'); } catch (e) { /* */ }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && V.source) keepAwake(); });

// gauge
const cv = $('#gauge'), g = cv.getContext('2d');
function draw() {
  const dpr = window.devicePixelRatio || 1;
  const w = cv.clientWidth, h = cv.clientHeight;
  if (cv.width !== w * dpr) { cv.width = w * dpr; cv.height = h * dpr; }
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  const cx = w / 2, cy = h * 0.55, R = Math.min(w, h * 1.1) * 0.42;
  const max = Math.ceil(Math.max(car().redline, V.maxRpm * 1.05) / 1000) * 1000;
  const a0 = Math.PI * 0.75, span = Math.PI * 1.5;
  const rpm = V.rpmShown || 0;
  g.lineCap = 'round';
  g.lineWidth = 14; g.strokeStyle = '#1b2027';
  g.beginPath(); g.arc(cx, cy, R, a0, a0 + span); g.stroke();
  const frac = clamp(rpm / max, 0, 1);
  g.strokeStyle = rpm > car().redline * 0.9 ? '#ff5a4d' : '#ffb020';
  g.beginPath(); g.arc(cx, cy, R, a0, a0 + span * frac); g.stroke();
  g.fillStyle = '#7d8794'; g.font = '12px system-ui'; g.textAlign = 'center'; g.textBaseline = 'middle';
  for (let k = 0; k <= max; k += 1000) {
    const a = a0 + span * (k / max), r = R - 26;
    g.fillText(k / 1000, cx + Math.cos(a) * r, cy + Math.sin(a) * r);
  }
  g.fillStyle = '#f3f5f7'; g.font = `600 ${Math.round(R * 0.46)}px system-ui`;
  g.fillText(Math.round(rpm), cx, cy - 2);
  g.fillStyle = '#7d8794'; g.font = '13px system-ui';
  g.fillText(rev.on ? 'RPM · reverse' : gearbox.gear ? 'RPM · gear ' + gearbox.gear : 'RPM', cx, cy + R * 0.3);
  const f = (v, d = 0) => (v === null || v === undefined ? '–' : v.toFixed(d));
  $('#vSpeed').textContent = f(spd(V.speed));
  $('#uSpeed').textContent = imperial() ? 'mph' : 'km/h';
  $('#uTemp').textContent = imperial() ? 'coolant °F' : 'coolant °C';
  $('#vThr').textContent = f(V.thr);
  $('#vLoad').textContent = f(V.load);
  $('#vCool').textContent = f(tmp(V.coolant));
  $('#vEff').style.width = Math.round(V.effort * 100) + '%';
  requestAnimationFrame(draw);
}
window.addEventListener('load', () => requestAnimationFrame(draw));
setInterval(audioTick, 40);

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
