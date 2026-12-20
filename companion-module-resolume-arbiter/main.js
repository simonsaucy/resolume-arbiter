const { InstanceBase, runEntrypoint, InstanceStatus, TCPHelper, combineRgb } = require('@companion-module/base')

const OWNERS = [
  { id: 'PRO7', label: 'ProPresenter', short: 'PRO7', color: combineRgb(255, 214, 10) },
  { id: 'LIGHTING', label: 'Lighting', short: 'LIGHTS', color: combineRgb(90, 200, 250) },
  { id: 'BOTH', label: 'Both', short: 'BOTH', color: combineRgb(48, 209, 88) },
  { id: 'NONE', label: 'Nobody', short: 'NOBODY', color: combineRgb(255, 69, 58) },
]
const RED = combineRgb(255, 69, 58)
const LIVE = combineRgb(220, 0, 0)   // tally red for whoever has control
const AMBER = combineRgb(255, 159, 10)
const GREY = combineRgb(58, 58, 60)
const DARK = combineRgb(28, 28, 30)
const BLACK = combineRgb(0, 0, 0)
const WHITE = combineRgb(255, 255, 255)

class ArbiterInstance extends InstanceBase {
  async init(config) {
    this.config = config
    this.state = { owner: '', locked: false, wait: false, held: 0 }
    this.rx = ''
    this.online = false
    this.setupDefinitions()
    this.connect()
  }

  async destroy() {
    if (this.socket) this.socket.destroy()
  }

  async configUpdated(config) {
    this.config = config
    this.setupDefinitions()   // presets reference this connection's name
    this.connect()
  }

  getConfigFields() {
    return [
      { type: 'textinput', id: 'host', label: 'Arbiter IP', width: 8, default: '' },
      { type: 'number', id: 'port', label: 'TCP port', width: 4, min: 1, max: 65535, default: 7200 },
    ]
  }

  connect() {
    if (this.socket) { this.socket.destroy(); delete this.socket }
    this.rx = ''
    if (!this.config.host) { this.updateStatus(InstanceStatus.BadConfig, 'Set the arbiter IP'); return }
    this.updateStatus(InstanceStatus.Connecting)
    this.socket = new TCPHelper(this.config.host, this.config.port || 7200)
    this.socket.on('status_change', (status, message) => {
      this.updateStatus(status, message)
      this.online = status === InstanceStatus.Ok
      this.setVariableValues({ connected: this.online ? 'ONLINE' : 'OFFLINE' })
      this.checkFeedbacks('offline')
      if (status !== InstanceStatus.Ok) this.goOffline()
    })
    this.socket.on('error', (err) => this.log('debug', `Socket: ${err.message}`))
    this.socket.on('connect', () => this.send('STATE'))
    this.socket.on('data', (d) => {
      this.rx += d.toString()
      let i
      while ((i = this.rx.search(/[\r\n]/)) >= 0) {
        const line = this.rx.slice(0, i).trim()
        this.rx = this.rx.slice(i + 1)
        if (line) this.handleLine(line)
      }
    })
  }

  // Lost the arbiter: don't keep showing a state we can no longer confirm
  goOffline() {
    if (this.state.owner === '' && !this.state.locked) return
    this.state = { owner: '', locked: false, wait: false, held: 0 }
    this.setVariableValues({ owner: 'OFFLINE', owner_label: 'OFFLINE', locked: '—', wait_for_change: '—', held_universes: '—' })
    this.checkFeedbacks('owner_is', 'locked', 'held', 'wait_on')
  }

  send(cmd) {
    if (this.socket && this.socket.isConnected) this.socket.send(cmd + '\r\n')
    else this.log('warn', `Not connected, dropped: ${cmd}`)
  }

  handleLine(line) {
    const [key, val = ''] = line.split(/\s+/, 2)
    if (key === 'OWNER') this.state.owner = val
    else if (key === 'LOCKED') this.state.locked = val === '1'
    else if (key === 'WAIT') this.state.wait = val === '1'
    else if (key === 'HELD') this.state.held = Number(val) || 0
    else if (key === 'ERR') { this.log('warn', `Arbiter: ${line.slice(4)}`); return }
    else return
    const label = OWNERS.find((o) => o.id === this.state.owner)?.short ?? String(this.state.owner).toUpperCase()
    this.setVariableValues({
      owner: this.state.owner,
      owner_label: label,
      locked: this.state.locked ? 'LOCKED' : 'OPEN',
      wait_for_change: this.state.wait ? 'ON' : 'OFF',
      held_universes: String(this.state.held),
    })
    this.checkFeedbacks('owner_is', 'locked', 'held', 'wait_on')
  }

