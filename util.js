// Small formatting helpers shared by the app and the workout engine.

const pad = (n) => String(n).padStart(2, '0');

// 125 -> "2:05", 3725 -> "1:02:05"
export function fmtTime(sec) {
  if (sec == null || !isFinite(sec)) return '--';
  sec = Math.max(0, Math.round(sec));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

export function fmtSplit(sec) {
  if (!sec || !isFinite(sec)) return '--';
  return fmtTime(sec);
}

// "2:05" -> 125. Numbers pass through.
export function parseSplit(v) {
  if (typeof v === 'number') return v;
  if (typeof v !== 'string') return NaN;
  const parts = v.trim().split(':').map(Number);
  if (parts.length !== 2 || parts.some((n) => !isFinite(n))) return NaN;
  return parts[0] * 60 + parts[1];
}

// How a split is read aloud: 125 -> "2 oh 5", 130 -> "2 10", 120 -> "2 flat"
export function speakSplit(sec) {
  if (!sec || !isFinite(sec)) return 'unknown';
  let m = Math.floor(sec / 60);
  let s = Math.round(sec - m * 60);
  if (s === 60) { m += 1; s = 0; }
  if (s === 0) return `${m} flat`;
  if (s < 10) return `${m} oh ${s}`;
  return `${m} ${s}`;
}

// 90 -> "1 minute 30 seconds"
export function speakDuration(sec) {
  sec = Math.max(0, Math.round(sec));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const out = [];
  if (h) out.push(`${h} hour${h === 1 ? '' : 's'}`);
  if (m) out.push(`${m} minute${m === 1 ? '' : 's'}`);
  if (s || !out.length) out.push(`${s} second${s === 1 ? '' : 's'}`);
  return out.join(' ');
}

// Local time ISO string with offset, e.g. 2026-12-10T12:30:05-05:00
export function localIso(d) {
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const abs = Math.abs(off);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

// File-safe id, e.g. 2026-12-10_12-30-05
export function sessionId(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
}
