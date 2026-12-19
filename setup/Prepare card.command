#!/bin/bash
# Double-click after flashing the card with Raspberry Pi Imager (with your user + hostname set).
# Copies the arbiter onto the card and tells the Pi to install it on first boot.
cd "$(dirname "$0")/.." || exit 1
BOOTFS="${BOOTFS:-/Volumes/bootfs}"
say() { printf '%s\n' "$*"; }
fail() { say ""; say "✗ $*"; say ""; [ -z "${NONINTERACTIVE:-}" ] && read -r -p "Press Return to close." _; exit 1; }

say "Resolume Arbiter — prepare a Raspberry Pi card"
say ""
[ -d "$BOOTFS" ] || fail "Can't find the card (expected $BOOTFS). Flash it with Raspberry Pi Imager, then plug it back in if macOS ejected it."
[ -f "$BOOTFS/user-data" ] || fail "The card has no user-data file. In Imager, set a username, password and hostname (OS customisation) and flash again."
grep -q '^#cloud-config' "$BOOTFS/user-data" || fail "user-data doesn't look like a cloud-init file. Use the current Raspberry Pi OS Lite (64-bit) in Imager."
command -v git >/dev/null || fail "git isn't installed on this Mac (install Xcode Command Line Tools: xcode-select --install)."
command -v python3 >/dev/null || fail "python3 isn't available on this Mac (install Xcode Command Line Tools: xcode-select --install)."

say "• Copying the arbiter onto the card…"
mkdir -p "$BOOTFS/arbiter" || fail "Can't write to the card."
rm -f "$BOOTFS/arbiter/INSTALLED" "$BOOTFS/arbiter/install-log.txt"
git bundle create "$BOOTFS/arbiter/arbiter.bundle" --all >/dev/null 2>&1 || fail "Couldn't package the arbiter (is this folder the git copy of the project?)."
cp setup/firstboot.sh "$BOOTFS/arbiter/firstboot.sh" || fail "Couldn't copy the installer."

say "• Telling the Pi to install it on first boot…"
python3 - "$BOOTFS/user-data" <<'PY' || fail "Couldn't update user-data on the card."
import sys, re, shutil
path = sys.argv[1]
text = open(path, encoding='utf-8').read()
MARK = 'arbiter/firstboot.sh'
if MARK in text:
    print('  (already set up on this card)'); sys.exit(0)
shutil.copyfile(path, path + '.before-arbiter')
cmd = """[ sh, -c, 'for d in /boot/firmware /boot; do [ -f "$d/arbiter/firstboot.sh" ] && exec bash "$d/arbiter/firstboot.sh"; done' ]"""
lines = text.splitlines()
idx = next((i for i, l in enumerate(lines) if re.match(r'^runcmd:\s*(#.*)?$', l)), None)
if idx is None:
    if lines and lines[-1].strip(): lines.append('')
    lines += ['runcmd:', '  - ' + cmd]
else:
    # match the indentation of the existing list items
    nxt = next((l for l in lines[idx + 1:] if l.strip() and not l.lstrip().startswith('#')), '')
    m = re.match(r'^(\s*)- ', nxt)
    indent = m.group(1) if m else '  '
    lines.insert(idx + 1, indent + '- ' + cmd)
open(path, 'w', encoding='utf-8').write('\n'.join(lines) + '\n')
PY

say ""
say "✓ Card ready."
say "  1. Eject the card, put it in the Pi, connect Ethernet and power."
say "  2. Wait about 5 minutes (it installs itself and needs internet)."
say "  3. Open  http://<hostname>.local:8080  — the hostname you set in Imager."
say "  If it doesn't come up, put the card back in this Mac and read arbiter/install-log.txt."
say ""
[ -z "${NONINTERACTIVE:-}" ] && read -r -p "Press Return to close." _
exit 0
