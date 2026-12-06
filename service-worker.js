self.addEventListener("install", event => event.waitUntil(self.skipWaiting()));
self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));

self.addEventListener("fetch", event => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== "GET" || request.mode !== "navigate" ||
      !url.href.startsWith(self.registration.scope)) return;

  event.respondWith(fetch(request).catch(() => new Response(`<!doctype html>
    <html lang="it">
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Prezzi3D · Connessione assente</title>
    <body style="font:1rem/1.5 system-ui,sans-serif;margin:2rem;color:#1b2620;background:#f1f5f0">
    <main>
      <h1>Connessione assente</h1>
      <p>Ricollegati a Internet per vedere prezzi e disponibilità.</p>
      <a href="${self.registration.scope}">Riprova</a>
    </main>
    </body>
    </html>`, {
    status: 503,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }
  })));
});
