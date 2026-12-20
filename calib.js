'use strict';
// Tune to your car, using the phone's microphone:
//  - Speaker check (parked): plays low test tones quietly then loudly and listens for the rattle and
//    distortion that appear when a speaker is pushed past what it can do. Sets the bass cut-off.
//  - Calibration drive: spoken steps. Measures how much louder the cabin gets with speed (by muting
//    the engine sound for a moment and listening) and how hard you normally pull away. Sets
//    "louder with speed" and the pull-away sound to match.
//  - Record a clip: 15 s from the mic, saved as a WAV you can share.
// Nothing is uploaded; recordings stay on the phone unless you share them.

const CAL = {
  // pure analysis, also used by the tests
  goertzel(x, f, sr) {
    const w = 2 * Math.PI * f / sr, c = 2 * Math.cos(w);
    let s1 = 0, s2 = 0;
    for (let i = 0; i < x.length; i++) {
      const win = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (x.length - 1)); // Hann window
      const s0 = x[i] * win + c * s1 - s2; s2 = s1; s1 = s0;
    }
    return Math.sqrt(Math.max(0, s1 * s1 + s2 * s2 - c * s1 * s2)) * 4 / x.length; // amplitude
  },
  // RMS after a band-pass (two RBJ biquads: high-pass at lo, low-pass at hi)
  bandRms(x, lo, hi, sr) {
    const biq = (type, f) => {
      const w = 2 * Math.PI * f / sr, al = Math.sin(w) / (2 * 0.707), cs = Math.cos(w);
      const b = type === 'hp' ? [(1 + cs) / 2, -(1 + cs), (1 + cs) / 2] : [(1 - cs) / 2, 1 - cs, (1 - cs) / 2];
      const a0 = 1 + al, a = [-2 * cs / a0, (1 - al) / a0];
      return { b: b.map((v) => v / a0), a, x1: 0, x2: 0, y1: 0, y2: 0 };
    };
    const fs = [biq('hp', lo), biq('hp', lo), biq('lp', hi)];
    let e = 0;
    for (let i = 0; i < x.length; i++) {
      let v = x[i];
      for (const f of fs) { const y = f.b[0] * v + f.b[1] * f.x1 + f.b[2] * f.x2 - f.a[0] * f.y1 - f.a[1] * f.y2; f.x2 = f.x1; f.x1 = v; f.y2 = f.y1; f.y1 = y; v = y; }
      if (i > sr * 0.02) e += v * v;
    }
    return Math.sqrt(e / Math.max(1, x.length - sr * 0.02));
  },
  // measurements of one test tone
  toneStats(x, f, sr, floorHi) {
    const a1 = CAL.goertzel(x, f, sr);
    let h = 0;
    for (let k = 2; k <= 6; k++) h += CAL.goertzel(x, f * k, sr) ** 2;
    const hi = CAL.bandRms(x, 1500, 6000, sr), rattle = Math.sqrt(Math.max(0, hi * hi - floorHi * floorHi));
    return { a1, thd: Math.sqrt(h) / (a1 || 1e-9), rattle: rattle / (a1 || 1e-9) };
  },
  // compare the quiet and loud play of each tone; pick the lowest frequency that stays clean
  judge(results, noiseAt) {
    const ref = Math.max(...results.map((r) => r.loud.a1));
    for (const r of results) {
      const grow = 20 * Math.log10((r.loud.a1 || 1e-9) / (r.quiet.a1 || 1e-9)); // should be about +12 dB
      const weak = r.loud.a1 < ref * 0.1 || r.loud.a1 < noiseAt(r.f) * 3;
      const harsh = (r.loud.thd > 0.15 && r.loud.thd > 1.7 * r.quiet.thd) || (r.loud.rattle > 0.1 && r.loud.rattle > 2 * r.quiet.rattle + 0.02);
      const squashed = !weak && grow < 8;
      r.grow = grow; r.verdict = weak ? 'too weak to hear' : harsh ? 'distorts / rattles' : squashed ? 'speaker maxed out' : 'clean';
    }
    let cut = 200;
    for (let i = results.length - 1; i >= 0; i--) { if (results[i].verdict !== 'clean') break; cut = results[i].f; }
    if (results[results.length - 1].verdict !== 'clean') cut = 200;
    return Math.min(200, Math.max(40, cut));
  },
  // from the drive: noise rise in dB from idle to the fastest steady speed -> louder-with-speed amount
  speedCurve(noiseIdle, noiseFast) {
    const rise = 20 * Math.log10((noiseFast || 1e-9) / (noiseIdle || 1e-9));
    const want = Math.max(0, rise) * 0.7;              // follow 70% of the rise: stay clear of the road noise, don't shout
    return { rise, spdVol: Math.min(1, Math.max(0, (1 - Math.pow(10, -want / 20)) / 0.85)) };
  },
  pullAway(gentle, firm) {
    const q = (a, p) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : null; };
    const g = q(gentle, 0.5), f = q(firm.length ? firm : gentle, 0.9);
    if (g === null) return null;
    const lo = Math.min(0.4, Math.max(0.06, g * 0.6));
    return { launchLo: lo, launchHi: Math.min(1, Math.max(lo + 0.15, (f ?? g) * 0.9)) };
  },
};

