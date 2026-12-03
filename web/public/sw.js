// Service worker : met en cache UNIQUEMENT les fichiers du site, jamais les réponses /api (notes, sessions).
const VERSION = "sp-v2";
const SHELL = [
  "/", "/index.html", "/css/app.css", "/manifest.webmanifest", "/fonts/bricolage.woff2",
  "/js/app.js", "/js/api.js", "/js/dom.js", "/js/envelope.js", "/js/vault.js", "/js/state.js", "/js/notes.js",
  "/js/online.js", "/js/themes.js",
  "/icons/icon-192.png", "/icons/apple-touch-icon.png",
];

self.addEventListener("install", (ev) => {
  ev.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (ev) => {
  ev.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (ev) => {
  const url = new URL(ev.request.url);
  if (ev.request.method !== "GET" || url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/")) return; // toujours le réseau, jamais de cache
  // Réseau d'abord (pour recevoir les mises à jour), cache si hors ligne.
  ev.respondWith(
    fetch(ev.request)
      .then((res) => {
        if (res.ok && (SHELL.includes(url.pathname) || /^\/(js|css|fonts|icons)\//.test(url.pathname))) {
          const copy = res.clone();
          caches.open(VERSION).then((c) => c.put(ev.request, copy));
        }
        return res;
      })
      .catch(() => caches.match(ev.request).then((r) => r || caches.match("/"))),
  );
});
