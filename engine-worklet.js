// Real-time engine synthesizer (AudioWorklet).
// Model: crank angle drives per-cylinder combustion pulses -> exhaust pipe
// resonances (feedback combs) -> throttle-dependent low-pass -> intake noise,
// turbo whistle, blow-off and overrun pops -> soft clip.
const TAU = Math.PI * 2;

function even(n, gains, jitterDeg) {
  const a = [];
  for (let i = 0; i < n; i++) {
    const j = jitterDeg ? jitterDeg[i % jitterDeg.length] : 0;
    a.push([(i * 720 / n + j + 720) % 720, gains ? gains[i % gains.length] : 1]);
  }
  return a.sort((x, y) => x[0] - y[0]);
}

// non-piston voices share these unused engine fields
const SYNTH = { cyl: 4, ev: [], pipes: [100, 200], fb: 0, bright: 3000, thump: [0, 0, 0], noise: 0, drive: 1.1, pulse: .001, rasp: 0, pop: 0, turbo: 0, idleJit: 0 };

const PROFILES = {
  // pipes: exhaust resonance Hz, fb: pipe feedback, bright: max low-pass Hz,
  // thump: weights of firing-frequency harmonics, noise: intake level,
  // drive: saturation, pulse: pulse width (s), rasp: attack emphasis,
  // pop: overrun pop multiplier, turbo: whistle level, idleJit: idle lumpiness
  i4:      { cyl: 4, ev: even(4, [1, .93]),                       pipes: [150, 262], fb: .55, bright: 3000, thump: [.45, .35, .12], noise: .07, drive: 1.5, pulse: .0011, rasp: .6,  pop: .5, turbo: 0,   idleJit: .10 },
  turbo4:  { cyl: 4, ev: even(4, [1, .95]),                       pipes: [170, 310], fb: .5,  bright: 3400, thump: [.35, .3, .1],  noise: .09, drive: 1.8, pulse: .0009, rasp: .8,  pop: 1.6, turbo: 1.0, idleJit: .10 },
  v6:      { cyl: 6, ev: even(6, [1, .9, .96], [0, 4, -3]),       pipes: [130, 240], fb: .55, bright: 3200, thump: [.4, .4, .18],  noise: .06, drive: 1.5, pulse: .001,  rasp: .6,  pop: .8, turbo: 0,   idleJit: .12 },
  i6:      { cyl: 6, ev: even(6),                                 pipes: [120, 215], fb: .5,  bright: 3800, thump: [.3, .45, .22], noise: .05, drive: 1.3, pulse: .001,  rasp: .45, pop: .5, turbo: 0,   idleJit: .05 },
  v8:      { cyl: 8, ev: even(8, [1, .72, 1.08, .8], [0, 7, -7, 4]), pipes: [88, 150], fb: .62, bright: 2300, thump: [.65, .4, .2],  noise: .06, drive: 2.1, pulse: .0014, rasp: .5,  pop: 2.0, turbo: 0,   idleJit: .28 },
  v8flat:  { cyl: 8, ev: even(8),                                 pipes: [160, 330], fb: .5,  bright: 5200, thump: [.3, .35, .25], noise: .07, drive: 2.0, pulse: .0007, rasp: 1.0, pop: 1.2, turbo: 0,   idleJit: .06 },
  flat6:   { cyl: 6, ev: even(6, [1, .85], [0, 9, -4]),           pipes: [110, 190], fb: .6,  bright: 3000, thump: [.45, .35, .18], noise: .08, drive: 1.9, pulse: .0010, rasp: .8,  pop: 1.0, turbo: 0,   idleJit: .20 },
  v10:     { cyl: 10, ev: even(10, [1, .95]),                    pipes: [210, 420], fb: .5,  bright: 7000, thump: [.2, .35, .3],  noise: .06, drive: 2.2, pulse: .0005, rasp: 1.0, pop: 1.3, turbo: 0,   idleJit: .05 },
  // light-bass voices for small speakers: high exhaust notes, almost no sub-octave thump (sub)
  hothatch: { cyl: 4, ev: even(4, [1, .94]),                      pipes: [260, 520], fb: .5,  bright: 5200, thump: [.12, .3, .25], noise: .1,  drive: 1.9, pulse: .0006, rasp: 1.0, pop: 1.0, turbo: .6,  idleJit: .08, sub: .1 },
  bike:     { cyl: 4, ev: even(4),                                pipes: [340, 700], fb: .45, bright: 8000, thump: [.08, .25, .3], noise: .08, drive: 2.0, pulse: .0004, rasp: 1.0, pop: .8,  turbo: 0,   idleJit: .05, sub: .05 },
  rally:    { cyl: 5, ev: even(5, [1, .9, 1.05]),                 pipes: [220, 450], fb: .55, bright: 6000, thump: [.15, .35, .3], noise: .1,  drive: 2.1, pulse: .0006, rasp: 1.0, pop: 1.2, turbo: 1.2, idleJit: .1,  sub: .15 },
  electric: { ...SYNTH, type: 'electric' },
  spaceship: { ...SYNTH, type: 'spaceship' },
  jet:       { ...SYNTH, type: 'jet' },
};

