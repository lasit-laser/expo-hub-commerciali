// Expo Hub · pannello dei commerciali: la logica della pagina. Usa le funzioni del kit ARES Glass (kit/ares_glass.js:
// adatta, apri, setHTML, morph, cambiaPagina, dialogo, apriTendina...) e parla col motore (Google Apps Script).
"use strict";
const CHIAVE_LS = "expohub_chiave", LINGUA_LS = "expohub_lingua";
const TIPI = ["stand", "rollup", "totem", "banco", "video", "brochure", "catalogo", "inviti", "gadget", "altro"];
const UNITA = ["mm", "cm", "m", "px"];
const ST = { chiave: null, io: null, dettagli: {}, richiesta: null, eventi: [], caricamenti: [], salvato: "", invio: false, pagina: "elenco",
  letti: {}, lettura: null,        // letti: campo -> file da cui Gemini l'ha compilato; lettura: com'è andata l'ultima lettura
  inAttesa: [],                    // commenti propri già mostrati, non ancora restituiti dal motore (vedi commenta)
  vista: "mie",                    // "mie" (Le mie fiere), "tutte" (Tutte le fiere) o "calendario" (utente 2026-11-27)
  calVista: "mese", calMese: new Date(), soloMie: false };   // calendario: vista, giorno di riferimento, "Solo le mie fiere"
let _installa = null;              // l'invito del browser a installare l'app, se c'è (vedi installaApp in fondo)

/* ---------------------------------------------------------------------------------------- motore */
// Tempo massimo di una chiamata e NUOVI TENTATIVI (utente 2026-11-27, "bloccato su Saving…"; REGOLE 24). Misura di quel
// giorno: 1 chiamata su 5 a Google restava senza risposta per sempre, le altre rispondevano in 1-2 s. Quindi attese brevi
// (letture 15 s, scritture 30 s) e si riprova da soli. Ogni scrittura porta un `op` unico, uguale in tutti i tentativi:
// se la prima era arrivata, il motore restituisce la sua risposta invece di rifarla (niente commenti o fiere doppie).
const LETTURE = ["io", "leggi", "firma", "scarica"];
const ATTESE = { scarica: 90000, consegna: 60000, nuova_fiera: 45000, salva: 30000, inizia_file: 30000, leggi_documenti: 300000 };     // Gemini legge i documenti: anche minuti
const TENTATIVI = { leggi_documenti: 1 };                                          // (una lettura con Gemini costa: una volta)
const nuovoOp = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2)).replace(/-/g, "");
// VELOCITÀ (2026-11-27, utente: "ci ha messo parecchi secondi"): le chiamate appese di Google erano la causa principale.
// Ora, se una chiamata non risponde entro `SOGLIA` (letture 4 s, scritture 8 s; di solito rispondono in 1,5-3 s), ne
// parte SUBITO una seconda uguale in parallelo e vince la prima che risponde (le scritture hanno l'op: nessun doppione).
const SOGLIA = { leggi_documenti: 600000, scarica: 45000, consegna: 25000, nuova_fiera: 15000 };
// (debug 2026-12-02) le SCRITTURE in corso e quante ne sono partite: una rilettura partita prima di un clic (o durante
// la sua scrittura) portava i dati di prima e li rimetteva sullo schermo (lo stato tornava indietro, la fiera eliminata
// ricompariva, il modulo tornava ai dati di prima del salvataggio). controllaNovita la scarta e rilegge.
const NON_SCRIVONO = ["io", "leggi", "firma", "scarica", "crm_cerca", "crm_fiera", "leggi_documenti", "inizia_file"];
let _scritture = 0, _inVolo = 0;
async function chiama(azione, dati = {}) {
  const scrive = !NON_SCRIVONO.includes(azione);
  if (scrive) { _inVolo++; _scritture++; }
  try { return await chiamaDavvero(azione, dati); }
  finally { if (scrive) { _inVolo--; _scritture++; } }
}
async function chiamaDavvero(azione, dati) {
  const lettura = LETTURE.includes(azione), op = lettura || dati.op ? {} : { op: nuovoOp() };
  const corpo = () => JSON.stringify(Object.assign({ azione, chiave: ST.chiave }, op, dati));
  const prove = TENTATIVI[azione] || 4, attesa = ATTESE[azione] || (lettura ? 15000 : 30000);
  const soglia = SOGLIA[azione] || (lettura ? 4000 : 8000);
  if (LM.dentro) ST.chiave = await LM.chiave();          // (2026-12-10) il lasciapassare di LASIT Marketing, rinnovato se sta per scadere
  let j = await gara(corpo(), attesa, soglia, prove);
  if (LM.dentro && j && j.codice === "accesso") { ST.chiave = await LM.chiave(true); j = await gara(corpo(), attesa, soglia, prove); }
  if (!j || typeof j !== "object") { const err = new Error(t("err_rete")); err.codice = "rete"; throw err; }
  if (!j.ok) {
    const tradotti = { accesso: "err_accesso", date_ordine: "err_date_ordine", lettura_limite: "lettura_limite" };
    const testo = j.codice === "obbligatori" ? t("err_obbligatori", { campi: nomiCampi(j.campi || []) })
      : tradotti[j.codice] ? t(tradotti[j.codice]) : j.errore;
    const err = new Error(testo); err.codice = j.codice; throw err;
  }
  // ogni dettaglio appena letto (dopo un salvataggio, un file, una risposta) aggiorna anche quelli già in memoria:
  // riaprendo la fiera si vede subito com'è ora, non com'era all'ultima lettura dell'elenco
  if (azione === "leggi" && j.richiesta) (ST.dettagli = ST.dettagli || {})[j.richiesta.id] = { richiesta: j.richiesta, eventi: j.eventi };
  return j;
}
// La stessa richiesta al motore, fino a `max` copie: una nuova parte se le altre tacciono da `soglia` ms o se una
// fallisce; ognuna si interrompe dopo `attesa` ms. Vince la prima risposta; le altre si fermano.
function gara(corpo, attesa, soglia, max) {
  return new Promise((ok, ko) => {
    let partiti = 0, falliti = 0, fatto = false, scorta = null;
    const tutte = [];
    const parti = () => {
      if (fatto || partiti >= max) return;
      partiti++;
      const c = new AbortController(), timer = setTimeout(() => c.abort(), attesa);
      tutte.push(c);
      clearTimeout(scorta); scorta = setTimeout(parti, soglia);         // se anche questa tace: un'altra in parallelo
      // corpo testo semplice: niente "preflight", Apps Script lo accetta da qualsiasi origine
      fetch(EXPO.motore, { method: "POST", body: corpo, signal: c.signal }).then((r) => r.json()).then((j) => {
        clearTimeout(timer);
        if (fatto) return;
        fatto = true; clearTimeout(scorta);
        tutte.forEach((x) => { if (x !== c) x.abort(); });
        ok(j);
      }).catch(() => {
        clearTimeout(timer);
        if (fatto) return;
        falliti++;
        if (partiti < max) { clearTimeout(scorta); scorta = setTimeout(parti, 500); }
        else if (falliti >= partiti) { fatto = true; clearTimeout(scorta); const err = new Error(t("err_rete")); err.codice = "rete"; ko(err); }
      });
    };
    parti();
  });
}
function avvisaErrore(e) {
  // (2026-11-30) gli errori che hanno un testo nella lingua del commerciale (errc_<codice>); gli altri come arrivano
  const k = "errc_" + e.codice, tradotto = t(k);
  dialogo({ tipo: "errore", titolo: e.codice === "accesso" ? t("err_accesso_titolo") : t("err_titolo"), testo: tradotto !== k ? tradotto : e.message, si: t("ok") });
}

