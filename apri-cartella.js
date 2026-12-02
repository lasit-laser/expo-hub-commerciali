// Expo Hub (LASIT): apre in Esplora file una cartella di una fiera sul server, o (2026-12-02) un DOCUMENTO di una fiera
// (es. un file consegnato in "Grafiche consegnate"), dal clic nella pagina dei commerciali.
// Apre SOLO percorsi sotto \\srv-data\_LMARKETING\FIERE; un file solo se è un documento (PDF, immagini, grafica, Office,
// testo, zip), MAI un programma o uno script; un file che non c'è -> la sua cartella. Non scrive, non scarica.
// Lo avvia il collegamento expohub:// (file apri-cartelle-expohub.reg): expohub://apri/?p=<percorso>&l=<lingua>.
// Questo file sta sul server in \\srv-data\_LMARKETING\FIERE\_Expo Hub (cartella nascosta); copia nel repository.
var MSG = {
  it: "Expo Hub: la cartella non si raggiunge.\n\n{p}\n\nSei fuori ufficio? Accendi la VPN e riprova.",
  en: "Expo Hub: the folder cannot be reached.\n\n{p}\n\nAre you outside the office? Turn on the VPN and try again.",
  fr: "Expo Hub : le dossier est inaccessible.\n\n{p}\n\nVous êtes hors du bureau ? Activez le VPN et réessayez.",
  de: "Expo Hub: Der Ordner ist nicht erreichbar.\n\n{p}\n\nSind Sie außerhalb des Büros? Schalten Sie das VPN ein und versuchen Sie es erneut.",
  es: "Expo Hub: no se puede acceder a la carpeta.\n\n{p}\n\n¿Estás fuera de la oficina? Activa la VPN y vuelve a intentarlo.",
  pl: "Expo Hub: folder jest niedostępny.\n\n{p}\n\nJesteś poza biurem? Włącz VPN i spróbuj ponownie."
};
var DOCUMENTI = /\.(pdf|png|jpe?g|gif|webp|tiff?|bmp|svg|ai|eps|psd|indd|idml|doc|docx|xls|xlsx|ppt|pptx|odt|ods|txt|csv|rtf|zip)$/i;
var arg = WScript.Arguments.length ? String(WScript.Arguments(0)) : "";
var m = /[?&]p=([^&]*)/.exec(arg), ml = /[?&]l=([a-z]{2})/.exec(arg);
if (m) {
  var p = decodeURIComponent(m[1].replace(/\+/g, " "));
  var base = "\\\\srv-data\\_LMARKETING\\FIERE\\";
  var valida = p.toLowerCase().indexOf(base.toLowerCase()) === 0 && p.indexOf("..") < 0 && !/[\/:*?"<>|]/.test(p.slice(2));
  if (valida) {
    var fso = new ActiveXObject("Scripting.FileSystemObject"), sh = new ActiveXObject("Shell.Application");
    if (fso.FolderExists(p)) sh.Open(p);
    else if (fso.FileExists(p) && DOCUMENTI.test(p)) sh.ShellExecute(p, "", "", "open", 1);
    else if (fso.FileExists(p)) sh.Open(fso.GetParentFolderName(p));          // non un documento: solo la sua cartella
    else if (DOCUMENTI.test(p) && fso.FolderExists(fso.GetParentFolderName(p))) sh.Open(fso.GetParentFolderName(p));
    else WScript.Echo((MSG[ml ? ml[1] : "it"] || MSG.en).replace("{p}", p));
  }
}
