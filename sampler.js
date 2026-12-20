'use strict';
// Sample-based engine voice: seamless loops at idle / mid / high revs, crossfaded and
// pitched to the live RPM. Clips in sounds/ were generated with Stable Audio 2.5.

// each layer: [file, loop start s, loop end s, rpm the clip is treated as recorded at]
const SAMPLE_SETS = {
  v8real: { idle: ['v8_idle', 5.8, 11.2, 850], mid: ['v8_mid', 1.6, 8.6, 2600], high: ['v8_high', 4.8, 7.0, 4400] },
  t4real: { idle: ['t4_idle', 8.3, 11.7, 850], mid: ['t4_mid', 4.4, 6.4, 2600], high: ['t4_high', 5.9, 7.9, 4400] },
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

function createSampler(ctx, dest) {
  const tone = ctx.createBiquadFilter(), level = ctx.createGain(), duck = ctx.createGain();
  tone.type = 'lowpass'; level.gain.value = 0;
  tone.connect(duck).connect(level).connect(dest);
  const cache = new Map();
  let layers = null, pops = null, startBuf = null, current = null;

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

  async function select(key) {
    if (key === current) return;
    current = key; stopAll();
    const set = SAMPLE_SETS[key];
    if (!set) return;
    try {
      const names = [set.idle[0], set.mid[0], set.high[0], 'pops', 'start'];
      const bufs = await Promise.all(names.map(load));
      if (current !== key) return;
      stopAll();
      layers = ['idle', 'mid', 'high'].map((k, i) => ({ ...loopSource(makeLoop(ctx, bufs[i], set[k][1], set[k][2]), tone), rpm: set[k][3] }));
      pops = loopSource(makeLoop(ctx, bufs[3], 4.6, 9.0), level);
      startBuf = bufs[4];
    } catch (e) { current = null; throw e; }
  }

  function update({ rpm, eff, on, vol, pitch, burble }, t = ctx.currentTime) {
    const running = on && !!layers;
    level.gain.setTargetAtTime(running ? vol : 0, t, running ? 0.06 : 0.035);
    if (!layers) return;
    const wIdle = 1 - smooth(rpm, 1100, 1900), wHigh = smooth(rpm, 3300, 4500);
    [wIdle, Math.max(0, 1 - wIdle - wHigh), wHigh].forEach((w, i) => {
      const l = layers[i];
      l.gain.gain.setTargetAtTime(Math.sqrt(w) * (0.55 + 0.75 * eff), t, 0.05);
      l.src.playbackRate.setTargetAtTime(Math.min(1.8, Math.max(0.6, rpm / l.rpm)) * pitch, t, 0.06);
    });
    tone.frequency.setTargetAtTime(Math.min(16000, 1400 + 9000 * Math.pow(eff, 0.8) + rpm * 0.6), t, 0.08);
    pops.gain.gain.setTargetAtTime(burble * 0.55, t, 0.07);
  }

  // starter crank twice, then the engine catches
  function start(t = ctx.currentTime) {
    if (!startBuf || !layers) return;
    duck.gain.cancelScheduledValues(t);
    duck.gain.setValueAtTime(0, t);
    duck.gain.setValueAtTime(0, t + 2.0);
    duck.gain.linearRampToValueAtTime(1, t + 3.4);
    [[0, 0, 0.42], [0.42, 0, 0.42], [0.84, 3.65, 2.5]].forEach(([when, from, dur]) => {
      const src = ctx.createBufferSource(), g = ctx.createGain();
      src.buffer = startBuf;
      g.gain.setValueAtTime(1.3, t + when);
      g.gain.setValueAtTime(1.3, t + when + dur * 0.6);
      g.gain.linearRampToValueAtTime(0, t + when + dur);
      src.connect(g).connect(level); src.start(t + when, from, dur);
    });
  }

  function shift(t = ctx.currentTime) {
    duck.gain.cancelScheduledValues(t);
    duck.gain.setTargetAtTime(0.25, t, 0.012);
    duck.gain.setTargetAtTime(1, t + 0.09, 0.04);
  }

  return { select, update, start, shift, ready: () => !!layers };
}
