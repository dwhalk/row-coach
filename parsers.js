// Pure parsers for the three data formats the app reads.
// No browser APIs here, so they can be tested in Node.

// --- WaterRower S4 serial protocol (USB, 19200 baud, lines end in CR LF) ---
// We send:  "USB"        -> S4 answers "_WR_"
//           "IRD055"     -> read 2 bytes at address 0x055 -> "IDD055" + 4 hex digits
// S4 also sends on its own: "SS" (stroke start), "SE" (stroke end), "PING", "P.." (paddle pulses)
export function parseS4Line(line) {
  line = String(line).trim();
  if (!line) return null;
  if (line === '_WR_') return { type: 'hello' };
  if (line === 'SS') return { type: 'strokeStart' };
  if (line === 'SE') return { type: 'strokeEnd' };
  if (line === 'PING') return { type: 'ping' };
  if (line === 'ERROR') return { type: 'error' };
  if (line.startsWith('IV')) return { type: 'version', value: line.slice(2) };
  const reg = /^ID([SDT])([0-9A-F]{3})([0-9A-F]+)$/i.exec(line);
  if (reg) {
    return { type: 'register', size: reg[1].toUpperCase(), addr: reg[2].toUpperCase(), value: parseInt(reg[3], 16), raw: reg[3] };
  }
  if (/^P[0-9A-F]+$/i.test(line)) return { type: 'pulse', value: parseInt(line.slice(1), 16) };
  return { type: 'unknown', raw: line };
}

// --- Bluetooth FTMS "Rower Data" characteristic (0x2AD1) ---
// Takes a DataView. Fields are present or absent depending on the flag bits.
export function parseRowerData(dv) {
  const r = {};
  let o = 0;
  const flags = dv.getUint16(o, true); o += 2;
  r.flags = flags;
  try {
    if (!(flags & 0x0001)) { r.strokeRate = dv.getUint8(o) / 2; o += 1; r.strokeCount = dv.getUint16(o, true); o += 2; }
    if (flags & 0x0002) { r.avgStrokeRate = dv.getUint8(o) / 2; o += 1; }
    if (flags & 0x0004) { r.totalDistance = dv.getUint16(o, true) | (dv.getUint8(o + 2) << 16); o += 3; }
    if (flags & 0x0008) { r.instPace = dv.getUint16(o, true); o += 2; }
    if (flags & 0x0010) { r.avgPace = dv.getUint16(o, true); o += 2; }
    if (flags & 0x0020) { r.instPower = dv.getInt16(o, true); o += 2; }
    if (flags & 0x0040) { r.avgPower = dv.getInt16(o, true); o += 2; }
    if (flags & 0x0080) { r.resistance = dv.getInt16(o, true); o += 2; }
    if (flags & 0x0100) { r.totalEnergy = dv.getUint16(o, true); r.energyPerHour = dv.getUint16(o + 2, true); r.energyPerMinute = dv.getUint8(o + 4); o += 5; }
    if (flags & 0x0200) { r.heartRate = dv.getUint8(o); o += 1; }
    if (flags & 0x0400) { r.met = dv.getUint8(o) / 10; o += 1; }
    if (flags & 0x0800) { r.elapsedTime = dv.getUint16(o, true); o += 2; }
    if (flags & 0x1000) { r.remainingTime = dv.getUint16(o, true); o += 2; }
  } catch (e) {
    r.truncated = true; // packet shorter than its flags claim; keep what we got
  }
  return r;
}

// --- Bluetooth Heart Rate Measurement (0x2A37) ---
export function parseHeartRate(dv) {
  const flags = dv.getUint8(0);
  return flags & 0x01 ? dv.getUint16(1, true) : dv.getUint8(1);
}
