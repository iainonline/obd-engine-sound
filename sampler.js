'use strict';
// Sample-based engine voice: seamless loops at idle / mid / high revs, crossfaded and
// pitched to the live RPM. Clips in sounds/ were generated with Stable Audio 2.5.

// each layer: [file, loop start s, loop end s, rpm the clip is treated as recorded at]
// optional: pops (overrun crackle), horn / brake / start as [file, from s, length s]
const SAMPLE_SETS = {
  v8real: { pops: true, idle: ['v8_idle', 5.8, 11.2, 850], mid: ['v8_mid', 1.6, 8.6, 2600], high: ['v8_high', 4.8, 7.0, 4400] },
  t4real: { pops: true, idle: ['t4_idle', 8.3, 11.7, 850], mid: ['t4_mid', 4.4, 6.4, 2600], high: ['t4_high', 5.9, 7.9, 4400] },
  truck: { idle: ['tk_idle_2', 8.5, 14.5, 850], mid: ['tk_mid_1', 4.2, 10.2, 2600], high: ['tk_high_1', 2.2, 8.2, 4400],
    horn: ['tk_horn', 11.3, 2.2], brake: ['tk_air', 15.4, 1.8], start: ['tk_start', 0, 5] },
  train: { gain: 1.6, open: true, idle: ['tr_idle_2', 11.7, 17.7, 850], mid: ['tr_mid_2', 7.4, 13.4, 2600], high: ['tr_high_1', 1.2, 7.2, 4400],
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

// sharp individual bangs: short slices of an exhaust recording plus a low thump
function makeBangs(ctx, buf, count = 10) {
  const sr = buf.sampleRate, src = buf.getChannelData(0), out = [];
  let top = 0;
  for (const v of src) top = Math.max(top, Math.abs(v));
  for (let k = 0; k < count; k++) {
    const len = Math.floor(sr * (0.18 + 0.16 * Math.random())), b = ctx.createBuffer(1, len, sr), d = b.getChannelData(0);
    const from = Math.floor(Math.random() * Math.max(1, Math.min(src.length, sr * 5) - len));
    const hz = 55 + Math.random() * 60, tau = len * (0.16 + 0.08 * Math.random());
    let lp = 0;
    const a = 1 - Math.exp(-2 * Math.PI * 1100 / sr);
    for (let i = 0; i < len; i++) {
      const env = Math.min(1, i / (sr * 0.008)) * Math.exp(-i / tau) * Math.min(1, (len - i) / (sr * 0.02));
      lp += a * (src[from + i] / (top || 1) - lp);
      d[i] = (lp * 1.3 + Math.sin(2 * Math.PI * hz * i / sr) * 0.55) * env * 0.7;
    }
    out.push(b);
  }
  return out;
}

function createSampler(ctx, dest) {
  const tone = ctx.createBiquadFilter(), level = ctx.createGain(), duck = ctx.createGain();
  tone.type = 'lowpass'; level.gain.value = 0;
  tone.connect(duck).connect(level).connect(dest);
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

  function update({ rpm, eff, on, vol, pitch, burble }, t = ctx.currentTime) {
    volume = vol;
    const running = on && !!layers;
    level.gain.setTargetAtTime(running ? vol : 0, t, running ? 0.06 : 0.035);
    if (!layers) return;
    const wIdle = 1 - smooth(rpm, 1100, 1900), wHigh = smooth(rpm, 3300, 4500);
    [wIdle, Math.max(0, 1 - wIdle - wHigh), wHigh].forEach((w, i) => {
      const l = layers[i];
      l.gain.gain.setTargetAtTime(Math.sqrt(w) * (0.55 + 0.75 * eff) * (set.gain || 1), t, 0.05);
      l.src.playbackRate.setTargetAtTime(Math.min(1.8, Math.max(0.6, rpm / l.rpm)) * pitch, t, 0.06);
    });
    tone.frequency.setTargetAtTime(set.open ? 16000 : Math.min(16000, 1400 + 9000 * Math.pow(eff, 0.8) + rpm * 0.6), t, 0.08);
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

  return { select, update, start, shift, play, crackle, loaded: ready, has: (kind) => !!shots[kind], ready: () => !!layers };
}
