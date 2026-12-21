# Resolume Arbiter

Gatekeeper between ProPresenter (OSC), the lighting desk (Art-Net) and Resolume.
Only the source that owns control gets through. No npm dependencies (Node 18+).

![Control page](docs/screenshots/control.png)

## Screenshots

| | |
|---|---|
| **Monitor**: live OSC log and Art-Net universes | **Art-Net text view**: every channel with value and percent |
| ![Monitor](docs/screenshots/monitor.png) | ![Art-Net text view](docs/screenshots/monitor-text.png) |
| **Desk control**: one non-dim channel per function | **Network**: tagged VLANs and which network each signal lives on |
| ![Desk control](docs/screenshots/desk-control.png) | ![Network](docs/screenshots/network.png) |
| **Setup**: NVMe, GitHub updates, power | **On a phone** |
| ![Setup](docs/screenshots/setup.png) | <img src="docs/screenshots/phone.png" alt="Control page on a phone" width="260"> |

## Downloads
Each [release](../../releases) has one full package and every part on its own:

| File | What it is |
|---|---|
| `resolume-arbiter-<ver>-full.zip` | Everything below in one folder |
| `resolume-arbiter-<ver>-pi-app.tar.gz` | The Pi app (goes in `/opt/resolume-arbiter`) |
| `resolume-arbiter-companion-<ver>.tgz` | Companion module, import with **Import module package** |
| `resolume-arbiter-<ver>-qsys.lua` | Q-SYS script |
| `resolume-arbiter-<ver>-sd-card-setup.zip` | Mac SD card setup (Prepare card + first boot) |
| `SHA256SUMS.txt` | Checksums |

Publishing a release on GitHub builds and attaches these automatically (`.github/workflows/release.yml`). To build them yourself: `scripts/make-release.sh 1.0.0`.

## Signal flow
- Pro7 OSC output  -> Pi :7001  -> Resolume :7000 (when owner = PRO7 or BOTH)
- Desk Art-Net     -> Pi :6454  -> Resolume :6454 (when owner = LIGHTING or BOTH)
- The desk must send Art-Net ONLY to the Pi (unicast). If Resolume can also hear the desk
  directly (broadcast on the same VLAN), it will bypass the arbiter.

## Owners
PRO7 · LIGHTING · BOTH · NONE

## Ways to control it
| From | How | Blocked by Lock? |
|---|---|---|
| Web UI | http://PI:8080 | no |
| Q-SYS | TCP :7200, qsys/ResolumeArbiter.lua | no |
| Companion | TCP :7200, companion-module-resolume-arbiter | no |
| HTTP | GET /api/owner/pro7, /api/lock/toggle, POST /api/owner {"owner":"BOTH"} | no |
| OSC | /arbiter/owner/pro7 etc. on the OSC control port (7100) **or the Pro7 port (7001)** | yes |
| DMX | one channel per function (Settings → Desk control) | owner channels yes |

DMX desk control: one non-dim channel per function (ProPresenter, Lighting, Both, Nobody, Lock, Wait). Owner channels switch when they go to full; Lock and Wait are on while their channel is at full. On above 60 %, off below 40 %. Levels already up when the desk appears never trigger anything.
Lock is for stopping Pro7 or the desk from grabbing control themselves; operator surfaces still work.

## TCP protocol (:7200, lines end in CRLF)
Send: `OWNER PRO7|LIGHTING|BOTH|NONE`, `LOCK 0|1|TOGGLE`, `WAIT 0|1`, `STATE`, `PING`
Receive (on connect and on every change): `OWNER x`, `LOCKED 0|1`, `WAIT 0|1`, `HELD n`

## Wait for desk change
When Lighting gets control back, each universe is held until the desk actually changes it,
so the desk's old look doesn't snap onto the wall at handoff. Turn off in the web UI if not wanted.

## Install with no SSH, monitor or keyboard (recommended)
1. Flash **Raspberry Pi OS Lite (64-bit)** to a microSD card with Raspberry Pi Imager. In OS customisation set a
   hostname (e.g. `arbiter`), username and password.
2. Leave the card in the Mac and double-click `setup/Prepare card.command`. (First time: right-click → Open.)
3. Put the card in the Pi, connect Ethernet + power, wait ~5 minutes (it installs itself; needs internet).
4. Open `http://arbiter.local:8080` → **Setup** tab: Move to NVMe, connect GitHub, done.
   If it never comes up, put the card back in the Mac and read `arbiter/install-log.txt` on it.

## Install on the Pi (manual, over SSH)
1. Set up the Art-Net VLAN interface (nmcli, see chat).
2. `sudo git clone https://github.com/<you>/resolume-arbiter.git /opt/resolume-arbiter`
   then `cd /opt/resolume-arbiter && sudo ./install.sh`.
3. Open http://PI:8080, set the Resolume IPs, the Art-Net bind address and the DMX control channel.
4. Point Pro7's OSC output at PI:7001 and the desk's Art-Net at the Pi's Art-Net IP (unicast).
5. Logs: `journalctl -u resolume-arbiter -f`

## Companion module
Download [`companion-module-resolume-arbiter/dist/resolume-arbiter-1.0.5.tgz`](companion-module-resolume-arbiter/dist/resolume-arbiter-1.0.5.tgz) (GitHub's Download raw file button), then in Companion (v4.2 or newer):
**Modules → Import module package** → pick the file. Add it under **Connections** (search "Resolume Arbiter"),
set Host to the Pi's IP and Port to 7200.

To rebuild the package: `cd companion-module-resolume-arbiter && npm install && npm run package`.

## Updates
Push to `main` on GitHub. The Pi checks every 5 minutes (setting `update.checkMinutes` in config.json),
and the dashboard shows "Update ready" with the commit list. Install update runs `git pull --ff-only`
and restarts the service (control drops for ~2 seconds). Settings live in `config.json`, which is
not in git, so updates never overwrite them.
Private repo: add a read-only deploy key on the Pi (`ssh-keygen`, paste the .pub into the repo's
Settings → Deploy keys) and clone with the `git@github.com:` URL.

## Dashboard pages
- **Control:** owner buttons, Lock, wait-for-desk-change, live stats, log, update banner.
- **Monitor:** live OSC log (address, args, source, forwarded/blocked) with filter and pause,
  and an Art-Net universe list (source, packets/s, forwarded/blocked/held) with a 512-channel view.
- **Network:** tagged VLANs on one port. Give each VLAN an ID, the Pi's IP/prefix, and a role:
  Control, OSC (ProPresenter in) or DMX (Art-Net in). Apply creates `arb-vlan<ID>` connections in
  NetworkManager. If you don't press Keep within 90 s, it reverts automatically (also after a crash/reboot).
  The web page and TCP control always listen on every interface, so a bad VLAN setting can't lock you out.
- **Settings:** ports/IPs plus a Remote control card for the DMX control channel and the OSC commands.

## Stability notes
- Art-Net from the Pi's own IPs is ignored (prevents forwarding loops).
- With a DMX VLAN set, Art-Net is accepted only from that subnet, and desk broadcasts are received.
- Settings are saved atomically and flushed to disk, with a `config.json.bak` copy. A damaged
  config.json is restored from the backup automatically; an invalid value resets only that field
  (the original is kept as `config.json.bad`). Invalid settings are rejected by the API.
- Sockets re-bind automatically if an interface address changes.