class EngineProcessor extends AudioWorkletProcessor {
  constructor(opts) {
    super();
    this.sr = sampleRate;
    this.p = PROFILES.i4;
    this.rpm = 0; this.tRpm = 0;
    this.eff = 0; this.tEff = 0;
    this.gain = 0; this.tGain = 0;
    this.vol = 0.8;
    this.rasp = 0.5;     // 0..1 saturation / rasp
    this.burble = 0.5;   // 0..1 overrun pops
    this.burbleAmt = 0;  // 0..1 live: overrun state from the app
    this.angle = 0;
    this.pulses = [];
    for (let i = 0; i < 8; i++) this.pulses.push({ t: -1, amp: 0, w: 1 });
    this.exPrev = 0;
    this.L = 2048; this.mask = 2047;
    this.b1 = new Float32Array(this.L); this.b2 = new Float32Array(this.L);
    this.w = 0; this.lp1 = 0; this.lp2 = 0;
    this.l1 = 0; this.l2 = 0; this.l3 = 0; this.n2 = 0;
    this.n1 = 0;
    this.dcIn = 0; this.dcOut = 0;
    this.popEnv = 0; this.popPh = 0;
    this.tPhase = 0; this.boost = 0;
    this.blow = 0;
    this.startT = -1;                    // samples into the start-up sequence
    this.shiftT = -1; this.shiftPh = 0;  // gear-change thump
    this.o1 = 0; this.o2 = 0; this.o3 = 0; this.lfo = 0; this.f1 = 0; this.f2 = 0;
    this.apply = (m) => {
      if (m.profile && PROFILES[m.profile]) { this.p = PROFILES[m.profile]; this.b1.fill(0); this.b2.fill(0); }
      if (m.rpm !== undefined) this.tRpm = m.rpm;
      if (m.eff !== undefined) this.tEff = m.eff;
      if (m.gain !== undefined) this.tGain = m.gain;
      if (m.vol !== undefined) this.vol = m.vol;
      if (m.rasp !== undefined) this.rasp = m.rasp;
      if (m.burble !== undefined) this.burble = m.burble;
      if (m.burbleAmt !== undefined) this.burbleAmt = m.burbleAmt;
      if (m.blow) this.blow = 1;
      if (m.start) this.startT = 0;
      if (m.shift) { this.shiftT = 0; this.shiftPh = 0; }
    };
    this.port.onmessage = (e) => this.apply(e.data);
    const init = opts && opts.processorOptions;
    if (init) { this.apply(init); if (init.rpm !== undefined) { this.rpm = init.rpm; this.eff = init.eff || 0; this.gain = init.gain || 0; } }
  }