// ---------- microphone ----------
const mic = { node: null, src: null, chunks: [], stream: null };
async function micOpen() {
  await initAudio();
  if (mic.node) return;
  mic.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
  mic.src = A.ctx.createMediaStreamSource(mic.stream);
  mic.node = new AudioWorkletNode(A.ctx, 'recorder', { numberOfOutputs: 0 });
  mic.node.port.onmessage = (e) => mic.chunks.push(e.data);
  mic.src.connect(mic.node);
}
function micClose() {
  if (!mic.node) return;
  mic.node.port.postMessage({ on: false });
  mic.src.disconnect(); mic.stream.getTracks().forEach((t) => t.stop());
  mic.node = mic.src = mic.stream = null;
}
const micStart = () => { mic.chunks = []; mic.node.port.postMessage({ on: true }); };
function micTake() { // everything recorded since micStart, as one array
  const n = mic.chunks.reduce((s, c) => s + c.length, 0), out = new Float32Array(n);
  let o = 0; for (const c of mic.chunks) { out.set(c, o); o += c.length; }
  return out;
}
const say = (text) => new Promise((res) => {
  calMsg(text);
  if (!('speechSynthesis' in window)) return res();
  const u = new SpeechSynthesisUtterance(text);
  u.rate = 1.02; u.onend = res; u.onerror = res;
  speechSynthesis.cancel(); speechSynthesis.speak(u);
  setTimeout(res, 12000);
});
function calMsg(text, html) {
  const box = $('#calBox'); box.hidden = false;
  if (html) box.innerHTML = html; else box.textContent = text;
}

