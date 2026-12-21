'use strict';
// Resolume Control Arbiter
// Gatekeeper between ProPresenter (OSC) and the lighting desk (Art-Net) and Resolume.
// Only the source that currently "owns" control is forwarded to Resolume.

const dgram = require('dgram');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile, spawn } = require('child_process');

const CONFIG_PATH = process.env.ARBITER_CONFIG || path.join(__dirname, 'config.json');

// ---------- update safety net ----------
// After an update, if the new version fails to start 3 times in a row, go back to the previous version.
const UPDATE_GUARD = path.join(__dirname, '.update-guard.json');
const ROLLED_BACK = path.join(__dirname, '.rolled-back');
let rolledBackNote = '';
try {
  const g = JSON.parse(fs.readFileSync(UPDATE_GUARD, 'utf8'));
  g.attempts = (g.attempts || 0) + 1;
  if (g.attempts > 3 && g.from) {
    require('child_process').execFileSync('git', ['reset', '--keep', g.from], { cwd: __dirname, timeout: 30000 });
    fs.unlinkSync(UPDATE_GUARD);
    fs.writeFileSync(ROLLED_BACK, 'The last update kept failing to start, so the arbiter went back to the previous version.');
    console.log('New version kept failing to start — rolled back');
    process.exit(1); // systemd restarts us on the previous version
  }
  fs.writeFileSync(UPDATE_GUARD, JSON.stringify(g));
  setTimeout(() => { try { fs.unlinkSync(UPDATE_GUARD); } catch {} }, 60000); // ran fine for a minute: keep it
} catch {}
try { rolledBackNote = fs.readFileSync(ROLLED_BACK, 'utf8'); fs.unlinkSync(ROLLED_BACK); } catch {}
const OWNERS = ['PRO7', 'LIGHTING', 'BOTH', 'NONE'];
const DMX_FUNCS = ['pro7', 'lighting', 'both', 'none', 'lock', 'wait'];
const DMX_OWNER = { pro7: 'PRO7', lighting: 'LIGHTING', both: 'BOTH', none: 'NONE' };
const DMX_LABEL = { pro7: 'ProPresenter', lighting: 'Lighting', both: 'Both', none: 'Nobody', lock: 'Lock', wait: 'Wait for desk change' };

const DEFAULTS = {
  web: { port: 8080 },
  hidden: { sources: [] },
  names: { devices: [] },      // names you gave Art-Net devices: [{ ip, name }]     // warnings the user cleared, e.g. 'artnet:192.168.109.246'
  osc: {
    listenPort: 7001,          // ProPresenter sends its OSC here instead of to Resolume
    resolumeHost: '10.0.0.20', // Resolume machine (control network)
    resolumePort: 7000,        // Resolume OSC input port
  },
  rosstalk: {
    listenPort: 7788,          // ProPresenter's RossTalk (TCP) device points here; 0 = off
    forwardHost: '',           // where allowed RossTalk goes on to (e.g. Companion's IP)
    forwardPort: 7788,         // Companion's RossTalk listener port
  },
  control: {
    tcpPort: 7200,             // line-based TCP control + live feedback (Q-SYS, Companion)
    oscPort: 7100,             // /arbiter/... control messages (Companion, Pro7 actions, etc.)
    feedbackHost: '',          // optional: send state back over OSC (e.g. to Companion)
    feedbackPort: 0,
  },
  artnet: {
    bindAddress: '0.0.0.0',    // or the Pi's Art-Net VLAN IP
    resolumeHost: '2.0.0.20',  // Resolume's Art-Net input IP
    controlEnabled: false,     // let the desk run the arbiter from DMX channels
    controlUniverse: 0,        // Art-Net port-address (Net/Sub/Uni as one number)
    // one non-dim channel per function, 0 = not used. Full = on, zero = off.
    controlChannels: { pro7: 1, lighting: 2, both: 3, none: 4, lock: 5, wait: 6 },
    passControlUniverse: false,
    deskIps: '',               // optional: only accept Art-Net from these IPs (comma separated)
  },
  network: {
    parent: 'eth0',                    // physical port carrying the tagged VLANs
    untaggedRoles: ['control', 'osc'], // what the native/untagged network is used for
    vlans: [],                         // [{ id: 20, name: 'Lighting', address: '2.0.0.50/8', roles: ['dmx'] }]
    // The Pi's own address on the untagged network. 'dhcp' leaves the Pi's normal connection alone.
    untagged: { mode: 'dhcp', address: '', gateway: '', dns: '' }, // static: address '192.168.110.20/22'
  },
  monitor: {
    watch: false,              // also capture Art-Net passing this port (needs switch port mirroring)
  },
  update: {
    branch: 'main',
    checkMinutes: 5,           // 0 = never check automatically
  },
  state: {
    owner: 'BOTH',
    locked: false,             // locked = ignore OSC/DMX owner requests (web/HTTP API still works)
    waitForChange: true,       // when lighting regains control, hold each universe until the desk changes it
  },
};

// ---------- config ----------
function deepMerge(base, over) {
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const k of Object.keys(over || {})) {
    if (over[k] && typeof over[k] === 'object' && !Array.isArray(over[k]) && base[k] && typeof base[k] === 'object') {
      out[k] = deepMerge(base[k], over[k]);
    } else if (k in base) {
      out[k] = over[k];
    }
  }
  return out;
}

let loadNote = '';
function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }

function loadRaw() {
  // config.json, or the last good copy if config.json is damaged (e.g. power cut mid-write)
  try { return readJson(CONFIG_PATH); } catch (e) {
    if (fs.existsSync(CONFIG_PATH)) {
      try { fs.copyFileSync(CONFIG_PATH, CONFIG_PATH + '.bad'); } catch {}
      try { const b = readJson(CONFIG_PATH + '.bak'); loadNote = 'config.json was damaged — restored settings from the backup copy'; return b; } catch {}
      loadNote = 'config.json was damaged and there was no backup — using defaults (old file kept as config.json.bad)';
    }
    return {};
  }
}

function loadConfig() { return deepMerge(DEFAULTS, loadRaw()); }

