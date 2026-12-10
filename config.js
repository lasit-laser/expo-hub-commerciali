// Expo Hub · pannello dei commerciali: dove sta il motore (web app di Google Apps Script, account marketing@lasit.it).
// Nessun segreto qui: ogni chiamata porta la chiave personale del commerciale.
window.EXPO = {
  motore: "https://script.google.com/macros/s/AKfycbwJnExzPmCeRXIDSVnOOzTnymr-ojnTifoaOMCyOwgHIV8V62iubBe0CfThHR_i1L7U6w/exec",
  pezzo_mb: 32,
  // (2026-12-10) le dashboard LASIT Marketing che possono mostrare la pagina nella loro sezione Fiere (lasit.js): quella
  // vera e l'anteprima su questo PC
  lasit_marketing: ["https://lasit-marketing-panel.onrender.com", "http://127.0.0.1:8772"],
  // (2026-11-30) il servizio dei file sul server LASIT (servizio/servizio_file.py), raggiunto via VPN: es.
  // "https://expohub.lasit.local:8443". Vuoto finché l'informatica non lo installa: i documenti trascinati sulle
  // cartelle si leggono soltanto (il file lo mette il commerciale nella cartella, aprendola col clic).
  servizio_file: "",
};
