// Minimal service worker: makes the app installable and keeps the shell
// usable on a flaky connection. API calls always go to the network.
const CACHE = "familly-v34";
const SHELL = ["/", "/style.css", "/app.js", "/vendor/fullcalendar.js", "/vendor/fullcalendar-fr.js", "/manifest.webmanifest"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin || url.pathname.startsWith("/api/") || url.pathname.startsWith("/l/")) return;
  // Network first, cache as fallback, so updates show up immediately.
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
        }
        return res;
      })
      .catch(() => caches.match(e.request)),
  );
});

// --- push notifications ---------------------------------------------------

self.addEventListener("push", (e) => {
  let msg = {};
  try {
    msg = e.data ? e.data.json() : {};
  } catch {}
  e.waitUntil(
    self.registration.showNotification(msg.title || "Familly", {
      body: msg.body || "",
      icon: "/icons/icon-192.png",
      badge: "/icons/badge-96.png",
      tag: msg.tag,
      data: { url: msg.url || "/" },
    }),
  );
});

// Tapping a notification opens the app where it points, reusing an open window when there is one.
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || "/", location.origin).href;
  e.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(async (windows) => {
      const win = windows.find((w) => new URL(w.url).origin === location.origin);
      if (!win) return self.clients.openWindow(url);
      await win.focus();
      return win.navigate(url).catch(() => self.clients.openWindow(url));
    }),
  );
});