function writeFileDurable(file, text) {
  const tmp = file + '.tmp';
  const fd = fs.openSync(tmp, 'w');
  try { fs.writeSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
  try { const dfd = fs.openSync(path.dirname(file), 'r'); fs.fsyncSync(dfd); fs.closeSync(dfd); } catch {}
}

// Saves are batched: a burst of changes becomes one disk write within 200 ms, so the forwarding
// loop never waits on the disk. Pending changes are flushed on shutdown/restart.
let saveTimer = null;
function saveConfig() {
  if (!saveTimer) saveTimer = setTimeout(flushConfig, 200);
}
function flushConfig() {
  clearTimeout(saveTimer); saveTimer = null;
  // Write-then-rename is atomic, so config.json is always either the old or the new version.
  // The .bak copy is a second safety net in case the SD/NVMe filesystem itself gets damaged.
  const text = JSON.stringify(config, null, 2);
  try { writeFileDurable(CONFIG_PATH, text); writeFileDurable(CONFIG_PATH + '.bak', text); }
  catch (e) { addLog(`Could not save settings: ${e.message}`); }
}

const isPort = (n) => Number.isInteger(n) && n >= 1 && n <= 65535;
const isIp = (s) => /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(s || '') && s.split('.').every((o) => +o <= 255);

function validateConfig(c) {
  if (!Array.isArray(c.names.devices) || !c.names.devices.every((d) => d && isIp(d.ip) && typeof d.name === 'string' && d.name.length <= 40)) return 'Device names list is invalid';
  if (!Array.isArray(c.hidden.sources) || !c.hidden.sources.every((k) => typeof k === 'string')) return 'Hidden warnings list is invalid';
  if (!isPort(c.web.port)) return 'Web port must be 1–65535';
  if (!isPort(c.osc.listenPort)) return 'Pro7 OSC listen port must be 1–65535';
  if (!isPort(c.osc.resolumePort)) return 'Resolume OSC port must be 1–65535';
  if (!isPort(c.control.tcpPort)) return 'TCP control port must be 1–65535';
  if (!isPort(c.control.oscPort)) return 'OSC control port must be 1–65535';
  if (c.control.feedbackHost && !isIp(c.control.feedbackHost)) return 'OSC feedback host must be an IP address';
  if (c.control.feedbackHost && !isPort(c.control.feedbackPort)) return 'OSC feedback port must be 1–65535';
  if (!isIp(c.osc.resolumeHost)) return 'Resolume OSC host must be an IP address';
  if (!isIp(c.artnet.resolumeHost)) return 'Resolume Art-Net host must be an IP address';
  if (!isIp(c.artnet.bindAddress)) return 'Art-Net bind address must be an IP address (0.0.0.0 = all)';
  if (typeof c.artnet.deskIps !== 'string' || c.artnet.deskIps.split(',').map((x) => x.trim()).filter(Boolean).some((x) => !isIp(x))) return 'Desk IPs must be IP addresses separated by commas';
  if (!Number.isInteger(c.artnet.controlUniverse) || c.artnet.controlUniverse < 0 || c.artnet.controlUniverse > 32767) return 'DMX control universe must be 0–32767';
  {
    const used = [];
    for (const f of DMX_FUNCS) {
      const ch = c.artnet.controlChannels[f];
      if (!Number.isInteger(ch) || ch < 0 || ch > 512) return `DMX channel for ${DMX_LABEL[f]} must be 1–512 (or blank for not used)`;
      if (ch && used.includes(ch)) return `DMX channel ${ch} is used for two functions`;
      if (ch) used.push(ch);
    }
  }
  if (!(c.rosstalk.listenPort === 0 || isPort(c.rosstalk.listenPort))) return 'RossTalk port must be 1–65535 (or 0 for off)';
  if (!isPort(c.rosstalk.forwardPort)) return 'RossTalk forward port must be 1–65535';
  if (c.rosstalk.forwardHost && !/^[A-Za-z0-9.-]{1,253}$/.test(c.rosstalk.forwardHost)) return 'RossTalk forward address is not valid';
  if (c.rosstalk.listenPort && [c.control.tcpPort, c.web.port].includes(c.rosstalk.listenPort)) return 'RossTalk port must differ from the TCP control and web ports';
  const ports = [c.osc.listenPort, c.control.oscPort, c.control.tcpPort, c.web.port];
  if (new Set(ports.slice(0, 2)).size < 2) return 'Pro7 OSC port and OSC control port must be different';
  if (c.control.tcpPort === c.web.port) return 'TCP control port and web port must be different';
  if (ports.includes(6454)) return 'Port 6454 is reserved for Art-Net';
  if (!/^[\w./-]{1,100}$/.test(c.update.branch || '')) return 'Update branch name is not valid';
  if (typeof c.monitor.watch !== 'boolean') return 'Watch mode must be on or off';
  if (!(Number(c.update.checkMinutes) >= 0) || Number(c.update.checkMinutes) > 1440) return 'Update check minutes must be 0–1440 (0 = off, 1440 = once a day)';
  return null;
}

let config = loadConfig();
if (!OWNERS.includes(config.state.owner)) config.state.owner = 'BOTH';
if (config.artnet.controlUniverse === -1) { config.artnet.controlEnabled = false; config.artnet.controlUniverse = 0; } // old "off" value
{
  const bad = validateConfig(config);
  if (bad) { // never crash-loop on a bad config file: keep every valid setting, reset only the bad ones
    const good = deepMerge(DEFAULTS, { state: config.state, network: config.network });
    const reset = [];
    for (const g of Object.keys(DEFAULTS)) {
      if (g === 'state' || g === 'network') continue;
      for (const k of Object.keys(DEFAULTS[g])) {
        const trial = deepMerge(good, { [g]: { [k]: config[g][k] } });
        if (validateConfig(trial)) reset.push(`${g}.${k}`); else good[g][k] = config[g][k];
      }
    }
    try { fs.copyFileSync(CONFIG_PATH, CONFIG_PATH + '.bad'); } catch {}
    loadNote = `config.json had invalid values (${bad}) — reset only ${reset.join(', ')}; everything else kept`;
    config = good;
  }
}

// ---------- runtime state ----------
const stats = {
  osc: { in: 0, fwd: 0, blocked: 0, last: 0, pps: 0 },
  artnet: { in: 0, fwd: 0, blocked: 0, held: 0, last: 0, pps: 0 },
  control: { last: 0, lastSource: '' },
};
let lastCounts = { osc: 0, artnet: 0 };
const lastDmx = new Map();   // universe -> Buffer (latest from desk)
const lastSeen = new Map();  // universe -> ms timestamp
const gated = new Map();     // universe -> Buffer snapshot (held until desk changes)
const dmxControl = { values: {}, on: {}, seen: {}, last: 0 };
let log = [];

// ---------- monitor buffers ----------
const oscMon = [];             // recent OSC messages
let oscSeq = 0;
const anMon = new Map();       // universe -> { src, count, pps, prev, last, status, data }

function fmtArg(a) {
  if (typeof a === 'number') return Number.isInteger(a) ? String(a) : a.toFixed(3);
  if (typeof a === 'string') return JSON.stringify(a);
  return String(a);
}

function monitorOsc(buf, rinfo, port, action) {
  let msgs;
  try { msgs = parseOsc(buf); } catch { msgs = [{ address: '<unparsable>', args: [] }]; }
  for (const m of msgs) {
    oscMon.push({ seq: ++oscSeq, t: Date.now(), src: rinfo.address, port, address: m.address, args: m.args.map(fmtArg).join(' '), action });
  }
  if (oscMon.length > 300) oscMon.splice(0, oscMon.length - 300);
}

function monitorArtnet(universe, rinfo, data, status) {
  let u = anMon.get(universe);
  if (!u) {
    if (anMon.size >= 256) return;
    u = { count: 0, pps: 0, prev: 0 };
    anMon.set(universe, u);
  }
  u.src = rinfo.address; u.count++; u.last = Date.now(); u.status = status; u.data = data;
  (u.sources ||= new Map()).set(rinfo.address, u.last);
  if (u.sources.size > 8) u.sources.delete(u.sources.keys().next().value);
}

// ---------- Art-Net devices (ArtPoll scan) ----------
const artDevices = new Map(); // ip -> { ip, name, longName, mac, outputs: [], inputs: [], last }
function recordPollReply(buf, from) {
  const ip = `${buf[10]}.${buf[11]}.${buf[12]}.${buf[13]}`;
  const str = (a, n) => buf.toString('latin1', a, a + n).replace(/\0.*$/s, '').trim();
  const net = buf[18] & 0x7f, sub = buf[19] & 0x0f;
  const nPorts = Math.min(4, buf.readUInt16BE(172));
  const outputs = [], inputs = [];
  for (let i = 0; i < nPorts; i++) {
    const t = buf[174 + i];
    if (t & 0x80) outputs.push((net << 8) | (sub << 4) | (buf[190 + i] & 0x0f));
    if (t & 0x40) inputs.push((net << 8) | (sub << 4) | (buf[186 + i] & 0x0f));
  }
  const mac = [...buf.subarray(201, 207)].map((b) => b.toString(16).padStart(2, '0')).join(':');
  const key = `${ip}|${buf[200] || 0}`; // one node can answer once per port group (BindIndex)
  const prev = artDevices.get(key);
  if (!prev && artDevices.size >= 256) return;
  artDevices.set(key, { ip: ip === '0.0.0.0' ? from : ip, name: str(26, 18), longName: str(44, 64), mac: mac === '00:00:00:00:00:00' ? '' : mac, outputs, inputs, last: Date.now() });
}

function broadcastAddrs() {
  // Every network the Pi is on (lighting and control), so devices anywhere answer.
  const out = new Set();
  for (const i of ipv4Interfaces()) {
    if (!i.cidr) continue;
    const [a, bits] = i.cidr.split('/');
    const ipn = a.split('.').reduce((x, o) => (x << 8) + Number(o), 0) >>> 0;
    const mask = bits === '0' ? 0 : (~0 << (32 - Number(bits))) >>> 0;
    const b = (ipn | (~mask >>> 0)) >>> 0;
    out.add([24, 16, 8, 0].map((s) => (b >>> s) & 255).join('.'));
  }
  if (!out.size) out.add('255.255.255.255');
  return [...out];
}

function scanArtnet() {
  if (!artnet) return { ok: false, error: 'Art-Net port is not open' };
  const poll = Buffer.alloc(14);
  poll.write('Art-Net\0', 0, 'latin1'); poll.writeUInt16LE(0x2000, 8); poll[10] = 0; poll[11] = 14; poll[12] = 0; poll[13] = 0;
  try { artnet.setBroadcast(true); } catch {}
  const to = broadcastAddrs();
  for (const a of to) artnet.send(poll, 6454, a, () => {});
  addLog(`Art-Net scan sent to ${to.join(', ')}`);
  return { ok: true, to };
}

// ---------- Watch mode: capture Art-Net passing this port (switch port mirroring) ----------
const watchMon = new Map(); // "src>dst|universe" -> { src, dst, universe, count, pps, prev, last, data }
const watch_ = { running: false, error: '', packets: 0, proc: null, timer: null, installing: false };
function watchPacket(src, dst, payload) {
  if (payload.length < 10 || payload.toString('latin1', 0, 8) !== 'Art-Net\0') return;
  if (ownIps.has(src) || ownIps.has(dst)) return; // to/from the Pi itself: already in the main table
  const op = payload.readUInt16LE(8);
  if (op === 0x2100 && payload.length >= 207) return recordPollReply(payload, src);
  if (op !== 0x5000 || payload.length < 18) return;
  watch_.packets++;
  const universe = payload[14] | (payload[15] << 8);
  const len = Math.min(payload.readUInt16BE(16), payload.length - 18, 512);
  const key = `${src}>${dst}|${universe}`;
  let w = watchMon.get(key);
  if (!w) { if (watchMon.size >= 512) return; w = { src, dst, universe, count: 0, pps: 0, prev: 0 }; watchMon.set(key, w); }
  w.count++; w.last = Date.now(); w.data = Buffer.from(payload.subarray(18, 18 + len));
}

// Minimal pcap stream reader (tcpdump -w -): Ethernet with optional 802.1Q tags, or Linux cooked capture.
function pcapReader(onPacket) {
  let buf = Buffer.alloc(0), le = true, link = 1, gotHeader = false;
  return (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    if (!gotHeader) {
      if (buf.length < 24) return;
      const magic = buf.readUInt32LE(0);
      le = magic === 0xa1b2c3d4 || magic === 0xa1b23c4d;
      link = le ? buf.readUInt32LE(20) : buf.readUInt32BE(20);
      buf = buf.subarray(24); gotHeader = true;
    }
    while (buf.length >= 16) {
      const incl = le ? buf.readUInt32LE(8) : buf.readUInt32BE(8);
      if (incl > 262144) { buf = Buffer.alloc(0); return; } // corrupt stream: drop it
      if (buf.length < 16 + incl) break;
      const f = buf.subarray(16, 16 + incl);
      buf = buf.subarray(16 + incl);
      try {
        let off, type;
        if (link === 113) { off = 16; type = f.readUInt16BE(14); }
        else { off = 14; type = f.readUInt16BE(12); while ((type === 0x8100 || type === 0x88a8) && f.length >= off + 4) { type = f.readUInt16BE(off + 2); off += 4; } }
        if (type !== 0x0800 || f.length < off + 28) continue;
        const ihl = (f[off] & 15) * 4;
        if (f[off + 9] !== 17) continue;
        const src = `${f[off + 12]}.${f[off + 13]}.${f[off + 14]}.${f[off + 15]}`;
        const dst = `${f[off + 16]}.${f[off + 17]}.${f[off + 18]}.${f[off + 19]}`;
        const u = off + ihl;
        onPacket(src, dst, f.subarray(u + 8, Math.min(f.length, u + f.readUInt16BE(u + 4))));
      } catch {}
    }
  };
}

async function startWatch() {
  stopWatch();
  if (!config.monitor.watch) return;
  let have = await run('which', ['tcpdump']);
  if (!have.ok) {
    watch_.installing = true; watch_.error = ''; stateChanged();
    addLog('Watch mode: installing the capture tool (tcpdump)…');
    const r = await run('apt-get', ['install', '-y', 'tcpdump'], { timeout: 300000 });
    watch_.installing = false;
    have = await run('which', ['tcpdump']);
    if (!have.ok) { watch_.error = `Couldn't install tcpdump: ${(r.err || '').split('\n').pop()}`; addLog(`Watch mode: ${watch_.error}`); stateChanged(); return; }
  }
  if (!config.monitor.watch) return;
  const iface = config.network.parent || 'eth0';
  const p = spawn('tcpdump', ['-i', iface, '-n', '-U', '-s', '600', '-w', '-', 'udp port 6454 or (vlan and udp port 6454)'], { stdio: ['ignore', 'pipe', 'pipe'] });
  watch_.proc = p; watch_.running = true; watch_.error = ''; stateChanged();
  addLog(`Watch mode on: capturing Art-Net passing ${iface}`);
  const feed = pcapReader(watchPacket);
  p.stdout.on('data', feed);
  let errText = '';
  p.stderr.on('data', (d) => { errText = (errText + d).slice(-400); });
  p.on('error', (e) => { errText = e.message; });
  p.on('close', () => {
    if (watch_.proc !== p) return;
    watch_.proc = null; watch_.running = false;
    if (config.monitor.watch) {
      watch_.error = (errText.trim().split('\n').filter((l) => !/listening on|packets (captured|received|dropped)/.test(l)).pop() || 'capture stopped');
      addLog(`Watch mode stopped (${watch_.error}) — retrying in 10 s`);
      watch_.timer = setTimeout(startWatch, 10000);
    }
    stateChanged();
  });
}
function stopWatch() {
  clearTimeout(watch_.timer);
  const p = watch_.proc; watch_.proc = null; watch_.running = false;
  if (p) { try { p.kill(); } catch {} }
}

function addLog(msg) {
  log.unshift({ t: Date.now(), msg: String(msg) });
  log = log.slice(0, 100);
  console.log(`${new Date().toISOString()}  ${msg}`);
}

let lockedLogAt = 0;
const allowsPro7 = () => config.state.owner === 'PRO7' || config.state.owner === 'BOTH';
const allowsLighting = () => config.state.owner === 'LIGHTING' || config.state.owner === 'BOTH';

function setOwner(owner, source) {
  owner = String(owner || '').toUpperCase();
  if (owner === 'PROPRESENTER') owner = 'PRO7';
  if (owner === 'LX' || owner === 'LIGHTS') owner = 'LIGHTING';
  if (!OWNERS.includes(owner)) return { ok: false, error: `unknown owner "${owner}"` };
  const remote = source === 'osc' || source === 'dmx';
  if (remote && config.state.locked) {
    const now = Date.now();
    if (now - lockedLogAt > 1000) { lockedLogAt = now; addLog(`Ignored ${owner} from ${source} (locked)`); }
    return { ok: false, error: 'locked' };
  }
  if (owner === config.state.owner) return { ok: true };

  const hadLighting = allowsLighting();
  config.state.owner = owner;
  if (!hadLighting && allowsLighting() && config.state.waitForChange) {
    gated.clear();
    const now = Date.now();
    for (const [u, buf] of lastDmx) if (now - (lastSeen.get(u) || 0) < 5000) gated.set(u, Buffer.from(buf));
  }
  if (!allowsLighting()) gated.clear();

  stats.control.last = Date.now();
  stats.control.lastSource = source;
  addLog(`Owner → ${owner} (${source})`);
  saveConfig();
  stateChanged();
  return { ok: true };
}

function setWait(on, source) {
  config.state.waitForChange = !!on;
  if (!on) gated.clear();
  addLog(`Wait for desk change ${on ? 'on' : 'off'} (${source})`);
  saveConfig();
  stateChanged();
  return { ok: true };
}

function setLock(locked, source) {
  config.state.locked = !!locked;
  addLog(`${locked ? 'Locked' : 'Unlocked'} (${source})`);
  saveConfig();
  stateChanged();
  return { ok: true };
}

// ---------- OSC helpers ----------
function oscString(buf, off) {
  let end = off;
  while (end < buf.length && buf[end] !== 0) end++;
  const s = buf.toString('utf8', off, end);
  return [s, (end + 4) & ~3];
}

function parseOsc(buf, depth = 0) {
  const msgs = [];
  if (buf.length < 4 || depth > 8) return msgs;
  let [addr, off] = oscString(buf, 0);
  if (addr === '#bundle') {
    off = 16;
    while (off + 4 <= buf.length && msgs.length < 256) {
      const size = buf.readInt32BE(off);
      if (size <= 0 || off + 4 + size > buf.length) break; // malformed bundle
      msgs.push(...parseOsc(buf.subarray(off + 4, off + 4 + size), depth + 1));
      off += 4 + size;
    }
    return msgs;
  }
  const args = [];
  if (off < buf.length && buf[off] === 0x2c) {
    let tags;
    [tags, off] = oscString(buf, off);
    for (const t of tags.slice(1)) {
      if (t === 'i') { args.push(buf.readInt32BE(off)); off += 4; }
      else if (t === 'f') { args.push(buf.readFloatBE(off)); off += 4; }
      else if (t === 's') { let s; [s, off] = oscString(buf, off); args.push(s); }
      else if (t === 'd') { args.push(buf.readDoubleBE(off)); off += 8; }
      else if (t === 'h') { args.push(Number(buf.readBigInt64BE(off))); off += 8; }
      else if (t === 'b') { const n = buf.readInt32BE(off); args.push(`<blob ${n}b>`); off += 4 + ((n + 3) & ~3); }
      else if (t === 'T') args.push(true);
      else if (t === 'F') args.push(false);
      else break;
    }
  }
  msgs.push({ address: addr, args });
  return msgs;
}

function padStr(s) {
  const b = Buffer.from(s + '\0');
  return Buffer.concat([b, Buffer.alloc((4 - (b.length % 4)) % 4)]);
}

function encodeOsc(address, args) {
  let tags = ',';
  const parts = [];
  for (const a of args) {
    if (typeof a === 'string') { tags += 's'; parts.push(padStr(a)); }
    else { tags += 'i'; const b = Buffer.alloc(4); b.writeInt32BE(a | 0); parts.push(b); }
  }
  return Buffer.concat([padStr(address), padStr(tags), ...parts]);
}

// ---------- sockets ----------
let oscIn, oscOut, controlIn, artnet, artnetOut, server;
let dmxNet = null, oscNet = null, deskAllow = new Set();
let ownIps = new Set();
function refreshOwnIps() {
  ownIps = new Set(['127.0.0.1']);
  for (const addrs of Object.values(os.networkInterfaces())) for (const a of addrs || []) if (a.family === 'IPv4') ownIps.add(a.address);
}
const retryTimers = new Set();

let feedbackErrAt = 0;
function sendFeedback() {
  const { feedbackHost, feedbackPort } = config.control;
  if (!feedbackHost || !feedbackPort || !controlIn) return;
  const done = (err) => {
    if (!err) return;
    const now = Date.now();
    if (now - feedbackErrAt > 30000) { feedbackErrAt = now; addLog(`Can't send OSC feedback to ${feedbackHost}:${feedbackPort} (${err.code || err.message})`); }
  };
  controlIn.send(encodeOsc('/arbiter/owner', [config.state.owner]), feedbackPort, feedbackHost, done);
  controlIn.send(encodeOsc('/arbiter/locked', [config.state.locked ? 1 : 0]), feedbackPort, feedbackHost, done);
}

function handleControlOsc(msg) {
  const a = msg.address.toLowerCase();
  const v = msg.args[0];
  if (a === '/arbiter/owner') return setOwner(v, 'osc');
  const m = a.match(/^\/arbiter\/owner\/(pro7|lighting|both|none)$/);
  if (m) return setOwner(m[1], 'osc');
  // Lock only via OSC if currently unlocked — unlocking needs the web UI or HTTP API.
  if (a === '/arbiter/lock') {
    const on = v === undefined ? true : !!Number(v) || v === true;
    if (!on && config.state.locked) return addLog('Unlock over OSC refused — use web/HTTP');
    return setLock(on, 'osc');
  }
  if (a === '/arbiter/state') return sendFeedback();
}

// Desk control: each function has its own channel, used like a switch.
// On above 60%, off below 40% (the gap stops a fader parked near half from flickering).
// Owner channels act when they go on. Lock and Wait follow the channel: on = on, off = off.
// Only changes count: when the desk first appears (or comes back after 5 s of silence) its
// current levels are taken as the starting point, so a reboot never flips anything.
function handleDmxControl(data, len) {
  const now = Date.now();
  const fresh = now - dmxControl.last > 5000;
  dmxControl.last = now;
  for (const f of DMX_FUNCS) {
    const ch = config.artnet.controlChannels[f];
    if (!ch || ch > len) { dmxControl.values[f] = null; dmxControl.on[f] = false; continue; }
    const v = data[ch - 1];
    const was = dmxControl.on[f];
    const on = v >= 153 ? true : v <= 102 ? false : !!was;
    dmxControl.values[f] = v; dmxControl.on[f] = on;
    if (fresh || dmxControl.seen[f] !== ch) { dmxControl.seen[f] = ch; continue; } // starting point only
    if (on === !!was) continue;
    if (f === 'lock') { if (on !== config.state.locked) setLock(on, 'desk'); }
    else if (f === 'wait') { if (on !== config.state.waitForChange) setWait(on, 'desk'); }
    else if (on) setOwner(DMX_OWNER[f], 'dmx');
  }
}

function handleArtnet(buf, rinfo) {
  if (buf.length < 10 || buf.toString('latin1', 0, 8) !== 'Art-Net\0') return;
  const src = rinfo.address;
  if (buf.length >= 207 && buf.readUInt16LE(8) === 0x2100) { if (!ownIps.has(src)) recordPollReply(buf, src); return; }
  // Never take Art-Net from Resolume itself (its pixel-map output would loop back into its input)
  if (src === config.artnet.resolumeHost || src === config.osc.resolumeHost) return;
  if (ownIps.has(src)) return;                                // never re-forward our own packets (loop guard)
  const opcode = buf.readUInt16LE(8);
  if (!inNet(src, dmxNet) || (deskAllow.size && !deskAllow.has(src))) {
    if (opcode === 0x5000) noteStray('artnet', src);
    return;
  }
  if (opcode !== 0x5000 && opcode !== 0x5200) return;        // ArtDmx and ArtSync only

  if (opcode === 0x5200) {
    if (allowsLighting()) (artnetOut || artnet).send(buf, 6454, config.artnet.resolumeHost, onSendResult('artnet'));
    return;
  }

  if (buf.length < 18) return; // ArtDmx header is 18 bytes
  stats.artnet.in++;
  stats.artnet.last = Date.now();
  const universe = buf[14] | (buf[15] << 8);
  const len = Math.min(buf.readUInt16BE(16), buf.length - 18);
  const data = buf.subarray(18, 18 + len);

  const mdata = Buffer.from(data);
  // DMX control channel
  if (config.artnet.controlEnabled && universe === config.artnet.controlUniverse) {
    handleDmxControl(data, len);
    if (!config.artnet.passControlUniverse) return monitorArtnet(universe, rinfo, mdata, 'control');
  }

  lastDmx.set(universe, mdata);
  lastSeen.set(universe, Date.now());

  if (!allowsLighting()) { stats.artnet.blocked++; return monitorArtnet(universe, rinfo, mdata, 'blocked'); }

  if (gated.has(universe)) {
    if (gated.get(universe).equals(data)) { stats.artnet.held++; return monitorArtnet(universe, rinfo, mdata, 'held'); }
    gated.delete(universe);
    addLog(`Universe ${universe} released (desk changed)`);
    stateChanged();
  }

  (artnetOut || artnet).send(buf, 6454, config.artnet.resolumeHost, onSendResult('artnet'));
  stats.artnet.fwd++;
  monitorArtnet(universe, rinfo, mdata, 'fwd');
}

function closeSockets() {
  for (const t of retryTimers) clearTimeout(t);
  retryTimers.clear();
  for (const s of [oscIn, oscOut, controlIn, artnet, artnetOut]) { try { s && s.close(); } catch {} }
  oscIn = oscOut = controlIn = artnet = artnetOut = null;
}

// ---------- interface/role helpers ----------
function ipv4Interfaces() {
  const out = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) if (a.family === 'IPv4' && !a.internal) out.push({ name, address: a.address, cidr: a.cidr, netmask: a.netmask });
  }
  return out;
}

