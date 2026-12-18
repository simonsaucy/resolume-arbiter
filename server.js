'use strict';
// Resolume Control Arbiter
// Gatekeeper between ProPresenter (OSC) and the lighting desk (Art-Net) and Resolume.
// Only the source that currently "owns" control is forwarded to Resolume.

const dgram = require('dgram');
const http = require('http');
const fs = require('fs');
const path = require('path');

const CONFIG_PATH = process.env.ARBITER_CONFIG || path.join(__dirname, 'config.json');
const OWNERS = ['PRO7', 'LIGHTING', 'BOTH', 'NONE'];

const DEFAULTS = {
  web: { port: 8080 },
  osc: {
    listenPort: 7001,          // ProPresenter sends its OSC here instead of to Resolume
    resolumeHost: '10.0.0.20', // Resolume machine (control network)
    resolumePort: 7000,        // Resolume OSC input port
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
    controlUniverse: -1,       // -1 = DMX control disabled. Port-address (Net/Sub/Uni as one number)
    controlChannel: 512,       // 1-512
    passControlUniverse: false,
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

function loadConfig() {
  try { return deepMerge(DEFAULTS, JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'))); }
  catch { return deepMerge(DEFAULTS, {}); }
}

function saveConfig() {
  const tmp = CONFIG_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2));
  fs.renameSync(tmp, CONFIG_PATH);
}

let config = loadConfig();
if (!OWNERS.includes(config.state.owner)) config.state.owner = 'BOTH';

// ---------- runtime state ----------
const stats = {
  osc: { in: 0, fwd: 0, blocked: 0, last: 0, pps: 0 },
  artnet: { in: 0, fwd: 0, blocked: 0, held: 0, last: 0, pps: 0 },
  control: { last: 0, lastSource: '' },
};
let lastCounts = { osc: 0, artnet: 0 };
const lastDmx = new Map();   // universe -> Buffer (latest from desk)
const gated = new Map();     // universe -> Buffer snapshot (held until desk changes)
let lastControlRange = null;
let log = [];

function addLog(msg) {
  const line = `${new Date().toLocaleTimeString()}  ${msg}`;
  log.unshift(line);
  log = log.slice(0, 50);
  console.log(line);
}

const allowsPro7 = () => config.state.owner === 'PRO7' || config.state.owner === 'BOTH';
const allowsLighting = () => config.state.owner === 'LIGHTING' || config.state.owner === 'BOTH';

function setOwner(owner, source) {
  owner = String(owner || '').toUpperCase();
  if (owner === 'PROPRESENTER') owner = 'PRO7';
  if (owner === 'LX' || owner === 'LIGHTS') owner = 'LIGHTING';
  if (!OWNERS.includes(owner)) return { ok: false, error: `unknown owner "${owner}"` };
  const remote = source === 'osc' || source === 'dmx';
  if (remote && config.state.locked) {
    addLog(`Ignored ${owner} from ${source} (locked)`);
    return { ok: false, error: 'locked' };
  }
  if (owner === config.state.owner) return { ok: true };

  const hadLighting = allowsLighting();
  config.state.owner = owner;
  if (!hadLighting && allowsLighting() && config.state.waitForChange) {
    gated.clear();
    for (const [u, buf] of lastDmx) gated.set(u, Buffer.from(buf));
  }
  if (!allowsLighting()) gated.clear();

  stats.control.last = Date.now();
  stats.control.lastSource = source;
  addLog(`Owner → ${owner} (${source})`);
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

function parseOsc(buf) {
  const msgs = [];
  if (buf.length < 4) return msgs;
  let [addr, off] = oscString(buf, 0);
  if (addr === '#bundle') {
    off = 16;
    while (off + 4 <= buf.length) {
      const size = buf.readInt32BE(off);
      msgs.push(...parseOsc(buf.subarray(off + 4, off + 4 + size)));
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
let oscIn, controlIn, artnet, server;

function sendFeedback() {
  const { feedbackHost, feedbackPort } = config.control;
  if (!feedbackHost || !feedbackPort || !controlIn) return;
  controlIn.send(encodeOsc('/arbiter/owner', [config.state.owner]), feedbackPort, feedbackHost);
  controlIn.send(encodeOsc('/arbiter/locked', [config.state.locked ? 1 : 0]), feedbackPort, feedbackHost);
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

function dmxRange(value) {
  if (value < 50) return null;       // 0-49: no request (desk at zero never grabs control)
  if (value < 100) return 'PRO7';    // 50-99
  if (value < 150) return 'LIGHTING';// 100-149
  if (value < 200) return 'BOTH';    // 150-199
  return 'NONE';                     // 200-255
}

function handleArtnet(buf, rinfo) {
  if (buf.length < 18 || buf.toString('latin1', 0, 8) !== 'Art-Net\0') return;
  if (rinfo.address === config.artnet.resolumeHost) return; // never loop Resolume's own output back
  const opcode = buf.readUInt16LE(8);
  if (opcode !== 0x5000 && opcode !== 0x5200) return;        // ArtDmx and ArtSync only

  if (opcode === 0x5200) {
    if (allowsLighting()) artnet.send(buf, 6454, config.artnet.resolumeHost);
    return;
  }

  stats.artnet.in++;
  stats.artnet.last = Date.now();
  const universe = buf[14] | (buf[15] << 8);
  const len = Math.min(buf.readUInt16BE(16), buf.length - 18);
  const data = buf.subarray(18, 18 + len);

  // DMX control channel
  if (universe === config.artnet.controlUniverse) {
    const ch = config.artnet.controlChannel;
    if (ch >= 1 && ch <= len) {
      const range = dmxRange(data[ch - 1]);
      if (range !== lastControlRange) {
        lastControlRange = range;
        if (range) setOwner(range, 'dmx');
      }
    }
    if (!config.artnet.passControlUniverse) return;
  }

  lastDmx.set(universe, Buffer.from(data));

  if (!allowsLighting()) { stats.artnet.blocked++; return; }

  if (gated.has(universe)) {
    if (gated.get(universe).equals(data)) { stats.artnet.held++; return; }
    gated.delete(universe);
    addLog(`Universe ${universe} released (desk changed)`);
    stateChanged();
  }

  artnet.send(buf, 6454, config.artnet.resolumeHost);
  stats.artnet.fwd++;
}

function closeSockets() {
  for (const s of [oscIn, controlIn, artnet]) { try { s && s.close(); } catch {} }
  oscIn = controlIn = artnet = null;
}

function bindUdp(name, port, address, onMsg) {
  const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  s.on('message', onMsg);
  s.on('error', (e) => addLog(`${name} socket error: ${e.message}`));
  s.bind(port, address, () => addLog(`${name} listening on ${address}:${port}`));
  return s;
}

function openSockets() {
  closeSockets();
  oscIn = bindUdp('OSC (Pro7)', config.osc.listenPort, '0.0.0.0', (buf) => {
    stats.osc.in++;
    stats.osc.last = Date.now();
    if (allowsPro7()) {
      oscIn.send(buf, config.osc.resolumePort, config.osc.resolumeHost);
      stats.osc.fwd++;
    } else stats.osc.blocked++;
  });
  controlIn = bindUdp('OSC control', config.control.oscPort, '0.0.0.0', (buf) => {
    try { parseOsc(buf).forEach(handleControlOsc); } catch (e) { addLog(`Bad control OSC: ${e.message}`); }
  });
  artnet = bindUdp('Art-Net', 6454, config.artnet.bindAddress, handleArtnet);
}

// ---------- web ----------
const sseClients = new Set();

// ---------- updates from GitHub ----------
const { execFile } = require('child_process');
const update = {
  enabled: fs.existsSync(path.join(__dirname, '.git')),
  current: '', latest: '', changes: [], available: false,
  checkedAt: 0, error: '', installing: false,
};

function git(args) {
  return new Promise((resolve, reject) =>
    execFile('git', args, { cwd: __dirname, timeout: 60000 }, (e, out, err) =>
      e ? reject(new Error((err || e.message).trim().split('\n').pop())) : resolve(out.trim())));
}

async function checkUpdate() {
  if (!update.enabled || update.installing) return;
  const b = config.update.branch;
  try {
    update.current = await git(['rev-parse', '--short', 'HEAD']);
    await git(['fetch', '--quiet', 'origin', b]);
    update.latest = await git(['rev-parse', '--short', `origin/${b}`]);
    const log = await git(['log', '--format=%h  %s', `HEAD..origin/${b}`]);
    update.changes = log ? log.split('\n').slice(0, 20) : [];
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
  try {
    await git(['pull', '--ff-only', 'origin', config.update.branch]);
    addLog(`Updated to ${await git(['rev-parse', '--short', 'HEAD'])} — restarting`);
    stateChanged();
    setTimeout(() => process.exit(0), 500); // systemd (Restart=always) brings it back on the new code
    return { ok: true };
  } catch (e) {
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
  setTimeout(checkUpdate, 5000);
  const mins = Number(config.update.checkMinutes);
  if (mins > 0) updateTimer = setInterval(checkUpdate, mins * 60000);
}

function publicState() {
  return {
    update: { ...update },
    owner: config.state.owner,
    locked: config.state.locked,
    waitForChange: config.state.waitForChange,
    heldUniverses: [...gated.keys()],
    stats,
    log,
  };
}

function stateChanged() {
  const payload = `data: ${JSON.stringify(publicState())}\n\n`;
  for (const res of sseClients) res.write(payload);
  sendFeedback();
  tcpBroadcast();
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
  for (const s of tcpClients) s.write(lines);
}

function handleTcpLine(sock, line) {
  const [cmd, arg = ''] = line.trim().split(/\s+/);
  const c = (cmd || '').toUpperCase();
  const a = arg.toUpperCase();
  let r = { ok: true };
  if (!c) return;
  if (c === 'OWNER') r = setOwner(a, 'tcp');
  else if (c === 'LOCK') r = setLock(a === 'TOGGLE' ? !config.state.locked : a === '1' || a === 'ON', 'tcp');
  else if (c === 'WAIT') {
    config.state.waitForChange = a === '1' || a === 'ON';
    if (!config.state.waitForChange) gated.clear();
    saveConfig(); stateChanged();
  } else if (c === 'STATE') { sock.write(tcpStateLines()); return; }
  else if (c === 'PING') { sock.write('PONG\r\n'); return; }
  else r = { ok: false, error: `unknown command ${c}` };
  if (!r.ok) sock.write(`ERR ${r.error}\r\n`);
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
  tcpServer.on('error', (e) => addLog(`TCP error: ${e.message}`));
  tcpServer.listen(config.control.tcpPort, () => addLog(`TCP control on :${config.control.tcpPort}`));
}

setInterval(() => {
  stats.osc.pps = stats.osc.in - lastCounts.osc;
  stats.artnet.pps = stats.artnet.in - lastCounts.artnet;
  lastCounts = { osc: stats.osc.in, artnet: stats.artnet.in };
  if (sseClients.size) {
    const payload = `data: ${JSON.stringify(publicState())}\n\n`;
    for (const res of sseClients) res.write(payload);
  }
}, 1000);

function readBody(req) {
  return new Promise((resolve) => {
    let d = '';
    req.on('data', (c) => { d += c; if (d.length > 1e5) req.destroy(); });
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
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return fs.createReadStream(path.join(__dirname, 'public', 'index.html')).pipe(res);
    }
    if (p === '/api/state') return json(res, 200, publicState());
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
      if (p === '/api/config') {
        const oldWebPort = config.web.port;
        const { state, ...rest } = body;
        config = deepMerge(config, rest);
        saveConfig();
        addLog('Settings saved — sockets restarted');
        openSockets();
        startTcp();
        scheduleUpdateChecks();
        if (config.web.port !== oldWebPort) addLog(`Web port changes to ${config.web.port} after restart`);
        return json(res, 200, { ok: true, config });
      }
    }
    if (p === '/api/config') return json(res, 200, config);

    json(res, 404, { ok: false, error: 'not found' });
  });
  server.listen(config.web.port, () => addLog(`Web UI on http://0.0.0.0:${config.web.port}`));
}

openSockets();
startTcp();
startWeb();
scheduleUpdateChecks();
addLog(`Started — owner ${config.state.owner}${config.state.locked ? ' (locked)' : ''}`);

process.on('SIGTERM', () => { closeSockets(); process.exit(0); });
process.on('SIGINT', () => { closeSockets(); process.exit(0); });