// ---------- speaker check ----------
const TEST_HZ = [40, 50, 63, 80, 100, 125, 160, 200, 250];
async function speakerCheck() {
  if (cal.busy) return;
  try { await micOpen(); } catch (e) { calMsg('The microphone is needed for this. Allow it in Chrome and try again.'); return; }
  cal.busy = true;
  const before = { lowcut: cfg.lowcut, bass: cfg.bass };
  try {
    await say('Speaker check. Park, with the phone playing through the car at your usual volume. Keep the cabin quiet. Starting in three seconds.');
    await sleep(3000);
    calib.duck = 0;
    const ctx = A.ctx, sr = ctx.sampleRate, out = cfg.bg ? A.dest : ctx.destination;
    const osc = ctx.createOscillator(), g = ctx.createGain();
    g.gain.value = 0; osc.connect(g).connect(out); osc.start();
    const loud = 0.6 * cfg.vol, seg = 0.8, t0 = ctx.currentTime + 1.6;
    micStart();
    // a 1 kHz beep to measure the Bluetooth delay, then each tone quiet and loud
    osc.frequency.setValueAtTime(1000, t0);
    g.gain.setValueAtTime(0, t0); g.gain.linearRampToValueAtTime(loud * 0.5, t0 + 0.01);
    g.gain.setValueAtTime(loud * 0.5, t0 + 0.15); g.gain.linearRampToValueAtTime(0, t0 + 0.16);
    const plan = [];
    let t = t0 + 1.0;
    for (const f of TEST_HZ) for (const lvl of [loud / 4, loud]) {
      osc.frequency.setValueAtTime(f, t);
      g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(lvl, t + 0.03);
      g.gain.setValueAtTime(lvl, t + seg - 0.03); g.gain.linearRampToValueAtTime(0, t + seg);
      plan.push({ f, loud: lvl === loud, at: t - t0 }); t += seg + 0.15;
    }
    calMsg('Listening… (about 17 seconds)');
    await sleep((t - ctx.currentTime + 1.2) * 1000);
    osc.stop(); calib.duck = 1;
    const x = micTake();
    // delay = where the beep starts, relative to when it was scheduled
    const lead = Math.floor(sr * 1.6 * 0.9), win = Math.floor(sr * 0.005);
    const silence = x.subarray(Math.floor(sr * 0.3), lead);
    const floor = Math.sqrt(silence.reduce((s, v) => s + v * v, 0) / (silence.length || 1));
    let delay = null;
    for (let i = lead; i + win < x.length && i < lead + sr * 1.5; i += win) {
      let e = 0; for (let j = 0; j < win; j++) e += x[i + j] ** 2;
      if (Math.sqrt(e / win) > Math.max(floor * 6, 0.003)) { delay = i / sr - 1.6; break; }
    }
    if (delay === null || delay < -0.05) throw new Error("Couldn't hear the test beep. Check the phone is playing through the car and the volume is up.");
    const floorHi = CAL.bandRms(silence, 1500, 6000, sr);
    const noiseAt = (f) => CAL.goertzel(silence.subarray(0, Math.floor(sr * 0.45)), f, sr);
    const results = [];
    for (const p of plan) {
      const from = Math.floor((1.6 + p.at + delay + 0.25) * sr), to = from + Math.floor(sr * 0.45);
      if (to > x.length) break;
      const st = CAL.toneStats(x.subarray(from, to), p.f, sr, floorHi);
      let r = results.find((q) => q.f === p.f);
      if (!r) { r = { f: p.f }; results.push(r); }
      r[p.loud ? 'loud' : 'quiet'] = st;
    }
    const cut = CAL.judge(results.filter((r) => r.loud && r.quiet), noiseAt);
    cfg.lowcut = cut;
    if (cut >= 100 && cfg.bass > 4) cfg.bass = 4;
    saveCfg(); syncSliders(); A.chain.setLowcut(cfg.lowcut); sendAudioSettings();
    const rows = results.map((r) => `<tr><td>${r.f} Hz</td><td>${r.verdict}</td></tr>`).join('');
    calMsg(null, `<b>Speaker check done.</b> Bass cut set to ${cut} Hz${cfg.bass !== before.bass ? ' and bass boost lowered' : ''}. Bluetooth delay ${Math.round(delay * 1000)} ms.
      <table style="margin-top:6px">${rows}</table><button id="calUndo" style="margin-top:8px">Undo</button>`);
    $('#calUndo').onclick = () => { Object.assign(cfg, before); saveCfg(); syncSliders(); A.chain.setLowcut(cfg.lowcut); sendAudioSettings(); calMsg('Put back as it was.'); };
    say(`Done. Your speakers are clean down to ${cut} hertz, so I've cut the bass below that.`);
  } catch (e) {
    calMsg(e.message); say(e.message);
  } finally { calib.duck = 1; cal.busy = false; micClose(); }
}

