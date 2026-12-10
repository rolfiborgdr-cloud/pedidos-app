const CACHE_NAME = 'mozza-pwa-v8';

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.map((k) => caches.delete(k))))
  );
  self.clients.claim();
});

// No interceptar peticiones para evitar servir bundles JS viejos tras un deploy
self.addEventListener('fetch', () => {});