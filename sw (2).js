// Guarda la app para usarla sin internet y permite usar varios núcleos
const CACHE = "aion-v6";
const CDN = "https://cdn.jsdelivr.net/npm/@wllama/wllama@2.3.1/esm/";
const FILES = ["./", "index.html", "app.js",
  CDN + "single-thread/wllama.wasm", CDN + "multi-thread/wllama.wasm"];

self.addEventListener("install", e => {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then(c => Promise.allSettled(FILES.map(f => c.add(f)))));
});
self.addEventListener("activate", e => e.waitUntil(
  caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim())
));

function isolate(res) {
  if (res.status === 0) return res;
  const headers = new Headers(res.headers);
  headers.set("Cross-Origin-Opener-Policy", "same-origin");
  headers.set("Cross-Origin-Embedder-Policy", "require-corp");
  headers.set("Cross-Origin-Resource-Policy", "cross-origin");
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

self.addEventListener("fetch", e => {
  const url = new URL(e.request.url);
  const own = url.origin === location.origin;
  // El modelo se guarda aparte; no se intercepta
  if (e.request.method !== "GET" || (!own && url.hostname !== "cdn.jsdelivr.net")) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const cached = await cache.match(e.request);
    if (!own && cached) return isolate(cached);
    try {
      const res = await fetch(e.request);
      if (res.ok) cache.put(e.request, res.clone());
      return isolate(res);
    } catch (err) {
      if (cached) return isolate(cached);
      throw err;
    }
  })());
});
