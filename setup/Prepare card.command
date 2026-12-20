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

# Login: if Imager didn't create a user, add one named after this Mac's account that logs in with this Mac's SSH key.
KEYFILE=""; for k in "$HOME/.ssh/id_ed25519.pub" "$HOME/.ssh/id_ecdsa.pub" "$HOME/.ssh/id_rsa.pub"; do [ -f "$k" ] && { KEYFILE="$k"; break; }; done
if ! grep -qE '^users:' "$BOOTFS/user-data" && [ -z "$KEYFILE" ]; then
  say "• This Mac has no SSH key yet — making one so you can log in to the Pi…"
  mkdir -p "$HOME/.ssh" && ssh-keygen -q -t ed25519 -N "" -f "$HOME/.ssh/id_ed25519" -C "$(whoami)@$(hostname -s)" || fail "Couldn't create an SSH key."
  KEYFILE="$HOME/.ssh/id_ed25519.pub"
fi
ARB_USER="$(whoami | tr 'A-Z' 'a-z' | tr -cd 'a-z0-9_-')"; case "$ARB_USER" in ""|root|pi) ARB_USER=arbiter;; esac
export ARB_USER ARB_KEY="$(cat "$KEYFILE" 2>/dev/null)"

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
import os
extra = []
# Imager's settings didn't make it onto the card (no user / no hostname): add them so the Pi is reachable.
if not re.search(r'^users:', text, re.M) and os.environ.get('ARB_KEY'):
    u = os.environ.get('ARB_USER') or 'arbiter'
    extra += ['users:', f'  - name: {u}', '    groups: [sudo, adm, netdev]', '    sudo: "ALL=(ALL) NOPASSWD:ALL"',
              '    shell: /bin/bash', '    lock_passwd: true', '    ssh_authorized_keys:', f"      - {os.environ['ARB_KEY'].strip()}"]
    print(f'  Added a login "{u}" that uses this Mac\'s SSH key (no password): ssh {u}@arbiter.local')
if not re.search(r'^hostname:', text, re.M):
    extra += ['hostname: arbiter']
    print('  Named the Pi "arbiter" (arbiter.local)')
if extra:
    text = text.rstrip('\n') + '\n\n# Added by Resolume Arbiter "Prepare card"\n' + '\n'.join(extra) + '\n'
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
say "  3. Open  http://arbiter.local:8080  (or the hostname you set in Imager)."
say "     Log in from this Mac if you ever need to:  ssh $ARB_USER@arbiter.local"
say "  If it doesn't come up, put the card back in this Mac and read arbiter/install-log.txt."
say ""
[ -z "${NONINTERACTIVE:-}" ] && read -r -p "Press Return to close." _
exit 0