const ipToInt = (ip) => ip.split('.').reduce((n, o) => ((n << 8) + Number(o)) >>> 0, 0);

function localIpFor(host) {
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(host || '')) return null;
  const h = ipToInt(host);
  for (const i of ipv4Interfaces()) {
    const m = ipToInt(i.netmask);
    if ((ipToInt(i.address) & m) === (h & m)) return i.address;
  }
  return null;
}

// Which local IP a role (control / osc / dmx) should listen on
function bindFor(role, fallback = '0.0.0.0') {
  const n = config.network;
  const v = (n.vlans || []).find((x) => (x.roles || []).includes(role));
  if (v) return String(v.address).split('/')[0];
  if ((n.vlans || []).length && (n.untaggedRoles || []).includes(role)) {
    const p = ipv4Interfaces().find((i) => i.name === n.parent);
    if (p) return p.address;
  }
  return fallback;
}

function subnetOf(ip, bits) {
  const mask = Number(bits) === 0 ? 0 : (0xffffffff << (32 - Number(bits))) >>> 0;
  return { net: (ipToInt(ip) & mask) >>> 0, mask, label: `${ip}/${bits}` };
}
const inNet = (ip, n) => !n || ((ipToInt(ip) & n.mask) >>> 0) === n.net;

// The network a role (dmx / osc) lives on, or null = accept from anywhere (no VLANs set up)
function roleSubnet(role) {
  const n = config.network;
  if (!(n.vlans || []).length) return null;
  const v = n.vlans.find((x) => (x.roles || []).includes(role));
  if (v) { const [ip, bits] = String(v.address).split('/'); return subnetOf(ip, bits); }
  const p = ipv4Interfaces().find((i) => i.name === n.parent);
  if (p) { const [ip, bits] = p.cidr.split('/'); return subnetOf(ip, bits); }
  return null;
}
function dmxSubnet() { return roleSubnet('dmx'); }

