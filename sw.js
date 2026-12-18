/* Offline cache. Bump VERSION when files change. */
const VERSION = 'pm-v14';
const CORE = ['./', 'index.html', 'css/app.css', 'js/app.js', 'js/pipeline.js', 'js/aipatch.js',
  'vendor/d3-array.min.js', 'vendor/d3-contour.min.js', 'vendor/ag-psd.min.js',
  'manifest.webmanifest', 'icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png'];
self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(CORE)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  const cdn = /jsdelivr\.net|staticimgly\.com/.test(url.hostname);
  if (url.origin !== location.origin && !cdn) return;
  e.respondWith(caches.match(req).then(hit => hit || fetch(req).then(res => {
    if (res.ok || res.type === 'opaque') { const copy = res.clone(); caches.open(VERSION).then(c => c.put(req, copy)); }
    return res;
  })));
});