/* ---------------------------------------------------------------------------------------- formati */
const locale = () => ({ it: "it-IT", en: "en-GB", fr: "fr-FR", de: "de-DE", es: "es-ES", pl: "pl-PL" }[LINGUA] || "en-GB");
function data(iso, conOra = false) {
  if (!iso) return "";
  const d = new Date(String(iso).length === 10 ? iso + "T12:00:00" : iso);
  if (isNaN(d)) return "";
  const o = { day: "numeric", month: "short", year: "numeric" };
  if (conOra) Object.assign(o, { hour: "2-digit", minute: "2-digit" });
  return new Intl.DateTimeFormat(locale(), o).format(d);
}
function periodo(a, b, corto = false) {          // corto: senza l'anno (elenco del Trimestre: l'anno è nel titolo)
  if (!a) return "";
  if (corto) {
    const g = (x, o) => new Intl.DateTimeFormat(locale(), o).format(new Date(x + "T12:00:00")), gm = { day: "numeric", month: "short" };
    return !b || b === a ? g(a, gm) : a.slice(0, 7) === b.slice(0, 7) ? `${+a.slice(8)}–${g(b, gm)}` : `${g(a, gm)} – ${g(b, gm)}`;
  }
  if (!b || b === a) return data(a);
  const da = new Date(a + "T12:00:00"), db = new Date(b + "T12:00:00");
  if (da.getMonth() === db.getMonth() && da.getFullYear() === db.getFullYear())
    return `${da.getDate()}–${new Intl.DateTimeFormat(locale(), { day: "numeric", month: "short", year: "numeric" }).format(db)}`;
  return `${data(a)} – ${data(b)}`;
}
function peso(n) {
  if (!n) return "";
  const u = ["B", "KB", "MB", "GB"]; let i = 0, v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v < 10 && i ? 1 : 0)} ${u[i]}`;
}
const iniziali = (nome) => String(nome || "?").split(/\s+/).filter(Boolean).slice(0, 2).map((p) => p[0].toUpperCase()).join("");
const LIVELLO_STATO = { inviata: "acc", in_lavorazione: "warn", in_revisione: "warn", approvata: "ok", consegnata: "ok" };
// (utente 2026-12-01) i MATERIALI col nome del pannello: il primo stato è "Nuova" (la richiesta della fiera resta "Inviata")
const nomeStatoMat = (s) => t(s === "inviata" ? "stato_nuova" : "stato_" + s);
// APPROVAZIONE (utente 2026-11-30): una fiera chiesta dal commerciale sta in "Proposte" finché il marketing non la
// approva (poi "Attive"); una non approvata sta in "Archiviate", con il motivo, e si può solo guardare
// (utente 2026-12-03) + "In attesa" fra Proposte e Attive: le fiere attive in LISTA D'ATTESA
const CASSETTI = ["proposte", "attesa", "attive", "archiviate"];
// (utente 2026-11-30) lo STATO DELLA FIERA lo calcola il motore (`fase`): proposta, attiva (iscritta o in lista
// d'attesa), archiviata (non approvata, non ammessi, conclusa il giorno dopo la fine: questa si compila ancora)
const cassettoDi = (x) => (x.fase === "archiviata" ? "archiviate" : x.fase === "proposta" ? "proposte" : x.fase === "attiva" ? (x.iscrizione === "attesa" ? "attesa" : "attive")
  : x.approvazione === "bocciata" || x.archiviata ? "archiviate" : x.approvazione === "proposta" ? "proposte" : "attive");
const lavoroDi = (x) => x.lavoro || { totale: 0, marketing: 0, commerciale: 0, pronti: 0 };
// (2026-12-10) "Tocca a te": per i commerciali (e la direzione) quello che aspetta il commerciale, per il marketing il contrario
const TOCCA_ME = () => (marketing() ? "marketing" : "commerciale"), TOCCA_ALTRI = () => (marketing() ? "commerciale" : "marketing");
const PILL_ARCHIVIO = { non_approvata: ["ko", "pill_bocciata"], non_ammessi: ["ko", "pill_non_ammessi"], conclusa: ["mu", "pill_conclusa"], manuale: ["mu", "pill_archiviata"] };
function pillolaFiera(x) {
  if (x.fase === "proposta" || (!x.fase && x.approvazione === "proposta")) return sigla({ l: "acc", t: t("pill_proposta") });
  if (x.fase === "archiviata") { const p = PILL_ARCHIVIO[x.motivo_archivio] || ["mu", "pill_archiviata"]; return sigla({ l: p[0], t: t(p[1]) }); }
  if (x.iscrizione === "attesa") return sigla({ l: "warn", t: t("pill_attesa") });
  const l = lavoroDi(x);
  if (l[TOCCA_ME()]) return sigla({ l: "ko", t: t("pill_tocca_te", { n: l[TOCCA_ME()] }) });
  if (l[TOCCA_ALTRI()]) return sigla({ l: "acc", t: t("pill_al_marketing", { n: l[TOCCA_ALTRI()] }) });
  if (l.totale && l.pronti === l.totale) return sigla({ l: "ok", t: t("pill_pronti") });
  return sigla({ l: "acc", t: t("pill_iscritta") });
}
// (2026-11-30) la LAVORAZIONE GRAFICA della fiera, separata dallo stato della fiera: quanti materiali toccano a te, al
// marketing, quanti sono pronti
function lavoroHTML(x) {
  const l = lavoroDi(x);
  if (!l.totale) return sigla({ l: "mu", t: t("lav_nessuno") });
  const io = l[TOCCA_ME()], altri = l[TOCCA_ALTRI()];
  return [io ? sigla({ l: "ko", t: t("pill_tocca_te", { n: io }) }) : "", altri ? sigla({ l: "acc", t: t("pill_al_marketing", { n: altri }) }) : "",
    sigla({ l: l.pronti === l.totale ? "ok" : "mu", t: t("lav_pronti", { n: l.pronti, tot: l.totale }) })].join("");
}
// la fase di un materiale (motore, faseMateriale_): colore della pillola
const FASE_LIV = { richiesto: "acc", misure: "ko", info: "ko", risposta: "acc", lavorazione: "acc", bozza: "ko", modifiche: "acc", approvato: "ok", pronto: "ok" };
// il motivo della non approvazione nella lingua di chi legge (dalla cronologia, tradotta dal motore)
function motivoDi(id, eventi) {
  const ev = (eventi || (ST.dettagli[id] || {}).eventi || []).filter((e) => e.tipo === "approvazione" && e.esito === "bocciata");
  return ev.length ? String(ev[ev.length - 1].testo || "") : "";
}

/* ---------------------------------------------------------------------------------------- barra in alto */
function disegnaBarra() {
  vistaDirezione();
  const c = ST.io && ST.io.commerciale;
  // (utente 2026-11-27) tre colonne come la barra del pannello del marketing: a sinistra logo e percorso, AL CENTRO il
  // selettore "Le mie fiere | Tutte le fiere | Calendario" (grande come le sezioni del pannello), a destra i comandi
  // (utente 2026-12-03) la direzione ha due sole sezioni: Fiere (tutte, a griglia) | Calendario
  const sezioni = !c ? "" : marketing() ? interruttoreHTML("vista", visteDi().map((v) => t(titoloVista(v))), visteDi().indexOf(ST.vista), { tre: true })
    : direzione() ? interruttoreHTML("vista", [t("dir_fiere"), t("titolo_calendario")], visteDi().indexOf(ST.vista))
    : interruttoreHTML("vista", [t("titolo_elenco"), t("titolo_tutte"), t("titolo_calendario")], VISTE.indexOf(ST.vista), { tre: true });
  const bLingua = `<button class="pul medio eh-lingua" data-campo="lingua" id="b-lingua">${ic("lingua")}<span>${esc(LINGUE[LINGUA]._nome)}</span></button>`;
  // (utente 2026-12-15) il commerciale dentro LASIT Marketing sceglie qui la SUA lingua: la dashboard ha solo italiano e inglese
  const destra = LM.dentro ? (linguaPropria() ? bLingua : "") : `
      ${c ? `<div class="utente"><span class="iniziali">${esc(iniziali(c.nome))}</span><span class="nome">${esc(c.nome)}</span></div>` : ""}
      ${bLingua}
      ${temaHTML()}`;          // (2026-12-10) dentro LASIT Marketing nome, lingua e marchio sono già nella sua barra
  setHTML($("#barra"), `
    <!-- (utente 2026-12-02) niente percorso accanto al logo (prima "LASIT › Le mie fiere › <fiera>"), come nel pannello -->
    <div class="eh-barra-sinistra">${LM.dentro ? "" : `<div class="eh-marchio"><img class="segno" src="icona.svg" alt=""><b>EXPO HUB</b></div>`}</div>
    <div class="eh-sezioni">${sezioni}</div>
    <div class="barra-destra">
      <span class="letto" id="avviso-barra"></span>
      ${_installa ? `<button class="pul medio" id="b-installa" data-tip="${esc(t("installa_tip"))}">${ic("installa")}<span>${esc(t("installa"))}</span></button>` : ""}
      ${c ? campanellaHTML() : ""}${destra}
    </div>`);
  // (utente 2026-11-27) "Nuova richiesta" non sta più qui: è a destra sulla riga del titolo dell'elenco; qui, da destra,
  // tema chiaro/scuro, lingua e nome del commerciale
}
// tema chiaro / scuro (utente 2026-11-25): il selettore del kit con le sole icone sole e luna; la scelta resta in questo
// browser (localStorage) e la classe "scuro" su <html> la mette già index.html prima del disegno (niente lampo chiaro)
const TEMA_LS = "expohub-tema";
const temaScuro = () => document.documentElement.classList.contains("scuro");
function temaHTML() {
  const s = temaScuro();
  return `<div class="interruttore eh-tema${s ? " destra" : ""}" data-int="tema"><div class="pillola-scelta"></div>
    <button data-i="0" class="${s ? "" : "scelto"}" data-tip="${esc(t("tema_chiaro"))}" aria-label="${esc(t("tema_chiaro"))}">${ic("sole")}</button>
    <button data-i="1" class="${s ? "scelto" : ""}" data-tip="${esc(t("tema_scuro"))}" aria-label="${esc(t("tema_scuro"))}">${ic("luna")}</button></div>`;
}
function scegliTema(scuro) {
  document.documentElement.classList.toggle("scuro", scuro);
  const m = document.querySelector('meta[name="theme-color"]'); if (m) m.content = scuro ? "#0C1D38" : "#DCF1FF";
  try { localStorage.setItem(TEMA_LS, scuro ? "scuro" : "chiaro"); } catch (e) { /* solo comodità */ }
}
function avvisoBarra(testo) {
  const el = $("#avviso-barra"); if (!el) return;
  el.textContent = testo; el.classList.add("accento");
  clearTimeout(avvisoBarra.via); avvisoBarra.via = setTimeout(() => { el.textContent = ""; el.classList.remove("accento"); }, 4000);
}
function cambiaLingua(l) {
  if (!LINGUE[l] || l === LINGUA) return;
  const bozza = ST.pagina === "richiesta" ? leggiModulo() : null;
  const commento = $("#commento") ? $("#commento").value : "";       // anche il commento che si sta scrivendo resta
  LINGUA = l;
  document.documentElement.lang = l;
  if (!LM.dentro) try { localStorage.setItem(LINGUA_LS, l); } catch (e) { /* solo comodità */ }
  // i commenti tradotti arrivano nella lingua scelta: salvata la lingua, si rilegge tutto (anche la fiera aperta)
  if (ST.chiave) chiama("lingua", { lingua: l }).then(() => { _rileggi = true; controllaNovita(); }).catch(() => {});
  disegnaBarra();
  disegnaElenco();
  if (bozza) { disegnaRichiesta(bozza); const c = $("#commento"); if (c && commento) c.value = commento; }
  if (ST.pagina === "accesso") disegnaAccesso();
}

/* ---------------------------------------------------------------------------------------- elenco */
const passaFiltro = (x, f) => !f || (f === "tocca" ? lavoroDi(x)[TOCCA_ME()] > 0 : f === "da_completare" ? (x.manca || []).length > 0 : true);
function disegnaElenco() {
  vistaDirezione();
  // i filtri piccoli accanto al titolo (utente 2026-11-25, come nel pannello del marketing): Tutte, In corso,
  // Da completare, Consegnate, ognuno col suo numero; un clic mostra solo quelle
  const tutteTutte = (ST.io && ST.io.richieste) || [];
  // (utente 2026-12-02) la sezione giusta da sola: una fiera NUOVA fra le mie (es. assegnata dal marketing) -> la sua
  // sezione; la sezione rimasta da prima è vuota e un'altra no (e non l'ho appena scelta io) -> quella con le fiere
  if (ST._mieIds && !direzione()) {
    const arrivata = tutteTutte.find((x) => !ST._mieIds.has(x.id));
    if (arrivata) { ST.cassetto = cassettoDi(arrivata); ST.filtro = null; ST.cassettoScelto = false; }
  }
  if (ST.io) ST._mieIds = new Set(tutteTutte.map((x) => x.id));     // (debug 2026-12-02) solo coi dati veri
  if (!ST.cassettoScelto && tutteTutte.length && !tutteTutte.some((x) => cassettoDi(x) === (ST.cassetto || "attive")))
    ST.cassetto = ["attive", "attesa", "proposte", "archiviate"].find((c) => tutteTutte.some((x) => cassettoDi(x) === c));
  const cassetto = (marketing() ? ST.cassettoT : ST.cassetto) || "attive", tutte = tutteTutte.filter((x) => cassettoDi(x) === cassetto && passaPS(x));
  // (2026-11-30) "Tocca a te": le fiere dove il marketing aspetta qualcosa da te (informazioni, misure, una bozza da rivedere)
  const passa = passaFiltro;
  const maiuscola = (s) => s.charAt(0).toUpperCase() + s.slice(1);
  const filtri = [["", t("filtro_tutte")], ["tocca", t("filtro_tocca")], ["da_completare", maiuscola(t("tondo_da_completare"))]]
    .map(([f, et]) => `<span class="sigla cliccabile ${(ST.filtro || "") === f ? "l-acc scelta" : "l-mu"}" data-filtro="${f}">${esc(et)} · ${tutte.filter((x) => passa(x, f)).length}</span>`).join("");
  const r = tutte.filter((x) => passa(x, ST.filtro));
  const carte = r.map((x) => {
    const luogo = [x.citta, x.paese].filter(Boolean).join(", ");
    const manca = (x.manca || []).map((m) => sigla({ l: "warn", t: t("manca_" + m) })).join("");
    // fiere condivise (2026-11-27): chi l'ha creata la elimina (cestino), chi partecipa ne esce
    const via = x.mia === false ? `<button class="eh-elimina" data-lascia="${esc(x.id)}" title="${esc(t("lascia"))}">${ic("esci")}</button>`
      : `<button class="eh-elimina" data-elimina="${esc(x.id)}" title="${esc(t("elimina"))}">${ic("cestino")}</button>`;
    return `<article class="scheda eh-carta" data-apri="${esc(x.id)}">
      ${testa({ icona: "fiera", titolo: [x.fiera, x.edizione].filter(Boolean).join(" "),
        destra: pallinoNovita(novitaDi(x.id, (ST.dettagli[x.id] || {}).eventi)) + pillolaFiera(x) + via })}
      <div class="corpo">
        <div class="eh-riga">${ic("calendario")}<span>${esc([periodo(x.inizio, x.fine), luogo].filter(Boolean).join(" · ") || "—")}</span></div>
        <div class="eh-riga">${ic("stand")}<span>${esc([x.padiglione, x.stand].filter(Boolean).join(" · ") || "—")}</span></div>
        ${righePersone(x.persone, x.senza)}
        ${x.approvazione === "bocciata" && motivoDi(x.id) ? `<div class="eh-riga c-ko">${ic("info")}<span>${esc(t("motivo", { testo: motivoDi(x.id) }))}</span></div>` : ""}
        <div class="eh-riga">${ic("materiale")}<span>${esc(t("materiali_n", { n: x.materiali }))} · ${esc(t("documenti_n", { n: x.documenti }))}</span></div>
        ${x.scadenza ? `<div class="eh-riga">${ic("scadenza")}<span>${esc(t("scadenza_il", { data: data(x.scadenza) }))}</span></div>` : ""}
        ${manca ? `<div class="eh-pillole"><span class="et">${esc(t("manca"))}</span>${manca}</div>` : ""}
        <div class="eh-riga tenue"><span>${esc(t("aggiornata_il", { data: data(x.aggiornata) }))}</span></div>
      </div></article>`;
  }).join("");
  // (2026-12-02) la direzione non chiede fiere: entra in quelle che ci sono da Tutte le fiere
  const vuoto = `<section class="scheda eh-vuoto">${testa({ icona: "info", titolo: t("vuoto_titolo") })}
    <div class="corpo"><div>${esc(t("vuoto_testo"))}</div></div></section>`;   // "Nuova richiesta" solo in alto a destra (utente 2026-11-27: era doppio)
  // "Le mie fiere" / "Tutte le fiere" (utente 2026-11-27): il selettore a destra sulla riga del titolo
  // + "Calendario" (utente 2026-11-27): il calendario come quello del marketing, con tutte le fiere o solo le proprie
  const tutteLe = ST.vista === "tutte", cal = ST.vista === "calendario", comm = ST.vista === "commerciali";
  // (utente 2026-11-27) sulla riga del titolo, a destra, "Nuova richiesta"; il selettore delle viste è al centro della
  // barra in alto (disegnaBarra), sotto il titolo resta la riga vuota della frase come prima
  // (2026-11-30) Proposte | Attive | Archiviate, accanto a "Nuova richiesta"; le proposte col loro numero
  // (utente 2026-12-02) il numero su TUTTE e tre le voci (prima solo su Proposte): si vede dove sono le fiere
  const nIn = (c) => { const n = tutteTutte.filter((x) => cassettoDi(x) === c && passaPS(x)).length; return n ? ` · ${n}` : ""; };
  const tt = (ST.io && ST.io.tutte) || [], nT = (c) => { const n = tt.filter((x) => cassettoDi(x) === c && passaPS(x)).length; return n ? ` · ${n}` : ""; };
  // (utente 2026-12-02) larghezza FISSA, misurata sulle scritte col numero più lungo: prima si misurava sulle scritte
  // del momento e cambiava fra Le mie fiere e Tutte le fiere (e fra un commerciale e l'altro) a seconda dei numeri.
  // In Le mie fiere SENZA nessuna fiera non c'è: c'è la scheda di benvenuto e non avrebbe niente da dividere.
  const largo = larghezzaSelettore(CASSETTI.map((c) => t("sotto_" + c) + " · 99"));
  // (utente 2026-12-03) QUATTRO voci: il selettore "tre" del kit con la classe "quattro" (stile.css), senza toccare il kit
  const quattro = (id, n, i) => interruttoreHTML(id, CASSETTI.map((c) => t("sotto_" + c) + n(c)), i, { tre: true, largo })
    .replace('class="interruttore tre', 'class="interruttore tre quattro');
  const cassetti = ST.io && ST.vista === "mie" && tutteTutte.length ? quattro("cassetto", nIn, CASSETTI.indexOf(cassetto))
    : ST.io && tutteLe ? quattro("cassettot", nT, CASSETTI.indexOf(ST.cassettoT || "attive")) : "";
  const nuovaR = comm ? `<div class="eh-vista"><button class="pul principale eh-grande" id="b-nuovo-comm">${ic("aggiungi")}<span>${esc(t("mkt_co_nuovo"))}</span></button></div>`
    : ST.io ? `<div class="eh-vista">${cassetti}${direzione() && !marketing() ? "" : `<button class="pul principale eh-grande" id="b-nuova">${ic("aggiungi")}<span>${esc(t("nuova_richiesta"))}</span></button>`}</div>` : "";
  // (2026-12-02) la direzione ha qui i filtri Paese e Settore (Le mie fiere e Tutte le fiere)
  const selettore = ST.io && direzione() && !cal && !comm ? `<div class="frase eh-fps-frase">${filtriPSHTML()}</div>` : `<div class="frase"> </div>`;
  const titolo = t(titoloVista(ST.vista));
  const accanto = comm ? "" : cal ? `<div class="eh-filtri">${legendaCal()}</div>` : (!tutteLe || marketing()) && tutte.length ? `<div class="eh-filtri">${filtri}</div>` : "";
  // nessuna fiera del tutto: la scheda di benvenuto; nessuna in QUESTO cassetto: una riga
  const vuotoQui = tutteTutte.length ? `<div class="eh-nessuna">${esc(t("vuoto_" + cassetto))}</div>` : vuoto;
  const testa_ = `<div class="intestazione"><div class="titoli"><div class="occhiello">${esc(t("occhiello_elenco"))}</div>
      <div class="eh-titolo-riga"><h1>${esc(titolo)}</h1>${accanto}${nuovaR}</div>${selettore}</div></div>`;
  morph($("#p-elenco"), `<div class="eh-contenuto">${testa_}
    ${comm ? commercialiHTML() : cal ? calendarioHTML() : `<div class="eh-griglia">${tutteLe ? carteTutte() : carte || (ST.filtro || (filtriPSAttivi() && tutteTutte.length) ? `<div class="eh-nessuna">${esc(t("filtro_nessuna"))}</div>` : vuotoQui)}</div>`}</div>`);
}
// il selettore a quattro voci: scegliInterruttore del kit conosce pos0-pos2, la pos3 la toglie questa
function scegliCassetto(b) {
  const box = b.closest("[data-int]");
  if (b.classList.contains("scelto")) return null;
  box.classList.remove("pos3");
  return scegliInterruttore(box, b);
}
const VISTE = ["mie", "tutte", "calendario"];
const visteDi = () => (marketing() ? ["tutte", "calendario", "commerciali"] : direzione() ? ["tutte", "calendario"] : VISTE);
// (utente 2026-12-02) DIREZIONE (Candida Colonna, AD; `ruolo` del commerciale = "direzione"): in "Tutte le fiere" TUTTE
// le fiere (Proposte / Attive / Archiviate, anche senza responsabile), con le schede a griglia come i commerciali; un
// clic su una scheda la apre (utente 2026-12-10: accesso diretto, senza partecipare né uscire), e dentro modifica come un commerciale. In più, nella fiera, approva o
// boccia le proposte e cambia il responsabile (azioni `approvazione` e `responsabile` del motore). Parte da Tutte le fiere.
const ruoloDi = () => (ST.io && ST.io.commerciale && ST.io.commerciale.ruolo) || "";
const direzione = () => ruoloDi() === "direzione" || marketing();
// (utente 2026-12-10) MARKETING: i colleghi di Antonio (Claudia, Domenico, Gio). La pagina della direzione (Fiere | Calendario,
// decisione, responsabile, archivia), ma DENTRO tutte le fiere senza "Partecipa", e in più il lavoro sui materiali: stato,
// domanda al commerciale, versioni da consegnare, allegati da scaricare, cestino su ogni documento, fiere nuove col
// responsabile. Eliminano le fiere come la direzione. Dove i testi dei commerciali non vanno bene c'è lo stesso testo con "mk_" davanti (t).
const marketing = () => ruoloDi() === "marketing";
// (utente 2026-12-15) dentro LASIT Marketing: il marketing usa la lingua della dashboard, il commerciale quella della sua scheda
const linguaPropria = () => !!ST.io && !marketing();
// il `chi` dei propri eventi mostrati subito: come lo restituisce il motore (conAttesa li confronta)
const chiSono = () => (marketing() ? "marketing" : (ST.io && ST.io.commerciale && ST.io.commerciale.nome) || "");
// chi l'ha fatto, da scrivere: al marketing il motore dice anche QUALE collega (`autore`); per gli altri è "Marketing"
const delMarketing = (e) => e.chi === "marketing" || e.chi === "Marketing";
const collega = (e) => e.autore || (marketing() && String(e.id || "").startsWith("locale-") ? ST.io.commerciale.nome : "");
const nomeDi = (e) => (delMarketing(e) ? collega(e) || t("marketing") : e.chi);
// (utente 2026-12-03) niente split Le mie fiere / Tutte le fiere: una sola vista «Fiere» (la "tutte") e il calendario
function vistaDirezione() { if (direzione() && !visteDi().includes(ST.vista)) ST.vista = "tutte"; }
// (utente 2026-12-02) i FILTRI Paese e Settore della direzione, come nel pannello del marketing: in Le mie fiere e Tutte
// le fiere, sotto il titolo. Più valori nello stesso filtro = uno QUALSIASI, i due filtri insieme = TUTTI E DUE; valgono
// anche per i numeri di Proposte / Attive / Archiviate; ricordati in questo browser. Il settore lo sceglie il marketing.
const VUOTO_PS = "-", FILTRI_PS_LS = "expohub_filtri_ps";
const paesePS = (x) => String(x.paese || "").trim() || VUOTO_PS;
const settorePS = (x) => String(x.settore || "").trim() || VUOTO_PS;
function filtriPS() {
  if (!ST.filtriPS) {
    try { const v = JSON.parse(localStorage.getItem(FILTRI_PS_LS) || "{}"); ST.filtriPS = { paese: v.paese || [], settore: v.settore || [] }; }
    catch (e) { ST.filtriPS = { paese: [], settore: [] }; }
  }
  return ST.filtriPS;
}
function salvaFPS() { try { localStorage.setItem(FILTRI_PS_LS, JSON.stringify(ST.filtriPS)); } catch (e) { /* solo comodità */ } }
const filtriPSAttivi = () => direzione() && (filtriPS().paese.length > 0 || filtriPS().settore.length > 0);
function passaPS(x) {
  if (!direzione()) return true;
  const ps = filtriPS();
  return (!ps.paese.length || ps.paese.includes(paesePS(x))) && (!ps.settore.length || ps.settore.includes(settorePS(x)));
}
const nomePS = (k, v) => (v === VUOTO_PS ? t(k === "paese" ? "fps_senza_paese" : "fps_senza_settore") : v);
// i due pulsanti: "Paese" se non c'è niente di scelto, il valore se è uno, "Paese · 2" se sono di più; la crocetta li toglie
function filtriPSHTML() {
  const ps = filtriPS();
  const pul = (k) => {
    const et = t("fps_" + k), sc = ps[k], testo = !sc.length ? et : sc.length === 1 ? nomePS(k, sc[0]) : `${et} · ${sc.length}`;
    const tip = sc.length ? sc.map((v) => nomePS(k, v)).join(", ") : t("fps_tip", { cosa: et.toLowerCase() });
    return `<button class="pul medio eh-fps${sc.length ? " filtrato" : ""}" data-campo="fps-${k}" data-fps="${k}" data-tip="${esc(tip)}">${ic(k === "paese" ? "mondo" : "filtro")}<span>${esc(testo)}</span>${ic("giu")}</button>`;
  };
  const via = ps.paese.length || ps.settore.length ? `<button class="pul medio eh-fps-via" data-fps-via="1" data-tip="${esc(t("fps_via"))}">${ic("chiudi")}</button>` : "";
  return `<div class="eh-fps-riga">${pul("paese")}${pul("settore")}${via}</div>`;
}
// le scelte: i valori di TUTTE le fiere della vista (anche degli altri cassetti), col numero di quelle del cassetto
// scelto che passano l'ALTRO filtro
function scelteFPS(k) {
  const ps = filtriPS(), altro = k === "paese" ? "settore" : "paese", di = k === "paese" ? paesePS : settorePS, diAltro = k === "paese" ? settorePS : paesePS;
  const tutteLe = ST.vista === "tutte", fonte = ((ST.io && (tutteLe ? ST.io.tutte : ST.io.richieste)) || []);
  const cass = tutteLe ? ST.cassettoT || "attive" : ST.cassetto || "attive";
  const valori = [...new Set(fonte.map(di).concat(ps[k]))].sort((a, b) => (a === VUOTO_PS) - (b === VUOTO_PS) || a.localeCompare(b, "it"));
  const qui = fonte.filter((x) => cassettoDi(x) === cass && (!ps[altro].length || ps[altro].includes(diAltro(x))));
  return valori.map((v) => { const n = qui.filter((x) => di(x) === v).length;
    return [v, `${nomePS(k, v)} · ${n === 1 ? t("fps_1") : t("fps_n", { n })}`, ps[k].includes(v)]; });
}
const TITOLI_VISTE = { mie: "titolo_elenco", tutte: "titolo_tutte", calendario: "titolo_calendario", commerciali: "mkt_commerciali" };
const titoloVista = (v) => (v === "tutte" && direzione() ? "dir_fiere" : TITOLI_VISTE[v]);

/* ---------------------------------------------------------------------------------------- calendario */
// Il calendario del marketing nella pagina dei commerciali (utente 2026-11-27): Settimana / Mese / Anno, frecce e Oggi,
// con TUTTE le fiere attive o, col flag "Solo le mie fiere", solo le proprie. Le proprie sono piene, quelle degli altri
// solo bordate. Le scadenze dei file ci sono solo per le proprie fiere (i materiali degli altri si vedono dopo
// "Partecipa", come in Tutte le fiere). Clic: la propria si apre, quella di un altro chiede se partecipare.
const SOLO_MIE_LS = "expohub_solo_mie";
const isoDi = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
function legendaCal() {
  const q = (cl, testo) => `<span><i class="q ${cl}"></i>${esc(testo)}</span>`;
  return `<div class="eh-legenda">${q("f", t(direzione() ? "mk_cal_mie" : "cal_mie"))}${ST.soloMie || direzione() ? "" : q("a", t("cal_altre"))}${q("s", t("cal_scadenze"))}${q("ok", t("cal_consegnati"))}</div>`;
}
function fiereCal() {
  const mie = ((ST.io && ST.io.richieste) || []).filter((r) => !r.archiviata);
  const idMie = new Set(mie.map((r) => r.id));
  // (2026-12-02) la direzione riceve anche proposte e archiviate: nel calendario solo le attive, come nel pannello
  const tutte = ((ST.io && ST.io.tutte) || []).filter((r) => !r.fase || r.fase === "attiva"), idTutte = new Set(tutte.map((r) => r.id));
  // (2026-12-10) per marketing e direzione sono tutte "sue": le attive, con le scadenze dei file
  if (direzione()) return { mie: mie.filter((r) => idTutte.has(r.id)), idMie, fiere: tutte };
  // (debug 2026-12-02) "Tutte" del motore sono solo le attive: le proprie proposte sparivano
  const fiere = ST.soloMie ? mie : tutte.concat(mie.filter((r) => !idTutte.has(r.id)));
  return { mie, idMie, fiere };
}
// (utente 2026-12-01) i colori delle fiere che si accavallano: ognuna il suo, mai uguale a quello di una sovrapposta
const COLORI_FIERE = ["#8EC5FF", "#C3A6FF", "#7FDCC0", "#FF9FC4", "#FFCE5C", "#AEDB7E", "#FFB08A", "#9FB4CC"];
function coloriFiere(fiere) {
  const f = fiere.filter((r) => r.inizio).map((r) => ({ r, i: r.inizio, f: r.fine || r.inizio })).sort((x, y) => x.i.localeCompare(y.i) || x.f.localeCompare(y.f));
  const colore = {}, aperte = [];
  for (const x of f) {
    for (let k = aperte.length - 1; k >= 0; k--) if (aperte[k].f < x.i) aperte.splice(k, 1);
    const usati = new Set(aperte.map((y) => colore[y.r.id]));
    let c = 0; while (usati.has(c)) c++;
    colore[x.r.id] = c; aperte.push(x);
  }
  return (id) => COLORI_FIERE[(colore[id] || 0) % COLORI_FIERE.length];
}
let _giorniCal = {};
// (utente 2026-12-10) direzione e marketing hanno anche il Trimestre; i commerciali le tre viste di sempre
const visteCal = () => (direzione() ? ["settimana", "mese", "trimestre", "anno"] : ["settimana", "mese", "anno"]);
function calendarioHTML() {
  const vista = visteCal().includes(ST.calVista) ? ST.calVista : "mese", rif = ST.calMese || new Date();
  const { mie, idMie, fiere } = fiereCal();
  const voci = {}, segni = {};
  const metti = (iso, html, segno, tip, r) => { (voci[iso] = voci[iso] || []).push(html); const s = (segni[iso] = segni[iso] || { f: 0, a: 0, s: 0, ok: 0, tip: [], fiere: [], file: [] }); s[segno]++; s.tip.push(tip);
    if (r) s.fiere.push(r); else s.file.push(tip); };
  const colore = coloriFiere(fiere.filter((r) => r.inizio));
  const giorniDi = (r) => { const out = [], a = new Date(r.inizio + "T12:00:00"), b = new Date((r.fine || r.inizio) + "T12:00:00");
    for (let d = new Date(a), k = 0; d <= b && k < 60; d.setDate(d.getDate() + 1), k++) out.push(isoDi(d)); return out; };
  const quante = {};
  fiere.filter((r) => r.inizio).forEach((r) => giorniDi(r).forEach((g) => { quante[g] = (quante[g] || 0) + 1; }));
  for (const r of fiere) {
    if (!r.inizio) continue;
    const mia = idMie.has(r.id), nome = [r.fiera, r.edizione].filter(Boolean).join(" ");
    const chi = (r.persone || [r.organizza].concat(r.partecipanti || [])).filter(Boolean).join(", ");
    for (const iso of giorniDi(r))
      metti(iso, `<button class="voce-cal fiera${mia ? "" : " altrui"}${quante[iso] > 1 ? " sovr" : ""}"${quante[iso] > 1 ? ` style="--colore:${colore(r.id)}"` : ""} data-cal="${esc(r.id)}" data-tip="${esc(nome + (chi ? " · " + chi : ""))}">${esc(nome)}</button>`, mia ? "f" : "a", nome, Object.assign({ mia, chi }, r));
  }
  for (const r of mie) {
    const nome = [r.fiera, r.edizione].filter(Boolean).join(" "), fatta = r.stato === "consegnata";
    const dati = ((ST.dettagli[r.id] || {}).richiesta || {}).dati || {};
    for (const m of dati.materiali || []) {
      if (!m.scadenza) continue;
      metti(m.scadenza, `<button class="voce-cal scadenza${fatta ? " fatta" : ""}" data-cal="${esc(r.id)}" data-tip="${esc(t("tipo_" + (m.tipo || "altro")) + " · " + nome)}">${esc(t("cal_file", { nome }))}</button>`,
        fatta ? "ok" : "s", t("cal_file", { nome }));
    }
  }
  const oggi = isoDi(new Date()), fmt = (d, o) => new Intl.DateTimeFormat(locale(), o).format(d);
  const GS = [...Array(7)].map((_, k) => fmt(new Date(2024, 0, 1 + k), { weekday: "short" }).replace(".", ""));   // 1/1/2024 = lunedì
  const lunedi = (d) => { const x = new Date(d); x.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return x; };
  const cella = (d, fuori) => { const iso = isoDi(d);
    return `<div class="g${fuori ? " fuori" : ""}${iso === oggi ? " oggi" : ""}"><span class="n">${d.getDate()}</span>${(voci[iso] || []).join("")}</div>`; };
  let titolo, corpo;
  if (vista === "settimana") {
    const l = lunedi(rif), giorni = [...Array(7)].map((_, k) => { const d = new Date(l); d.setDate(l.getDate() + k); return d; });
    titolo = giorni[0].getMonth() === giorni[6].getMonth() ? `${giorni[0].getDate()} – ${fmt(giorni[6], { day: "numeric", month: "long", year: "numeric" })}`
      : `${fmt(giorni[0], { day: "numeric", month: "long" })} – ${fmt(giorni[6], { day: "numeric", month: "long", year: "numeric" })}`;
    corpo = `<div class="eh-cal settimana">${GS.map((g) => `<div class="gs">${esc(g)}</div>`).join("")}${giorni.map((d) => cella(d, false)).join("")}</div>`;
  } else if (vista === "anno" || vista === "trimestre") {
    const anno = rif.getFullYear(), tri = vista === "trimestre", da = tri ? Math.floor(rif.getMonth() / 3) * 3 : 0;
    titolo = tri ? `${fmt(new Date(anno, da, 1), { month: "long" })} – ${fmt(new Date(anno, da + 2, 1), { month: "long", year: "numeric" })}` : String(anno);
    // Trimestre: sotto ogni mese le sue fiere e i file da consegnare, in ordine di data (in Anno i nomi sono solo nel suggerimento)
    const elencoMese = (m) => {
      const a = isoDi(new Date(anno, m, 1)), b = isoDi(new Date(anno, m + 1, 0)), righe = [];
      for (const r of fiere) if (r.inizio && r.inizio <= b && (r.fine || r.inizio) >= a) righe.push({ q: r.inizio, id: r.id, quando: periodo(r.inizio, r.fine, true), cl: idMie.has(r.id) ? "f" : "a",
        col: giorniDi(r).some((g) => quante[g] > 1) ? colore(r.id) : "", nome: [r.fiera, r.edizione].filter(Boolean).join(" "), dove: [r.citta, r.paese].filter(Boolean).join(", ") });
      const visti = new Set();
      for (const r of mie) for (const x of ((((ST.dettagli[r.id] || {}).richiesta || {}).dati || {}).materiali || [])) {
        if (!x.scadenza || x.scadenza < a || x.scadenza > b || visti.has(r.id + x.scadenza)) continue;
        visti.add(r.id + x.scadenza);
        righe.push({ q: x.scadenza, id: r.id, quando: periodo(x.scadenza, "", true), cl: r.stato === "consegnata" ? "ok" : "s", nome: t("cal_file", { nome: [r.fiera, r.edizione].filter(Boolean).join(" ") }) });
      }
      righe.sort((x, y) => x.q.localeCompare(y.q) || x.nome.localeCompare(y.nome));
      return `<div class="eh-trim-lista">${righe.map((x) => `<button data-cal="${esc(x.id)}" data-tip="${esc([x.nome, x.dove].filter(Boolean).join(" · "))}"><i class="q ${x.cl}"${x.col ? ` style="background:${x.col}"` : ""}></i><b>${esc(x.nome)}</b><small>${esc(x.quando)}</small></button>`).join("")}</div>`;
    };
    // il suggerimento del giorno: una fiera per riga (colore, luogo, date, chi ci lavora), poi i file da consegnare
    _giorniCal = {};
    const tipGiorno = (iso, s) => `<div class="s-testa">${esc(fmt(new Date(iso + "T12:00:00"), { weekday: "long", day: "numeric", month: "long", year: "numeric" }))}${s.fiere.length > 1 ? ` · <b class="c-ko">${esc(t("cal_insieme", { n: s.fiere.length }))}</b>` : ""}</div>`
      + s.fiere.map((r) => `<div class="eh-tip-fiera"><i style="background:${s.fiere.length > 1 ? colore(r.id) : "var(--c-fondo_acc)"}"></i><span><b>${esc([r.fiera, r.edizione].filter(Boolean).join(" "))}</b>
        <small>${esc([[r.citta, r.paese].filter(Boolean).join(", "), periodo(r.inizio, r.fine), r.chi].filter(Boolean).join(" · "))}</small></span></div>`).join("")
      + [...new Set(s.file)].map((x) => `<div class="eh-tip-fiera"><i style="background:var(--c-fondo_warn)"></i><span>${esc(x)}</span></div>`).join("");
    corpo = `<div class="eh-anno${tri ? " eh-trim" : ""}">${[...Array(tri ? 3 : 12)].map((_, k0) => {
      const m = da + k0;
      const primo = new Date(anno, m, 1), vuoti = (primo.getDay() + 6) % 7, n = new Date(anno, m + 1, 0).getDate();
      const giorni = [...Array(n)].map((_, k) => { const iso = isoDi(new Date(anno, m, k + 1)), s = segni[iso];
        // (utente 2026-12-01) più fiere nello stesso giorno: una striscia per fiera, ognuna del suo colore
        const fg = s ? s.fiere : [], strisce = fg.length > 1
          ? ` style="background:linear-gradient(90deg,${fg.map((r, i) => `${colore(r.id)} ${(i * 100 / fg.length).toFixed(2)}% ${((i + 1) * 100 / fg.length).toFixed(2)}%`).join(",")})"` : "";
        const cl = s ? (fg.length > 1 ? " multi" + (s.s ? " s-bordo" : "") : s.s ? " s" : s.f ? " f" : s.a ? " a" : " ok") : "";
        if (s) _giorniCal[iso] = tipGiorno(iso, s);
        return `<span class="${(cl + (iso === oggi ? " oggi" : "")).trim()}"${s ? ` data-giorno="${iso}"` : ""}${strisce}>${k + 1}</span>`; }).join("");
      return `<div class="eh-mese-piccolo" data-vai-mese="${m}"><div class="nome">${esc(fmt(primo, { month: "long" }))}</div>
        <div class="gg">${GS.map((g) => `<i>${esc(g.charAt(0))}</i>`).join("")}${"<span></span>".repeat(vuoti)}${giorni}${tri ? "<span></span>".repeat(42 - vuoti - n) : ""}</div>${tri ? elencoMese(m) : ""}</div>`; }).join("")}</div>`;
  } else {
    const anno = rif.getFullYear(), mese = rif.getMonth(), primo = new Date(anno, mese, 1), inizio = lunedi(primo);
    const settimane = Math.ceil(((primo.getDay() + 6) % 7 + new Date(anno, mese + 1, 0).getDate()) / 7);   // settimane intere
    titolo = fmt(primo, { month: "long", year: "numeric" });
    corpo = `<div class="eh-cal">${GS.map((g) => `<div class="gs">${esc(g)}</div>`).join("")}${[...Array(settimane * 7)].map((_, k) => {
      const d = new Date(inizio); d.setDate(inizio.getDate() + k); return cella(d, d.getMonth() !== mese); }).join("")}</div>`;
  }
  const vv = visteCal(), viste = interruttoreHTML("vistacal", vv.map((v) => t("cal_" + v)), vv.indexOf(vista), { tre: true })
    .replace('class="interruttore tre', vv.length === 4 ? 'class="interruttore tre quattro' : 'class="interruttore tre');
  const flag = direzione() ? "" : `<button class="interruttore-rd${ST.soloMie ? " acceso" : ""}" data-solo-mie><span>${esc(t("cal_solo_mie"))}</span><span class="levetta"></span></button>`;
  return `<section class="scheda eh-calendario">${testa({ icona: "calendario", titolo: titolo.charAt(0).toUpperCase() + titolo.slice(1),
      destra: `${flag}${viste}<div class="eh-mese-testa"><button class="pul medio" data-mese="-1" data-tip="${esc(t("cal_prima"))}">${ic("indietro")}</button><button class="pul medio" data-mese="0"><span>${esc(t("cal_oggi"))}</span></button><button class="pul medio" data-mese="1" data-tip="${esc(t("cal_dopo"))}">${ic("avanti")}</button></div>` })}
    <div class="corpo">${corpo}</div></section>`;
}
// clic su una fiera del calendario: la propria si apre; quella di un altro mostra la scheda e chiede se partecipare
async function apriDalCalendario(id) {
  nascondiSuggerimento();
  const { idMie } = fiereCal();
  if (idMie.has(id)) { apriRichiesta(id); return; }
  apriDaTutte(id);
}
// (2026-12-02) una fiera di Tutte le fiere: se è già fra le mie si apre, se no la sua scheda e "Partecipa" (poi si entra)
async function apriDaTutte(id) {
  nascondiSuggerimento();
  const x = ((ST.io && ST.io.tutte) || []).find((r) => r.id === id);
  if (!x) return;
  if (x.tua || direzione()) { apriRichiesta(id); return; }
  if (ST._entro) return;                          // un clic alla volta (REGOLE 30)
  const luogo = [x.citta, x.paese].filter(Boolean).join(", ");
  const testo = [periodo(x.inizio, x.fine), luogo, [x.padiglione, x.stand].filter(Boolean).join(" "),
    x.organizza ? t("responsabile", { nome: x.organizza }) : t("senza_resp"), (x.partecipanti || []).length ? t("anche", { nomi: x.partecipanti.join(", ") }) : ""]
    .filter(Boolean).join(" · ");
  ST._entro = true;
  try {
    if (!await domanda([x.fiera, x.edizione].filter(Boolean).join(" "), testo, t("partecipa"))) return;
    avvisoBarra(t("partecipa_corso"));          // qui non c'è un pulsante che lavora: lo dice la barra (REGOLE 19)
    await partecipa(id, null);
  } finally { ST._entro = false; }
}

// chi è responsabile della fiera (chi l'ha creata, o il commerciale scelto dal marketing: è sempre il PRIMO nome) e chi
// partecipa anche (utente 2026-11-30: prima i nomi erano tutti insieme e solo con 2 o più persone)
function righePersone(persone, senza) {
  const p = (persone || []).filter(Boolean);
  // (2026-12-02) una fiera SENZA responsabile: i nomi sono tutti partecipanti
  if (senza) return `<div class="eh-riga c-ko">${ic("utente")}<span>${esc(t("senza_resp"))}</span></div>`
    + (p.length ? `<div class="eh-riga">${ic("gruppo")}<span>${esc(t("persone", { nomi: p.join(", ") }))}</span></div>` : "");
  if (!p.length) return "";
  return `<div class="eh-riga">${ic("utente")}<span>${esc(t("responsabile", { nome: p[0] }))}</span></div>`
    + (p.length > 1 ? `<div class="eh-riga">${ic("gruppo")}<span>${esc(t("anche", { nomi: p.slice(1).join(", ") }))}</span></div>` : "");
}

// (utente 2026-12-15) anche i commerciali vedono TUTTE le fiere, divise in Proposte / In attesa / Attive / Archiviate; si partecipa
// solo a quelle attive o in lista d'attesa, anche senza responsabile.
// "Tutte le fiere": di ogni fiera solo la scheda riassuntiva (date, luogo, stand, chi ci lavora) e "Partecipa";
// documenti, materiali e commenti si vedono dopo, quando la fiera è fra le proprie. Quelle già sue si aprono col clic.
function carteTutte() {
  // (2026-12-02) la direzione: tutte le fiere, divise come le sue (Proposte / Attive / Archiviate); clic sulla scheda = entra
  const dir = direzione(), cass = ST.cassettoT || "attive";
  const mk = marketing(), intere = new Map(mk ? (ST.io.richieste || []).map((x) => [x.id, x]) : []);
  // (2026-12-10) il marketing: la scheda con tutto (materiali, scadenza, cosa manca), come quella del commerciale
  const tutte = ((ST.io && ST.io.tutte) || []).map((x) => (mk ? Object.assign({}, x, intere.get(x.id)) : x))
    .filter((x) => cassettoDi(x) === cass && passaPS(x) && (!mk || passaFiltro(x, ST.filtro)));
  if (!tutte.length) return `<div class="eh-nessuna">${esc(t(filtriPSAttivi() || (mk && ST.filtro) ? "filtro_nessuna" : "vuoto_" + cass))}</div>`;
  return tutte.map((x) => {
    const luogo = [x.citta, x.paese].filter(Boolean).join(", ");
    return `<article class="scheda eh-carta${x.tua || dir ? "" : " eh-ferma"}"${x.tua || dir ? ` data-apri="${esc(x.id)}"` : ""}>
      ${testa({ icona: "fiera", titolo: [x.fiera, x.edizione].filter(Boolean).join(" "),
        destra: (dir ? pallinoNovita(novitaDi(x.id, (ST.dettagli[x.id] || {}).eventi)) : "") + pillolaFiera(x) })}
      <div class="corpo">
        <div class="eh-riga">${ic("calendario")}<span>${esc([periodo(x.inizio, x.fine), luogo].filter(Boolean).join(" · ") || "—")}</span></div>
        <div class="eh-riga">${ic("stand")}<span>${esc([x.padiglione, x.stand].filter(Boolean).join(" · ") || "—")}</span></div>
        ${righePersone([x.organizza].concat(x.partecipanti || []), x.senza)}
        ${mk ? cartaLavoroHTML(x) : !dir && !x.tua && x.fase !== "attiva" ? "" : `<div class="eh-carta-piede">${
          // (utente 2026-12-10) la direzione apre ogni fiera direttamente: "Dettagli", come il clic sulla scheda
          dir ? `<button class="pul principale medio" data-apri="${esc(x.id)}"><span>${esc(t("dir_dettagli"))}</span></button>`
          : x.tua ? sigla({ l: "ok", t: t("tutte_gia") })
          : `<button class="pul principale medio" data-partecipa="${esc(x.id)}">${ic("aggiungi")}<span>${esc(t("partecipa"))}</span></button>`}</div>`}
      </div></article>`;
  }).join("");
}
function cartaLavoroHTML(x) {
  const manca = cassettoDi(x) === "archiviate" ? "" : (x.manca || []).map((m) => sigla({ l: "warn", t: t("manca_" + m) })).join("");
  return `<div class="eh-riga">${ic("materiale")}<span>${esc(t("materiali_n", { n: x.materiali }))} · ${esc(t("documenti_n", { n: x.documenti }))}</span></div>
        ${x.scadenza ? `<div class="eh-riga">${ic("scadenza")}<span>${esc(t("scadenza_il", { data: data(x.scadenza) }))}</span></div>` : ""}
        ${manca ? `<div class="eh-pillole"><span class="et">${esc(t("manca"))}</span>${manca}</div>` : ""}
        <div class="eh-riga tenue"><span>${esc(t("aggiornata_il", { data: data(x.aggiornata) }))}</span></div>`;
}

/* ---------------------------------------------------------------------------------------- richiesta */
function vuota() {
  return { fiera: { nome: "", edizione: "", citta: "", paese: (!marketing() && ST.io && ST.io.commerciale.paese) || "", inizio: "", fine: "", padiglione: "", stand: "", sito: "" },
    allestitore: { azienda: "", referente: "", email: "", telefono: "" }, stand: { misure: "", pannelli: [] },
    grafiche: { lingue: [LINGUA], macchine: "" }, materiali: [], note: "" };
}
function nomeRichiesta() {
  const d = ST.richiesta && ST.richiesta.dati;
  return (d && d.fiera && d.fiera.nome) || t("titolo_nuova");
}
// I campi della fiera da compilare SEMPRE (utente 2026-11-26; gli stessi del motore, OBBLIGATORI in Code.gs): nome,
// edizione, città, paese, primo e ultimo giorno. Padiglione, stand e sito no: spesso arrivano dopo.
const OBBLIGATORI = ["fiera.nome", "fiera.edizione", "fiera.citta", "fiera.paese", "fiera.inizio", "fiera.fine"];
const ETICHETTE = { nome: "c_nome", edizione: "c_edizione", citta: "c_citta", paese: "c_paese", inizio: "c_inizio", fine: "c_fine" };
const nomiCampi = (campi) => campi.map((k) => t(ETICHETTE[String(k).replace(/^fiera\./, "")] || "c_nome")).join(", ");
const mancanti = (d) => OBBLIGATORI.filter((k) => { const [a, b] = k.split("."); return !String(d[a][b] || "").trim(); });
const campo = (k, et, val, { tipo = "text", s = "s2", area = false, segnaposto = "", min = "" } = {}) => {
  const obbl = OBBLIGATORI.includes(k), lungo = MAX_CAMPO[k] ? ` maxlength="${MAX_CAMPO[k]}"` : "";
  return `<label class="eh-campo ${s}" data-fc="${k}"><span class="et">${esc(et)}${obbl ? `<b data-tip="${esc(t("obbligatorio"))}">*</b>` : ""}</span>` +
  (area ? `<span class="campo eh-area"><textarea data-f="${k}"${lungo} placeholder="${esc(segnaposto)}" spellcheck="true">${esc(val)}</textarea></span>`
    : `<span class="campo"><input data-f="${k}" type="${tipo}" value="${esc(val)}"${min ? ` min="${esc(min)}"` : ""}${lungo} spellcheck="false" autocomplete="off"></span>`) + `</label>`;
};
// i limiti del motore (pulisci_): il campo non lascia scrivere di più, invece di tagliare in silenzio al salvataggio
const MAX_CAMPO = { "fiera.nome": 160, "fiera.edizione": 20, "fiera.citta": 80, "fiera.paese": 80, "fiera.padiglione": 40, "fiera.stand": 40,
  "fiera.sito": 300, "allestitore.azienda": 120, "allestitore.referente": 120, "allestitore.email": 160, "allestitore.telefono": 40,
  "stand.misure": 300, "grafiche.macchine": 600, note: 4000 };
// un materiale con consegne del marketing o allegati non si toglie (revisione 2026-11-27: si perdevano le versioni;
// il motore lo tiene comunque)
const conLavoro = (id) => ST.eventi.some((e) => e.materiale === id && (e.tipo === "versione" || e.tipo === "file"));

// (utente 2026-12-01, forma A scelta) ogni materiale è una SCHEDA RIASSUNTIVA: tipo con la sua icona e la descrizione,
// poi PER PRIMO lo stato con "tocca a te / al marketing", poi misure e data dei file, allegati e versioni. I dati si
// cambiano dalla procedura a passi ("Modifica"); stanno in campi nascosti data-m, così leggiModulo resta uguale.
// Le misure si chiedono solo per i materiali stampati sulle pareti (MISURE_TIPI).
const MISURE_TIPI = ["stand", "rollup", "totem", "banco"];
// (utente 2026-12-01) le SUPERFICI dello stand (stand.pannelli) in un solo posto: la grafica dello stand. Nel modulo stanno
// in un campo nascosto (JSON); la procedura le scrive, la lettura dei documenti le compila.
// (in memoria: le schede dei materiali si disegnano prima che il campo nascosto sia nella pagina)
let _superfici = [];
function leggiSuperfici() { return (_superfici || []).filter((x) => x && (x.nome || x.larghezza || x.altezza)).map((x) => Object.assign({}, x)); }
function scriviSuperfici(lista) { _superfici = (lista || []).map((x) => Object.assign({}, x)); const el = $("#pannelli-dati"); if (el) el.value = JSON.stringify(_superfici); }
const misuraSup = (p) => `${p.larghezza || "?"} × ${p.altezza || "?"} ${p.unita || "cm"}${+p.quantita > 1 ? ` (×${p.quantita})` : ""}`;
const latoMat = (m) => (m.larghezza && m.altezza ? `${m.larghezza} × ${m.altezza} ${m.unita || "cm"}` : "");
const dataLunga = (iso) => (iso ? new Date(iso + "T12:00:00").toLocaleDateString(locale(), { day: "numeric", month: "long", year: "numeric" }) : "");
function materialeHTML(m) {
  const id = m.id || "m" + Math.random().toString(36).slice(2, 9), tipo = TIPI.includes(m.tipo) ? m.tipo : "stand";
  const nascosti = ["scadenza", "larghezza", "altezza", "unita", "descrizione", "specifiche"]
    .map((k) => `<input type="hidden" data-m="${k}" value="${esc(m[k] || (k === "unita" ? "cm" : ""))}">`).join("") + `<input type="hidden" data-m="tipo" value="${esc(tipo)}">`
    + `<input type="hidden" data-m="origine" value="${m.origine === "ia" ? "ia" : ""}">`
    + `<input type="hidden" data-m="lingue" value="${esc((Array.isArray(m.lingue) ? m.lingue : String(m.lingue || "").split(",")).filter(Boolean).join(","))}">`;
  const lingueM = (Array.isArray(m.lingue) ? m.lingue : String(m.lingue || "").split(",")).filter((l) => LINGUE[l]);
  const lingueHTML = lingueM.length ? `<span class="eh-dato">${ic("lingua")}${esc(lingueM.map((l) => LINGUE[l]._nome).join(", "))}</span>` : "";
  const noteHTML = m.specifiche ? `<div class="eh-mat-note">${ic("commento")}<span>${esc(m.specifiche)}</span></div>` : "";
  const sup = tipo === "stand" ? leggiSuperfici() : [];
  const misure = tipo === "stand" && sup.length ? sup.map((p) => `<span class="eh-dato${p.fonte === "documento" ? " ia" : ""}"${p.fonte === "documento" ? ` data-tip="${esc(t("letto_da", { file: p.file || "" }))}"` : ""}>${ic("righello")}${esc((p.nome ? p.nome + " · " : "") + misuraSup(p))}</span>`).join("")
    : MISURE_TIPI.includes(tipo) ? (latoMat(m) ? `<span class="eh-dato">${ic("righello")}${esc(latoMat(m))}</span>`
    : `<span class="eh-dato tenue">${ic("righello")}${esc(t("pr_misure_ignote"))}</span>`) : "";
  const ia = m.origine === "ia" ? `<span class="eh-ia" data-tip="${esc(t("pr_ia_tip"))}">${ic("letto")}IA</span>` : "";
  const quando = m.scadenza ? `<span class="eh-dato">${ic("scadenza")}${esc(t("pr_entro", { data: dataLunga(m.scadenza) }))}</span>`
    : `<span class="eh-dato manca">${ic("scadenza")}${esc(t("pr_manca_data"))}</span>`;
  // (utente 2026-12-03) la direzione vede i materiali in SOLA LETTURA: niente Modifica, cestino e Allega un file
  const modifica = !ST.richiesta.bloccata && ST.richiesta.materiali_aperti !== false && !direzione();
  return `<div class="eh-mat-gruppo"><div class="eh-mat eh-mat-breve" data-mat="${esc(id)}">${nascosti}
    <div class="eh-mat-testa"><span class="tessera l-acc">${ic("t_" + tipo)}</span>
      <div class="eh-mat-tit"><b>${esc(t("tipo_" + tipo))}${ia}</b><span class="${m.descrizione || m.origine === "ia" ? "" : "manca"}">${esc(m.descrizione || (m.origine === "ia" ? t("pr_desc_ia") : t("pr_manca_descr")))}</span></div>
      ${modifica ? `<button class="pul medio" data-modifica-mat="${esc(id)}">${ic("matita")}<span>${esc(t("pr_modifica"))}</span></button>` : ""}
      ${modifica && !conLavoro(id) ? `<button class="pul medio eh-solo-icona" data-togli="${esc(id)}" data-tip="${esc(t("pr_togli_tip"))}">${ic("cestino")}</button>` : ""}</div>
    <div class="eh-mat-corpo">
      <div data-fase="${esc(id)}">${faseMatHTML(id)}</div>
      <div class="eh-rispondi" data-rispondi-box="${esc(id)}" ${casellaAperta(id) ? "" : "hidden"}>
        <span class="campo eh-area"><textarea data-risposta-testo="${esc(id)}" maxlength="4000" placeholder="${esc(t("info_segnaposto"))}"></textarea></span>
        <button class="pul principale medio" data-rispondi="${esc(id)}">${ic("invia")}<span>${esc(t("info_rispondi"))}</span></button></div>
      <div class="eh-dati">${misure}${quando}${lingueHTML}</div>${noteHTML}
      <div class="eh-allegati" data-allegati="${esc(id)}">${ST.richiesta.id ? listaFile("materiale", id) : ""}</div>
      ${ST.richiesta.id && !direzione() ? `<div class="eh-azioni"><button class="pul medio" data-allega="${esc(id)}">${ic("carica")}<span>${esc(t("pr_allega"))}</span></button></div>` : ""}
      ${marketing() ? `<div data-lavoro="${esc(id)}">${lavoroMatHTML(id)}</div>` : ""}
    </div></div>
  <div class="eh-consegne" data-versioni="${esc(id)}">${versioniHTML(id)}</div></div>`;
}

// (utente 2026-12-01) la PROCEDURA A PASSI per aggiungere o cambiare un materiale: 1) cosa ti serve (tessere grandi con
// icona e una riga che le spiega), 2) descrivilo con parole tue e, se le sai, le misure, 3) per quando (3, 2 o 1
// settimana prima della fiera, o un giorno). Restituisce il materiale, o null se si annulla.
function procedura(m0) {
  const f = (ST.richiesta && ST.richiesta.dati && ST.richiesta.dati.fiera) || leggiModulo().fiera || {}, inizio = f.inizio;
  const m = Object.assign({ tipo: "", descrizione: "", larghezza: "", altezza: "", unita: "cm", scadenza: "", specifiche: "", lingue: [] }, m0 || {});
  // le lingue: quelle del materiale; per uno nuovo quelle già usate nella fiera
  m.lingue = (Array.isArray(m.lingue) ? m.lingue : String(m.lingue || "").split(",")).filter((l) => LINGUE[l]);
  if (!m0) m.lingue = leggiModulo().grafiche.lingue.slice();
  let passo = m0 ? 2 : 1, nonSo = m0 ? !(m.larghezza || m.altezza) : false;
  // le superfici dello stand (solo per la grafica dello stand): una copia, scritta nel modulo solo con "Salva/Aggiungi"
  let sup = leggiSuperfici().map((x) => Object.assign({}, x)), supIgnote = m0 && m0.tipo === "stand" ? !sup.length : false;
  if (!sup.length) sup = [{ nome: "", larghezza: "", altezza: "", unita: "cm", quantita: "1" }];
  const prima = (gg) => { if (!inizio) return ""; const d = new Date(inizio + "T12:00:00"); d.setDate(d.getDate() - gg); return isoDi(d); };
  const d = $("#dialogo");
  nascondiSuggerimento();
  // (2026-12-02) in CODA con gli altri dialoghi: prima un errore arrivato mentre era aperta ne prendeva il posto (il
  // materiale descritto si perdeva e il tasto Esc restava legato)
  const p = _codaDialoghi.then(() => new Promise((fine) => {
    const disegna = () => {
      const punti = [t("pr_p1"), t("pr_p2"), t("pr_p3")].map((x, i) => `<span class="${i + 1 === passo ? "ora" : i + 1 < passo ? "fatto" : ""}"><i>${i + 1 < passo ? ic("ok") : i + 1}</i>${esc(x)}</span>`).join("<em></em>");
      let corpo = "";
      if (passo === 1) corpo = `<h4>${esc(t("pr_cosa"))}</h4><p class="eh-aiuto">${esc(t("pr_cosa_aiuto"))}</p>
        <div class="eh-tipi">${TIPI.map((k) => `<button class="eh-tipo${k === m.tipo ? " scelto" : ""}" data-tipo-scegli="${k}"><span class="tessera l-acc">${ic("t_" + k)}</span><b>${esc(t("tipo_" + k))}</b><span>${esc(t("tsub_" + k))}</span></button>`).join("")}</div>`;
      if (passo === 2) corpo = `<div class="eh-tipo-scelto"><span class="tessera l-acc">${ic("t_" + m.tipo)}</span><b>${esc(t("tipo_" + m.tipo))}</b><button class="eh-link" data-p-vai="1">${esc(t("pr_cambia"))}</button></div>
        <h4>${esc(t("pr_descr"))}</h4><p class="eh-aiuto">${esc(t("pr_descr_aiuto2"))}</p>
        <span class="campo eh-area grande"><textarea id="pr-descr" maxlength="600" placeholder="${esc(t("tes_" + m.tipo))}">${esc(m.descrizione)}</textarea></span>
        <h4 class="due">${esc(t("pr_lingue"))}</h4>
        <div class="eh-lingue pr">${ORDINE_LINGUE.map((l) => `<button class="sigla ${m.lingue.includes(l) ? "l-acc scelta" : "spenta"}" data-p-lingua="${l}">${esc(LINGUE[l]._nome)}</button>`).join("")}</div>
        ${m.tipo === "stand" ? `<h4 class="due">${esc(t("pr_superfici"))}</h4><p class="eh-aiuto">${esc(t("pr_superfici_aiuto"))}</p>
        <div class="eh-superfici${supIgnote ? " spente" : ""}">${sup.map((x, i) => `<div class="eh-sup" data-sup="${i}">
          <span class="campo nome"><input data-s="nome" maxlength="80" placeholder="${esc(t("pr_sup_nome"))}" value="${esc(x.nome || "")}"></span>
          <span class="campo"><input data-s="larghezza" inputmode="decimal" maxlength="12" placeholder="${esc(t("pr_larghezza"))}" value="${esc(x.larghezza || "")}"></span><span class="per">×</span>
          <span class="campo"><input data-s="altezza" inputmode="decimal" maxlength="12" placeholder="${esc(t("pr_altezza"))}" value="${esc(x.altezza || "")}"></span>
          <span class="campo unita"><select data-s="unita">${["cm", "mm", "m"].map((u) => `<option${u === (x.unita || "cm") ? " selected" : ""}>${u}</option>`).join("")}</select></span>
          <span class="campo quante"><input data-s="quantita" inputmode="numeric" maxlength="4" title="${esc(t("pr_sup_quante"))}" value="${esc(x.quantita || "1")}"></span>
          ${x.fonte === "documento" ? `<span class="eh-ia" data-tip="${esc(t("letto_da", { file: x.file || "" }))}">${ic("letto")}IA</span>` : ""}
          <button class="pul medio eh-solo-icona" data-sup-togli="${i}" title="${esc(t("pr_sup_togli"))}">${ic("cestino")}</button></div>`).join("")}
          <button class="pul medio" data-sup-aggiungi>${ic("aggiungi")}<span>${esc(t("pr_sup_aggiungi"))}</span></button></div>
        <label class="eh-spunta"><input type="checkbox" id="pr-supnonso" ${supIgnote ? "checked" : ""}><span>${esc(t("pr_sconosciute"))}</span></label>`
        : MISURE_TIPI.includes(m.tipo) ? `<h4 class="due">${esc(t("pr_misure"))}</h4>
        <div class="eh-misure${nonSo ? " spente" : ""}"><span class="campo"><input id="pr-l" inputmode="decimal" maxlength="12" placeholder="${esc(t("pr_larghezza"))}" value="${esc(m.larghezza)}"></span><span class="per">×</span>
          <span class="campo"><input id="pr-a" inputmode="decimal" maxlength="12" placeholder="${esc(t("pr_altezza"))}" value="${esc(m.altezza)}"></span>
          <span class="eh-unita">${["cm", "mm", "m"].map((u) => `<button class="${u === m.unita ? "scelta" : ""}" data-p-unita="${u}">${u}</button>`).join("")}</span></div>
        <label class="eh-spunta"><input type="checkbox" id="pr-nonso" ${nonSo ? "checked" : ""}><span>${esc(t("pr_sconosciute"))}</span></label>` : ""}
        <h4 class="due">${esc(t("pr_note"))}</h4>
        <span class="campo eh-area grande"><textarea id="pr-note" maxlength="600" placeholder="${esc(t("pr_note_es"))}">${esc(m.specifiche)}</textarea></span>`;
      if (passo === 3) {
        const scelte = inizio ? [[21, "pr_sett3"], [14, "pr_sett2"], [7, "pr_sett1"]].map(([gg, et]) => { const v = prima(gg);
          return `<button class="eh-quando${m.scadenza === v ? " scelto" : ""}" data-p-data="${v}"><b>${esc(t(et))}</b><span>${esc(dataLunga(v))}</span></button>`; }).join("") : "";
        corpo = `<h4>${esc(t("pr_quando"))}</h4><p class="eh-aiuto">${inizio ? esc(t("pr_inizia", { data: dataLunga(inizio) })) + " " : ""}${esc(t("pr_tempo"))}</p>
          ${scelte ? `<div class="eh-quandi">${scelte}</div>` : ""}
          <div class="eh-altra-data"><span>${esc(t("pr_altro_giorno"))}</span><span class="campo"><input id="pr-data" type="date" value="${esc(m.scadenza)}"></span></div>`;
      }
      d.className = "largo eh-procedura";
      d.innerHTML = `<div class="eh-pr-testa"><h3>${esc(t(m0 ? "pr_titolo_mod" : "pr_titolo_nuovo"))}</h3><div class="eh-passi">${punti}</div></div>
        <div class="eh-pr-corpo">${corpo}</div>
        <div class="d-pulsanti">${passo > 1 ? `<button class="pul" data-p-vai="${passo - 1}">${ic("indietro")}<span>${esc(t("pr_indietro"))}</span></button>` : `<button class="pul" data-p-chiudi>${ic("chiudi")}<span>${esc(t("annulla"))}</span></button>`}
          ${passo === 2 ? `<button class="pul principale" data-p-vai="3">${ic("avanti")}<span>${esc(t("pr_avanti"))}</span></button>` : passo === 3 ? `<button class="pul principale" data-p-fine>${ic("ok")}<span>${esc(t(m0 ? "pr_salva" : "pr_aggiungi"))}</span></button>` : ""}</div>`;
      const ta = $("#pr-descr", d); if (ta) { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }
    };
    const leggi = () => {
      const v = (sel) => { const el = $(sel, d); return el ? el.value.trim() : null; };
      if (v("#pr-descr") !== null) m.descrizione = v("#pr-descr");
      if (v("#pr-note") !== null) m.specifiche = v("#pr-note");
      if (v("#pr-l") !== null) { m.larghezza = nonSo ? "" : v("#pr-l"); m.altezza = nonSo ? "" : v("#pr-a"); }
      if (v("#pr-data")) m.scadenza = v("#pr-data");
      // le superfici scritte (una riga cambiata a mano non è più "dal documento")
      $$(".eh-sup", d).forEach((r) => { const x = sup[+r.dataset.sup]; if (!x) return;
        $$("[data-s]", r).forEach((el) => { const nv = el.value.trim(); if (String(x[el.dataset.s] || "") !== nv) { x[el.dataset.s] = nv; x.fonte = ""; } }); });
    };
    const chiudi = (r) => { $("#velo").hidden = true; d.className = ""; d.onclick = null; d.onchange = null; document.removeEventListener("keydown", tasti, true); fine(r); };
    const tasti = (e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); chiudi(null); } };
    document.addEventListener("keydown", tasti, true);
    d.onclick = (e) => {
      const el = e.target;
      const tp = el.closest("[data-tipo-scegli]"); if (tp) { m.tipo = tp.dataset.tipoScegli; if (!MISURE_TIPI.includes(m.tipo)) { m.larghezza = ""; m.altezza = ""; } passo = 2; disegna(); return; }
      const va = el.closest("[data-p-vai]"); if (va) { leggi(); passo = +va.dataset.pVai; disegna(); return; }
      const pl = el.closest("[data-p-lingua]"); if (pl) { leggi(); const l = pl.dataset.pLingua; m.lingue = m.lingue.includes(l) ? m.lingue.filter((x) => x !== l) : m.lingue.concat([l]); disegna(); return; }
      const un = el.closest("[data-p-unita]"); if (un) { leggi(); m.unita = un.dataset.pUnita; disegna(); return; }
      const dt = el.closest("[data-p-data]"); if (dt) { m.scadenza = dt.dataset.pData; disegna(); return; }
      if (el.closest("[data-p-chiudi]")) { chiudi(null); return; }
      if (el.closest("[data-sup-aggiungi]")) { leggi(); sup.push({ nome: "", larghezza: "", altezza: "", unita: "cm", quantita: "1" }); disegna(); const r = $$(".eh-sup", d).pop(); if (r) $("[data-s=nome]", r).focus(); return; }
      const st = el.closest("[data-sup-togli]"); if (st) { leggi(); sup.splice(+st.dataset.supTogli, 1); if (!sup.length) sup.push({ nome: "", larghezza: "", altezza: "", unita: "cm", quantita: "1" }); disegna(); return; }
      if (el.closest("[data-p-fine]")) {
        leggi();
        m.lingue = ORDINE_LINGUE.filter((l) => m.lingue.includes(l)).join(",");
        // la grafica dello stand: le superfici vanno nel modulo (stand.pannelli); "Sconosciute" = nessuna
        if (m.tipo === "stand") { scriviSuperfici(supIgnote ? [] : sup.filter((x) => x.nome || x.larghezza || x.altezza).map((x) => Object.assign({ id: x.id || "p" + Math.random().toString(36).slice(2, 9) }, x))); m.larghezza = ""; m.altezza = ""; }
        chiudi(m);
      }
    };
    d.onchange = (e) => {
      if (e.target.id === "pr-nonso") { leggi(); nonSo = e.target.checked; if (nonSo) { m.larghezza = ""; m.altezza = ""; } disegna(); }
      if (e.target.id === "pr-data") { m.scadenza = e.target.value; disegna(); }
      if (e.target.id === "pr-supnonso") { leggi(); supIgnote = e.target.checked; disegna(); }
    };
    disegna();
    _mostraDialogo(d);
  }));
  _codaDialoghi = p.catch(() => {});
  return p;
}
// dopo la procedura (o "Togli") la richiesta si SALVA da sola: per il commerciale "Aggiungi" vuol dire fatto
async function materialeFatto() {
  aggiornaLato();
  if (!ST.richiesta || !ST.richiesta.id) return;
  if (ST.invio) { ST.risalva = ST.richiesta; return; }       // (debug 2026-12-02) si salva appena finisce quello in corso
  await salva();
}

// (utente 2026-11-30) la FASE del materiale e a chi tocca (dal motore), le domande del marketing e le risposte. La
// casella per rispondere sta fuori da qui (data-rispondi-box): si nasconde o si mostra senza perdere il testo scritto.
// la casella sotto la fase: per il commerciale la RISPOSTA a una domanda aperta; per il marketing la DOMANDA (si apre col pulsante)
const lavorabile = () => !!(ST.richiesta && ST.richiesta.id && ST.richiesta.materiali_aperti && !ST.richiesta.bloccata);
function casellaAperta(id) {
  if (marketing()) return lavorabile() && !!(ST._chiedo && ST._chiedo.has(ST.richiesta.id + "|" + id));
  return (((ST.richiesta && ST.richiesta.fasi) || {})[id] || {}).nota === "info";
}
function apriDomanda(id) {
  const s = (ST._chiedo = ST._chiedo || new Set()), k = ST.richiesta.id + "|" + id;
  if (s.has(k)) s.delete(k); else s.add(k);
  aggiornaFile();
  const el = s.has(k) && $(`[data-risposta-testo="${CSS.escape(id)}"]`); if (el) el.focus();
}
// (2026-12-10) i pulsanti del marketing sotto un materiale: la domanda al commerciale e la consegna di una versione
function lavoroMatHTML(id) {
  const f = ((ST.richiesta && ST.richiesta.fasi) || {})[id];
  if (!f || !lavorabile() || f.stato === "consegnata") return "";
  const n = versioniDi(id).length, aperta = casellaAperta(id);
  return `<div class="eh-azioni eh-lavoro"><button class="pul medio" data-chiedi="${esc(id)}">${ic(aperta ? "chiudi" : "domanda")}<span>${esc(t(aperta ? "mkt_chiedi_chiudi" : "mkt_chiedi"))}</span></button>
    ${consegnaDi(id) ? "" : `<button class="pul principale medio" data-consegna="${esc(id)}">${ic("carica")}<span>${esc(t(n ? "mkt_consegna_nuova" : "mkt_consegna"))}</span></button>`}</div>`;
}
function faseMatHTML(id) {
  const f = ((ST.richiesta && ST.richiesta.fasi) || {})[id];
  if (!f) return "";
  // (2026-11-30) gli stati di prima (Nuova, In lavorazione, In revisione, Approvata, Consegnata) + la nota
  const stato = f.stato || "inviata";
  const tocca = f.tocca === TOCCA_ME() ? sigla({ l: "ko", t: t("tocca_te") }) : f.tocca ? sigla({ l: "mu", t: t("tocca_marketing") }) : "";
  const nota = f.nota ? sigla({ l: f.nota === "modifiche" ? "acc" : "ko", t: t("nota_" + f.nota) }) : "";
  const filo = ST.eventi.filter((e) => String(e.materiale) === id && (e.tipo === "info" || e.tipo === "risposta_info")).map((e) => {
    const mk = e.chi === "marketing" || e.chi === "Marketing";
    return `<div class="eh-info ${mk ? "domanda" : "risposta"}"><b>${esc(mk && !marketing() ? t("info_marketing") : nomeDi(e))}</b> · <span class="c-tenue">${esc(data(e.quando, true))}</span><div>${esc(e.testo)}</div></div>`;
  }).join("");
  // (utente 2026-12-01) lo stato si cambia anche da qui, come dalla tendina del pannello: lo vedono tutti e due
  const rq = ST.richiesta, cambia = rq.materiali_aperti && !rq.bloccata && (!direzione() || marketing());   // la direzione: sola lettura
  const st = cambia ? `<button class="pul medio eh-isc-pul eh-stato-mat" data-campo="smat-${esc(id)}" data-stato-mat="${esc(id)}" data-v="${esc(stato)}" data-tip="${esc(t("stato_mat_tip"))}">`
    + `<span class="eh-punto l-${LIVELLO_STATO[stato] || "mu"}"></span><span>${esc(nomeStatoMat(stato))}</span>${ic("giu")}</button>` : sigla({ l: LIVELLO_STATO[stato] || "mu", t: nomeStatoMat(stato) });
  return `<div class="eh-fase">${st}${nota}${tocca}</div>
    ${f.nota === "misure" ? `<div class="eh-info domanda"><div>${esc(t("mat_misure_testo"))}</div></div>` : ""}${filo ? `<div class="eh-filo">${filo}</div>` : ""}`;
}
async function rispondiInfo(materiale) {
  const rq = ST.richiesta, el = $(`[data-risposta-testo="${CSS.escape(materiale)}"]`), testo = el ? el.value.trim() : "";
  if (!rq || !rq.id || !testo) { if (el) el.focus(); return; }
  // (utente 2026-12-02) una risposta alla volta: un secondo clic durante l'invio la mandava DUE volte
  ST._rispondo = ST._rispondo || {};
  if (ST._rispondo[materiale]) return;
  ST._rispondo[materiale] = true;
  const pul = $(`[data-rispondi="${CSS.escape(materiale)}"]`);
  if (pul) { pul.disabled = true; pul.classList.add("occupato", "in-corso"); }
  // (utente 2026-12-02) SUBITO sullo schermo, prima del motore: la risposta sotto la domanda e il campo vuoto
  el.value = "";
  const prima = (rq.fasi || {})[materiale] || {};
  // (2026-12-10) il marketing dalla stessa casella fa la DOMANDA (tocca al commerciale, che riceve l'email)
  const mk = marketing(), tipo = mk ? "info" : "risposta_info", chiave = rq.id + "|" + materiale;
  const locale = { id: "locale-" + Date.now(), richiesta: rq.id, tipo, materiale, testo, chi: chiSono(), quando: new Date().toISOString() };
  rq.fasi = Object.assign({}, rq.fasi, { [materiale]: Object.assign({}, prima, mk ? { nota: "info", tocca: "commerciale", domanda: testo } : { nota: "", tocca: "marketing", domanda: "" }) });
  if (mk && ST._chiedo) ST._chiedo.delete(chiave);
  ST.inAttesa.push(locale);
  ST.eventi = ST.eventi.concat([locale]);
  aggiornaFile();
  try {
    try { await (mk ? chiama("materiale", { id: rq.id, materiale, mossa: "info", testo, op: nuovoOp() }) : chiama("risposta_info", { id: rq.id, materiale, testo, op: nuovoOp() })); }
    catch (e0) {                                       // il motore dice di no: si torna indietro e il testo torna nel campo
      ST.inAttesa = ST.inAttesa.filter((x) => x !== locale);
      if (mk) (ST._chiedo = ST._chiedo || new Set()).add(chiave);
      if (ST.richiesta === rq) { rq.fasi = Object.assign({}, rq.fasi, { [materiale]: prima }); ST.eventi = ST.eventi.filter((x) => x !== locale); aggiornaFile(); }
      const c = $(`[data-risposta-testo="${CSS.escape(materiale)}"]`); if (c && !c.value.trim()) c.value = testo;
      throw e0;
    }
    try {
      const j = await chiama("leggi", { id: rq.id });
      if (ST.richiesta === rq && j.eventi.some((e) => e.tipo === tipo && e.materiale === materiale && e.testo === testo)) {
        aggiornaStatoDa(j.richiesta); ST.eventi = conAttesa(rq.id, j.eventi); aggiornaFile();
      } else _rileggi = true;
    } catch (e) { _rileggi = true; }                    // (debug 2026-12-02) la risposta è salvata: niente errore
    aggiornaElenco();
  } catch (e) { avvisaErrore(e); }
  finally { ST._rispondo[materiale] = false; if (pul) { pul.disabled = false; pul.classList.remove("occupato", "in-corso"); } }
}
// (utente 2026-12-01) lo stato di un materiale scelto dal commerciale: subito sullo schermo, poi la rilettura dal motore
const STATI_MAT = ["inviata", "in_lavorazione", "in_revisione", "approvata", "consegnata"];
async function cambiaStatoMat(materiale, stato) {
  const rq = ST.richiesta;
  if (!rq || !rq.id) return;
  // (debug 2026-12-02) una scelta alla volta per materiale: due scelte rapide partivano insieme e poteva vincere la
  // prima; ora la seconda aspetta e parte dopo (sempre l'ULTIMA). Lo schermo cambia subito comunque.
  const k = rq.id + "|" + materiale;
  ST._statiMat = ST._statiMat || {};
  if (ST._statiMat[k]) {
    ST._statiMat[k].poi = stato;
    const p0 = (rq.fasi || {})[materiale] || {};
    rq.fasi = Object.assign({}, rq.fasi, { [materiale]: Object.assign({}, p0, { stato, fase: stato }) }); aggiornaFile();
    return;
  }
  ST._statiMat[k] = { poi: null };
  try { await cambiaStatoMatUno(rq, materiale, stato); }
  finally {
    const poi = ST._statiMat[k] && ST._statiMat[k].poi; delete ST._statiMat[k];
    if (poi && poi !== stato && ST.richiesta === rq) cambiaStatoMat(materiale, poi);
  }
}
async function cambiaStatoMatUno(rq, materiale, stato) {
  const prima = (rq.fasi || {})[materiale] || {};
  const nota = prima.nota === "info" || prima.nota === "misure" ? prima.nota : "";
  const tocca = stato === "consegnata" ? "" : nota || stato === "in_revisione" ? "commerciale" : "marketing";
  rq.fasi = Object.assign({}, rq.fasi, { [materiale]: Object.assign({}, prima, { stato, fase: stato, nota, tocca }) });
  const ev = { id: "locale-" + Date.now(), tipo: "stato_materiale", materiale, esito: stato, chi: chiSono(), quando: new Date().toISOString() };
  ST.eventi = ST.eventi.concat([ev]);
  aggiornaFile();
  try {
    await chiama("stato_materiale", { id: rq.id, materiale, stato, op: nuovoOp() });
  } catch (e) {
    if (ST.richiesta === rq) { rq.fasi = Object.assign({}, rq.fasi, { [materiale]: prima }); ST.eventi = ST.eventi.filter((x) => x !== ev); aggiornaFile(); }
    avvisaErrore(e);
    return;
  }
  // (debug 2026-12-02) salvato: una rilettura che fallisce NON rimette lo stato di prima (lo rifà il controllo)
  try {
    const j = await chiama("leggi", { id: rq.id });
    if (ST.richiesta === rq) { aggiornaStatoDa(j.richiesta); ST.eventi = conAttesa(rq.id, j.eventi); aggiornaFile(); }
  } catch (e) { _rileggi = true; }
  aggiornaElenco();
}
// lo stato della fiera e dei materiali dopo una rilettura (senza ridisegnare il modulo)
function aggiornaStatoDa(r) {
  ["fase", "iscrizione", "motivo_archivio", "bloccata", "archiviata", "materiali_aperti", "lavoro", "fasi", "stato", "aggiornata", "approvazione", "server", "persone", "senza"]
    .forEach((k) => { if (r[k] !== undefined) ST.richiesta[k] = r[k]; });
}
// (2026-11-30) com'è finita la lista d'attesa, detto dal commerciale: iscritti (si chiedono i materiali) o non ammessi
async function cambiaIscrizione(esito, pul) {
  const rq = ST.richiesta;
  if (!rq || !rq.id) return;
  if (ST._iscrivo) return;                            // (debug 2026-12-02) una alla volta (la classe "in corso" la toglieva un ridisegno)
  if (esito === "non_ammessi" && !(await domanda(t("non_ammessi_titolo"), t("non_ammessi_testo"), t("non_ammessi_si")))) return;
  ST._iscrivo = true;
  // (utente 2026-12-02) la tendina mostra SUBITO la scelta, in corso finché il motore non conferma
  const sp = pul && $("span", pul), primaV = pul && pul.dataset.v, primaT = sp && sp.textContent;
  if (pul) { pul.dataset.v = esito; if (sp) sp.textContent = t("pill_" + esito); pul.classList.add("in-corso"); }
  const indietro = () => { if (pul) { pul.dataset.v = primaV; if (sp) sp.textContent = primaT; pul.classList.remove("in-corso"); } };
  try {
    try { await chiama("iscrizione", { id: rq.id, esito, op: nuovoOp() }); }
    catch (e) { indietro(); avvisaErrore(e); return; }
    // (debug 2026-12-02) salvata: una rilettura che fallisce NON la rimette com'era (la rifà il controllo)
    try {
      const j = await chiama("leggi", { id: rq.id });
      if (ST.richiesta === rq) {
        aggiornaStatoDa(j.richiesta); ST.eventi = conAttesa(rq.id, j.eventi);
        if ($("#sez-materiali")) morph($("#sez-materiali"), materialiSezioneHTML(leggiModulo()));    // si aprono i materiali
        aggiornaFile();
      }
    } catch (e) { _rileggi = true; }
    aggiornaElenco();
  } finally { ST._iscrivo = false; if (pul) pul.classList.remove("in-corso"); }
}
// la riga dei materiali vuoti: per la direzione non c'è «aggiungi il primo» (non li chiede lei)
function matVuoto() { return t(direzione() ? "dir_mat_vuoto" : "pr_vuoto"); }
// la sezione dei materiali: chiusa (proposta, lista d'attesa) con l'avviso, o i materiali col pulsante per aggiungerli
function materialiSezioneHTML(d) {
  const r = ST.richiesta, aperti = !!(r && r.materiali_aperti);
  const avviso = aperti || (r && r.bloccata) ? "" : `<div class="avviso l-warn" style="margin-bottom:12px"><div class="testo">${esc(t(r && r.iscrizione === "attesa" && r.fase === "attiva" ? "mat_chiusi_attesa" : "mat_chiusi_proposta"))}</div></div>`;
  // (utente 2026-12-03) la DIREZIONE vede i materiali chiesti ma non ne chiede di nuovi: niente «Aggiungi materiale»
  return `${avviso}<div id="materiali">${d.materiali.length ? d.materiali.map(materialeHTML).join("") : aperti ? `<div class="vuoto-riga" id="mat-vuoto">${esc(matVuoto())}</div>` : ""}</div>
    ${aperti && !(r && r.bloccata) && !direzione() ? `<div class="eh-azioni"><button class="pul principale" id="b-materiale">${ic("aggiungi")}<span>${esc(t("pr_bottone"))}</span></button></div>` : ""}`;
}
// (2026-11-30) i PANNELLI dello stand: le superfici delle grafiche con le misure. Le scrive il commerciale o arrivano
// dai documenti letti (segnate "dal documento" finché non si cambiano)
function pannelloHTML(p) {
  const id = p.id || "p" + Math.random().toString(36).slice(2, 9), u = p.unita || "cm";
  const doc = p.fonte === "documento";
  return `<div class="eh-pannello${doc ? " letto" : ""}" data-pann="${esc(id)}" data-fonte="${doc ? "documento" : ""}" data-file="${esc(p.file || "")}">
    <label class="eh-campo"><span class="et">${esc(t("pannello_nome"))}</span><span class="campo"><input data-p="nome" maxlength="80" value="${esc(p.nome || "")}"></span></label>
    <label class="eh-campo"><span class="et">${esc(t("pannello_larghezza"))}</span><span class="campo"><input data-p="larghezza" maxlength="12" inputmode="decimal" value="${esc(p.larghezza || "")}"></span></label>
    <label class="eh-campo"><span class="et">${esc(t("pannello_altezza"))}</span><span class="campo"><input data-p="altezza" maxlength="12" inputmode="decimal" value="${esc(p.altezza || "")}"></span></label>
    <label class="eh-campo"><span class="et">${esc(t("pannello_unita"))}</span><button class="tendina" data-campo="pu-${esc(id)}" data-pu="1" data-v="${esc(u)}"><span class="va">${esc(u)}</span>${ic("giu")}</button></label>
    <label class="eh-campo"><span class="et">${esc(t("pannello_quantita"))}</span><span class="campo"><input data-p="quantita" maxlength="4" inputmode="numeric" value="${esc(p.quantita || "1")}"></span></label>
    <button class="pul medio eh-togli-pann" data-togli-pannello="${esc(id)}" title="${esc(t("pannello_togli"))}">${ic("cestino")}</button>
    ${doc ? `<span class="eh-dal-doc" title="${esc(p.file || "")}">${ic("letto")}${esc(t("pannello_dal_doc", { file: p.file || "" }))}</span>` : ""}</div>`;
}
function pannelliHTML(lista) {
  return (lista || []).length ? lista.map(pannelloHTML).join("") : `<div class="quieto" id="pann-vuoto">${esc(t("pannelli_vuoti"))}</div>`;
}

/* ---------------------------------------------------------------------------------------- cosa è successo */
// la frase di un evento (cronologia e campanella); `materiali` = quelli della sua fiera, per i nomi
const ETICHETTA_CAMPO = { "fiera.nome": "c_nome", "fiera.edizione": "c_edizione", "fiera.citta": "c_citta", "fiera.paese": "c_paese", "fiera.inizio": "c_inizio",
  "fiera.fine": "c_fine", "fiera.padiglione": "c_padiglione", "fiera.stand": "c_stand", "fiera.sito": "c_sito", "allestitore.azienda": "c_azienda",
  "allestitore.referente": "c_referente", "allestitore.email": "c_email", "allestitore.telefono": "c_telefono", "stand.misure": "k_stand", "stand.pannelli": "k_stand",
  "grafiche.lingue": "c_lingue", "grafiche.macchine": "c_macchine", note: "c_note" };
// (2026-12-01) i dati cambiati campo per campo (`dettaglio` dal motore); gli eventi di prima solo con le parti
function cosaAggiornata(e) {
  let det = null;
  try { det = e.dettaglio ? JSON.parse(e.dettaglio) : null; } catch (err) { det = null; }
  if (Array.isArray(det) && det.length) return [...new Set(det.map((x) => x.k === "mat+" ? "+ " + t("tipo_" + x.tipo) : x.k === "mat-" ? "− " + t("tipo_" + x.tipo)
    : x.k === "mat~" ? t("tipo_" + x.tipo) : t(ETICHETTA_CAMPO[x.k] || "k_fiera")))].join(", ");
  return String(e.testo || "").split(", ").map((k) => t("k_" + k)).join(", ");
}
function cosaEvento(e, materiali) {
  const marketing = e.chi === "marketing" || e.chi === "Marketing";
  const nomeMat = (id) => { const m = (materiali || []).find((x) => x.id === id); return m ? t("tipo_" + m.tipo) : ""; };
  return e.tipo === "creata" ? (marketing ? (e.testo ? t("ev_creata_mkt", { nome: e.testo }) : t("ev_creata_mkt0")) : t("ev_creata")) : e.tipo === "aggiornata" ? t("ev_aggiornata", { cosa: cosaAggiornata(e) })
      : e.tipo === "file" ? t("ev_file", { nome: e.file_nome }) : e.tipo === "file_tolto" ? t("ev_file_tolto", { nome: e.testo }) : e.tipo === "stato" ? t("ev_stato", { stato: t("stato_" + e.testo) })
      : e.tipo === "versione" ? t("ev_versione", { n: e.versione, mat: nomeMat(e.materiale) }) + (e.testo ? `\n${e.testo}` : "")
      : e.tipo === "revisione" ? t(e.esito === "approvata" ? "ev_rev_ok" : "ev_rev_mod", { n: e.versione, mat: nomeMat(e.materiale) }) + (e.testo ? `\n${e.testo}` : "")
      : e.tipo === "partecipa" ? t("ev_partecipa") : e.tipo === "uscita" ? t("ev_uscita")
      // (2026-12-02) deciso dalla DIREZIONE (non dal marketing): i testi senza "dal marketing" (_x)
      : e.tipo === "approvazione" ? t(e.esito === "approvata" && e.materiale === "attesa" ? "ev_appr_attesa"
        : "ev_appr_" + (e.esito || "approvata") + (e.esito !== "proposta" && e.chi !== "marketing" && e.chi !== "Marketing" ? "_x" : "")) + (e.testo ? `\n${t("motivo", { testo: e.testo })}` : "")
      // (2026-11-30) iscrizione e materiali
      : e.tipo === "responsabile" ? (e.testo ? t("ev_responsabile", { nome: e.testo }) : t(e.chi !== "marketing" && e.chi !== "Marketing" ? "ev_resp_tolto_x" : "ev_resp_tolto"))   // (2026-12-02) tolto    // (2026-12-01) assegnata dal marketing
      : e.tipo === "iscrizione" ? t("ev_iscrizione_" + (e.esito || "iscritta"))
      : e.tipo === "info" ? t("ev_info", { mat: nomeMat(e.materiale) }) + (e.testo ? `\n${e.testo}` : "")
      : e.tipo === "risposta_info" ? t("ev_risposta_info", { mat: nomeMat(e.materiale) }) + (e.testo ? `\n${e.testo}` : "")
      : e.tipo === "lavorazione" ? t("ev_lavorazione", { mat: nomeMat(e.materiale) }) : e.tipo === "pronto" ? t("ev_pronto", { mat: nomeMat(e.materiale) })
      : e.tipo === "stato_materiale" ? t("ev_stato_mat", { mat: nomeMat(e.materiale), stato: nomeStatoMat(e.esito) })
      : e.tipo === "riaperto" ? t("ev_stato_mat", { mat: nomeMat(e.materiale), stato: nomeStatoMat("inviata") })
      : e.testo;
}

/* ---------------------------------------------------------------------------------------- la campanella */
// (utente 2026-12-01) le novità di TUTTE le sue fiere in un posto: chi ha fatto cosa, dove e quando; le nuove col
// pallino. Clic = si apre la fiera. "Segna tutte come lette" = come aprirle tutte.
let _campanella = false, _cacheCamp = null;
function vociCampanella() {
  // (debug 2026-12-02) VELOCITÀ: si rifaceva a ogni tasto premuto (tutti gli eventi di tutte le fiere, ordinati, e
  // visti() letto per ogni fiera); ora una volta sola finché non cambiano dati o "visti" (al massimo 1 s)
  let vs = ""; try { vs = localStorage.getItem(VISTI_LS) || ""; } catch (e) { vs = ""; }
  const c = _cacheCamp;
  if (c && c.io === ST.io && c.det === ST.dettagli && c.vs === vs && c.l === LINGUA && Date.now() - c.t < 1000) return c.out;
  let v = null; try { v = JSON.parse(vs || "null"); } catch (e) { v = null; }
  const out = [];
  ((ST.io && ST.io.richieste) || []).forEach((r) => {
    const d = (ST.dettagli || {})[r.id]; if (!d) return;
    const da = daQuando(v, r.id), materiali = (d.richiesta.dati || {}).materiali || [];
    (d.eventi || []).filter(daMarketing).forEach((e) => out.push({ e, r, nuova: String(e.quando) > da, cosa: cosaEvento(e, materiali) }));
  });
  const fatto = out.sort((a, b) => String(b.e.quando).localeCompare(String(a.e.quando))).slice(0, 80);
  _cacheCamp = { io: ST.io, det: ST.dettagli, vs, l: LINGUA, t: Date.now(), out: fatto };
  return fatto;
}
function campanellaHTML() {
  const n = vociCampanella().filter((v) => v.nuova).length;
  return `<button class="pul medio eh-campanella${_campanella ? " aperta" : ""}" id="b-campanella" data-tip="${esc(t(direzione() ? "mk_camp_tip" : "camp_tip"))}" aria-label="${esc(t(direzione() ? "mk_camp_tip" : "camp_tip"))}">${ic("campanella")}${n ? `<span class="eh-num-camp">${n > 99 ? "99+" : n}</span>` : ""}</button>`;
}
function disegnaCampanella() {
  let p = $("#campanella");
  if (!_campanella) { if (p) p.hidden = true; return; }
  if (!p) { p = document.createElement("div"); p.id = "campanella"; p.className = "eh-pop"; $("#palco").appendChild(p); }
  p.hidden = false;
  const voci = vociCampanella(), nuove = voci.filter((v) => v.nuova).length;
  const quando = (q) => { const d = new Date(q), o = new Date(), ie = new Date(); ie.setDate(o.getDate() - 1);
    const ora = d.toLocaleTimeString(LINGUA, { hour: "2-digit", minute: "2-digit" });
    return d.toDateString() === o.toDateString() ? `${t("oggi")} ${ora}` : d.toDateString() === ie.toDateString() ? `${t("ieri")} ${ora}` : `${data(q)} ${ora}`; };
  morph(p, `<div class="eh-pop-testa"><b>${esc(t(direzione() ? "mk_camp_titolo" : "camp_titolo"))}</b>${nuove ? sigla({ l: "ko", t: t("camp_nuove", { n: nuove }) }) : ""}
      ${nuove ? `<button class="pul medio" id="b-tutte-lette">${ic("ok")}<span>${esc(t("camp_lette"))}</span></button>` : ""}</div>
    <div class="eh-pop-corpo">${voci.length ? voci.map((v) => {
      return `<button class="eh-notifica${v.nuova ? " nuova" : ""}" data-notifica="${esc(v.r.id)}" data-ev="${esc(v.e.id)}"><span class="punto"></span><span class="t">
        <span class="f">${esc([v.r.fiera, v.r.edizione].filter(Boolean).join(" "))} · <span class="q">${esc(quando(v.e.quando))}</span></span>
        <span class="c"><b>${esc(nomeDi(v.e))}</b> · ${esc(String(v.cosa || "").split("\n")[0])}</span></span></button>`; }).join("")
      : `<div class="vuoto-riga">${esc(t("camp_vuota"))}</div>`}</div>`);
}
function chiudiCampanella() { if (!_campanella) return; _campanella = false; disegnaBarra(); disegnaCampanella(); }
function tutteLette() {
  const v = visti() || {};
  Object.entries(ST.dettagli || {}).forEach(([id, d]) => { const u = ultimoEvento(d.eventi); if (u > (v[id] || "")) v[id] = u; });
  salvaVisti(v); disegnaBarra(); disegnaCampanella(); if (ST.pagina === "elenco") disegnaElenco();
}
async function apriDallaCampanella(id, ev) {
  chiudiCampanella();
  const e = (((ST.dettagli || {})[id] || {}).eventi || []).find((x) => x.id === ev);
  if (!(ST.pagina === "richiesta" && ST.richiesta && ST.richiesta.id === id)) {
    if (ST.pagina === "richiesta") { await tornaElenco(); if (ST.pagina === "richiesta") return; }
    await apriRichiesta(id);
  }
  // (utente 2026-12-01) poi al PUNTO della notifica: il commento, i documenti, il materiale, il campo cambiato
  if (e) setTimeout(() => vaiAllEvento(e), 450);
}
// (debug 2026-12-02) un campo nascosto (input hidden, sezione chiusa) non ha posizione: si scorre al suo riquadro
function visibileDa(el) {
  if (el && el.type !== "hidden" && el.getClientRects().length) return el;
  return (el && el.closest(".eh-mat, .eh-campo, .scheda")) || $("#sez-materiali") || el;
}
function vaiAllEvento(e) {
  const p = $("#p-richiesta"), mat = e.materiale ? $(`.eh-mat[data-mat="${CSS.escape(String(e.materiale))}"]`, p) : null;
  let el = null;
  if (e.tipo === "commento") el = $(`.eh-evento[data-ev="${CSS.escape(e.id)}"]`, p);
  else if (e.tipo === "file") el = e.categoria === "materiale" ? mat : $("#cartelle", p) || $("#documenti", p);
  else if (e.tipo === "versione" || e.tipo === "revisione") el = e.materiale ? $(`[data-versioni="${CSS.escape(String(e.materiale))}"]`, p) : null;
  else if (["stato_materiale", "lavorazione", "pronto", "riaperto", "info", "risposta_info"].includes(e.tipo)) el = mat;
  else if (e.tipo === "aggiornata") {
    let det = []; try { det = JSON.parse(e.dettaglio || "[]"); } catch (err) { det = []; }
    const k = (det[0] || {}).k || "";
    el = k.startsWith("mat") || k === "stand.pannelli" || k === "stand.misure" ? $("#sez-materiali", p) : k === "grafiche.lingue" ? $("#lingue-g", p)
      : k ? $(`[data-f="${CSS.escape(k)}"]`, p) : null;
  } else el = $("#pannello-stato", p);
  el = el || $(`.eh-evento[data-ev="${CSS.escape(e.id)}"]`, p) || $("#pannello-stato", p);
  if (!el) return;
  el = visibileDa(el);
  el.scrollIntoView({ behavior: "smooth", block: "center" });
  const box = el.closest(".eh-campo, .eh-mat, .eh-evento, .scheda") || el;
  box.classList.remove("eh-lampeggia"); void box.offsetWidth; box.classList.add("eh-lampeggia");
}

/* ---------------------------------------------------------------------------------------- versioni consegnate */
// in cronologia (REGOLE 11, come nel pannello): commenti e AZIONI del commerciale e del marketing (richiesta inviata, dati
// aggiornati, documenti e allegati caricati, versioni consegnate, risposte alle versioni). MAI i cambi di stato della
// lavorazione; i file di una consegna stanno già nella voce della versione.
const inCronologia = (e) => e.tipo !== "stato" && !(e.tipo === "file" && e.categoria === "consegna")
  && !(e.tipo === "commento" && String(e.testo || "").trim() === "");
// NOVITÀ dal marketing (utente 2026-11-26): commenti e versioni nuove arrivati dopo l'ultima volta che il commerciale
// ha aperto quella fiera SU QUESTO DISPOSITIVO (localStorage: id fiera -> `quando` dell'ultimo evento visto). Pillola
// rossa nella card "Cronologia e commenti" e sulla carta della fiera; sparisce quando la fiera è stata aperta.
// La prima volta su un dispositivo tutto ciò che c'è già conta come visto (niente pillole su fiere vecchie).
const VISTI_LS = "expohub_visti";
function visti() { try { return JSON.parse(localStorage.getItem(VISTI_LS) || "null"); } catch (e) { return null; } }
function salvaVisti(v) { try { localStorage.setItem(VISTI_LS, JSON.stringify(v)); } catch (e) { /* solo comodità */ } }
// novità = dal marketing o, nelle fiere condivise (2026-11-27), dagli altri commerciali. (utente 2026-12-01: "notifica
// ogni cambiamento") TUTTO quello che fanno gli altri: commenti, documenti, dati, materiali, stati, versioni, risposte...
// (2026-12-02) "è mio?" per id (e.mio dal motore: omonimi, commerciali rinominati); per nome solo gli eventi locali
const mioEvento = (e) => (e.mio !== undefined ? !!e.mio : e.chi === chiSono());
const daMarketing = (e) => !mioEvento(e) && e.tipo !== "creata" && inCronologia(e);
// (debug 2026-12-02) senza gli eventi "locale-" (ora del PC: con l'orologio avanti le novità del marketing risultavano lette)
const ultimoEvento = (eventi) => (eventi || []).reduce((m, e) => (!String(e.id || "").startsWith("locale-") && String(e.quando) > m ? String(e.quando) : m), "");
function inizializzaVisti() {
  const gia = visti();
  // (2026-12-10) la direzione che prima vedeva solo le fiere dove era entrata: la storia delle altre non conta come novità
  if (gia && ruoloDi() === "direzione" && !gia._tutte) salvaVisti(Object.assign(gia, { _da: new Date().toISOString(), _tutte: 1 }));
  if (gia) return;
  const v = ruoloDi() === "direzione" ? { _tutte: 1 } : {};
  Object.entries(ST.dettagli || {}).forEach(([id, d]) => { v[id] = ultimoEvento(d.eventi); });
  v._da = Object.values(v).reduce((a, b) => (typeof b === "string" && b > a ? b : a), "");
  salvaVisti(v);
}
// (2026-12-10) marketing e direzione non ricevono i dettagli delle archiviate: una che torna attiva non deve portare tutta la sua storia
// come novità, solo quello successo dopo la prima volta su questo dispositivo
const daQuando = (v, id) => (v || {})[id] || (direzione() && (v || {})._da) || "";
function novitaDi(id, eventi, dopo = null) {
  const da = dopo !== null ? dopo : daQuando(visti(), id);
  return (eventi || []).filter((e) => daMarketing(e) && String(e.quando) > da);
}
function segnaVisto(id, eventi) { const v = visti() || {}; const u = ultimoEvento(eventi); if (u > (v[id] || "")) { v[id] = u; salvaVisti(v); } }
// (utente 2026-11-27, come nel pannello del marketing) con la fiera aperta le novità si danno per LETTE dopo 3 s:
// via la pillola "Nuovi commenti" e l'evidenza rossa nella cronologia, anche per quelle arrivate con la fiera aperta.
// Il conto parte una volta sola per fiera: le riletture ogni 2 s non lo fanno ripartire.
let _letta = null;
function programmaLetta(id) {
  if (_letta && _letta.id === id) return;
  if (_letta) clearTimeout(_letta.t);
  _letta = { id, t: setTimeout(() => {
    _letta = null;
    if (ST.pagina !== "richiesta" || !ST.richiesta || ST.richiesta.id !== id) return;
    ST.vistoPrima = ultimoEvento(ST.eventi);
    segnaVisto(id, ST.eventi);
    aggiornaLato();
  }, 3000) };
}
function pillolaNovita(nuovi) {
  if (!nuovi.length) return "";
  const soloCommenti = nuovi.every((e) => e.tipo === "commento");
  return sigla({ l: "ko", t: t(soloCommenti ? "nuovi_commenti" : "novita_n", { n: nuovi.length }) });
}
// sulla carta dell'elenco: solo un pallino rosso col numero, per non tagliare il nome della fiera
function pallinoNovita(nuovi) {
  return nuovi.length ? `<span class="eh-pallino" title="${esc(pillolaTesto(nuovi))}">${nuovi.length}</span>` : "";
}
function pillolaTesto(nuovi) { return t(nuovi.every((e) => e.tipo === "commento") ? "nuovi_commenti" : "novita_n", { n: nuovi.length }); }
// le versioni che il marketing ha consegnato per un materiale (dalla cronologia), con la risposta del commerciale
function versioniDi(materiale) {
  return ST.eventi.filter((e) => e.tipo === "versione" && e.materiale === materiale).map((e) => {
    const n = Number(e.versione);
    const r = ST.eventi.filter((x) => x.tipo === "revisione" && x.materiale === materiale && Number(x.versione) === n).pop();
    return { n, quando: e.quando, nota: e.testo, esito: r ? r.esito : "", risposta: r || null,
      files: ST.eventi.filter((x) => x.tipo === "file" && x.categoria === "consegna" && x.materiale === materiale && Number(x.versione) === n) };
  }).sort((a, b) => b.n - a.n);
}
// (utente 2026-12-02) "Apri" su un file consegnato: la copia SUL SERVER (Grafiche consegnate), col link expohub:// come
// le cartelle (VPN e file per aprire le cartelle ci sono sempre); senza cartella sul server, Drive
function apriConsegna(f) {
  const r = ST.richiesta || {};
  if (r.server && !f.su_drive) {                         // (2026-12-10) su_drive: consegnata da un collega, non ancora copiata sul server
    const p = r.server + "\\" + (f.server || "Grafiche consegnate\\" + f.file_nome);
    return `<a class="eh-apri" href="${esc(linkCartella(p))}" data-tip="${esc(t("ver_apri_tip"))}"><span>${esc(t("ver_apri"))}</span>${ic("avanti")}</a>`;
  }
  return `<a class="eh-apri" href="${esc(f.link)}" target="_blank" rel="noopener"><span>${esc(t("ver_apri"))}</span>${ic("avanti")}</a>`;
}
function versioniHTML(materiale) {
  const ver = versioniDi(materiale), corso = consegnaInCorsoHTML(materiale);
  if (!ver.length && !corso) return "";
  const ultima = ver.length ? ver[0].n : 0;
  return `<div class="eh-consegne-testa"><span class="tessera piccola l-acc">${ic("documento")}</span><b>${esc(t("ver_titolo"))}</b></div>` + corso + ver.map((v) => {
    const pill = v.esito === "approvata" ? sigla({ l: "ok", t: t("ver_approvata") }) : v.esito === "modifiche" ? sigla({ l: "warn", t: t("ver_mod_chieste") })
      : v.n === ultima ? sigla({ l: "acc", t: t("ver_da_rivedere") }) : sigla({ l: "mu", t: t("ver_superata") });
    const files = v.files.map((f) => `<div class="eh-file-riga"><span class="eh-ic-file">${ic("file")}</span><span class="nome">${esc(f.file_nome)}</span><span class="peso">${esc(peso(f.dimensione))}</span>
      ${apriConsegna(f)}</div>`).join("");
    const azioni = v.n === ultima && !v.esito && !marketing() ? `<div class="eh-azioni" style="justify-content:flex-end">
      <button class="pul medio" data-modifiche="${esc(materiale)}" data-ver="${v.n}">${ic("commento")}<span>${esc(t("ver_modifiche"))}</span></button>
      <button class="pul principale medio" data-approva="${esc(materiale)}" data-ver="${v.n}">${ic("ok")}<span>${esc(t("ver_approva"))}</span></button></div>` : "";
    return `<div class="eh-versione"><div class="eh-versione-testa"><b>${esc(t("ver_versione", { n: v.n }))}</b><span class="c-tenue">${esc(data(v.quando, true))}</span>${pill}</div>
      ${v.nota ? `<div class="eh-versione-nota">${esc(v.nota)}</div>` : ""}<div class="eh-file">${files}</div>
      ${v.risposta && v.risposta.testo ? `<div class="eh-versione-nota" style="margin-top:8px"><b>${esc(v.risposta.chi)}</b> · ${esc(v.risposta.testo)}</div>` : ""}${azioni}</div>`;
  }).join("");
}
async function rispondiVersione(materiale, versione, esito) {
  let testo = "";
  if (esito === "modifiche") {
    annullaTradotto();
    const p = dialogo({ tipo: "domanda", titolo: t("ver_mod_titolo"), testo: t("ver_mod_testo"), campo: "", si: t("ver_mod_invia") });
    const r = await p;
    if (r === null || r === false || !String(r).trim()) return;
    testo = String(r).trim();
  } else if (!(await domanda(t("ver_ok_titolo", { n: versione }), t("ver_ok_testo"), t("ver_ok_si")))) return;
  // revisione 2026-11-27: la fiera si fissa PRIMA (uscendo nel frattempo, ST.richiesta era null), una risposta alla volta
  // (doppio clic), e "già risposto" non è un errore (la prima era arrivata)
  const rq = ST.richiesta, id = rq && rq.id, chiave = id + "|" + materiale + "|" + versione;
  if (!id || (ST.rispondo || (ST.rispondo = new Set())).has(chiave)) return;
  ST.rispondo.add(chiave);
  // (utente 2026-12-02) SUBITO sullo schermo: la versione risulta approvata / con modifiche chieste, i pulsanti spariscono
  const locale = { id: "locale-" + Date.now(), richiesta: id, tipo: "revisione", materiale, versione, esito, testo, chi: chiSono(), quando: new Date().toISOString() };
  ST.inAttesa.push(locale);
  ST.eventi = ST.eventi.concat([locale]);
  aggiornaFile();
  try {
    try { await chiama("rispondi", { id, materiale, versione, esito, testo, op: nuovoOp() }); }
    catch (e) {
      if (e.codice !== "risposta") { ST.inAttesa = ST.inAttesa.filter((x) => x !== locale); if (ST.richiesta === rq) { ST.eventi = ST.eventi.filter((x) => x !== locale); aggiornaFile(); } throw e; }
    }
    try {
      const j = await chiama("leggi", { id });
      if (ST.richiesta === rq) { ST.eventi = conAttesa(id, j.eventi); rq.stato = j.richiesta.stato; rq.aggiornata = j.richiesta.aggiornata; aggiornaFile(); }
    } catch (e) { _rileggi = true; }
    aggiornaElenco();
  } catch (e) { avvisaErrore(e); }
  finally { ST.rispondo.delete(chiave); }
}

/* ------------------------------------------------------------------------------ consegna di una versione (marketing) */
// (utente 2026-12-10) il marketing sceglie i file, controlla l'elenco, scrive una nota (facoltativa) e consegna: i file salgono
// su Drive con l'avanzamento, poi il motore registra la versione e prepara l'email al commerciale. Se qualcosa si ferma, "Riprova"
// continua da dov'era (i file già saliti restano, stesso `op`: mai due versioni).
const consegnaDi = (materiale) => (ST.consegne || []).find((c) => ST.richiesta && c.rid === ST.richiesta.id && c.materiale === materiale);
function consegnaInCorsoHTML(materiale) {
  const c = consegnaDi(materiale);
  if (!c) return "";
  const ko = c.stato === "errore";
  const files = c.voci.map((v) => `<div class="eh-file-riga"><span class="eh-ic-file">${ic("file")}</span><span class="nome">${esc(v.nome)}</span><span class="peso">${esc(peso(v.dimensione))}</span>${
    v.file_id ? sigla({ l: "ok", t: t("doc_caricato") }) : ko ? sigla({ l: "ko", t: t("server_errore") })
      : `<div class="eh-avanzamento" title="${esc(t("doc_caricamento", { p: Math.round(v.p * 100) }))}"><div style="transform:scaleX(${v.p.toFixed(3)})"></div></div>`}</div>`).join("");
  return `<div class="eh-versione"><div class="eh-versione-testa"><b>${esc(t("ver_versione", { n: c.n }))}</b>${sigla(ko ? { l: "ko", t: t("mkt_non_consegnata") } : { l: "acc", t: t("mkt_in_consegna") })}</div>
    ${c.nota ? `<div class="eh-versione-nota">${esc(c.nota)}</div>` : ""}<div class="eh-file">${files}</div>
    ${ko ? `<div class="eh-versione-nota c-ko" style="margin-top:8px">${esc(c.errore)}</div><div class="eh-azioni"><button class="pul medio" data-consegna-via="${esc(materiale)}">${ic("chiudi")}<span>${esc(t("annulla"))}</span></button>
      <button class="pul principale medio" data-consegna-riprova="${esc(materiale)}">${ic("aggiorna")}<span>${esc(t("crm_riprova"))}</span></button></div>` : ""}</div>`;
}
// la finestra prima di consegnare: i file scelti (se ne può togliere uno) e la nota. Restituisce {files, nota} o null.
function finestraConsegna(materiale, scelti, n) {
  const m = leggiModulo().materiali.find((x) => x.id === materiale) || {}, d = $("#dialogo");
  const files = scelti.slice();
  let nota = "";
  nascondiSuggerimento();
  const p = _codaDialoghi.then(() => new Promise((fine) => {
    const disegna = () => {
      d.className = "largo eh-procedura eh-consegna-d";
      d.innerHTML = `<div class="eh-pr-testa"><h3>${esc(t("mkt_consegna_titolo", { n }))}</h3></div>
        <div class="eh-pr-corpo"><div class="eh-tipo-scelto"><span class="tessera l-acc">${ic("t_" + (m.tipo || "altro"))}</span><b>${esc([t("tipo_" + (m.tipo || "altro")), m.descrizione].filter(Boolean).join(" · "))}</b></div>
          <h4>${esc(t("mkt_consegna_file"))}</h4>
          <div class="eh-file">${files.map((f, i) => `<div class="eh-file-riga"><span class="eh-ic-file">${ic("file")}</span><span class="nome">${esc(f.name)}</span><span class="peso">${esc(peso(f.size))}</span>${
            files.length > 1 ? `<button class="eh-togli" data-cons-togli="${i}" aria-label="${esc(t("mat_togli"))}" title="${esc(t("mat_togli"))}">${ic("chiudi")}</button>` : "<span></span>"}</div>`).join("")}</div>
          <h4 class="due">${esc(t("mkt_consegna_nota"))}</h4>
          <span class="campo eh-area grande"><textarea id="cons-nota" maxlength="2000" placeholder="${esc(t("mkt_consegna_nota_es"))}">${esc(nota)}</textarea></span>
          <p class="eh-aiuto">${esc(t("mkt_consegna_email"))}</p></div>
        <div class="d-pulsanti"><button class="pul" data-cons-no>${ic("chiudi")}<span>${esc(t("annulla"))}</span></button>
          <button class="pul principale" data-cons-si>${ic("invia")}<span>${esc(t("mkt_consegna_si", { n }))}</span></button></div>`;
    };
    const chiudi = (r) => { $("#velo").hidden = true; d.className = ""; d.onclick = null; document.removeEventListener("keydown", tasti, true); fine(r); };
    const tasti = (e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); chiudi(null); } };
    document.addEventListener("keydown", tasti, true);
    d.onclick = (e) => {
      nota = ($("#cons-nota", d) || {}).value || "";
      const via = e.target.closest("[data-cons-togli]");
      if (via) { files.splice(+via.dataset.consTogli, 1); disegna(); return; }
      if (e.target.closest("[data-cons-no]")) chiudi(null);
      else if (e.target.closest("[data-cons-si]")) chiudi({ files, nota: nota.trim() });
    };
    disegna();
    _mostraDialogo(d);
    const ta = $("#cons-nota", d); if (ta) ta.focus();
  }));
  _codaDialoghi = p.catch(() => {});
  return p;
}
async function consegnaVersione(materiale, scelti) {
  const rq = ST.richiesta;
  if (!marketing() || !lavorabile() || !scelti.length || consegnaDi(materiale)) return;
  const n = (versioniDi(materiale)[0] || { n: 0 }).n + 1;
  const r = await finestraConsegna(materiale, scelti, n);
  if (!r || ST.richiesta !== rq || consegnaDi(materiale)) return;
  const c = { rid: rq.id, materiale, n, nota: r.nota, op: nuovoOp(), stato: "su", errore: "",
    voci: r.files.map((file) => ({ nome: file.name, dimensione: file.size, file, categoria: "consegna", materiale, p: 0, file_id: "" })) };
  (ST.consegne = ST.consegne || []).push(c);
  await mandaConsegna(c);
}
async function mandaConsegna(c) {
  if (c.lavora) return;                                  // una alla volta (REGOLE 30)
  c.lavora = true; c.stato = "su"; c.errore = ""; aggiornaFile();
  ST.attivi = (ST.attivi || 0) + 1;                      // chiudendo la pagina a metà si chiede
  try {
    for (const v of c.voci) if (!v.file_id) { v.p = 0; v.file_id = (await suDrive(v, c.rid)).id; aggiornaFile(); }
    const j = await chiama("consegna", { id: c.rid, materiale: c.materiale, file_ids: c.voci.map((v) => v.file_id), nota: c.nota, op: c.op });
    avvisoBarra(t("mkt_consegnata", { n: j.versione }));
    try {
      const l = await chiama("leggi", { id: c.rid });
      if (ST.richiesta && ST.richiesta.id === c.rid) { aggiornaStatoDa(l.richiesta); ST.eventi = conAttesa(c.rid, l.eventi); }
    } catch (e) { _rileggi = true; }                     // consegnata: la rilettura la rifà il controllo
    ST.consegne = ST.consegne.filter((x) => x !== c);
    aggiornaElenco();
  } catch (e) { c.stato = "errore"; c.errore = (e && e.message) || t("err_rete"); }
  finally { ST.attivi--; c.lavora = false; aggiornaFile(); }
}
// un allegato del commerciale: si scarica a pezzi dal motore (chi usa la pagina non ha accesso al Drive)
async function scaricaAllegato(evento) {
  const rq = ST.richiesta, e = ST.eventi.find((x) => x.id === evento), s = (ST._scarico = ST._scarico || new Set());
  if (!rq || !e || s.has(evento)) return;
  s.add(evento); aggiornaFile();
  try {
    const pezzi = []; let da = 0, totale = 1;
    while (da < totale) {
      const j = await chiama("scarica", { id: rq.id, evento, da });
      const b = Uint8Array.from(atob(j.dati || ""), (x) => x.charCodeAt(0));
      totale = Number(j.totale) || 0;
      if (!b.length && da < totale) throw new Error(t("err_rete"));
      pezzi.push(b); da += b.length;
      if (totale > da) avvisoBarra(t("mkt_scarico", { p: Math.round(da * 100 / totale) }));
    }
    const a = document.createElement("a"), u = URL.createObjectURL(new Blob(pezzi));
    a.href = u; a.download = e.file_nome; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(u), 60000);
  } catch (err) { avvisaErrore(err); }
  finally { s.delete(evento); aggiornaFile(); }
}

function disegnaRichiesta(d) {
  const nuova = !ST.richiesta.id;
  _superfici = ((d.stand || {}).pannelli || []).map((x) => Object.assign({}, x));        // prima delle schede dei materiali
  const f = d.fiera, a = d.allestitore;
  const lingue = ORDINE_LINGUE.map((l) => `<span class="sigla ${d.grafiche.lingue.includes(l) ? "l-acc scelta" : "spenta"}" data-lingua-g="${l}">${esc(LINGUE[l]._nome)}</span>`).join("");
  setHTML($("#p-richiesta"), `<div class="eh-contenuto">
    <button class="pul medio eh-indietro" id="b-indietro">${ic("indietro")}<span>${esc(t(ST.vista === "mie" ? "indietro" : titoloVista(ST.vista)))}</span></button>
    <div class="intestazione" id="i-richiesta"></div>
    <div class="eh-colonne">
      <div class="colonna">
        <div id="crm-vista" hidden></div>
        <section class="scheda">${testa({ icona: "calendario", titolo: t("sez_fiera") })}
          <div class="corpo"><div id="crm-trovata">${crmStriscia()}</div><div id="persone-fiera" class="eh-persone-fiera"></div><div class="eh-campi">
            ${campo("fiera.nome", t("c_nome"), f.nome, { s: "s4" })}
            ${campo("fiera.edizione", t("c_edizione"), f.edizione, { s: "s2" })}
            ${campo("fiera.citta", t("c_citta"), f.citta, { s: "s3" })}
            ${campo("fiera.paese", t("c_paese"), f.paese, { s: "s3" })}
            ${campo("fiera.inizio", t("c_inizio"), f.inizio, { tipo: "date", s: "s2" })}
            ${campo("fiera.fine", t("c_fine"), f.fine, { tipo: "date", s: "s2", min: f.inizio })}
            ${campo("fiera.padiglione", t("c_padiglione"), f.padiglione, { s: "s1" })}
            ${campo("fiera.stand", t("c_stand"), f.stand, { s: "s1" })}
            ${campo("fiera.sito", t("c_sito"), f.sito, { s: "s6", tipo: "url" })}
            ${campo("grafiche.macchine", t("c_macchine"), d.grafiche.macchine, { s: "s6", area: true })}
          </div></div></section>

        <section class="scheda">${testa({ icona: "documento", titolo: t("sez_documenti") })}
          <div class="corpo">
            <div id="cartelle">${cartelleHTML()}</div>
            <div id="lettura">${letturaHTML()}</div>
            <div id="documenti">${documentiHTML()}</div>
            <div class="eh-campi" style="margin-top:16px">
              <div class="eh-sotto-titolo">${esc(t("sez_allestitore"))}</div>
              ${campo("allestitore.azienda", t("c_azienda"), a.azienda, { s: "s3" })}
              ${campo("allestitore.referente", t("c_referente"), a.referente, { s: "s3" })}
              ${campo("allestitore.email", t("c_email"), a.email, { s: "s3", tipo: "email" })}
              ${campo("allestitore.telefono", t("c_telefono"), a.telefono, { s: "s3", tipo: "tel" })}
            </div>
            <!-- (utente 2026-12-01) misure e superfici dello stand NON si scrivono più qui: le superfici stanno nella
                 "Grafica dello stand" (procedura a passi); qui restano nascoste, per salvarle uguali -->
            <input type="hidden" data-f="stand.misure" value="${esc(d.stand.misure || "")}">
            <input type="hidden" id="pannelli-dati" value="${esc(JSON.stringify(d.stand.pannelli || []))}">
          </div></section>

        <section class="scheda">${testa({ icona: "materiale", titolo: t("sez_materiali") })}
          <div class="corpo" id="sez-materiali">${materialiSezioneHTML(d)}</div></section>

        <!-- (utente 2026-12-01) niente più sezione "Grafiche e note": lingue e note stanno in ogni materiale, le macchine
             esposte nella scheda della fiera. Le lingue e le note di prima restano qui, nascoste, e si salvano uguali -->
        <input type="hidden" data-f="note" value="${esc(d.note || "")}">
        <input type="hidden" id="lingue-dati" value="${esc((d.grafiche.lingue || []).join(","))}">
      </div>

      <div class="colonna">
        <section class="scheda eh-stato" id="pannello-stato"></section>
        <section class="scheda" id="pannello-cronologia"></section>
      </div>
    </div></div>`);
  if (!nuova) $("#p-richiesta")._html = null;     // il modulo resta: le parti vive si aggiornano a parte
  segnaLetti();
  aggiornaLato();
  crmMostraVista();
}

function leggiModulo() {
  const p = $("#p-richiesta"), d = vuota();
  d.grafiche.lingue = [];
  $$("[data-f]", p).forEach((el) => { const [a, b] = el.dataset.f.split("."); if (b) d[a][b] = el.value.trim(); else d[a] = el.value.trim(); });
  const lingueDi = (v) => String(v || "").split(",").map((x) => x.trim()).filter(Boolean);
  d.materiali = $$(".eh-mat", p).map((m) => {
    const o = { id: m.dataset.mat };
    $$("[data-m]", m).forEach((el) => { o[el.dataset.m] = el.dataset.v !== undefined ? el.dataset.v : el.value.trim(); });
    return o;
  });
  // (2026-12-01) le lingue: quelle di ogni materiale; quelle della fiera = tutte insieme (o quelle di prima, se nessun
  // materiale ne ha: le leggono il pannello e il progetto in Claude)
  d.materiali.forEach((m) => { m.lingue = lingueDi(m.lingue); });
  const tutte = [...new Set(d.materiali.flatMap((m) => m.lingue))];
  d.grafiche.lingue = tutte.length ? ORDINE_LINGUE.filter((l) => tutte.includes(l)) : lingueDi(($("#lingue-dati", p) || {}).value);
  // le superfici dello stand (2026-11-30, dal 2026-12-01 scritte nella procedura della grafica dello stand)
  d.stand.pannelli = leggiSuperfici();
  // (utente 2026-12-02) quali campi ha compilato l'IA (non quelli presi dal CRM): si salvano, segno IA ovunque
  d.ia = {};
  Object.entries(ST.letti || {}).forEach(([k, v]) => { if (v !== DAL_CRM) d.ia[k] = v || ""; });
  return d;
}

/* ---------------------------------------------------------------------------------------- CRM */
// (utente 2026-11-30) Il commerciale scrive la fiera e il motore la cerca nel CRM LASIT (Dynamics 365). Se è SICURAMENTE
// quella (nome, date, città: crmSicura_ nel motore) si collega da sola e i campi VUOTI si compilano coi dati del CRM
// (segnati come quelli letti dai documenti); se no la striscia propone le fiere simili da scegliere, o "Non è nel CRM".
// Nel CRM non si scrive niente. L'interruttore "Expo Hub | CRM" accanto al titolo mostra la pagina della fiera nel CRM.
const DAL_CRM = "\u0001crm";                // in ST.letti: il campo l'ha compilato il CRM (non un documento)
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// il pulsante che apre l'elenco del CRM: la tendina del kit accetta la scelta solo con un data-campo
const SCEGLI_CRM = 'data-crm-scegli data-campo="crm-scegli"';
function crmStriscia() {
  const C = ST.crm, r = ST.richiesta;
  if (!C || !r || C.stato === "spento") return "";
  const ferma = r.approvazione === "bocciata";         // una bocciata non si modifica: niente pulsanti
  const bott = (et, attr, principale) => ferma ? "" : `<button class="pul medio${principale ? " principale" : ""}" ${attr}>${ic(et[1])}<span>${esc(t(et[0]))}</span></button>`;
  const riga = (l, icona, testo, azioni = "") => `<div class="eh-crm-riga l-${l}">${ic(icona)}<span class="testo">${testo}</span>${azioni}</div>`;
  if (GUID.test(C.collegata)) {
    const nome = C.nome || (C.pagine[C.collegata] || {}).nome || "";
    return riga("ok", "ok", `${esc(t("crm_trovata", { nome: nome || "…" }))}${C.dett ? ` <span class="c-tenue">· ${esc(C.dett)}</span>` : ""}`
      + (C.compilati ? `<br><span class="c-tenue">${esc(t("crm_compilati", { n: C.compilati }))}</span>` : ""), bott(["crm_cambia", "cerca"], SCEGLI_CRM));
  }
  if (C.collegata === "nessuna") return riga("mu", "info", esc(t("crm_nessuna_testo")), bott(["crm_cerca", "cerca"], SCEGLI_CRM));
  if (C.stato === "cerca") return riga("acc", "cerca", esc(t("crm_cerco")));
  if (C.stato === "errore") return riga("warn", "avviso", esc(t("crm_errore")), bott(["crm_riprova", "aggiorna"], "data-crm-riprova"));
  if (!C.candidati) return "";
  if (C.candidati.length) return riga("acc", "cerca", esc(t("crm_simili")), bott(["crm_scegli", "cerca"], SCEGLI_CRM, true));
  return riga("mu", "info", esc(t("crm_non_trovata")), bott(["crm_nessuna", "chiudi"], 'data-crm-metti="nessuna"'));
}
function crmDisegna() { if ($("#crm-trovata")) morph($("#crm-trovata"), crmStriscia()); if (ST.vistaDett === "crm") crmMostraVista(); }
// all'apertura: collegata -> il nome (in sottofondo); non collegata e non bocciata -> si cerca subito
function crmAvvio() {
  const C = ST.crm, r = ST.richiesta;
  if (!C || !r) return;
  if (GUID.test(C.collegata)) crmPagina(C.collegata);
  else if (!C.collegata && r.approvazione !== "bocciata") crmCerca();
  crmMostraVista();
}
// la ricerca coi campi del modulo (nome, edizione, primo giorno, città); di nuovo solo se sono cambiati
async function crmCerca(forza = false) {
  const C = ST.crm, rq = ST.richiesta;
  if (!C || !rq || ST.pagina !== "richiesta" || C.stato === "spento") return;
  const f = leggiModulo().fiera, fiera = { nome: f.nome, edizione: f.edizione, inizio: f.inizio, citta: f.citta };
  const chiave = JSON.stringify(fiera);
  if (String(f.nome || "").trim().length < 2 || (!forza && chiave === C.chiave)) return;
  C.chiave = chiave; C.stato = "cerca"; crmDisegna();
  try {
    const j = await chiama("crm_cerca", { fiera });
    if (ST.crm !== C || C.chiave !== chiave) return;            // altra fiera aperta, o un'altra ricerca dopo
    C.stato = ""; C.candidati = j.candidati || [];
    if (j.sicura && !C.collegata) { crmCollega(j.sicura); return; }
  } catch (e) {
    if (ST.crm !== C) return;
    C.stato = e.codice === "crm_spento" ? "spento" : "errore";
  }
  crmDisegna();
}
// collega la fiera del CRM (`c` = {id, nome, dett, campi} o "nessuna"): compila i campi vuoti; per una fiera già
// inviata lo salva subito (crm_collega), per una nuova parte con "Invia"
async function crmCollega(c) {
  const C = ST.crm, rq = ST.richiesta;
  if (!C || !rq || !c) return;                         // (debug 2026-12-02) scelta non più nell'elenco
  const id = c === "nessuna" ? "nessuna" : c.id;
  const prima = { collegata: C.collegata, nome: C.nome, dett: C.dett };
  C.collegata = id; C.nome = c.nome || ""; C.dett = c.dett || ""; C.compilati = c.campi ? crmCompila(c.campi) : 0;
  if (GUID.test(id)) crmPagina(id);
  crmDisegna(); aggiornaLato();
  if (rq.id) {
    try { await chiama("crm_collega", { id: rq.id, crm: id }); rq.crm = id; }
    catch (e) {
      if (ST.crm === C) { Object.assign(C, prima); crmDisegna(); aggiornaLato(); }    // (debug 2026-12-02) torna com'era
      if (ST.richiesta === rq) avvisaErrore(e);
    }
  }
}
// i campi VUOTI del modulo coi dati del CRM (il paese messo di partenza, quello del commerciale, si sostituisce)
function crmCompila(campi) {
  const p = $("#p-richiesta"), paeseDi = (ST.io && ST.io.commerciale && ST.io.commerciale.paese) || "";
  let n = 0;
  Object.entries(campi || {}).forEach(([k, v]) => {
    const el = $(`[data-f="${k}"]`, p);
    if (!el || !v) return;
    const attuale = el.value.trim();
    const diPartenza = !ST.richiesta.id && k === "fiera.paese" && attuale === paeseDi && ST.letti[k] === undefined;
    if (attuale && !diPartenza) return;
    // il CRM scrive i paesi in inglese: "Italia" di partenza e "Italy" del CRM sono lo stesso paese, resta "Italia"
    if (diPartenza && attuale.slice(0, 3).toLowerCase() === String(v).slice(0, 3).toLowerCase()) return;
    el.value = v; ST.letti[k] = DAL_CRM; n++;
    const l = el.closest("[data-fc]"); if (l) l.classList.remove("manca");
    if (k === "fiera.inizio") { const fi = $('[data-f="fiera.fine"]', p); if (fi) fi.min = v; }
  });
  segnaLetti();
  return n;
}
// la pagina della fiera nel CRM, riletta OGNI volta che si apre la fiera o la vista CRM (utente 2026-11-30: i
// commerciali completano la Summary nel tempo, es. il costo dopo una settimana). Mentre rilegge resta quella di prima
// (niente "Lettura…" che lampeggia); un errore nella rilettura non toglie i dati già mostrati.
async function crmPagina(id) {
  const C = ST.crm;
  if (!C) return;
  const prima = C.pagine[id] && C.pagine[id].stato === "ok" ? C.pagine[id] : null;
  if (!prima) { C.pagine[id] = { stato: "lettura" }; crmDisegna(); }
  try { const j = await chiama("crm_fiera", { crm: id }); C.pagine[id] = j.fiera ? Object.assign({ stato: "ok" }, j.fiera) : { stato: "sparita" }; }
  catch (e) { if (!prima) C.pagine[id] = { stato: e.codice === "crm_spento" ? "spento" : "errore" }; }
  if (ST.crm === C) crmDisegna();
}
// la vista CRM al posto del modulo (il modulo resta sotto, nascosto: niente si perde)
function crmMostraVista() {
  const v = $("#crm-vista"), col = $("#p-richiesta .eh-colonne > .colonna:first-child");
  if (!v || !col) return;
  const crm = ST.vistaDett === "crm";
  col.classList.toggle("eh-vista-crm", crm); v.hidden = !crm;
  if (crm) morph(v, crmVistaHTML());
}
function crmVistaHTML() {
  const C = ST.crm || {}, P = GUID.test(C.collegata) ? C.pagine[C.collegata] : null;
  const titolo = (P && P.nome) || leggiModulo().fiera.nome || t("titolo_nuova");
  const apri = P && P.stato === "ok" && /^https:\/\//i.test(String(P.link || "")) ? `<a class="pul principale medio" href="${esc(P.link)}" target="_blank" rel="noopener">${ic("link")}<span>${esc(t("crm_apri"))}</span></a>` : "";
  const scheda = (corpo) => `<section class="scheda">${testa({ icona: "fiera", titolo, destra: apri })}<div class="corpo">${corpo}</div></section>`;
  if (!P) return scheda(`<div class="quieto">${esc(C.collegata === "nessuna" ? t("crm_nessuna_testo") : t("crm_scollegata"))}</div>${crmStriscia()}`);
  if (P.stato === "lettura") return scheda(`<div class="quieto">${esc(t("crm_lettura"))}</div>`);
  if (P.stato !== "ok") return scheda(`<div class="eh-crm-riga l-warn">${ic("avviso")}<span class="testo">${esc(t("crm_errore"))}</span>
    <button class="pul medio" data-crm-ricarica="${esc(C.collegata)}">${ic("aggiorna")}<span>${esc(t("crm_riprova"))}</span></button></div>`);
  // (debug 2026-12-02) solo link http(s): un "javascript:" scritto nel CRM non diventa cliccabile
  const val = ([, v, tp]) => tp === "data" ? esc(data(v)) : tp === "link" && /^https?:\/\//i.test(String(v)) ? `<a href="${esc(v)}" target="_blank" rel="noopener">${esc(v)}</a>` : esc(v);
  const dl = (s) => `<dl class="eh-crm-dl">${s.righe.map((x) => `<dt>${esc(x[0])}</dt><dd>${val(x)}</dd>`).join("")}</dl>`;
  const [prima, ...altre] = P.sezioni || [];
  return scheda(`${prima ? `<div class="eh-sotto-titolo">${esc(prima.titolo)}</div>${dl(prima)}` : ""}<div class="quieto" style="margin-top:12px">${esc(t("crm_nota"))}</div>`)
    + altre.map((s) => `<section class="scheda">${testa({ icona: "info", titolo: s.titolo })}<div class="corpo">${dl(s)}</div></section>`).join("")
    + ((P.vuote || []).length ? `<div class="quieto eh-crm-vuote">${esc(t("crm_vuote", { sezioni: P.vuote.join(", ") }))}</div>` : "");
}
function crmScegli(b) {
  const C = ST.crm;
  if (!C) return;
  const apriElenco = () => {
    const scelte = (C.candidati || []).map((c) => [c.id, c.nome + (c.dett ? " · " + c.dett : ""), c.id === C.collegata])
      .concat([["nessuna", t("crm_nessuna"), C.collegata === "nessuna"]]);
    apriTendina(b, { scelte }, (v) => {
      if (v === C.collegata) return;
      crmCollega(v === "nessuna" ? "nessuna" : (C.candidati || []).find((c) => c.id === v));
    });
  };
  if (C.candidati) { apriElenco(); return; }
  // i candidati non ci sono ancora (fiera già collegata, aperta adesso): prima la ricerca
  crmCerca(true).then(() => { if (ST.crm === C && C.candidati) apriElenco(); });
}

/* ---------------------------------------------------------------------------------------- file */
// LE CARTELLE DELLA FIERA SUL SERVER (utente 2026-11-30): nella sezione dei documenti dell'allestitore si vedono le
// cartelle, non i file; il clic apre la cartella in Esplora file e i documenti si mettono lì. Un sito non può aprire una
// cartella del PC o del server: lo fa Windows col link expohub:// (percorso codificato come in un URL), che impara una
// volta sola col file apri-cartelle-expohub.reg (pubblicato con la pagina). (2026-12-01) Il .reg NON usa più PowerShell
// (Defender lo bloccava come "Trojan:PowerShell/Powdow"): avvia wscript con lo script apri-cartella.js che sta sul
// server in FIERE\_Expo Hub (cartella nascosta) e apre solo cartelle sotto FIERE. Gli stessi nomi in archivio.py.
// (utente 2026-12-02) nomi GENERICI (non solo stand): 4 = "Layout e specifiche" (layout, misure e specifiche di ogni
// materiale, li mette il commerciale), 5 = "Grafiche consegnate" (SOLO le consegne del marketing: non ci si trascina)
const CARTELLE = ["Proposte allestitori", "Contratto allestitore", "Contratto fiera", "Pass allestitore", "Layout e specifiche",
  "Grafiche consegnate", "Documenti generali"];
const CARTELLA_CONSEGNE = 5;
function linkCartella(percorso) {
  return "expohub://apri/?p=" + encodeURIComponent(percorso) + "&l=" + LINGUA;    // la lingua: per il messaggio "accendi la VPN"
}
// (2026-11-30) le cartelle sono anche il posto dove TRASCINARE i documenti: il file va in quella cartella sul server
// (servizio dei file sul server LASIT, raggiunto via VPN: EXPO.servizio_file) e intanto si legge per compilare i campi
// vuoti. In una richiesta nuova si legge subito e va sul server dopo l'invio. Clic = apri la cartella (se c'è già).
function cartelleHTML() {
  const r = ST.richiesta;
  if (!r) return "";
  const spenta = r.approvazione === "bocciata";
  const tessere = CARTELLE.map((n, i) => {
    // (utente 2026-12-02) le due in cima hanno sotto una riga che dice cosa ci va
    const sotto = i === 4 || i === CARTELLA_CONSEGNE ? `<small>${esc(t("cartella_" + i + "_sotto"))}</small>` : "";
    const dentro = `<span class="tessera piccola">${ic("cartella")}</span><span class="eh-cartella-testo"><span>${esc(t("cartella_" + i))}</span>${sotto}</span>`;
    const sola = i === CARTELLA_CONSEGNE ? " solo-marketing" : "";
    return r.server ? `<a class="eh-cartella${sola}" data-cartella-i="${i}" href="${esc(linkCartella(r.server + "\\" + n))}" title="${esc(r.server + "\\" + n)}">${dentro}</a>`
      : `<span class="eh-cartella${sola}" data-cartella-i="${i}">${dentro}</span>`;
  }).join("");
  // (utente 2026-12-02) niente testo sotto le cartelle: il file per aprirle lo propone già il clic su una cartella
  // che non si apre (cartelle_no_titolo)
  return `<div class="eh-cartelle">${tessere}</div>`;
}
// i documenti della fiera: quelli nelle cartelle del server (registrati dal servizio o dal pannello), quelli che
// stanno partendo, e quelli caricati prima su Drive (finché ci sono)
const mieiSuServer = () => (ST.suServer || []).filter((v) => v.per === ST.richiesta || (v.rid && ST.richiesta && v.rid === ST.richiesta.id));
function documentiHTML() {
  const nelServer = ST.eventi.filter((e) => e.tipo === "file" && e.categoria === "server");
  const riga = (nome, peso_, coda) => `<div class="eh-file-riga"><span class="eh-ic-file">${ic("file")}</span><span class="nome">${esc(nome)}</span><span class="peso">${esc(peso(peso_))}</span>${coda}</div>`;
  // di passaggio su Drive (già caricati, in attesa del PC del marketing) e quelli che stanno salendo su Drive
  const inArrivo = ST.eventi.filter((e) => e.tipo === "file" && e.categoria === "transito");
  // (utente 2026-12-02) un tentativo FALLITO di un file che poi è arrivato (ritrascinato o riprovato) non si mostra più:
  // prima restava "non caricato" accanto alla riga buona
  const arrivati = new Set(nelServer.map((e) => String(e.file_nome)).concat(inArrivo.map((e) => (CARTELLE[+e.materiale] || "") + " › " + e.file_nome)));
  const suDrive = ST.caricamenti.filter((c) => c.categoria === "transito" && c.stato !== "ok" && (c.per === ST.richiesta || (c.rid && ST.richiesta && c.rid === ST.richiesta.id))
    && !(c.stato === "errore" && arrivati.has((CARTELLE[+c.materiale] || "") + " › " + c.nome)));
  // (utente 2026-12-02) il CESTINO accanto ai file caricati da ME: via dal server (nel cestino di FIERE) e da Expo Hub
  const mio = (e) => ST.io && ST.io.commerciale && mioEvento(e);
  const cestino = (e) => mio(e) || marketing() ? `<button class="eh-togli" data-togli-file="${esc(e.id)}" data-tip="${esc(t("togli_tip"))}" aria-label="${esc(t("togli_tip"))}">${ic("cestino")}</button>` : "";
  const righe = nelServer.map((e) => riga(e.file_nome, e.dimensione, sigla({ l: "ok", t: t("server_ok") }) + cestino(e)))
    .concat(inArrivo.map((e) => riga((CARTELLE[+e.materiale] || "") + " › " + e.file_nome, e.dimensione, sigla({ l: "acc", t: t("server_arrivo") }) + cestino(e))))
    .concat(suDrive.map((c) => riga((CARTELLE[+c.materiale] || "") + " › " + c.nome, c.dimensione,
      c.stato === "su" ? `<div class="eh-avanzamento" title="${esc(t("server_su", { p: Math.round(c.p * 100) }))}"><div style="transform:scaleX(${c.p.toFixed(3)})"></div></div>`
      : c.stato === "coda" ? sigla({ l: "mu", t: t(c.rid ? "doc_in_coda" : "server_coda") })
      : `<button class="eh-riprova" data-riprova="${esc(c.id)}" data-tip="${esc([c.errore, t("riprova_tip")].filter(Boolean).join("\n"))}">${sigla({ l: "ko", t: t("server_errore") })}</button>`)))
    .concat(mieiSuServer().map((v) => riga(CARTELLE[v.cartella] + " › " + v.nome, v.dimensione,
      v.stato === "su" ? `<div class="eh-avanzamento" title="${esc(t("server_su", { p: Math.round(v.p * 100) }))}"><div style="transform:scaleX(${v.p.toFixed(3)})"></div></div>`
      : v.stato === "coda" ? sigla({ l: "mu", t: t("server_coda") }) : v.stato === "spento" ? sigla({ l: "warn", t: t("server_non_attivo") })
      : sigla({ l: "ko", t: t("server_errore") }))));
  const vpn = mieiSuServer().some((v) => v.stato === "errore" && v.codice === "rete") ? `<div class="eh-lettura l-warn">${ic("avviso")}<span>${esc(t("server_vpn"))}</span></div>` : "";
  const drive = listaFile("allestitore", "", true);
  return (righe.length ? `<div class="eh-sotto-titolo eh-doc-titolo">${esc(t("nelle_cartelle"))}</div><div class="eh-file">${righe.join("")}</div>` : "") + vpn
    + (drive ? `<div class="eh-sotto-titolo eh-doc-titolo">${esc(t("su_drive"))}</div>${drive}` : "");
}
// i file trascinati su una cartella: la lettura parte subito; il caricamento sul server subito (fiera già inviata) o
// dopo l'invio (fiera nuova). Senza servizio configurato si legge soltanto.
function aggiungiAlServer(files, i) {
  const r = ST.richiesta;
  if (!r || r.approvazione === "bocciata" || !(i >= 0 && i < CARTELLE.length) || i === CARTELLA_CONSEGNE) return;
  leggiDocumenti(Array.from(files));
  // (2026-11-30) senza servizio sul server: il file va su Drive DI PASSAGGIO (categoria "transito", con la cartella)
  // e il programma sempre attivo sul PC del marketing (expohub_cartelle.pyw) lo mette nella cartella del server
  if (!EXPO.servizio_file) { aggiungiFile(files, "transito", String(i)); return; }
  ST.suServer = ST.suServer || [];
  for (const file of files) {
    const v = { id: Math.random().toString(36).slice(2), nome: file.name, dimensione: file.size, file, cartella: i, p: 0, per: r, rid: r.id || null, stato: "coda" };
    ST.suServer.push(v);
    if (v.rid) caricaSulServer(v);
  }
  aggiornaFile();
}
function caricaSulServer(v) {
  v.stato = "su"; v.p = 0; aggiornaFile();
  ST.attivi = (ST.attivi || 0) + 1;
  const x = new XMLHttpRequest();
  x.open("POST", String(EXPO.servizio_file).replace(/\/+$/, "") + "/carica?" + new URLSearchParams({ id: v.rid, cartella: v.cartella, nome: v.nome }));
  x.setRequestHeader("X-Expohub-Chiave", ST.chiave);
  x.upload.onprogress = (e) => { if (e.lengthComputable) { v.p = e.loaded / e.total; aggiornaFilePresto(); } };
  const fine = (ok, codice) => {
    ST.attivi--;
    if (!ok) { v.stato = "errore"; v.codice = codice; aggiornaFile(); return; }
    v.stato = "ok";
    // la rilettura porta il documento registrato (in cronologia e nell'elenco "Nelle cartelle"): poi si toglie da qui
    chiama("leggi", { id: v.rid }).then((j) => {
      ST.suServer = ST.suServer.filter((y) => y !== v);
      if (ST.richiesta && ST.richiesta.id === v.rid) { ST.eventi = conAttesa(v.rid, j.eventi); ST.richiesta.server = j.richiesta.server; }
      aggiornaFile();
    }).catch(() => { _rileggi = true; });
  };
  x.onload = () => { let j = {}; try { j = JSON.parse(x.responseText); } catch (e) { /* risposta non leggibile */ } fine(x.status === 200 && j.ok, j.codice || "errore"); };
  x.onerror = () => fine(false, "rete");
  x.send(v.file);
}
let _filePresto = null;
function aggiornaFilePresto() { if (!_filePresto) _filePresto = setTimeout(() => { _filePresto = null; aggiornaFile(); }, 150); }
function listaFile(categoria, materiale = "", senzaVuoto = false) {
  const caricati = ST.eventi.filter((e) => e.tipo === "file" && e.categoria === categoria && (categoria !== "materiale" || e.materiale === materiale));
  const inCorso = ST.caricamenti.filter((c) => c.categoria === categoria && (categoria !== "materiale" || c.materiale === materiale) && c.stato !== "ok");
  const righe = caricati.map((e) => `<div class="eh-file-riga"><span class="eh-ic-file">${ic("file")}</span><span class="nome">${esc(e.file_nome)}</span><span class="peso">${esc(peso(e.dimensione))}</span>${marketing() && e.file_id
    ? `<button class="eh-apri${ST._scarico && ST._scarico.has(e.id) ? " in-corso" : ""}" data-scarica="${esc(e.id)}"><span>${esc(t("mkt_scarica"))}</span>${ic("installa")}</button>` : sigla({ l: "ok", t: t("doc_caricato") })}</div>`)
    .concat(inCorso.map((c) => `<div class="eh-file-riga"><span class="eh-ic-file">${ic("file")}</span><span class="nome">${esc(c.nome)}</span><span class="peso">${esc(peso(c.dimensione))}</span>${
      c.stato === "coda" ? sigla({ l: "mu", t: t("doc_in_coda") }) : c.stato === "errore" ? sigla({ l: "ko", t: t("doc_errore") })
        : `<div class="eh-avanzamento" title="${esc(t("doc_caricamento", { p: Math.round(c.p * 100) }))}"><div style="transform:scaleX(${c.p.toFixed(3)})"></div></div>`}</div>`));
  if (!righe.length) return categoria === "allestitore" && !senzaVuoto ? `<div class="vuoto-riga" style="margin-top:10px">${esc(t("doc_nessuno"))}</div>` : "";
  return `<div class="eh-file">${righe.join("")}</div>`;
}
function aggiornaFile() {
  if (ST.pagina !== "richiesta") return;
  morph($("#documenti"), documentiHTML());
  morph($("#lettura"), letturaHTML());
  $$("[data-allegati]").forEach((el) => morph(el, listaFile("materiale", el.dataset.allegati)));
  // (2026-11-30) la fase dei materiali e la casella per rispondere al marketing
  $$("[data-fase]").forEach((el) => morph(el, faseMatHTML(el.dataset.fase)));
  $$("[data-rispondi-box]").forEach((el) => { el.hidden = !casellaAperta(el.dataset.rispondiBox); });
  $$("[data-lavoro]").forEach((el) => morph(el, lavoroMatHTML(el.dataset.lavoro)));
  $$("[data-versioni]").forEach((el) => morph(el, versioniHTML(el.dataset.versioni)));
  aggiornaLato();
}
function aggiungiFile(files, categoria, materiale = "") {
  for (const file of files) {
    // `per` e `rid`: la fiera del file fissata SUBITO (revisione 2026-11-27: prima si leggeva alla fine del caricamento,
    // e uscendo dalla fiera il file restava su Drive senza essere registrato)
    const voce = { id: Math.random().toString(36).slice(2), nome: file.name, dimensione: file.size, file, categoria, materiale, stato: "coda", p: 0,
      per: ST.richiesta, rid: ST.richiesta.id || null };
    ST.caricamenti.push(voce);
    if (voce.rid) carica(voce).catch(() => {});
  }
  if (categoria === "allestitore") leggiDocumenti(Array.from(files));
  aggiornaFile();
}

/* ---------------------------------------------------------------------------------------- lettura dei documenti */
// Il commerciale carica i documenti dell'allestitore e i campi del modulo si COMPILANO DA SOLI (utente 2026-11-26):
// la pagina manda i file al motore, Gemini li legge e propone i valori. Si riempiono SOLO i campi vuoti (quello che il
// commerciale ha scritto non si tocca; il paese messo di partenza in una richiesta nuova sì) e restano segnati
// "letto dal documento, controlla" finché non li si cambia. Anche prima dell'invio: i file si leggono dal browser.
// Gemini legge PDF, immagini e testo (fino a 14 MB per volta): gli altri file si dicono "non letti".
const LETTURA_MB = 14;
const TIPI_LETTURA = { pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp",
  heic: "image/heic", heif: "image/heif", txt: "text/plain", eml: "text/plain", csv: "text/plain", html: "text/plain", htm: "text/plain", md: "text/plain" };
function tipoLettura(file) {
  const est = String(file.name || "").split(".").pop().toLowerCase();
  return TIPI_LETTURA[est] || (/^(application\/pdf|image\/(png|jpeg|webp|heic|heif))$/.test(file.type) ? file.type : "");
}
const comeBase64 = (file) => new Promise((ok, ko) => {
  const r = new FileReader();
  r.onload = () => ok(String(r.result).replace(/^data:[^,]*,/, ""));
  r.onerror = () => ko(r.error);
  r.readAsDataURL(file);
});
async function leggiDocumenti(files) {
  const richiesta = ST.richiesta, max = LETTURA_MB * 1024 * 1024;
  const leggibili = files.filter((f) => tipoLettura(f) && f.size > 0 && f.size <= max);
  const nonLetti = files.filter((f) => !leggibili.includes(f)).map((f) => f.name);
  if (!leggibili.length) {
    if (nonLetti.length && ST.lettura) { ST.lettura.nonLetti = nonLetti; aggiornaFile(); }
    return;
  }
  // gruppi da al massimo 14 MB: ogni gruppo è una lettura (i documenti insieme si capiscono meglio)
  const gruppi = [];
  leggibili.forEach((f) => {
    const g = gruppi.find((x) => x.peso + f.size <= max);
    if (g) { g.files.push(f); g.peso += f.size; } else gruppi.push({ files: [f], peso: f.size });
  });
  ST.lettura = { stato: "corso", n: 0, nonLetti };
  aggiornaFile();
  const trovati = {};
  let errore = null;
  for (const g of gruppi) {
    try {
      const pacco = await Promise.all(g.files.map(async (f) => ({ nome: f.name, tipo: tipoLettura(f), dati: await comeBase64(f) })));
      const j = await chiama("leggi_documenti", { files: pacco, lingua: LINGUA });
      Object.entries(j.campi || {}).forEach(([k, v]) => { if (!trovati[k]) trovati[k] = v; });
    } catch (e) {
      // lettura non attiva (manca la chiave di Gemini nel motore): la pagina resta com'era, senza dire niente
      if (e.codice === "lettura_spenta") { if (ST.richiesta === richiesta) { ST.lettura = null; aggiornaFile(); } return; }
      errore = e;
    }
  }
  if (ST.richiesta !== richiesta || ST.pagina !== "richiesta") return;      // nel frattempo si è aperta un'altra fiera
  const n = compilaLetti(trovati);
  ST.lettura = { stato: errore && !n ? "errore" : n ? "fatta" : "niente", n, nonLetti, limite: !!(errore && errore.codice === "lettura_limite") };
  aggiornaFile();
  // le superfici e la grafica dello stand lette dai documenti si SALVANO da sole (come aggiunte a mano)
  if (ST.daSalvareIA && !ST.invio) { ST.daSalvareIA = false; salva(); }
}
function compilaLetti(trovati) {
  const p = $("#p-richiesta"), paeseDi = (ST.io && ST.io.commerciale && ST.io.commerciale.paese) || "";
  let n = 0;
  // (2026-11-30) i pannelli dello stand letti dai documenti: solo se non ce n'è ancora nessuno
  const pl = trovati["stand.pannelli"] && trovati["stand.pannelli"].valore;
  ST.daSalvareIA = false;
  if (Array.isArray(pl) && pl.length && !leggiSuperfici().length && ST.pagina === "richiesta") {
    scriviSuperfici(pl.map((x) => Object.assign({ fonte: "documento" }, x)));
    n += pl.length;
    ST.daSalvareIA = !!ST.richiesta.id;
    // (utente 2026-12-01) la GRAFICA DELLO STAND nasce da sola, già compilata (superfici, file 3 settimane prima della
    // fiera) e col segno IA, se la fiera può già chiedere materiali e non ce l'ha
    if (ST.richiesta.id && ST.richiesta.materiali_aperti && !ST.richiesta.bloccata && !direzione() && !leggiModulo().materiali.some((x) => x.tipo === "stand") && $("#materiali")) {
      const inizio = leggiModulo().fiera.inizio, sc = inizio ? (() => { const d = new Date(inizio + "T12:00:00"); d.setDate(d.getDate() - 21); return isoDi(d); })() : "";
      if ($("#mat-vuoto")) $("#mat-vuoto").remove();
      $("#materiali").insertAdjacentHTML("beforeend", materialeHTML({ tipo: "stand", origine: "ia", descrizione: "", scadenza: sc, unita: "cm" }));
    } else if ($("#materiali")) $$("#materiali .eh-mat").forEach((x) => { const tp = $('[data-m="tipo"]', x); if (tp && tp.value === "stand") { const g = x.closest(".eh-mat-gruppo"), mm = leggiModulo().materiali.find((y) => y.id === x.dataset.mat); if (g && mm) g.outerHTML = materialeHTML(mm); } });
  }
  Object.entries(trovati).forEach(([k, v]) => {
    if (k === "stand.pannelli") return;
    const el = $(`[data-f="${k}"]`, p);
    if (!el || !v || !v.valore) return;
    const attuale = el.value.trim();
    const diPartenza = !ST.richiesta.id && k === "fiera.paese" && attuale === paeseDi && ST.letti[k] === undefined;
    if (attuale && !diPartenza) return;
    el.value = v.valore;
    ST.letti[k] = v.file || "";
    const l = el.closest("[data-fc]"); if (l) l.classList.remove("manca");
    n++;
  });
  segnaLetti();
  aggiornaLato();
  return n;
}
// i campi compilati dai documenti: fondo azzurro e la stellina col nome del file (sparisce appena li si cambia)
function segnaLetti() {
  $$("#p-richiesta [data-fc]").forEach((l) => {
    const k = l.dataset.fc, file = ST.letti[k], c = $(".campo", l), segno = $(".eh-letto", l);
    l.classList.toggle("letto", file !== undefined);
    if (file === undefined) { if (segno) segno.remove(); return; }
    const tip = file === DAL_CRM ? t("dal_crm") : file ? t("letto_da", { file }) : t("letto_doc");
    // (utente 2026-12-02) dai documenti: l'etichetta "IA" come sulla grafica dello stand; dal CRM: la stellina
    const html = file === DAL_CRM ? `<span class="eh-letto" data-tip="${esc(tip)}">${ic("letto")}</span>`
      : `<span class="eh-letto eh-ia" data-tip="${esc(tip)}">${ic("letto")}IA</span>`;
    if (segno && segno.classList.contains("eh-ia") === (file !== DAL_CRM)) segno.dataset.tip = tip;
    else { if (segno) segno.remove(); if (c) c.insertAdjacentHTML("beforeend", html); }
  });
}
function letturaHTML() {
  const L = ST.lettura;
  if (!L) return "";
  const non = L.nonLetti && L.nonLetti.length
    ? `<div class="eh-lettura l-warn">${ic("avviso")}<span>${esc(t("lettura_non_letti", { nomi: L.nonLetti.join(", ") }))}</span></div>` : "";
  const riga = L.stato === "corso" ? `<div class="eh-lettura l-acc in-corso">${ic("letto")}<span>${esc(t("lettura_corso"))}</span></div>`
    : L.stato === "fatta" ? `<div class="eh-lettura l-acc">${ic("letto")}<span>${esc(t("lettura_fatta", { n: L.n }))}</span></div>`
    : L.stato === "niente" ? `<div class="eh-lettura l-mu">${ic("info")}<span>${esc(t("lettura_niente"))}</span></div>`
    : `<div class="eh-lettura l-warn">${ic("avviso")}<span>${esc(t(L.limite ? "lettura_limite" : "lettura_errore"))}</span></div>`;
  return riga + non;
}
async function togliFile(rid, evento) {
  const e = ST.eventi.find((x) => x.id === evento);
  const nome = e ? (e.categoria === "transito" ? (CARTELLE[+e.materiale] || "") + " › " + e.file_nome : e.file_nome) : "";
  if (!(await domanda(t("togli_titolo"), t("togli_testo", { nome }), t("togli_si")))) return;
  // (utente 2026-12-02) il file sparisce SUBITO dall'elenco; se il motore dice di no, torna
  const via = ST.eventi.filter((x) => x.id === evento);
  (ST.tolti = ST.tolti || new Set()).add(evento);
  ST.eventi = ST.eventi.filter((x) => x.id !== evento); aggiornaFile();
  try {
    try { await chiama("togli_file", { id: rid, evento, op: Math.random().toString(36).slice(2) }); }
    catch (e0) { ST.tolti.delete(evento); if (ST.richiesta && ST.richiesta.id === rid) { ST.eventi = ST.eventi.concat(via); aggiornaFile(); } throw e0; }
    try {
      const j = await chiama("leggi", { id: rid });
      if (ST.richiesta && ST.richiesta.id === rid) { ST.eventi = conAttesa(rid, j.eventi); aggiornaFile(); }
    } catch (e1) { _rileggi = true; }                   // (debug 2026-12-02) eliminato: niente errore
  } catch (err) { avvisoBarra(err.message || t("err_rete")); }
}
async function carica(voce) {
  const rid = voce.rid;                                // la fiera del file, fissata quando è stato scelto
  if (!rid) return;
  voce.stato = "su"; voce.p = 0; aggiornaFile();
  ST.attivi = (ST.attivi || 0) + 1;                    // caricamenti in corso in TUTTE le fiere (chiusura dell'app)
  try { await caricaDavvero(voce, rid); } finally { ST.attivi--; }
}
// un file su Drive, a pezzi, nella cartella della sua categoria: restituisce {id} del file (da registrare dopo)
async function suDrive(voce, rid) {
    let esito = null;
    // (utente 2026-12-02) un file trascinato da un allegato di Outlook o da un'anteprima ha nome e grandezza ma NON si
    // legge: si prova subito, e il motivo si dice (prima solo "non caricato")
    try { await voce.file.slice(0, Math.min(1024, voce.dimensione || 0)).arrayBuffer(); }
    catch (e0) { const err = new Error(t("err_illeggibile")); err.codice = "illeggibile"; throw err; }
    const { sessione } = await chiama("inizia_file", { id: rid, nome: voce.nome, tipo: voce.file.type || "application/octet-stream",
      dimensione: voce.dimensione, categoria: voce.categoria, materiale: voce.materiale, origine: location.origin });
    const pezzo = (EXPO.pezzo_mb || 32) * 1024 * 1024;
    let inizio = 0, tentativi = 0;
    if (!voce.dimensione) esito = await put(sessione, voce.file, 0, 0, voce);
    while (!esito || !esito.finito) {
      const fine = Math.min(inizio + pezzo, voce.dimensione);
      try { esito = await put(sessione, voce.file.slice(inizio, fine), inizio, voce.dimensione, voce); tentativi = 0; }
      catch (e) {
        if (++tentativi > 6) throw e;
        await new Promise((r) => setTimeout(r, Math.min(30000, 1500 * 2 ** tentativi)));
        // dopo un'interruzione si CHIEDE a Drive a che punto è e si riparte da lì (prima si ripartiva da dov'era la pagina)
        try { const s = await put(sessione, new Blob([]), 0, voce.dimensione, voce, true); if (s.finito) esito = s; else inizio = s.arrivati; } catch (e2) { /* si riprova */ }
        continue;
      }
      if (!esito.finito) inizio = esito.arrivati;
    }
    return esito;
}
async function caricaDavvero(voce, rid) {
  voce.errore = "";
  try {
    const esito = await suDrive(voce, rid);
    await chiama("file_caricato", { id: rid, file_id: esito.id, categoria: voce.categoria, materiale: voce.materiale });
    voce.stato = "ok";
  } catch (e) {
    voce.stato = "errore";
    voce.errore = (e && e.message) || t("err_rete");
    aggiornaFile();
    throw e;
  }
  // caricato e registrato: una rilettura fallita NON lo fa diventare "errore" (si ricaricava: doppione su Drive)
  try {
    const j = await chiama("leggi", { id: rid });
    if (ST.richiesta && ST.richiesta.id === rid) ST.eventi = conAttesa(rid, j.eventi);
  } catch (e) { _rileggi = true; }
  aggiornaFile();
}
// Un pezzo del file (o, con `stato`, la domanda "a che punto sei?"). Senza avanzamento per 60 s si interrompe (prima,
// col Wi-Fi della fiera bloccato, restava fermo per sempre).
function put(sessione, blob, inizio, totale, voce, stato = false) {
  return new Promise((ok, ko) => {
    const x = new XMLHttpRequest();
    let ultimo = Date.now();
    const guardia = setInterval(() => { if (Date.now() - ultimo > 60000) x.abort(); }, 5000);
    const fine = (f, v) => { clearInterval(guardia); f(v); };
    x.open("PUT", sessione);
    x.setRequestHeader("Content-Range", stato ? `bytes */${totale}` : totale ? `bytes ${inizio}-${inizio + blob.size - 1}/${totale}` : "bytes */0");
    x.upload.onprogress = (e) => { ultimo = Date.now(); if (!stato) { voce.p = totale ? (inizio + e.loaded) / totale : 1; aggiornaFilePresto(); } };
    x.onload = () => {
      // 308 senza Range = Drive non ha ancora niente (si riparte da 0; prima si saltava il pezzo)
      if (x.status === 308) { const r = x.getResponseHeader("Range"); fine(ok, { finito: false, arrivati: r ? Number(r.split("-")[1]) + 1 : 0 }); }
      else if (x.status === 200 || x.status === 201) {
        try { fine(ok, { finito: true, id: JSON.parse(x.responseText).id }); } catch (e) { fine(ko, new Error("Drive")); }
      } else fine(ko, new Error("Drive " + x.status));
    };
    x.onerror = () => fine(ko, new Error("rete"));
    x.onabort = () => fine(ko, new Error("rete"));
    x.ontimeout = () => fine(ko, new Error("rete"));
    x.send(blob);
  });
}

/* ---------------------------------------------------------------------------------------- colonna di destra */
function manca(d) {
  const out = [];
  if (!d.fiera.inizio) out.push("date");
  if (!d.fiera.stand) out.push("stand");
  const doc = ST.eventi.some((e) => e.tipo === "file" && (e.categoria === "allestitore" || e.categoria === "server" || e.categoria === "transito"))
    || ST.caricamenti.some((c) => (c.categoria === "allestitore" || c.categoria === "transito") && c.stato !== "errore") || mieiSuServer().some((v) => v.stato === "coda" || v.stato === "su" || v.stato === "ok");
  if (!doc) out.push("documenti");
  if (!d.materiali.length) out.push("materiali");
  else if (d.materiali.some((m) => !m.scadenza)) out.push("scadenze");
  return out;
}
// (utente 2026-12-01) la CHECKLIST della fiera: cosa c'è e cosa manca, come una lista da spuntare. I materiali (e le
// loro date e misure) solo quando la fiera è iscritta e si possono chiedere.
function checklist(d) {
  const r = ST.richiesta || {}, m = manca(d), voci = [["date", "chk_date"], ["stand", "chk_stand"], ["documenti", "chk_documenti"]];
  if (r.materiali_aperti) {
    voci.push(["materiali", "chk_materiali"]);
    if (d.materiali.length) voci.push(["scadenze", "chk_scadenze"]);
    const pann = (d.stand.pannelli || []), incompleti = !pann.length || pann.some((p) => !p.larghezza || !p.altezza);
    if (d.materiali.some((x) => x.tipo === "stand")) voci.push(["misure", "chk_misure", !d.materiali.some((x) => x.tipo === "stand" && incompleti && !(x.larghezza && x.altezza))]);
  }
  return voci.map(([k, et, fatto]) => ({ k, et, fatto: fatto !== undefined ? fatto : !m.includes(k) }));
}
function checklistHTML(d) {
  const v = checklist(d), fatti = v.filter((x) => x.fatto).length;
  return `<div class="eh-check-testa"><span class="et">${esc(t("chk_titolo"))}</span><b>${esc(fatti === v.length ? t("chk_tutto") : t("chk_fatti", { n: fatti, tot: v.length }))}</b></div>
    <div class="eh-check-barra"><span style="width:${(fatti * 100 / Math.max(1, v.length)).toFixed(1)}%"></span></div>
    <div class="eh-checklist">${v.map((x) => `<button class="eh-check${x.fatto ? " fatto" : ""}" data-check="${x.k}"${x.fatto ? "" : ` data-tip="${esc(t("chk_vai"))}"`}>
      <span class="spunta">${x.fatto ? ic("ok") : ""}</span><span>${esc(t(x.et))}</span>${x.fatto ? "" : ic("avanti")}</button>`).join("")}</div>`;
}
// un clic su una voce da fare: si va al campo o alla sezione giusta
function vaiAllaVoce(k) {
  const p = $("#p-richiesta");
  const el = k === "date" ? $('[data-f="fiera.inizio"]', p) : k === "stand" ? $('[data-f="fiera.stand"]', p) : k === "documenti" ? $("#cartelle", p)
    : k === "materiali" ? $("#sez-materiali", p) : k === "misure" ? ($$("#materiali .eh-mat", p).find((x) => ($('[data-m="tipo"]', x) || {}).value === "stand") || $("#sez-materiali", p))
    : k === "scadenze" ? ($$('#materiali [data-m="scadenza"]', p).find((x) => !x.value) || $("#sez-materiali", p)) : null;
  if (!el) return;
  const vis = visibileDa(el);
  vis.scrollIntoView({ behavior: "smooth", block: "center" });
  const box = el.closest(".eh-campo, .scheda, .eh-mat") || vis;
  box.classList.remove("eh-lampeggia"); void box.offsetWidth; box.classList.add("eh-lampeggia");
  if (el.matches("input, textarea") && !el.closest("[hidden]")) setTimeout(() => el.focus({ preventScroll: true }), 400);
}
function daSalvare() {
  if (!ST.richiesta) return false;
  return JSON.stringify(leggiModulo()) !== ST.salvato || ST.caricamenti.some((c) => c.stato === "coda" && !ST.richiesta.id);
}
function aggiornaLato() {
  if (ST.pagina !== "richiesta" || !ST.richiesta) return;
  const d = leggiModulo(), r = ST.richiesta, nuova = !r.id, m = manca(d), sporco = daSalvare();
  // (2026-11-30) a destra del titolo l'interruttore "Expo Hub | CRM": i dati della richiesta o la fiera nel CRM
  morph($("#i-richiesta"), intestazioneHTML({ occhiello: t("occhiello_richiesta"), titolo: d.fiera.nome || t("titolo_nuova"),
    frase: nuova ? "" : [periodo(d.fiera.inizio, d.fiera.fine), [d.fiera.citta, d.fiera.paese].filter(Boolean).join(", ")].filter(Boolean).join(" · ") })
    + `<div class="eh-dett-vista">${interruttoreHTML("dettvista", ["Expo Hub", "CRM"], ST.vistaDett === "crm" ? 1 : 0)}</div>`);
  const bocciata = !nuova && r.approvazione === "bocciata", motivo = bocciata ? motivoDi(r.id, ST.eventi) : "";
  // una fiera BLOCCATA (non approvata, o non ammessi: 2026-11-30) si guarda soltanto (il motore rifiuta le modifiche):
  // il modulo è spento (la vista del CRM no). Le concluse NO: si compilano sempre.
  const bloccata = !nuova && (bocciata || !!r.bloccata), nonAmmessi = !nuova && r.motivo_archivio === "non_ammessi";
  $$("#p-richiesta .eh-colonne > .colonna:first-child > .scheda").forEach((s) => { s.inert = bloccata; s.classList.toggle("eh-spento", bloccata); });
  if ($("#crm-trovata")) morph($("#crm-trovata"), crmStriscia());
  // (utente 2026-12-02) responsabile e partecipanti nella scheda della fiera al centro (come nel pannello), non nello stato
  if ($("#persone-fiera")) morph($("#persone-fiera"), nuova ? (marketing() ? respNuovaHTML(r) : "") : (direzione() ? `<div class="eh-dir-persone"><div>${righePersone(r.persone, r.senza)}</div><div class="eh-dir-pul">${responsabileDirHTML(r)}</div></div>` : righePersone(r.persone, r.senza)));
  if ($("#cartelle")) morph($("#cartelle"), cartelleHTML());          // il percorso arriva quando il pannello le ha create
  morph($("#pannello-stato"), `${testa({ icona: "info", titolo: t("sez_stato"), destra: nuova ? "" : pillolaFiera(r) })}
    <div class="corpo">
      ${nuova ? "" : `<div class="eh-riga tenue"><span>${esc(t("inviata_il", { data: data(r.creata) }))} · ${esc(t("aggiornata_il", { data: data(r.aggiornata) }))}</span></div>`}
      ${nuova ? "" : !r.approvazione && (!bloccata || (nonAmmessi && marketing()))      // (2026-12-10) una "non ammessi" la riapre il marketing
        // (utente 2026-11-30) lo stato della fiera si cambia anche da qui, come nel pannello del marketing
        ? `<div class="eh-isc"><span class="et">${esc(t("stato_fiera"))}</span><span class="eh-isc-dx">${r.motivo_archivio === "conclusa" ? sigla({ l: "mu", t: t("pill_conclusa") }) : ""}<button class="pul medio eh-isc-pul" data-campo="isc-${esc(r.id)}" data-isc-tendina="1" data-v="${esc(nonAmmessi ? "non_ammessi" : r.iscrizione || "iscritta")}"><span>${esc(t(nonAmmessi ? "pill_non_ammessi" : r.iscrizione === "attesa" ? "pill_attesa" : "pill_iscritta"))}</span>${ic("giu")}</button></span></div>`
        : `<div class="eh-riga"><span>${esc(t("stato_fiera"))}: <b>${esc(t("sf_" + (r.fase === "archiviata" ? (r.motivo_archivio || "manuale") : r.fase === "proposta" ? "proposta" : (r.iscrizione === "attesa" ? "attesa" : "iscritta"))))}</b></span></div>`}
      ${!nuova && direzione() ? decisioneDirHTML(r) : ""}
      ${!nuova && r.materiali_aperti ? `<div class="eh-isc"><span class="et">${esc(t("lavorazione"))}</span><span class="eh-isc-dx">${lavoroHTML(r)}</span></div>` : ""}
      ${!nuova && r.approvazione === "proposta" ? `<div class="avviso l-acc"><div class="testo">${esc(t("proposta_testo"))}</div></div>` : ""}
      ${bocciata ? `<div class="avviso l-ko"><div class="testo">${esc(t("bocciata_testo"))}${motivo ? `<b style="margin-top:6px">${esc(t("motivo", { testo: motivo }))}</b>` : ""}</div></div>` : ""}
      ${nonAmmessi ? `<div class="avviso l-ko"><div class="testo">${esc(t("non_ammessi_bloccata"))}</div></div>` : ""}
      ${!nuova && r.fase === "attiva" && r.iscrizione === "attesa" ? `<div class="avviso l-warn"><div class="testo">${esc(t("attesa_testo"))}</div></div>` : ""}
      ${!nuova && r.motivo_archivio === "conclusa" ? `<div class="avviso l-acc"><div class="testo">${esc(t("conclusa_testo"))}</div></div>` : ""}
      <div class="eh-check-box">${checklistHTML(d)}</div>
      ${bloccata ? "" : `<button class="pul principale${ST.invio ? " occupato" : ""}" id="b-salva" ${ST.invio || (!nuova && !sporco) ? "disabled" : ""}>${ic(nuova ? "invia" : "salva")}<span>${esc(ST.invio ? t("salvataggio") : nuova ? t("invia") : t("salva"))}</span></button>
      ${nuova ? "" : `<div class="eh-salvato${sporco ? " da-salvare" : ""}">${esc(sporco ? t("non_salvate") : t("salvate"))}</div>`}`}
    </div>`);
  const nuovi = nuova ? [] : novitaDi(r.id, ST.eventi, ST.vistoPrima || ""), idNuovi = new Set(nuovi.map((e) => e.id));
  if (nuovi.length) programmaLetta(r.id);
  const eventi = ST.eventi.filter(inCronologia).slice().reverse().map((e) => {
    const mk = delMarketing(e);
    // creata dal marketing per un commerciale (utente 2026-11-30): nel testo il nome del responsabile
    const cosa = cosaEvento(e, d.materiali);
    // "tradotto": il testo arriva nella lingua di chi legge (motore, testoPer_); l'originale lo vede chi l'ha scritto
    return `<div class="eh-evento ${e.tipo}${mk ? " marketing" : ""}${idNuovi.has(e.id) ? " nuovo" : ""}" data-ev="${esc(e.id)}"><span class="avatar piccolo">${esc(mk && !collega(e) ? "M" : iniziali(nomeDi(e)))}</span>
      <div><div class="chi"><b>${esc(nomeDi(e))}</b>${esc(data(e.quando, true))}${e.tradotto ? `<span class="eh-tradotto">· ${esc(t("tradotto"))}</span>` : ""}</div><div class="cosa">${esc(cosa)}</div></div></div>`;
  }).join("");
  const bozzaCommento = $("#commento") ? $("#commento").value : "";
  morph($("#pannello-cronologia"), `${testa({ icona: "commento", titolo: t("sez_cronologia"), destra: pillolaNovita(nuovi) })}
    <div class="corpo">${nuova ? `<div class="quieto">${esc(t("commento_dopo"))}</div>` : `<div class="eh-eventi">${eventi}</div>
      ${bloccata ? "" : `<div class="eh-commento"><span class="campo eh-area"><textarea id="commento" placeholder="${esc(t("commento_segnaposto"))}">${esc(bozzaCommento)}</textarea></span>
      <button class="pul medio" id="b-commento">${ic("commento")}<span>${esc(t("commento_invia"))}</span></button></div>`}`}</div>`);
  disegnaBarra();
}

/* ---------------------------------------------------------------------------------------- direzione (2026-12-02) */
// "Cambia responsabile" / "Assegna responsabile" a destra delle persone della fiera (scheda della fiera)
function responsabileDirHTML(r) {
  return `<button class="pul medio${ST._dirInCorso ? " in-corso" : ""}" data-resp-dir="${esc(r.id)}" data-campo="dir-resp-${esc(r.id)}">${ic("utente")}<span>${esc(t(r.senza ? "dir_resp_assegna" : "dir_resp_cambia"))}</span>${ic("giu")}</button>`;
}
// la decisione su una proposta (Boccia / Approva ▾) o su una bocciata (Rimetti fra le proposte), nello stato della fiera
// (utente 2026-12-04) e sotto le AZIONI: Archivia / Riporta fra le attive (come nel pannello: non per proposte, bloccate e
// concluse) ed Elimina
function decisioneDirHTML(r) { return decisioneDir(r) + azioniDirHTML(r); }
function azioniDirHTML(r) {
  const cl = ST._dirInCorso ? " in-corso" : "";
  const arch = r.approvazione || r.bloccata || r.motivo_archivio === "conclusa" ? ""
    : r.fase === "archiviata" ? `<button class="pul medio${cl}" data-dir-archivia="0">${ic("ripristina")}<span>${esc(t("dir_riattiva"))}</span></button>`
    : `<button class="pul medio${cl}" data-dir-archivia="1">${ic("archivia")}<span>${esc(t("dir_archivia"))}</span></button>`;
  return `<div class="eh-isc"><span class="et">${esc(t("dir_azioni"))}</span><span class="eh-isc-dx">${arch}<button class="pul medio${cl}" data-dir-elimina="${esc(r.id)}">${ic("cestino")}<span>${esc(t("elimina_si"))}</span></button></span></div>`;
}
// (2026-12-10) una fiera NUOVA del marketing: il commerciale responsabile, per nome (REGOLE 27), o "Nessuno per ora"
function respNuovaHTML(r) {
  const c = ((ST.io && ST.io.commerciali) || []).find((x) => x.email === r.resp), nessuno = r.resp === "nessuno";
  return `<div class="eh-campo eh-resp-nuova${r.respManca ? " manca" : ""}"><span class="et">${esc(t("mkt_resp"))}<b data-tip="${esc(t("obbligatorio"))}">*</b></span>
    <button class="campo" data-campo="resp-nuova" data-resp-nuova="1"><span class="${c || nessuno ? "" : "c-tenue"}">${esc(c ? c.nome : t(nessuno ? "mkt_resp_nessuno" : "mkt_resp_scegli"))}</span>${ic("giu")}</button></div>`;
}
// i commerciali per le tendine del responsabile: per nome, gli omonimi con l'email accanto; `salta` = quello che c'è già
function commercialiScelta(salta, scelto) {
  const cs = (ST.io && ST.io.commerciali) || [], doppi = new Set(cs.filter((c) => cs.filter((x) => x.nome === c.nome).length > 1).map((c) => c.nome));
  return cs.filter((c) => doppi.has(c.nome) || c.nome !== salta).map((c) => [c.email, c.nome + (doppi.has(c.nome) ? " · " + c.email : ""), c.email === scelto]);
}
function decisioneDir(r) {
  if (r.approvazione !== "proposta" && r.approvazione !== "bocciata") return "";
  const pul = r.approvazione === "proposta"
    ? `<button class="pul medio${ST._dirInCorso ? " in-corso" : ""}" data-dir-boccia="${esc(r.id)}">${ic("chiudi")}<span>${esc(t("dir_boccia"))}</span></button>
       <button class="pul principale medio${ST._dirInCorso ? " in-corso" : ""}" data-dir-approva="${esc(r.id)}" data-campo="dir-appr-${esc(r.id)}">${ic("ok")}<span>${esc(t("dir_approva"))}</span>${ic("giu")}</button>`
    : `<button class="pul medio${ST._dirInCorso ? " in-corso" : ""}" data-dir-rimetti="${esc(r.id)}">${ic("aggiorna")}<span>${esc(t("dir_rimetti"))}</span></button>`;
  return `<div class="eh-isc"><span class="et">${esc(t("dir_decisione"))}</span><span class="eh-isc-dx">${pul}</span></div>`;
}
const CAMPI_APPR = ["approvazione", "fase", "iscrizione", "motivo_archivio", "bloccata", "archiviata", "materiali_aperti"];
// approva (iscritta / in lista d'attesa), boccia (col motivo) o rimette fra le proposte: SUBITO sullo schermo (stato ed
// evento in cronologia), poi il motore; se dice di no si torna com'era e lo si dice (REGOLE 30)
async function approvazioneDir(esito, iscrizione) {
  const rq = ST.richiesta;
  if (!rq || !rq.id || ST._dirInCorso) return;
  let motivo = "";
  if (esito === "bocciata") {
    const v = await dialogo({ tipo: "domanda", titolo: t("dir_boccia_titolo"), testo: t("dir_boccia_testo"), campo: "", si: t("dir_boccia") });
    if (v === null || v === false || !String(v).trim()) return;
    motivo = String(v).trim();
  }
  if (ST._dirInCorso || ST.richiesta !== rq) return;
  ST._dirInCorso = true;
  const prima = {}; CAMPI_APPR.forEach((k) => { prima[k] = rq[k]; });
  Object.assign(rq, esito === "approvata" ? { approvazione: "", fase: "attiva", iscrizione, motivo_archivio: "", bloccata: false, archiviata: false, materiali_aperti: iscrizione === "iscritta" }
    : esito === "bocciata" ? { approvazione: "bocciata", fase: "archiviata", motivo_archivio: "non_approvata", bloccata: true, archiviata: true, materiali_aperti: false }
    : { approvazione: "proposta", fase: "proposta", motivo_archivio: "", bloccata: false, archiviata: false, materiali_aperti: false });
  const locale = { id: "locale-" + Date.now(), richiesta: rq.id, tipo: "approvazione", esito, testo: motivo, materiale: esito === "approvata" ? iscrizione : "",
    chi: chiSono(), quando: new Date().toISOString() };
  ST.inAttesa.push(locale); ST.eventi = ST.eventi.concat([locale]);
  aggiornaLato();
  try {
    try { await chiama("approvazione", { id: rq.id, esito, motivo, iscrizione: iscrizione || "", op: nuovoOp() }); }
    catch (e) {
      if (e.codice !== "risposta") {
        Object.assign(rq, prima); ST.inAttesa = ST.inAttesa.filter((x) => x !== locale);
        if (ST.richiesta === rq) { ST.eventi = ST.eventi.filter((x) => x !== locale); aggiornaLato(); }
        avvisaErrore(e); return;
      }
    }
    try {
      const j = await chiama("leggi", { id: rq.id });
      if (ST.richiesta === rq) {
        aggiornaStatoDa(j.richiesta); ST.eventi = conAttesa(rq.id, j.eventi);
        if ($("#sez-materiali")) morph($("#sez-materiali"), materialiSezioneHTML(leggiModulo()));    // approvata e iscritta: si aprono i materiali
        aggiornaFile(); aggiornaLato();
      }
    } catch (e) { _rileggi = true; }
    aggiornaElenco();
  } finally { ST._dirInCorso = false; if (ST.richiesta === rq) aggiornaLato(); }
}
// (utente 2026-12-04) archivia a mano / riporta fra le attive: SUBITO sullo schermo, poi il motore; se dice di no si torna
// com'era e lo si dice (REGOLE 30)
async function archiviaDir(archiviata) {
  const rq = ST.richiesta;
  if (!rq || !rq.id || ST._dirInCorso) return;
  ST._dirInCorso = true;
  const campi = ["fase", "motivo_archivio", "archiviata"], prima = {}; campi.forEach((k) => { prima[k] = rq[k]; });
  Object.assign(rq, archiviata ? { fase: "archiviata", motivo_archivio: "manuale", archiviata: true } : { fase: "attiva", motivo_archivio: "", archiviata: false });
  const cambia = (l) => (l || []).map((x) => (x.id === rq.id ? Object.assign({}, x, { fase: rq.fase, motivo_archivio: rq.motivo_archivio, archiviata: rq.archiviata }) : x));
  const primaR = ST.io.richieste, primaT = ST.io.tutte;
  ST.io.richieste = cambia(primaR); if (primaT) ST.io.tutte = cambia(primaT);
  aggiornaLato();
  try {
    try { await chiama("archivia", { id: rq.id, archiviata, op: nuovoOp() }); }
    catch (e) {
      if (e.codice !== "risposta") {
        Object.assign(rq, prima); ST.io.richieste = primaR; ST.io.tutte = primaT;
        if (ST.richiesta === rq) aggiornaLato();
        avvisaErrore(e); return;
      }
    }
    try {
      const j = await chiama("leggi", { id: rq.id });
      if (ST.richiesta === rq) { aggiornaStatoDa(j.richiesta); ST.eventi = conAttesa(rq.id, j.eventi); aggiornaLato(); }
    } catch (e) { _rileggi = true; }
    aggiornaElenco();
  } finally { ST._dirInCorso = false; if (ST.richiesta === rq) aggiornaLato(); }
}
// (utente 2026-12-04) la direzione ELIMINA la fiera (sparisce per tutti): conferma, poi SUBITO la vista Fiere senza la
// fiera (come Esci da dentro); il motore dopo. Se dice di no la fiera torna con l'errore
async function eliminaDir(id) {
  const rq = ST.richiesta;
  if (!rq || rq.id !== id || ST._dirInCorso || ST._escoDentro) return;
  const f = leggiModulo().fiera || {}, nome = [f.nome, f.edizione].filter(Boolean).join(" ");
  if (!await domanda(t("elimina_titolo"), t("dir_elimina_testo", { nome }), t("elimina_si"))) return;
  if (ST.richiesta !== rq) return;
  ST._escoDentro = true;
  try {
    ST.pagina = "elenco"; ST.richiesta = null; ST.vista = "tutte";
    disegnaBarra();
    const fatto = togliDallElenco(id, "elimina");
    cambiaPagina($("#p-richiesta"), $("#p-elenco"), () => ST.pagina === "elenco");
    await fatto;
    aggiornaElenco();
  } finally { ST._escoDentro = false; }
}
// la tendina dei commerciali (per nome; omonimi con l'email accanto, REGOLE 27) e, se c'è un responsabile, "Nessuno"
function sceltaResponsabile(pul) {
  const rq = ST.richiesta;
  if (!rq || !rq.id || ST._dirInCorso) return;
  const scelte = commercialiScelta(rq.senza ? "" : (rq.persone || [])[0] || "", "");
  if (!rq.senza) scelte.push(["nessuno", t("dir_resp_nessuno"), false]);
  if (marketing()) scelte.push(["__nuovo__", t("mkt_co_piu"), false]);
  // (2026-12-10) "+ Nuovo commerciale", come nel pannello: creato, la fiera passa a lui
  apriTendina(pul, { scelte }, async (v) => {
    if (v !== "__nuovo__") { cambiaResponsabileDir(v); return; }
    const c = await nuovoComm(true); if (c && ST.richiesta === rq) cambiaResponsabileDir(c.email);
  });
}
async function cambiaResponsabileDir(v) {
  const rq = ST.richiesta;
  if (!rq || !rq.id || ST._dirInCorso) return;
  const nessuno = v === "nessuno", c = nessuno ? null : ((ST.io && ST.io.commerciali) || []).find((x) => x.email === v);
  if (!nessuno && !c) return;
  const prima = rq.senza ? "" : (rq.persone || [])[0] || "";
  if (nessuno && !(await domanda(t("dir_resp_tolto_titolo"), t("dir_resp_tolto_testo", { nome: prima }), t("dir_resp_tolto_si")))) return;
  if (ST._dirInCorso || ST.richiesta !== rq) return;
  ST._dirInCorso = true;
  const primaP = rq.persone, primaS = rq.senza, altri = (rq.persone || []).slice(rq.senza ? 0 : 1);
  // SUBITO: il nuovo responsabile in testa, quello di prima fra i partecipanti (con "Nessuno" la fiera resta senza)
  if (nessuno) { rq.persone = altri; rq.senza = true; }
  else { rq.persone = [c.nome].concat(altri.filter((n) => n !== c.nome), prima && prima !== c.nome ? [prima] : []); rq.senza = false; }
  const locale = { id: "locale-" + Date.now(), richiesta: rq.id, tipo: "responsabile", testo: nessuno ? "" : c.nome, esito: prima,
    chi: chiSono(), quando: new Date().toISOString() };
  ST.inAttesa.push(locale); ST.eventi = ST.eventi.concat([locale]);
  aggiornaLato();
  try {
    try { await chiama("responsabile", nessuno ? { id: rq.id, nessuno: true, op: nuovoOp() } : { id: rq.id, email: c.email, op: nuovoOp() }); }
    catch (e) {
      if (e.codice !== "risposta") {
        rq.persone = primaP; rq.senza = primaS; ST.inAttesa = ST.inAttesa.filter((x) => x !== locale);
        if (ST.richiesta === rq) { ST.eventi = ST.eventi.filter((x) => x !== locale); aggiornaLato(); }
        avvisaErrore(e); return;
      }
    }
    try {
      const j = await chiama("leggi", { id: rq.id });
      if (ST.richiesta === rq) { aggiornaStatoDa(j.richiesta); ST.eventi = conAttesa(rq.id, j.eventi); aggiornaFile(); aggiornaLato(); }
    } catch (e) { _rileggi = true; }
    aggiornaElenco();
  } finally { ST._dirInCorso = false; if (ST.richiesta === rq) aggiornaLato(); }
}

/* ------------------------------------------------------------------------------ i commerciali (marketing) */
// (utente 2026-12-10) la sezione Commerciali del pannello di Antonio, per chi entra da LASIT Marketing: elenco, nuovo commerciale,
// link acceso o spento, link nuovo, elimina. I dati arrivano con `io` (gestione); l'email col link parte dalla coda del motore.
const gestione = () => (ST.io && ST.io.gestione) || [];
const linkDi = (chiave) => location.origin + location.pathname + "#k=" + chiave;
function commercialiHTML() {
  // (utente 2026-12-10) anche l'accesso "Sviluppo": il pannello personale di Antonio, che non si spegne e non si elimina da qui
  // (utente 2026-12-15) chi entra da LASIT Marketing si spegne con la levetta, non si elimina
  const cs = gestione().concat((ST.io && ST.io.gestione && ST.io.sviluppo) || []).sort((a, b) => (b.attivo - a.attivo) || String(a.nome).localeCompare(String(b.nome)));
  if (!cs.length) return `<div class="eh-nessuna">${esc(t(ST.io && ST.io.gestione ? "mkt_co_vuoto" : "mkt_co_leggo"))}</div>`;
  const righe = cs.map((c) => {
    const sotto = c.sviluppo ? t("mkt_co_sviluppo") : [c.ruolo === "direzione" ? t("mkt_co_direzione") : c.ruolo === "marketing" ? "Marketing" : "", c.email || (c.da_lm ? "" : t("mkt_co_senza_email")), c.da_lm ? t("mkt_co_da_lm") : ""].filter(Boolean).join(" · ");
    const stato = t(c.attivo ? "mkt_co_attivo" : "mkt_co_spento");
    return `<div class="t-riga" data-k="${esc(c.id)}"><span class="forte">${esc(c.nome)}<span class="sotto">${esc(sotto)}</span></span>
      <span>${esc(c.paese || "")}</span><span>${esc((LINGUE[c.lingua] || {})._nome || c.lingua || "")}</span><span class="eh-c">${esc(c.richieste)}</span>
      <span class="eh-c eh-c-levetta">${c.io ? sigla({ l: "ok", t: t("mkt_co_tu") }) : c.sviluppo ? sigla({ l: "mu", t: t("mkt_co_sempre") }) : `<button class="interruttore-rd${c.attivo ? " acceso" : ""}" data-comm-attiva="${esc(c.id)}" aria-pressed="${c.attivo}"><span>${esc(stato)}</span><span class="levetta"></span></button>`}</span>
      <span class="az">${c.sviluppo || (c.da_lm && !c.invito) ? "" : `<button class="pul medio" data-comm-link="${esc(c.id)}" data-tip="${esc(t(c.invito ? "mkt_co_inv_tip" : "mkt_co_link_tip"))}">${ic("link")}<span>${esc(t(c.invito ? "mkt_co_inv" : "mkt_co_link"))}</span></button>`}${
        c.io || c.sviluppo || c.da_lm ? "" : `<button class="pul medio eh-comm-via" data-comm-elimina="${esc(c.id)}" aria-label="${esc(t("mkt_co_elimina"))}" data-tip="${esc(t("mkt_co_elimina_tip"))}">${ic("cestino")}</button>`}</span></div>`;
  }).join("");
  return `<section class="scheda eh-comm"><div class="corpo"><div class="tabella eh-tab"><div class="t-testa"><span>${esc(t("mkt_co_nome"))}</span><span>${esc(t("c_paese"))}</span><span>${esc(t("mkt_co_lingua"))}</span>
    <span class="eh-c">${esc(t("mkt_co_fiere"))}</span><span class="eh-c">${esc(t("mkt_co_accesso"))}</span><span></span></div>${righe}</div></div></section>`;
}
// la riga cambia SUBITO; applicaIo può aver sostituito l'elenco nel frattempo: si cerca sempre per id
function cambiaComm(id, dati) {
  if (!ST.io || !ST.io.gestione) return;
  ST.io.gestione = ST.io.gestione.map((c) => (c.id === id ? Object.assign({}, c, dati) : c));
  if (ST.pagina === "elenco" && ST.vista === "commerciali") disegnaElenco();
}
// una chiamata alla volta per persona: se intanto si riclicca vale l'ultima scelta; se il motore rifiuta si torna com'era
async function attivaComm(id) {
  const c = gestione().find((x) => x.id === id); if (!c) return;
  const A = ST._commAttiva || (ST._commAttiva = {});
  const vuole = !c.attivo;
  cambiaComm(id, { attivo: vuole });
  if (A[id]) { A[id].vuole = vuole; return; }
  const q = A[id] = { vuole, vero: !vuole };
  try {
    while (q.vuole !== q.vero) { const v = q.vuole; await chiama("attiva_commerciale", { id, attivo: v }); q.vero = v; }
  } catch (e) { cambiaComm(id, { attivo: q.vero }); avvisaErrore(e); }
  finally { delete A[id]; _rileggi = true; controllaNovita(); }
}
async function eliminaComm(id) {
  const c = gestione().find((x) => x.id === id); if (!c || c.io || c.da_lm) return;
  const n = c.richieste, resta = t(n > 1 ? "mkt_co_el_fiere" : n === 1 ? "mkt_co_el_fiera" : "mkt_co_el_nessuna");
  const si = await finestraComm({ rossa: true, titolo: t("mkt_co_el_titolo", { nome: c.nome }), icona: "cestino", si: t("mkt_co_elimina_si"),
    corpo: () => `<p>${esc(t("mkt_co_el_testo") + " " + resta)}</p><div class="d-rossa">${esc(t("mkt_co_el_rossa"))}</div>` });
  if (!si || !ST.io) return;
  const prima = gestione().find((x) => x.id === id); if (!prima) return;
  ST.io.gestione = gestione().filter((x) => x.id !== id);
  ST.io.commerciali = (ST.io.commerciali || []).filter((x) => x.email !== prima.email);
  disegnaElenco();
  try { await chiama("elimina_commerciale", { id }); }
  catch (e) { if (!gestione().some((x) => x.id === id)) ST.io.gestione = gestione().concat([prima]); disegnaElenco(); avvisaErrore(e); }
  _rileggi = true; controllaNovita();
}
// la finestra di questa sezione. `conferma(d)` (facoltativa) lavora A FINESTRA APERTA: rende il risultato e si chiude, oppure
// lancia un errore che si legge dentro, senza perdere quello che si era scritto. Invio conferma, tranne nelle rosse
function finestraComm({ titolo, icona, si, corpo, rossa = false, classe = "", no = true, conferma = null, clic = null, lavoro = "" }) {
  nascondiSuggerimento();
  const d = $("#dialogo");
  const p = _codaDialoghi.then(() => new Promise((fine) => {
    let occupata = false;
    d.className = (rossa ? "critico " : "") + classe;
    d.innerHTML = `<div class="d-testa"><span class="d-icona ${rossa ? "l-ko" : "l-acc"}">${ic(rossa ? "avviso" : icona)}</span><h3>${esc(titolo)}</h3></div>${corpo()}
      <div class="eh-comm-errore" hidden></div>
      <div class="d-pulsanti">${no ? `<button class="pul" data-comm-no>${ic("chiudi")}<span>${esc(t("annulla"))}</span></button>` : ""}<button class="pul ${rossa ? "critico" : "principale"}" data-comm-si>${ic(icona)}<span>${esc(si)}</span></button></div>`;
    const chiudi = (r) => { $("#velo").hidden = true; d.className = ""; d.onclick = null; document.removeEventListener("keydown", tasti, true); fine(r); };
    const errore = (x) => { const e = $(".eh-comm-errore", d); e.textContent = x; e.hidden = !x; };
    const vai = async () => {
      if (occupata) return;
      if (!conferma) { chiudi(true); return; }
      const b = $("[data-comm-si]", d), n = $("[data-comm-no]", d), sp = $("span", b);
      occupata = true; errore(""); b.classList.add("in-corso"); sp.textContent = lavoro || si; if (n) n.disabled = true;
      try { chiudi(await conferma(d)); }
      catch (e) { occupata = false; b.classList.remove("in-corso"); sp.textContent = si; if (n) n.disabled = false; const k = "errc_" + e.codice; errore(t(k) !== k ? t(k) : e.message); }
    };
    const tasti = (e) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); if (!occupata) chiudi(null); }
      else if (e.key === "Enter" && !rossa && !(e.target.closest && e.target.closest("button"))) { e.preventDefault(); e.stopPropagation(); vai(); }
    };
    document.addEventListener("keydown", tasti, true);
    d.onclick = (e) => {
      if (e.target.closest("[data-comm-si]")) vai();
      else if (e.target.closest("[data-comm-no]")) { if (!occupata) chiudi(null); }
      else if (clic && !occupata) clic(e, d);
    };
    _mostraDialogo(d);
    const primo = $("input", d) || $(rossa ? "[data-comm-no]" : "[data-comm-si]", d); primo.focus(); if (primo.select) primo.select();
  }));
  _codaDialoghi = p.catch(() => {});
  return p;
}
// il link personale, da copiare: si vede una volta sola. Dentro LASIT Marketing gli appunti passano dalla selezione del campo
function mostraLink(nome, email, j) {
  const testo = [j.in_coda ? t("mkt_co_l_email", { email }) : t("mkt_co_l_senza", { nome }), t("mkt_co_l_personale", { nome })].join(" ");
  return finestraComm({ titolo: t("mkt_co_l_titolo", { nome }), icona: "ok", si: t("mkt_co_fatto"), no: false, classe: "eh-comm-d",
    corpo: () => `<p>${esc(testo)}</p><div class="eh-comm-link"><label class="campo campo-d"><input readonly value="${esc(linkDi(j.chiave))}" aria-label="${esc(t("mkt_co_link"))}"></label>
      <button class="pul" data-comm-copia>${ic("link")}<span>${esc(t("mkt_co_copia"))}</span></button></div>`,
    clic: (e, d) => {
      const b = e.target.closest("[data-comm-copia]"); if (!b) return;
      const i = $("input", d); i.focus(); i.select();
      let ok = false; try { ok = document.execCommand("copy"); } catch (x) { /* resta selezionato: Ctrl+C */ }
      $("span", b).textContent = t(ok ? "mkt_co_copiato" : "mkt_co_copia_mano");
    } });
}
// (utente 2026-12-15) l'invito a LASIT Marketing: niente link da copiare, l'email è in coda
const mostraInvito = (nome, email) => dialogo({ tipo: "info", titolo: t("mkt_co_inv_fatto_t", { nome }), testo: t("mkt_co_inv_fatto", { email }), si: t("mkt_co_fatto") });
const codice = (c) => { const e = new Error(t("errc_" + c)); e.codice = c; return e; };
// crea il commerciale e mostra il link; rende {nome, email, ruolo} o null (serve anche alle tendine del responsabile).
// Riprovando dopo un errore di rete con gli stessi dati vale lo stesso `op`: mai due commerciali uguali
async function nuovoComm(soloCommerciale = false) {
  const v = { lingua: "en", ruolo: "" };
  let op = "", chiaveOp = "";
  const gruppo = (nome, voci, scelta) => `<div class="eh-lingue pr" data-comm-gruppo="${nome}">${voci.map(([k, et]) => `<button type="button" class="sigla ${k === scelta ? "l-acc scelta" : "spenta"}" data-comm-v="${esc(k)}" aria-pressed="${k === scelta}">${esc(et)}</button>`).join("")}</div>`;
  const campo = (k, et, obb, n) => `<label class="eh-campo"><span class="et">${esc(et)}${obb ? "<b>*</b>" : ""}</span><span class="campo"><input data-comm-c="${k}" maxlength="${n}" spellcheck="false" autocomplete="off"></span></label>`;
  const r = await finestraComm({ titolo: t("mkt_co_nuovo"), icona: "link", si: t("mkt_co_crea_si"), lavoro: t("mkt_co_crea_lavoro"), classe: "eh-comm-d",
    corpo: () => `<p>${esc(t("mkt_co_nuovo_testo"))}</p><div class="eh-comm-campi">${campo("nome", t("mkt_co_nome_cognome"), true, 120)}${campo("email", t("mkt_co_email"), soloCommerciale, 200)}${campo("paese", t("c_paese"), false, 80)}
      <div class="eh-campo"><span class="et">${esc(t("mkt_co_lingua_sua"))}</span>${gruppo("lingua", ORDINE_LINGUE.map((l) => [l, LINGUE[l]._nome]), v.lingua)}</div>
      ${soloCommerciale ? "" : `<div class="eh-campo"><span class="et">${esc(t("mkt_co_ruolo"))}</span>${gruppo("ruolo", [["", t("mkt_co_commerciale")], ["direzione", t("mkt_co_direzione_vede")]], "")}</div>`}</div>`,
    clic: (e) => {
      const b = e.target.closest("[data-comm-v]"); if (!b) return;
      const g = b.closest("[data-comm-gruppo]"); v[g.dataset.commGruppo] = b.dataset.commV;
      $$("[data-comm-v]", g).forEach((x) => { const s = x === b; x.className = "sigla " + (s ? "l-acc scelta" : "spenta"); x.setAttribute("aria-pressed", s); });
    },
    conferma: async (d) => {
      const c = Object.assign({}, v); $$("[data-comm-c]", d).forEach((i) => { c[i.dataset.commC] = i.value.trim(); });
      const rosso = (k, si) => { const i = $(`[data-comm-c="${k}"]`, d); i.closest(".eh-campo").classList.toggle("manca", si); if (si) i.focus(); };
      rosso("email", false); rosso("nome", !c.nome); if (!c.nome) throw codice("nome");
      const male = c.email ? !/^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/.test(c.email) : soloCommerciale;
      if (male) { rosso("email", true); throw codice("email_formato"); }
      const k = JSON.stringify(c); if (k !== chiaveOp) { chiaveOp = k; op = nuovoOp(); }
      try { return Object.assign(c, { j: await chiama("nuovo_commerciale", Object.assign({ op }, c)) }); }
      catch (e) { if (e.codice === "email_doppia" || e.codice === "email_formato") rosso("email", true); throw e; }
    } });
  if (!r) return null;
  if (ST.io) {
    if (ST.io.gestione && !ST.io.gestione.some((x) => x.id === r.j.id)) ST.io.gestione = ST.io.gestione.concat([{ id: r.j.id, nome: r.nome, email: r.email, paese: r.paese, lingua: r.lingua, ruolo: r.ruolo, attivo: true, invito: !!r.j.invito, richieste: 0 }]);
    if (!r.ruolo && r.email && !(ST.io.commerciali || []).some((x) => x.email === r.email)) ST.io.commerciali = (ST.io.commerciali || []).concat([{ nome: r.nome, email: r.email }]).sort((a, b) => a.nome.localeCompare(b.nome));
    if (ST.pagina === "elenco") disegnaElenco();
  }
  _rileggi = true; controllaNovita();
  // risposta da una ripetizione molto tarda: la chiave non si conserva
  if (r.j.invito) await mostraInvito(r.nome, r.email);
  else if (r.j.chiave) await mostraLink(r.nome, r.email, r.j);
  else await dialogo({ tipo: "avviso", titolo: t("mkt_co_creato"), testo: t("mkt_co_creato_testo", { nome: r.nome }), si: t("ok") });
  return { nome: r.nome, email: r.email, ruolo: r.ruolo };
}
async function nuovoLinkComm(id) {
  const c = gestione().find((x) => x.id === id); if (!c) return;
  if (!c.attivo) { dialogo({ tipo: "avviso", titolo: t("mkt_co_nl_spento_t", { nome: c.nome }), testo: t("mkt_co_nl_spento"), si: t("ok") }); return; }
  const op = nuovoOp();
  const testo = c.invito ? t("mkt_co_inv_testo") + (c.da_lm ? "" : " " + t("mkt_co_inv_link")) : t(c.email ? "mkt_co_nl_testo" : "mkt_co_nl_senza");
  const j = await finestraComm({ titolo: t(c.invito ? "mkt_co_inv_titolo" : "mkt_co_nl_titolo", { nome: c.nome }), icona: "link", si: t(c.invito ? "mkt_co_inv_si" : "mkt_co_crea"), lavoro: t(c.invito ? "mkt_co_inv_lavoro" : "mkt_co_creo"),
    corpo: () => `<p>${esc(testo)}</p>`, conferma: () => chiama("nuovo_link", { id, op }) });
  if (!j) return;
  if (j.invito) await mostraInvito(c.nome, c.email);
  else if (j.chiave) await mostraLink(c.nome, c.email, j);
  else await dialogo({ tipo: "avviso", titolo: t("mkt_co_creato"), testo: t("mkt_co_creato_testo", { nome: c.nome }), si: t("ok") });
}
function clicCommerciali(el) {
  if (el.closest("#b-nuovo-comm")) { nuovoComm(); return true; }
  const a = el.closest("[data-comm-attiva]"); if (a) { attivaComm(a.dataset.commAttiva); return true; }
  const l = el.closest("[data-comm-link]"); if (l) { nuovoLinkComm(l.dataset.commLink); return true; }
  const x = el.closest("[data-comm-elimina]"); if (x) { eliminaComm(x.dataset.commElimina); return true; }
  return false;
}

/* ---------------------------------------------------------------------------------------- azioni */
async function apriRichiesta(id) {
  // (utente 2026-12-02) tornando a "Le mie fiere" si vede la sezione di QUESTA fiera (aperta da una notifica, da Tutte
  // le fiere o dal calendario): non deve sparire perché l'interruttore era rimasto su un'altra sezione
  const sx = ((ST.io && ST.io.richieste) || []).find((x) => x.id === id);
  if (sx && cassettoDi(sx) !== (ST.cassetto || "attive")) { ST.cassetto = cassettoDi(sx); ST.cassettoScelto = false; ST.filtro = null; }
  // da dentro una richiesta (es. "Nuova richiesta" mentre se ne guarda un'altra, utente 2026-11-25): prima le modifiche
  // non salvate, come per "Le mie fiere"; poi la nuova si disegna al posto di quella, senza passare dall'elenco
  const gia = ST.pagina === "richiesta";
  if (gia && daSalvare()) {
    const via = await domanda(t("esci_titolo"), t("esci_domanda"), t("esci_si"));
    if (!via) return;
  }
  // l'ultima apertura chiesta vince: se mentre si aspetta il motore si apre altro (es. "Nuova richiesta" e si comincia
  // a scrivere), la risposta in ritardo non sostituisce più il modulo (revisione 2026-11-27)
  const mia = ST.apertura = (ST.apertura || 0) + 1;
  try {
    if (id) {
      // il dettaglio è già arrivato con l'elenco (io completo): si apre SUBITO; dal motore (3-4 s) solo se manca
      const pronto = ST.dettagli && ST.dettagli[id];
      const j = pronto ? JSON.parse(JSON.stringify(pronto)) : await chiama("leggi", { id });
      if (ST.apertura !== mia) return;
      ST.richiesta = j.richiesta; ST.eventi = conAttesa(id, j.eventi);
      ST.vistoPrima = daQuando(visti(), id);       // le novità restano segnate 3 s (programmaLetta), poi lette
      segnaVisto(id, ST.eventi);
    } else { ST.richiesta = { id: null, stato: "inviata", dati: vuota() }; ST.eventi = []; }
    // (debug 2026-12-02) i caricamenti delle ALTRE fiere restano (un file non caricato si vedeva più, né si riprovava)
    ST.caricamenti = (ST.caricamenti || []).filter((c) => c.rid && c.rid !== id); ST.lettura = null;
    // (utente 2026-12-02) i campi compilati dall'IA restano segnati (dati.ia, salvati): prima solo finché la pagina era aperta
    ST.letti = Object.assign({}, (ST.richiesta.dati || {}).ia || {});
    // il CRM di questa fiera (2026-11-30): il collegamento salvato, i candidati dell'ultima ricerca
    ST.crm = { collegata: String((id && ST.richiesta.crm) || ""), candidati: null, stato: "", chiave: "", pagine: (ST.crm && ST.crm.pagine) || {} };
    // la BASE del modulo: i dati da cui parte (al salvataggio il motore unisce le modifiche dei colleghi, unisci_)
    ST.base = id ? JSON.parse(JSON.stringify(ST.richiesta.dati || {})) : null;
    const dati = Object.assign(vuota(), ST.richiesta.dati);
    $("#p-richiesta")._html = null;
    ST.pagina = "richiesta";
    disegnaRichiesta(dati);
    segnaLetti();
    ST.salvato = JSON.stringify(leggiModulo());
    aggiornaLato();
    crmAvvio();
    if (gia) { $("#p-richiesta").scrollTop = 0; apri($$(".scheda", $("#p-richiesta"))); }
    else cambiaPagina($("#p-elenco"), $("#p-richiesta"), () => ST.pagina === "richiesta");
  } catch (e) { if (ST.apertura === mia) avvisaErrore(e); }
}
// Il commerciale elimina una sua fiera (utente 2026-11-26): dopo la conferma sparisce SUBITO dall'elenco e il motore la
// toglie anche dal pannello del marketing. Se il motore dice di no, la fiera torna al suo posto con l'errore.
async function eliminaFiera(id) {
  const x = ((ST.io && ST.io.richieste) || []).find((r) => r.id === id);
  if (!x) return;
  const nome = [x.fiera, x.edizione].filter(Boolean).join(" ");
  const condivisa = (x.persone || []).length > 1;      // ci lavorano anche altri: sparisce anche per loro
  if (!await domanda(t("elimina_titolo"), t(condivisa ? "elimina_testo_condivisa" : "elimina_testo", { nome }), t("elimina_si"))) return;
  await togliDallElenco(id, "elimina");
}
// Esce da una fiera a cui partecipa (utente 2026-11-27): sparisce SUBITO dalle sue fiere, gli altri continuano; può
// rientrare da "Tutte le fiere"
async function lasciaFiera(id) {
  const x = ((ST.io && ST.io.richieste) || []).find((r) => r.id === id);
  if (!x) return;
  const nome = [x.fiera, x.edizione].filter(Boolean).join(" ");
  if (!await domanda(t("lascia_titolo"), t("lascia_testo", { nome }), t("lascia_si"))) return;
  await togliDallElenco(id, "lascia");
}
async function togliDallElenco(id, azione) {
  const prima = ST.io.richieste, primaTutte = ST.io.tutte;
  ST.io.richieste = prima.filter((r) => r.id !== id);
  // (2026-12-03) anche il proprio nome via dai partecipanti della scheda (prima restava fino alla rilettura)
  const io = ST.io.commerciale && ST.io.commerciale.nome;
  if (primaTutte) ST.io.tutte = azione === "lascia" ? primaTutte.map((r) => (r.id === id ? Object.assign({}, r, { tua: false, partecipanti: (r.partecipanti || []).filter((n) => n !== io) }) : r))
    : primaTutte.filter((r) => r.id !== id);
  disegnaElenco(); disegnaBarra();
  try { await chiama(azione, { id }); if (ST.dettagli) delete ST.dettagli[id]; }
  catch (e) { ST.io.richieste = prima; ST.io.tutte = primaTutte; _rileggi = true; disegnaElenco(); disegnaBarra(); avvisaErrore(e); }
}
// "Partecipa" da Tutte le fiere (entrata libera, utente 2026-11-27): il pulsante lavora finché il motore non risponde,
// poi la fiera è fra le proprie e si apre. Quello che c'è già non conta come novità.
async function partecipa(id, b) {
  if (b) { b.disabled = true; b.classList.add("occupato"); }
  try {
    const j = await chiama("partecipa", { id });
    // il motore manda già la fiera: si apre SUBITO; elenco e "Tutte le fiere" si rileggono dopo, in fondo
    if (j.dettaglio) {
      ST.dettagli[id] = j.dettaglio;
      ST.io.richieste = [j.sommario].concat((ST.io.richieste || []).filter((r) => r.id !== id));
      const io = ST.io.commerciale && ST.io.commerciale.nome, con = (l) => ((l || []).includes(io) ? l : (l || []).concat([io]));
      ST.io.tutte = (ST.io.tutte || []).map((r) => (r.id === id ? Object.assign({}, r, { tua: true, partecipanti: r.organizza === io ? r.partecipanti : con(r.partecipanti) }) : r));
    } else applicaIo(await chiama("io", { completo: true }));
    segnaVisto(id, (ST.dettagli[id] || {}).eventi);
    if (ST.vista === "tutte") ST.vista = "mie";      // dal calendario si torna al calendario
    disegnaElenco();
    await apriRichiesta(id);
    aggiornaElenco();
  } catch (e) {
    if (b && b.isConnected) { b.disabled = false; b.classList.remove("occupato"); }
    avvisaErrore(e);
  }
}
async function tornaElenco() {
  if (daSalvare()) {
    const via = await domanda(t("esci_titolo"), t("esci_domanda"), t("esci_si"));
    if (!via) return;
  }
  ST.pagina = "elenco"; ST.richiesta = null;
  disegnaBarra();
  // l'elenco si ridisegna SUBITO con quello che si sa già (utente 2026-11-26: il pallino della fiera appena letta
  // restava finché non rispondeva il motore, 3-4 s, e sembrava non sparire); poi la rilettura lo aggiorna
  disegnaElenco();
  cambiaPagina($("#p-richiesta"), $("#p-elenco"), () => ST.pagina === "elenco");
  aggiornaElenco();
}
async function aggiornaElenco() {
  // (debug 2026-12-02) una rilettura COMPLETA col controllo delle novità (aggiorna anche la fiera aperta), non un "io"
  // a parte che aggiornava la firma e faceva saltare al controllo dopo le novità arrivate nel frattempo
  _rileggi = true;
  if (!_controllo) await controllaNovita();
}
// Ogni 20 s (e quando si torna sulla pagina): "è cambiato qualcosa?" con una chiamata leggerissima; se sì si rileggono
// l'elenco e la richiesta aperta (stato, cronologia, versioni). Il modulo che si sta scrivendo NON si tocca.
let _firma = null, _controllo = false, _rileggi = false;   // _rileggi: al prossimo controllo tutto, anche a fogli uguali
// i dati di `io` appena arrivati: elenco, dettagli e firma ("com'erano i fogli") per il controllo successivo
function applicaIo(j) {
  ST.io = j; testiDelRuolo(marketing() ? "mk_" : ""); ST.dettagli = j.dettagli || {};
  if (j.firma) _firma = j.firma;
  if (j.dettagli) salvaIo(j);                    // per aprire SUBITO la prossima volta (ioSalvato)
  inizializzaVisti(); disegnaElenco(); disegnaBarra(); disegnaCampanella();
}
// (utente 2026-12-10: "possono utilizzarla tutti in contemporanea") la fiera aperta qui è stata eliminata da un altro:
// si torna all'elenco e lo si dice (prima restava sullo schermo e ci si lavorava a vuoto)
function fieraSparita() {
  const f = leggiModulo().fiera || {}, nome = [f.nome, f.edizione].filter(Boolean).join(" ");
  ST.pagina = "elenco"; ST.richiesta = null;
  disegnaBarra(); disegnaElenco();
  cambiaPagina($("#p-richiesta"), $("#p-elenco"), () => ST.pagina === "elenco");
  dialogo({ tipo: "avviso", titolo: t("mkt_sparita_titolo"), testo: t("mkt_sparita_testo", { nome }), si: t("ok") });
}
// LIVE (utente 2026-11-26): UNA chiamata sola, `io` con la firma che la pagina conosce; se nei fogli non è cambiato
// niente il motore risponde subito "uguale", se no manda già elenco e dettagli. Con la fiera aperta si aggiornano
// anche stato, cronologia e versioni. Il modulo che si sta scrivendo NON si tocca.
async function controllaNovita() {
  if ((!ST.chiave && !LM.dentro) || _controllo || ST.invio || ST.pagina === "accesso") return;
  _controllo = true;
  const forza = _rileggi || !ST.io; _rileggi = false;
  const gen = _scritture;
  try {
    const j = await chiama("io", { completo: true, firma_nota: forza ? "" : (_firma || "") });
    // (debug 2026-12-02) partita prima di una scrittura (o mentre una è in volo): dati vecchi, si scarta e si rilegge
    if (ST.io && (_scritture !== gen || _inVolo > 0)) { _rileggi = true; return; }
    if (j.uguale) { moduloDeiColleghi(); return; }
    if (!ST.io) { avviaConIo(j); return; }        // il primo caricamento era fallito: si riparte da qui (prima, elenco vuoto per sempre)
    applicaIo(j);
    const id = ST.pagina === "richiesta" && ST.richiesta && ST.richiesta.id;
    if (id && direzione() && !(j.tutte || []).some((x) => x.id === id)) { fieraSparita(); return; }
    let d = id && ST.dettagli[id];
    // (2026-12-10) un'archiviata aperta da marketing o direzione: il suo dettaglio non arriva con l'elenco, si legge
    if (id && !d && direzione()) {
      d = await chiama("leggi", { id }).catch(() => null);
      if (!ST.richiesta || ST.richiesta.id !== id || _scritture !== gen || _inVolo > 0) { _rileggi = true; return; }
    }
    if (d) {
      ST.eventi = conAttesa(id, d.eventi); ST.richiesta.stato = d.richiesta.stato; ST.richiesta.aggiornata = d.richiesta.aggiornata;
      const primaPers = JSON.stringify([ST.richiesta.persone, !!ST.richiesta.senza]);
      ST.richiesta.persone = d.richiesta.persone; ST.richiesta.senza = d.richiesta.senza;   // chi è entrato o uscito nel frattempo
      const primaAppr = ST.richiesta.approvazione;
      ST.richiesta.approvazione = d.richiesta.approvazione; ST.richiesta.archiviata = d.richiesta.archiviata;   // approvata o no nel frattempo
      const primaServer = ST.richiesta.server; ST.richiesta.server = d.richiesta.server;           // cartelle create nel frattempo
      // (2026-11-30) stato della fiera e dei materiali: se si aprono i materiali (iscritta) la sezione si ridisegna
      const primaAperti = !!ST.richiesta.materiali_aperti, primaFase = ST.richiesta.fase + "|" + ST.richiesta.iscrizione + "|" + ST.richiesta.motivo_archivio;
      aggiornaStatoDa(d.richiesta);
      if (!primaAperti && ST.richiesta.materiali_aperti && $("#sez-materiali")) morph($("#sez-materiali"), materialiSezioneHTML(leggiModulo()));
      segnaVisto(id, ST.eventi);                  // arrivate mentre la si guarda: segnate ora, viste all'uscita
      moduloDeiColleghi();
      aggiornaFile();
      if (primaAppr !== ST.richiesta.approvazione || primaServer !== ST.richiesta.server || primaPers !== JSON.stringify([ST.richiesta.persone, !!ST.richiesta.senza])
        || primaFase !== ST.richiesta.fase + "|" + ST.richiesta.iscrizione + "|" + ST.richiesta.motivo_archivio) aggiornaLato();
    }
  } catch (e) {
    if (e.codice === "accesso") {                  // link spento o rifatto: via le fiere salvate, si chiede il link
      try { localStorage.removeItem(IO_LS()); } catch (e2) { /* niente */ }
      ST.io = null; mostraAccesso(); return;
    }
    if (forza) _rileggi = true; /* si riprova al giro dopo */
  }
  finally { _controllo = false; }
}
// Un collega della fiera condivisa ha salvato: se qui non c'è niente da salvare e non si sta scrivendo in un campo, il
// modulo mostra subito i suoi dati (revisione 2026-11-27: prima restavano quelli dell'apertura fino a riaprirla). Si
// guarda a ogni giro del controllo: se in quel momento si stava scrivendo, ci si riprova al giro dopo.
function moduloDeiColleghi() {
  const id = ST.pagina === "richiesta" && ST.richiesta && ST.richiesta.id, d = id && ST.dettagli[id];
  if (!d || !d.richiesta.dati || ST.invio || daSalvare()) return;
  if (ugualiDati(d.richiesta.dati, ST.base)) return;
  const a = document.activeElement;
  if (a && a.matches && a.matches("#p-richiesta input, #p-richiesta textarea") && a.id !== "commento") return;
  if (tendina && tendina.id) return;                                  // una tendina del modulo aperta
  ST.richiesta.dati = d.richiesta.dati;
  ridisegnaModulo(d.richiesta.dati);
}
// un controllo ogni 2 s con la pagina davanti, ogni 15 s quando è dietro altre finestre o ridotta a icona (prima si
// fermava: le novità comparivano solo riaprendo l'app); tornandoci, un controllo subito
const pausa = (ms) => new Promise((r) => setTimeout(r, ms));
(async function giroLive() {
  for (;;) {
    const inizio = Date.now();
    await controllaNovita();
    await pausa(Math.max(500, (document.hidden || !LM.visibile ? 15000 : 2000) - (Date.now() - inizio)));
  }
})();
document.addEventListener("visibilitychange", () => { if (!document.hidden) controllaNovita(); });
function annullaTradotto() {
  // (debug 2026-12-02) quando tocca a QUESTO dialogo (prima: subito, e con un altro in coda si rinominava quello)
  const prima = _codaDialoghi;
  prima.then(() => setTimeout(() => { const n = $('#dialogo [data-r="no"] span'); if (n) n.textContent = t("annulla"); }, 0));
}
function domanda(titolo, testo, si) {
  annullaTradotto();
  return dialogo({ tipo: "domanda", titolo, testo, si });
}
async function salva() {
  const d = leggiModulo(), nuova = !ST.richiesta.id;
  // i campi obbligatori vuoti si segnano in rosso e si dice quali sono; il primo prende il cursore
  const m = mancanti(d), mkNuova = nuova && marketing();
  if (mkNuova) ST.richiesta.respManca = !ST.richiesta.resp;
  $$("#p-richiesta [data-fc]").forEach((l) => l.classList.toggle("manca", m.includes(l.dataset.fc)));
  if (m.length || (mkNuova && !ST.richiesta.resp)) {
    aggiornaLato();
    const campi = [mkNuova && !ST.richiesta.resp ? t("mkt_resp") : "", m.length ? nomiCampi(m) : ""].filter(Boolean).join(", ");
    await dialogo({ tipo: "avviso", titolo: t("err_titolo"), testo: t("err_obbligatori", { campi }), si: t("ok") });
    const primo = m.length ? $(`[data-f="${m[0]}"]`) : $("[data-resp-nuova]"); if (primo) primo.focus();
    return;
  }
  if (d.fiera.fine < d.fiera.inizio) {
    const l = $('#p-richiesta [data-fc="fiera.fine"]'); if (l) l.classList.add("manca");
    await dialogo({ tipo: "avviso", titolo: t("err_titolo"), testo: t("err_date_ordine"), si: t("ok") });
    return;
  }
  // Revisione 2026-11-27. (1) Tutto si lega alla fiera di PARTENZA (`rq`): se nel frattempo se ne apre un'altra, la
  // risposta non tocca quella (prima poteva sovrascriverla al salvataggio dopo). (2) Si manda la `base` (i dati da cui
  // il modulo è partito): il motore tiene anche le modifiche dei colleghi della fiera condivisa. (3) Quello che si
  // scrive DURANTE il salvataggio resta "da salvare" (prima risultava salvato senza esserlo). (4) I file in coda partono
  // DOPO, senza tenere "Saving…" acceso per minuti. (5) Una fiera nuova rimandata dopo una risposta persa usa lo stesso
  // `op`: il motore non ne crea una seconda.
  const rq = ST.richiesta, inviati = JSON.stringify(d);
  if (nuova && (!ST.opNuova || ST.opNuova.per !== rq)) ST.opNuova = { per: rq, op: nuovoOp() };
  ST.invio = true; aggiornaLato();
  try {
    const crm = nuova && ST.crm ? ST.crm.collegata || "" : undefined;       // la fiera del CRM trovata prima di inviare
    // (2026-12-10) il marketing crea la fiera PER un commerciale (o senza responsabile): già attiva, non una proposta
    const r = mkNuova ? await chiama("nuova_fiera", Object.assign({ dati: d, op: ST.opNuova.op, crm }, rq.resp === "nessuno" ? { senza: true } : { email: rq.resp }))
      : await chiama("salva", { id: rq.id, dati: d, base: nuova ? null : (ST.base || rq.dati || null), op: nuova ? ST.opNuova.op : nuovoOp(), crm });
    if (nuova && crm) rq.crm = crm;
    if (mkNuova) {
      const ora = new Date().toISOString();
      Object.assign(rq, { approvazione: "", fase: "attiva", iscrizione: "iscritta", materiali_aperti: true, senza: rq.resp === "nessuno",
        persone: r.responsabile ? [r.responsabile] : [], creata: ora, aggiornata: ora });
      ST.opNuova = null; ST.cassettoT = "attive"; ST.filtro = null;
    } else if (nuova) { ST.opNuova = null; rq.approvazione = "proposta"; ST.cassetto = "proposte"; }   // nasce proposta (2026-11-30)
    rq.id = r.id;
    const qui = ST.richiesta === rq && ST.pagina === "richiesta";
    if (r.dati) rq.dati = r.dati;
    if (qui) {
      const ora = JSON.stringify(leggiModulo()), scritto = ora !== inviati;
      if (nuova) {
        // la fiera nuova diventa "esistente" (pulsanti, allegati dei materiali): si ridisegna dal modulo ATTUALE, così
        // anche quello scritto durante il salvataggio resta (il motore tiene gli id dei materiali della pagina)
        const attuale = Object.assign(vuota(), leggiModulo());
        $("#p-richiesta")._html = null; conTestiInCorso(() => disegnaRichiesta(attuale));
        ST.base = r.dati || d; ST.salvato = inviati;
      } else if (!scritto && r.dati && !ugualiDati(r.dati, d)) {
        // il motore ha unito le modifiche di un collega (o tenuto un materiale con consegne): il modulo le mostra
        ridisegnaModulo(r.dati);
      } else {
        ST.base = scritto ? d : (r.dati || d); ST.salvato = inviati;
      }
      avvisoBarra(nuova ? t("inviata_ok") : t("salvata_ok"));
    }
    // i file scelti prima di avere l'id (fiera nuova) partono ADESSO, ognuno per conto suo
    ST.caricamenti.filter((c) => c.stato === "coda" && !c.rid && c.per === rq).forEach((voce) => { voce.rid = r.id; carica(voce).catch(() => {}); });
    // e i documenti trascinati sulle cartelle prima dell'invio: adesso vanno sul server (il servizio crea le cartelle)
    (ST.suServer || []).filter((v) => v.stato === "coda" && !v.rid && v.per === rq).forEach((v) => { v.rid = r.id; caricaSulServer(v); });
    // la rilettura: se non risponde non è un errore (il salvataggio è fatto; la rifà il controllo delle novità)
    chiama("leggi", { id: r.id }).then((j) => {
      if (ST.richiesta !== rq) return;
      Object.assign(rq, { stato: j.richiesta.stato, aggiornata: j.richiesta.aggiornata, creata: j.richiesta.creata, persone: j.richiesta.persone, senza: j.richiesta.senza, mia: j.richiesta.mia,
        approvazione: j.richiesta.approvazione, archiviata: j.richiesta.archiviata, server: j.richiesta.server, crm: j.richiesta.crm });
      ["fase", "iscrizione", "motivo_archivio", "bloccata", "materiali_aperti", "lavoro", "fasi"].forEach((k) => { rq[k] = j.richiesta[k]; });
      ST.eventi = conAttesa(r.id, j.eventi); aggiornaFile();
    }).catch(() => { _rileggi = true; });
    aggiornaElenco();
  } catch (e) { if (ST.richiesta === rq) avvisaErrore(e); }
  finally {
    ST.invio = false; aggiornaLato();
    if (ST.risalva) { const x = ST.risalva; ST.risalva = null; if (x === ST.richiesta && ST.pagina === "richiesta" && daSalvare()) setTimeout(salva, 0); }
  }
}
// (debug 2026-12-02) gli stessi dati con le chiavi in un altro ordine (il motore le riordina) NON sono "diversi": prima
// ogni salvataggio ridisegnava tutta la pagina e il commento che si stava scrivendo spariva
function canonico(v) {
  if (Array.isArray(v)) return v.map(canonico);
  if (v && typeof v === "object") { const o = {}; Object.keys(v).sort().forEach((k) => { o[k] = canonico(v[k]); }); return o; }
  return v;
}
const ugualiDati = (a, b) => JSON.stringify(canonico(a || {})) === JSON.stringify(canonico(b || {}));
// (debug 2026-12-02) i testi che si stanno scrivendo FUORI dal modulo (commento, risposte al marketing) e il cursore
// restano anche quando la pagina della fiera si ridisegna
function conTestiInCorso(fn) {
  const c = $("#commento"), testi = {};
  const commento = c ? c.value : "", fuoco = document.activeElement, idFuoco = fuoco && (fuoco.id || (fuoco.dataset && fuoco.dataset.rispostaTesto));
  const sel = fuoco && typeof fuoco.selectionStart === "number" ? [fuoco.selectionStart, fuoco.selectionEnd] : null;
  $$("[data-risposta-testo]").forEach((x) => { if (x.value) testi[x.dataset.rispostaTesto] = x.value; });
  fn();
  const c2 = $("#commento"); if (c2 && commento && !c2.value) c2.value = commento;
  Object.entries(testi).forEach(([k, v]) => { const x = $(`[data-risposta-testo="${CSS.escape(k)}"]`); if (x && !x.value) x.value = v; });
  if (idFuoco) {
    const f = $("#" + CSS.escape(idFuoco)) || $(`[data-risposta-testo="${CSS.escape(idFuoco)}"]`);
    if (f && document.activeElement !== f) { f.focus({ preventScroll: true }); if (sel && f.setSelectionRange) try { f.setSelectionRange(sel[0], sel[1]); } catch (e) { /* non è un campo di testo */ } }
  }
}
// Il modulo ridisegnato con i dati del motore (unione con le modifiche dei colleghi), restando dove si era nella pagina
function ridisegnaModulo(dati) {
  const p = $("#p-richiesta"), su = p.scrollTop, fuori = document.scrollingElement ? document.scrollingElement.scrollTop : 0;
  p._html = null;
  conTestiInCorso(() => disegnaRichiesta(Object.assign(vuota(), dati)));
  ST.base = dati; ST.salvato = JSON.stringify(leggiModulo());
  p.scrollTop = su; if (document.scrollingElement) document.scrollingElement.scrollTop = fuori;
}
// Il commento compare SUBITO in cronologia e il campo si svuota (utente 2026-11-27: "ci mette qualche secondo"; REGOLE
// 19): prima si aspettavano salvataggio (con le traduzioni) e rilettura, 6-9 s. Finché il motore non lo restituisce, il
// commento resta "in attesa" e ogni rilettura lo tiene sullo schermo; se il motore dice di no, il testo torna nel campo.
async function commenta() {
  const el = $("#commento"), testo = el.value.trim();
  if (!testo || !ST.richiesta || !ST.richiesta.id) return;
  const id = ST.richiesta.id;
  const locale = { id: "locale-" + Date.now(), richiesta: id, quando: new Date().toISOString(),
    chi: chiSono(), tipo: "commento", testo };
  ST.inAttesa.push(locale);
  el.value = "";
  ST.eventi = ST.eventi.concat([locale]);
  aggiornaLato();
  try {
    // con l'op i tentativi automatici non creano doppioni (revisione 2026-11-27); (debug 2026-12-02) e anche il commento
    // rimandato a mano dopo "nessuna risposta" (forse era arrivato) usa lo STESSO op se il testo è lo stesso
    if (!ST.opCommento || ST.opCommento.id !== id || ST.opCommento.testo !== testo) ST.opCommento = { id, testo, op: nuovoOp() };
    await chiama("commento", { id, testo, op: ST.opCommento.op });
    ST.opCommento = null;
  } catch (e) {
    ST.inAttesa = ST.inAttesa.filter((x) => x !== locale);
    if (ST.pagina === "richiesta" && ST.richiesta && ST.richiesta.id === id) {
      ST.eventi = ST.eventi.filter((x) => x !== locale);
      const c = $("#commento"); if (c && !c.value.trim()) c.value = testo;
      aggiornaLato();
      avvisaErrore(e);
    } else {
      // si è già passati a un'altra fiera: il testo non si perde, si ridà in un dialogo
      dialogo({ tipo: "errore", titolo: t("err_titolo"), testo: e.message, campo: testo, si: t("ok") });
    }
    return;
  }
  // scritto: la rilettura che fallisce NON è un errore (prima toglieva il commento e lo rimetteva nel campo: doppione)
  try {
    const j = await chiama("leggi", { id });
    if (ST.pagina === "richiesta" && ST.richiesta && ST.richiesta.id === id) {
      ST.eventi = conAttesa(id, j.eventi); ST.richiesta.aggiornata = j.richiesta.aggiornata; aggiornaLato();
    }
  } catch (e) { _rileggi = true; }
}
// gli eventi arrivati dal motore + i commenti propri ancora in attesa (quelli che il motore ha già restituito escono)
function conAttesa(id, eventi) {
  // (2026-12-02) non solo i commenti: anche risposte e approvazioni mostrate SUBITO restano finché il motore non le ha
  // (stesso tipo, chi, testo, materiale e versione); e un file appena eliminato non ricompare (ST.tolti)
  const arrivato = (p) => eventi.some((e) => e.tipo === p.tipo && e.chi === p.chi && String(e.testo || "") === String(p.testo || "")
    && (p.materiale === undefined || String(e.materiale) === String(p.materiale))
    && (p.versione === undefined || Number(e.versione) === Number(p.versione))
    && Date.parse(e.quando) >= Date.parse(p.quando) - 300000);
  ST.inAttesa = ST.inAttesa.filter((p) => p.richiesta !== id || !arrivato(p));
  const resto = ST.inAttesa.filter((p) => p.richiesta === id);
  const tolti = ST.tolti || new Set();
  const out = tolti.size ? eventi.filter((e) => !tolti.has(e.id)) : eventi;
  return resto.length ? out.concat(resto) : out;
}

/* ---------------------------------------------------------------------------------------- eventi della pagina */
let _allegaA = null, _consegnaA = null;      // per quale materiale si scelgono i file: allegato (commerciale) o consegna (marketing)
function lega() {
  document.addEventListener("click", (e) => {
    const el = e.target;
    const tm = el.closest('[data-int="tema"] button');
    if (tm) { const i = scegliInterruttore(tm.closest("[data-int]"), tm); if (i !== null) scegliTema(i === 1); return; }
    const fl = el.closest("#p-elenco [data-filtro]"); if (fl) { ST.filtro = fl.dataset.filtro || null; disegnaElenco(); return; }
    // la campanella (2026-12-01)
    // (utente 2026-12-02) il cestino accanto a un file: conferma, poi via dal server e da Expo Hub
    const tf = el.closest("[data-togli-file]");
    if (tf && ST.richiesta && ST.richiesta.id) { togliFile(ST.richiesta.id, tf.dataset.togliFile); return; }
    // (utente 2026-12-02) "non caricato": un clic riprova il caricamento di quel file
    const rp = el.closest("[data-riprova]");
    if (rp) { const v = ST.caricamenti.find((x) => x.id === rp.dataset.riprova); if (v && v.stato === "errore" && v.rid) { carica(v).catch(() => {}); aggiornaFile(); } return; }
    if (el.closest("#b-campanella")) { nascondiSuggerimento(); _campanella = !_campanella; disegnaBarra(); disegnaCampanella(); return; }
    if (el.closest("#b-tutte-lette")) { tutteLette(); return; }
    const nt = el.closest("[data-notifica]"); if (nt) { apriDallaCampanella(nt.dataset.notifica, nt.dataset.ev); return; }
    if (_campanella && !el.closest("#campanella")) chiudiCampanella();
    const chk = el.closest("#p-richiesta [data-check]"); if (chk) { nascondiSuggerimento(); vaiAllaVoce(chk.dataset.check); return; }
    if (el.closest("#b-nuova") || el.closest("[data-nuova]")) { if (!direzione() || marketing()) apriRichiesta(null); return; }
    if (el.closest("#b-installa")) { nascondiSuggerimento(); installaApp(); return; }
    const el_ = el.closest("[data-elimina]"); if (el_) { eliminaFiera(el_.dataset.elimina); return; }
    const la = el.closest("[data-lascia]"); if (la) { lasciaFiera(la.dataset.lascia); return; }
    const pa = el.closest("[data-partecipa]"); if (pa) { partecipa(pa.dataset.partecipa, pa); return; }
    // (2026-12-02) DIREZIONE: scheda di Tutte le fiere, Proposte / Attive / Archiviate, decisione e responsabile
    const fps = el.closest("#p-elenco [data-fps]");
    if (fps) {
      nascondiSuggerimento();
      const k = fps.dataset.fps;
      apriTendina(fps, { scelte: scelteFPS(k), multipla: true }, (v) => {
        const sc = filtriPS()[k];
        ST.filtriPS[k] = sc.includes(v) ? sc.filter((x) => x !== v) : sc.concat([v]);
        salvaFPS(); disegnaElenco();
      });
      // più larga del pulsante: i nomi dei settori sono lunghi ("Industria generale e subfornitura")
      const m = $("#menu"); if (m) m.style.width = `${Math.max(parseFloat(m.style.width) || 0, 290)}px`;
      return;
    }
    if (el.closest("#p-elenco [data-fps-via]")) { nascondiSuggerimento(); ST.filtriPS = { paese: [], settore: [] }; salvaFPS(); disegnaElenco(); return; }
    const cst = el.closest('[data-int="cassettot"] button');
    if (cst) { const i = scegliCassetto(cst); if (i !== null) { ST.cassettoT = CASSETTI[i]; ST.filtro = null; setTimeout(disegnaElenco, 180); } return; }
    const dap = el.closest("#p-richiesta [data-dir-approva]");
    if (dap) { nascondiSuggerimento(); apriTendina(dap, { scelte: [["iscritta", t("dir_appr_iscritta"), false], ["attesa", t("dir_appr_attesa"), false]] }, (v) => approvazioneDir("approvata", v)); return; }
    if (el.closest("#p-richiesta [data-dir-boccia]")) { nascondiSuggerimento(); approvazioneDir("bocciata"); return; }
    if (el.closest("#p-richiesta [data-dir-rimetti]")) { nascondiSuggerimento(); approvazioneDir("proposta"); return; }
    const dar = el.closest("#p-richiesta [data-dir-archivia]"); if (dar) { nascondiSuggerimento(); archiviaDir(dar.dataset.dirArchivia === "1"); return; }
    const del = el.closest("#p-richiesta [data-dir-elimina]"); if (del) { nascondiSuggerimento(); eliminaDir(del.dataset.dirElimina); return; }
    // (2026-12-10) MARKETING: responsabile della fiera nuova, domanda, consegna, allegati
    const rn = el.closest("#p-richiesta [data-resp-nuova]");
    if (rn) {
      const rq = ST.richiesta;
      if (ST.invio) return;
      apriTendina(rn, { scelte: commercialiScelta("", rq.resp).concat([["nessuno", t("mkt_resp_nessuno"), rq.resp === "nessuno"], ["__nuovo__", t("mkt_co_piu"), false]]) },
        async (v) => { if (v === "__nuovo__") { const c = await nuovoComm(true); if (!c) return; v = c.email; } rq.resp = v; rq.respManca = false; if (ST.richiesta === rq) aggiornaLato(); });
      return;
    }
    const chd = el.closest("#p-richiesta [data-chiedi]"); if (chd) { apriDomanda(chd.dataset.chiedi); return; }
    const csn = el.closest("#p-richiesta [data-consegna]"); if (csn) { _allegaA = null; _consegnaA = csn.dataset.consegna; $("#scelta-file").click(); return; }
    const csr = el.closest("#p-richiesta [data-consegna-riprova]"); if (csr) { const c = consegnaDi(csr.dataset.consegnaRiprova); if (c) mandaConsegna(c); return; }
    const csv = el.closest("#p-richiesta [data-consegna-via]");
    if (csv) { const c = consegnaDi(csv.dataset.consegnaVia); if (c && !c.lavora) { ST.consegne = ST.consegne.filter((x) => x !== c); aggiornaFile(); } return; }
    const sca = el.closest("#p-richiesta [data-scarica]"); if (sca) { scaricaAllegato(sca.dataset.scarica); return; }
    const rsd = el.closest("#p-richiesta [data-resp-dir]"); if (rsd) { nascondiSuggerimento(); sceltaResponsabile(rsd); return; }
    // il CRM (2026-11-30): Expo Hub | CRM, scegli dal CRM, "Non è nel CRM", riprova
    const dv = el.closest('[data-int="dettvista"] button');
    if (dv) { const i = scegliInterruttore(dv.closest("[data-int]"), dv); if (i !== null) { ST.vistaDett = i === 1 ? "crm" : "expohub"; nascondiSuggerimento();
      if (i === 1 && ST.crm && GUID.test(ST.crm.collegata)) crmPagina(ST.crm.collegata);
      setTimeout(crmMostraVista, 150); } return; }
    const csg = el.closest("[data-crm-scegli]"); if (csg) { crmScegli(csg); return; }
    if (el.closest("[data-crm-metti]")) { crmCollega("nessuna"); return; }
    if (el.closest("[data-crm-riprova]")) { crmCerca(true); return; }
    const crc = el.closest("[data-crm-ricarica]"); if (crc) { crmPagina(crc.dataset.crmRicarica); return; }
    const cs = el.closest('[data-int="cassetto"] button');
    if (cs) { const i = scegliCassetto(cs); if (i !== null) { ST.cassetto = CASSETTI[i]; ST.cassettoScelto = true; ST.filtro = null; setTimeout(disegnaElenco, 180); } return; }
    const vi = el.closest('[data-int="vista"] button');
    if (vi) {
      const i = scegliInterruttore(vi.closest("[data-int]"), vi);
      if (i === null) return;
      const prima = ST.vista; ST.vista = visteDi()[i];
      // dentro una fiera il selettore riporta all'elenco scelto (prima chiede delle modifiche non salvate: se si resta,
      // il selettore torna com'era)
      if (ST.pagina === "richiesta") tornaElenco().then(() => { if (ST.pagina === "richiesta") { ST.vista = prima; disegnaBarra(); } });
      else setTimeout(() => { disegnaElenco(); disegnaBarra(); }, 180);
      return;
    }
    // calendario: vista (Settimana/Mese/Trimestre/Anno), frecce (avanti e indietro di una vista), Oggi, mese piccolo, flag
    const vc = el.closest('[data-int="vistacal"] button');
    if (vc) { const i = scegliCassetto(vc); if (i !== null) { ST.calVista = visteCal()[i];
      const d = new Date(); if (i === 0 && ST.calMese.getFullYear() === d.getFullYear() && ST.calMese.getMonth() === d.getMonth()) ST.calMese = d;
      setTimeout(disegnaElenco, 140); } return; }
    const vm = el.closest("[data-vai-mese]");
    if (vm && !el.closest("[data-cal]")) { nascondiSuggerimento(); ST.calMese = new Date(ST.calMese.getFullYear(), +vm.dataset.vaiMese, 1); ST.calVista = "mese"; disegnaElenco(); return; }
    const ms = el.closest("[data-mese]");
    if (ms) {
      const n = +ms.dataset.mese, v = ST.calVista, r = ST.calMese;
      ST.calMese = !n ? new Date() : v === "settimana" ? new Date(r.getFullYear(), r.getMonth(), r.getDate() + 7 * n)
        : v === "anno" ? new Date(r.getFullYear() + n, r.getMonth(), 1) : v === "trimestre" ? new Date(r.getFullYear(), Math.floor(r.getMonth() / 3) * 3 + 3 * n, 1) : new Date(r.getFullYear(), r.getMonth() + n, 1);
      disegnaElenco(); return;
    }
    if (marketing() && clicCommerciali(el)) { nascondiSuggerimento(); return; }
    if (el.closest("[data-solo-mie]")) {
      ST.soloMie = !ST.soloMie;
      try { localStorage.setItem(SOLO_MIE_LS, ST.soloMie ? "1" : ""); } catch (e) { /* solo comodità */ }
      disegnaElenco(); return;
    }
    const cl = el.closest("[data-cal]"); if (cl) { apriDalCalendario(cl.dataset.cal); return; }
    const carta = el.closest("[data-apri]"); if (carta) { apriRichiesta(carta.dataset.apri); return; }
    if (el.closest("#b-indietro")) { tornaElenco(); return; }
    if (el.closest("#b-entra")) { entraConLink(); return; }
    if (el.closest("#b-salva")) { salva(); return; }
    if (el.closest("#b-commento")) { commenta(); return; }
    if (el.closest("#b-scegli")) { _allegaA = null; _consegnaA = null; $("#scelta-file").click(); return; }
    const allega = el.closest("[data-allega]"); if (allega) { _allegaA = allega.dataset.allega; _consegnaA = null; $("#scelta-file").click(); return; }
    const ap = el.closest("[data-approva]"); if (ap) { rispondiVersione(ap.dataset.approva, +ap.dataset.ver, "approvata"); return; }
    const mo = el.closest("[data-modifiche]"); if (mo) { rispondiVersione(mo.dataset.modifiche, +mo.dataset.ver, "modifiche"); return; }
    if (el.closest("#b-materiale")) {
      if (direzione()) return;
      procedura(null).then((m) => {
        if (!m || !$("#materiali")) return;
        if ($("#mat-vuoto")) $("#mat-vuoto").remove();
        $("#materiali").insertAdjacentHTML("beforeend", materialeHTML(m));
        materialeFatto();
      });
      return;
    }
    const mod = el.closest("[data-modifica-mat]");
    if (mod) {
      const id = mod.dataset.modificaMat, m0 = leggiModulo().materiali.find((x) => x.id === id);
      procedura(m0).then((m) => {
        const g = m && $(`.eh-mat[data-mat="${CSS.escape(id)}"]`); if (!g) return;
        g.closest(".eh-mat-gruppo").outerHTML = materialeHTML(Object.assign(m, { id }));
        materialeFatto();
      });
      return;
    }
    const togli = el.closest("[data-togli]");
    if (togli) {
      const g0 = togli.closest(".eh-mat-gruppo"), mid = g0 && ($(".eh-mat[data-mat]", g0) || {}).dataset;
      const idMat = mid && mid.mat;
      domanda(t("pr_togli_titolo"), t("pr_togli_testo"), t("pr_togli_si")).then((si) => {
        // (debug 2026-12-02) cercato di nuovo DOPO la conferma: un ridisegno nel frattempo lasciava il materiale
        if (!si) return; const x = idMat && $(`.eh-mat[data-mat="${CSS.escape(idMat)}"]`); const m = (x && x.closest(".eh-mat-gruppo")) || (g0 && g0.isConnected ? g0 : null); if (m) m.remove();
        if (!$$("#materiali .eh-mat").length && $("#materiali")) $("#materiali").innerHTML = `<div class="vuoto-riga" id="mat-vuoto">${esc(matVuoto())}</div>`;
        materialeFatto();
      });
      return;
    }
    // (2026-11-30) lista d'attesa, risposte al marketing, pannelli dello stand
    const sm = el.closest("#p-richiesta [data-stato-mat]");
    if (sm) {
      apriTendina(sm, { scelte: STATI_MAT.map((v) => [v, nomeStatoMat(v), v === sm.dataset.v]) },
        (v) => { if (v !== sm.dataset.v) cambiaStatoMat(sm.dataset.statoMat, v); });
      return;
    }
    const isc = el.closest("#p-richiesta [data-isc-tendina]");
    if (isc) {
      apriTendina(isc, { scelte: [["iscritta", t("pill_iscritta")], ["attesa", t("pill_attesa")], ["non_ammessi", t("pill_non_ammessi")]].map(([v, et]) => [v, et, v === isc.dataset.v]) },
        (v) => { if (v !== isc.dataset.v) cambiaIscrizione(v, isc); });
      return;
    }
    // (2026-11-30) il clic su una cartella: se dopo 2 secondi la pagina ha ancora il fuoco, Windows non sa aprire il
    // collegamento (manca il file .reg su questo PC): lo si dice, con il file da scaricare
    if (!LM.dentro && el.closest("a.eh-cartella[href]")) {
      let uscita = false;
      const via = () => { uscita = true; };
      window.addEventListener("blur", via, { once: true });
      setTimeout(() => {
        window.removeEventListener("blur", via);
        if (!uscita && document.hasFocus()) dialogo({ tipo: "avviso", titolo: t("cartelle_no_titolo"), testo: t("cartelle_no_testo"), si: t("cartelle_no_scarica") })
          .then((si) => { if (si) { const a = document.createElement("a"); a.href = "apri-cartelle-expohub.reg"; a.download = ""; document.body.appendChild(a); a.click(); a.remove(); } });
      }, 2000);
    }
    const rsp = el.closest("[data-rispondi]"); if (rsp) { rispondiInfo(rsp.dataset.rispondi); return; }
    if (el.closest("#b-pannello")) {
      if ($("#pann-vuoto")) $("#pann-vuoto").remove();
      $("#pannelli").insertAdjacentHTML("beforeend", pannelloHTML({ unita: "cm", quantita: "1" }));
      const nuovo = $$("#pannelli .eh-pannello").pop(); if (nuovo) $("[data-p=nome]", nuovo).focus();
      aggiornaLato(); return;
    }
    const tp = el.closest("[data-togli-pannello]");
    if (tp) { const r = tp.closest(".eh-pannello"); if (r) r.remove(); if (!$$("#pannelli .eh-pannello").length) morph($("#pannelli"), pannelliHTML([])); aggiornaLato(); return; }
    const pu = el.closest(".tendina[data-pu]");
    if (pu) {
      apriTendina(pu, { scelte: ["mm", "cm", "m"].map((v) => [v, v, v === pu.dataset.v]) }, (v) => {
        pu.dataset.v = v; $(".va", pu).textContent = v; const r = pu.closest(".eh-pannello"); if (r) { r.dataset.fonte = ""; r.classList.remove("letto"); } aggiornaLato();
      });
      return;
    }
    const lg = el.closest("[data-lingua-g]");
    if (lg) { const si = !lg.classList.contains("scelta"); lg.className = `sigla ${si ? "l-acc scelta" : "spenta"}`; aggiornaLato(); return; }
    const td = el.closest(".tendina[data-m]");
    if (td) {
      const tipo = td.dataset.m === "tipo", voci = tipo ? TIPI : UNITA;
      apriTendina(td, { scelte: voci.map((v) => [v, tipo ? t("tipo_" + v) : v, v === td.dataset.v]) }, (v) => {
        td.dataset.v = v; $(".va", td).textContent = tipo ? t("tipo_" + v) : v;
        if (tipo) { const b = $(".eh-mat-testa b", td.closest(".eh-mat")); if (b) b.textContent = t("tipo_" + v); }
        aggiornaLato();
      });
      return;
    }
    if (el.closest("#b-lingua")) {
      const b = $("#b-lingua");
      apriTendina(b, { scelte: ORDINE_LINGUE.map((l) => [l, LINGUE[l]._nome, l === LINGUA]) }, (l) => cambiaLingua(l));
    }
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Enter" && e.target.id === "link-personale") entraConLink(); if (e.key === "Escape") chiudiCampanella(); });
  // la ricerca nel CRM quando si lascia il nome, l'edizione, il primo giorno o la città (non a ogni tasto: il motore
  // ci mette 1-2 s), finché la fiera non è collegata
  document.addEventListener("change", (e) => {
    const k = e.target.dataset && e.target.dataset.f;
    if (["fiera.nome", "fiera.edizione", "fiera.inizio", "fiera.citta"].includes(k) && ST.crm && !ST.crm.collegata) crmCerca();
  });
  document.addEventListener("input", (e) => {
    if (e.target.id === "link-personale") { const er = $("#errore-link"); if (er) er.hidden = true; }
    // la data di fine non può venire prima dell'inizio: col "min" il calendario della fine si apre già sul mese
    // dell'inizio, senza scorrere i mesi (utente 2026-11-27)
    if (e.target.dataset && e.target.dataset.f === "fiera.inizio") { const fi = $('#p-richiesta [data-f="fiera.fine"]'); if (fi) fi.min = e.target.value; }
    if (e.target.closest("#p-richiesta") && e.target.id !== "commento") { toccato(e.target); aggiornaLatoPresto(); } });
  $("#scelta-file").addEventListener("change", (e) => {
    const files = Array.from(e.target.files || []); e.target.value = "";
    if (_consegnaA) { const m = _consegnaA; _consegnaA = null; consegnaVersione(m, files); return; }
    if (files.length) aggiungiFile(files, _allegaA ? "materiale" : "allestitore", _allegaA || "");
  });
  // (2026-11-30) trascinare i documenti su una CARTELLA della fiera: si accende, e lasciati vanno in quella cartella
  // sul server (e si leggono). Una bocciata no.
  // (2026-12-02) su "Grafiche consegnate" non si trascina: ci vanno solo le consegne del marketing
  const cartellaSotto = (e) => { const c = e.target.closest && e.target.closest("#p-richiesta .eh-cartella[data-cartella-i]");
    return c && +c.dataset.cartellaI !== CARTELLA_CONSEGNE && ST.richiesta && ST.richiesta.approvazione !== "bocciata" ? c : null; };
  const spegni = () => $$(".eh-cartella.sopra").forEach((x) => x.classList.remove("sopra"));
  document.addEventListener("dragover", (e) => {
    const c = cartellaSotto(e);
    if (c) { e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = "copy"; if (!c.classList.contains("sopra")) { spegni(); c.classList.add("sopra"); } }
    else spegni();
  });
  document.addEventListener("dragleave", (e) => { if (!e.relatedTarget) spegni(); });
  document.addEventListener("drop", (e) => {
    const c = cartellaSotto(e);
    spegni();
    if (!c) return;
    e.preventDefault();
    const files = Array.from((e.dataTransfer && e.dataTransfer.files) || []).filter((f) => f.size > 0 || f.type);
    if (files.length) aggiungiAlServer(files, +c.dataset.cartellaI);
  });
  window.addEventListener("dragover", (e) => e.preventDefault());   // un file lasciato fuori dalla zona non apre il browser
  window.addEventListener("drop", (e) => e.preventDefault());
  // chiudendo con un salvataggio o un caricamento in corso (anche di un'altra fiera) si chiede (revisione 2026-11-27)
  window.addEventListener("beforeunload", (e) => {
    if ((ST.pagina === "richiesta" && daSalvare()) || ST.invio || ST.caricamenti.some((c) => c.stato === "su" || c.stato === "coda") || (ST.attivi || 0) > 0
      || (ST.suServer || []).some((v) => v.stato === "su" || v.stato === "coda")) {
      e.preventDefault(); e.returnValue = "";
    }
  });
}
// un campo cambiato a mano: via il segno "letto dal documento" e il rosso di campo obbligatorio vuoto
function toccato(el) {
  // un pannello letto dal documento e poi cambiato a mano non è più "dal documento" (2026-11-30)
  const pann = el.dataset && el.dataset.p && el.closest(".eh-pannello");
  if (pann && pann.dataset.fonte) { pann.dataset.fonte = ""; pann.classList.remove("letto"); const s = $(".eh-dal-doc", pann); if (s) s.remove(); }
  const k = el.dataset && el.dataset.f, l = el.closest("[data-fc]");
  if (!k || !l) return;
  if (ST.letti[k] !== undefined) { delete ST.letti[k]; segnaLetti(); }
  if (l.classList.contains("manca") && el.value.trim()) l.classList.remove("manca");
}
let _presto = null;
function aggiornaLatoPresto() { clearTimeout(_presto); _presto = setTimeout(aggiornaLato, 120); }

/* ---------------------------------------------------------------------------------------- accesso e avvio */
// Due casi diversi (utente 2026-11-26): senza chiave su questo dispositivo (pagina aperta dall'indirizzo nudo, es. dal
// pulsante della mail) NON è un link sbagliato: si spiega di aprire il link personale una volta. "Link non valido" solo
// quando il motore rifiuta la chiave (link vecchio o disattivato).
function disegnaAccesso() {
  if (LM.dentro) {                                       // (2026-12-10) il motore non accetta questa persona: spenta dal pannello
    setHTML($("#p-accesso"), `<div class="eh-contenuto"><section class="scheda eh-accesso">${testa({ icona: "avviso", titolo: t("lm_spento_titolo") })}
      <div class="corpo"><div class="avviso l-warn"><b>${esc(t("lm_spento_titolo"))}</b><div class="testo">${esc(t("lm_spento"))}</div></div></div></section></div>`);
    return;
  }
  const senza = !ST.chiave;
  const titolo = t(senza ? "accesso_titolo" : "err_accesso_titolo"), testo = t(senza ? "accesso_testo" : "err_accesso");
  // il campo per INCOLLARE il link personale (utente 2026-11-26): chi arriva dal pulsante della mail su un dispositivo
  // nuovo non ha dove metterlo; si accetta il link intero o la sola chiave
  setHTML($("#p-accesso"), `<div class="eh-contenuto"><section class="scheda eh-accesso">${testa({ icona: senza ? "utente" : "avviso", titolo })}
    <div class="corpo"><div class="avviso ${senza ? "l-acc" : "l-warn"}"><b>${esc(titolo)}</b><div class="testo">${esc(testo)}</div></div>
      <label class="eh-campo eh-incolla"><span class="et">${esc(t("accesso_campo"))}</span>
        <span class="campo"><input id="link-personale" type="text" placeholder="https://lasit-laser.github.io/expo-hub-commerciali/#k=…" spellcheck="false" autocomplete="off"></span></label>
      <div class="eh-errore-link" id="errore-link" hidden>${esc(t("accesso_non_valido"))}</div>
      <button class="pul principale" id="b-entra">${ic("avanti")}<span>${esc(t("accesso_entra"))}</span></button>
    </div></section></div>`);
}
// il link incollato: se contiene una chiave valida per il motore si entra, altrimenti si dice sotto il campo
async function entraConLink() {
  const v = ($("#link-personale").value || "").trim();
  const m = v.match(/k=([A-Za-z0-9]+)/) || v.match(/^([A-Za-z0-9]{16,})$/);
  const errore = $("#errore-link");
  if (!m) { errore.hidden = false; return; }
  const b = $("#b-entra"); b.disabled = true; b.classList.add("occupato");
  try {
    const prima = ST.chiave;
    ST.chiave = m[1];
    try { ST.io = await chiama("io", { completo: true }); }
    catch (e) { ST.chiave = prima; if (e.codice === "accesso") { errore.hidden = false; return; } throw e; }
    try { localStorage.setItem(CHIAVE_LS, m[1]); } catch (e) { /* resta per questa volta */ }
    ST.dettagli = ST.io.dettagli || {}; _firma = ST.io.firma || null; inizializzaVisti();
    if (LINGUE[ST.io.commerciale.lingua] && !localStorage.getItem(LINGUA_LS)) { LINGUA = ST.io.commerciale.lingua; document.documentElement.lang = LINGUA; }
    ST.pagina = "elenco";
    $("#p-accesso").classList.add("nascosta");
    $("#p-elenco").classList.remove("nascosta");
    disegnaBarra(); disegnaElenco(); pronto(); controllaNovita();
  } catch (e) { avvisaErrore(e); }
  finally { if (b.isConnected) { b.disabled = false; b.classList.remove("occupato"); } }
}
function mostraAccesso() {
  ST.pagina = "accesso";
  disegnaAccesso();
  $("#p-elenco").classList.add("nascosta");
  $("#p-accesso").classList.remove("nascosta");
}
async function avvio() {
  const m = LM.dentro ? null : location.hash.match(/k=([A-Za-z0-9]+)/);
  if (LM.dentro) { try { ST.chiave = await LM.chiave(); } catch (e) { ST.chiave = null; } }
  else try {
    if (m) { localStorage.setItem(CHIAVE_LS, m[1]); history.replaceState(null, "", location.pathname + location.search); }
    ST.chiave = m ? m[1] : localStorage.getItem(CHIAVE_LS);
  } catch (e) { ST.chiave = m ? m[1] : null; }
  let salvata = null;
  try { salvata = localStorage.getItem(LINGUA_LS); } catch (e) { /* solo comodità */ }
  LINGUA = LM.dentro ? LM.lingua : LINGUE[salvata] ? salvata : linguaDelBrowser();
  document.documentElement.lang = LINGUA;
  try { ST.soloMie = localStorage.getItem(SOLO_MIE_LS) === "1"; } catch (e) { /* solo comodità */ }
  const scala = () => { if (LM.dentro) LM.misura(); adatta(); };
  scala();
  window.addEventListener("resize", scala);
  legaTendine();
  legaSuggerimenti([{ sel: "[data-giorno]", ritardo: 150, html: (el) => (_giorniCal[el.dataset.giorno] ? { html: _giorniCal[el.dataset.giorno] } : null) }]);
  lega();
  disegnaBarra();
  if (!ST.chiave && !LM.dentro) { mostraAccesso(); return pronto(); }
  // VELOCITÀ (2026-11-27, utente: "la finestra si apre subito ma i contenuti ci mettono molti secondi"): si mostrano
  // SUBITO le fiere salvate su questo dispositivo l'ultima volta, poi il controllo delle novità le aggiorna (con la
  // firma: se non è cambiato niente il motore risponde "uguale" in un attimo)
  const memo = ioSalvato();
  if (memo) { avviaConIo(memo); pronto(); controllaNovita(); return; }
  try {
    avviaConIo(await chiama("io", { completo: true }));
    controllaNovita();               // la prima firma: da qui in poi si rilegge solo se cambia
  } catch (e) {
    // senza rete: l'elenco si riempie da solo appena il motore risponde (controllaNovita riprova ogni 2 s)
    if (e.codice === "accesso") mostraAccesso(); else { disegnaElenco(); if (e.codice !== "lm_sessione") avvisaErrore(e); }   // la sessione scaduta la dice la dashboard
  }
  pronto();
}
// l'ultimo `io` completo, salvato su questo dispositivo (uno per chiave: più commerciali sullo stesso PC non si mescolano)
const IO_LS = () => "expohub_io_" + (LM.dentro ? "lm_" + LM.utente : String(ST.chiave || "").slice(-12));
function ioSalvato() {
  try { const j = JSON.parse(localStorage.getItem(IO_LS()) || "null"); return j && j.ok && j.commerciale ? j : null; } catch (e) { return null; }
}
let _salvaIo = null;
function salvaIo(j) {
  clearTimeout(_salvaIo);
  _salvaIo = setTimeout(() => {
    try { const s = JSON.stringify(j); if (s.length < 3000000) localStorage.setItem(IO_LS(), s); } catch (e) { /* solo comodità */ }
  }, 300);
}
// il primo `io` arrivato (all'avvio o, se allora non c'era rete, più tardi dal controllo delle novità)
function avviaConIo(j) {
  ST.io = j; testiDelRuolo(marketing() ? "mk_" : ""); ST.dettagli = j.dettagli || {}; _firma = j.firma || null; inizializzaVisti(); salvaIo(j);
  let salvata = null;
  try { salvata = localStorage.getItem(LINGUA_LS); } catch (e) { /* solo comodità */ }
  if (LM.dentro && linguaPropria() && LINGUE[j.commerciale.lingua]) { LINGUA = j.commerciale.lingua; document.documentElement.lang = LINGUA; }
  else if (LM.dentro) { if (j.commerciale.lingua !== LINGUA) chiama("lingua", { lingua: LINGUA }).then(() => { _rileggi = true; }).catch(() => {}); }
  else if (!salvata && j.commerciale && LINGUE[j.commerciale.lingua]) { LINGUA = j.commerciale.lingua; document.documentElement.lang = LINGUA; }
  disegnaBarra();
  disegnaElenco();
}
function pronto() {
  const pagina = $$(".eh-pagina").find((p) => !p.classList.contains("nascosta"));
  const schede = [$("#barra"), ...$$(".scheda", pagina).filter((s) => s.getBoundingClientRect().top < innerHeight)];
  apri(schede, $$(".scheda", pagina).filter((s) => !schede.includes(s)));
  if (LM.dentro) LM.pronta();
}
// Installata come app (finestra propria): all'apertura la finestra prende le proporzioni dell'interfaccia (1360 x 1000,
// come il kit) e si centra nello schermo, così i contenuti la riempiono senza grandi spazi ai lati (utente 2026-11-25).
// Solo all'apertura: se poi la si allarga a mano, resta come la si è lasciata. Nel browser normale non fa niente.
function misuraFinestra() {
  const app = matchMedia("(display-mode: standalone), (display-mode: window-controls-overlay), (display-mode: minimal-ui)").matches;
  if (!app || sessionStorage.getItem("eh-misura")) return;
  sessionStorage.setItem("eh-misura", "1");
  const sh = screen.availHeight, sw = screen.availWidth;
  const bordoW = Math.max(0, outerWidth - innerWidth), bordoH = Math.max(0, outerHeight - innerHeight);
  const h = Math.min(sh, Math.round(sh * 0.94));
  const w = Math.min(sw, Math.round((h - bordoH) * 1360 / 1000) + bordoW);
  try {
    resizeTo(w, h);
    moveTo((screen.availLeft || 0) + Math.round((sw - w) / 2), (screen.availTop || 0) + Math.round((sh - h) / 2));
  } catch (e) { /* il browser non lo permette: resta com'è */ }
}
if (!LM.dentro && "serviceWorker" in navigator && location.protocol === "https:") navigator.serviceWorker.register("sw.js").catch(() => {});
// "Installa l'app" nella barra (utente 2026-11-27): il browser lo permette SOLO quando l'app non è installata (evento
// beforeinstallprompt); un clic apre la finestra d'installazione di Chrome, che mette l'icona sul desktop e nel menu
// Start. Se l'app c'è già il pulsante non compare: nessuna pagina può ricreare da sola un'icona cancellata.
window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); _installa = e; disegnaBarra(); });
window.addEventListener("appinstalled", () => { _installa = null; disegnaBarra(); dopoInstallazione(); });
// (utente 2026-12-02) installata l'app (dal pulsante o dal menu del browser), si installa anche il file per aprire le
// cartelle del server: si scarica SUBITO e una finestra dice l'ultimo passo (doppio clic, Sì, OK: lo chiede Windows,
// nessuna pagina può farlo da sola), col pulsante per riscaricarlo
function scaricaFileCartelle() {
  const a = document.createElement("a"); a.href = "apri-cartelle-expohub.reg"; a.download = "";
  document.body.appendChild(a); a.click(); a.remove();
}
function dopoInstallazione() {
  try { scaricaFileCartelle(); } catch (e) { /* lo riscarica il pulsante della finestra */ }
  dialogo({ tipo: "avviso", titolo: t("inst_cartelle_titolo"), testo: t("inst_cartelle_testo"), si: t("cartelle_no_scarica") })
    .then((si) => { if (si) scaricaFileCartelle(); });
}
async function installaApp() {
  const e = _installa;
  if (!e) return;
  e.prompt();
  try { const r = await e.userChoice; if (r && r.outcome === "accepted") { _installa = null; disegnaBarra(); } } catch (err) { /* resta */ }
}
misuraFinestra();
avvio();

// (utente 2026-12-01) "Cronologia e commenti": si vedono al massimo 10 voci, le altre scorrendo DENTRO la cronologia.
// L'altezza è quella delle prime 10 voci (sono alte diverse); si ricalcola da sola a ogni cambio della pagina.
(function cronologia10() {
  let attesa = false;
  const limita = () => {
    attesa = false;
    document.querySelectorAll(".eh-eventi").forEach((box) => {
      const ev = Array.from(box.children).filter((x) => x.classList.contains("eh-evento"));
      const h = ev.length > 10 ? Math.ceil(ev[9].offsetTop + ev[9].offsetHeight + 2) + "px" : "none";
      if (box.style.maxHeight !== h) box.style.maxHeight = h;
    });
  };
  new MutationObserver(() => { if (!attesa) { attesa = true; requestAnimationFrame(limita); } })
    .observe(document.documentElement, { childList: true, subtree: true });
})();

// (utente 2026-12-02) la pagina si AGGIORNA DA SOLA alla versione pubblicata: una finestra (o l'app installata)
// rimasta aperta mostrava ancora la versione vecchia. Ogni 3 minuti e a ogni ritorno sulla finestra si legge il
// numero di versione di index.html (app.js?v=N); se è più nuovo si ricarica, ma SOLO senza modifiche da salvare,
// invii o caricamenti in corso (se no si riprova alla volta dopo).
(function aggiornaDaSola() {
  const mia = (() => { const s = document.querySelector('script[src*="app.js?v="]'); const m = s && s.src.match(/app\.js\?v=(\d+)/); return m ? Number(m[1]) : 0; })();
  if (!mia || location.protocol === "file:") return;
  let inCorso = false;
  // (debug 2026-12-02) anche: un dialogo aperto, un commento o una risposta che si sta scrivendo, una scrittura in volo
  const occupata = () => (ST.pagina === "richiesta" && daSalvare()) || ST.invio || (ST.attivi || 0) > 0 || _inVolo > 0
    || (ST.caricamenti || []).some((c) => c.stato === "su" || c.stato === "coda") || (ST.suServer || []).some((v) => v.stato === "su" || v.stato === "coda")
    || !$("#velo").hidden || !!($("#commento") && $("#commento").value.trim()) || $$("[data-risposta-testo]").some((x) => x.value.trim());
  const controlla = async () => {
    if (inCorso || document.hidden) return;
    inCorso = true;
    try {
      const r = await fetch("./index.html?nc=" + Date.now(), { cache: "no-store", signal: AbortSignal.timeout ? AbortSignal.timeout(15000) : undefined });
      const m = r.ok ? (await r.text()).match(/app\.js\?v=(\d+)/) : null;
      if (m && Number(m[1]) > mia && !occupata()) location.reload();
    } catch (e) { /* rete assente: alla prossima */ } finally { inCorso = false; }
  };
  setInterval(controlla, 3 * 60 * 1000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) controlla(); });
})();
