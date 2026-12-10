// Offline support: network first (so updates arrive), cache as fallback (so it works with no signal).
// Bump VERSION when you change files if you want old caches cleared.
const VERSION = 'row-coach-v2';
const ASSETS = [
  './', './index.html', './app.js', './sources.js', './parsers.js', './engine.js',
  './store.js', './sync.js', './util.js', './manifest.webmanifest',
  './icons/icon-192.png', './icons/icon-512.png', './plans/example-plan.json',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return; // GitHub API etc. go straight through
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        const copy = res.clone();
        caches.open(VERSION).then((c) => c.put(e.request, copy));
        return res;
      })
      .catch(() => caches.match(e.request, { ignoreSearch: true })),
  );
});
