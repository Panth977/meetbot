#!/bin/sh
# Copy the shared modules and design system into both services (their docker build contexts).
# Run before `docker compose build`; deploy.sh runs it for you.
set -e
cd "$(dirname "$0")"
for d in gateway transcriber; do
  cp shared/kit.mjs shared/google.mjs $d/
  cp shared/ui.css shared/ui.js $d/public/
done
cp shared/oidc.mjs gateway/            # single sign-on (OpenID Connect) client
cp shared/qrcode.js gateway/public/   # QR codes for room devices (MIT, Kazuhiko Arase)
