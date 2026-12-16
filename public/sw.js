// Service worker de PasaFull: permite instalarla como app y recibir "Compartir -> PasaFull".
const CACHE = 'pasafull-v2';
const COMPARTIDOS = 'pasafull-compartidos';
const SHELL = ['/', '/index.html', '/app.js', '/style.css', '/manifest.json', '/icon-192.png', '/icon-512.png', '/icon-maskable-512.png'];

self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL))); self.skipWaiting(); });
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE && k !== COMPARTIDOS).map(k => caches.delete(k)))));
  self.clients.claim();
});

// Android: el usuario elige fotos/videos en la galería -> Compartir -> PasaFull.
// Los guardamos tal cual (sin tocar un byte) y abrimos la app para enviarlos.
async function recibirCompartidos(request) {
  try {
    const form = await request.formData();
    const archivos = form.getAll('archivos').filter(f => f && typeof f === 'object');
    const cache = await caches.open(COMPARTIDOS);
    for (const k of await cache.keys()) await cache.delete(k);
    let i = 0;
    for (const f of archivos) {
      await cache.put(`/compartido/${Date.now()}-${i++}`, new Response(f, {
        headers: { 'Content-Type': f.type || 'application/octet-stream', 'X-Nombre': encodeURIComponent(f.name || 'archivo'), 'X-Mod': String(f.lastModified || Date.now()) },
      }));
    }
    return Response.redirect(`/?compartido=${archivos.length}`, 303);
  } catch (e) {
    return Response.redirect('/', 303);
  }
}

self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (u.origin !== location.origin) return;
  if (e.request.method === 'POST' && u.pathname === '/compartir') { e.respondWith(recibirCompartidos(e.request)); return; }
  if (e.request.method !== 'GET' || ['/config', '/qr', '/ws'].includes(u.pathname)) return;
  e.respondWith(fetch(e.request).then(r => {
    if (r.ok) { const copia = r.clone(); caches.open(CACHE).then(c => c.put(e.request, copia)); }
    return r;
  }).catch(() => caches.match(e.request, { ignoreSearch: true }).then(r => r || caches.match('/index.html'))));
});
