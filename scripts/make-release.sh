#!/bin/bash
# Builds the release downloads into release/<version>/:
#   one full package with every part, plus each part on its own.
# Usage: scripts/make-release.sh 1.0.0
set -euo pipefail
VER="${1:?usage: scripts/make-release.sh <version, e.g. 1.0.0>}"
VER="${VER#v}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/release/$VER"
MOD="$ROOT/companion-module-resolume-arbiter"
MODVER="$(node -p "require('$MOD/package.json').version")"
MODTGZ="$MOD/dist/resolume-arbiter-$MODVER.tgz"
[ -f "$MODTGZ" ] || { echo "Companion module $MODVER isn't built: cd companion-module-resolume-arbiter && npm ci && npm run package" >&2; exit 1; }

rm -rf "$OUT"; mkdir -p "$OUT"
STAGE="$(mktemp -d)"; trap 'rm -rf "$STAGE"' EXIT

# Pi app: what goes in /opt/resolume-arbiter
APP="$STAGE/resolume-arbiter-$VER-pi-app"
mkdir -p "$APP"
cp -r "$ROOT/server.js" "$ROOT/public" "$ROOT/install.sh" "$ROOT/resolume-arbiter.service" "$ROOT/README.md" "$APP/"
tar -C "$STAGE" -czf "$OUT/resolume-arbiter-$VER-pi-app.tar.gz" "$(basename "$APP")"

# Companion module (import in Companion with "Import module package")
cp "$MODTGZ" "$OUT/resolume-arbiter-companion-$MODVER.tgz"

# Q-SYS script
cp "$ROOT/qsys/ResolumeArbiter.lua" "$OUT/resolume-arbiter-$VER-qsys.lua"

# SD card setup (Mac: Prepare card.command, plus the first-boot script it copies)
SD="$STAGE/resolume-arbiter-$VER-sd-card-setup"
mkdir -p "$SD"; cp "$ROOT/setup/"* "$SD/"
(cd "$STAGE" && zip -qr "$OUT/resolume-arbiter-$VER-sd-card-setup.zip" "$(basename "$SD")")

# Full package: every part in one folder
FULL="$STAGE/resolume-arbiter-$VER"
mkdir -p "$FULL/companion" "$FULL/qsys"
cp -r "$APP" "$FULL/pi-app"
cp -r "$SD" "$FULL/sd-card-setup"
cp "$MODTGZ" "$FULL/companion/resolume-arbiter-companion-$MODVER.tgz"
cp "$ROOT/qsys/ResolumeArbiter.lua" "$FULL/qsys/"
cp "$ROOT/README.md" "$FULL/"
(cd "$STAGE" && zip -qr "$OUT/resolume-arbiter-$VER-full.zip" "$(basename "$FULL")")

(cd "$OUT" && sha256sum * > SHA256SUMS.txt)
echo "Built release $VER (Companion module $MODVER):"; ls -1 "$OUT"