// ---------- production health tracking ----------
const strays = { osc: new Map(), artnet: new Map() };    // traffic arriving on the wrong network: ip -> last seen
function noteStray(kind, ip) {
  const m = strays[kind];
  if (!m.has(ip) && m.size >= 64) m.delete(m.keys().next().value);   // keep the list bounded
  m.set(ip, Date.now());
}
const isHidden = (key) => (config.hidden.sources || []).includes(key);
const nameOf = (ip) => ((config.names.devices || []).find((d) => d.ip === ip) || {}).name || '';
const withName = (ip) => { const n = nameOf(ip); return n ? `${n} (${ip})` : ip; };
function setDeviceName(ip, name) {
  if (!isIp(ip)) return { ok: false, error: 'Not an IP address' };
  name = String(name || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 40);
  const rest = (config.names.devices || []).filter((d) => d.ip !== ip);
  if (!name && rest.length === (config.names.devices || []).length) return { ok: true };
  if (name && rest.length >= 256) return { ok: false, error: 'Too many named devices' };
  config.names.devices = name ? [...rest, { ip, name }] : rest;
  saveConfig(); addLog(name ? `Named ${ip} "${name}"` : `Removed the name for ${ip}`); stateChanged();
  return { ok: true };
}
function hideWarning(key) {
  if (typeof key !== 'string' || !/^(osc|artnet):[\d.]{7,15}$/.test(key)) return { ok: false, error: 'Unknown warning' };
  if (!isHidden(key)) { config.hidden.sources = [...(config.hidden.sources || []), key]; saveConfig(); addLog(`Warning hidden: ${key.replace(':', ' from ')}`); }
  stateChanged();
  return { ok: true };
}
function unhideWarning(key) {
  config.hidden.sources = key ? (config.hidden.sources || []).filter((k) => k !== key) : [];
  saveConfig(); addLog(key ? `Warning shown again: ${key.replace(':', ' from ')}` : 'All hidden warnings shown again');
  stateChanged();
  return { ok: true };
}
const sendErr = { osc: { t: 0, msg: '', logged: 0 }, artnet: { t: 0, msg: '', logged: 0 } };
function onSendResult(kind) {
  return (err) => {
    if (!err) return;
    const e = sendErr[kind];
    e.t = Date.now(); e.msg = err.code || err.message;
    if (e.t - e.logged > 30000) { e.logged = e.t; addLog(`Can't send ${kind === 'osc' ? 'OSC' : 'Art-Net'} to Resolume: ${e.msg}`); }
  };
}
let noticeUntil = 0, notice = '';
function setNotice(msg, hours = 24) { notice = msg; noticeUntil = Date.now() + hours * 3600000; }

function bindings() {
  return {
    control: bindFor('control'),
    osc: bindFor('osc'),
    dmx: bindFor('dmx', config.artnet.bindAddress),
    resolumeOscVia: localIpFor(config.osc.resolumeHost) || 'routed',
    resolumeArtnetVia: localIpFor(config.artnet.resolumeHost) || 'routed',
  };
}

const socketProblems = new Map(); // name -> message, shown on the dashboard

function bindUdp(name, port, address, onMsg, assign) {
  const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  if (onMsg) s.on('message', onMsg);
  s.on('listening', () => { if (socketProblems.delete(name)) stateChanged(); });
  s.on('error', (e) => {
    addLog(`${name} socket error on ${address}:${port}: ${e.message}`);
    socketProblems.set(name, e.code === 'EADDRINUSE' ? `Port ${port} is already used by another program`
      : e.code === 'EADDRNOTAVAIL' ? `Address ${address} isn't on this Pi (yet) — retrying` : e.message);
    stateChanged();
    if (e.code === 'EADDRNOTAVAIL' && assign) { // address not up yet (boot, cable, VLAN) — retry just this socket
      try { s.close(); } catch {}
      const t = setTimeout(() => { retryTimers.delete(t); assign(bindUdp(name, port, address, onMsg, assign)); }, 5000);
      retryTimers.add(t);
    }
  });
  s.bind(port, address, () => { if (port) addLog(`${name} listening on ${address}:${port}`); });
  return s;
}

function openSockets() {
  closeSockets();
  refreshOwnIps();
  const b = bindings();
  oscOut = bindUdp('OSC out', 0, '0.0.0.0');
  oscNet = roleSubnet('osc');
  deskAllow = new Set(String(config.artnet.deskIps || '').split(',').map((x) => x.trim()).filter(Boolean));
  oscIn = bindUdp('OSC (Pro7)', config.osc.listenPort, oscNet ? '0.0.0.0' : b.osc, onPro7Osc, (s) => { oscIn = s; });
  controlIn = bindUdp('OSC control', config.control.oscPort, b.control, onControlOsc, (s) => { controlIn = s; });
  // With a DMX VLAN: listen on all addresses so broadcast Art-Net arrives, and filter by the DMX subnet.
  dmxNet = dmxSubnet();
  artnet = bindUdp('Art-Net in', 6454, dmxNet ? '0.0.0.0' : b.dmx, handleArtnet, (s) => { artnet = s; });
  lastBindings = JSON.stringify(b);
  // If Resolume's Art-Net input is on a different local network than the desk, send from that interface
  const outIp = localIpFor(config.artnet.resolumeHost);
  if (outIp && outIp !== b.dmx && b.dmx !== '0.0.0.0') artnetOut = bindUdp('Art-Net out', 6454, outIp, handleArtnet, (s) => { artnetOut = s; });
}

function onPro7Osc(buf, rinfo) {
    if (!inNet(rinfo.address, oscNet) && !ownIps.has(rinfo.address)) { noteStray('osc', rinfo.address); return; }
    // /arbiter/... from ProPresenter = a control command (works whoever owns control, unless locked); never sent to Resolume
    if (buf.length > 9 && buf.toString('latin1', 0, 9) === '/arbiter/') {
      monitorOsc(buf, rinfo, 'pro7', 'control');
      try { parseOsc(buf).forEach(handleControlOsc); } catch (e) { addLog(`Bad control OSC: ${e.message}`); }
      return;
    }
    stats.osc.in++;
    stats.osc.last = Date.now();
    if (allowsPro7()) {
      oscOut.send(buf, config.osc.resolumePort, config.osc.resolumeHost, onSendResult('osc'));
      stats.osc.fwd++;
      monitorOsc(buf, rinfo, 'pro7', 'fwd');
    } else { stats.osc.blocked++; monitorOsc(buf, rinfo, 'pro7', 'blocked'); }
}

function onControlOsc(buf, rinfo) {
  monitorOsc(buf, rinfo, 'control', 'control');
  try { parseOsc(buf).forEach(handleControlOsc); } catch (e) { addLog(`Bad control OSC: ${e.message}`); }
}

// 7. If an interface address changes (DHCP, cable pulled, VLAN came up late), re-bind automatically
let lastBindings = '';
setInterval(() => {
  refreshOwnIps();
  const now = JSON.stringify(bindings());
  if (lastBindings && now !== lastBindings) { addLog('Network addresses changed — re-binding sockets'); openSockets(); }
}, 10000);

// ---------- VLANs via NetworkManager (nmcli) ----------
// Only connections named "arb-vlan<id>" are created/changed/removed — nothing else on the Pi is touched.
const ROLES = ['control', 'osc', 'dmx'];
const net_ = { supported: false, pending: null, error: '' };
const PENDING_PATH = CONFIG_PATH + '.netpending';
let rollbackTimer;

function nmcli(args) {
  return new Promise((resolve, reject) =>
    execFile('nmcli', args, { timeout: 20000 }, (e, out, err) =>
      e ? reject(new Error((err || e.message).trim())) : resolve(out.trim())));
}
nmcli(['--version']).then(() => {
  net_.supported = process.platform === 'linux';
  // A network change was never confirmed before a restart/crash — undo it now
  try {
    const pend = JSON.parse(fs.readFileSync(PENDING_PATH, 'utf8'));
    net_.pending = pend;
    addLog('Unconfirmed network change found after restart — reverting');
    revertNetwork();
  } catch {}
}).catch(() => {});

function validateNetwork(n) {
  if (!n || typeof n !== 'object') return 'missing network settings';
  if (!/^[a-zA-Z0-9_-]{1,12}$/.test(n.parent || '')) return 'parent interface name is not valid';
  if (!Array.isArray(n.vlans)) return 'vlans must be a list';
  const ids = new Set();
  for (const v of n.vlans) {
    if (!Number.isInteger(v.id) || v.id < 1 || v.id > 4094) return `VLAN ID ${v.id} must be 1–4094`;
    if (ids.has(v.id)) return `VLAN ${v.id} is listed twice`;
    ids.add(v.id);
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(v.address || '');
    if (!m || m.slice(1, 5).some((o) => +o > 255) || +m[5] < 1 || +m[5] > 30) return `VLAN ${v.id}: address must look like 2.0.0.50/8`;
    if (!Array.isArray(v.roles) || v.roles.some((r) => !ROLES.includes(r))) return `VLAN ${v.id}: unknown role`;
  }
  for (const r of ROLES) {
    const n_ = n.vlans.filter((v) => v.roles.includes(r)).length;
    if (n_ > 1) return `Only one VLAN can have the ${r} role`;
  }
  if (!Array.isArray(n.untaggedRoles) || n.untaggedRoles.some((r) => !ROLES.includes(r))) return 'unknown untagged role';
  const u = n.untagged;
  if (u !== undefined) {
    if (!u || typeof u !== 'object' || !['dhcp', 'static'].includes(u.mode)) return 'untagged address mode must be DHCP or static';
    if (u.mode === 'static') {
      const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(u.address || '');
      if (!m || m.slice(1, 5).some((o) => +o > 255) || +m[5] < 1 || +m[5] > 30) return "Pi's address must look like 192.168.110.20/22";
      const ip = m.slice(1, 5).join('.'), bits = +m[5];
      const mask = bits ? (0xffffffff << (32 - bits)) >>> 0 : 0;
      const host = ipToInt(ip) & ~mask >>> 0;
      if (host === 0 || host === (~mask >>> 0)) return `${u.address} is the network or broadcast address — pick a host address`;
      if (u.gateway) {
        if (!isIp(u.gateway)) return 'gateway must be an IP like 192.168.108.1';
        if ((ipToInt(u.gateway) & mask) !== (ipToInt(ip) & mask)) return `gateway ${u.gateway} isn't inside ${u.address}`;
        if (u.gateway === ip) return "gateway can't be the Pi's own address";
      }
      const dns = String(u.dns || '').split(/[\s,]+/).filter(Boolean);
      if (dns.length > 3 || dns.some((d) => !isIp(d))) return 'DNS must be up to 3 IPs separated by commas';
      for (const v of n.vlans) if (String(v.address).split('/')[0] === ip) return `${ip} is already used by VLAN ${v.id}`;
    }
  }
  return null;
}

