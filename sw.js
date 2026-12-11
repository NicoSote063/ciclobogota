// CicloBogotá – service worker: funciona sin conexión y se actualiza sola.
const SHELL = 'cb-shell-v12';
const DATA = 'cb-data';
const TILES = 'cb-tiles';
const MAX_TILES = 4000;
const SHELL_FILES = [
  './', 'index.html', 'css/app.css', 'js/app.js', 'js/graph.js', 'js/geocode.js', 'js/holidays.js', 'js/nav.js',
  'js/cloud.js', 'js/firebase-config.js', 'js/servicios.js', 'js/comunidad.js',
  'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/sotelo-simbolo.svg', 'icons/sotelo-logo.svg',
  'https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.js',
  'https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.css',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(SHELL_FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k.startsWith('cb-shell') && k !== SHELL).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin === location.origin) {
    // Datos con versión en la URL: nunca cambian, caché primero
    if (url.pathname.includes('/data/') && url.searchParams.has('v')) return e.respondWith(cacheFirst(DATA, req));
    // Código de la app y meta.json: red primero (siempre la última versión), caché si no hay señal
    return e.respondWith(networkFirst(SHELL, req));
  }
  if (url.hostname === 'unpkg.com') return e.respondWith(cacheFirst(SHELL, req));
  // SDK de Firebase (cuenta con Google): versión fija en la URL, caché primero
  if (url.hostname === 'www.gstatic.com' && url.pathname.startsWith('/firebasejs/')) return e.respondWith(cacheFirst(SHELL, req));
  if (url.hostname.endsWith('openfreemap.org') || url.hostname === 'tile.openstreetmap.org') {
    return e.respondWith(staleWhileRevalidate(TILES, req));
  }
});

async function cacheFirst(name, req) {
  const c = await caches.open(name);
  const hit = await c.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok) c.put(req, res.clone());
  return res;
}

async function networkFirst(name, req) {
  const c = await caches.open(name);
  try {
    // cache: 'no-cache' obliga a revalidar con el servidor (respuesta 304 si no cambió)
    const res = await Promise.race([fetch(req, { cache: 'no-cache' }), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 5000))]);
    if (res.ok) c.put(req, res.clone());
    return res;
  } catch (err) {
    const hit = (await c.match(req)) || (await c.match(req, { ignoreSearch: true }));
    if (hit) return hit;
    throw err;
  }
}

let puts = 0;
async function staleWhileRevalidate(name, req) {
  const c = await caches.open(name);
  const hit = await c.match(req);
  const net = fetch(req).then((res) => {
    if (res.ok) {
      c.put(req, res.clone());
      if (++puts % 100 === 0) trim(c);
    }
    return res;
  }).catch(() => hit);
  return hit || net;
}

async function trim(c) {
  const keys = await c.keys();
  for (let i = 0; i < keys.length - MAX_TILES; i++) await c.delete(keys[i]);
}