  fire(g, load, rpm, late) {
    const P = this.p;
    let s = null;
    for (const q of this.pulses) if (q.t < 0) { s = q; break; }
    if (!s) s = this.pulses[0];
    const jit = P.idleJit * Math.max(0, 1 - rpm / 2600) + 0.04;
    const j = 1 + (Math.random() * 2 - 1) * jit;
    s.amp = g * (0.22 + 0.78 * load) * j;
    s.w = Math.max(8, P.pulse * 1.9 * this.sr * (1.6 - 0.6 * load));
    s.t = late; // sub-sample position of the firing event
  }

  // electric motor, spaceship and jet: pitch follows RPM, level follows throttle
  synthVoice(type, rpm, load) {
    const sr = this.sr, on = Math.min(1, rpm / 500);
    const nz = Math.random() * 2 - 1;
    const step = (ph, hz) => (ph + hz / sr) % 1;
    this.lfo = step(this.lfo, type === 'spaceship' ? 0.7 + rpm / 1500 : 5);
    let s = 0;
    if (type === 'electric') {
      const f = 70 + rpm * 0.17;
      this.o1 = step(this.o1, f); this.o2 = step(this.o2, f * 2.76); this.o3 = step(this.o3, f * 7.02);
      s = Math.sin(TAU * this.o1) * 0.3 + Math.sin(TAU * this.o2) * (0.08 + 0.2 * load) + Math.sin(TAU * this.o3) * 0.09 * load;
    } else if (type === 'spaceship') {
      const f = 36 + rpm * 0.028;
      this.o1 = step(this.o1, f); this.o2 = step(this.o2, f * 1.012); this.o3 = step(this.o3, f * 6 + Math.sin(TAU * this.lfo) * (20 + 60 * load));
      const saws = (this.o1 - 0.5) + (this.o2 - 0.5);
      this.f1 += (1 - Math.exp(-TAU * (250 + 2600 * load) / sr)) * (saws - this.f1);
      s = this.f1 * 0.8 + Math.sin(TAU * this.o3) * (0.06 + 0.16 * load) * (0.6 + 0.4 * Math.sin(TAU * this.lfo));
    } else {
      this.o1 = step(this.o1, 700 + rpm * 0.55); this.o2 = step(this.o2, (700 + rpm * 0.55) * 1.503);
      this.f1 += (1 - Math.exp(-TAU * (180 + rpm * 0.25 + 1800 * load) / sr)) * (nz - this.f1);
      this.f2 += (1 - Math.exp(-TAU * (180 + rpm * 0.25 + 1800 * load) / sr)) * (this.f1 - this.f2);
      s = this.f2 * (0.8 + 1.8 * load) + Math.sin(TAU * this.o1) * 0.09 + Math.sin(TAU * this.o2) * 0.04;
    }
    return s * on * (0.55 + 0.45 * load);
  }

