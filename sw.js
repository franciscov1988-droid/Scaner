/* sw.js — caché para que la app funcione sin conexión.

   Estrategia: la red primero, el caché como respaldo.
   Así cualquier cambio publicado llega de inmediato cuando hay señal,
   y la app sigue abriendo sin conexión. (Antes era al revés: el caché
   primero, y una versión vieja podía quedarse pegada en el equipo.) */

const CACHE = 'escaner-libros-v4';
const ASSETS = [
  './', './index.html', './styles.css', './app.js',
  './imaging.js', './pdfwriter.js', './zipwriter.js',
  './manifest.webmanifest', './icon.svg', './icon-180.png', './icon-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE)
      // cache: 'reload' evita que el navegador aporte copias viejas al guardar.
      .then(c => Promise.allSettled(
        ASSETS.map(a => c.add(new Request(a, { cache: 'reload' })))
      ))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;

  e.respondWith((async () => {
    try {
      const fresh = await fetch(req);
      if (fresh && fresh.ok) {
        const copy = fresh.clone();
        caches.open(CACHE).then(c => c.put(req, copy)).catch(() => {});
      }
      return fresh;
    } catch {
      // Sin conexión: se responde con lo guardado.
      const hit = await caches.match(req);
      if (hit) return hit;
      if (req.mode === 'navigate') {
        const shell = await caches.match('./index.html');
        if (shell) return shell;
      }
      throw new Error('sin conexión y sin copia en caché');
    }
  })());
});

/* Permite que la página fuerce el relevo del service worker. */
self.addEventListener('message', (e) => {
  if (e.data === 'skipWaiting') self.skipWaiting();
});
