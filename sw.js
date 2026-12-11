/* L'app si apre anche senza rete: i file dell'app restano in memoria sul telefono.
   I libri sono in IndexedDB e non passano di qui. */
const CACHE = "lettore-v4";
const FILES = ["./", "index.html", "style.css", "app.js", "fflate.js", "manifest.webmanifest",
  "icon-192.png", "icon-512.png", "apple-touch-icon.png", "pages.js",
  "lib/pdf.min.mjs", "lib/pdf.worker.min.mjs", "lib/pdf-lib.min.js"];
self.addEventListener("install", (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES))); self.skipWaiting(); });
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))));
  self.clients.claim();
});
// prima la rete (così gli aggiornamenti arrivano), se manca la copia salvata
self.addEventListener("fetch", (e) => {
  if (e.request.method !== "GET" || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(fetch(e.request).then((r) => {
    if (r.ok) { const copy = r.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); }
    return r;
  }).catch(() => caches.match(e.request, { ignoreSearch: true }).then((r) => r || caches.match("index.html"))));
});
