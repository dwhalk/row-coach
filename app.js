import { S4Source, FtmsSource, SimSource, HeartRateSource } from './sources.js';
import { WorkoutRunner, validatePlan } from './engine.js';
import { saveSession, listSessions, markSynced, requestPersistence, loadSettings, saveSettings, loadPlan, savePlan } from './store.js';
import { syncConfigured, pushSession, pullPlan } from './sync.js';
import { fmtTime, fmtSplit, localIso, sessionId } from './util.js';

const $ = (id) => document.getElementById(id);

let settings = loadSettings();
let plan = loadPlan();
let rower = null;
let hrSource = null;
let runner = null;
let recording = null;
let wakeLock = null;

// ---------- logging + speech ----------
function log(msg) {
  const line = `${new Date().toLocaleTimeString()}  ${msg}`;
  console.log(line);
  const el = $('log');
  el.textContent = (line + '\n' + el.textContent).slice(0, 30000);
}

function speak(text, priority = 'normal') {
  log('🔊 ' + text);
  if (!('speechSynthesis' in window)) return;
  const ss = window.speechSynthesis;
  if (priority !== 'high' && (ss.speaking || ss.pending)) return; // don't pile up chatter
  const u = new SpeechSynthesisUtterance(text);
  u.rate = Number(settings.voiceRate) || 1;
  ss.speak(u);
}

function setStatus() {
  const parts = [];
  parts.push(rower?.connected ? `✅ ${rower.name}` : 'Rower: not connected');
  const bpm = hrSource?.current();
  if (hrSource) parts.push(bpm ? `❤️ ${bpm}` : '❤️ --');
  $('status').textContent = parts.join(' · ');
}

// ---------- screen wake lock ----------
async function keepAwake(on) {
  try {
    if (on && 'wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen');
    if (!on) { await wakeLock?.release(); wakeLock = null; }
  } catch (e) { log('Wake lock: ' + e.message); }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && runner && !runner.finished) keepAwake(true);
});

// ---------- connecting ----------
async function connectRower() {
  const kind = $('sourceSel').value;
  try {
    if (rower) await rower.disconnect();
    rower = kind === 'usb' ? new S4Source({ log })
      : kind === 'ble' ? new FtmsSource({ log })
      : new SimSource({ log, speed: kind === 'sim10' ? 10 : 1 });
    rower.onSample(onSample);
    await rower.connect();
    localStorage.setItem('lastSource', kind);
  } catch (e) {
    log('Connect failed: ' + e.message);
    alert('Could not connect: ' + e.message);
    rower = null;
  }
  setStatus();
}

async function connectHr() {
  try {
    hrSource = new HeartRateSource({ log });
    hrSource.onBpm(setStatus);
    await hrSource.connect();
  } catch (e) {
    log('Heart rate failed: ' + e.message);
    alert('Could not connect heart rate: ' + e.message);
    hrSource = null;
  }
  setStatus();
}

// ---------- live samples ----------
function onSample(s) {
  if (s.heartRate == null && hrSource) s.heartRate = hrSource.current();
  const r = runner;
  const rec = recording;
  if (r && !r.finished) {
    r.onSample(s); // may finish the workout and clear `runner`
    if (r.started && rec) {
      const t = (s.at - r.startAt) / 1000;
      rec.rows.push([
        Math.round(t),
        Math.round((s.distance - r.baseDist) * 10) / 10,
        s.strokeRate ? Math.round(s.strokeRate * 10) / 10 : null,
        s.split500 ? Math.round(s.split500 * 10) / 10 : null,
        s.watts ?? null,
        s.heartRate ?? null,
      ]);
    }
  }
  renderLive(s);
}

function renderLive(s) {
  $('liveSplit').textContent = fmtSplit(s.split500);
  $('liveRate').textContent = s.strokeRate ? Math.round(s.strokeRate) : '--';
  $('liveHr').textContent = s.heartRate ?? '--';
  $('liveWatts').textContent = s.watts > 0 ? Math.round(s.watts) : '--';
  $('liveKcal').textContent = runner?.started ? Math.round(runner.calories) : 0;
  if (runner?.started && runner.last) {
    $('liveTime').textContent = fmtTime(runner.last.t);
    $('liveDist').textContent = Math.round(runner.last.d);
    const p = runner.progress;
    if (p) {
      const rem = p.remaining?.sec != null ? fmtTime(p.remaining.sec) + ' left'
        : p.remaining?.m != null ? Math.max(0, Math.round(p.remaining.m)) + ' m left' : '';
      $('liveSeg').textContent = [p.label, rem].filter(Boolean).join(' · ');
    }
  } else {
    $('liveDist').textContent = Math.round(s.distance);
  }
  setStatus();
}

// ---------- body weight (asked every time the app opens) ----------
const LB_PER_KG = 2.20462;
let sessionWeightKg = null;

