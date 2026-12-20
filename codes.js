'use strict';
// Check-engine reader: standard OBD-II modes 01 01, 03, 07 and 0A. Read-only (never sends 04 "clear").

const DTC_TEXT = {
  P0010: 'Intake camshaft position actuator circuit (bank 1)', P0011: 'Intake camshaft timing over-advanced (bank 1)',
  P0016: 'Crankshaft / camshaft position mismatch', P0087: 'Fuel rail pressure too low', P0088: 'Fuel rail pressure too high',
  P0101: 'Mass air flow sensor range/performance', P0102: 'Mass air flow sensor signal low', P0106: 'Manifold pressure sensor range/performance',
  P0113: 'Intake air temperature sensor signal high', P0116: 'Coolant temperature sensor range/performance', P0117: 'Coolant temperature sensor signal low',
  P0118: 'Coolant temperature sensor signal high', P0128: 'Engine not reaching operating temperature (often the thermostat)',
  P0130: 'Oxygen sensor circuit (bank 1, sensor 1)', P0133: 'Oxygen sensor slow to respond (bank 1, sensor 1)',
  P0171: 'Fuel mixture too lean (bank 1)', P0172: 'Fuel mixture too rich (bank 1)',
  P0234: 'Turbo overboost', P0299: 'Turbo underboost', P0300: 'Random / multiple cylinder misfire',
  P0301: 'Cylinder 1 misfire', P0302: 'Cylinder 2 misfire', P0303: 'Cylinder 3 misfire', P0304: 'Cylinder 4 misfire',
  P0325: 'Knock sensor circuit', P0335: 'Crankshaft position sensor circuit', P0340: 'Camshaft position sensor circuit',
  P0401: 'Exhaust gas recirculation flow too low', P0420: 'Catalytic converter efficiency below threshold (bank 1)',
  P0440: 'Evaporative emissions system fault', P0441: 'Evaporative purge flow incorrect', P0442: 'Small evaporative emissions leak',
  P0455: 'Large evaporative leak (check the fuel cap first)', P0456: 'Very small evaporative leak',
  P0500: 'Vehicle speed sensor', P0507: 'Idle speed higher than expected', P0562: 'System voltage low', P0563: 'System voltage high',
  P0700: 'Transmission control system has stored a fault',
};

function describeCode(code) {
  if (DTC_TEXT[code]) return DTC_TEXT[code];
  if (code[1] === '1' || code[1] === '3') return 'Manufacturer-specific code';
  const area = { P: 'Engine / transmission', C: 'Chassis', B: 'Body', U: 'Network communication' }[code[0]];
  return area + ' fault (no description stored in this app)';
}

const dtcName = (a, b) => 'PCBU'[a >> 6] + ((a >> 4) & 3) + (a & 15).toString(16).toUpperCase() + b.toString(16).padStart(2, '0').toUpperCase();

// Rebuild messages from ELM327 text (ATH0): single lines, or "00A" + "0:..", "1:.." for multi-frame.
function obdMessages(resp) {
  const msgs = []; let multi = null;
  for (const raw of resp.split('\n')) {
    const line = raw.replace(/\s/g, '').toUpperCase();
    if (/^[0-9A-F]{3}$/.test(line)) { multi = { len: parseInt(line, 16), hex: '' }; msgs.push(multi); }
    else if (/^[0-9A-F]:[0-9A-F]+$/.test(line) && multi) multi.hex += line.slice(2);
    else if (/^([0-9A-F]{2})+$/.test(line)) msgs.push({ hex: line });
  }
  return msgs.map((m) => (m.len ? m.hex.slice(0, m.len * 2) : m.hex).match(/../g)?.map((h) => parseInt(h, 16)) || []);
}

// Returns a list of codes, or null if the car gave no usable answer.
function parseDtcs(resp, mode, isCan) {
  const want = 0x40 + mode, codes = [];
  let answered = false;
  for (const m of obdMessages(resp)) {
    if (m[0] !== want) continue;
    answered = true;
    const data = isCan ? m.slice(2, 2 + (m[1] || 0) * 2) : m.slice(1);
    for (let i = 0; i + 1 < data.length; i += 2) if (data[i] || data[i + 1]) codes.push(dtcName(data[i], data[i + 1]));
  }
  if (!answered) return /NO ?DATA/i.test(resp) ? [] : null;
  return [...new Set(codes)];
}

async function readCodes() {
  if (V.source === 'demo') return { demo: true, mil: true, stored: ['P0420'], pending: ['P0456'], permanent: [] };
  if (!obd || !obd.alive) throw new Error('Connect the OBD reader first.');
  const dpn = (await obd.send('ATDPN', 3000)).trim().replace(/^A/, '');
  const isCan = /^[6-9A-C]$/i.test(dpn);
  const out = { mil: null };
  const status = parsePid(await obd.send('0101', 5000), '01');
  if (status) out.mil = !!(status[0] & 0x80);
  for (const [key, mode] of [['stored', 3], ['pending', 7], ['permanent', 0x0a]]) {
    try {
      const r = await obd.send(mode.toString(16).toUpperCase().padStart(2, '0'), 8000);
      log(`mode ${mode}: ${r.replace(/\n/g, ' | ')}`);
      out[key] = parseDtcs(r, mode, isCan);
    } catch (e) { log(e.message); out[key] = null; }
  }
  return out;
}

function renderCodes(res) {
  const box = $('#codeList'); box.textContent = '';
  const add = (tag, cls, text) => { const el = document.createElement(tag); el.className = cls; el.textContent = text; box.appendChild(el); return el; };
  if (res.demo) add('p', 'note', 'DEMO MODE: these are example codes, not from your van.');
  add('p', 'lamp' + (res.mil ? ' lit' : ''), res.mil === null ? 'Check-engine light: unknown' : res.mil ? 'Check-engine light: ON' : 'Check-engine light: off');
  for (const [key, title] of [['stored', 'Stored codes'], ['pending', 'Pending (seen, not yet confirmed)'], ['permanent', 'Permanent']]) {
    add('div', 'lbl', title);
    const list = res[key];
    if (list === null) add('p', 'note', 'Could not read these.');
    else if (!list.length) add('p', 'note', 'None reported.');
    else list.forEach((c) => {
      const a = add('a', 'code', '');
      a.href = 'https://www.google.com/search?q=' + encodeURIComponent(c + ' Mercedes Metris 2.0L'); a.target = '_blank'; a.rel = 'noopener';
      const b = document.createElement('b'), s = document.createElement('span');
      b.textContent = c; s.textContent = describeCode(c); a.append(b, s);
    });
  }
  add('p', 'note', 'Covers engine and emissions codes only. ABS, airbag and other Mercedes modules need a dealer-level scanner. Tap a code to search for it.');
}

$('#codeBtn').onclick = () => { $('#codes').hidden = false; };
$('#codeClose').onclick = () => { $('#codes').hidden = true; };
$('#codeScan').onclick = async () => {
  const btn = $('#codeScan'); btn.disabled = true; btn.textContent = 'Reading…';
  try { renderCodes(await readCodes()); }
  catch (e) { $('#codeList').textContent = e.message; }
  btn.disabled = false; btn.textContent = 'Read codes';
};