// Static address on the untagged network: our own connection "arb-wired" on the parent port, preferred
// over the Pi's stock wired connection. DHCP = delete it and hand the port back to the stock connection.
async function applyUntaggedToHost(n) {
  const u = n.untagged || { mode: 'dhcp' };
  const names = (await nmcli(['-t', '-f', 'NAME', 'connection', 'show'])).split('\n');
  const have = names.includes('arb-wired');
  if (u.mode !== 'static') {
    if (have) {
      await nmcli(['connection', 'delete', 'arb-wired']);
      await nmcli(['device', 'connect', n.parent]).catch((e) => addLog(`Couldn't hand ${n.parent} back to DHCP: ${e.message}`));
    }
    return;
  }
  // Already set to exactly this (e.g. only the VLANs changed): leave it alone so the port doesn't blip
  const cur = config.network;
  if (have && cur.parent === n.parent && JSON.stringify(cur.untagged) === JSON.stringify(u)) return;
  const dns = String(u.dns || '').split(/[\s,]+/).filter(Boolean).join(',');
  const props = ['connection.interface-name', n.parent, 'connection.autoconnect', 'yes', 'connection.autoconnect-priority', '100',
                 'ipv4.method', 'manual', 'ipv4.addresses', u.address, 'ipv4.ignore-auto-dns', 'yes', 'ipv6.method', 'disabled'];
  if (have) await nmcli(['connection', 'modify', 'arb-wired', ...props, 'ipv4.gateway', u.gateway || '', 'ipv4.dns', dns]);
  else await nmcli(['connection', 'add', 'type', 'ethernet', 'con-name', 'arb-wired', ...props,
                    ...(u.gateway ? ['ipv4.gateway', u.gateway] : []), ...(dns ? ['ipv4.dns', dns] : [])]);
  await nmcli(['connection', 'up', 'arb-wired']);
}

async function applyNetworkToHost(n) {
  await applyUntaggedToHost(n);
  const existing = (await nmcli(['-t', '-f', 'NAME', 'connection', 'show'])).split('\n').filter((x) => x.startsWith('arb-vlan'));
  const wanted = new Set(n.vlans.map((v) => `arb-vlan${v.id}`));
  for (const name of existing) if (!wanted.has(name)) await nmcli(['connection', 'delete', name]);
  for (const v of n.vlans) {
    const name = `arb-vlan${v.id}`;
    const props = ['ipv4.method', 'manual', 'ipv4.addresses', v.address, 'ipv4.never-default', 'yes',
                   'ipv6.method', 'disabled', 'connection.autoconnect', 'yes'];
    if (existing.includes(name)) {
      await nmcli(['connection', 'modify', name, 'connection.interface-name', `${n.parent}.${v.id}`, 'vlan.parent', n.parent, 'vlan.id', String(v.id), ...props]);
    } else {
      await nmcli(['connection', 'add', 'type', 'vlan', 'con-name', name, 'ifname', `${n.parent}.${v.id}`,
                   'dev', n.parent, 'id', String(v.id), ...props]);
    }
    await nmcli(['connection', 'up', name]);
  }
}

async function applyNetwork(next) {
  const err = validateNetwork(next);
  if (err) return { ok: false, error: err };
  if (net_.pending) return { ok: false, error: 'Confirm or revert the last network change first' };
  const previous = JSON.parse(JSON.stringify(config.network));
  try {
    if (net_.supported) await applyNetworkToHost(next);
    else addLog('nmcli not available — network settings saved but not applied to this machine');
  } catch (e) {
    net_.error = e.message;
    addLog(`Network apply failed: ${e.message} — reverting`);
    try { if (net_.supported) await applyNetworkToHost(previous); } catch {}
    stateChanged();
    return { ok: false, error: e.message };
  }
  config.network = next;
  saveConfig();
  net_.error = '';
  setTimeout(openSockets, 2000); // give new VLAN addresses a moment to come up
  if (net_.supported) {
    const seconds = Number(process.env.ARBITER_ROLLBACK_SECONDS) || 90;
    net_.pending = { previous, deadline: Date.now() + seconds * 1000 };
    fs.writeFileSync(PENDING_PATH, JSON.stringify(net_.pending));
    clearTimeout(rollbackTimer);
    rollbackTimer = setTimeout(revertNetwork, seconds * 1000);
    addLog(`Network applied — confirm within ${seconds}s or it reverts`);
  } else addLog('Network settings saved');
  stateChanged();
  return { ok: true };
}

async function revertNetwork() {
  if (!net_.pending) return { ok: false, error: 'nothing to revert' };
  const { previous } = net_.pending;
  net_.pending = null;
  try { fs.unlinkSync(PENDING_PATH); } catch {}
  clearTimeout(rollbackTimer);
  try { await applyNetworkToHost(previous); } catch (e) { addLog(`Revert error: ${e.message}`); }
  config.network = previous;
  saveConfig();
  setTimeout(openSockets, 2000);
  addLog('Network change reverted');
  stateChanged();
  return { ok: true };
}

function confirmNetwork() {
  if (!net_.pending) return { ok: false, error: 'nothing to confirm' };
  net_.pending = null;
  try { fs.unlinkSync(PENDING_PATH); } catch {}
  clearTimeout(rollbackTimer);
  addLog('Network change confirmed');
  stateChanged();
  return { ok: true };
}

// What the parent port has right now (address from the OS, default gateway from the kernel route table)
function untaggedNow() {
  const parent = config.network.parent || 'eth0';
  const i = ipv4Interfaces().find((x) => x.name === parent);
  let gateway = '';
  try {
    for (const line of fs.readFileSync('/proc/net/route', 'utf8').split('\n').slice(1)) {
      const f = line.trim().split(/\s+/);
      if (f[0] === parent && f[1] === '00000000' && f[2]) {
        const g = parseInt(f[2], 16);
        gateway = [g & 255, (g >> 8) & 255, (g >> 16) & 255, (g >>> 24) & 255].join('.');
        break;
      }
    }
  } catch {}
  let dns = '';
  try { dns = (fs.readFileSync('/etc/resolv.conf', 'utf8').match(/^nameserver\s+(\d+\.\d+\.\d+\.\d+)/gm) || []).map((l) => l.split(/\s+/)[1]).join(', '); } catch {}
  return { address: i ? i.cidr : '', gateway, dns };
}

function networkStatus() {
  const ifs = ipv4Interfaces();
  return {
    supported: net_.supported,
    error: net_.error,
    pending: net_.pending ? { secondsLeft: Math.max(0, Math.round((net_.pending.deadline - Date.now()) / 1000)) } : null,
    config: config.network,
    interfaces: ifs,
    untaggedNow: untaggedNow(),
    vlanUp: Object.fromEntries((config.network.vlans || []).map((v) => [v.id, ifs.some((i) => i.address === String(v.address).split('/')[0])])),
    bindings: bindings(),
  };
}

// ---------- Setup page: this Pi, Move to NVMe, GitHub, power ----------
const NVME_DEV = process.env.ARBITER_NVME_DEV || '/dev/nvme0n1';
const sys_ = { job: null }; // { kind, running, ok, log: [], startedAt }

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => execFile(cmd, args, { timeout: opts.timeout || 30000, env: GIT_ENV, maxBuffer: 4 << 20 },
    (e, out, err) => resolve({ ok: !e, out: String(out || '').trim(), err: String(err || (e && e.message) || '').trim() })));
}

async function systemInfo() {
  const root = (await run('findmnt', ['-n', '-o', 'SOURCE', '/'])).out;
  const bootFrom = /nvme/.test(root) ? 'nvme' : /mmcblk/.test(root) ? 'sd' : /sd[a-z]/.test(root) ? 'usb' : 'unknown';
  let nvme = null;
  if (fs.existsSync(NVME_DEV)) {
    const name = path.basename(NVME_DEV);
    const read = (f) => { try { return fs.readFileSync(`/sys/block/${name}/${f}`, 'utf8').trim(); } catch { return ''; } };
    nvme = { dev: NVME_DEV, sizeGB: Math.round((Number(read('size')) * 512) / 1e9) || null, model: read('device/model') || 'NVMe drive' };
  }
  const remote = update.enabled ? (await git(['remote', 'get-url', 'origin']).catch(() => '')) : '';
  const keyPath = path.join(os.homedir(), '.ssh', 'id_ed25519.pub');
  let pubkey = ''; try { pubkey = fs.readFileSync(keyPath, 'utf8').trim(); } catch {}
  let model = ''; try { model = fs.readFileSync('/proc/device-tree/model', 'utf8').replace(/\0/g, '').trim(); } catch {}
  return {
    hostname: sys_.hostname || os.hostname(), model, uptimeSec: Math.round(os.uptime()),
    ips: ipv4Interfaces().map((i) => ({ name: i.name, address: i.address })),
    bootFrom, rootDev: root, nvme,
    rpiClone: !!(await run('sh', ['-c', 'command -v rpi-clone'])).out,
    github: { remote, pubkey, enabled: update.enabled, verified: !!remote && update.checkedAt > 0 && !update.error, error: update.error },
    job: sys_.job && { kind: sys_.job.kind, running: sys_.job.running, ok: sys_.job.ok, log: sys_.job.log.slice(-200) },
  };
}

function jobLog(line) { sys_.job.log.push(...String(line).split('\n').filter(Boolean)); if (sys_.job.log.length > 2000) sys_.job.log.splice(0, 1000); }

function runStreaming(cmd, args, minutes = 30) {
  return new Promise((resolve) => {
    // stdin closed: if anything ever asks a question it gets an immediate "no answer" instead of hanging forever
    const p = require('child_process').spawn(cmd, args, { env: GIT_ENV, stdio: ['ignore', 'pipe', 'pipe'] });
    const kill = setTimeout(() => { jobLog(`Stopped: took longer than ${minutes} minutes.`); p.kill('SIGTERM'); }, minutes * 60000);
    p.stdout.on('data', (d) => jobLog(d)); p.stderr.on('data', (d) => jobLog(d));
    p.on('error', (e) => { clearTimeout(kill); jobLog(e.message); resolve(1); });
    p.on('close', (code) => { clearTimeout(kill); resolve(code === null ? 1 : code); });
  });
}