// ---------- calibration drive ----------
const cal = { busy: false, stop: false };
// one quiet/loud listen: mute the engine sound for 0.9 s and measure the cabin, then let it play
async function listenOnce() {
  const sr = A.ctx.sampleRate;
  calib.duck = 0; micStart(); await sleep(900);
  const off = micTake(); calib.duck = 1;
  micStart(); await sleep(1600);
  const on = micTake();
  const cut = (x, a, b) => x.subarray(Math.floor(a * sr), Math.min(x.length, Math.floor(b * sr)));
  return { noise: CAL.bandRms(cut(off, 0.45, 0.9), 200, 2000, sr), withSound: CAL.bandRms(cut(on, 0.5, 1.6), 200, 2000, sr) };
}
// wait until test() has been true for ms, or give up after limit ms
async function hold(test, ms, limit) {
  const t0 = performance.now(); let since = null;
  while (!cal.stop && performance.now() - t0 < limit) {
    if (test()) { since = since ?? performance.now(); if (performance.now() - since >= ms) return true; } else since = null;
    await sleep(100);
  }
  return false;
}
const kmhNow = () => V.speed ?? -1;
const mph = (k) => Math.round(k / 1.609);

async function calibrationDrive() {
  if (cal.busy) { cal.stop = true; return; }
  if (!V.source) { calMsg('Connect the OBD reader first (or start the demo to try it out).'); return; }
  try { await micOpen(); } catch (e) { calMsg('The microphone is needed for this. Allow it in Chrome and try again.'); return; }
  cal.busy = true; cal.stop = false; $('#calBtn').textContent = 'Stop calibration';
  const before = { spdVol: cfg.spdVol, spdTop: cfg.spdTop, launchLo: cfg.launchLo, launchHi: cfg.launchHi };
  const res = { idle: [], cruise: [], fast: [], gentle: [], firm: [] };
  const unit = imperial() ? 'miles per hour' : 'kilometres per hour', sp = (k) => (imperial() ? mph(k) : k);
  try {
    await say('Calibration drive. I\'ll talk you through five short steps. Only do each one when it\'s safe and legal, and keep your eyes on the road. You can skip any step by just carrying on.');
    // 1. idle, parked
    await say('Step one. Parked with the engine running, stay still for about ten seconds.');
    if (await hold(() => kmhNow() === 0 && V.rpm > 400, 1000, 90000)) for (let i = 0; i < 3 && !cal.stop; i++) res.idle.push(await listenOnce());
    // 2. gentle pull-away
    await say(`Step two. Pull away normally, the way you usually drive, up to about ${sp(32)} ${unit}.`);
    await pullAway(res.gentle, 180000);
    // 3. firmer pull-away, from the next stop
    await say(`Step three. Next time you're stopped, pull away a bit more firmly, like joining traffic, up to about ${sp(32)} ${unit}.`);
    if (await hold(() => kmhNow() === 0, 300, 300000)) await pullAway(res.firm, 120000);
    // 4. town cruise
    await say(`Step four. Cruise steadily at about ${sp(48)} ${unit} for ten seconds.`);
    if (await hold(() => kmhNow() >= 38 && kmhNow() <= 62, 2000, 240000)) for (let i = 0; i < 3 && !cal.stop; i++) { res.cruise.push({ ...(await listenOnce()), kmh: kmhNow() }); }
    // 5. highway cruise
    await say(`Last step. When it's safe, cruise at about ${sp(97)} ${unit} for ten seconds. If that's not possible now, just stop the calibration.`);
    if (await hold(() => kmhNow() >= 80, 2000, 300000)) for (let i = 0; i < 3 && !cal.stop; i++) { res.fast.push({ ...(await listenOnce()), kmh: kmhNow() }); }

    // results
    const avg = (a, k) => (a.length ? a.reduce((s, v) => s + v[k], 0) / a.length : null);
    const fastest = res.fast.length ? res.fast : res.cruise;
    const lines = [];
    if (res.idle.length && fastest.length) {
      const c = CAL.speedCurve(avg(res.idle, 'noise'), avg(fastest, 'noise'));
      cfg.spdVol = Math.round(c.spdVol * 100) / 100;
      cfg.spdTop = Math.round(Math.max(40, avg(fastest, 'kmh')));
      lines.push(`Road noise rose ${c.rise.toFixed(0)} dB from idle to ${sp(cfg.spdTop)} ${imperial() ? 'mph' : 'km/h'}, so the sound is now ${Math.round(100 - cfg.spdVol * 85)}% when stopped, rising to full at that speed.`);
      const snr = 20 * Math.log10(avg(fastest, 'withSound') / avg(fastest, 'noise'));
      if (snr < 3) lines.push('At speed the engine sound only just beats the road noise. Turn the volume up a little.');
    } else lines.push('Not enough steady driving to set the speed volume. It was left as it was.');
    const p = CAL.pullAway(res.gentle, res.firm);
    if (p) { Object.assign(cfg, p); lines.push('Pull-away sound matched to how you accelerate.'); }
    saveCfg(); syncSliders();
    calMsg(null, `<b>Calibration done.</b><br>${lines.join('<br>')}<br><button id="calUndo" style="margin-top:8px">Undo</button>`);
    $('#calUndo').onclick = () => { Object.assign(cfg, before); saveCfg(); syncSliders(); calMsg('Put back as it was.'); };
    say('Calibration done. ' + lines.join(' '));
  } catch (e) { calMsg(e.message); }
  finally { calib.duck = 1; cal.busy = false; cal.stop = false; $('#calBtn').textContent = 'Calibration drive'; micClose(); }
}
// record throttle effort from moving off until the target speed
async function pullAway(into, limit) {
  if (!(await hold(() => kmhNow() > 2, 0, limit))) return;
  const t0 = performance.now();
  while (!cal.stop && kmhNow() < 32 && kmhNow() > 0 && performance.now() - t0 < 30000) { into.push(V.effort); await sleep(100); }
}

