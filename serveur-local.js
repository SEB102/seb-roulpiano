#!/usr/bin/env node
// Petit serveur local pour SEB-ROULPIANO : le module caméra (MediaPipe) charge un module ES et des fichiers WebAssembly,
// ce que les navigateurs refusent depuis file:// (double-clic sur index.html). Usage : node serveur-local.js [port]
// puis ouvrir http://localhost:8766/ (la caméra est autorisée sur localhost).
const http = require('http'), fs = require('fs'), path = require('path');
const PORT = +process.argv[2] || 8766, RACINE = __dirname;
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.wasm': 'application/wasm', '.task': 'application/octet-stream', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.pdf': 'application/pdf', '.musicxml': 'application/xml', '.xml': 'application/xml', '.mid': 'audio/midi' };
http.createServer((req, res) => {
  let p = decodeURIComponent((req.url || '/').split('?')[0]); if (p.endsWith('/')) p += 'index.html';
  const f = path.normalize(path.join(RACINE, p));
  if (!f.startsWith(RACINE + path.sep)) { res.writeHead(403); res.end('interdit'); return; }
  fs.readFile(f, (e, data) => {
    if (e) { res.writeHead(404); res.end('introuvable'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(f).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' }); res.end(data);
  });
}).listen(PORT, '127.0.0.1', () => console.log('SEB-ROULPIANO : http://localhost:' + PORT + '/  (Ctrl+C pour arrêter)'));
