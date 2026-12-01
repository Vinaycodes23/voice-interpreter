const CACHE = 'vaani-shell-v10'
const shell = ['/', '/style.css', '/app.js', '/languages.js', '/capture.js', '/demo.js', '/manifest.webmanifest', '/icon-192.png', '/icon-512.png']

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(shell)))
})

self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys().then((keys) =>
    Promise.all(keys.filter((key) => key.startsWith('vaani-shell-') && key !== CACHE)
      .map((key) => caches.delete(key)))))
})

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url)
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || !shell.includes(url.pathname)) return
  event.respondWith(fetch(event.request).catch(async () =>
    (await caches.match(event.request)) || Response.error()))
})
