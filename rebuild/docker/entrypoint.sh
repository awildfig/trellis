#!/bin/sh
# Starts the desk in the container. Everything it keeps is in /data (a volume):
# settings, encrypted keys, the secret that seals them, and the password hash.
set -eu
if [ -z "${CURRENTS_PUBLIC_ORIGIN:-}" ]; then
  echo "Set CURRENTS_PUBLIC_ORIGIN to the address people will open, for example https://desk.example.com" >&2
  echo "(docker-compose.yml sets it from DOMAIN in your .env file)." >&2
  exit 1
fi
if [ ! -s /data/install.secret ]; then
  (umask 077 && node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('hex'))" > /data/install.secret)
fi
CURRENTS_SECRET="$(cat /data/install.secret)"
export CURRENTS_SECRET
if node -e "process.exit(process.features.typescript ? 0 : 1)"; then flags=""; else flags="--experimental-strip-types"; fi
# The first start prints a sign-in password once: docker compose logs desk
exec node --disable-warning=ExperimentalWarning $flags /app/server/src/server.ts
