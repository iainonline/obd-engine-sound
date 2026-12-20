'use strict';
// Sample-based engine voice: seamless loops at idle / mid / high revs, crossfaded and
// pitched to the live RPM. Clips in sounds/ were generated with Stable Audio 2.5.

// each layer: [file, loop start s, loop end s, rpm the clip is treated as recorded at]
// optional: pops (overrun crackle), horn / brake / start as [file, from s, length s]
const SAMPLE_SETS = {
  v8real: { pops: true, cyl: 8, idle: ['v8_idle', 5.8, 11.2, 850], mid: ['v8_mid', 1.6, 8.6, 2600], high: ['v8_high', 4.8, 7.0, 4400] },
  t4real: { pops: true, cyl: 4, idle: ['t4_idle', 8.3, 11.7, 850], mid: ['t4_mid', 4.4, 6.4, 2600], high: ['t4_high', 5.9, 7.9, 4400] },
  truck: { cyl: 6, idle: ['tk_idle_2', 8.5, 14.5, 850], mid: ['tk_mid_1', 4.2, 10.2, 2600], high: ['tk_high_1', 2.2, 8.2, 4400],
    horn: ['tk_horn', 11.3, 2.2], brake: ['tk_air', 15.4, 1.8], start: ['tk_start', 0, 5] },
  // Iain's van: the turbo-4 recordings played a little deeper, with some diesel-truck grunt always mixed in
  van: { pops: true, cyl: 4, deeper: 1.12, grunt: 0.3, idle: ['t4_idle', 8.3, 11.7, 850], mid: ['t4_mid', 4.4, 6.4, 2600], high: ['t4_high', 5.9, 7.9, 4400] },
  train: { cyl: 2, gain: 1.6, open: true, idle: ['tr_idle_2', 11.7, 17.7, 850], mid: ['tr_mid_2', 7.4, 13.4, 2600], high: ['tr_high_1', 1.2, 7.2, 4400],
    horn: ['tr_horn', 0.1, 2.6], start: ['tr_horn', 0.1, 2.6] },
};

const smooth = (v, a, b) => { const t = Math.min(1, Math.max(0, (v - a) / (b - a))); return t * t * (3 - 2 * t); };

// cut [from, to] and fold the tail into the head so the loop has no seam
function makeLoop(ctx, buf, from, to, fade = 0.3) {
  const sr = buf.sampleRate, a = Math.floor(from * sr), n = Math.floor(Math.min(to, buf.duration) * sr) - a;
  const x = Math.min(Math.floor(fade * sr), n >> 2), out = ctx.createBuffer(buf.numberOfChannels, n - x, sr);
  let energy = 0;
  for (let ch = 0; ch < buf.numberOfChannels; ch++) {
    const s = buf.getChannelData(ch).subarray(a, a + n), d = out.getChannelData(ch);
    for (let i = 0; i < n - x; i++) {
      d[i] = i < x ? s[i] * Math.sin((i / x) * Math.PI / 2) + s[n - x + i] * Math.cos((i / x) * Math.PI / 2) : s[i];
      energy += d[i] * d[i];
    }
  }
  const k = 0.2 / (Math.sqrt(energy / (out.length * out.numberOfChannels)) || 1); // level match the layers
  for (let ch = 0; ch < out.numberOfChannels; ch++) { const d = out.getChannelData(ch); for (let i = 0; i < d.length; i++) d[i] *= k; }
  return out;
}

