// Expo Hub · service worker minimo: serve a "Installa app" di Chrome/Edge. Tiene in memoria SOLO i file della pagina
// (mai le risposte del motore né i file caricati), così l'app si apre subito; i dati arrivano sempre dal motore.
const VERSIONE = "expohub-86";
const FILE = ["./", "index.html", "config.js", "kit/colori_ares_glass.css", "kit/ares_glass.css", "kit/ares_glass.js",
  "stile.css", "tema_scuro.css", "icone.js", "lingue.js", "lasit.js", "app.js", "icona.svg", "icona_192.png", "icona_512.png", "manifest.webmanifest"];
// (debug 2026-12-02) all'installazione i file presi dal server, non dalla cache del browser (fino a 10 minuti vecchia)
self.addEventListener("install", (e) => { e.waitUntil(caches.open(VERSIONE).then((c) => c.addAll(FILE.map((f) => new Request(f, { cache: "reload" }))))); self.skipWaiting(); });
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((k) => Promise.all(k.filter((n) => n !== VERSIONE).map((n) => caches.delete(n)))));
  self.clients.claim();
});
self.addEventListener("fetch", (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== "GET" || u.origin !== self.location.origin) return;     // motore e Drive: sempre dalla rete
  // prima la rete (pagina sempre aggiornata), la copia solo se la rete non c'è. `no-cache`: GitHub Pages dice al browser
  // di tenere i file 10 minuti, e l'app installata mostrava la versione vecchia; così chiede sempre al server se è
  // cambiato qualcosa (risposta minima, 304, se non è cambiato) (utente 2026-11-26)
  e.respondWith(fetch(e.request, { cache: "no-cache" }).then((r) => {
    // in memoria SOLO le risposte buone (revisione 2026-11-27: un 404, un errore o la pagina di login di un Wi-Fi
    // pubblico finivano in memoria e si vedevano senza rete al posto della pagina)
    // (debug 2026-12-02) non i controlli della versione (index.html?nc=...: centinaia di copie al giorno)
    if (r.ok && r.type === "basic" && e.request.cache !== "no-store" && !u.searchParams.has("nc")) { const copia = r.clone(); caches.open(VERSIONE).then((c) => c.put(e.request, copia)); }
    return r;
  }).catch(() => caches.match(e.request).then((x) => x || caches.match(e.request, { ignoreSearch: true }))));
});
