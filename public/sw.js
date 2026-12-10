const CACHE_NAME = 'mozza-pwa-v1';
const STATIC_ASSETS = [
  '/manifest.json',
  '/splash-mozza.png.png',
  '/splash-mozza1.png',
  '/logo-mozza.png',
  '/mozzitos.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(STATIC_ASSETS)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // Nunca cachear APIs, Supabase ni paneles operativos en tiempo real
  if (
    url.origin !== self.location.origin ||
    url.pathname.startsWith('/api/') ||
    url.pathname.startsWith('/admin') ||
    url.pathname.startsWith('/cadete') ||
    url.pathname.startsWith('/superadmin')
  ) {
    return;
  }

  // Imágenes estáticas: caché primero con actualización en segundo plano
  if (req.destination === 'image') {
    event.respondWith(
      caches.match(req).then((cached) => {
        const networkFetch = fetch(req)
          .then((res) => {
            if (res.ok) {
              const clone = res.clone();
              caches.open(CACHE_NAME).then((cache) => cache.put(req, clone));
            }
            return res;
          })
          .catch(() => cached);
        return cached || networkFetch;
      })
    );
    return;
  }

  // Navegación HTML: siempre red primero para mantener carta y estado al día
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req).catch(
        () =>
          new Response(
            '<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sin conexión | Mozza</title></head><body style="background:#0d0d0d;color:#facc15;font-family:sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;text-align:center;padding:24px;"><div><h1 style="margin-bottom:8px;">Sin conexión a internet</h1><p style="color:#e5e5e5;font-size:14px;">Verificá tus datos o Wi-Fi y tocá reintentar para ver la carta de Mozza.</p></div></body></html>',
            { headers: { 'Content-Type': 'text/html; charset=utf-8' } }
          )
      )
    );
  }
});