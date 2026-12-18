const CACHE = "devmoter-fast-v25";
const OWN_CACHE = /^devmoter-fast-v\d+(?:-[0-9A-Za-z][0-9A-Za-z._-]{0,63})?$/;
const isSiblingApp = url => url.pathname === "/apps" || url.pathname.startsWith("/apps/");
// Only the explicitly public PWA metadata routes in server.mjs are eligible.
// Never cache the authenticated shell, bundles, previews or arbitrary pages.
const PUBLIC_ASSETS = new Set([
  "/manifest.webmanifest", "/icon-192.png", "/icon-512.png",
  "/icon-maskable-512.png", "/apple-touch-icon.png"
]);
const BYPASS = new Set(["/api", "/login.html", "/login.js", "/pair.html", "/pair.js", "/sw.js"]);

function isSameOriginUrl(url) {
  return (url.protocol === "http:" || url.protocol === "https:") && url.origin === self.location.origin;
}

function resolveNotificationTarget(rawUrl) {
  const fallback = new URL("/", self.location.origin).href;
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return fallback;
  try {
    const parsed = new URL(rawUrl, self.location.origin);
    return isSameOriginUrl(parsed) && !isSiblingApp(parsed) ? parsed.href : fallback;
  } catch {
    return fallback;
  }
}

self.addEventListener("install", event => {
  // No authenticated precache and no network dependency during installation.
  event.waitUntil((async () => {
    try { await caches.open(CACHE); } catch { /* Cache storage is optional. */ }
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    try {
      const keys = await caches.keys();
      await Promise.allSettled(keys.filter(key => key !== CACHE && OWN_CACHE.test(key)).map(key => caches.delete(key)));
    } catch { /* Old caches are never consulted by this worker. */ }
    await self.clients.claim();
  })());
});

function unavailableResponse() {
  return new Response("DevMoter FAST is temporarily unavailable. Please retry in a moment.", {
    status: 503,
    statusText: "Service Unavailable",
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      "retry-after": "5"
    }
  });
}

function cacheable(response, request) {
  if (!response || response.status !== 200 || response.redirected || response.type === "opaque") return false;
  if (response.url && response.url !== request.url) return false;
  const directives = (response.headers.get("cache-control") || "").toLowerCase().split(",").map(value => value.trim());
  return directives.includes("public") && !directives.some(value => /^(private|no-store|no-cache)(?:\s*=|$)/.test(value));
}

async function networkFirst(request, publicAsset) {
  try {
    const response = await fetch(request, { cache: "no-store", ...(publicAsset ? { credentials: "omit" } : {}) });
    if (response) {
      if (publicAsset) {
        try {
          if (cacheable(response, request)) {
            await (await caches.open(CACHE)).put(request, response.clone());
          } else {
            // Revoke a previously cacheable entry when the server changes policy.
            await (await caches.open(CACHE)).delete(request);
          }
        } catch { /* Always preserve the live response. */ }
      }
      return response;
    }
  } catch { /* Offline or network failure. */ }
  if (publicAsset) {
    try {
      const cached = await (await caches.open(CACHE)).match(request);
      if (cacheable(cached, request)) return cached;
    } catch { /* Cache miss or storage failure. */ }
  }
  return unavailableResponse();
}

self.addEventListener("fetch", event => {
  const request = event.request;
  if (request.method !== "GET") return;
  let url;
  try { url = new URL(request.url); } catch { return; }
  if (!isSameOriginUrl(url) || isSiblingApp(url)) return;
  if (BYPASS.has(url.pathname) || url.pathname.startsWith("/api/")) return;
  const publicAsset = PUBLIC_ASSETS.has(url.pathname) && !url.search &&
    !request.headers.has("authorization") && request.mode !== "navigate";
  event.respondWith(networkFirst(request, publicAsset));
});

self.addEventListener("push", event => {
  event.waitUntil((async () => {
    let notification = {
      title: "DevMoter",
      body: "Your coding agent needs attention.",
      url: "/"
    };

    try {
      const subscription = await self.registration.pushManager.getSubscription();
      if (subscription) {
        const response = await fetch("/api/push/pending", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ endpoint: subscription.endpoint }),
          cache: "no-store"
        });
        if (response.ok) {
          const payload = await response.json();
          if (payload?.notification) notification = payload.notification;
        }
      }
    } catch {
      // Keep the privacy-preserving fallback.
    }

    await self.registration.showNotification(notification.title || "DevMoter", {
      body: notification.body || "Your coding agent needs attention.",
      tag: `devmoter:${notification.url || "/"}`,
      data: { url: notification.url || "/" }
    });
  })());
});

self.addEventListener("notificationclick", event => {
  event.notification.close();
  const target = resolveNotificationTarget(event.notification?.data?.url);
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of windows) {
      let clientUrl;
      try { clientUrl = new URL(client.url); } catch { continue; }
      if (!isSameOriginUrl(clientUrl) || isSiblingApp(clientUrl)) continue;
      await client.navigate(target);
      return client.focus();
    }
    return self.clients.openWindow(target);
  })());
});