async function moveToNvme() {
  if (sys_.job && sys_.job.running) return { ok: false, error: 'Something is already running' };
  if (sys_.job && sys_.job.kind === 'nvme' && sys_.job.ok) return { ok: false, error: 'Already copied — press Restart to start from the NVMe drive' };
  const info = await systemInfo();
  if (info.bootFrom === 'nvme') return { ok: false, error: 'Already running from the NVMe drive' };
  if (!info.nvme) return { ok: false, error: "No NVMe drive found. Check it's seated in the HAT and the ribbon cable is in." };
  if (info.bootFrom !== 'sd') return { ok: false, error: `This only moves a microSD install (running from ${info.rootDev || 'unknown'})` };
  sys_.job = { kind: 'nvme', running: true, ok: null, log: [], startedAt: Date.now() };
  addLog('Move to NVMe started');
  (async () => {
    try {
      if (!info.rpiClone) {
        jobLog('Downloading rpi-clone…');
        fs.rmSync('/opt/rpi-clone', { recursive: true, force: true }); // a half-finished earlier download would block the clone
        if ((await runStreaming('git', ['clone', '-q', 'https://github.com/geerlingguy/rpi-clone.git', '/opt/rpi-clone'])) !== 0 ||
            (await runStreaming('cp', ['/opt/rpi-clone/rpi-clone', '/opt/rpi-clone/rpi-clone-setup', '/usr/local/sbin/'])) !== 0) {
          throw new Error('Could not download rpi-clone — the Pi needs internet for this step.');
        }
      }
      jobLog(`Copying this system to ${NVME_DEV} (this takes a few minutes)…`);
      const code = await runStreaming('rpi-clone', ['-U', path.basename(NVME_DEV)]);
      if (code !== 0) throw new Error(`rpi-clone stopped with an error (code ${code}). Nothing was changed on the microSD card.`);
      jobLog('Copy finished. Setting the Pi to boot from NVMe first (microSD stays as a fallback)…');
      const cur = await run('rpi-eeprom-config', []);
      if (!cur.ok) throw new Error(`Could not read the boot settings: ${cur.err}`);
      const lines = cur.out.split('\n').filter((l) => !/^\s*BOOT_ORDER\s*=/.test(l));
      lines.push('BOOT_ORDER=0xf416'); // NVMe, then microSD, then USB, then retry
      const tmp = path.join(os.tmpdir(), 'arbiter-eeprom.conf');
      fs.writeFileSync(tmp, lines.join('\n') + '\n');
      const ap = await run('rpi-eeprom-config', ['--apply', tmp], { timeout: 60000 });
      jobLog(ap.out); if (ap.err) jobLog(ap.err);
      if (!ap.ok) throw new Error('Could not change the boot order. The copy is done; you can set it later.');
      sys_.job.ok = true;
      jobLog('Done. Press Restart — the Pi will come back up from the NVMe drive. Leave the microSD card in until you see "Running from NVMe".');
      addLog('Move to NVMe finished — restart to boot from NVMe');
    } catch (e) {
      sys_.job.ok = false; jobLog(`✗ ${e.message}`); addLog(`Move to NVMe failed: ${e.message}`);
    }
    sys_.job.running = false;
    stateChanged();
  })();
  return { ok: true };
}

async function ensureKey() {
  const dir = path.join(os.homedir(), '.ssh');
  const key = path.join(dir, 'id_ed25519');
  if (!fs.existsSync(key)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const r = await run('ssh-keygen', ['-t', 'ed25519', '-N', '', '-C', `resolume-arbiter@${os.hostname()}`, '-f', key]);
    if (!r.ok) return { ok: false, error: `Could not create a key: ${r.err}` };
  }
  return { ok: true, pubkey: fs.readFileSync(key + '.pub', 'utf8').trim() };
}

// ---------- Setup page: rename the Pi ----------
const ETC = process.env.ARBITER_ETC || '/etc';
async function setHostname(name) {
  name = String(name || '').trim().toLowerCase();
  if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(name)) {
    return { ok: false, error: 'Use letters, numbers and dashes only (no spaces), up to 63 characters, not starting or ending with a dash.' };
  }
  const old = sys_.hostname || os.hostname();
  if (name === old) return { ok: true, name, note: 'That is already its name' };
  const r = await run('hostnamectl', ['set-hostname', name]);
  if (!r.ok) {
    // No systemd-hostnamed: set it directly.
    try { fs.writeFileSync(path.join(ETC, 'hostname'), name + '\n'); } catch (e) { return { ok: false, error: `Couldn't set the name: ${r.err || e.message}` }; }
    await run('hostname', [name]);
  }
  // Keep sudo and local lookups working with the new name.
  try {
    const hostsFile = path.join(ETC, 'hosts');
    let hosts = fs.readFileSync(hostsFile, 'utf8');
    if (/^127\.0\.1\.1\s.*$/m.test(hosts)) hosts = hosts.replace(/^127\.0\.1\.1\s.*$/m, `127.0.1.1\t${name}`);
    else hosts = hosts.replace(/\n?$/, `\n127.0.1.1\t${name}\n`);
    fs.writeFileSync(hostsFile, hosts);
  } catch (e) { addLog(`Renamed, but couldn't update ${ETC}/hosts: ${e.message}`); }
  // Raspberry Pi OS sets up with cloud-init, which can put the old name back on the next boot unless told not to.
  try {
    const cloudDir = path.join(ETC, 'cloud', 'cloud.cfg.d');
    if (fs.existsSync(cloudDir)) fs.writeFileSync(path.join(cloudDir, '99-resolume-arbiter-hostname.cfg'), '# Set by Resolume Arbiter so a name changed on the Setup page sticks\npreserve_hostname: true\n');
  } catch (e) { addLog(`Renamed, but couldn't tell cloud-init to keep the name: ${e.message}`); }
  await run('systemctl', ['restart', 'avahi-daemon']); // announce name.local right away
  sys_.hostname = name;
  addLog(`Renamed this Pi: ${old} → ${name} (now ${name}.local)`);
  return { ok: true, name };
}

async function disconnectGithub() {
  if (!update.enabled) return { ok: false, error: 'Not a git install' };
  await git(['remote', 'remove', 'origin']).catch(() => {});
  Object.assign(update, { latest: '', changes: [], available: false, error: '', checkedAt: 0 });
  addLog('Disconnected from GitHub — no more update checks until you connect again');
  stateChanged();
  return { ok: true };
}

async function connectGithub(url) {
  url = String(url || '').trim();
  if (!/^(git@[\w.-]+:[\w.\/-]+|https:\/\/[\w.-]+\/[\w.\/-]+|ssh:\/\/[\w@.:\/-]+|\/[\w.\/-]+)$/.test(url)) {
    return { ok: false, error: 'That doesn\'t look like a repo address. Use the SSH address from GitHub, e.g. git@github.com:you/resolume-arbiter.git' };
  }
  if (!update.enabled) return { ok: false, error: 'This copy wasn\'t installed from git, so it can\'t take updates.' };
  if (/^git@|^ssh:/.test(url)) { const k = await ensureKey(); if (!k.ok) return k; }
  const previous = await git(['remote', 'get-url', 'origin']).catch(() => '');
  await git(['remote', previous ? 'set-url' : 'add', 'origin', url]);
  try {
    await git(['ls-remote', '--heads', 'origin']);
  } catch (e) {
    // put back whatever worked before, so a failed attempt never looks connected
    await (previous ? git(['remote', 'set-url', 'origin', previous]) : git(['remote', 'remove', 'origin'])).catch(() => {});
    if (/^https:/.test(url) && /sign-in/.test(e.message)) return { ok: false, error: 'That repo needs a sign-in. Use its SSH address instead (green Code button → SSH, starts with git@github.com:) and add the key above as a Deploy key.' };
    return { ok: false, error: /Permission denied|publickey/.test(e.message) || /sign-in/.test(e.message)
      ? "GitHub refused the Pi's key. Add the key above as a Deploy key on the repo, then try again."
      : `Couldn't reach the repo: ${e.message}` };
  }
  addLog(`Updates now come from ${url}`);
  checkUpdate();
  return { ok: true };
}

// ---------- web ----------
const sseClients = new Set();

// ---------- updates from GitHub ----------
const update = {
  enabled: fs.existsSync(path.join(__dirname, '.git')),
  current: '', latest: '', changes: [], available: false,
  checkedAt: 0, error: '', installing: false,
};

const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: 'ssh -o StrictHostKeyChecking=accept-new -o BatchMode=yes -o ConnectTimeout=15' };
function git(args) {
  return new Promise((resolve, reject) =>
    execFile('git', args, { cwd: __dirname, timeout: 60000, env: GIT_ENV }, (e, out, err) =>
      e ? reject(new Error(gitError(err || e.message))) : resolve(out.trim())));
}

function gitError(text) {
  const lines = String(text).trim().split('\n');
  const fatal = lines.find((l) => /^(fatal|error):/.test(l));
  const msg = (fatal || lines[lines.length - 1]).replace(/^(fatal|error):\s*/, '');
  if (/does not appear to be a git repository|No such remote|'origin'/.test(msg)) return 'no GitHub remote set (git remote add origin …)';
  if (/Could not resolve host|unable to access/.test(msg)) return 'cannot reach GitHub';
  if (/Permission denied|Authentication failed|could not read Username/.test(msg)) return 'GitHub sign-in failed (check the deploy key)';
  return msg;
}

let checking = null;
function checkUpdate() {
  if (!checking) checking = doCheckUpdate().finally(() => { checking = null; });
  return checking;
}

async function doCheckUpdate() {
  if (!update.enabled || update.installing) return;
  const hasRemote = await git(['remote', 'get-url', 'origin']).then(() => true, () => false);
  if (!hasRemote) {
    update.current = await git(['rev-parse', '--short', 'HEAD']).catch(() => update.current);
    Object.assign(update, { latest: '', changes: [], available: false, error: 'not connected to GitHub', checkedAt: Date.now() });
    stateChanged();
    return;
  }
  const b = config.update.branch;
  try {
    update.current = await git(['rev-parse', '--short', 'HEAD']);
    await git(['fetch', '--quiet', 'origin', b]);
    update.latest = await git(['rev-parse', '--short', `origin/${b}`]);
    const commits = await git(['log', '--format=%h  %s', `HEAD..origin/${b}`]);
    update.changes = commits ? commits.split('\n').slice(0, 20) : [];
    const wasAvailable = update.available;
    update.available = update.changes.length > 0;
    if (update.available && !wasAvailable) addLog(`Update ready: ${update.changes.length} change(s)`);
    update.error = '';
  } catch (e) {
    update.error = e.message;
  }
  update.checkedAt = Date.now();
  stateChanged();
}

