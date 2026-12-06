// PitBox Tune Lab offline cache. Version changes on every build so phones pick up updates.
const CACHE = "tunelab-7a570020c5cb";
const CORE = ["./", "index.html", "manifest.webmanifest", "vendor/three.min.js", "fonts/fonts.css", "fonts/chakra-petch-latin-400-normal.woff2", "fonts/chakra-petch-latin-500-normal.woff2", "fonts/chakra-petch-latin-600-normal.woff2", "fonts/chakra-petch-latin-700-normal.woff2", "fonts/jetbrains-mono-latin-400-normal.woff2", "fonts/orbitron-latin-600-normal.woff2", "fonts/orbitron-latin-700-normal.woff2", "fonts/orbitron-latin-800-normal.woff2", "icons/icon-192.png", "icons/icon-512.png", "icons/favicon-32.png"];
self.addEventListener("install", e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(CORE)).then(() => self.skipWaiting())); });
self.addEventListener("activate", e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener("fetch", e => {
  const r = e.request; if (r.method !== "GET" || new URL(r.url).origin !== location.origin) return;
  // the page itself: network first so updates show, cache when offline
  if (r.mode === "navigate") { e.respondWith(fetch(r, { cache: "no-cache" }).then(res => { const c = res.clone(); caches.open(CACHE).then(x => x.put("index.html", c)); return res; }).catch(() => caches.match("index.html"))); return; }
  // everything else (fonts, three.js, icons, sample flight): cache first
  e.respondWith(caches.match(r).then(hit => hit || fetch(r).then(res => { if (res.ok) { const c = res.clone(); caches.open(CACHE).then(x => x.put(r, c)); } return res; })));
});
