// Vaulted service worker.
//
// Why this exists:
//  1. Chrome only offers "Install" when a service worker with a *fetch* handler
//     is controlling the page. This file provides that, so the install banner
//     (App.js) reappears.
//  2. The page (index.html) and the other files are network-first: while online
//     the latest is always fetched, so a new version shows straight away. The
//     cache is only the fallback when the device is offline.
//  3. The app's code files under /static/ have their version in their names, so
//     a name never changes what's in it (v1.40.1). Once fetched they come from
//     this phone's cache, and launches don't wait on the network for them. The
//     page names the files it needs, so a new version still loads its own; old
//     versions' files are deleted once a newer page has loaded.
//
// It deliberately ignores API calls and anything cross-origin (Supabase,
// Anthropic) so those always hit the network untouched.

const CACHE = "vaulted-runtime";
const SHARE_CACHE = "vaulted-share";
const SHELL = ["/", "/index.html", "/manifest.json", "/favicon.ico", "/icon-192.png", "/icon-512.png"];
const STATIC = /^\/static\//;
const CHUNK_KEEP_DAYS = 60;   // code split off the main bundle (charts…), kept this long once fetched

// After a page loads: delete the code files it doesn't name. Old main bundles go at once (the big
// ones, one per version); split-off chunks once they're older than CHUNK_KEEP_DAYS (the page loads
// them itself, so they aren't named in it). Old copies of the page saved under other addresses go too.
async function tidy(page) {
  try {
    const html = await page.text();
    const keep = new Set(html.match(/\/static\/(?:js|css)\/[^"' )>]+/g) || []);
    if (!keep.size) return;
    const c = await caches.open(CACHE);
    for (const r of await c.keys()) {
      const u = new URL(r.url);
      if (!STATIC.test(u.pathname)) { if (u.search) await c.delete(r); continue; }
      if (keep.has(u.pathname)) continue;
      if (/\/main\.[^/]+\.(?:js|css)$/.test(u.pathname)) { await c.delete(r); continue; }
      const hit = await c.match(r);
      const at = hit ? Date.parse(hit.headers.get("date") || "") : NaN;
      if (!(Date.now() - at < CHUNK_KEEP_DAYS * 86400000)) await c.delete(r);
    }
  } catch (e) { /* tidying can wait for the next launch */ }
}

// Install: take over immediately and pre-cache the app shell for offline use.
self.addEventListener("install", (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE).then((c) => c.addAll(SHELL)).catch(() => {})
  );
});

// Activate: delete every other cache (this wipes the old aggressive cache that
// caused the stale-JS bug) and take control of open pages.
self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE && k !== SHARE_CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Fetch: the app's code from the cache once it's there; everything else network-first.
self.addEventListener("fetch", (event) => {
  const req = event.request;
  const url = new URL(req.url);

  // Web Share Target: receive PDFs and (v1.43.0) photos shared into the app, stash them in a
  // cache, then redirect into the app which picks them up on load.
  if (req.method === "POST" && url.origin === self.location.origin && url.pathname === "/share-target") {
    event.respondWith((async () => {
      try {
        const formData = await req.formData();
        const files = formData.getAll("payslips").filter(Boolean);
        const share = await caches.open(SHARE_CACHE);
        await Promise.all(files.map((f, i) =>
          share.put(`/shared-file-${i}`, new Response(f, { headers: { "Content-Type": f.type || "application/pdf", "X-File-Name": encodeURIComponent(f.name || `shared-${i}.pdf`) } }))
        ));
        await share.put("/shared-meta", new Response(JSON.stringify({ count: files.length, at: Date.now() }), { headers: { "Content-Type": "application/json" } }));
      } catch (e) { /* fall through to the app either way */ }
      return Response.redirect("/", 303);
    })());
    return;
  }

  // Let non-GET, cross-origin (Supabase/Anthropic), and API calls pass straight
  // through to the network — never cache or intercept them.
  if (req.method !== "GET") return;
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/")) return;

  // The app's code: this phone's copy if it has one (the name says which version it is).
  if (STATIC.test(url.pathname)) {
    event.respondWith(
      caches.open(CACHE).then(async (c) => {
        const hit = await c.match(req);
        if (hit) return hit;
        const res = await fetch(req);
        if (res && res.status === 200 && res.type === "basic") event.waitUntil(c.put(req, res.clone()));
        return res;
      }).catch(() => fetch(req))
    );
    return;
  }

  // Everything else: network first, the cache only as an offline fallback. The page is saved under
  // one address, and once it's in, the old versions' code is tidied away.
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.status === 200 && res.type === "basic") {
          const nav = req.mode === "navigate";
          const copy = res.clone();
          const page = nav ? res.clone() : null;
          event.waitUntil(caches.open(CACHE).then((c) => c.put(nav ? "/index.html" : req, copy)).then(() => (page ? tidy(page) : null)).catch(() => {}));
        }
        return res;
      })
      .catch(() =>
        // Offline: the page saved last time (which names code this phone still has), or the cached copy.
        (req.mode === "navigate" ? caches.match("/index.html") : caches.match(req)).then((cached) => cached || caches.match("/index.html"))
      )
  );
});

// Let the page tell a waiting worker to activate immediately.
self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") self.skipWaiting();
});