async function installUpdate() {
  if (!update.enabled) return { ok: false, error: 'not a git install' };
  if (update.installing) return { ok: false, error: 'already installing' };
  update.installing = true;
  stateChanged();
  let from = '', moved = false;
  try {
    await checking;
    from = await git(['rev-parse', 'HEAD']);
    const dirty = await git(['status', '--porcelain', '--untracked-files=no']);
    if (dirty) throw new Error('files on the Pi were edited by hand — not overwriting them (run git status on the Pi)');
    await git(['fetch', '--quiet', 'origin', config.update.branch]);
    await git(['merge', '--ff-only', `origin/${config.update.branch}`]);
    moved = (await git(['rev-parse', 'HEAD'])) !== from;
    if (!moved) { update.installing = false; update.available = false; stateChanged(); return { ok: true, note: 'Already up to date' }; }
    // Make sure the new code at least parses before restarting into it
    await new Promise((resolve, reject) => execFile(process.execPath, ['--check', path.join(__dirname, 'server.js')], { timeout: 20000 },
      (e, o, err) => e ? reject(new Error(`the new version has an error: ${String(err).split('\n').find((l) => /Error/.test(l)) || e.message}`)) : resolve()));
    fs.writeFileSync(UPDATE_GUARD, JSON.stringify({ from, attempts: 0 }));
    addLog(`Updated to ${await git(['rev-parse', '--short', 'HEAD'])} — restarting`);
    stateChanged();
    setTimeout(() => { if (saveTimer) flushConfig(); process.exit(0); }, 500); // systemd (Restart=always) brings it back on the new code
    return { ok: true };
  } catch (e) {
    // Only undo what this install did — never touch anything else in the folder
    if (moved && from) { try { await git(['reset', '--keep', from]); } catch {} }
    update.installing = false;
    update.error = `Install failed: ${e.message}`;
    addLog(update.error);
    stateChanged();
    return { ok: false, error: update.error };
  }
}

let updateTimer;
function scheduleUpdateChecks() {
  clearInterval(updateTimer);
  if (!update.enabled) return;
  git(['rev-parse', '--short', 'HEAD']).then((v) => { update.current = v; }).catch(() => {});
  setTimeout(checkUpdate, 5000);
  const mins = Number(config.update.checkMinutes);
  if (mins > 0) updateTimer = setInterval(checkUpdate, mins * 60000);
}