function showWeight() {
  const unit = settings.weightUnit || 'kg';
  $('weightInfo').textContent = sessionWeightKg
    ? (unit === 'lb' ? `${Math.round(sessionWeightKg * LB_PER_KG * 10) / 10} lb` : `${Math.round(sessionWeightKg * 10) / 10} kg`)
    : 'not set';
}

function askWeight() {
  const dlg = $('weightDlg');
  const unit = settings.weightUnit || 'kg';
  $('weightUnit').value = unit;
  const last = sessionWeightKg || settings.weightKg;
  $('weightInput').value = last ? Math.round((unit === 'lb' ? last * LB_PER_KG : last) * 10) / 10 : '';
  if (!dlg.open) dlg.showModal();
  setTimeout(() => $('weightInput').select(), 50);
}

$('weightUnit').onchange = () => {
  // Convert what's typed so switching units doesn't change the weight.
  const v = Number($('weightInput').value);
  if (v > 0) $('weightInput').value = Math.round(($('weightUnit').value === 'lb' ? v * LB_PER_KG : v / LB_PER_KG) * 10) / 10;
};
$('weightDlg').addEventListener('cancel', (e) => { if (!sessionWeightKg) e.preventDefault(); }); // must answer the first time
$('weightForm').addEventListener('submit', (e) => {
  const v = Number($('weightInput').value);
  const unit = $('weightUnit').value;
  const kg = unit === 'lb' ? v / LB_PER_KG : v;
  if (!(kg >= 20 && kg <= 300)) { e.preventDefault(); alert('Enter a weight between 20 and 300 kg (44 to 660 lb).'); return; }
  sessionWeightKg = Math.round(kg * 10) / 10;
  settings = { ...settings, weightKg: sessionWeightKg, weightUnit: unit };
  saveSettings(settings);
  log(`Weight for this session: ${sessionWeightKg} kg`);
  if (runner) runner.weightKg = sessionWeightKg; // a change mid-row applies from now on
  showWeight();
});

// ---------- workouts ----------
function renderPlan() {
  const sel = $('workoutSel');
  sel.innerHTML = '';
  sel.append(new Option('Free row', ''));
  (plan?.workouts || []).forEach((w, i) => sel.append(new Option(w.name, String(i))));
  const saved = localStorage.getItem('lastWorkout');
  if (saved && [...sel.options].some((o) => o.value === saved)) sel.value = saved;
  $('planInfo').textContent = plan ? `Current plan: ${plan.name || 'Unnamed'} (${plan.workouts.length} workouts)` : 'No plan loaded.';
}

function usePlan(p, from) {
  const errors = validatePlan(p);
  if (errors.length) {
    alert('Plan has problems:\n\n' + errors.slice(0, 8).join('\n'));
    log('Plan rejected: ' + errors.join('; '));
    return false;
  }
  plan = p;
  savePlan(p);
  renderPlan();
  log(`Plan loaded from ${from}: ${p.name || 'Unnamed'}`);
  return true;
}

function startWorkout() {
  if (!rower?.connected) { alert('Connect the rower first.'); return; }
  if (!sessionWeightKg) { askWeight(); return; }
  const idx = $('workoutSel').value;
  localStorage.setItem('lastWorkout', idx);
  const workout = idx === '' ? null : plan.workouts[Number(idx)];
  runner = new WorkoutRunner({ workout, speak, settings: { ...settings, weightKg: sessionWeightKg }, onFinish: onWorkoutFinished });
  recording = { rows: [], source: rower.name, planName: workout ? plan?.name || null : null };
  runner.arm();
  $('btnStart').disabled = true;
  $('btnStop').disabled = false;
  $('liveSeg').textContent = 'Waiting for first stroke…';
  keepAwake(true);
}

async function onWorkoutFinished(summary) {
  $('btnStart').disabled = false;
  $('btnStop').disabled = true;
  keepAwake(false);
  const r = runner;
  runner = null;
  if (!summary) { $('liveSeg').textContent = ''; return; }

  const started = new Date(r.startAt);
  const session = {
    id: sessionId(started),
    startedAt: localIso(started),
    source: recording.source,
    plan: recording.planName,
    ...summary,
    samples: {
      fields: ['t_s', 'distance_m', 'stroke_rate_spm', 'split_500m_s', 'watts', 'heart_rate_bpm'],
      rows: recording.rows,
    },
    app: 'row-coach/1',
    synced: false,
  };
  recording = null;
  await saveSession(session);
  $('liveSeg').textContent = `Saved: ${session.distanceM} m in ${fmtTime(session.durationSec)}` +
    (session.calories != null ? ` · ${session.calories} kcal` : '');
  log(`Session saved: ${session.id}`);
  await renderSessions();
  if (settings.autoSync && syncConfigured(settings)) syncAll();
}

