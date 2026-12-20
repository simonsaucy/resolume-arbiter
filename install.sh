#!/bin/bash
# On the Pi:
#   sudo git clone https://github.com/<you>/resolume-arbiter.git /opt/resolume-arbiter
#   cd /opt/resolume-arbiter && sudo ./install.sh
set -e
DIR="$(cd "$(dirname "$0")" && pwd)"
if ! command -v node >/dev/null; then apt-get update && apt-get install -y nodejs git; fi
git config --system --get-all safe.directory | grep -qx "$DIR" || git config --system --add safe.directory "$DIR"
sed "s#/opt/resolume-arbiter#$DIR#g" "$DIR/resolume-arbiter.service" > /etc/systemd/system/resolume-arbiter.service
systemctl daemon-reload
systemctl enable --now resolume-arbiter
echo "Running. Open http://$(hostname -I | awk '{print $1}'):8080"
