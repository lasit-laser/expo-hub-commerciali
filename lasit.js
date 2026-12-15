// Expo Hub dentro LASIT Marketing (utente 2026-12-10): la stessa pagina, aperta nel riquadro della sezione Fiere
// (…/?lm=1). Niente link personale: il lasciapassare a tempo lo dà la dashboard a chi ha già fatto l'accesso lì
// (marketing/expohub.py nel repository marketing-dashboard; il motore lo controlla in daLasitMarketing_). Resta solo in
// memoria, mai in localStorage, e si rinnova da solo. Si parla SOLO con le dashboard elencate in config.js.
//   pagina -> dashboard  {expohub: 1, tipo: "chiave"} | {tipo: "pronta"} | {tipo: "apri", url}
//   dashboard -> pagina  {lasit: 1, tipo: "chiave", chiave, durata, utente, lingua} | {tipo: "chiave", errore}
//                        {tipo: "vista", visibile} | {tipo: "lingua", lingua}
"use strict";
const LM = (() => {
  const origine = (location.ancestorOrigins && location.ancestorOrigins[0]) || "";
  const L = { dentro: window.parent !== window && /[?&]lm=1\b/.test(location.search) && (EXPO.lasit_marketing || []).includes(origine),
    utente: "", lingua: "it", visibile: true };
  if (!L.dentro) return L;
  document.documentElement.classList.add("lm");
  let chiave = "", fino = 0, inCorso = null, arriva = null, rifiuto = null, rifiutoFino = 0;
  const manda = (m) => window.parent.postMessage(Object.assign({ expohub: 1 }, m), origine);
  const lingua = (l) => { if (l === "it" || l === "en") L.lingua = l; };
  window.addEventListener("message", (e) => {
    const m = e.data;
    if (e.source !== window.parent || e.origin !== origine || !m || m.lasit !== 1) return;
    if (m.tipo === "chiave") { lingua(m.lingua); if (arriva) arriva(m); }
    else if (m.tipo === "vista") { const prima = L.visibile; L.visibile = !!m.visibile; if (!prima && L.visibile) controllaNovita(); }
    else if (m.tipo === "lingua") { lingua(m.lingua); if (!linguaPropria()) cambiaLingua(L.lingua); }
  });
  const errore = (codice) => { const e = new Error(t(codice === "rete" ? "err_rete" : "err_" + codice)); e.codice = codice; return e; };
  // il lasciapassare buono: quello che c'è, o uno nuovo negli ultimi 5 minuti (o con `nuovo`, se il motore l'ha rifiutato).
  // Una richiesta sola anche con più chiamate insieme; dopo un rifiuto si aspetta 10 s prima di richiederlo
  L.chiave = (nuovo = false) => {
    if (!nuovo && chiave && Date.now() < fino - 300000) return Promise.resolve(chiave);
    if (inCorso) return inCorso;
    if (rifiuto && Date.now() < rifiutoFino) return Promise.reject(errore(rifiuto));
    inCorso = new Promise((ok, ko) => {
      const no = (codice) => { rifiuto = codice; rifiutoFino = Date.now() + 10000; ko(errore(codice)); };
      const basta = setTimeout(() => { arriva = null; no("rete"); }, 15000);
      arriva = (m) => {
        clearTimeout(basta); arriva = null;
        if (!m.chiave) { no(m.errore === "sessione" ? "lm_sessione" : m.errore === "spento" ? "accesso" : "rete"); return; }
        chiave = String(m.chiave); fino = Date.now() + Number(m.durata) * 1000; L.utente = String(m.utente || ""); rifiuto = null;
        ok(chiave);
      };
      manda({ tipo: "chiave" });
    }).finally(() => { inCorso = null; });
    return inCorso;
  };
  L.pronta = () => manda({ tipo: "pronta" });
  // file, cartelle e siti li apre la dashboard (nell'app di LASIT Marketing una pagina non può aprire altre finestre)
  document.addEventListener("click", (e) => {
    const a = e.target.closest && e.target.closest("a[href]");
    if (!a || a.hasAttribute("download") || !/^(https?|expohub):/i.test(a.getAttribute("href"))) return;
    e.preventDefault();
    manda({ tipo: "apri", url: a.href });
  }, true);
  // come nella dashboard: F5 rilegge i dati e non ricarica tutta l'app, Ctrl + rotella non ingrandisce
  document.addEventListener("keydown", (e) => {
    if (e.key === "F5" || (e.ctrlKey && (e.key === "r" || e.key === "R"))) { e.preventDefault(); controllaNovita(); }
  });
  document.addEventListener("wheel", (e) => { if (e.ctrlKey) e.preventDefault(); }, { passive: false });
  // la scala la fa già la dashboard (il riquadro sta nel suo palco ingrandito): qui si resta a 1, e si rimpicciolisce
  // solo sotto i 1120 px di larghezza (barra laterale larga, finestra stretta)
  L.misura = () => AG.configura({ base_w: Math.max(1120, innerWidth), base_h: Math.max(400, innerHeight) });
  return L;
})();
