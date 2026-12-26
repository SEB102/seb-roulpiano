#!/bin/bash
# Double-clic dans le Finder : lance le serveur local (si besoin) et ouvre l'application dans Safari (puis bouton AirPiano).
# Le module caméra (MediaPipe) ne fonctionne pas depuis un fichier ouvert directement : il faut passer par http://localhost.
cd "$(dirname "$0")" || exit 1
PORT=8766
NODE="$(command -v node || ls /opt/homebrew/bin/node /usr/local/bin/node 2>/dev/null | head -1)"
if [ -z "$NODE" ]; then
  osascript -e 'display dialog "Node.js est introuvable : le serveur local ne peut pas démarrer." buttons {"OK"}' >/dev/null 2>&1
  exit 1
fi
if ! curl -s -o /dev/null "http://localhost:$PORT/"; then
  "$NODE" serveur-local.js "$PORT" >/dev/null 2>&1 &
  for i in 1 2 3 4 5 6 7 8 9 10; do curl -s -o /dev/null "http://localhost:$PORT/" && break; sleep 0.5; done
fi
open -a Safari "http://localhost:$PORT/"
echo "AirPiano : http://localhost:$PORT/ (le serveur reste actif tant que cette fenêtre est ouverte ou jusqu'à la fermeture de la session)"