  process(inputs, outputs) {
    const out = outputs[0];
    const n = out[0].length;
    const sr = this.sr, P = this.p;
    if (this.tGain === 0 && this.gain < 0.0005) { this.gain = 0; for (const c of out) c.fill(0); this.rpm = this.tRpm; return true; }

    this.rpm += (this.tRpm - this.rpm) * (1 - Math.exp(-n / (sr * 0.07)));
    this.eff += (this.tEff - this.eff) * (1 - Math.exp(-n / (sr * 0.06)));
    let rpm = this.rpm, load = Math.min(1, Math.max(0, this.eff));
    // start-up: starter cranks, the engine catches and flares, then settles
    let crank = false;
    if (this.startT >= 0) {
      const t = this.startT / sr, c = P.type ? 0 : 0.7;
      if (t < c) crank = true;
      else { const k = Math.exp(-(t - c) / 0.45) * Math.min(1, (t - c) / 0.12); rpm += 2000 * k; load = Math.max(load, 0.8 * k); }
      this.startT = t > c + 2.5 ? -1 : this.startT + n;
    }
    const rpmN = Math.min(1.4, rpm / 6500);
    const dps = rpm * 6 / sr; // crank degrees per sample

    const fc = P.bright * 0.6 * (0.25 + 0.85 * Math.pow(load, 0.8)) * (0.65 + 0.5 * Math.min(1, rpmN));
    const a = 1 - Math.exp(-TAU * Math.min(fc, sr * 0.45) / sr);
    const D1 = Math.min(this.L - 2, Math.round(sr / (P.pipes[0] * 0.62)));
    const D2 = Math.min(this.L - 2, Math.round(sr / (P.pipes[1] * 0.62)));
    const fb = P.fb;
    const drive = P.drive * (0.35 + 0.7 * this.rasp);
    const raspK = P.rasp * this.rasp * 0.7;
    const fireHz = rpm / 60 * P.cyl / 2;
    const phInc = TAU * fireHz / sr;
    const tw = P.thump;
    const thumpAmp = 0.35 + 0.5 * load;
    const popRate = this.burbleAmt * this.burble * P.pop * 28 * Math.min(1, rpmN * 1.2);
    const popP = popRate / sr;
    const popDecay = Math.exp(-1 / (0.010 * sr));
    const blowDecay = Math.exp(-1 / (0.28 * sr));
    const turboOn = P.turbo > 0;
    const boostTarget = load * Math.min(1, rpmN * 1.1);

    for (let i = 0; i < n; i++) {
      this.gain += (this.tGain - this.gain) * 0.0008;

      let s;
      if (P.type) s = this.synthVoice(P.type, rpm, load);
      else {
      // --- crank & combustion ---
      const a0 = this.angle;
      let a1 = a0 + dps, wrapped = false;
      if (a1 >= 720) { a1 -= 720; wrapped = true; }
      if (rpm > 120) {
        for (let k = 0; k < P.ev.length; k++) {
          const ea = P.ev[k][0];
          if (wrapped ? (ea > a0 || ea <= a1) : (ea > a0 && ea <= a1)) this.fire(P.ev[k][1], load, rpm, ((a1 - ea + 720) % 720) / dps);
        }
      }
      this.angle = a1;

      let ex = 0;
      for (let k = 0; k < 8; k++) {
        const q = this.pulses[k];
        if (q.t < 0) continue;
        const x = q.t / q.w;
        if (x >= 1) { q.t = -1; continue; }
        const s = Math.sin(Math.PI * x);
        ex += q.amp * s * s * (1 - 0.5 * x);
        q.t++;
      }
      const exr = ex + raspK * (ex - this.exPrev) * 1.8;
      this.exPrev = ex;

      // --- exhaust pipe resonances ---
      const w = this.w;
      const d1 = this.b1[(w - D1) & this.mask];
      this.lp1 += 0.45 * (d1 - this.lp1);
      const o1 = exr + fb * this.lp1;
      this.b1[w] = o1;
      const d2 = this.b2[(w - D2) & this.mask];
      this.lp2 += 0.45 * (d2 - this.lp2);
      const o2 = exr + fb * 0.9 * this.lp2;
      this.b2[w] = o2;
      this.w = (w + 1) & this.mask;

      let body = exr * 0.45 + o1 * 0.32 + o2 * 0.25;
      this.l1 += a * (body - this.l1);
      this.l2 += a * (this.l1 - this.l2);
      this.l3 += a * 1.6 > 1 ? this.l2 - this.l3 : a * 1.6 * (this.l2 - this.l3);
      body = this.l3 * 1.7;

      // --- firing-frequency body and sub-bass (tracks RPM exactly) ---
      const ph = TAU * P.cyl * a1 / 720;
      const half = Math.sin(TAU * Math.max(1, P.cyl / 2) * a1 / 720); // one octave down
      const sub = P.sub ?? 1;
      const thump = (Math.sin(ph) * (tw[0] + 0.25 * sub) + half * 0.45 * sub + Math.sin(2 * ph + 0.6) * tw[1] * 0.6 + Math.sin(3 * ph + 1.3) * tw[2] * 0.3) * thumpAmp * Math.min(1, rpm / 600);

      // --- exhaust gas turbulence and a little intake roar ---
      const nz = Math.random() * 2 - 1;
      this.n1 += 0.18 * (nz - this.n1);
      this.n2 += 0.05 * (this.n1 - this.n2);
      s = body + thump * 0.6 + this.n2 * ex * 2.2 + this.n2 * P.noise * (0.2 + load) * Math.min(1.2, rpmN) * 2.2;

      // --- turbo whistle & blow-off ---
      if (turboOn) {
        this.boost += (boostTarget - this.boost) * 0.00008;
        this.tPhase += TAU * (1800 + rpm * 1.15) / sr;
        if (this.tPhase > TAU) this.tPhase -= TAU;
        s += Math.sin(this.tPhase) * 0.018 * P.turbo * this.boost;
        if (this.blow > 0.001) {
          s += (nz - this.n1) * this.blow * 0.28 * P.turbo;
          this.blow *= blowDecay;
        }
      }

      // --- overrun pops & burble ---
      if (popP > 0 && Math.random() < popP) this.popEnv = 0.5 + Math.random() * 0.9;
      if (this.popEnv > 0.002) {
        this.popPh += TAU * 95 / sr;
        s += (this.n1 * 1.8 + Math.sin(this.popPh) * 0.9) * this.popEnv * 0.55;
        this.popEnv *= popDecay;
      }

      }

      // --- starter motor ---
      if (crank) {
        const t = (this.startT - n + i) / sr;
        const chug = 0.55 + 0.45 * Math.sin(TAU * 8.5 * t);
        s = s * 0.12 + (Math.sin(TAU * 190 * t) > 0 ? 0.16 : -0.16) * chug + this.n1 * 0.5 * chug;
      }
      // --- gear-change thump ---
      if (this.shiftT >= 0) {
        const t = this.shiftT / sr;
        this.shiftPh += TAU * (85 - 120 * t) / sr;
        s = s * (t < 0.07 ? 0.25 : 1) + Math.sin(this.shiftPh) * Math.exp(-t / 0.07) * 1.1;
        this.shiftT = t > 0.3 ? -1 : this.shiftT + 1;
      }

      // --- DC block, soft clip, level ---
      const dc = s - this.dcIn + 0.995 * this.dcOut;
      this.dcIn = s; this.dcOut = dc;
      let y = Math.tanh(dc * drive * 0.65) * this.vol * this.gain;
      if (y !== y) { y = 0; this.dcOut = 0; this.l1 = this.l2 = this.l3 = this.lp1 = this.lp2 = 0; this.b1.fill(0); this.b2.fill(0); }
      out[0][i] = y;
      if (out[1]) out[1][i] = y;
    }
    return true;
  }
}

registerProcessor('engine', EngineProcessor);

// microphone tap for the speaker check and calibration: posts blocks of samples
if (typeof AudioWorkletProcessor !== 'undefined' && typeof registerProcessor !== 'undefined') {
  registerProcessor('recorder', class extends AudioWorkletProcessor {
    constructor() { super(); this.on = false; this.buf = new Float32Array(4096); this.n = 0; this.port.onmessage = (e) => { this.on = !!e.data.on; this.n = 0; }; }
    process(inputs) {
      const ch = inputs[0] && inputs[0][0];
      if (this.on && ch) {
        for (let i = 0; i < ch.length; i++) {
          this.buf[this.n++] = ch[i];
          if (this.n === this.buf.length) { this.port.postMessage(this.buf.slice(0)); this.n = 0; }
        }
      }
      return true;
    }
  });
}
if (typeof module !== 'undefined') module.exports = { PROFILES, EngineProcessor };
