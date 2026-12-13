// App-shell service worker: precache the shell on install, serve
// cache-first for same-origin assets, network-first for navigations.
// Bump CACHE when deploying changes to core/app files (asset URLs in
// index.html are versioned with ?v= for CSS/JS entry points).
const CACHE = 'png2svg-v1';
const ASSETS = [
  './',
  'index.html',
  'manifest.webmanifest',
  'src/app/styles.css?v=7',
  'src/app/main.js?v=10',
  'src/app/worker.js?v=9',
  'src/app/samples.js',
  'src/core/color.js',
  'src/core/contour.js',
  'src/core/fill.js',
  'src/core/geometry.js',
  'src/core/image.js',
  'src/core/optimize.js',
  'src/core/primitives.js',
  'src/core/raster.js',
  'src/core/segmentation.js',
  'src/core/subpixel.js',
  'src/core/svg.js',
  'src/core/trace.js',
];

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    for (const url of ASSETS) {
      try { await cache.add(url); } catch { /* one bad asset must not kill install */ }
    }
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key !== CACHE) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  if (e.request.mode === 'navigate') {
    e.respondWith((async () => {
      try {
        const res = await fetch(e.request);
        const cache = await caches.open(CACHE);
        cache.put('./', res.clone());
        return res;
      } catch {
        const cache = await caches.open(CACHE);
        return (await cache.match('./')) || (await cache.match('index.html')) || Response.error();
      }
    })());
    return;
  }
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(e.request);
    if (hit) return hit;
    const res = await fetch(e.request);
    if (res.ok) cache.put(e.request, res.clone());
    return res;
  })());
});
