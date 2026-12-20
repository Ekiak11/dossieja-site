#!/bin/bash
# Atualiza o nfse-relay (Cloud Run) com o gerador oficial de DANFSe. Mesma URL e mesmo token.
set -e
B=https://raw.githubusercontent.com/Ekiak11/dossieja-site/nfse-relay-danfse
mkdir -p ~/nfse-relay && cd ~/nfse-relay
for f in Dockerfile package.json server.js; do curl -fsSL "$B/$f" -o "$f"; done
rm -f implantar.sh
gcloud config set project nota-zap
gcloud run deploy nfse-relay --source . --region southamerica-east1 --allow-unauthenticated --memory 512Mi --max-instances 2 --clear-base-image --quiet
echo; echo "=== Pronto. Pode avisar no chat. ==="