  setupDefinitions() {
    const ownerChoices = OWNERS.map((o) => ({ id: o.id, label: o.label }))

    this.setActionDefinitions({
      set_owner: {
        name: 'Set owner',
        options: [{ type: 'dropdown', id: 'owner', label: 'Owner', default: 'PRO7', choices: ownerChoices }],
        callback: (e) => this.send(`OWNER ${e.options.owner}`),
      },
      owner_and_lock: {
        name: 'Set owner and lock',
        options: [{ type: 'dropdown', id: 'owner', label: 'Owner', default: 'PRO7', choices: ownerChoices }],
        callback: (e) => { this.send(`LOCK 0`); this.send(`OWNER ${e.options.owner}`); this.send(`LOCK 1`) },
      },
      lock: {
        name: 'Lock',
        options: [{ type: 'dropdown', id: 'mode', label: 'Mode', default: 'TOGGLE',
          choices: [{ id: '1', label: 'Lock' }, { id: '0', label: 'Unlock' }, { id: 'TOGGLE', label: 'Toggle' }] }],
        callback: (e) => this.send(`LOCK ${e.options.mode}`),
      },
      wait_for_change: {
        name: 'Wait for desk change',
        options: [{ type: 'dropdown', id: 'mode', label: 'Mode', default: '1',
          choices: [{ id: '1', label: 'On' }, { id: '0', label: 'Off' }, { id: 'TOGGLE', label: 'Toggle' }] }],
        callback: (e) => {
          const v = e.options.mode === 'TOGGLE' ? (this.state.wait ? '0' : '1') : e.options.mode
          this.send(`WAIT ${v}`)
        },
      },
    })

    this.setFeedbackDefinitions({
      owner_is: {
        type: 'boolean',
        name: 'Owner is…',
        defaultStyle: { bgcolor: LIVE, color: WHITE },
        options: [{ type: 'dropdown', id: 'owner', label: 'Owner', default: 'PRO7', choices: ownerChoices }],
        callback: (fb) => this.state.owner === fb.options.owner,
      },
      locked: {
        type: 'boolean',
        name: 'Locked',
        defaultStyle: { bgcolor: combineRgb(200, 0, 0), color: WHITE },
        options: [],
        callback: () => this.state.locked,
      },
      wait_on: {
        type: 'boolean',
        name: 'Wait for desk change is on',
        defaultStyle: { bgcolor: AMBER, color: BLACK },
        options: [],
        callback: () => this.state.wait,
      },
      offline: {
        type: 'boolean',
        name: 'Arbiter offline',
        defaultStyle: { bgcolor: GREY, color: combineRgb(142, 142, 147) },
        options: [],
        callback: () => !this.online,
      },
      held: {
        type: 'boolean',
        name: 'Universes held (waiting for desk change)',
        defaultStyle: { bgcolor: combineRgb(120, 80, 0), color: WHITE },
        options: [],
        callback: () => this.state.held > 0,
      },
    })

    this.setVariableDefinitions([
      { variableId: 'owner', name: 'Owner (PRO7/LIGHTING/BOTH/NONE)' },
      { variableId: 'owner_label', name: 'Owner label' },
      { variableId: 'locked', name: 'Lock state' },
      { variableId: 'wait_for_change', name: 'Wait for desk change' },
      { variableId: 'held_universes', name: 'Universes held' },
      { variableId: 'connected', name: 'Connected to arbiter' },
    ])

    const v = (id) => `$(${this.label}:${id})`
    const GREYTXT = combineRgb(142, 142, 147)
    const off = (text) => ({ feedbackId: 'offline', options: {}, style: { bgcolor: GREY, color: GREYTXT, ...(text ? { text } : {}) } })
    const btn = (category, name, text, size, down, feedbacks, offText) => ({
      type: 'button', category, name,
      style: { text, size, color: WHITE, bgcolor: DARK, alignment: 'center:center' },
      steps: [{ down, up: [] }],
      feedbacks: [...feedbacks, off(offText)],
    })
    const live = (id) => ({ feedbackId: 'owner_is', options: { owner: id }, style: { bgcolor: LIVE, color: WHITE } })
    const presets = {}
    for (const o of OWNERS) {
      presets[`owner_${o.id}`] = btn('Owner', `${o.label} has control`, o.short, '18',
        [{ actionId: 'set_owner', options: { owner: o.id } }], [live(o.id)])
    }
    for (const o of OWNERS) {
      presets[`ownerlock_${o.id}`] = btn('Owner + lock', `${o.label} and lock`, `${o.short}\nLOCK`, '18',
        [{ actionId: 'owner_and_lock', options: { owner: o.id } }], [live(o.id)])
    }
    presets.lock_toggle = btn('Lock', 'Lock toggle', 'LOCK', '24',
      [{ actionId: 'lock', options: { mode: 'TOGGLE' } }],
      [{ feedbackId: 'locked', options: {}, style: { bgcolor: RED, color: WHITE, text: 'LOCKED', size: '18' } }])
    presets.lock_on = btn('Lock', 'Lock', 'LOCK', '24', [{ actionId: 'lock', options: { mode: '1' } }],
      [{ feedbackId: 'locked', options: {}, style: { bgcolor: RED, color: WHITE } }])
    presets.lock_off = btn('Lock', 'Unlock', 'UNLOCK', '18', [{ actionId: 'lock', options: { mode: '0' } }], [])
    presets.wait_toggle = btn('Wait for desk', 'Wait for desk change toggle', 'DESK\nWAIT', '18',
      [{ actionId: 'wait_for_change', options: { mode: 'TOGGLE' } }],
      [{ feedbackId: 'wait_on', options: {}, style: { bgcolor: AMBER, color: BLACK, text: 'DESK\nWAIT ON', size: '14' } }])
    presets.held = btn('Wait for desk', 'Universes held', `HELD\n${v('held_universes')}`, '14', [],
      [{ feedbackId: 'held', options: {}, style: { bgcolor: AMBER, color: BLACK } }])
    presets.status = btn('Status', 'Who has control', `VIDEO\n${v('owner_label')}`, '14', [],
      [...OWNERS.map((o) => ({ feedbackId: 'owner_is', options: { owner: o.id }, style: { bgcolor: o.color, color: BLACK } })),
       { feedbackId: 'locked', options: {}, style: { text: `VIDEO\n${v('owner_label')}\nLOCKED`, size: '14' } }], 'VIDEO\nOFFLINE')
    presets.connection = btn('Status', 'Arbiter connection', 'ARB\nONLINE', '14', [], [], 'ARB\nOFFLINE')
    presets.connection.style.bgcolor = combineRgb(20, 80, 40)
    this.setPresetDefinitions(presets)
  }
}

runEntrypoint(ArbiterInstance, [])
