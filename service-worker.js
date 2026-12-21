const CACHE_NAME = 'ndow-instructor-shell-v1';
const APP_SHELL = [
  './',
  './index.html',
  './manifest.webmanifest',
  './images/ndow-instructor-128x128.ico',
  './images/ndow-instructor-256x256.ico',
  './images/ndow-instructor-48x48.ico'
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(
        keys.filter(key => key !== CACHE_NAME).map(key => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

// Keep the application shell available for launch. Live data and API requests
// remain network-only so the installed app does not present stale account data.
self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET' || new URL(request.url).origin !== self.location.origin) return;

  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request).catch(() => caches.match('./index.html'))
    );
    return;
  }

  const url = new URL(request.url);
  const isShellAsset = APP_SHELL.some(path => url.pathname.endsWith(path.replace('./','')));
  if (isShellAsset) {
    event.respondWith(
      caches.match(request).then(cached => cached || fetch(request))
    );
  }
});