// Overrun pops, built the way a real one happens: unburnt fuel ignites in the exhaust, giving a
// near-instant crack (a few ms of broadband pressure), then the pipe rings at its resonances for
// a few tens of ms. No low sine thump, so they stay crisp on small speakers instead of booming.
function makeBangs(ctx, buf, count = 12) {
  const sr = ctx.sampleRate, out = [];
  for (let k = 0; k < count; k++) {
    const len = Math.floor(sr * (0.09 + 0.07 * Math.random())), b = ctx.createBuffer(1, len, sr), d = b.getChannelData(0);
    const crackLen = sr * (0.002 + 0.004 * Math.random());          // the crack itself: 2-6 ms
    const pipes = [190 + Math.random() * 90, 430 + Math.random() * 160, 900 + Math.random() * 400]; // pipe modes
    const ring = pipes.map((f, j) => {
      const w = 2 * Math.PI * f / sr, r = Math.exp(-1 / (sr * (0.035 - j * 0.009)));
      return { w, r, k: (1 - r) * 2 * Math.sin(w) * 40 * (1 - j * 0.25), y1: 0, y2: 0 }; // k normalises the resonance gain
    });
    let hp = 0, prev = 0, peak = 0;
    for (let i = 0; i < len; i++) {
      const nz = Math.random() * 2 - 1;
      hp = 0.85 * (hp + nz - prev); prev = nz;                       // brighten the noise
      const exc = i < crackLen ? hp * (1 - i / crackLen) * (i < 12 ? i / 12 : 1) : 0;
      let s = exc * 0.9;
      for (const m of ring) { const y = exc * m.k + 2 * m.r * Math.cos(m.w) * m.y1 - m.r * m.r * m.y2; m.y2 = m.y1; m.y1 = y; s += y; }
      s += hp * 0.08 * Math.exp(-i / (sr * 0.018));                  // hiss of gas leaving the tailpipe
      d[i] = Math.tanh(s * 2.2) * Math.min(1, (len - i) / (sr * 0.01));
      peak = Math.max(peak, Math.abs(d[i]));
    }
    for (let i = 0; i < len; i++) d[i] *= 0.8 / (peak || 1);
    out.push(b);
  }
  return out;
}

