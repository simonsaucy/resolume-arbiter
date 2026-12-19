#!/bin/bash
# Runs once on the Pi's first boot (started by cloud-init from the card's user-data).
# Installs Node.js and the arbiter, then starts it. No keyboard, monitor or SSH needed.
# Progress is written to arbiter/install-log.txt on the card, so you can read it on a Mac if something fails.
SRC="$(cd "$(dirname "$0")" && pwd)"
DEST="${ARBITER_DEST:-/opt/resolume-arbiter}"
LOG="$SRC/install-log.txt"
exec >>"$LOG" 2>&1
echo "=== Resolume Arbiter install — $(date) ==="

if [ -f "$SRC/INSTALLED" ]; then echo "Already installed — nothing to do."; exit 0; fi

# 1. Wait for the network (DHCP + internet), up to 10 minutes
for i in $(seq 1 "${ARBITER_NET_TRIES:-120}"); do
  if getent hosts deb.debian.org >/dev/null 2>&1; then echo "Network is up."; break; fi
  echo "Waiting for the network… ($i)"; sleep 5
done

# 2. Node.js, git, and the tools the Move-to-NVMe button needs
if [ -z "${ARBITER_SKIP_APT:-}" ]; then
  for i in 1 2 3; do
    apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y nodejs git rsync parted dosfstools && break
    echo "Package install failed, retrying in 20 s…"; sleep 20
  done
fi
if ! command -v node >/dev/null; then
  echo "FAILED: Node.js could not be installed. Is the Pi connected to a network with internet? Fix that and power-cycle the Pi — this will run again."
  exit 1
fi

# 3. Install the arbiter from the copy on the card (a git bundle keeps it update-ready)
rm -rf "$DEST"
if ! git clone -q "$SRC/arbiter.bundle" "$DEST"; then echo "FAILED: could not unpack the arbiter."; exit 1; fi
git -C "$DEST" remote remove origin 2>/dev/null   # the GitHub address is added later on the Setup page
cd "$DEST" && bash ./install.sh || { echo "FAILED: install.sh"; exit 1; }

# 4. rpi-clone for the Move-to-NVMe button (Jeff Geerling's maintained fork)
if [ -z "${ARBITER_SKIP_RPICLONE:-}" ] && ! command -v rpi-clone >/dev/null; then
  if git clone -q https://github.com/geerlingguy/rpi-clone.git /opt/rpi-clone; then
    cp /opt/rpi-clone/rpi-clone /opt/rpi-clone/rpi-clone-setup /usr/local/sbin/ && echo "rpi-clone installed."
  else
    echo "Note: rpi-clone could not be downloaded; the Setup page will try again when you press Move to NVMe."
  fi
fi

touch "$SRC/INSTALLED"
echo "=== Done. Open http://$(hostname).local:8080 or http://$(hostname -I | awk '{print $1}'):8080 ==="
