// Sessions live on the phone in IndexedDB. Settings and the current plan live in localStorage.

const DB_NAME = 'row-coach';
const STORE = 'sessions';
let dbPromise;

function db() {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function run(mode, fn) {
  return db().then((d) => new Promise((resolve, reject) => {
    const tx = d.transaction(STORE, mode);
    const req = fn(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(req?.result);
    tx.onerror = () => reject(tx.error);
  }));
}

export const saveSession = (s) => run('readwrite', (st) => st.put(s));
export const getSession = (id) => run('readonly', (st) => st.get(id));
export const listSessions = () =>
  run('readonly', (st) => st.getAll()).then((all) => all.sort((a, b) => b.startedAt.localeCompare(a.startedAt)));

export async function markSynced(id) {
  const s = await getSession(id);
  if (!s) return;
  s.synced = true;
  await saveSession(s);
}

// Asks Chrome not to clear this site's storage when space runs low.
export async function requestPersistence() {
  try { return await navigator.storage?.persist?.(); } catch { return false; }
}

const DEFAULT_SETTINGS = {
  cueEvery: 60,        // seconds between status cues (0 = off)
  voiceRate: 1,        // speech speed
  splitTolerance: 3,   // seconds off target split before a nudge
  autoSync: true,      // push to GitHub after each workout
  ghOwner: '',
  ghRepo: '',
  ghBranch: 'main',
  ghToken: '',
  weightKg: null,     // last weight entered, used to prefill the prompt
  weightUnit: 'kg',   // 'kg' or 'lb'
};

export function loadSettings() {
  try { return { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem('settings') || '{}') }; }
  catch { return { ...DEFAULT_SETTINGS }; }
}
export function saveSettings(s) { localStorage.setItem('settings', JSON.stringify(s)); }

export function loadPlan() {
  try { return JSON.parse(localStorage.getItem('plan') || 'null'); } catch { return null; }
}
export function savePlan(p) { localStorage.setItem('plan', JSON.stringify(p)); }
