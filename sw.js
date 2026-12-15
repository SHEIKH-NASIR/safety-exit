const CACHE_NAME = "campusresq-offline-v1";
const APP_SHELL_URLS = ["/", "/index.html", "/index.js", "/index.css"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return Promise.allSettled(
        APP_SHELL_URLS.map((url) =>
          fetch(url, { cache: "no-store" })
            .then((res) => (res && res.ok ? cache.put(url, res) : null))
            .catch(() => null)
        )
      );
    })
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (!req || req.method !== "GET") return;

  let reqUrl;
  try {
    reqUrl = new URL(req.url);
  } catch {
    return;
  }

  // Never cache dynamic/auth/emergency backend endpoints or non-HTTP(S) schemes
  if (!reqUrl.protocol.startsWith("http")) return;
  if (
    reqUrl.pathname.startsWith("/api/") ||
    reqUrl.pathname === "/healthz"
  ) {
    return;
  }

  const isStaticAsset =
    /\.(?:wasm|glb|png|jpg|jpeg|svg|woff2?|css)$/i.test(reqUrl.pathname) ||
    reqUrl.hostname.includes("cdn.jsdelivr.net");

  if (isStaticAsset) {
    event.respondWith(
      caches.match(req).then((cached) => {
        const netFetch = fetch(req)
          .then((res) => {
            if (res && res.ok) {
              const copy = res.clone();
              caches.open(CACHE_NAME).then((c) => c.put(req, copy));
            }
            return res;
          })
          .catch(() => cached);
        return cached || netFetch;
      })
    );
    return;
  }

  // App shell HTML/JS: network-first so updates show immediately, offline cache fallback
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok && reqUrl.origin === self.location.origin) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(req, copy));
        }
        return res;
      })
      .catch(async () => {
        const cached = await caches.match(req);
        if (cached) return cached;
        if (req.mode === "navigate") {
          return (
            (await caches.match("/index.html")) ||
            (await caches.match("/")) ||
            new Response("CampusResQ Offline", {
              status: 200,
              headers: { "Content-Type": "text/html" },
            })
          );
        }
        return new Response("Offline", { status: 503 });
      })
  );
});