// ---------- 15 s clip ----------
function wav(x, sr) {
  const b = new DataView(new ArrayBuffer(44 + x.length * 2)), w = (o, s) => [...s].forEach((c, i) => b.setUint8(o + i, c.charCodeAt(0)));
  w(0, 'RIFF'); b.setUint32(4, 36 + x.length * 2, true); w(8, 'WAVEfmt '); b.setUint32(16, 16, true); b.setUint16(20, 1, true); b.setUint16(22, 1, true);
  b.setUint32(24, sr, true); b.setUint32(28, sr * 2, true); b.setUint16(32, 2, true); b.setUint16(34, 16, true); w(36, 'data'); b.setUint32(40, x.length * 2, true);
  for (let i = 0; i < x.length; i++) b.setInt16(44 + i * 2, Math.max(-1, Math.min(1, x[i])) * 32767, true);
  return new Blob([b], { type: 'audio/wav' });
}
async function recordClip() {
  if (cal.busy) return;
  try { await micOpen(); } catch (e) { calMsg('The microphone is needed for this. Allow it in Chrome and try again.'); return; }
  cal.busy = true;
  try {
    calMsg('Recording 15 seconds…'); micStart();
    for (let s = 15; s > 0; s--) { calMsg(`Recording… ${s}`); await sleep(1000); }
    const blob = wav(micTake(), A.ctx.sampleRate);
    const name = `engine-sound-${new Date().toISOString().slice(0, 16).replace(/[T:]/g, '-')}.wav`;
    const file = new File([blob], name, { type: 'audio/wav' });
    const url = URL.createObjectURL(blob);
    calMsg(null, `<b>Clip recorded.</b> <a href="${url}" download="${name}">Save it</a>${navigator.canShare && navigator.canShare({ files: [file] }) ? ' or <button id="clipShare">Share</button>' : ''}<br><audio controls src="${url}" style="width:100%;margin-top:6px"></audio>`);
    const sh = $('#clipShare'); if (sh) sh.onclick = () => navigator.share({ files: [file], title: 'Engine sound clip' }).catch(() => {});
  } finally { cal.busy = false; micClose(); }
}

$('#spkBtn').onclick = speakerCheck;
$('#calBtn').onclick = calibrationDrive;
$('#clipBtn').onclick = recordClip;
if (typeof module !== 'undefined') module.exports = { CAL };