function createSampler(ctx, dest) {
  const bq = (type, f, gain = 0, Q = 1) => { const b = ctx.createBiquadFilter(); b.type = type; b.frequency.value = f; b.gain.value = gain; b.Q.value = Q; return b; };
  const tone = ctx.createBiquadFilter(), level = ctx.createGain(), duck = ctx.createGain();
  tone.type = 'lowpass'; level.gain.value = 0;
  // character without bass (the way racing games do it):
  //  - on-load "bark": mids and presence come up with throttle, so working hard sounds different from cruising
  //  - order peaks: narrow boosts that follow the 2nd-4th harmonics of the firing note, so the engine's
  //    pitch reads clearly on small speakers
  //  - idle shelf: less low end at idle, where loops are boomiest
  const bark = bq('peaking', 1100, 0, 1), sheen = bq('highshelf', 2500, 0), idleShelf = bq('lowshelf', 160, 0);
  const orders = [2, 3, 4].map(() => bq('peaking', 200, 0, 5));
  let node = tone;
  for (const f of [idleShelf, bark, sheen, ...orders]) { node.connect(f); node = f; }
  node.connect(duck).connect(level).connect(dest);
  // intake roar: filtered noise that pulses with each firing
  const nb = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate), nd = nb.getChannelData(0);
  for (let i = 0; i < nd.length; i++) nd[i] = Math.random() * 2 - 1;
  const roarSrc = ctx.createBufferSource(), roarBand = bq('bandpass', 800, 0, 2), roarGain = ctx.createGain(), roarPulse = ctx.createGain(), pulseOsc = ctx.createOscillator(), pulseDepth = ctx.createGain();
  roarSrc.buffer = nb; roarSrc.loop = true; roarGain.gain.value = 0; roarPulse.gain.value = 0.8; pulseDepth.gain.value = 0.2;
  pulseOsc.connect(pulseDepth).connect(roarPulse.gain);
  roarSrc.connect(roarBand).connect(roarPulse).connect(roarGain).connect(duck);
  roarSrc.start(); pulseOsc.start();
  // pull-away grunt: the diesel truck's mid loop, low end removed, mixed in while pulling away
  const gruntHp = bq('highpass', 150, 0, 0.7), gruntMid = bq('peaking', 700, 4, 1.2);
  gruntHp.connect(gruntMid).connect(tone);
  let grunt = null;
  const cache = new Map();
  let layers = null, pops = null, shots = {}, set = null, current = null, volume = 0.8;

  const load = (name) => {
    if (!cache.has(name)) cache.set(name, fetch(`sounds/${name}.mp3`)
      .then((r) => { if (!r.ok) throw new Error('missing sound ' + name); return r.arrayBuffer(); })
      .then((b) => ctx.decodeAudioData(b))
      .catch((e) => { cache.delete(name); throw e; }));
    return cache.get(name);
  };
  const loopSource = (buffer, to) => {
    const src = ctx.createBufferSource(), gain = ctx.createGain();
    src.buffer = buffer; src.loop = true; gain.gain.value = 0;
    src.connect(gain).connect(to); src.start();
    return { src, gain };
  };
  const stopAll = () => { [...(layers || []), pops].forEach((l) => l && l.src.stop()); layers = pops = null; };

  // used by every voice, including the built-in synth ones
  let bangs = [], carHorn = null, nextPop = 0;
  const ready = Promise.all([
    load('bang').then((b) => { bangs = makeBangs(ctx, b); }),
    load('carhorn').then((b) => { carHorn = b; }),
  ]).catch(() => {});

  function pop(when, gain) {
    if (!bangs.length) return;
    const src = ctx.createBufferSource(), g = ctx.createGain();
    src.buffer = bangs[Math.floor(Math.random() * bangs.length)];
    src.playbackRate.value = 0.8 + Math.random() * 0.45;
    g.gain.value = gain * volume;
    src.connect(g).connect(dest); src.start(when);
  }
  // a burst of bangs, loudest first: used when you lift off the throttle
  function crackle(strength, t = ctx.currentTime) {
    if (!set || !set.pops || strength <= 0) return;
    let when = t + 0.08;
    const n = 2 + Math.round(strength * 2);
    for (let i = 0; i < n; i++) { pop(when, (1 - 0.6 * i / n) * strength); when += 0.14 + Math.random() * 0.14; }
  }

  async function select(key) {
    if (key === current) return;
    current = key; stopAll(); shots = {};
    set = SAMPLE_SETS[key];
    await ready;
    if (!set || current !== key) return;
    const want = set;
    try {
      if (!grunt) load('tk_mid_1').then((b) => { if (!grunt) grunt = loopSource(makeLoop(ctx, b, 4.2, 10.2), gruntHp); }).catch(() => {});
      const loops = await Promise.all([want.idle, want.mid, want.high].map((l) => load(l[0])));
      const extra = {
        pops: want.pops ? await load('pops') : null,
        start: await load(want.start ? want.start[0] : 'start'),
        horn: want.horn ? await load(want.horn[0]) : null,
        brake: want.brake ? await load(want.brake[0]) : null,
      };
      if (current !== key) return;
      stopAll();
      layers = ['idle', 'mid', 'high'].map((k, i) => ({ ...loopSource(makeLoop(ctx, loops[i], want[k][1], want[k][2]), tone), rpm: want[k][3] }));
      if (extra.pops) pops = loopSource(makeLoop(ctx, extra.pops, 4.6, 9.0), level);
      shots = extra;
    } catch (e) { current = null; throw e; }
  }

  // play part of a clip once, with a short fade out
  function shot(buffer, from, dur, when, gain, to) {
    const src = ctx.createBufferSource(), g = ctx.createGain();
    src.buffer = buffer;
    g.gain.setValueAtTime(gain, when);
    g.gain.setValueAtTime(gain, when + dur * 0.7);
    g.gain.linearRampToValueAtTime(0, when + dur);
    src.connect(g).connect(to); src.start(when, from, dur);
  }

  function update({ rpm, eff, on, vol, pitch, burble, launch = 0 }, t = ctx.currentTime) {
    volume = vol;
    const running = on && !!layers;
    level.gain.setTargetAtTime(running ? vol : 0, t, running ? 0.06 : 0.035);
    if (!layers) return;
    const wIdle = 1 - smooth(rpm, 1100, 1900), wHigh = smooth(rpm, 3300, 4500);
    const deeper = set.deeper || 1;
    [wIdle, Math.max(0, 1 - wIdle - wHigh), wHigh].forEach((w, i) => {
      const l = layers[i];
      l.gain.gain.setTargetAtTime(Math.sqrt(w) * (0.55 + 0.75 * eff) * (set.gain || 1), t, 0.05);
      l.src.playbackRate.setTargetAtTime(Math.min(1.8, Math.max(0.55, rpm / (l.rpm * deeper))) * pitch, t, 0.06);
    });
    tone.frequency.setTargetAtTime(set.open ? 16000 : Math.min(16000, 1400 + 9000 * Math.pow(eff, 0.8) + rpm * 0.6 + 2500 * launch), t, 0.08);
    const work = Math.min(1, eff + launch * 0.5), plain = set.open; // the train keeps its own sound
    bark.gain.setTargetAtTime(plain ? 0 : -2 + 7 * work, t, 0.08);
    sheen.gain.setTargetAtTime(plain ? 0 : -3 + 6 * work, t, 0.08);
    idleShelf.gain.setTargetAtTime(plain ? 0 : -6 * (1 - smooth(rpm, 900, 2500)), t, 0.1);
    const f0 = Math.max(20, rpm / 60 * (set.cyl || 4) / 2 * pitch / deeper);
    orders.forEach((f, i) => {
      const hz = f0 * (i + 2), ok = hz > 90 && hz < 4000;
      f.frequency.setTargetAtTime(Math.min(hz, 4000), t, 0.04);
      f.gain.setTargetAtTime(plain || !ok ? 0 : 4 - i * 0.8, t, 0.08);
    });
    roarBand.frequency.setTargetAtTime(600 + 0.25 * rpm, t, 0.06);
    pulseOsc.frequency.setTargetAtTime(Math.min(400, f0), t, 0.04);
    roarGain.gain.setTargetAtTime(plain ? 0 : 0.06 * Math.pow(work, 1.5), t, 0.08);
    if (grunt) {
      const amt = current === 'truck' || current === 'train' ? 0 : Math.min(1, launch + (set.grunt || 0) * (0.4 + 0.6 * eff));
      grunt.gain.gain.setTargetAtTime(amt * 0.75, t, 0.08);
      grunt.src.playbackRate.setTargetAtTime(Math.min(1.6, Math.max(0.5, rpm / 2900)) * pitch, t, 0.06);
    }
    if (pops) pops.gain.gain.setTargetAtTime(burble * 0.5, t, 0.07);
    // gurgle: random small pops while coasting, a bigger one now and then (called every 40 ms)
    if (running && set.pops && burble > 0.15 && t >= nextPop) {
      pop(t + 0.02, 0.15 + 0.3 * Math.random());
      nextPop = t + (0.25 + 0.6 * Math.random()) / Math.min(1, burble * 1.7);
    }
  }

  // car voices: starter crank twice, then the engine catches. Others play their own clip.
  function start(t = ctx.currentTime) {
    if (!shots.start || !layers) return;
    const parts = set.start ? [[0, set.start[1], set.start[2]]] : [[0, 0, 0.42], [0.42, 0, 0.42], [0.84, 3.65, 2.5]];
    const quiet = set.start ? set.start[2] * 0.6 : 2.0;
    duck.gain.cancelScheduledValues(t);
    duck.gain.setValueAtTime(0, t);
    duck.gain.setValueAtTime(0, t + quiet);
    duck.gain.linearRampToValueAtTime(1, t + quiet + 1.4);
    parts.forEach(([when, from, dur]) => shot(shots.start, from, dur, t + when, 1.3, level));
  }

  // horn / air brake go straight to the output so they work even with the engine silent
  function play(kind, t = ctx.currentTime) {
    if (kind === 'horn' && !shots.horn) { // car voices: beep beep
      if (carHorn) [0, 0.75].forEach((d) => shot(carHorn, 0.1, 0.62, t + d, volume * 0.7, dest));
      return;
    }
    if (shots[kind]) shot(shots[kind], set[kind][1], set[kind][2], t, volume * (kind === 'horn' ? 0.7 : 0.6), dest);
  }

  // dir: 'up' or 'down'; sporty adds exhaust bangs. The truck sighs its air system instead.
  function shift(dir, sporty, t = ctx.currentTime) {
    if (!layers) return;
    if (dir === 'up') {
      duck.gain.setTargetAtTime(sporty ? 0.15 : 0.45, t, 0.012);
      duck.gain.setTargetAtTime(1, t + 0.1, 0.04);
    }
    if (current === 'truck') return play('brake', t + 0.05);
    if (!sporty || !set.pops) return;
    if (dir === 'up') pop(t + 0.09, 0.9);
    else { pop(t + 0.16, 0.5); pop(t + 0.36, 0.35); }
  }

  // a short, soft dip in level when the gearbox changes up while pulling away; deeper in the lower gears
  function dip(gear, t = ctx.currentTime) {
    if (!layers) return;
    duck.gain.cancelScheduledValues(t);
    duck.gain.setTargetAtTime(gear <= 2 ? 0.55 : 0.7, t, 0.015);
    duck.gain.setTargetAtTime(1, t + 0.12, 0.06);
  }

  return { select, update, start, shift, dip, play, crackle, loaded: ready, has: (kind) => !!shots[kind], ready: () => !!layers };
}
