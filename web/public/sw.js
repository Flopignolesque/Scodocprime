// Service worker : met en cache UNIQUEMENT les fichiers du site, jamais les réponses /api (notes, sessions).
const VERSION = "sp-v4";
const SHELL = [
  "/", "/index.html", "/css/app.css", "/manifest.webmanifest", "/fonts/bricolage.woff2",
  "/js/app.js", "/js/api.js", "/js/dom.js", "/js/envelope.js", "/js/vault.js", "/js/state.js", "/js/notes.js",
  "/js/online.js", "/js/themes.js",
  "/js/themes-data.js",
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

// Notifications : texte court venant de notre serveur, affiché tel quel (jamais interprété comme du HTML).
self.addEventListener("push", (ev) => {
  let d = {};
  try {
    d = ev.data ? ev.data.json() : {};
  } catch {
    d = {};
  }
  const url = typeof d.url === "string" && /^\/[a-z0-9/#-]*$/i.test(d.url) ? d.url : "/";
  ev.waitUntil(
    self.registration.showNotification(String(d.title || "ScoDoc Prime").slice(0, 80), {
      body: String(d.body || "").slice(0, 180),
      tag: String(d.tag || "sp").slice(0, 32),
      icon: "/icons/icon-192.png",
      data: { url },
    }),
  );
});

self.addEventListener("notificationclick", (ev) => {
  ev.notification.close();
  const url = (ev.notification.data && ev.notification.data.url) || "/";
  ev.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
      for (const c of list) {
        if (new URL(c.url).origin === self.location.origin && "focus" in c) {
          c.navigate(url).catch(() => {});
          return c.focus();
        }
      }
      return self.clients.openWindow(url);
    }),
  );
});