// ---------- sessions ----------
async function renderSessions() {
  const all = await listSessions();
  const el = $('sessionList');
  if (!all.length) { el.textContent = 'None yet.'; return; }
  el.innerHTML = '';
  for (const s of all.slice(0, 10)) {
    const div = document.createElement('div');
    div.className = 'session';
    const name = s.workout?.name || 'Free row';
    div.innerHTML = `<b></b><br><span class="muted"></span>`;
    div.querySelector('b').textContent = `${s.startedAt.slice(0, 16).replace('T', ' ')} · ${name}`;
    div.querySelector('span').textContent =
      `${s.distanceM} m · ${fmtTime(s.durationSec)} · ${fmtSplit(s.avgSplit)}/500m · ${s.avgRate ?? '--'} s/min` +
      (s.avgHr ? ` · ${s.avgHr} bpm` : '') + (s.calories != null ? ` · ${s.calories} kcal` : '') + (s.synced ? ' · ✓ synced' : '');
    el.append(div);
  }
  if (all.length > 10) el.append(Object.assign(document.createElement('div'), { className: 'muted', textContent: `+ ${all.length - 10} older` }));
}

async function exportAll() {
  const all = (await listSessions()).map(({ synced, ...s }) => s);
  const blob = new Blob([JSON.stringify(all, null, 1)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `row-coach-sessions-${sessionId(new Date()).slice(0, 10)}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

let syncing = false;
async function syncAll() {
  if (!syncConfigured(settings)) { alert('Add your GitHub owner, repo and token in Settings first.'); return; }
  if (syncing) return;
  syncing = true;
  try {
    const pending = (await listSessions()).filter((s) => !s.synced);
    if (!pending.length) { log('Sync: nothing new'); return; }
    let done = 0;
    for (const s of pending) {
      await pushSession(settings, s);
      await markSynced(s.id);
      done++;
    }
    log(`Sync: pushed ${done} session(s)`);
  } catch (e) {
    log('Sync failed (will retry next time): ' + e.message);
  } finally {
    syncing = false;
    renderSessions();
  }
}

// ---------- settings ----------
function renderSettings() {
  $('setCueEvery').value = settings.cueEvery;
  $('setVoiceRate').value = settings.voiceRate;
  $('setTol').value = settings.splitTolerance;
  $('setOwner').value = settings.ghOwner;
  $('setRepo').value = settings.ghRepo;
  $('setBranch').value = settings.ghBranch;
  $('setToken').value = settings.ghToken;
  $('setAutoSync').checked = !!settings.autoSync;
}

function readSettings() {
  settings = {
    ...settings,
    cueEvery: Math.max(0, Number($('setCueEvery').value) || 0),
    voiceRate: Number($('setVoiceRate').value) || 1,
    splitTolerance: Math.max(1, Number($('setTol').value) || 3),
    ghOwner: $('setOwner').value.trim(),
    ghRepo: $('setRepo').value.trim(),
    ghBranch: $('setBranch').value.trim() || 'main',
    ghToken: $('setToken').value.trim(),
    autoSync: $('setAutoSync').checked,
  };
  saveSettings(settings);
  log('Settings saved');
}

// ---------- wire up ----------
$('btnConnect').onclick = connectRower;
$('btnHr').onclick = connectHr;
$('btnStart').onclick = startWorkout;
$('btnWeight').onclick = askWeight;
$('btnStop').onclick = () => runner?.finish();
$('btnExport').onclick = exportAll;
$('btnSync').onclick = syncAll;
$('btnSaveSettings').onclick = readSettings;
$('btnTestVoice').onclick = () => { readSettings(); speak('Split 2 oh 5, rate 24, heart 150.', 'high'); };
$('btnPullPlan').onclick = async () => {
  if (!syncConfigured(settings)) { alert('Add your GitHub settings first.'); return; }
  try { usePlan(await pullPlan(settings), 'GitHub'); } catch (e) { alert('Could not load plan: ' + e.message); }
};
$('planFile').onchange = async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  try { usePlan(JSON.parse(await f.text()), f.name); } catch (err) { alert('Not valid JSON: ' + err.message); }
};
$('btnPastePlan').onclick = () => {
  try { usePlan(JSON.parse($('planText').value), 'paste') && ($('planText').value = ''); }
  catch (err) { alert('Not valid JSON: ' + err.message); }
};

async function init() {
  const lastSource = localStorage.getItem('lastSource');
  if (lastSource) $('sourceSel').value = lastSource;
  renderSettings();
  showWeight();
  askWeight();
  if (!plan) {
    try { usePlan(await (await fetch('plans/example-plan.json')).json(), 'example'); } catch { renderPlan(); }
  } else {
    renderPlan();
  }
  await renderSessions();
  const persisted = await requestPersistence();
  log(`Storage persistent: ${persisted ? 'yes' : 'not granted (install the app to help)'}`);
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch((e) => log('SW: ' + e.message));
  if (settings.autoSync && syncConfigured(settings)) syncAll(); // retry anything that failed earlier
  log(`Ready. Web Serial: ${'serial' in navigator}, WebUSB: ${'usb' in navigator}, Bluetooth: ${'bluetooth' in navigator}`);
}
init();