function currentProblems() {
  const now = Date.now();
  const out = [...socketProblems.entries()].map(([name, msg]) => ({ name, msg }));
  if (now - sendErr.osc.t < 5000) out.push({ name: 'Resolume OSC', msg: `Can't reach ${config.osc.resolumeHost} (${sendErr.osc.msg}). Is the Resolume machine on and on this network?` });
  if (now - rossErr.t < 10000) out.push({ name: 'RossTalk', msg: `Can't reach ${config.rosstalk.forwardHost}:${config.rosstalk.forwardPort} (${rossErr.msg}). Is Companion's RossTalk listener on?` });
  if (now - sendErr.artnet.t < 5000) out.push({ name: 'Resolume Art-Net', msg: `Can't reach ${config.artnet.resolumeHost} (${sendErr.artnet.msg}). Check the Resolume Art-Net IP.` });
  for (const [ip, t] of strays.osc) {
    if (now - t >= 10000 || isHidden(`osc:${ip}`)) continue;
    out.push({ name: 'ProPresenter OSC', hide: `osc:${ip}`, msg: `OSC from ${withName(ip)} is being ignored — it isn't on the network set for OSC (${oscNet ? oscNet.label : '?'}). Check Network → Where does each signal live.` });
  }
  for (const [ip, t] of strays.artnet) {
    if (now - t >= 10000 || isHidden(`artnet:${ip}`)) continue;
    out.push({ name: 'Art-Net', hide: `artnet:${ip}`, msg: `Art-Net from ${withName(ip)} is being ignored — ${deskAllow.size && inNet(ip, dmxNet) ? "it isn't in the desk IP list in Settings" : `it isn't on the DMX network (${dmxNet ? dmxNet.label : '?'})`}.` });
  }
  for (const [u, m] of anMon) {
    const srcs = [...(m.sources || new Map()).entries()].filter(([, t]) => now - t < 3000).map(([ip]) => ip);
    if (srcs.length > 1) out.push({ name: `Universe ${u}`, msg: `Arriving from ${srcs.length} places at once (${srcs.join(', ')}). Resolume will merge them — is a backup desk or another node sending too?` });
  }
  if (notice && now < noticeUntil) out.push({ name: 'Update', msg: notice });
  return out;
}

function publicState() {
  return {
    update: { ...update },
    network: networkStatus(),
    owner: config.state.owner,
    locked: config.state.locked,
    waitForChange: config.state.waitForChange,
    heldUniverses: [...gated.keys()],
    problems: currentProblems(),
    hiddenWarnings: [...(config.hidden.sources || [])],
    deviceNames: Object.fromEntries((config.names.devices || []).map((d) => [d.ip, d.name])),
    dmxControl: { enabled: !!config.artnet.controlEnabled, live: Date.now() - dmxControl.last < 5000, values: dmxControl.values, on: dmxControl.on },
    clients: tcpClients.size,
    stats,
    log,
  };
}

function sseSend(payload) {
  for (const res of sseClients) {
    if (res.writableLength > 1 << 20) { sseClients.delete(res); res.destroy(); continue; } // browser stopped reading
    res.write(payload);
  }
}

let stateQueued = false;
function stateChanged() {
  if (stateQueued) return;
  stateQueued = true;
  setImmediate(() => { // a burst of changes in one moment = one update to every client
    stateQueued = false;
    sseSend(`data: ${JSON.stringify(publicState())}\n\n`);
    sendFeedback();
    tcpBroadcast();
  });
}


// ---------- TCP control/feedback (Q-SYS, Companion) ----------
// Commands (one per line, CR/LF): OWNER PRO7|LIGHTING|BOTH|NONE, LOCK 0|1, LOCK TOGGLE, WAIT 0|1, STATE, PING
// Feedback pushed on every change and on connect:
//   OWNER <owner> / LOCKED 0|1 / WAIT 0|1 / HELD <n>
// Treated like the web UI (trusted): lock does not block TCP — it's for operator control surfaces.
const tcpClients = new Set();
const net = require('net');
let tcpServer;

function tcpStateLines() {
  return `OWNER ${config.state.owner}\r\nLOCKED ${config.state.locked ? 1 : 0}\r\n` +
         `WAIT ${config.state.waitForChange ? 1 : 0}\r\nHELD ${gated.size}\r\n`;
}

function tcpBroadcast() {
  const lines = tcpStateLines();
  for (const s of tcpClients) {
    if (s.writableLength > 65536) { addLog(`TCP client ${s.remoteAddress} stopped reading — disconnected`); s.destroy(); continue; }
    s.write(lines);
  }
}

function handleTcpLine(sock, line) {
  const [cmd, arg = ''] = line.trim().split(/\s+/);
  const c = (cmd || '').toUpperCase();
  const a = arg.toUpperCase();
  let r = { ok: true };
  if (!c) return;
  if (c === 'OWNER') r = setOwner(a, 'tcp');
  else if (c === 'LOCK' || c === 'WAIT') {
    const cur = c === 'LOCK' ? config.state.locked : config.state.waitForChange;
    const v = a === 'TOGGLE' ? !cur : ['1', 'ON', 'TRUE', 'YES'].includes(a) ? true : ['0', 'OFF', 'FALSE', 'NO'].includes(a) ? false : null;
    if (v === null) r = { ok: false, error: `${c} needs 1, 0 or TOGGLE` };
    else if (c === 'LOCK') r = setLock(v, 'tcp');
    else { config.state.waitForChange = v; if (!v) gated.clear(); saveConfig(); stateChanged(); }
  } else if (c === 'STATE') { sock.write(tcpStateLines()); return; }
  else if (c === 'PING') { sock.write('PONG\r\n'); return; }
  else r = { ok: false, error: `unknown command ${c}` };
  if (!r.ok) sock.write(`ERR ${r.error}\r\n`);
  sock.write(tcpStateLines()); // always confirm the real state, so panels can't drift out of sync
}

// ---------- RossTalk passthrough (ProPresenter -> arbiter -> Companion) ----------
// Pro7's RossTalk device connects here over TCP. Each line is passed on to forwardHost
// only while ProPresenter is allowed control; otherwise it is dropped, like Pro7 OSC.
let rossServer, rossOut = null;
const rossErr = { t: 0, msg: '' };
const rossClients = new Set();
function rossSend(line) {
  const host = config.rosstalk.forwardHost, port = config.rosstalk.forwardPort;
  if (!host) return false;
  if (!rossOut || rossOut.destroyed) {
    const out = net.connect({ host, port });
    rossOut = out;
    out.setNoDelay(true);
    out.setKeepAlive(true, 5000);
    out.on('connect', () => { if (rossErr.t) addLog(`RossTalk: connected to ${host}:${port}`); rossErr.t = 0; });
    out.on('error', (e) => {
      if (Date.now() - rossErr.t > 30000) addLog(`RossTalk: can't reach ${host}:${port} (${e.code || e.message})`);
      rossErr.t = Date.now(); rossErr.msg = e.code || e.message;
      out.destroy();
    });
    out.on('close', () => { if (rossOut === out) rossOut = null; });
    out.on('data', () => {});
  }
  rossOut.write(line + '\r\n');
  return true;
}
function startRoss() {
  if (rossServer) { for (const s of rossClients) s.destroy(); rossClients.clear(); rossServer.close(); rossServer = null; }
  if (rossOut) { rossOut.destroy(); rossOut = null; }
  socketProblems.delete('RossTalk');
  if (!config.rosstalk.listenPort) return;
  rossServer = net.createServer((sock) => {
    const src = (sock.remoteAddress || '').replace(/^::ffff:/, '');
    if (!inNet(src, oscNet) && !ownIps.has(src)) { noteStray('osc', src); sock.destroy(); return; }
    sock.setNoDelay(true); sock.setKeepAlive(true, 5000);
    rossClients.add(sock);
    addLog(`RossTalk: ${src} connected`);
    let buf = '';
    sock.on('data', (d) => {
      buf += d.toString('latin1');
      if (buf.length > 4096) buf = '';
      let i;
      while ((i = buf.search(/[\r\n]/)) >= 0) {
        const line = buf.slice(0, i).replace(/[^\x20-\x7e]/g, '').trim().slice(0, 256);
        buf = buf.slice(i + 1);
        if (!line) continue;
        stats.osc.in++; stats.osc.last = Date.now();
        let action = 'blocked';
        if (allowsPro7()) { action = rossSend(line) ? 'fwd' : 'blocked'; if (action === 'fwd') stats.osc.fwd++; else stats.osc.blocked++; }
        else stats.osc.blocked++;
        oscMon.push({ seq: ++oscSeq, t: Date.now(), src, port: 'pro7', address: `RossTalk ${line}`, args: '', action });
        if (oscMon.length > 300) oscMon.splice(0, oscMon.length - 300);
      }
    });
    const drop = () => { if (rossClients.delete(sock)) addLog(`RossTalk: ${src} left`); };
    sock.on('close', drop); sock.on('error', drop);
  });
  rossServer.on('error', (e) => {
    addLog(`RossTalk error: ${e.message}`);
    socketProblems.set('RossTalk', e.code === 'EADDRINUSE' ? `Port ${config.rosstalk.listenPort} is already used by another program` : e.message);
    stateChanged();
  });
  rossServer.listen(config.rosstalk.listenPort, () => { addLog(`RossTalk (Pro7) on :${config.rosstalk.listenPort}${config.rosstalk.forwardHost ? ` → ${config.rosstalk.forwardHost}:${config.rosstalk.forwardPort}` : ' (no forward address set)'}`); });
}

function startTcp() {
  if (tcpServer) { for (const s of tcpClients) s.destroy(); tcpClients.clear(); tcpServer.close(); }
  tcpServer = net.createServer((sock) => {
    sock.setNoDelay(true);
    sock.setKeepAlive(true, 5000);
    tcpClients.add(sock);
    addLog(`TCP client ${sock.remoteAddress} connected`);
    sock.write(tcpStateLines());
    let buf = '';
    sock.on('data', (d) => {
      buf += d.toString();
      if (buf.length > 4096) buf = '';
      let i;
      while ((i = buf.search(/[\r\n]/)) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        handleTcpLine(sock, line);
      }
    });
    const drop = () => { if (tcpClients.delete(sock)) addLog(`TCP client ${sock.remoteAddress} left`); };
    sock.on('close', drop);
    sock.on('error', drop);
  });
  tcpServer.on('error', (e) => {
    addLog(`TCP error: ${e.message}`);
    socketProblems.set('TCP control', e.code === 'EADDRINUSE' ? `Port ${config.control.tcpPort} is already used by another program` : e.message);
    stateChanged();
  });
  tcpServer.listen(config.control.tcpPort, () => { socketProblems.delete('TCP control'); addLog(`TCP control on :${config.control.tcpPort}`); });
}

setInterval(() => {
  stats.osc.pps = stats.osc.in - lastCounts.osc;
  stats.artnet.pps = stats.artnet.in - lastCounts.artnet;
  lastCounts = { osc: stats.osc.in, artnet: stats.artnet.in };
  for (const u of anMon.values()) { u.pps = u.count - u.prev; u.prev = u.count; }
  for (const [k, w] of watchMon) { w.pps = w.count - w.prev; w.prev = w.count; if (Date.now() - w.last > 60000) watchMon.delete(k); }
  for (const [k, d] of artDevices) if (Date.now() - d.last > 600000) artDevices.delete(k);
  // housekeeping: forget universes the desk stopped sending
  const now = Date.now();
  let releasedHeld = false;
  for (const [u, t] of lastSeen) {
    if (now - t > 10000 && gated.delete(u)) { addLog(`Universe ${u} stopped arriving — no longer held`); releasedHeld = true; }
    if (now - t > 300000) { lastSeen.delete(u); lastDmx.delete(u); }
  }
  for (const [u, m] of anMon) if (now - m.last > 300000) anMon.delete(u);
  if (releasedHeld) stateChanged();
  if (sseClients.size) sseSend(`data: ${JSON.stringify(publicState())}\n\n`);
}, 1000);

function readBody(req) {
  return new Promise((resolve) => {
    let d = '';
    req.on('data', (c) => { d += c; if (d.length > 1e5) { resolve(null); req.destroy(); } });
    req.on('error', () => resolve(null));
    req.on('end', () => { try { resolve(d ? JSON.parse(d) : {}); } catch { resolve(null); } });
  });
}

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
  res.end(JSON.stringify(obj));
}

function startWeb() {
  server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;

    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'GET,POST' });
      return res.end();
    }
    if (p === '/' || p === '/index.html') {
      const page = path.join(__dirname, 'public', 'index.html');
      if (!fs.existsSync(page)) { res.writeHead(500, { 'Content-Type': 'text/plain' }); return res.end('Dashboard file missing (public/index.html). Reinstall or roll back the last update.'); }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return fs.createReadStream(page).on('error', () => res.destroy()).pipe(res);
    }
    if (p === '/api/state') return json(res, 200, publicState());
    if (p === '/api/monitor') {
      const since = Number(url.searchParams.get('oscSince') || 0);
      const uni = url.searchParams.get('universe');
      const now = Date.now();
      const universes = [...anMon.entries()].sort((a, b) => a[0] - b[0]).map(([u, m]) => ({
        universe: u, net: u >> 8, subnet: (u >> 4) & 15, uni: u & 15,
        src: [...(m.sources || new Map()).entries()].filter(([, t]) => now - t < 3000).map(([ip]) => ip).join(' + ') || m.src,
        pps: m.pps, status: m.status, age: now - m.last,
      }));
      const watching = [...watchMon.entries()].sort((a, b) => a[1].universe - b[1].universe || a[0].localeCompare(b[0])).map(([key, w]) => ({
        key, universe: w.universe, net: w.universe >> 8, subnet: (w.universe >> 4) & 15, uni: w.universe & 15,
        src: `${w.src} → ${w.dst}`, pps: w.pps, status: 'watch', age: now - w.last,
      }));
      const wkey = url.searchParams.get('watch');
      const sel = wkey && watchMon.has(wkey) ? [...watchMon.get(wkey).data]
        : uni !== null && anMon.has(Number(uni)) ? [...anMon.get(Number(uni)).data] : null;
      const devices = [...artDevices.values()].sort((a, b) => a.ip.localeCompare(b.ip, undefined, { numeric: true })).map((d) => ({ ...d, age: now - d.last }));
      return json(res, 200, { oscSeq, osc: oscMon.filter((m) => m.seq > since), universes, watching, devices, data: sel,
        watch: { enabled: config.monitor.watch, running: watch_.running, installing: watch_.installing, error: watch_.error, packets: watch_.packets } });
    }
    if (p === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(`data: ${JSON.stringify(publicState())}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }
    // Simple GET routes so Companion's Generic HTTP module can hit them too
    const g = p.match(/^\/api\/owner\/(pro7|lighting|both|none)$/i);
    if (g) return json(res, 200, setOwner(g[1], 'http'));
    if (p === '/api/lock/on') return json(res, 200, setLock(true, 'http'));
    if (p === '/api/lock/off') return json(res, 200, setLock(false, 'http'));
    if (p === '/api/lock/toggle') return json(res, 200, setLock(!config.state.locked, 'http'));

    if (req.method === 'POST') {
      if (p === '/api/update/check') { await checkUpdate(); return json(res, 200, { ok: true, update }); }
      if (p === '/api/update/install') return json(res, 200, await installUpdate());
      if (p === '/api/system/nvme') return json(res, 200, await moveToNvme());
      if (p === '/api/system/key') return json(res, 200, await ensureKey());
      if (p === '/api/system/github/disconnect') return json(res, 200, await disconnectGithub());
      if (p === '/api/system/reboot' || p === '/api/system/shutdown') {
        const off = p.endsWith('shutdown');
        addLog(off ? 'Shutting down (from the dashboard)' : 'Restarting the Pi (from the dashboard)');
        if (saveTimer) flushConfig();
        json(res, 200, { ok: true });
        setTimeout(() => execFile('systemctl', [off ? 'poweroff' : 'reboot'], () => {}), 800);
        return;
      }
      if (p === '/api/network/confirm') return json(res, 200, confirmNetwork());
      if (p === '/api/network/revert') return json(res, 200, await revertNetwork());
      if (p === '/api/monitor/clear') { oscMon.length = 0; anMon.clear(); watchMon.clear(); return json(res, 200, { ok: true }); }
      if (p === '/api/artnet/scan') return json(res, 200, scanArtnet());
      const body = await readBody(req);
      if (!body) return json(res, 400, { ok: false, error: 'bad json' });
      if (p === '/api/owner') return json(res, 200, setOwner(body.owner, 'http'));
      if (p === '/api/lock') return json(res, 200, setLock(body.locked, 'http'));
      if (p === '/api/waitforchange') {
        config.state.waitForChange = !!body.enabled;
        if (!config.state.waitForChange) gated.clear();
        saveConfig(); stateChanged();
        return json(res, 200, { ok: true });
      }
      if (p === '/api/network') return json(res, 200, await applyNetwork(body));
      if (p === '/api/system/github') return json(res, 200, await connectGithub(body.url));
      if (p === '/api/system/hostname') return json(res, 200, await setHostname(body.name));
      if (p === '/api/names') return json(res, 200, setDeviceName(body.ip, body.name));
      if (p === '/api/warnings/hide') return json(res, 200, hideWarning(body.key));
      if (p === '/api/warnings/show') return json(res, 200, unhideWarning(body.key));
      if (p === '/api/config') {
        const oldWebPort = config.web.port;
        const { state, network, ...rest } = body;
        const next = deepMerge(config, rest);
        const bad = validateConfig(next);
        if (bad) return json(res, 400, { ok: false, error: bad });
        const before = config;
        config = next;
        saveConfig();
        const changed = (g, keys) => keys.some((k) => before[g][k] !== config[g][k]);
        const what = [];
        if (changed('osc', ['listenPort', 'resolumeHost', 'resolumePort']) || changed('artnet', ['bindAddress', 'resolumeHost']) || changed('control', ['oscPort'])) { openSockets(); what.push('listening ports'); }
        else if (changed('artnet', ['deskIps'])) deskAllow = new Set(String(config.artnet.deskIps || '').split(',').map((x) => x.trim()).filter(Boolean));
        if (changed('control', ['tcpPort'])) { startTcp(); what.push('Q-SYS/Companion port'); }
        if (changed('rosstalk', ['listenPort', 'forwardHost', 'forwardPort'])) { startRoss(); what.push('RossTalk'); }
        if (changed('update', ['branch', 'checkMinutes'])) scheduleUpdateChecks();
        if (changed('monitor', ['watch'])) startWatch();
        addLog(`Settings saved${what.length ? ` — restarted ${what.join(' and ')}` : ''}`);
        if (config.web.port !== oldWebPort) addLog(`Web port changes to ${config.web.port} after restart`);
        return json(res, 200, { ok: true, config });
      }
    }
    if (p === '/api/config') return json(res, 200, config);
    if (p === '/api/system') return json(res, 200, await systemInfo());

    json(res, 404, { ok: false, error: 'not found' });
  });
  server.on('error', (e) => {
    addLog(`Web server error: ${e.message}`);
    // Without the web page nobody can see or fix anything — exit so systemd restarts us and tries again
    if (e.code === 'EADDRINUSE' || e.code === 'EACCES') { if (saveTimer) flushConfig(); setTimeout(() => process.exit(1), 200); }
  });
  server.listen(config.web.port, () => addLog(`Web UI on http://0.0.0.0:${config.web.port}`));
}

{
  const badNet = validateNetwork(config.network);
  if (badNet) {
    try { fs.copyFileSync(CONFIG_PATH, CONFIG_PATH + '.bad'); } catch {}
    loadNote = `Saved network settings were invalid (${badNet}) — using the plain network`;
    config.network = deepMerge(DEFAULTS, {}).network;
  }
}
openSockets();
startTcp();
startRoss();
startWeb();
scheduleUpdateChecks();
startWatch();
if (rolledBackNote) { addLog(rolledBackNote); setNotice(rolledBackNote); }
if (loadNote) { addLog(loadNote); saveConfig(); } // write the repaired settings back so the damaged file is gone
addLog(`Started — owner ${config.state.owner}${config.state.locked ? ' (locked)' : ''}`);

process.on('uncaughtException', (e) => addLog(`Unexpected error (kept running): ${e.stack || e.message}`));
process.on('unhandledRejection', (e) => addLog(`Unexpected async error (kept running): ${e && (e.stack || e.message)}`));
process.on('SIGTERM', () => { if (saveTimer) flushConfig(); closeSockets(); process.exit(0); });
process.on('SIGINT', () => { if (saveTimer) flushConfig(); closeSockets(); process.exit(0); });
