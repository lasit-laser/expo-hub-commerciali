// Expo Hub (LASIT): apre in Esplora file una cartella di una fiera sul server, dal clic nella pagina dei commerciali.
// Apre SOLO cartelle sotto \\srv-data\_LMARKETING\FIERE; non scrive, non scarica, non avvia altro.
var arg = WScript.Arguments.length ? String(WScript.Arguments(0)) : "";
var m = /[?&]p=([^&]*)/.exec(arg);
if (m) {
  var p = decodeURIComponent(m[1].replace(/\+/g, " "));
  var base = "\\\\srv-data\\_LMARKETING\\FIERE\\";
  var valida = p.toLowerCase().indexOf(base.toLowerCase()) === 0 && p.indexOf("..") < 0 && !/[\/:*?"<>|]/.test(p.slice(2));
  if (valida) {
    var fso = new ActiveXObject("Scripting.FileSystemObject");
    if (fso.FolderExists(p)) new ActiveXObject("Shell.Application").Open(p);
    else WScript.Echo("Expo Hub: la cartella non si raggiunge.\n\n" + p + "\n\nSei collegato alla rete LASIT (o alla VPN)?");
  }
}
