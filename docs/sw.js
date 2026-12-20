// Keeps the app shell available offline. Network first, so a new version shows
// up on the next load; the PillDrops API and the agents are never cached.
// A new worker waits until the app asks it to take over (the "Update" button),
// so an update never reloads the page in the middle of a task.
const VERSION = '1.6.0'
const CACHE = 'freefall-control-' + VERSION
const SHELL = ['./', 'index.html', 'app.js', 'manifest.webmanifest', 'icon.svg', 'icon-192.png', 'icon-512.png']

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)))
})

self.addEventListener('message', e => {
  if (e.data === 'SKIP_WAITING') self.skipWaiting()
})

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))))
  self.clients.claim()
})

self.addEventListener('fetch', e => {
  const req = e.request
  const url = new URL(req.url)
  // auth.html carries a one-time sign-in code: never kept in the cache.
  if (req.method !== 'GET' || url.origin !== self.location.origin || url.pathname.endsWith('/auth.html')) return
  e.respondWith(
    fetch(req)
      .then(res => {
        const copy = res.clone()
        caches.open(CACHE).then(c => c.put(req, copy))
        return res
      })
      .catch(() => caches.match(req)),
  )
})
