// Drop: runs and drives agents on PillDrops. Each one runs Freefall, the open-source computer-use agent.
// Each agent is a PillDrops desktop sandbox running this repo's control panel
// (panel/panel.py). The PillDrops API key stays in this browser and goes only to
// the PillDrops API; each agent is reached with a short-lived access token.

const $ = id => document.getElementById(id)
const STORE = 'freefall-control'
const PANEL_PORT = 8080
// Opened from an agent's own preview address (8080-sb-….pilldrops.app): drive that one agent.
// The preview is already signed in, so no PillDrops key is needed and the panel is same-origin.
const LOCAL = location.hostname.match(/^\d+-(sb-[a-z0-9-]+)\./i)?.[1] || null
if (LOCAL) document.documentElement.classList.add('local')
// Sign-in is offered only where Drop itself is served; anywhere else (a share link, a custom domain) a key is pasted.
const CAN_SIGN_IN = !LOCAL && /^(drop\.pilldrops\.com|localhost|127\.0\.0\.1)$/.test(location.hostname)
// Demo mode (scripts/demo-local.sh): every service is a local stand-in, with controls to flip their state.
const DEMO = (() => {
  if (LOCAL || !/^(localhost|127\.0\.0\.1)$/.test(location.hostname)) return false
  try {
    if (new URLSearchParams(location.search).has('demo')) sessionStorage.setItem('drop-demo', '1')
    return sessionStorage.getItem('drop-demo') === '1'
  } catch { return false }
})()
const DESKTOP_PORT = 6080
const REPO = 'https://github.com/pilldrops-oss/freefall-on-pilldrops.git'
const STATUS_RE = /^(status|progress|what('?s| is) (the )?(status|progress)|what are you doing( now| right now)?|where are you( at)?|how('?s| is) it going)\??$/i
const STOP_RE = /^(stop|cancel|stop (the |this )?task)\.?$/i
// Starters on an empty chat: [icon, title, text put in the message box]. "owner/repo" is selected for you to type over.
const IDEAS = [
  ['git', 'Open a pull request', 'In owner/repo, fix the failing tests and open a pull request'],
  ['chat', 'Check a repository', 'How many open pull requests are on owner/repo?'],
  ['screen', 'Use the desktop', 'Open news.ycombinator.com and read me the top story'],
  ['eye', 'Look at the screen', 'What is on the screen right now?'],
]

// ---------------------------------------------------------------- settings

function loadSettings() {
  const base = { speak: true, listen: true, notify: false, names: {}, attach: null }
  try { return { ...base, ...JSON.parse(localStorage.getItem(STORE)) } } catch { return base }
}
let settings = loadSettings()
function saveSettings() {
  try { localStorage.setItem(STORE, JSON.stringify(settings)) } catch { /* private mode: this session only */ }
}
const apiBase = () => (settings.api || (DEMO ? 'http://127.0.0.1:8791' : 'https://pilldrops.com')).replace(/\/+$/, '')
// Drop's own service: free AI credit and anonymous usage events.
const dropBase = () => (settings.dropApi || (DEMO ? 'http://127.0.0.1:8793' : 'https://api.drop.pilldrops.com')).replace(/\/+$/, '')
// Only with a PillDrops account: a self-hosted server's key never goes to Drop's service.
const usesDrop = () => DEMO || !!settings.dropApi || apiBase() === 'https://pilldrops.com'

async function api(path, opts = {}, base = apiBase()) {
  const r = await fetch(base + path, {
    ...opts,
    headers: { Authorization: 'Bearer ' + settings.key, 'Content-Type': 'application/json', ...(opts.headers || {}) },
  })
  const text = await r.text()
  let body
  try { body = text ? JSON.parse(text) : null } catch { body = { error: text } }
  if (!r.ok) {
    const e = body?.error
    const err = new Error((typeof e === 'object' ? e?.message : e) || body?.message || `HTTP ${r.status}`)
    err.status = r.status
    err.code = typeof e === 'object' ? e?.code : body?.code
    throw err
  }
  return body
}
const dropApi = (path, opts) => api(path, opts, dropBase())

// ---------------------------------------------------------------- helpers

function h(tag, props = {}, ...kids) {
  const n = document.createElement(tag)
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') n.className = v
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v)
    else if (k in n && typeof v !== 'string') n[k] = v
    else if (v !== false && v != null) n.setAttribute(k, v === true ? '' : v)
  }
  n.append(...kids.flat().filter(k => k != null && k !== false))
  return n
}
function icon(name) {
  const ns = 'http://www.w3.org/2000/svg'
  const s = document.createElementNS(ns, 'svg')
  s.setAttribute('class', 'i')
  s.setAttribute('aria-hidden', 'true')
  const u = document.createElementNS(ns, 'use')
  u.setAttribute('href', '#i-' + name)
  s.append(u)
  return s
}
function toast(text, err) {
  const t = h('div', { class: 'toast' + (err ? ' err' : '') }, text)
  $('toasts').append(t)
  setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 300) }, err ? 6000 : 3500)
}
const nowSec = () => Date.now() / 1000
function ago(iso) {
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000)
  return s < 90 ? 'just now' : s < 5400 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`
}
function left(iso) {
  if (!iso) return ''
  const m = Math.round((Date.parse(iso) - Date.now()) / 60000)
  return m <= 0 ? 'ending now' : m < 90 ? `${m} min left` : `${Math.floor(m / 60)} h ${m % 60} min left`
}
function dur(sec) {
  const s = Math.max(0, Math.round(sec))
  return s < 3600 ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` : `${Math.floor(s / 3600)}h ${Math.floor(s / 60) % 60}m`
}
function confirmBox(message, ok, danger) {
  return new Promise(resolve => {
    const d = h('dialog', {},
      h('h2', {}, ok),
      h('p', { class: 'muted' }, message),
      h('div', { class: 'actions' },
        h('button', { class: 'btn', type: 'button', onclick: () => d.close('no') }, 'Cancel'),
        h('button', { class: 'btn ' + (danger ? 'danger' : 'primary'), type: 'button', onclick: () => d.close('yes') }, ok)))
    d.addEventListener('close', () => { resolve(d.returnValue === 'yes'); d.remove() })
    document.body.append(d)
    d.showModal()
  })
}
document.addEventListener('click', e => {
  const b = e.target.closest('[data-close]')
  if (b) b.closest('dialog').close()
  if (!e.target.closest('.menu')) closeMenus()
})
function closeMenus() { for (const m of document.querySelectorAll('.menu-list')) m.hidden = true }

// ---------------------------------------------------------------- sign-in

// Sign-in is OAuth with PKCE against the PillDrops account server, which mints this browser its own
// API key. Only drop.pilldrops.com offers it: an agent's preview address also serves code running in
// that agent, so a key kept there could be read. auth.html receives the answer, in a popup or this tab.
const AUTH = 'drop-auth' // localStorage: {state, verifier, clientId, redirect, mode} while signing in
const AUTH_RESULT = 'drop-auth-result' // localStorage: {code, state, error} from auth.html
const signin = { state: 'idle', error: '' } // idle | waiting | blocked | cancelled | error | done
let signinWin = null
// Several open tabs all hear the answer: only the tab that started the sign-in trades the code.
function tabId() {
  try {
    let id = sessionStorage.getItem('drop-tab')
    if (!id) sessionStorage.setItem('drop-tab', id = b64url(crypto.getRandomValues(new Uint8Array(9))))
    return id
  } catch { return 'tab' }
}
const b64url = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const store = {
  get: k => { try { return JSON.parse(localStorage.getItem(k)) } catch { return null } },
  set: (k, v) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, JSON.stringify(v)) } catch { /* private mode */ } },
}

// "Drop · Chrome on Mac": the key's name in the account's key list, so each device can be revoked.
function deviceName() {
  const ua = navigator.userAgent
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'browser'
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) || isIos ? 'iPad' : /Android/.test(ua) ? 'Android' : /Mac/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : 'this device'
  return `Drop · ${browser} on ${os}`
}

function setSignin(state, error = '') {
  Object.assign(signin, { state, error })
  if (view.name === 'onboard' && view.id === 'signin') els.drawSignin?.()
}

// Runs from the click itself, so the popup isn't blocked; phones and the installed app use this tab.
async function startSignIn(redirect) {
  const mode = redirect || installed() || matchMedia('(max-width: 900px)').matches ? 'redirect' : 'popup'
  const win = signinWin = mode === 'popup' ? window.open('about:blank', 'drop-signin', 'popup,width=480,height=720') : null
  if (mode === 'popup' && !win) { track('signin_failed', { reason: 'blocked' }); return setSignin('blocked') }
  track('signin_started', { method: 'oauth' })
  setSignin('waiting')
  try {
    const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)))
    const state = b64url(crypto.getRandomValues(new Uint8Array(16)))
    const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)))
    const back = new URL('auth.html', location.href).href
    // Registering every time is cheap and survives the server forgetting clients on a restart.
    const r = await fetch(apiBase() + '/oauth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_name: deviceName(), redirect_uris: [back] }) })
    const reg = await r.json().catch(() => ({}))
    if (!r.ok || !reg.client_id) throw new Error(reg.error || `the server answered ${r.status}`)
    store.set(AUTH_RESULT, null)
    store.set(AUTH, { state, verifier, clientId: reg.client_id, redirect: back, mode, tab: tabId() })
    const url = apiBase() + '/oauth/authorize?' + new URLSearchParams({ response_type: 'code', client_id: reg.client_id, redirect_uri: back, code_challenge: challenge, code_challenge_method: 'S256', state, scope: 'sandbox' })
    if (win) { win.location.href = url; watchPopup(win) } else location.assign(url)
  } catch (e) {
    win?.close()
    store.set(AUTH, null)
    track('signin_failed', { reason: 'error' })
    setSignin('error', 'Could not start signing in: ' + e.message)
  }
}

// Closing the window without finishing reads as a cancel. The sign-in stays pending, though: a login
// page that cuts the popup off from this window (some identity providers do) also makes it look closed,
// and its answer still arrives through storage.
function watchPopup(win) {
  const t = setInterval(() => {
    if (!win.closed) return
    clearInterval(t)
    setTimeout(() => { if (signin.state === 'waiting' && store.get(AUTH)) { track('signin_failed', { reason: 'cancelled' }); setSignin('cancelled') } }, 600)
  }, 500)
}

// The answer from auth.html, by message (popup) or storage (popup without an opener, or this tab).
async function finishSignIn() {
  const result = store.get(AUTH_RESULT)
  const pending = store.get(AUTH)
  if (!result || !pending || pending.tab !== tabId()) return
  store.set(AUTH_RESULT, null)
  // An answer from an older sign-in window: close it and keep waiting for the current one.
  if (result.state !== pending.state) { signinWin?.close(); return }
  store.set(AUTH, null)
  if (result.error) {
    track('signin_failed', { reason: result.error === 'access_denied' ? 'cancelled' : 'error' })
    return result.error === 'access_denied' ? setSignin('cancelled') : setSignin('error', 'Sign-in failed: ' + result.error)
  }
  try {
    const r = await fetch(apiBase() + '/oauth/token', {
      method: 'POST',
      body: new URLSearchParams({ grant_type: 'authorization_code', code: result.code, client_id: pending.clientId, redirect_uri: pending.redirect, code_verifier: pending.verifier }),
    })
    const j = await r.json().catch(() => ({}))
    if (!r.ok || !j.access_token) throw new Error(j.error_description || j.error || `the server answered ${r.status}`)
    settings.key = j.access_token
    settings.keyFrom = 'signin'
    saveSettings()
  } catch (e) {
    track('signin_failed', { reason: 'error' })
    return setSignin('error', 'Sign-in failed: ' + e.message)
  }
  track('signin_done')
  setSignin('done')
  await afterSignIn()
}
addEventListener('message', ev => { if (ev.origin === location.origin && ev.data === AUTH_RESULT) finishSignIn() })
addEventListener('storage', ev => { if (ev.key === AUTH_RESULT && ev.newValue) finishSignIn() })

// Signed in, by either way: find the agents, then set up the AI if there are none yet.
async function afterSignIn() {
  loadedOnce = false
  onboardStep = 'ai'
  try { await loadVault(); await loadAgents() } catch { /* shown on the next step */ }
  if (agents.size) { settings.onboarded = true; saveSettings(); onboardStep = null }
  setTimeout(route, 700)
}

// "M…" as the key list shows it: first 8 and last 4 characters.
const maskKey = k => (k.length <= 12 ? k : k.slice(0, 8) + '...' + k.slice(-4))

// A key made by signing in belongs to this device: signing out deletes it. A pasted key is left alone.
async function deleteSignInKey() {
  if (settings.keyFrom !== 'signin' || !settings.key) return true
  try {
    const keys = await api('/v1/keys')
    const mine = (Array.isArray(keys) ? keys : []).find(k => k.masked_key === maskKey(settings.key))
    if (!mine) return false
    await api('/v1/keys/' + mine.id, { method: 'DELETE' })
    return true
  } catch { return false }
}

// ---------------------------------------------------------------- usage events

// Usage events for Drop's own service, linked to the Drop account: what people do, never screenshots,
// keys or what they ask (unless they turn on "Share request text"). Nothing is kept or sent before
// sign-in, where the notice is shown. Kept in this browser until they can be sent.
const EVENTS = 'drop-events'
const EVENT_MAX = 200
let eventTimer = null
const randomId = () => b64url(crypto.getRandomValues(new Uint8Array(12)))
function deviceId() {
  if (!settings.device) { settings.device = randomId(); saveSettings() }
  return settings.device
}
// Sent when asking for free AI credit, for the service's duplicate sign-up check: the analytics device id,
// or with analytics off a separate random id used only for this. Both are new after sign-out.
function trialHeaders() {
  if (DEMO) return {} // the demo's stand-in doesn't check sign-ups (and a running one may not allow the header)
  if (!analyticsOn() && !settings.checkId) { settings.checkId = randomId(); saveSettings() }
  return { 'X-Drop-Device': analyticsOn() ? deviceId() : settings.checkId }
}
const analyticsOn = () => !LOCAL && !!settings.key && usesDrop() && settings.analytics !== false
// Keys or tokens someone pasted into a request never leave the browser.
const redact = text => String(text).replace(/\b(sk-ant-|sk-or-|sk-|ghp_|gho_|github_pat_|sf_|dtr_|AKIA)[A-Za-z0-9_-]{8,}/g, '[redacted]')
// Values Drop's service accepts for its enum props (it refuses a whole batch on any other value);
// scripts/check-events.py checks this list against the call sites and the demo's stand-in.
const EVENT_ENUMS = {
  capacity_wait_started: { plan: ['free', 'paid'] },
  capacity_wait_ended: { outcome: ['started', 'cancelled', 'failed'] },
  agent_paused: { reason: ['free_limit', 'user'] },
}
function track(name, props = {}) {
  if (!analyticsOn()) return
  const bad = Object.entries(EVENT_ENUMS[name] || {}).find(([k, ok]) => !ok.includes(props[k]))
  if (bad) return console.warn(`Drop: not sending ${name}: ${bad[0]}=${props[bad[0]]}`)
  if (name === 'request_text_shared') {
    if (!settings.shareText) return
    props = { text: redact(props.text).slice(0, 500) }
  }
  const queue = store.get(EVENTS) || []
  queue.push({ name, ts: new Date().toISOString(), props })
  store.set(EVENTS, queue.slice(-EVENT_MAX))
  clearTimeout(eventTimer)
  eventTimer = setTimeout(flushEvents, 3000)
}
let flushing = false
async function flushEvents() {
  if (flushing || !analyticsOn()) return
  const batch = (store.get(EVENTS) || []).slice(0, 50)
  if (!batch.length) return
  flushing = true
  try {
    const r = await fetch(dropBase() + '/v1/events', {
      method: 'POST', keepalive: true, body: JSON.stringify({ device: deviceId(), events: batch }),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + settings.key },
    })
    // Sent, or refused as invalid (which a retry can't fix): either way they leave the queue.
    if (r.ok || [400, 413, 422].includes(r.status)) store.set(EVENTS, (store.get(EVENTS) || []).filter(e => !batch.some(b => b.ts === e.ts && b.name === e.name)))
  } catch { /* offline, or the service is down: kept for the next try */ }
  flushing = false
}
setInterval(flushEvents, 30000)
addEventListener('pagehide', flushEvents)

// ---------------------------------------------------------------- agents

const agents = new Map() // id -> Agent

class Agent {
  constructor(info) {
    this.id = info.id
    this.info = info
    this.closed = false
    this.everConnected = false
    this.reset()
    this.connect()
  }

  get name() { return settings.names[this.id] || 'Agent ' + this.id.slice(-5) }

  reset() {
    this.tasks = new Map() // id -> {id, title, state, start, end, steps, summary}
    this.queue = [] // [{qid, text}] waiting in the panel
    this.active = null
    this.label = 'Listening'
    this.connected = false
    this.lastDone = ''
    this.recording = null
    this.recSince = 0
    this.log = []
    this.chat = [] // {role: user|assistant|notice|tool|error, text, tid, name, input, ok, output}
    this.draft = null // the reply streaming in: {mid, text, spoken}
    this.thinking = false
  }

  status() {
    if (this.paused) return { key: 'offline', text: 'Paused' }
    if (!this.connected) {
      if (this.everConnected) return { key: 'offline', text: 'Reconnecting' }
      // A desktop made in the last few minutes is still installing Freefall.
      const fresh = Date.now() - Date.parse(this.info.created_at || 0) < 180000
      return { key: 'starting', text: fresh ? 'Starting' : 'Connecting' }
    }
    if (this.active) return this.label === 'Thinking' ? { key: 'thinking', text: 'Thinking' } : { key: 'working', text: 'Working' }
    return { key: 'idle', text: 'Idle' }
  }

  activeTask() { return this.active ? this.tasks.get(this.active) : null }

  async connect() {
    if (this.closed) return
    // Opening a paused agent wakes it: on a free plan that would run two at once, so it waits for Resume.
    if (!LOCAL && this.info.state === 'paused' && !this.resuming) {
      await loadMachine()
      if (machine.free) { this.paused = true; return changed(this) }
    }
    if (LOCAL) { this.base = location.origin; this.token = '' } else try {
      const detail = await api(`/v1/sandboxes/${this.id}`)
      Object.assign(this.info, detail)
      const { token } = await api(`/v1/sandboxes/${this.id}/preview-token?port=${PANEL_PORT}`)
      this.base = detail.url ? new URL(detail.url).origin : `https://${PANEL_PORT}-${this.id}.pilldrops.app`
      this.token = token
    } catch (e) {
      if (e.status === 404) { this.gone = true; changed(this); return }
      return this.retry()
    }
    if (this.closed) return
    this.reset()
    const es = this.es = new EventSource(this.url('/events'))
    es.onopen = () => {
      // First answer from an agent made in the last 10 minutes: how long it took to be ready.
      const age = (Date.now() - Date.parse(this.info.created_at || 0)) / 1000
      if (!this.everConnected && age < 600) track('agent_ready', { secs: Math.round(age) })
      this.connected = true; this.everConnected = true; this.since = nowSec() - 3; checkVoice(this); changed(this)
    }
    es.onmessage = m => { this.onEvent(JSON.parse(m.data)); changed(this) }
    // A sandbox that is still starting answers with an error page, which ends an
    // EventSource for good: try again until the panel is up.
    es.onerror = () => {
      loadMachine() // a stopped or refused agent may mean the machine credit ran out
      this.connected = false
      changed(this)
      if (es.readyState === EventSource.CLOSED) this.retry()
    }
    changed(this)
  }

  retry() {
    clearTimeout(this.retryTimer)
    if (!this.closed) this.retryTimer = setTimeout(() => this.connect(), 4000)
  }

  close() {
    this.closed = true
    clearTimeout(this.retryTimer)
    if (this.es) this.es.close()
    if (this.screen) URL.revokeObjectURL(this.screen)
  }

  url(path, extra = '') {
    const query = [this.token ? 'token=' + encodeURIComponent(this.token) : '', extra.replace(/^&/, '')].filter(Boolean).join('&')
    return this.base + path + (query ? '?' + query : '')
  }

  post(path, body) {
    return fetch(this.url(path), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Freefall-Panel': '1' },
      body: JSON.stringify(body || {}),
    })
  }

  addLog(text, cls) {
    this.log.push({ text, cls })
    if (this.log.length > 300) this.log.shift()
  }

  onEvent(e) {
    // Events replayed from before this connection must not speak or notify again.
    const live = !e.at || e.at >= this.since
    switch (e.type) {
      case 'request': this.addLog('> ' + e.text, 'me'); break
      case 'queue': this.queue = e.items; break
      case 'task': {
        const t = this.tasks.get(e.id) || { id: e.id, steps: [], start: e.at || nowSec() }
        Object.assign(t, { title: e.title, state: e.state })
        this.tasks.set(e.id, t)
        if (e.state === 'active') this.active = e.id
        else {
          t.end = e.at || nowSec()
          if (this.active === e.id) this.active = null
          if (e.state === 'done') this.lastDone = t.summary || t.title
          if (e.state === 'stopped') this.addLog('stopped: ' + e.title, 'err')
          if (live) finished(this, t)
        }
        break
      }
      case 'label': this.label = e.label; break
      case 'command': {
        const t = this.activeTask()
        const done = e.line.match(/^done\s+"(.*)"$/)
        if (done) {
          const s = done[1].replace(/\\"/g, '"')
          if (t) t.summary = s
          this.addLog('done: ' + s, 'say')
          break
        }
        if (/^wait\s/.test(e.line)) break
        if (t) t.steps.push({ line: e.line, cmd: e.cmd_id, ok: true })
        this.addLog(e.line)
        break
      }
      case 'result':
        if (!e.ok) {
          const step = this.activeTask()?.steps.find(s => s.cmd === e.cmd_id)
          if (step) step.ok = false
          this.addLog('failed: ' + (e.error || e.cmd_id), 'err')
        }
        break
      case 'say':
        this.addLog(e.text, 'say')
        if (live) speakFor(this, e.text)
        break
      case 'error':
        this.addLog('error: ' + (e.message || e.code), 'err')
        if (live) noteKeyProblem(`${e.code} ${e.message}`)
        break
      case 'log': this.addLog(e.text.replace(/^confirm true: /, 'approved: '), 'sys'); break
      case 'recording':
        if (e.file && e.file !== this.recording) this.recSince = e.at || nowSec()
        this.recording = e.file || null
        if (e.saved) {
          this.addLog(`recording saved: ${e.saved}`, 'sys')
          if (live) toast(`${this.name}: recording saved. Open Recordings to download it.`)
        }
        break
      case 'client':
        if (e.state === 'connected') { this.label = 'Listening'; this.addLog('Freefall connected.', 'sys') }
        else {
          // Without a client the brain cannot act, so what ran is over.
          for (const t of this.tasks.values()) if (t.state === 'active') { t.state = 'stopped'; t.end = e.at || nowSec() }
          this.active = null
          this.addLog('Freefall restarting…', 'sys')
        }
        break
      case 'info': if (/^error:/.test(e.text || '')) this.addLog(e.text, 'err'); break
      case 'chat_history': this.chat = e.items.slice(); this.draft = null; break
      case 'chat_state':
        if (live && e.busy && !this.thinking) this.turnStart = Date.now()
        if (live && !e.busy && this.thinking && this.turnStart) {
          track('task_finished', { secs: Math.round((Date.now() - this.turnStart) / 1000), ok: this.chat.at(-1)?.role !== 'error' })
          this.turnStart = 0
        }
        this.thinking = e.busy
        if (!e.busy) this.draft = null
        break
      case 'chat_user':
        this.chat.push({ role: 'user', text: e.text })
        if (live) {
          track('task_started', { via: Date.now() - (this.typedAt || 0) < 8000 ? 'text' : 'voice' })
          track('request_text_shared', { text: e.text })
        }
        break
      case 'chat_notice': this.chat.push({ role: 'notice', text: e.text }); break
      case 'chat_error':
        this.chat.push({ role: 'error', text: /trial_exhausted/.test(e.message) ? 'Your free AI credit is used up.'
          : onTrial() && /\b50[23]\b/.test(e.message) ? 'The AI service is unavailable right now. Try again in a moment.' : e.message })
        if (live) {
          noteKeyProblem(e.message)
          track('task_failed', { reason: /trial_exhausted|AI credit/i.test(e.message) ? 'ai_credit' : /\b40[13]\b|api[_ -]?key/i.test(e.message) ? 'key' : 'error' })
        }
        break
      case 'chat_tool': this.chat.push({ role: 'tool', tid: e.tid, name: e.name, input: e.input }); break
      case 'chat_tool_result': this.chat.push({ role: 'tool_result', tid: e.tid, ok: e.ok, output: e.output }); break
      case 'chat_delta': {
        if (!this.draft || this.draft.mid !== e.mid) this.draft = { mid: e.mid, text: '', spoken: 0 }
        this.draft.text += e.text
        // Speak each finished sentence while the rest is still coming.
        if (live && hears(this)) {
          let m
          // A sentence at a time; a long one at a comma, so the first words play sooner.
          const piece = t => t.match(/^[\s\S]*?[.!?…](?=\s)/) || (t.length > 90 && t.match(/^[\s\S]{25,90}[,;:](?=\s)/))
          while ((m = piece(this.draft.text.slice(this.draft.spoken)))) {
            speak(m[0], this)
            this.draft.spoken += m[0].length
          }
        }
        break
      }
      case 'chat_reply': {
        const d = this.draft && this.draft.mid === e.mid ? this.draft : { spoken: 0 }
        if (live && hears(this)) speak(e.text.slice(d.spoken), this)
        this.chat.push({ role: 'assistant', text: e.text })
        this.draft = null
        break
      }
    }
  }

  statusText() {
    const t = this.activeTask()
    let s
    if (t) {
      const last = t.steps.at(-1)
      s = `${this.name} is working on: ${t.title}. ${t.steps.length} steps in ${dur(nowSec() - t.start)}${last ? `, the last was ${last.line}` : ''}.`
    } else {
      s = this.lastDone ? `${this.name} is idle. Last done: ${this.lastDone.replace(/\.$/, '')}.` : `${this.name} is idle and waiting for a task.`
    }
    if (this.queue.length) s += ` ${this.queue.length} queued: ${this.queue.map(q => q.text).join('; ')}.`
    return s
  }

  caption() {
    const t = this.activeTask()
    if (t) { const last = t.steps.at(-1); return { task: t.title, step: last ? `Step ${t.steps.length}: ${last.line}` : 'Thinking…' } }
    return this.lastDone ? { task: 'Idle', step: 'Last: ' + this.lastDone } : null
  }
}

function finished(agent, task) {
  const what = task.state === 'done' ? 'finished' : 'stopped'
  const body = task.summary || task.title
  const looking = !document.hidden && view.name === 'agent' && view.id === agent.id
  if (!looking) toast(`${agent.name} ${what}: ${body}`, task.state !== 'done')
  if (settings.notify && 'Notification' in window && Notification.permission === 'granted' && (document.hidden || !looking)) {
    new Notification(`${agent.name} ${what}`, { body, icon: 'icon-192.png', tag: agent.id })
  }
}

// Replies of the agent on screen, or of the one you last spoke to, are read aloud: with the
// agent's own natural voice (Kokoro) when it has one ready, else with the browser's voice.
function hears(agent) { return view.id === agent.id || voice.lastAgent === agent.id }
function speak(text, agent) {
  text = String(text || '').replace(/[*_`#>]/g, '').trim()
  if (!settings.speak || !text) return
  const a = agent || voiceAgent()
  if (a?.voiceReady) {
    const gen = voice.gen
    // Fetched at once so the next sentence is ready when this one ends.
    const clip = fetch(a.url('/voice/tts'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Freefall-Panel': '1' },
      body: JSON.stringify({ text, voice: settings.voiceName || 'af_heart' }),
    }).then(r => (r.ok ? r.blob() : null)).catch(() => null)
    voice.queue.push({ clip, gen, text })
    if (!voice.playing) playNext()
  } else if (window.speechSynthesis) {
    const u = new SpeechSynthesisUtterance(text)
    voice.saying = text
    voice.speaking++
    browserListenPause()
    u.onend = u.onerror = () => {
      voice.speaking = Math.max(0, voice.speaking - 1)
      if (!voice.speaking) setTimeout(listenStart, 250)
      voiceUi()
    }
    speechSynthesis.speak(u)
  }
  voiceUi()
}
async function playNext() {
  const next = voice.queue.shift()
  if (!next) { voice.playing = null; return voiceUi() }
  voice.playing = 'loading'
  const blob = await next.clip
  if (next.gen !== voice.gen) return  // stopped meanwhile
  if (!blob) return playNext()
  const url = URL.createObjectURL(blob)
  const audio = new Audio(url)
  voice.playing = audio
  voice.saying = next.text
  audio.onended = audio.onerror = () => {
    URL.revokeObjectURL(url)
    if (voice.playing === audio) playNext()
  }
  audio.play().catch(() => { if (voice.playing === audio) playNext() })
  voiceUi()
}
function speakFor(agent, text) { if (hears(agent)) speak(text, agent) }
function stopSpeaking() {
  voice.gen++
  voice.queue = []
  if (voice.playing?.pause) voice.playing.pause()
  voice.playing = null
  if (window.speechSynthesis) speechSynthesis.cancel()
  voice.speaking = 0
  listenStart()
  voiceUi()
}

const isAgent = s => s.template === 'desktop' && Number(s.public_port) === PANEL_PORT
let listError = ''
let loadedOnce = false

async function loadAgents() {
  if (LOCAL) {
    if (!agents.has(LOCAL)) agents.set(LOCAL, new Agent({ id: LOCAL, template: 'desktop', public_port: PANEL_PORT }))
    loadedOnce = true
    return changed()
  }
  try {
    const d = await api('/v1/sandboxes')
    const found = (Array.isArray(d) ? d : d.sandboxes || []).filter(isAgent)
    const ids = new Set(found.map(s => s.id))
    for (const s of found) {
      if (agents.has(s.id)) Object.assign(agents.get(s.id).info, s)
      else agents.set(s.id, new Agent(s))
    }
    for (const [id, a] of agents) if (!ids.has(id)) { a.close(); agents.delete(id) }
    listError = ''
    if (!vault.loaded) loadVault().then(() => checkStored(CLAUDE)).catch(() => {})
  } catch (e) {
    if (e.status === 401) { settings.key = ''; saveSettings(); return route() }
    listError = 'Could not load your agents: ' + e.message
  }
  loadedOnce = true
  changed()
}
setInterval(() => { if (settings.key && !document.hidden) loadAgents() }, 30000)

function sortedAgents() {
  return [...agents.values()].sort((a, b) => String(b.info.created_at).localeCompare(String(a.info.created_at)))
}

// ---------------------------------------------------------------- actions

async function deleteAgent(agent) {
  if (!await confirmBox(`${agent.name} (${agent.id}) and its recordings are removed for good.`, 'Delete agent', true)) return
  try {
    await api(`/v1/sandboxes/${agent.id}`, { method: 'DELETE' })
    agent.close()
    agents.delete(agent.id)
    delete settings.names[agent.id]
    saveSettings()
    toast(`${agent.name} deleted.`)
  } catch (e) {
    return toast('Could not delete: ' + e.message, true)
  }
  location.hash = 'all'
}

async function request(agent, text) {
  text = text.trim()
  if (!text) return
  if (!agent) return toast('Start an agent first.', true)
  voice.lastAgent = agent.id
  if (STATUS_RE.test(text)) {
    const s = agent.statusText()
    agent.addLog(s, 'say')
    toast(s)
    speakFor(agent, s)
    return changed(agent)
  }
  if (STOP_RE.test(text)) return stopTask(agent)
  agent.typedAt = Date.now()
  try {
    const r = await agent.post('/chat', { text })
    if (r.status === 402) { machine.out = true; changed(); return }
    if (!r.ok) throw new Error()
  } catch {
    toast(`${agent.name} is not connected yet. Try again in a moment.`, true)
  }
}

// Stop means everything it is doing: the reply, a command, the desktop task.
function stopTask(agent) {
  if (!agent) return
  stopSpeaking()
  agent.post('/chat/stop')
  toast(`Stopping ${agent.name}…`)
}

function stopAll(agent) {
  stopSpeaking()
  agent.post('/chat/stop')
  agent.post('/stop-all')
  toast(`Stopping everything on ${agent.name} and clearing its queue…`)
}

// The free agent with the shortest queue, so a task starts as soon as possible.
function pickAgent() {
  const ready = sortedAgents().filter(a => a.connected)
  ready.sort((a, b) => (!!a.active - !!b.active) || (a.queue.length - b.queue.length))
  return ready[0]
}

async function toggleRecord(agent) {
  const r = await agent.post(agent.recording ? '/record/stop' : '/record/start').catch(() => null)
  if (!r || !r.ok) {
    const b = r ? await r.json().catch(() => ({})) : {}
    toast(b.error || 'Could not reach the recorder.', true)
  }
}

async function showRecordings(agent) {
  const list = $('recList')
  list.replaceChildren(h('li', { class: 'muted' }, 'Loading…'))
  $('dlgRec').showModal()
  try {
    const d = await (await fetch(agent.url('/recordings'))).json()
    list.replaceChildren(...(d.files.length ? d.files.map(f => h('li', {},
      h('span', {}, f.name.replace(/^freefall-(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)\.mp4$/, '$1-$2-$3 $4:$5:$6 UTC'), h('span', { class: 'muted small' }, ` · ${(f.bytes / 1048576).toFixed(1)} MB`)),
      h('a', { class: 'btn sm', href: agent.url('/recordings/' + f.name), target: '_blank', rel: 'noopener' }, 'Download')))
      : [h('li', { class: 'muted' }, 'No recordings yet. Press Record while the agent works.')]))
  } catch {
    list.replaceChildren(h('li', {}, 'Could not load the recordings.'))
  }
}

async function takeControl(agent) {
  const win = window.open('about:blank', '_blank') // opened now so a popup blocker allows it
  try {
    const { token } = await api(`/v1/sandboxes/${agent.id}/preview-token?port=${DESKTOP_PORT}`)
    const base = agent.info.desktop_url ? new URL(agent.info.desktop_url).origin : `https://${DESKTOP_PORT}-${agent.id}.pilldrops.app`
    if (win) { win.opener = null; win.location.href = `${base}/?token=${encodeURIComponent(token)}&resize=remote` }
    toast('The desktop opened in a new tab. Stop the agent first so you do not both use the mouse.')
  } catch (e) {
    if (win) win.close()
    toast('Could not open the desktop: ' + e.message, true)
  }
}

function rename(agent) {
  const d = $('dlgRename')
  $('renameInput').value = agent.name
  $('renameSave').onclick = () => {
    const v = $('renameInput').value.trim()
    if (v) settings.names[agent.id] = v
    else delete settings.names[agent.id]
    saveSettings()
    d.close()
    changed(agent)
  }
  d.showModal()
  $('renameInput').select()
}

// ---------------------------------------------------------------- voice

const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition
const MIC = !!navigator.mediaDevices?.getUserMedia && 'AudioWorkletNode' in window
let composer = null // {input, submit(text)} of the view on screen
// Speaker mode. When the agent's own speech service is ready (Whisper and Kokoro in its
// sandbox) the microphone stays open with echo cancellation: the app hears when you start
// and stop talking, Whisper writes it down, and replies play in a natural voice that you can
// talk over. Until then, the browser's speech recognition and voice stand in.
const voice = {
  want: settings.listen && (MIC || !!Recognition), unlocked: false, phase: 'idle', gen: 0,
  queue: [], playing: null, speaking: 0, lastAgent: null,
  mic: null, rec: null, heard: '', interim: '', timer: null, fails: 0,
}

function voiceAgent() {
  if (view.name === 'agent') return agents.get(view.id)
  if (view.name === 'overview') {
    const pick = els.target?.value
    return pick && pick !== 'auto' ? agents.get(pick) : pickAgent()
  }
  return null
}

function listenStart() {
  if (!voice.want || !voice.unlocked || !composer) return voiceUi()
  if (voiceAgent()?.voiceReady && MIC) {
    browserListenPause()
    micStart()
  } else {
    micStop()
    browserListenStart()
  }
  voiceUi()
}

function listenStopAll() {
  micStop()
  browserListenPause()
  voiceUi()
}

function setListening(on) {
  voice.want = on && (MIC || !!Recognition)
  settings.listen = voice.want
  saveSettings()
  if (voice.want) { voice.unlocked = true; listenStart() } else listenStopAll()
}

// --- open microphone, the app's own speech detection, Whisper in the agent

const TAP = 'class Tap extends AudioWorkletProcessor { process(i) { const c = i[0] && i[0][0]; if (c) this.port.postMessage(c.slice(0)); return true } } registerProcessor("tap", Tap)'
const vad = { noise: 0.004, on: false, voiced: 0, quiet: 0, speech: 0, pre: [], cur: [], acc: [], accLen: 0 }

async function micStart() {
  if (voice.mic) return
  voice.mic = 'starting'
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } })
    const ctx = new AudioContext()
    await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([TAP], { type: 'text/javascript' })))
    const node = new AudioWorkletNode(ctx, 'tap')
    const mute = ctx.createGain()
    mute.gain.value = 0
    ctx.createMediaStreamSource(stream).connect(node).connect(mute).connect(ctx.destination)
    node.port.onmessage = ev => hearChunk(ev.data, ctx.sampleRate)
    if (voice.mic !== 'starting') { stream.getTracks().forEach(t => t.stop()); ctx.close(); return }
    voice.mic = { stream, ctx }
  } catch {
    voice.mic = null
    voice.want = false
    toast('Allow the microphone for this site to use voice, then turn it on again.', true)
  }
  voiceUi()
}

function micStop() {
  const m = voice.mic
  voice.mic = null
  if (m && m !== 'starting') { m.stream.getTracks().forEach(t => t.stop()); m.ctx.close() }
  voice.level = 0
  Object.assign(vad, { on: false, voiced: 0, quiet: 0, speech: 0, pre: [], cur: [], acc: [], accLen: 0 })
}

function hearChunk(chunk, rate) {
  vad.acc.push(chunk)
  vad.accLen += chunk.length
  const size = Math.round(rate * 0.02) // 20 ms frames
  while (vad.accLen >= size) {
    const frame = new Float32Array(size)
    let filled = 0
    while (filled < size) {
      const head = vad.acc[0]
      const take = Math.min(head.length, size - filled)
      frame.set(head.subarray(0, take), filled)
      filled += take
      if (take === head.length) vad.acc.shift()
      else vad.acc[0] = head.subarray(take)
    }
    vad.accLen -= size
    hearFrame(frame, rate)
  }
}

function hearFrame(f, rate) {
  let sum = 0
  for (const x of f) sum += x * x
  const rms = Math.sqrt(sum / f.length)
  voice.level = Math.max(0, rms - vad.noise)
  const talking = !!voice.playing || voice.speaking > 0
  if (!vad.on && rms < vad.noise * 2.5) vad.noise = vad.noise * 0.97 + rms * 0.03
  // While a reply plays, only a clearly louder voice counts, so its echo does not.
  const loud = rms > Math.max(0.008, vad.noise * 3) * (talking ? 3 : 1)
  if (!vad.on) {
    vad.pre.push(f)
    if (vad.pre.length > 15) vad.pre.shift() // keep 300 ms from before you started
    vad.voiced = loud ? vad.voiced + 20 : Math.max(0, vad.voiced - 20)
    if (vad.voiced >= 160) {
      Object.assign(vad, { on: true, cur: vad.pre, pre: [], quiet: 0, speech: vad.voiced })
      if (talking) stopSpeaking() // you talked over it: stop and listen
      voice.phase = 'hearing'
      voiceUi()
    }
    return
  }
  vad.cur.push(f)
  if (loud) { vad.quiet = 0; vad.speech += 20 } else vad.quiet += 20
  if (vad.quiet >= 750 || vad.cur.length >= 1500) {
    const frames = vad.cur
    Object.assign(vad, { on: false, cur: [], voiced: 0 })
    if (vad.speech >= 300) sendSpeech(frames, rate)
    else { voice.phase = 'idle'; voiceUi() }
  }
}

async function sendSpeech(frames, rate) {
  const a = voiceAgent()
  if (!a?.base) { voice.phase = 'idle'; return voiceUi() }
  voice.phase = 'sending'
  voice.lastAgent = a.id
  voiceUi()
  try {
    const r = await fetch(a.url('/voice/turn'), {
      method: 'POST', headers: { 'Content-Type': 'audio/wav', 'X-Freefall-Panel': '1' }, body: wav16k(frames, rate),
    })
    const j = await r.json().catch(() => ({}))
    if (!r.ok) toast(j.error || 'Could not hear that. Try again.', true)
    else if (j.action === 'stop') { stopSpeaking(); toast(`Stopped ${a.name}.`) }
    else if (j.action === 'mute') setListening(false)
  } catch {
    toast(`${a.name} is not reachable right now.`, true)
  }
  voice.phase = 'idle'
  voiceUi()
}

// 16 kHz mono 16-bit WAV, the size Whisper works at.
function wav16k(frames, rate) {
  const total = frames.reduce((n, f) => n + f.length, 0)
  const src = new Float32Array(total)
  let at = 0
  for (const f of frames) { src.set(f, at); at += f.length }
  const n = Math.floor(total * 16000 / rate)
  const out = new DataView(new ArrayBuffer(44 + n * 2))
  const str = (o, t) => [...t].forEach((c, i) => out.setUint8(o + i, c.charCodeAt(0)))
  str(0, 'RIFF'); out.setUint32(4, 36 + n * 2, true); str(8, 'WAVE'); str(12, 'fmt ')
  out.setUint32(16, 16, true); out.setUint16(20, 1, true); out.setUint16(22, 1, true)
  out.setUint32(24, 16000, true); out.setUint32(28, 32000, true); out.setUint16(32, 2, true); out.setUint16(34, 16, true)
  str(36, 'data'); out.setUint32(40, n * 2, true)
  for (let i = 0; i < n; i++) {
    const x = i * rate / 16000
    const j = Math.floor(x)
    const v = src[j] + ((src[j + 1] ?? src[j]) - src[j]) * (x - j)
    out.setInt16(44 + i * 2, Math.max(-1, Math.min(1, v)) * 0x7fff, true)
  }
  return out.buffer
}

// --- the browser's own recognition, until the agent's speech service is ready

function browserListenStart() {
  if (!Recognition || voice.rec || voice.speaking) return
  const rec = new Recognition()
  rec.lang = navigator.language || 'en-US'
  rec.continuous = true
  rec.interimResults = true
  rec.onresult = ev => {
    voice.fails = 0
    let interim = ''
    for (let i = ev.resultIndex; i < ev.results.length; i++) {
      const r = ev.results[i]
      if (r.isFinal) voice.heard = (voice.heard + ' ' + r[0].transcript).trim()
      else interim += r[0].transcript
    }
    voice.interim = (voice.heard + ' ' + interim).trim()
    if (composer) composer.input.value = voice.interim
    clearTimeout(voice.timer)
    if (voice.heard && !interim.trim()) voice.timer = setTimeout(flushHeard, 900)
    voiceUi()
  }
  rec.onerror = ev => {
    if (ev.error === 'not-allowed' || ev.error === 'service-not-allowed') {
      voice.want = false
      toast('Allow the microphone for this site to use voice, then turn it on again.', true)
    } else if (ev.error !== 'no-speech' && ev.error !== 'aborted') voice.fails++
  }
  rec.onend = () => {
    if (voice.rec === rec) voice.rec = null
    if (voice.heard) flushHeard()
    if (voice.want && !voice.speaking && !voice.mic) setTimeout(listenStart, voice.fails > 3 ? 3000 : 300)
    voiceUi()
  }
  try { rec.start(); voice.rec = rec } catch { /* already starting */ }
}

function browserListenPause() {
  const rec = voice.rec
  voice.rec = null
  if (rec) rec.abort()
}

function flushHeard() {
  clearTimeout(voice.timer)
  const text = voice.heard.trim()
  voice.heard = voice.interim = ''
  if (!text || !composer) return
  composer.input.value = ''
  if (/^(stop|stop it|stop that|cancel|be quiet|quiet|shut up)[.!]?$/i.test(text)) {
    const a = agents.get(view.id) || agents.get(voice.lastAgent)
    if (a) stopTask(a)
    else stopSpeaking()
    return
  }
  if (/^(stop listening|mute|mute yourself|go to sleep)[.!]?$/i.test(text)) return setListening(false)
  composer.submit(text)
}

// --- state shown on the voice buttons

// key drives the round voice button, text is its label, hint the line under the message box.
function voiceState() {
  if (!MIC && !Recognition) return { key: 'none', text: 'No voice in this browser', hint: 'Type below. Voice needs Chrome, Edge or Safari.' }
  if (voice.playing || voice.speaking) return { key: 'speaking', text: 'Speaking', hint: 'Speaking. Talk over it, or tap the button, to interrupt.' }
  if (!voice.want) return { key: 'off', text: 'Voice off', hint: 'Voice is off. Tap the microphone to talk.' }
  if (!voice.unlocked) return { key: 'wait', text: 'Tap to start talking', hint: 'Tap the microphone to start talking.' }
  if (voice.phase === 'sending') return { key: 'hearing', text: 'Got it', hint: 'Got it…' }
  if (vad.on || voice.interim) return { key: 'hearing', text: 'Hearing you', hint: 'Hearing you…' }
  const natural = voice.mic && voice.mic !== 'starting'
  return { key: 'on', text: 'Listening', hint: natural ? 'Listening. Just talk, or type. Say “stop” to stop it.' : 'Listening with the basic voice until the agent’s natural voice is ready.' }
}

// One state for the bar, from the agent first and the microphone second.
function barState(a) {
  const v = voiceState()
  const listening = voice.want && voice.unlocked && v.key !== 'none'
  if (v.key === 'speaking') return { kind: 'speaking', label: 'Speaking', line: voice.saying ? '“' + voice.saying + '”' : '', stop: true }
  if (v.key === 'hearing') return { kind: 'hearing', label: 'Hearing you', line: voice.interim ? '“' + voice.interim + '”' : '…' }
  if (a && (a.thinking || a.active)) {
    const results = new Set(a.chat.filter(c => c.role === 'tool_result').map(c => c.tid))
    const lastTalk = a.chat.map(c => c.role).lastIndexOf('user')
    const steps = a.chat.slice(lastTalk + 1).filter(c => c.role === 'tool')
    const running = steps.find(c => !results.has(c.tid))
    const t = a.activeTask()
    if (running) return { kind: 'working', label: `Working · step ${steps.length}`, line: toolLabel(running)[1].replace(/^Ran /, ''), mono: running.name === 'shell', stop: true }
    if (t) return { kind: 'working', label: `Working · step ${t.steps.length || 1}`, line: 'Desktop: ' + (t.steps.at(-1)?.line || t.title), stop: true }
    const said = [...a.chat].reverse().find(c => c.role === 'user')
    return { kind: 'working', thinking: true, label: 'Thinking', line: said ? said.text : '', stop: true }
  }
  if (a && machine.out) return { kind: 'key', label: 'Needs credit', line: 'Machine credit used up. Tap “Add credit”.' }
  if (a && onTrial() && aiCredit.state === 'used_up' && !a.keySwitched) return { kind: 'key', label: 'Needs a key', line: 'Free AI credit used up. Tap “Add my key”.' }
  if (a && !onTrial() && health.claude?.ok === false) return { kind: 'key', label: 'Needs a key', line: 'Claude key rejected. Tap “Fix key”.' }
  const last = a?.chat.at(-1)
  if (last?.role === 'assistant' && /\?\s*$/.test(last.text)) return { kind: 'needs', label: 'Needs your answer', line: last.text }
  if (v.key === 'none') return { kind: 'ready', label: 'Ready', line: 'Type a message. Voice needs Chrome, Edge or Safari.' }
  if (voice.want && !voice.unlocked) return { kind: 'wait', label: 'Voice is ready', line: 'One tap and you can just talk.' }
  if (!listening) return { kind: 'ready', label: 'Ready', line: 'Type a message, or turn the mic on to talk.' }
  const natural = voice.mic && voice.mic !== 'starting'
  return { kind: 'listening', label: 'Listening', line: natural ? 'Just talk. Say “stop” any time.' : 'Just talk. (Basic voice until the natural one is ready.)' }
}

function voiceUi() {
  const s = voiceState()
  const st = barState(voiceAgent())
  const mic = s.key === 'none' ? 'none' : !voice.want ? 'off' : !voice.unlocked ? 'start' : 'on'
  for (const bar of document.querySelectorAll('.vbar')) {
    bar.dataset.v = st.kind
    bar.classList.toggle('think', !!st.thinking)
    const label = bar.querySelector('.vlabel')
    const line = bar.querySelector('.vline')
    if (label.textContent !== st.label) label.textContent = st.label
    if (line.textContent !== st.line) line.textContent = st.line
    line.classList.toggle('mono', !!st.mono)
    bar.querySelector('.vstop').hidden = !st.stop
    bar.querySelector('.vtype-btn').hidden = !!st.stop
    const m = bar.querySelector('.mic')
    if (m.dataset.m !== mic) {
      m.dataset.m = mic
      m.hidden = mic === 'none'
      m.title = mic === 'on' ? 'Your mic is on. Tap to turn it off.' : mic === 'off' ? 'Your mic is off. Tap to turn it on.' : 'Start talking'
      m.replaceChildren(...(mic === 'on' ? [icon('mic'), h('span', { class: 'lbl' }, 'Mic on'), h('span', { class: 'lv' }, h('i'), h('i'), h('i'))]
        : mic === 'off' ? [icon('mic-off'), h('span', { class: 'lbl' }, 'Mic off')]
        : [icon('mic'), h('span', { class: 'lbl' }, 'Start talking')]))
    }
  }
  $('tapToTalk').hidden = !(voice.want && !voice.unlocked && (settings.key || LOCAL)) || !['agent', 'overview'].includes(view.name)
  if (pip?.talk) pip.talk.textContent = s.text
}

// The orb grows with your voice: the mic level, smoothed, as the CSS variable --lvl.
let shownLevel = 0
function levelLoop() {
  const target = voice.playing || voice.speaking ? 0 : Math.min(1, (voice.level || 0) * 14)
  const next = shownLevel + (target - shownLevel) * (target > shownLevel ? 0.45 : 0.12)
  if (Math.abs(next - shownLevel) > 0.004) document.documentElement.style.setProperty('--lvl', next.toFixed(3))
  shownLevel = next
  requestAnimationFrame(levelLoop)
}
requestAnimationFrame(levelLoop)

// Which agents have their own speech service up; it starts a minute or so after the agent.
async function checkVoice(a) {
  if (!a?.base) return
  try {
    const j = await (await fetch(a.url('/voice/status'))).json()
    if (!!j.ready !== !!a.voiceReady) { a.voiceReady = !!j.ready; listenStart() }
  } catch { /* not up yet */ }
}
setInterval(() => { if (!document.hidden) checkVoice(voiceAgent()) }, 5000)

// Chrome sometimes never reports the end of a browser utterance; do not stay paused.
setInterval(() => {
  if (voice.speaking && window.speechSynthesis && !speechSynthesis.speaking && !speechSynthesis.pending) {
    voice.speaking = 0
    listenStart()
  }
}, 2000)

// The first tap anywhere unlocks the microphone and speech, as browsers require.
function unlockVoice(ev) {
  if (voice.unlocked) return
  // A voice button unlocks on its own click; unlocking here first would make that click turn voice off.
  if (ev?.target?.closest?.('.voice-btn')) return
  voice.unlocked = true
  if (window.speechSynthesis) speechSynthesis.speak(new SpeechSynthesisUtterance(''))
  listenStart()
}
document.addEventListener('pointerdown', unlockVoice)
document.addEventListener('keydown', unlockVoice)

const typing = () => ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)
document.addEventListener('keydown', ev => {
  if (document.querySelector('dialog[open]')) return
  if (ev.key === '/' && !typing() && composer) { ev.preventDefault(); openTyping(composer.input.closest('.vbar')) }
  if (ev.key === 'Escape' && voice.speaking) stopSpeaking()
})

// ---------------------------------------------------------------- views

let view = { name: 'none', id: null }
let els = {} // elements of the mounted view

function route() {
  if (!LOCAL && (!settings.key || onboardStep)) return mount({ name: 'onboard', id: settings.key ? onboardStep : onboardStep === 'signin' ? 'signin' : 'welcome' })
  if (!loadedOnce) { loadAgents(); return mount({ name: 'loading' }) }
  if (location.hash === '#connections' && !LOCAL) return mount({ name: 'connections' })
  const m = location.hash.match(/^#agent=(sb-[\w-]+)$/)
  if (m && agents.has(m[1])) return mount({ name: 'agent', id: m[1] })
  if (m) { location.hash = 'all'; return }
  if (agents.size && !settings.onboarded) { settings.onboarded = true; saveSettings() }
  if (!agents.size) return settings.onboarded || LOCAL ? mount({ name: 'empty' }) : goStep('ai')
  if (location.hash !== '#all' && agents.size === 1) { location.hash = 'agent=' + agents.keys().next().value; return }
  mount({ name: 'overview' })
}
window.addEventListener('hashchange', route)

function mount(v) {
  if (view.name === v.name && view.id === v.id) return update()
  if (pip && v.id !== view.id) closePip()
  const swap = () => {
    view = v
    els = {}
    composer = null
    closeSidebar()
    $('view').replaceChildren(({ onboard: onboardView, connections: connectionsView, loading: loadingView, empty: emptyView, overview: overviewView, agent: agentView })[v.name]())
    renderNav()
    update()
    listenStart()
  }
  // A cross-fade between pages where the browser has it.
  if (document.startViewTransition && view.name !== 'none' && !document.hidden) document.startViewTransition(swap).ready.catch(() => { /* skipped by a newer page */ })
  else swap()
}

let pending = false
function changed() {
  if (pending) return
  pending = true
  requestAnimationFrame(() => {
    pending = false
    if (view.name === 'loading' || view.name === 'empty' || (view.name === 'overview' && !agents.size)) return route()
    if (view.name === 'agent' && !agents.has(view.id)) return route()
    renderNav()
    update()
  })
}
setInterval(() => { if (['agent', 'overview', 'onboard', 'connections'].includes(view.name)) update() }, 1000)

function pillFor(agent) {
  if (agent.thinking && !agent.active && agent.connected) return h('span', { class: 'pill s-thinking' }, h('span', { class: 'dot' }), 'Working')
  const s = agent.status()
  return h('span', { class: 'pill s-' + s.key }, h('span', { class: 'dot' }), s.text)
}

// One line on what an agent is up to, for the sidebar and the overview.
function agentLine(a) {
  const t = a.activeTask()
  if (t) return 'Desktop: ' + t.title
  if (a.thinking) return 'Working on it…'
  if (a.queue.length) return `${a.queue.length} queued`
  const s = a.status()
  if (s.key === 'starting' || s.key === 'offline') return s.text === 'Starting' ? 'Getting ready…' : s.text + '…'
  const said = [...a.chat].reverse().find(c => c.role === 'assistant')
  return said ? said.text : a.lastDone ? 'Done: ' + a.lastDone : 'Ready'
}

// Sidebar ----------------------------------------------------------------

let navSig = ''
const navImgs = new Map() // agent id -> its thumbnail <img> in the sidebar
function renderNav() {
  const list = sortedAgents()
  const sig = JSON.stringify([view.name, view.id, !!settings.key, list.map(a => [a.id, a.name, a.status().key, a.thinking, agentLine(a)])])
  if (sig !== navSig) {
    navSig = sig
    document.body.classList.toggle('signed-out', (!settings.key && !LOCAL) || view.name === 'onboard')
    const nav = $('nav')
    navImgs.clear()
    if (!settings.key && !LOCAL) return nav.replaceChildren()
    nav.replaceChildren(...[
      list.length > 1 ? h('button', { class: 'all-link' + (view.name === 'overview' ? ' on' : ''), type: 'button', onclick: () => { location.hash = 'all' } },
        icon('grid'), `All agents · ${list.filter(a => a.active || a.thinking).length} busy`) : null,
      ...list.map(a => {
        const img = h('img', { alt: '' })
        navImgs.set(a.id, img)
        return h('button', { class: 'agent-card' + (view.id === a.id ? ' on' : ''), type: 'button', onclick: () => { location.hash = 'agent=' + a.id } },
          h('div', { class: 'thumb' }, img),
          h('div', { class: 'head' }, h('b', {}, a.name), pillFor(a)),
          h('div', { class: 'sub' }, agentLine(a)))
      }),
      list.length ? null : h('p', { class: 'small muted', style: 'padding: 8px' }, 'No agents yet. Press + to start one.'),
      list.length > 1 ? h('button', { class: 'rail-av' + (view.name === 'overview' ? ' on' : ''), type: 'button', title: 'All agents', 'aria-label': 'All agents', onclick: () => { location.hash = 'all' } }, icon('grid')) : null,
      ...list.map(a => {
        const key = a.thinking && !a.active && a.connected ? 'thinking' : a.status().key
        return h('button', { class: 'rail-av' + (view.id === a.id ? ' on' : ''), type: 'button', title: a.name, 'aria-label': `${a.name}, ${pillFor(a).textContent}`, onclick: () => { location.hash = 'agent=' + a.id } },
          initials(a.name), h('i', { class: 'k-' + key }))
      }),
      LOCAL ? null : h('button', { class: 'rail-av add', type: 'button', title: 'New agent', 'aria-label': 'New agent', onclick: newAgent }, icon('plus')),
    ].filter(Boolean))
  }
  $('connDot').hidden = !needsYou()
  $('connBtn').classList.toggle('on', view.name === 'connections')
  for (const [id, img] of navImgs) {
    const shot = agents.get(id)?.screen
    if (shot && img.src !== shot) img.src = shot
  }
}

// "Hotels" -> "HO", "App builder" -> "AB", "Agent 3c959" -> "3C"
function initials(name) {
  const words = name.split(/\s+/).filter(w => w && !/^agent$/i.test(w))
  return (words.length > 1 ? words[0][0] + words[1][0] : (words[0] || name).slice(0, 2)).toUpperCase()
}

// Folded panels, remembered in this browser. Until chosen, narrow windows start folded.
const narrow = innerWidth < 1280
function applyPanels() {
  const rail = settings.rail ?? narrow
  const closed = settings.sideClosed ?? narrow
  document.documentElement.classList.toggle('rail', rail)
  document.documentElement.classList.toggle('side-closed', closed)
  const b = $('railBtn')
  b.textContent = rail ? '»' : '«'
  b.title = rail ? 'Show the agent list' : 'Fold the agent list'
  b.setAttribute('aria-label', b.title)
  b.setAttribute('aria-expanded', String(!rail))
  for (const t of document.querySelectorAll('[data-side]')) t.setAttribute('aria-expanded', String(!closed))
}
function setPanels(change) {
  Object.assign(settings, change)
  saveSettings()
  applyPanels()
}
$('railBtn').onclick = () => setPanels({ rail: !(settings.rail ?? narrow) })
applyPanels()

function openSidebar() { $('sidebar').classList.add('open'); $('scrim').classList.add('open') }
function closeSidebar() { $('sidebar').classList.remove('open'); $('scrim').classList.remove('open') }
$('menuBtn').onclick = openSidebar
$('scrim').onclick = closeSidebar
$('newBtn').onclick = newAgent
$('helpBtn').onclick = () => $('dlgHelp').showModal()
$('settingsBtn').onclick = () => {
  $('settingsWho').textContent = LOCAL ? `This page controls agent ${LOCAL} only. Open drop.pilldrops.com to manage all your agents.`
    : !settings.key ? 'Not signed in.' : settings.keyFrom === 'signin' ? 'You’re signed in on this browser.' : `Signed in with an API key to ${apiBase()}. It’s stored in this browser only.`
  accountRows()
  loadMachine().then(accountRows)
  $('setAnalytics').checked = settings.analytics !== false
  $('setShareText').checked = !!settings.shareText
  $('setShareText').disabled = settings.analytics === false
  $('setSpeak').checked = settings.speak
  $('setNotify').checked = settings.notify
  $('setVoice').value = settings.voiceName || 'af_heart'
  $('dlgSettings').showModal()
}
// What the agents think with, and what pays for their computers: two separate things.
function accountRows() {
  const row = (title, line, action) => h('div', { class: 'acct-row' }, h('div', { class: 'grow' }, h('b', {}, title), h('div', { class: 'small muted' }, line)), action)
  const link = (label, href, fn) => h('a', { class: 'btn sm', href, target: '_blank', rel: 'noopener', onclick: fn }, label)
  const ai = onTrial()
    ? row('AI', `Free AI credit (Claude Haiku) · ${aiCredit.state === 'used_up' ? 'used up' : aiCredit.percent != null ? aiCredit.percent + '% left' : 'active'}`,
      h('button', { class: 'btn sm ink', type: 'button', onclick: () => { $('dlgSettings').close(); addOwnKey(view.name === 'agent' ? agents.get(view.id) : null) } }, 'Add my key'))
    : row('AI', isConnected(CLAUDE) ? 'Your own Claude key' : 'Not connected yet', h('a', { class: 'btn sm', href: '#connections', onclick: () => $('dlgSettings').close() }, 'Connections'))
  $('setAccount').replaceChildren(ai,
    row('Machine', machine.out ? 'Machine credit used up. Add credit to keep your agents running.'
      : machine.plan ? `${machine.plan}${machine.balance != null ? ` · $${machine.balance.toFixed(2)} left` : ''}` : 'Your plan and balance pay for the agents’ computers.',
      link(machine.out ? 'Add credit ↗' : 'Billing ↗', billingUrl(), () => track('upgrade_clicked'))),
    ...[settings.keyFrom === 'signin' ? h('p', { class: 'small muted', style: 'margin: 8px 0 0' }, 'Your Drop account also works on pilldrops.com.') : null].filter(Boolean))
}
$('setAnalytics').onchange = e => {
  settings.analytics = e.target.checked
  if (!settings.analytics) { settings.shareText = false; $('setShareText').checked = false; store.set(EVENTS, null) }
  $('setShareText').disabled = !settings.analytics
  saveSettings()
}
$('setShareText').onchange = e => {
  settings.shareText = e.target.checked
  saveSettings()
  track('privacy_text_optin', { on: settings.shareText })
}
$('setVoice').onchange = e => { settings.voiceName = e.target.value; saveSettings(); sampleVoice(e.target.value) }
$('setSpeak').onchange = e => { settings.speak = e.target.checked; saveSettings() }
$('setNotify').onchange = async e => {
  if (e.target.checked && 'Notification' in window && Notification.permission !== 'granted') {
    if (await Notification.requestPermission() !== 'granted') {
      e.target.checked = false
      return toast('Notifications are blocked for this site in the browser settings.', true)
    }
  }
  if (e.target.checked && !('Notification' in window)) { e.target.checked = false; return toast('This browser has no notifications.', true) }
  settings.notify = e.target.checked
  saveSettings()
}
$('signOut').onclick = async () => {
  $('signOut').disabled = true
  await flushEvents()
  const removed = await deleteSignInKey()
  $('signOut').disabled = false
  if (!removed) toast('Signed out. This device’s key couldn’t be removed; delete it on your keys page.', true)
  for (const a of agents.values()) a.close()
  agents.clear()
  settings = { speak: settings.speak, listen: settings.listen, notify: settings.notify, names: settings.names, attach: settings.attach, voiceName: settings.voiceName, analytics: settings.analytics, shareText: settings.shareText, size: settings.size }
  store.set(EVENTS, null)
  Object.assign(aiCredit, { state: null, percent: null })
  setSignin('idle')
  saveSettings()
  loadedOnce = false
  $('dlgSettings').close()
  location.hash = ''
  route()
}

// Install ----------------------------------------------------------------

// Chrome and Edge offer the install prompt to the page; iPhone and iPad install from Safari's Share menu.
let installPrompt = null
const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
const installed = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true
const canInstall = () => !installed() && (!!installPrompt || isIos)
window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); installPrompt = e; installUi() })
window.addEventListener('appinstalled', () => { installPrompt = null; installUi(); toast('Installed. Open Drop from your apps.') })
function installUi() { for (const b of document.querySelectorAll('.install-btn')) b.hidden = !canInstall() }
async function install() {
  if (!installPrompt) return $('dlgInstall').showModal()
  installPrompt.prompt()
  await installPrompt.userChoice
  installPrompt = null
  installUi()
}
function installButton(cls = 'btn lg') {
  return h('button', { class: cls + ' install-btn', type: 'button', hidden: !canInstall(), onclick: install }, icon('download'), 'Install app')
}
document.querySelector('.nav-foot .install-btn').onclick = install
installUi()

function heroOrb() {
  return h('div', { class: 'hero-orb' })
}

function loadingView() {
  return h('div', { class: 'page' }, h('div', { class: 'hero' }, h('div', { class: 'spinner dark' }), h('div', { class: 'muted' }, 'Loading your agents…')))
}

function emptyView() {
  return h('div', { class: 'page' }, h('div', { class: 'hero' },
    heroOrb(),
    h('h1', {}, 'Start your agent'),
    h('p', { class: 'muted' }, 'It gets its own computer in the cloud and is ready in about a minute. Then just talk to it.'),
    listError ? h('p', { style: 'color: var(--bad)' }, listError) : null,
    h('div', { class: 'row center', style: 'margin-top: 22px' },
      h('button', { class: 'btn primary lg', type: 'button', onclick: newAgent }, icon('plus'), 'Start an agent'), installButton()),
    h('p', { class: 'small' }, h('a', { href: '#', onclick: ev => { ev.preventDefault(); $('dlgHelp').showModal() } }, 'How it works'))))
}

// The floating voice bar. Left is only ever the agent: orb colour, one word and one line on what
// it is doing. Right is only ever your mic: its own switch, on (green) or off (grey).
// Type swaps the middle for a text box; Escape or an empty box swaps it back.
function vbarBox(input, send, ...extra) {
  let bar
  const form = h('form', { class: 'vtype', onsubmit: ev => { ev.preventDefault(); send(input.value); input.value = '' } },
    input, ...extra, h('button', { class: 'vbtn send', type: 'submit', 'aria-label': 'Send' }, icon('send')))
  input.addEventListener('keydown', ev => { if (ev.key === 'Escape') { input.value = ''; bar.classList.remove('typing') } })
  input.addEventListener('blur', () => setTimeout(() => { if (!input.value && document.activeElement?.closest('.vbar') !== bar) bar.classList.remove('typing') }, 150))
  bar = h('div', { class: 'vbar' },
    h('button', { class: 'orb voice-btn', type: 'button', 'aria-label': 'Voice', onclick: () => {
      if (voice.playing || voice.speaking) stopSpeaking()
      else if (voice.want && !voice.unlocked) unlockVoice()
    } }),
    h('div', { class: 'wave', 'aria-hidden': 'true' }, h('i'), h('i'), h('i'), h('i'), h('i')),
    h('div', { class: 'vtext' }, h('div', { class: 'vlabel' }), h('div', { class: 'vline' })),
    form,
    h('button', { class: 'vbtn vtype-btn', type: 'button', title: 'Type a message', onclick: () => (bar.classList.contains('typing') ? bar.classList.remove('typing') : openTyping(bar)) }, icon('keyboard'), h('span', { class: 'lbl' }, 'Type')),
    h('button', { class: 'vbtn vstop', type: 'button', onclick: () => {
      if (voice.playing || voice.speaking) return stopSpeaking()
      stopTask(voiceAgent())
    } }, icon('stop'), h('span', { class: 'lbl' }, 'Stop')),
    h('button', { class: 'vbtn mic voice-btn', type: 'button', onclick: () => {
      if (voice.want && !voice.unlocked) return unlockVoice()
      setListening(!voice.want)
    } }))
  return bar
}
function openTyping(bar) {
  bar.classList.add('typing')
  bar.querySelector('.vtype input').focus()
}

// All agents -------------------------------------------------------------

function overviewView() {
  const input = h('input', { type: 'text', autocomplete: 'off', placeholder: 'Give a job to your agents…', 'aria-label': 'Message' })
  const target = h('select', { 'aria-label': 'Which agent' })
  const submit = text => {
    if (!text.trim()) return
    if (STATUS_RE.test(text.trim()) && target.value === 'auto') {
      const all = sortedAgents().map(a => a.statusText()).join(' ') || 'No agents yet.'
      toast(all)
      return speak(all)
    }
    const a = target.value === 'auto' ? pickAgent() : agents.get(target.value)
    if (!a) return toast('No agent is connected yet.', true)
    request(a, text)
    if (!STATUS_RE.test(text.trim())) toast(`Sent to ${a.name}.`)
  }
  composer = { input, submit }
  els.target = target
  els.grid = h('div', { class: 'grid' })
  els.tiles = new Map()
  return h('div', { class: 'page' },
    h('div', { class: 'page-head' },
      h('h1', {}, 'All agents'), els.count = h('span', { class: 'muted' }), h('span', { class: 'spacer' }),
      h('button', { class: 'btn primary', type: 'button', onclick: newAgent }, icon('plus'), 'New agent')),
    vbarBox(input, submit, target),
    els.grid)
}

function updateOverview() {
  const list = sortedAgents()
  els.count.textContent = `${list.length} agent${list.length === 1 ? '' : 's'} · ${list.filter(a => a.active || a.thinking).length} busy`
  const sig = JSON.stringify(list.map(a => [a.id, a.name]))
  const reorder = sig !== els.sig
  if (reorder) {
    els.sig = sig
    const sel = els.target.value || 'auto'
    els.target.replaceChildren(h('option', { value: 'auto' }, 'Any free agent'), ...list.map(a => h('option', { value: a.id }, a.name)))
    els.target.value = agents.has(sel) || sel === 'auto' ? sel : 'auto'
  }
  for (const [id, t] of els.tiles) if (!agents.has(id)) { t.root.remove(); els.tiles.delete(id) }
  for (const a of list) {
    let t = els.tiles.get(a.id)
    if (!t) {
      const input = h('input', { type: 'text', autocomplete: 'off', placeholder: 'Message ' + a.name + '…', 'aria-label': 'Message ' + a.name })
      const open = () => { location.hash = 'agent=' + a.id }
      t = { img: h('img', { alt: 'Live view of ' + a.name }), pillBox: h('span'), name: h('span'), what: h('div', { class: 'what' }), stop: h('button', { class: 'btn sm stop', type: 'button', onclick: () => stopTask(a) }, 'Stop') }
      t.root = h('div', { class: 'card tile' },
        h('div', { class: 'shot', onclick: open, title: 'Open ' + a.name }, t.img, t.pillBox),
        h('div', { class: 'body' },
          h('div', { class: 'name' }, t.name, h('span', { class: 'spacer' }), t.stop, h('button', { class: 'btn sm', type: 'button', onclick: open }, 'Open')),
          t.what,
          h('form', { class: 'mini', onsubmit: ev => { ev.preventDefault(); request(a, input.value); input.value = '' } }, input, h('button', { class: 'btn ink', type: 'submit', 'aria-label': 'Send' }, icon('send')))))
      els.tiles.set(a.id, t)
    }
    if (reorder) els.grid.append(t.root) // moving a node would blur a focused input, so only on change
    t.name.textContent = a.name
    t.pillBox.replaceChildren(pillFor(a))
    if (a.screen && t.img.src !== a.screen) t.img.src = a.screen
    t.what.textContent = agentLine(a)
    t.stop.hidden = !a.active && !a.thinking
  }
}

// Agent ------------------------------------------------------------------

function agentView() {
  const a = agents.get(view.id)
  els.pane = 'chat'
  els.jobsTab = 'jobs'
  els.seen = 0
  els.openSteps = new Set()
  els.openTools = new Set()
  const input = h('input', { type: 'text', autocomplete: 'off', placeholder: 'Message ' + a.name + '…', 'aria-label': 'Message' })
  composer = { input, submit: text => request(a, text) }
  els.input = input
  const item = (ic, label, fn, cls) => h('button', { type: 'button', class: cls || '', onclick: () => { closeMenus(); fn() } }, icon(ic), label)
  const menu = () => {
    const list = h('div', { class: 'card menu-list', hidden: true },
      item('film', 'Recordings', () => showRecordings(a)),
      item('hand', 'Take control of the desktop', () => takeControl(a), 'needs-api'),
      item('edit', 'Rename', () => rename(a)),
      item('chat', 'New conversation', async () => { if (await confirmBox('The agent forgets this conversation. Its desktop and files stay as they are.', 'New conversation')) a.post('/chat/clear') }),
      h('hr'),
      item('stop', 'Stop everything and clear the queue', () => stopAll(a)),
      item('trash', 'Delete agent', () => deleteAgent(a), 'danger needs-api'))
    return h('div', { class: 'menu' },
      h('button', { class: 'btn icon ghost', type: 'button', 'aria-label': 'More', onclick: ev => { ev.stopPropagation(); const open = list.hidden; closeMenus(); list.hidden = !open } }, icon('more')),
      list)
  }
  const stopBtn = () => h('button', { class: 'btn sm stop', type: 'button', title: 'Stop what it is doing', onclick: () => stopTask(a) }, 'Stop')
  els.stops = [stopBtn(), stopBtn()]
  $('mobileActions').replaceChildren(els.stops[1], menu())
  els.name = h('h1', { title: 'Rename', onclick: () => rename(a) })
  els.meta = h('span', { class: 'small muted' })
  els.aiChip = h('button', { class: 'ai-chip', type: 'button', hidden: true, title: 'Free AI credit. Add your own key for full use.', onclick: () => LOCAL ? toast('Add your own key at drop.pilldrops.com → Connections.') : addOwnKey(a) })
  els.chatBody = h('div', { class: 'chat-scroll' })
  els.alert = h('div', { class: 'alert agent-alert', hidden: true })

  // The screen: a card on the right, and on a phone a mini player over the chat that opens it.
  const screen = () => {
    const s = { img: h('img', { alt: 'Live view of ' + a.name }), live: h('span', { class: 'live' }) }
    s.root = h('div', { class: 'screen' }, s.img, s.live)
    return s
  }
  els.big = screen()
  els.small = screen()
  els.caption = h('div', { class: 'caption', 'aria-live': 'polite' })
  els.overlay = h('div', { class: 'overlay' })
  els.big.root.append(els.caption, els.overlay)
  if (!LOCAL) els.big.root.onclick = () => takeControl(a)
  els.big.root.title = 'Open the desktop to use it yourself'
  els.mini = h('div', { class: 'mini-screen', title: 'Open the screen', onclick: () => { els.pane = 'screen'; update() } }, els.small.root, h('div', { class: 'tip' }, 'Tap to open the screen'))
  els.rec = h('button', { class: 'btn', type: 'button', title: 'Record the desktop as a video', onclick: () => toggleRecord(a) })
  els.pip = h('button', { class: 'btn', type: 'button', title: 'Keep a small live window on top', onclick: () => openPip(a).catch(e => toast('Picture-in-picture failed: ' + e.message, true)) })
  els.jobsTitle = h('b')
  els.jobsToggle = h('button', { class: 'btn ghost sm', type: 'button', onclick: () => { els.jobsTab = els.jobsTab === 'jobs' ? 'log' : 'jobs'; els.sideSig = ''; update() } })
  els.sideBody = h('div', { class: 'jobs-scroll' })
  const openSide = tab => () => {
    if (tab) { els.jobsTab = tab; els.sideSig = '' }
    setPanels({ sideClosed: false })
    update()
  }
  els.screenTab = h('button', { class: 'side-tab', type: 'button', 'data-side': '', 'aria-controls': 'agentSide', onclick: openSide() })
  els.jobsTabBtn = h('button', { class: 'side-tab', type: 'button', 'data-side': '', 'aria-controls': 'agentSide', onclick: openSide('jobs') })
  const sideTabs = h('div', { class: 'side-tabs' },
    h('button', { class: 'btn open-btn', type: 'button', 'data-side': '', 'aria-controls': 'agentSide', title: 'Show the screen and jobs', 'aria-label': 'Show the screen and jobs', onclick: openSide() }, '«'),
    els.screenTab, els.jobsTabBtn)
  const hideSide = h('button', { class: 'btn side-hide', type: 'button', 'data-side': '', 'aria-controls': 'agentSide', title: 'Fold the screen and jobs', 'aria-label': 'Fold the screen and jobs', onclick: () => setPanels({ sideClosed: true }) }, '»')
  if (settings.tourPending) setTimeout(() => { if (view.id === a.id && !document.querySelector('.tour')) startTour() }, 900)
  els.root = h('div', { class: 'agent' },
    h('div', { class: 'center' },
      h('div', { class: 'agent-head' }, els.name, els.meta, h('span', { class: 'spacer' }), els.aiChip, els.stops[0], menu()),
      els.alert, els.mini, els.chatBody, vbarBox(input, composer.submit)),
    h('div', { class: 'right', id: 'agentSide' },
      sideTabs,
      h('button', { class: 'btn sm back', type: 'button', onclick: () => { els.pane = 'chat'; update() } }, icon('back'), 'Chat'),
      h('div', { class: 'card screen-card' }, els.big.root,
        h('div', { class: 'screen-actions' }, els.rec, els.pip, h('button', { class: 'btn needs-api', type: 'button', title: 'Use the desktop yourself', onclick: () => takeControl(a) }, 'Take over'), hideSide)),
      h('div', { class: 'card jobs' }, h('div', { class: 'jobs-head' }, els.jobsTitle, els.jobsToggle), els.sideBody)))
  applyPanels()
  return els.root
}

function updateAgent() {
  const a = agents.get(view.id)
  if (!a) return
  const s = a.status()
  els.name.textContent = a.name
  els.meta.textContent = [a.queue.length ? `${a.queue.length} queued` : '', left(a.info.expires_at)].filter(Boolean).join(' · ')
  for (const b of els.stops) b.hidden = !a.active && !a.thinking
  els.rec.className = 'btn' + (a.recording ? ' rec-on' : '')
  els.rec.textContent = a.recording ? 'Stop ' + dur(nowSec() - a.recSince) : 'Record'
  els.rec.disabled = !a.connected
  els.pip.textContent = pip?.agent === a ? 'Close' : 'Pop out'
  for (const sc of [els.big, els.small]) {
    if (a.screen && sc.img.src !== a.screen) sc.img.src = a.screen
    sc.live.hidden = !a.connected || !a.screen
    sc.live.className = 'live' + (a.recording ? ' rec' : '')
    sc.live.replaceChildren(h('span', { class: 'dot' }, ''), a.recording ? 'Rec ' + dur(nowSec() - a.recSince) : 'Live')
  }
  const cap = a.caption()
  const capText = cap && a.active ? cap.task + '\n' + cap.step : ''
  if (capText !== els.capText) {
    els.capText = capText
    els.caption.replaceChildren(...(capText ? [h('b', {}, cap.task), cap.step] : []))
  }
  els.overlay.hidden = a.connected && !!a.screen
  els.overlay.replaceChildren(h('div', {},
    a.gone ? 'This agent no longer exists.' : [h('div', { class: 'spinner' }), s.text === 'Starting' ? 'Getting ready… the first start takes about a minute.' : !a.connected ? s.text + '…' : 'Loading the screen…']))
  $('mobileTitle').textContent = a.name
  $('mobilePill').replaceChildren(pillFor(a))
  els.root.dataset.pane = els.pane
  els.jobsTitle.textContent = els.jobsTab === 'jobs' ? 'Desktop jobs' : 'Activity'
  els.jobsToggle.textContent = els.jobsTab === 'jobs' ? 'Activity' : 'Jobs'
  const waiting = (a.active ? 1 : 0) + a.queue.length
  els.screenTab.replaceChildren(a.connected && a.screen ? h('span', { class: 'dot' }) : '', a.recording ? 'Screen · Rec' : 'Screen')
  els.jobsTabBtn.textContent = waiting ? `Jobs · ${waiting}` : 'Jobs'
  const trialBlocked = onTrial() && aiCredit.state === 'used_up'
  els.aiChip.hidden = !onTrial() || aiCredit.percent == null || !!a.keySwitched
  els.aiChip.textContent = trialBlocked ? 'AI credit used up · Add my key' : `AI credit · ${aiCredit.percent}% left`
  els.aiChip.classList.toggle('low', trialBlocked || aiCredit.percent <= 20)
  renderAlert(a, a.paused ? 'paused' : machine.out && !a.machineDismissed ? 'machine' : a.keySwitched ? 'switched' : trialBlocked && !a.creditDismissed ? 'credit' : !onTrial() && health.claude?.ok === false ? 'key' : '')
  renderChat(a)
  if (els.jobsTab === 'jobs') renderJobs(a)
  else renderActivity(a)
  voiceUi()
}

// One card over the chat when the AI can't answer: free AI credit used up, or a rejected key.
function renderAlert(a, kind) {
  const sig = kind + (health.claude?.text || '') + runningAgents().length
  if (sig === els.alertSig) return
  els.alertSig = sig
  els.alert.hidden = !kind
  els.alert.className = 'alert agent-alert' + ({ credit: ' calm', machine: ' calm', paused: ' calm', switched: ' good' }[kind] || '')
  const fix = (label, fn) => LOCAL ? h('span', { class: 'small' }, 'Add your key at drop.pilldrops.com → Connections.') : h('button', { class: 'btn sm ink', type: 'button', onclick: fn }, label)
  const running = machine.free && runningAgents().find(x => x !== a)
  els.alert.replaceChildren(...{
    paused: [h('div', { class: 'grow' }, h('b', {}, 'This agent is paused. '), 'Its files are kept.' + (running ? ` Free plans run one agent at a time, so ${running.name} stops when this one resumes.` : '')),
      h('button', { class: 'btn sm ink', type: 'button', onclick: () => resumeAgent(a) }, running ? `Stop ${running.name} and resume` : 'Resume')],
    machine: LOCAL ? machineCard('machine').slice(0, 1) : machineCard('machine', () => { a.machineDismissed = true; changed() }),
    credit: [h('div', { class: 'grow' }, h('b', {}, 'Your free AI credit is used up. '), 'Add your own AI key to keep going. Your agent, its files and this conversation stay.'),
      fix('Add my key', () => addOwnKey(a)), h('button', { class: 'btn sm ghost', type: 'button', onclick: () => { a.creditDismissed = true; changed() } }, 'Not now')],
    switched: [h('div', { class: 'grow' }, h('b', {}, 'Your own key is in. '), 'Your agent uses it from now on.'),
      h('button', { class: 'btn sm ink', type: 'button', onclick: () => { a.keySwitched = false; request(a, 'Continue the task where you stopped.'); changed() } }, 'Continue the task'),
      h('button', { class: 'btn sm ghost', type: 'button', onclick: () => { a.keySwitched = false; changed() } }, 'Not now')],
    key: [h('div', { class: 'grow' }, h('b', {}, 'Can’t reach Claude. '), `Anthropic rejected the key (${health.claude?.text || 'error'}). Your agent can’t answer until it’s fixed.`),
      fix('Fix key', () => openConnect(CLAUDE).then(ok => ok && toast('Saved. Start a new agent to use the new key.')))],
  }[kind] || [])
}

function toolLabel(item) {
  const i = item.input || {}
  if (item.name === 'shell') return ['term', 'Ran ' + String(i.command || '').split('\n')[0].slice(0, 90)]
  if (item.name === 'computer_task') return ['screen', 'Desktop: ' + String(i.task || '')]
  if (item.name === 'look_at_screen') return ['eye', 'Looked at the screen']
  if (item.name === 'stop_computer_task') return ['stop', 'Stopped the desktop job']
  return ['gear', item.name]
}

// A step in two or three words for the folded "Worked" card: "git clone", "npm test", "desktop".
function stepChip(item) {
  if (item.name !== 'shell') return { computer_task: 'desktop', look_at_screen: 'looked', stop_computer_task: 'stopped' }[item.name] || item.name
  const line = String(item.input?.command || '').split('\n')[0].replace(/^(\s*(cd|export|set)\s[^;&]*(&&|;)\s*)+/, '').trim()
  return line.split(/\s+/).slice(0, 2).join(' ').slice(0, 24) || 'command'
}

// What the agent is doing this moment, for the voice bar.
function nowLine(a) {
  const results = new Set(a.chat.filter(c => c.role === 'tool_result').map(c => c.tid))
  const running = a.thinking && [...a.chat].reverse().find(c => c.role === 'tool' && !results.has(c.tid))
  if (running) return toolLabel(running)[1]
  const t = a.activeTask()
  if (t) return 'Desktop: ' + (t.steps.at(-1)?.line || t.title)
  return a.thinking ? 'Working on it…' : ''
}

// How far a new agent is with starting up; nothing once it is all ready.
function readySteps(a) {
  const steps = [['Computer started', true], ['Assistant installed', a.connected], ['Natural voice ready', !!a.voiceReady]]
  if (steps.every(([, done]) => done) || (!a.connected && a.status().text !== 'Starting')) return null
  return h('div', { class: 'ready' }, ...steps.map(([label, done], i) =>
    h('div', {}, h('span', { class: 'ck' + (done ? ' done' : steps.slice(0, i).every(([, d]) => d) ? ' now' : '') }, done ? icon('check') : null), label)))
}

// Shown on an empty chat: start-up progress, then ideas to try.
function welcome(a) {
  if (!a.connected && a.status().text !== 'Starting') return h('div', { class: 'welcome' }, h('div', { class: 'spinner dark' }), h('p', { class: 'muted' }, a.status().text + '…'))
  const fill = text => {
    openTyping(els.input.closest('.vbar'))
    els.input.value = text
    const at = text.indexOf('owner/repo')
    if (at >= 0) els.input.setSelectionRange(at, at + 10)
  }
  const ready = a.connected && a.voiceReady
  return h('div', { class: 'welcome' },
    h('h2', {}, ready ? 'What should I do?' : a.connected ? 'Almost ready' : 'Getting ready…'),
    h('p', { class: 'muted' }, a.connected ? 'Just talk. I work on your GitHub repositories, use my desktop, and answer questions.' : 'This takes about a minute the first time.'),
    readySteps(a),
    a.connected ? h('div', { class: 'ideas' }, ...IDEAS.map(([ic, title, text]) =>
      h('button', { class: 'idea', type: 'button', onclick: () => fill(text) }, h('b', {}, icon(ic), title), h('span', {}, text)))) : null)
}

function renderChat(a) {
  const body = els.chatBody
  const sig = JSON.stringify([a.chat.length, a.draft?.text.length, a.thinking, a.connected, !!a.voiceReady, [...els.openTools]])
  if (sig === els.chatSig) return
  els.chatSig = sig
  const atEnd = body.scrollTop + body.clientHeight >= body.scrollHeight - 60
  const results = new Map(a.chat.filter(c => c.role === 'tool_result').map(c => [c.tid, c]))
  const toggle = id => ev => { if (ev.target.open) els.openTools.add(id); else els.openTools.delete(id); els.chatSig = '' }
  const toolRow = c => {
    const r = results.get(c.tid)
    const [ic, label] = toolLabel(c)
    const full = c.name === 'shell' ? String(c.input?.command || '') : ''
    return h('details', { class: 'tool t-' + (!r ? 'run' : r.ok ? 'ok' : 'bad'), open: els.openTools.has(c.tid), ontoggle: toggle(c.tid) },
      h('summary', {}, icon(ic), h('span', { class: 'tl' }, label), h('span', { class: 'ts' }, !r ? 'running…' : r.ok ? 'done' : 'failed')),
      full.includes('\n') || full.length > 90 ? h('pre', {}, full) : null,
      r && r.output && r.output !== 'screenshot' ? h('pre', {}, r.output) : null)
  }
  // Steps between two messages fold into one "Worked" card; the step still running shows on its own line.
  const out = []
  let steps = []
  const flush = () => {
    const running = steps.length && !results.has(steps.at(-1).tid) ? steps.pop() : null
    if (steps.length) {
      const id = 'g' + steps[0].tid
      out.push(h('details', { class: 'steps', open: els.openTools.has(id), ontoggle: toggle(id) },
        h('summary', {},
          h('div', { class: 'top' }, h('span', { class: 'ok' }, icon('check')), `Worked · ${steps.length} step${steps.length === 1 ? '' : 's'}`, h('span', { class: 'spacer' }), h('span', { class: 'chev' }, '▾')),
          h('div', { class: 'chips' }, ...[...new Set(steps.map(stepChip))].slice(0, 6).map(c => h('span', {}, c)))),
        h('div', { class: 'list' }, ...steps.map(toolRow))))
    }
    if (running) out.push(h('div', { class: 'running' }, h('span', { class: 'spin' }), h('span', {}, toolLabel(running)[1].replace(/^Ran /, 'Running '))))
    steps = []
  }
  for (const c of a.chat) {
    if (c.role === 'tool') { steps.push(c); continue }
    if (c.role === 'tool_result') continue
    flush()
    if (c.role === 'user') out.push(h('div', { class: 'msg me' }, c.text))
    else if (c.role === 'assistant') out.push(h('div', { class: 'msg bot' }, c.text))
    else if (c.role === 'notice') out.push(h('div', { class: 'note' }, c.text))
    else if (c.role === 'error') out.push(h('div', { class: 'note err' }, c.text))
  }
  flush()
  if (a.draft?.text) out.push(h('div', { class: 'msg bot live' }, a.draft.text))
  else if (a.thinking && !out.at(-1)?.classList.contains('running')) out.push(h('div', { class: 'msg bot typing', 'aria-label': 'Working' }, h('span'), h('span'), h('span')))
  out.forEach((node, i) => { if (i >= els.seen) node.classList.add('enter') })
  els.seen = out.length
  if (!out.length) out.push(welcome(a))
  body.replaceChildren(...out)
  if (atEnd || a.draft || els.forceEnd) body.scrollTop = body.scrollHeight
  els.forceEnd = false
}

// Desktop jobs: what runs and waits ("Up next"), then what finished ("Done").
function renderJobs(a) {
  const body = els.sideBody
  const tasks = [...a.tasks.values()].reverse()
  const sig = JSON.stringify(['jobs', a.connected, a.queue, tasks.map(t => [t.id, t.state, t.steps.length, t.steps.filter(x => !x.ok).length, t.summary])])
  if (sig === els.sideSig) return
  els.sideSig = sig
  const steps = t => h('details', { open: els.openSteps.has(t.id), ontoggle: ev => { if (ev.target.open) els.openSteps.add(t.id); else els.openSteps.delete(t.id) } },
    h('summary', {}, `${t.steps.length} step${t.steps.length === 1 ? '' : 's'}`),
    h('ol', {}, ...t.steps.map(s => h('li', { class: s.ok ? '' : 'bad' }, s.line))))
  const job = (t, tag, label) => h('div', { class: 'job' + (t.state === 'done' ? ' done' : '') },
    h('span', { class: 'tag ' + tag }, label),
    h('div', { class: 'title' }, t.title, t.summary ? h('div', { class: 'summary' }, t.summary) : null, t.steps.length ? steps(t) : null))
  const active = tasks.filter(t => t.state === 'active')
  const finished = tasks.filter(t => t.state !== 'active')
  const next = [...active.map(t => job(t, 'active', 'Running')),
    ...a.queue.map(q => h('div', { class: 'job' }, h('span', { class: 'tag queued' }, 'Queued'), h('div', { class: 'title' }, q.text),
      h('button', { class: 'btn ghost icon sm', type: 'button', 'aria-label': 'Remove from queue', title: 'Remove', onclick: () => a.post('/queue/remove', { qid: q.qid }) }, icon('x'))))]
  const items = []
  if (next.length) items.push(h('h4', {}, 'Up next'), ...next)
  if (finished.length) items.push(h('h4', {}, 'Done'), ...finished.map(t => job(t, t.state === 'done' ? 'done' : 'stopped', t.state === 'done' ? 'Done' : 'Stopped')))
  if (!items.length) items.push(h('div', { class: 'empty-note' }, a.connected ? 'Jobs on the desktop show here, like “open wikipedia.org and search for Shirdi”.' : 'Waiting for the agent to start…'))
  const keep = body.scrollTop
  body.replaceChildren(...items)
  body.scrollTop = keep
}

function renderActivity(a) {
  const body = els.sideBody
  const sig = JSON.stringify(['activity', a.log.length, a.log.at(-1)])
  if (sig === els.sideSig) return
  els.sideSig = sig
  const atEnd = body.scrollTop + body.clientHeight >= body.scrollHeight - 30
  body.replaceChildren(h('ul', { class: 'log' }, ...a.log.slice(-200).map(l => h('li', { class: l.cls || '' }, l.text))))
  if (!a.log.length) body.replaceChildren(h('div', { class: 'empty-note' }, 'Nothing yet.'))
  if (atEnd) body.scrollTop = body.scrollHeight
}

function update() {
  renderNav()
  if (view.name === 'agent') return updateAgent(), renderPip()
  $('mobileActions').replaceChildren()
  if (view.name === 'overview') {
    updateOverview()
    $('mobileTitle').textContent = 'All agents'
  } else {
    if (view.name === 'onboard') updateOnboard()
    if (view.name === 'connections') updateConnections()
    $('mobileTitle').textContent = view.name === 'connections' ? 'Connections' : 'Drop'
  }
  $('mobilePill').replaceChildren()
  renderPip()
}

// ---------------------------------------------------------------- live screens

// One fetch per frame per agent; the blob URL feeds the page, its tile and PiP.
// The open agent refreshes about once a second, the overview every few seconds.
const shotBusy = new Set()
async function refreshScreens() {
  for (const a of agents.values()) {
    if (!a.connected || shotBusy.has(a.id)) continue
    const focus = (view.name === 'agent' && view.id === a.id) || pip?.agent === a
    const every = focus ? 0.8 : view.name === 'overview' ? 3 : 6
    if (!every || (document.hidden && !focus) || (document.hidden && !pip)) continue
    if (nowSec() - (a.shotAt || 0) < every) continue
    shotBusy.add(a.id)
    a.shotAt = nowSec()
    // Change-gated: the agent answers 204 when the desktop looks the same as the frame we hold.
    fetch(a.url('/screen.jpg', '&t=' + Date.now() + (a.screen && a.frame ? '&have=' + a.frame : '')))
      .then(r => {
        if (r.status !== 200) return null
        a.frame = r.headers.get('X-Frame')
        return r.blob()
      })
      .then(blob => {
        if (!blob || a.closed) return
        const old = a.screen
        a.screen = URL.createObjectURL(blob)
        if (pip?.agent === a) { if (pip.img) pip.img.src = a.screen; drawPipCanvas() }
        update()
        if (old) setTimeout(() => URL.revokeObjectURL(old), 2000)
      })
      .catch(() => {})
      .finally(() => shotBusy.delete(a.id))
  }
}
setInterval(refreshScreens, 250)

// ---------------------------------------------------------------- picture-in-picture

let pip = null // {agent, win, img, cap, chip, talk} for a PiP window, or {agent, canvas, ctx, video} for video PiP

const PIP_CSS = `
  body { margin: 0; background: #0f1115; color: #e8eaef; font: 13px/1.4 system-ui, sans-serif; display: flex; flex-direction: column; height: 100vh; }
  .scr { position: relative; flex: 1; min-height: 0; background: #000; }
  .scr img { width: 100%; height: 100%; object-fit: contain; display: block; }
  .cap { position: absolute; left: 8px; right: 8px; bottom: 8px; max-width: max-content; background: rgba(12,14,18,.8); padding: 6px 10px; border-radius: 8px; }
  .cap b { display: block; }
  .cap:empty { display: none; }
  .bar { display: flex; gap: 6px; padding: 8px; align-items: center; }
  .chip { font-size: 12px; font-weight: 600; padding: 3px 10px; border-radius: 999px; background: #1f2a45; color: #9cbcff; margin-right: auto; }
  button { padding: 7px 12px; border-radius: 8px; border: 1px solid #2a2f39; background: #1d2128; color: #e8eaef; font: inherit; cursor: pointer; touch-action: none; user-select: none; }
  button.on { background: #e5322d; border-color: #e5322d; }`

async function openPip(agent) {
  if (pip) { const same = pip.agent === agent; closePip(); if (same) return update() }
  if ('documentPictureInPicture' in window) {
    const win = await documentPictureInPicture.requestWindow({ width: 560, height: 380 })
    const doc = win.document
    doc.head.append(Object.assign(doc.createElement('style'), { textContent: PIP_CSS }))
    const make = (tag, cls, text) => Object.assign(doc.createElement(tag), cls ? { className: cls } : {}, text ? { textContent: text } : {})
    const img = make('img')
    const cap = make('div', 'cap')
    const chip = make('span', 'chip')
    const talk = make('button', '', voiceState().text)
    const stop = make('button', '', 'Stop')
    stop.onclick = () => stopTask(agent)
    talk.onclick = () => {
      const k = voiceState().key
      if (k === 'speaking') stopSpeaking()
      else if (k === 'wait') { voice.unlocked = true; listenStart() }
      else setListening(k === 'off')
      voiceUi()
    }
    const scr = make('div', 'scr')
    scr.append(img, cap)
    const bar = make('div', 'bar')
    bar.append(chip, ...(MIC || Recognition ? [talk] : []), stop)
    doc.body.append(scr, bar)
    pip = { agent, win, img, cap, chip, talk }
    if (agent.screen) img.src = agent.screen
    win.addEventListener('pagehide', () => { if (pip?.win === win) { pip = null; update() } })
  } else if (document.pictureInPictureEnabled) {
    // Safari and others: a video made from a canvas with the screen and the caption drawn in.
    const canvas = h('canvas', { width: 960, height: 540 })
    const video = $('pipVideo')
    video.srcObject = canvas.captureStream(4)
    pip = { agent, canvas, ctx: canvas.getContext('2d'), video }
    drawPipCanvas()
    await video.play()
    await video.requestPictureInPicture()
    video.addEventListener('leavepictureinpicture', () => { pip = null; update() }, { once: true })
  } else {
    return toast('This browser has no picture-in-picture. Use Chrome, Edge or Safari.', true)
  }
  update()
  voiceUi()
}

function closePip() {
  if (!pip) return
  const p = pip
  pip = null
  if (p.win) p.win.close()
  else if (document.pictureInPictureElement) document.exitPictureInPicture()
}

function renderPip() {
  if (!pip) return
  const a = pip.agent
  if (pip.win) {
    pip.chip.textContent = `${a.recording ? '● REC · ' : ''}${a.name} · ${a.status().text}`
    const cap = a.caption()
    pip.cap.replaceChildren()
    if (cap) pip.cap.append(Object.assign(pip.win.document.createElement('b'), { textContent: cap.task }), cap.step)
  } else {
    drawPipCanvas()
  }
}

function drawPipCanvas() {
  if (!pip?.ctx) return
  const { ctx, canvas, agent } = pip
  ctx.fillStyle = '#000'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  const img = view.id === agent.id ? els.big?.img : null
  if (img?.complete && img.naturalWidth) ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
  const cap = agent.caption()
  const lines = [`${agent.recording ? '● REC · ' : ''}${agent.name} · ${agent.status().text}`, ...(cap ? [cap.task.slice(0, 70), cap.step.slice(0, 80)] : [])]
  ctx.font = '22px system-ui, sans-serif'
  const w = Math.max(...lines.map(l => ctx.measureText(l).width)) + 24
  const hgt = lines.length * 28 + 14
  ctx.fillStyle = 'rgba(0,0,0,.72)'
  ctx.fillRect(12, canvas.height - hgt - 12, w, hgt)
  ctx.fillStyle = '#fff'
  lines.forEach((l, i) => ctx.fillText(l, 24, canvas.height - hgt + 16 + i * 28))
}

// ---------------------------------------------------------------- connections

// What agents can be given from the PillDrops vault. env lists the vault names that count as the
// connection; fields are what a new one is saved as; test checks a pasted key before it is saved;
// check names the key PillDrops can try with its provider once it is stored.
const CONNECTORS = [
  { id: 'claude', name: 'Claude', who: 'Anthropic', logo: 'AI', tone: 'peach', env: ['ANTHROPIC_API_KEY'], what: 'Your agents think with it. Needed.',
    get: ['Open the Anthropic console', 'https://console.anthropic.com/settings/keys'], fields: [['ANTHROPIC_API_KEY', 'sk-ant-…']], test: testAnthropic, check: 'ANTHROPIC_API_KEY' },
  { id: 'github', name: 'GitHub', who: 'GitHub', logo: 'GH', tone: 'ink', env: ['GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_PERSONAL_ACCESS_TOKEN', 'GIT_TOKEN'], what: 'Clone your repositories, push and open pull requests as you.',
    get: ['Create a token on GitHub', 'https://github.com/settings/tokens/new?scopes=repo,workflow&description=Drop%20agent'], fields: [['GITHUB_TOKEN', 'ghp_… or github_pat_…']], test: testGitHub },
  { id: 'openai', name: 'OpenAI', who: 'OpenAI', logo: 'OA', tone: 'green', env: ['OPENAI_API_KEY'], what: 'For scripts and tools that use OpenAI.',
    get: ['Open your OpenAI keys', 'https://platform.openai.com/api-keys'], fields: [['OPENAI_API_KEY', 'sk-…']], check: 'OPENAI_API_KEY' },
  { id: 'openrouter', name: 'OpenRouter', who: 'OpenRouter', logo: 'OR', tone: 'violet', env: ['OPENROUTER_API_KEY'], what: 'Other models for the desktop agent.',
    get: ['Open your OpenRouter keys', 'https://openrouter.ai/keys'], fields: [['OPENROUTER_API_KEY', 'sk-or-…']] },
  { id: 'slack', name: 'Slack webhook', who: 'Slack', logo: 'SL', tone: 'sand', env: ['SLACK_WEBHOOK_URL'], what: 'Let it post results to a channel.',
    get: ['How to make a webhook', 'https://api.slack.com/messaging/webhooks'], fields: [['SLACK_WEBHOOK_URL', 'https://hooks.slack.com/services/…']] },
  { id: 'vercel', name: 'Vercel', who: 'Vercel', logo: '▲', tone: 'ink', env: ['VERCEL_TOKEN'], what: 'Deploy sites from its sandbox.',
    get: ['Create a Vercel token', 'https://vercel.com/account/tokens'], fields: [['VERCEL_TOKEN', 'Vercel token']] },
  { id: 'aws', name: 'AWS', who: 'AWS', logo: 'AW', tone: 'peach', env: ['AWS_ACCESS_KEY_ID'], what: 'Use the AWS CLI and SDKs.',
    get: ['Create an access key', 'https://console.aws.amazon.com/iam/home#/security_credentials'], fields: [['AWS_ACCESS_KEY_ID', 'AKIA…'], ['AWS_SECRET_ACCESS_KEY', 'Secret access key']] },
]
const [CLAUDE, GITHUB] = CONNECTORS
const vault = { names: new Set(), loaded: false }
const health = {} // connector id -> { ok, text }: from a key check, a test, or what an agent reported

async function loadVault() {
  const d = await api('/v1/secrets')
  vault.names = new Set((Array.isArray(d) ? d : d.secrets || []).map(s => s.name))
  vault.loaded = true
  changed()
  return vault
}
const isConnected = c => c.env.some(n => vault.names.has(n))
const claudeReady = () => isConnected(CLAUDE) && health.claude?.ok !== false
// Chosen on this device, or else read from the vault (another device, or after signing in again).
const onTrial = () => usesDrop() && (settings.ai ? settings.ai === 'trial' : vault.names.has('DROP_AI_TOKEN') && !vault.names.has('ANTHROPIC_API_KEY'))
const aiReady = () => (onTrial() ? vault.names.has('DROP_AI_TOKEN') && aiCredit.state !== 'used_up' : claudeReady())
const needsYou = () => !LOCAL && vault.loaded && !aiReady()

// Drop's free AI credit: Claude Haiku through Drop's service, for trying it out. Its token sits in the
// vault as DROP_AI_TOKEN; the agent uses it when it has no Anthropic key of its own (ai-env.sh).
const aiCredit = { state: null, percent: null } // state: none | active | used_up, from GET /v1/trial
async function loadAiCredit() {
  if (LOCAL || !settings.key || !onTrial() || !usesDrop()) return
  try {
    const t = await dropApi('/v1/trial', { headers: trialHeaders() })
    Object.assign(aiCredit, { state: t.state, percent: Math.round(t.percent_left) })
  } catch { return }
  if (aiCredit.state === 'used_up') creditUsedUp()
  else if (aiCredit.percent <= 20 && !settings.aiWarned) {
    settings.aiWarned = true
    saveSettings()
    track('ai_credit_80')
    toast(`Your free AI credit is ${100 - aiCredit.percent}% used. Add your own AI key in Connections to keep going after it runs out.`)
  }
  changed()
}
setInterval(loadAiCredit, 60000)

// The machine side: the PillDrops plan and balance that pay for the agents' computers (GET /v1/billing).
// Out of credit, creates and wakes answer 402, and a running agent is stopped; plan caps answer 400 plan_limit.
const machine = { out: false, plan: '', balance: null, caps: null, pricing: null, free: false, checked: 0, seq: 0 }
// Free plans get one running agent at a time, at most 2 vCPU and 4 GB, whatever the server would allow.
const FREE_CAPS = { max_vcpu: 2, max_mem_mb: 4 * 1024 }
function loadMachine() {
  if (LOCAL || !settings.key) return Promise.resolve()
  if (Date.now() - machine.checked < 5000) return machine.loading || Promise.resolve()
  machine.checked = Date.now()
  return (machine.loading = checkMachine(++machine.seq))
}
async function checkMachine(seq) {
  try {
    const b = await api('/v1/billing')
    if (!b.enabled || seq !== machine.seq) return // a newer check answers instead
    const wasOut = machine.out
    Object.assign(machine, { out: !!b.out_of_credits, plan: b.plan?.name || '', balance: b.balance, pricing: b.pricing, caps: (b.plans || []).find(p => p.id === b.plan?.id) || null,
      free: b.plan?.id === 'free' || b.plan?.price_monthly === 0 })
    if (machine.out && !wasOut) track('task_failed', { reason: 'machine_credit' })
    changed()
  } catch { /* no billing on this server (self-hosted) */ }
}
setInterval(loadMachine, 60000)
const billingUrl = () => apiBase() + '/dashboard/#/billing'
// The next step for a machine refusal, as a card's text and buttons: out of credit, or a plan too small.
function machineCard(kind, dismiss) {
  const go = h('a', { class: 'btn sm ink', href: billingUrl(), target: '_blank', rel: 'noopener', onclick: () => track('upgrade_clicked') }, kind === 'plan' ? 'Upgrade' : 'Add credit')
  const later = dismiss ? h('button', { class: 'btn sm ghost', type: 'button', onclick: dismiss }, 'Not now') : null
  return (kind === 'plan'
    ? [h('div', { class: 'grow' }, h('b', {}, 'Your plan doesn’t allow this agent size. '), `A Drop agent needs at least 2 vCPU, 4 GB of memory and 10 GB of disk${machine.plan ? `; your ${machine.plan} plan allows less` : ''}.`), go, later]
    : [h('div', { class: 'grow' }, h('b', {}, 'Your machine credit is used up. '), 'Add credit to keep your agent running. Your files stay.'), go, later]).filter(Boolean)
}
function creditUsedUp() {
  aiCredit.state = 'used_up'
  aiCredit.percent = 0
  if (!settings.aiUsedUp) { settings.aiUsedUp = true; saveSettings(); track('ai_credit_used_up') }
  changed()
}
async function getTrial() {
  if (!usesDrop()) throw Object.assign(new Error('Free AI credit needs a PillDrops account.'), { trial: true })
  if (vault.names.has('DROP_AI_TOKEN')) return loadAiCredit() // asking again would replace the token running agents use
  let t
  try {
    t = await dropApi('/v1/trial', { method: 'POST', headers: trialHeaders() })
  } catch (e) {
    track('trial_refused', { reason: e.code || (e instanceof TypeError ? 'unreachable' : 'error') })
    throw Object.assign(e, { trial: true })
  }
  await api('/v1/secrets', { method: 'POST', body: JSON.stringify({ name: 'DROP_AI_TOKEN', value: t.token, secret: true }) })
  track('trial_granted')
  Object.assign(aiCredit, { state: 'active', percent: Math.round(t.percent_left ?? 100) })
  Object.assign(settings, { aiWarned: false, aiUsedUp: false })
  await loadVault()
}
// What to show when free AI credit can't be had: a sentence, and a link when there is something to do.
const TRIAL_REFUSED = {
  under_review: 'Your account is being reviewed: free AI credit will be available soon. Meanwhile add your own AI key.',
  not_eligible: 'Free AI credit isn’t available for this account. Add your own AI key.',
  personal_only: 'Free AI credit is for personal accounts. Switch to your personal account or add your own AI key.',
}
function trialError(e, retry) {
  // Rare: a new account the server hasn't settled yet. Asking again a minute later usually works.
  if (e.code === 'verify_email') return ['Free AI credit isn’t ready for this account yet. Try again in a minute, or add your own AI key. ', h('button', { class: 'btn sm', type: 'button', onclick: retry }, 'Try again')]
  if (TRIAL_REFUSED[e.code]) return [TRIAL_REFUSED[e.code]]
  if (e instanceof TypeError) return ['Free AI credit isn’t available right now. Use your own key, or try again later.']
  return [e.message]
}
// The user's own Claude key, after the free AI credit or instead of it. With an agent it also switches
// that agent over at once, so the conversation carries on.
async function addOwnKey(agent) {
  let value = ''
  const trial = onTrial()
  if (!await openConnect(CLAUDE, v => { value = v[0] })) return
  settings.ai = 'own'
  saveSettings()
  track('own_key_added', { provider: 'claude', after_trial: trial })
  // Switch the agents running now; ones that aren't connected keep the free AI credit until restarted.
  let switched = 0
  let left = 0
  for (const a of agent ? [agent] : [...agents.values()]) {
    const r = a.connected && value ? await a.post('/ai/key', { anthropic_key: value }).catch(() => null) : null
    if (r?.ok) switched++
    else left++
    if (a === agent) a.keySwitched = !!r?.ok
  }
  if (left) toast(`Saved. ${left === 1 && agent ? 'This agent' : left + ' agent' + (left === 1 ? '' : 's')} still ${left === 1 ? 'uses' : 'use'} the free AI credit: start a new agent to use your key.`, true)
  else if (switched && !agent) toast(`Your key is in. ${switched} agent${switched === 1 ? '' : 's'} switched to it.`)
  changed()
}

// PillDrops tries a stored key with its provider; the value never comes back to this page.
async function checkStored(c) {
  if (!c.check || !vault.names.has(c.check)) return
  try {
    const r = await api(`/v1/secrets/${c.check}/check`)
    if (r.checked) health[c.id] = r.connected ? { ok: true, text: `Works · ${r.models} models available` } : { ok: false, text: shortError(r.error) }
  } catch { /* this server has no key check */ }
  changed()
}
const shortError = text => String(text || 'rejected').replace(/^.*?\(HTTP (\d+)\):\s*/, 'HTTP $1: ').slice(0, 160)

// An agent reporting that the model key failed marks Claude as not working until a key is saved.
function noteKeyProblem(message) {
  if (/trial_exhausted|free AI credit is used up/i.test(message || '')) return creditUsedUp()
  if (onTrial() || !/x-api-key|authentication_error|invalid api key|missing_key|\b401\b/i.test(message || '')) return
  health.claude = { ok: false, text: shortError(message) }
  changed()
}

async function testAnthropic([key]) {
  const r = await fetch((DEMO ? dropBase() + '/anthropic' : 'https://api.anthropic.com') + '/v1/models?limit=100', {
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' },
  })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(j.error?.message || `it answered ${r.status}`)
  return (j.data || []).some(m => /sonnet-5-5/.test(m.id)) ? 'Anthropic accepted it, and it can use Claude Sonnet 5.5.' : 'Anthropic accepted it.'
}

async function testGitHub([token]) {
  if (DEMO) { settings.githubLogin = 'you'; saveSettings(); return 'Signed in as @you (demo).' }
  const r = await fetch('https://api.github.com/user', { headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json' } })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(j.message || `it answered ${r.status}`)
  settings.githubLogin = j.login
  saveSettings()
  return `Signed in as @${j.login}.`
}

const logo = c => h('div', { class: 'logo t-' + c.tone }, c.logo)

// Adds or replaces one connection: open the provider, paste, test, save sealed. Resolves true once saved.
// With no connector it adds any key by name.
function openConnect(c, onSaved) {
  return new Promise(resolve => {
    const custom = !c
    c = c || { id: 'custom', name: 'Any key', logo: '+', tone: 'sand', what: 'A name and a value, saved sealed. Agents get it as an environment variable.', fields: [] }
    const nameInput = custom ? h('input', { type: 'text', autocomplete: 'off', placeholder: 'NAME_LIKE_THIS', 'aria-label': 'Key name', spellcheck: false }) : null
    const inputs = (custom ? [['', 'Value']] : c.fields).map(([n, ph]) => h('input', { type: 'password', autocomplete: 'off', placeholder: ph, 'aria-label': n || 'Value', spellcheck: false }))
    const status = h('div', { class: 'conn-status', hidden: true })
    const save = h('button', { class: 'btn ink', type: 'submit' }, c.test ? 'Test and save' : 'Save to vault')
    let untested = false
    const show = (kind, text) => { status.hidden = false; status.className = 'conn-status ' + kind; status.textContent = text }
    const form = h('form', { onsubmit: async ev => {
      ev.preventDefault()
      const values = inputs.map(i => i.value.trim())
      const name = custom ? nameInput.value.trim().toUpperCase() : null
      if (custom && !/^[A-Z_][A-Z0-9_]*$/.test(name)) return show('err', 'Use a name like MY_API_KEY: letters, numbers and _.')
      if (values.some(v => !v)) return show('err', 'Paste the key first.')
      save.disabled = true
      let note = 'Saved.'
      if (c.test && !untested) {
        show('wait', `Checking with ${c.who}…`)
        try {
          note = await c.test(values)
        } catch (e) {
          save.disabled = false
          if (e instanceof TypeError) {
            untested = true
            save.textContent = 'Save without testing'
            return show('err', `Could not reach ${c.who} from this browser to test it.`)
          }
          return show('err', `${c.who} said no: ${e.message}`)
        }
      }
      try {
        for (const [i, input] of inputs.entries()) {
          await api('/v1/secrets', { method: 'POST', body: JSON.stringify({ name: custom ? name : c.fields[i][0], value: input.value.trim(), secret: true }) })
        }
      } catch (e) {
        save.disabled = false
        return show('err', 'Could not save it: ' + e.message)
      }
      onSaved?.(inputs.map(i => i.value.trim()))
      for (const input of inputs) input.value = ''
      if (!custom) health[c.id] = { ok: true, text: note === 'Saved.' ? 'Saved' : note }
      track('connector_connected', { name: c.id })
      await loadVault().catch(() => {})
      show('ok', `${note} Saved sealed in your vault.`)
      setTimeout(() => d.close('saved'), 1100)
    } },
      c.get ? h('div', { class: 'conn-step' }, h('span', { class: 'n' }, '1'), h('span', { class: 'grow' }, c.get[0]), h('a', { class: 'btn sm', href: c.get[1], target: '_blank', rel: 'noopener' }, 'Open ↗')) : null,
      h('div', { class: 'conn-step top' }, h('span', { class: 'n' }, c.get ? '2' : '1'),
        h('div', { class: 'grow' }, h('div', { class: 'small', style: 'margin-bottom: 8px' }, custom ? 'Name and value' : 'Paste it here'), nameInput, ...inputs, status)),
      h('div', { class: 'actions' }, h('span', { class: 'small muted grow' }, '🔒 Saved sealed. It can’t be read back; agents get it by name.'), save))
    const subscription = c.id === 'claude' ? h('div', { class: 'conn-sub', hidden: true },
      h('b', {}, 'Claude Pro or Max'), h('p', {}, 'A subscription login only works inside Claude Code: Anthropic doesn’t allow it in other apps. Use an API key here; you pay only for what your agents use.')) : null
    const tab = (label, on) => h('button', { type: 'button', class: on ? 'on' : '', onclick: ev => {
      for (const b of ev.target.parentElement.children) b.classList.toggle('on', b === ev.target)
      form.hidden = label !== 'API key'
      subscription.hidden = label === 'API key'
    } }, label)
    const d = h('dialog', { class: 'conn' },
      h('div', { class: 'conn-head' }, logo(c), h('div', { class: 'grow' }, h('h2', {}, custom ? 'Add any key' : (isConnected(c) ? 'Replace ' : 'Connect ') + c.name), h('div', { class: 'small muted' }, c.what)),
        h('button', { class: 'btn ghost icon', type: 'button', 'aria-label': 'Close', onclick: () => d.close() }, icon('x'))),
      subscription ? h('div', { class: 'seg' }, tab('API key', true), tab('Subscription', false)) : null,
      form, subscription)
    d.addEventListener('close', () => { resolve(d.returnValue === 'saved'); d.remove() })
    document.body.append(d)
    d.showModal()
    ;(nameInput || inputs[0]).focus()
  })
}

function connectionsView() {
  els.connBody = h('div', { class: 'conn-body' }, h('div', { class: 'spinner dark' }))
  loadVault().then(() => { for (const c of CONNECTORS) checkStored(c) }).catch(e => toast('Could not read your vault: ' + e.message, true))
  loadAiCredit()
  loadMachine()
  return h('div', { class: 'page conn-page' },
    h('div', { class: 'page-head' },
      h('div', { class: 'grow' }, h('h1', {}, 'Connections'), h('p', { class: 'muted', style: 'margin: 4px 0 0' }, 'What your agents can use. Saved sealed in your PillDrops vault: agents get them by name, and nobody can read them back.')),
      h('button', { class: 'btn', type: 'button', onclick: () => openConnect(null) }, icon('plus'), 'Add any key')),
    els.connBody)
}

function updateConnections() {
  const sig = JSON.stringify([vault.loaded, [...vault.names], health, settings.githubLogin, settings.ai, aiCredit, machine.out])
  if (sig === els.connSig || !vault.loaded) return
  els.connSig = sig
  const tag = c => health[c.id]?.ok === false ? h('span', { class: 'tag stopped' }, 'Not working') : isConnected(c) ? h('span', { class: 'tag done' }, 'Connected') : null
  const sub = c => health[c.id]?.ok === false ? health[c.id].text
    : c.id === 'github' && isConnected(c) && settings.githubLogin ? `Signed in as @${settings.githubLogin} · can clone, push and open pull requests`
    : health[c.id]?.ok ? health[c.id].text
    : isConnected(c) ? 'In your vault as ' + c.env.filter(n => vault.names.has(n)).join(', ')
    : c === CLAUDE && onTrial() ? 'For full use: your own key replaces the free AI credit.'
    : c.what
  const big = c => h('div', { class: 'conn-row card' }, logo(c),
    h('div', { class: 'grow' }, h('div', { class: 'row' }, h('b', {}, c.name), tag(c)), h('div', { class: 'small ' + (health[c.id]?.ok === false ? 'bad' : 'muted') }, sub(c))),
    c.check && isConnected(c) ? h('button', { class: 'btn sm', type: 'button', onclick: () => { delete health[c.id]; checkStored(c) } }, 'Test again') : null,
    h('button', { class: 'btn sm' + (isConnected(c) && health[c.id]?.ok !== false ? '' : ' ink'), type: 'button', onclick: () => openConnect(c) }, isConnected(c) ? 'Replace' : 'Connect'))
  const known = new Set(CONNECTORS.flatMap(c => [...c.env, ...c.fields.map(f => f[0])]))
  const others = [...vault.names].filter(n => !known.has(n) && !n.startsWith('DROP_AI_')).sort()
  els.connBody.replaceChildren(...[
    machine.out ? h('div', { class: 'alert calm' }, ...machineCard('machine')) : null,
    needsYou() ? h('div', { class: 'alert' }, h('div', { class: 'grow' }, h('b', {}, '1 thing needs you: '),
      onTrial() ? 'your free AI credit is used up. Add your own key to keep going.' : isConnected(CLAUDE) ? 'Anthropic rejected your Claude key, so agents can’t think.' : 'add a Claude key so agents can think.'),
    h('button', { class: 'btn sm ink', type: 'button', onclick: () => (onTrial() ? addOwnKey() : openConnect(CLAUDE)) }, 'Fix it')) : null,
    h('h4', {}, 'AI'),
    onTrial() ? h('div', { class: 'conn-row card wrap-sm' }, h('div', { class: 'logo t-peach' }, icon('wave')),
      h('div', { class: 'grow' }, h('div', { class: 'row' }, h('b', {}, 'Free AI credit'), h('span', { class: 'tag ' + (aiReady() ? 'done' : 'stopped') }, aiReady() ? 'In use' : 'Used up')),
        h('div', { class: 'small muted' }, `Claude Haiku · ${aiCredit.state === 'used_up' ? 'used up' : aiCredit.percent != null ? aiCredit.percent + '% left' : 'active'} · limited, for testing`)),
      h('button', { class: 'btn sm ink', type: 'button', onclick: () => addOwnKey() }, 'Use my own key')) : null,
    big(CLAUDE),
    h('h4', {}, 'Code'), big(GITHUB),
    h('h4', {}, 'More you can connect'),
    h('div', { class: 'conn-grid' }, ...CONNECTORS.slice(2).map(c => h('button', { class: 'conn-mini card', type: 'button', onclick: () => openConnect(c) },
      logo(c), h('div', { class: 'grow' }, h('b', {}, c.name), h('div', { class: 'small muted' }, c.what)), h('span', { class: 'go' + (isConnected(c) ? ' on' : '') }, isConnected(c) ? 'Connected' : 'Connect'))),
      h('button', { class: 'conn-mini card', type: 'button', onclick: () => openConnect(null) }, h('div', { class: 'logo t-sand' }, '+'), h('div', { class: 'grow' }, h('b', {}, 'Any other key'), h('div', { class: 'small muted' }, 'A name and a value')), h('span', { class: 'go' }, 'Add'))),
    others.length ? h('h4', {}, 'Also in your vault') : null,
    others.length ? h('div', { class: 'chips' }, ...others.map(n => h('span', {}, n))) : null,
    h('h4', {}, 'Not supported here'),
    h('div', { class: 'conn-row muted-row' }, h('div', { class: 'logo t-sand' }, '✳'),
      h('div', { class: 'grow' }, h('b', {}, 'Claude subscription (Pro or Max)'), h('div', { class: 'small muted' }, 'Anthropic only allows subscription logins inside Claude Code itself. Use an API key for agents.'))),
  ].filter(Boolean))
}

// ---------------------------------------------------------------- starting an agent

// Agent size: the user picks it within the plan's caps and pays for what runs. Drop needs at least
// 2 vCPU, 4 GB of memory and 10 GB of disk (an idle agent uses about 1 GB and 2 GB).
const GB = 1024
const SIZE_OPTIONS = { vcpu: [2, 4, 8], memory_mb: [4 * GB, 8 * GB, 16 * GB], storage_mb: [10 * GB, 15 * GB, 20 * GB] }
const CAP_KEYS = { vcpu: 'max_vcpu', memory_mb: 'max_mem_mb', storage_mb: 'max_storage_mb' }
// The options the plan allows, or null when it allows less than Drop needs. Unknown caps allow all.
function sizeChoices() {
  const c = machine.free ? { ...machine.caps, ...FREE_CAPS } : machine.caps || {}
  const out = {}
  for (const [k, list] of Object.entries(SIZE_OPTIONS)) {
    const max = c[CAP_KEYS[k]]
    out[k] = max ? list.filter(v => v <= max) : list.slice()
    if (k === 'storage_mb' && max > list.at(-1)) out[k].push(max) // a larger disk the plan offers
    if (!out[k].length) return null
  }
  return out
}
// Largest option at or under v, else the smallest.
const fit = (v, list) => [...list].reverse().find(x => x <= v) ?? list[0]
function defaultSize(ch) {
  const vcpu = fit(4, ch.vcpu)
  return { vcpu, memory_mb: fit(vcpu === 2 ? 4 * GB : 8 * GB, ch.memory_mb), storage_mb: fit(15 * GB, ch.storage_mb) }
}
function currentSize(ch) {
  const want = settings.size || defaultSize(ch)
  return { vcpu: fit(want.vcpu, ch.vcpu), memory_mb: fit(want.memory_mb, ch.memory_mb), storage_mb: fit(want.storage_mb, ch.storage_mb) }
}

// Rates: the server's when it says (GET /v1/pricing, else /v1/billing's per-second card), else PillDrops' published card.
const rates = { vcpu_hour: 0.0504, gb_hour: 0.0162, storage_gb_month: 0.15, estimate: true }
async function loadRates() {
  if (!rates.estimate || LOCAL || !settings.key) return
  try {
    const p = await api('/v1/pricing')
    if (p?.vcpu_hour) return Object.assign(rates, { vcpu_hour: p.vcpu_hour, gb_hour: p.gb_hour, storage_gb_month: p.storage_gb_month, estimate: false })
  } catch { /* not on this server */ }
  const b = machine.pricing
  if (b?.vcpu_sec) Object.assign(rates, { vcpu_hour: b.vcpu_sec * 3600, gb_hour: b.gb_sec * 3600, storage_gb_month: b.storage_gb_month, estimate: false })
}
const perHour = z => z.vcpu * rates.vcpu_hour + z.memory_mb / GB * rates.gb_hour
const sizeLabel = z => `${z.vcpu} vCPU · ${z.memory_mb / GB} GB · ${z.storage_mb / GB} GB · ~$${perHour(z).toFixed(2)}/h`
const estimateText = z => `~$${perHour(z).toFixed(2)} per hour while running · disk ~$${(z.storage_mb / GB * rates.storage_gb_month).toFixed(2)}/month while it exists${rates.estimate ? ' (estimate)' : ''}`

// The size picker: vCPU, memory and disk within the plan, with what it costs. Collapsed, one line with Change.
function sizePicker(collapsed) {
  const box = h('div', { class: 'size-pick' })
  let open = !collapsed
  const draw = () => {
    const ch = sizeChoices()
    if (!ch) return box.replaceChildren(h('div', { class: 'alert calm' }, ...machineCard('plan')))
    const size = currentSize(ch)
    if (!open) {
      return box.replaceChildren(h('div', { class: 'size-line small' }, 'Agent size: ', h('b', {}, sizeLabel(size)), ' · ',
        h('a', { href: '#', onclick: ev => { ev.preventDefault(); open = true; draw() } }, 'Change')))
    }
    const row = (label, key, name) => h('div', { class: 'size-row' }, h('span', { class: 'small muted' }, label),
      h('div', { class: 'seg', role: 'radiogroup', 'aria-label': label }, ...ch[key].map(v => h('button', {
        type: 'button', role: 'radio', 'aria-checked': String(v === size[key]), class: v === size[key] ? 'on' : '',
        onclick: () => { settings.size = { ...size, [key]: v }; saveSettings(); draw() },
      }, name(v)))))
    box.replaceChildren(...[
      machine.free ? h('div', { class: 'small muted' }, 'Free plans run one agent at a time, up to 2 vCPU and 4 GB. ',
        h('a', { href: billingUrl(), target: '_blank', rel: 'noopener', onclick: () => track('upgrade_clicked') }, 'Upgrade for bigger agents')) : null,
      row('vCPU', 'vcpu', String),
      row('Memory', 'memory_mb', v => v / GB + ' GB' + (v === 4 * GB ? ' · recommended' : '')),
      row('Disk', 'storage_mb', v => v / GB + ' GB'),
      h('div', { class: 'small muted size-est' }, estimateText(size))].filter(Boolean))
  }
  box.redraw = draw
  draw()
  loadMachine().then(loadRates).then(draw)
  return box
}

async function createAgent(attach) {
  const create = size => api('/v1/sandboxes', {
    method: 'POST',
    body: JSON.stringify({
      template: 'desktop', name: 'drop', ...size, timeout: 7200, port: PANEL_PORT,
      setup: [`git clone --depth 1 ${REPO} pd-repo`], start: 'cd pd-repo && bash start.sh', secret_refs: attach,
    }),
  })
  await loadMachine()
  let ch = sizeChoices()
  if (!ch) { track('plan_limit_hit'); throw Object.assign(new Error('plan too small'), { kind: 'plan' }) }
  let size = currentSize(ch)
  let sb
  for (let tries = 0; !sb; tries++) {
    try {
      sb = await create(size)
      track('agent_create', { vcpu: size.vcpu })
    } catch (e) {
      if (e.status === 402) { machine.out = true; changed(); throw Object.assign(e, { kind: 'machine' }) }
      if (e.status === 503 && ['capacity_full', 'fleet_unavailable', undefined].includes(e.code)) throw Object.assign(e, { kind: 'capacity' })
      if (e.status === 429) throw Object.assign(e, { message: 'Your plan runs a limited number of agents at once. Stop one, then start another.' })
      if (e.code !== 'plan_limit') throw e
      track('plan_limit_hit')
      // The caps changed, or were unknown: read them again and fit the size to them, once. With no caps
      // to read, try Drop's smallest agent.
      machine.checked = 0
      await loadMachine()
      ch = sizeChoices()
      const smaller = !ch ? null : machine.caps ? currentSize(ch) : { vcpu: 2, memory_mb: 4 * GB, storage_mb: 10 * GB }
      if (tries || !smaller || JSON.stringify(smaller) === JSON.stringify(size)) throw Object.assign(e, { kind: 'plan' })
      size = smaller
    }
  }
  if (!agents.has(sb.id)) agents.set(sb.id, new Agent({ ...sb, template: 'desktop', public_port: PANEL_PORT, created_at: new Date().toISOString() }))
  changed()
  return agents.get(sb.id)
}
// A start that failed: the machine card for credit or plan refusals, else the error.
const startError = e => (e.kind ? machineCard(e.kind) : ['Could not start an agent: ' + e.message])

// Agents using a machine now: paused and gone ones don't count against a free plan's one agent.
const runningAgents = () => [...agents.values()].filter(a => !a.gone && !a.paused && !['paused', 'stopped', 'terminated'].includes(a.info.state))

// Pausing keeps the agent's files and frees its machine; it stays in the list as Paused.
async function stopAgent(a, reason) {
  await api(`/v1/sandboxes/${a.id}/pause`, { method: 'POST' })
  track('agent_paused', { reason })
  a.close()
  Object.assign(a, { paused: true, connected: false, closed: false })
  a.info.state = 'paused'
  changed()
}
async function resumeAgent(a) {
  const other = machine.free && runningAgents().find(x => x !== a)
  try {
    if (other) await stopAgent(other, 'free_limit')
    await api(`/v1/sandboxes/${a.id}/resume`, { method: 'POST' })
    track('agent_resumed')
  } catch (e) {
    if (e.status === 402) { machine.out = true; return changed() }
    if (e.status === 503) return toast('All machines are busy right now. Try again in a minute.', true)
    return toast(`Could not resume ${a.name}: ${e.message}`, true)
  }
  Object.assign(a, { paused: false, resuming: true })
  a.info.state = 'running'
  a.connect()
  changed()
}

// Starts an agent, waiting in line when every machine is busy: retried automatically with backoff
// (10 s, growing to 60 s, with jitter) until it starts, fails another way, or the user cancels.
// Resolves the agent, or null when cancelled.
async function startAgent(attach, onWait) {
  try {
    return await createAgent(attach)
  } catch (e) {
    if (e.kind !== 'capacity') throw e
  }
  track('capacity_wait_started', { plan: machine.free ? 'free' : 'paid' })
  onWait?.()
  return new Promise((resolve, reject) => {
    const since = Date.now()
    let tries = 0
    let next = 0
    let timer = null
    const clock = h('div', { class: 'small muted' })
    const done = (outcome, fn) => {
      clearTimeout(timer)
      clearInterval(tick)
      overlay.remove()
      track('capacity_wait_ended', { secs: Math.round((Date.now() - since) / 1000), outcome })
      fn()
    }
    const overlay = h('div', { class: 'wait-full', role: 'status', 'aria-live': 'polite' }, h('div', { class: 'wait-card card' },
      h('div', { class: 'spinner dark' }),
      h('h2', {}, machine.free ? 'All free machines are busy' : 'All machines are busy'),
      h('p', { class: 'muted' }, 'You’re in line: we’ll start your agent automatically.'),
      clock,
      h('div', { class: 'row center' },
        h('button', { class: 'btn', type: 'button', onclick: () => done('cancelled', () => resolve(null)) }, 'Cancel'),
        machine.free ? h('a', { class: 'btn ink', href: billingUrl(), target: '_blank', rel: 'noopener', onclick: () => track('upgrade_clicked') }, 'Upgrade for a reserved machine') : null)))
    const mmss = ms => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`
    const tick = setInterval(() => { clock.textContent = `Waiting ${mmss(Date.now() - since)} · next try in ${Math.max(0, Math.ceil((next - Date.now()) / 1000))} s` }, 500)
    const attempt = async () => {
      try {
        const a = await createAgent(attach)
        done('started', () => resolve(a))
      } catch (e) {
        if (e.kind !== 'capacity') return done('failed', () => reject(e))
        schedule()
      }
    }
    const schedule = () => {
      const delay = Math.min(60, 10 * 1.5 ** tries++) * (0.8 + Math.random() * 0.4) * 1000
      next = Date.now() + delay
      timer = setTimeout(attempt, delay)
    }
    document.body.append(overlay)
    schedule()
  })
}

// Free plans run one agent at a time: offer to stop (pause) the running one, or keep using it.
function freeLimitRow(onStopped) {
  const busy = runningAgents()
  if (!machine.free || !busy.length) return null
  track('plan_limit_hit')
  const a = busy[0]
  const stop = h('button', { class: 'btn sm ink', type: 'button', onclick: async () => {
    stop.disabled = true
    try {
      await stopAgent(a, 'free_limit')
      onStopped()
    } catch (e) {
      stop.disabled = false
      toast(`Could not stop ${a.name}: ${e.message}`, true)
    }
  } }, `Stop ${a.name} and start a new one`)
  return h('div', { class: 'alert calm stack' }, h('div', { class: 'grow' }, h('b', {}, 'Free plans run one agent at a time. '), `${a.name} is running; stopping it keeps its files.`),
    stop, h('a', { class: 'btn sm ghost', href: '#agent=' + a.id, onclick: () => document.querySelector('dialog.conn[open]')?.close() }, `Keep using ${a.name}`))
}

// The keys a new agent gets: Claude, GitHub when connected, and the other vault keys picked.
function attachList(picked) {
  const ai = onTrial() ? ['DROP_AI_TOKEN', 'DROP_AI_BASE_URL'] : CLAUDE.env
  return [...ai, ...GITHUB.env].filter(n => vault.names.has(n)).concat(picked)
}

// One checklist row: a mark, a title, a line under it, and an action.
const checkRow = (mark, title, line, action, bad) => h('div', { class: 'check-row' },
  h('span', { class: 'mark m-' + mark }, mark === 'y' ? icon('check') : mark === 'x' ? '!' : ''),
  h('div', { class: 'grow' }, h('b', {}, title), h('div', { class: 'small ' + (bad ? 'bad' : 'muted') }, line)), action)

// The vault keys outside Claude and GitHub, as checkboxes remembered between agents.
function otherKeyPicks() {
  const names = [...vault.names].filter(n => !CLAUDE.env.includes(n) && !GITHUB.env.includes(n) && !n.startsWith('DROP_AI_')).sort()
  const boxes = new Map(names.map(n => [n, h('input', { type: 'checkbox', checked: !!settings.attach?.includes(n) })]))
  return {
    row: () => names.length ? checkRow('o', 'Other keys', 'Give only the ones this agent needs.', null)
      : null,
    chips: () => names.length ? h('div', { class: 'picks' }, ...names.map(n => h('label', { class: 'pick-chip' }, boxes.get(n), n))) : null,
    picked: () => names.filter(n => boxes.get(n).checked),
  }
}

function keyRows(redraw) {
  const fix = (c, label) => h('button', { class: 'btn sm ' + (c === CLAUDE ? 'ink' : ''), type: 'button', onclick: async () => { if (await openConnect(c)) redraw() } }, label)
  const credit = aiCredit.state === 'used_up' ? 'Used up: add your own key to keep going' : aiCredit.percent != null ? `${aiCredit.percent}% left` : 'Active'
  return [
    onTrial() ? checkRow(aiReady() ? 'y' : 'x', 'AI · free AI credit', 'Claude Haiku · ' + credit,
      h('button', { class: 'btn sm' + (aiReady() ? '' : ' ink'), type: 'button', onclick: async () => { await addOwnKey(); redraw() } }, 'Use my own key'), !aiReady()) :
    checkRow(claudeReady() ? 'y' : 'x', 'Claude',
      !isConnected(CLAUDE) ? 'Missing: no Anthropic key in your vault' : health.claude?.ok === false ? 'Not working: ' + health.claude.text : health.claude?.text || 'In your vault',
      claudeReady() ? null : fix(CLAUDE, isConnected(CLAUDE) ? 'Fix' : 'Connect'), !claudeReady()),
    checkRow(isConnected(GITHUB) ? 'y' : 'o', 'GitHub',
      isConnected(GITHUB) ? (settings.githubLogin ? `@${settings.githubLogin} · can push and open pull requests` : 'In your vault · can push and open pull requests') : 'Optional: lets it work on your repositories',
      isConnected(GITHUB) ? null : fix(GITHUB, 'Connect')),
  ]
}

async function newAgent() {
  try {
    await loadVault()
  } catch (e) {
    return toast('Could not read your vault: ' + e.message, true)
  }
  checkStored(CLAUDE)
  loadAiCredit()
  const others = otherKeyPicks()
  const list = h('div', { class: 'checklist' })
  const hint = h('span', { class: 'small muted grow' })
  const err = h('div', { class: 'conn-status err', hidden: true })
  const start = h('button', { class: 'btn ink', type: 'button' }, 'Start agent')
  const limit = h('div')
  let limitSig = ''
  const draw = () => {
    list.replaceChildren(...keyRows(draw), ...[others.row(), others.chips()].filter(Boolean))
    const busy = machine.free && runningAgents().length > 0
    const sig = machine.free + runningAgents().map(a => a.id).join()
    if (sig !== limitSig) { limitSig = sig; limit.replaceChildren(...[freeLimitRow(draw)].filter(Boolean)) }
    start.disabled = !aiReady() || busy
    hint.textContent = !aiReady() ? 'Connect an AI to start.' : busy ? 'One agent at a time on a free plan.' : 'Ready in about a minute.'
  }
  loadMachine().then(draw)
  const d = h('dialog', { class: 'conn' },
    h('div', { class: 'conn-head' }, h('div', { class: 'hero-orb', style: 'width: 44px; height: 44px; margin: 0' }),
      h('div', { class: 'grow' }, h('h2', {}, 'Start an agent'), h('div', { class: 'small muted' }, 'We check what it needs first, so it doesn’t fail later.')),
      h('button', { class: 'btn ghost icon', type: 'button', 'aria-label': 'Close', onclick: () => d.close() }, icon('x'))),
    limit, list, h('h4', { class: 'set-h' }, 'Agent size'), sizePicker(false), err, h('div', { class: 'actions' }, hint, start))
  start.onclick = async () => {
    start.disabled = true
    settings.attach = others.picked()
    saveSettings()
    try {
      const a = await startAgent(attachList(others.picked()), () => d.close())
      d.close()
      if (a) location.hash = 'agent=' + a.id
    } catch (e) {
      if (!d.open) return toast(startError(e).map(n => n.textContent ?? n).join(' '), true)
      err.hidden = false
      err.className = e.kind ? 'alert calm' : 'conn-status err'
      err.replaceChildren(...startError(e))
      start.disabled = false
    }
  }
  const timer = setInterval(() => (d.isConnected ? draw() : clearInterval(timer)), 1500)
  d.addEventListener('close', () => d.remove())
  draw()
  document.body.append(d)
  d.showModal()
}

// ---------------------------------------------------------------- onboarding

const STEPS = [['signin', 'Sign in'], ['ai', 'Connect AI']]
let onboardStep = null
const onboarding = { busy: false }
function goStep(step) { onboardStep = step; route() }

function onboardView() {
  const step = view.id
  const at = STEPS.findIndex(([id]) => id === step)
  const bar = step === 'welcome' ? null : h('div', { class: 'ob-steps' }, ...STEPS.map(([id, label], i) => [
    i ? h('span', { class: 'ob-line' }) : null,
    h('span', { class: 'ob-step' + (i < at ? ' done' : i === at ? ' on' : '') }, h('i', {}, i < at ? '✓' : String(i + 1)), label)]).flat())
  return h('div', { class: 'ob' },
    h('div', { class: 'ob-top' }, h('div', { class: 'ob-brand' }, h('img', { src: 'icon.svg', alt: '' }), 'Drop'), bar || h('span', { class: 'grow' }),
      step === 'welcome' && !settings.key ? h('span', { class: 'small muted' }, 'Have an account? ', h('a', { href: '#', onclick: ev => { ev.preventDefault(); if (CAN_SIGN_IN) startSignIn(); goStep('signin') } }, 'Sign in'))
        : h('a', { class: 'small', href: '#', onclick: ev => { ev.preventDefault(); $('dlgHelp').showModal() } }, 'Need help?')),
    h('div', { class: 'ob-body' }, ({ welcome: obWelcome, signin: obSignin, ai: obAI })[step]()))
}

function obWelcome() {
  const feature = (ic, tone, title, text) => h('div', { class: 'ob-feature card' }, h('div', { class: 'logo t-' + tone }, icon(ic)), h('b', {}, title), h('div', { class: 'small muted' }, text))
  const go = ev => { ev.preventDefault(); if (CAN_SIGN_IN) startSignIn(); goStep('signin') }
  return h('div', { class: 'ob-hero' },
    h('div', { class: 'hero-orb', style: 'width: 110px; height: 110px' }),
    h('h1', {}, 'An assistant with its own computer'),
    h('p', { class: 'muted' }, 'Talk to it like a person. It works on your code and on its own desktop in the cloud, and you watch every step.'),
    h('div', { class: 'ob-features' },
      feature('mic', 'green', 'Just talk', 'It listens, answers in a few words, and you can talk over it.'),
      feature('git', 'peach', 'Works on your repos', 'Clones, fixes, runs tests and opens pull requests for you.'),
      feature('screen', 'violet', 'Uses a real desktop', 'Browses and clicks on its own screen. Record it or take over.')),
    h('div', { class: 'row center', style: 'margin-top: 28px' },
      h('button', { class: 'btn ink lg', type: 'button', onclick: go }, 'Create account'),
      h('button', { class: 'btn lg', type: 'button', onclick: go }, 'Sign in')),
    h('p', { class: 'small muted' }, CAN_SIGN_IN ? 'Free AI credit to try it. Ready in about a minute.' : 'Sign in with an API key from your account.'))
}

function obCard(title, text, ...body) {
  return h('div', { class: 'ob-card card' }, h('h2', {}, title), h('p', { class: 'muted' }, text), ...body)
}

function obSignin() {
  const box = h('div')
  const draw = () => {
    const s = signin.state
    const line = { idle: '', waiting: 'Finish signing in in the window that opened.', blocked: 'Your browser blocked the sign-in window.', cancelled: 'No problem. Sign in whenever you’re ready.', error: signin.error, done: 'You’re signed in.' }[s]
    const kind = { waiting: 'wait', done: 'ok', error: 'err', blocked: 'err' }[s] || ''
    box.replaceChildren(...[
      line ? h('div', { class: 'conn-status ' + kind }, line) : null,
      h('div', { class: 'actions' },
        s === 'waiting' ? h('a', { class: 'small grow', href: '#', onclick: ev => { ev.preventDefault(); startSignIn(true) } }, 'Use this tab instead') : h('span', { class: 'grow' }),
        s === 'done' ? null
          : s === 'waiting' ? h('button', { class: 'btn ink', type: 'button', disabled: true }, h('span', { class: 'spinner' }), 'Waiting…')
          : h('button', { class: 'btn ink', type: 'button', onclick: () => startSignIn(s === 'blocked') }, s === 'blocked' ? 'Sign in in this tab' : s === 'idle' ? 'Sign in' : 'Try again'))].filter(Boolean))
  }
  els.drawSignin = draw
  draw()
  const notice = h('p', { class: 'small muted', style: 'margin: 14px 0 0' }, '🔒 You stay signed in on this browser only. Usage analytics are linked to your Drop account (never screenshots, keys or what you ask); turn them off in Settings.')
  if (!CAN_SIGN_IN) return obCard('Sign in to Drop', 'Paste an API key from your account.', apiKeyForm(), notice)
  return obCard('Sign in to Drop', 'Sign in, or create your account. It takes a few seconds.', box,
    h('details', { class: 'small', style: 'margin-top: 14px' }, h('summary', { class: 'muted' }, 'Use an API key instead'), apiKeyForm()), notice)
}

// The other way in: a key pasted from the account's key page, or a self-hosted server.
function apiKeyForm() {
  const key = h('input', { type: 'password', autocomplete: 'off', placeholder: 'Paste your API key', 'aria-label': 'API key', spellcheck: false })
  const apiUrl = h('input', { type: 'url', placeholder: 'https://pilldrops.com', value: settings.api || '', 'aria-label': 'Server URL' })
  const status = h('div', { class: 'conn-status', hidden: true })
  const go = h('button', { class: 'btn', type: 'submit' }, 'Continue')
  const show = (kind, text) => { status.hidden = false; status.className = 'conn-status ' + kind; status.textContent = text }
  return h('form', { style: 'margin-top: 10px', onsubmit: async ev => {
    ev.preventDefault()
    if (!key.value.trim()) return show('err', 'Paste your API key first.')
    const before = { ...settings }
    settings.key = key.value.trim()
    settings.keyFrom = 'key'
    settings.api = apiUrl.value.trim() || undefined
    go.disabled = true
    track('signin_started', { method: 'key' })
    show('wait', 'Checking the key…')
    try {
      await api('/v1/sandboxes')
    } catch (e) {
      settings = before
      go.disabled = false
      track('signin_failed', { reason: e.status === 401 ? 'rejected' : 'error' })
      return show('err', e.status === 401 ? 'That key was not accepted. Copy it again from your keys page.' : 'Could not reach the server: ' + e.message)
    }
    saveSettings()
    track('signin_done')
    show('ok', 'Signed in.')
    afterSignIn()
  } },
    h('div', { class: 'conn-step' }, h('span', { class: 'n' }, '1'), h('span', { class: 'grow' }, 'Create a key on your keys page'), h('a', { class: 'btn sm', href: apiBase() + '/dashboard/#/keys', target: '_blank', rel: 'noopener' }, 'Open ↗')),
    h('div', { class: 'conn-step top' }, h('span', { class: 'n' }, '2'), h('div', { class: 'grow' }, key, status,
      h('label', { class: 'field', style: 'margin-top: 10px' }, 'Server (self-hosted only)'), apiUrl)),
    h('div', { class: 'actions' }, h('span', { class: 'grow' }), go))
}

// Step 2: what the agent thinks with. Free AI credit to try it, or the user's own key.
function obAI() {
  const box = h('div', {}, h('div', { class: 'spinner dark' }))
  const status = h('div', { class: 'conn-status', hidden: true })
  const show = (kind, ...text) => { status.hidden = !kind; status.className = 'conn-status ' + kind; status.replaceChildren(...text) }
  const start = async kind => {
    if (onboarding.busy) return
    onboarding.busy = true
    draw()
    try {
      if (kind === 'trial') { show('wait', 'Getting your free AI credit…'); await getTrial() }
      settings.ai = kind
      saveSettings()
      track('ai_choice', { kind, provider: 'claude' })
      show('wait', 'Starting your agent… it’s ready in about a minute.')
      const a = await startAgent(attachList([]))
      if (!a) return show('')
      Object.assign(settings, { onboarded: true, tourPending: true })
      saveSettings()
      onboardStep = null
      location.hash = 'agent=' + a.id
    } catch (e) {
      if (e.kind) { status.hidden = false; status.className = 'alert calm'; status.replaceChildren(...machineCard(e.kind)) }
      else show('err', ...(e.trial ? trialError(e, () => start('trial')) : startError(e)))
    } finally {
      onboarding.busy = false
      draw()
    }
  }
  let sig = ''
  const draw = () => {
    if (!vault.loaded) return
    const now = JSON.stringify([[...vault.names], health.claude, onboarding.busy])
    if (now === sig) return
    sig = now
    const own = isConnected(CLAUDE)
    const soon = name => h('button', { class: 'conn-mini card', type: 'button', disabled: true }, h('div', { class: 'logo t-sand' }, name.slice(0, 2).toUpperCase()), h('div', { class: 'grow' }, h('b', {}, name)), h('span', { class: 'go' }, 'Soon'))
    box.replaceChildren(...[
      own ? checkRow(claudeReady() ? 'y' : 'x', 'Your Claude key', health.claude?.text || 'In your vault as ANTHROPIC_API_KEY',
        claudeReady() ? h('button', { class: 'btn sm ink', type: 'button', disabled: onboarding.busy, onclick: () => start('own') }, 'Use it')
          : h('button', { class: 'btn sm', type: 'button', onclick: async () => { if (await openConnect(CLAUDE)) draw() } }, 'Fix'), !claudeReady()) : null,
      !usesDrop() ? null : h('div', { class: 'conn-row card wrap-sm' }, h('div', { class: 'logo t-peach' }, icon('wave')),
        h('div', { class: 'grow' }, h('div', { class: 'row' }, h('b', {}, 'Try it free'), h('span', { class: 'tag done' }, 'Free AI credit')),
          h('div', { class: 'small muted' }, 'Claude Haiku · limited, for testing. Add your own key any time.')),
        h('button', { class: 'btn sm' + (own ? '' : ' ink'), type: 'button', disabled: onboarding.busy, onclick: () => start('trial') }, 'Start with free AI credit')),
      h('h4', {}, 'Or use your own key for full use'),
      h('div', { class: 'conn-grid' },
        h('button', { class: 'conn-mini card', type: 'button', disabled: onboarding.busy, onclick: async () => { if (await openConnect(CLAUDE)) start('own') } },
          logo(CLAUDE), h('div', { class: 'grow' }, h('b', {}, 'Claude'), h('div', { class: 'small muted' }, 'Recommended')), h('span', { class: 'go' + (own ? ' on' : '') }, own ? 'Connected' : 'Connect')),
        ...['OpenAI', 'Gemini', 'DeepSeek', 'OpenRouter'].map(soon)),
      h('p', { class: 'small muted', style: 'margin: 10px 0 0' }, 'Uses an API key, not a ChatGPT or Claude subscription login. We charge for the machine and the agent, not for the AI.')].filter(Boolean))
  }
  els.obDraw = draw
  loadVault().then(() => { checkStored(CLAUDE); draw() }).catch(e => show('err', 'Could not read your keys: ' + e.message))
  return obCard('Connect AI', 'Your agent needs an AI to think with. Try it free, or use your own key.', box, sizePicker(true), status,
    h('p', { class: 'small muted', style: 'margin: 14px 0 0' }, 'Usage analytics are linked to your Drop account. ',
      h('a', { href: '#', onclick: ev => { ev.preventDefault(); $('settingsBtn').click() } }, 'Settings › Privacy')))
}

// A voice sample, recorded from the agents' own voice (Kokoro), so it plays before any agent is up.
let samplePlaying = null
function sampleVoice(id) {
  samplePlaying?.pause()
  samplePlaying = new Audio(`voices/${id}.mp3`)
  samplePlaying.play().catch(() => {})
}

function updateOnboard() {
  if (view.id === 'ai' && els.obDraw && !onboarding.busy) els.obDraw()
}

// ---------------------------------------------------------------- first-use tour

const TOUR = [
  ['.center .vbar', 'The voice bar', 'Left: what your agent is doing right now. Right: your mic. Green means it hears you; tap it to mute.'],
  [() => (innerWidth <= 900 ? '.mini-screen' : '.screen-card'), 'Its screen, live', 'Watch every step. Record a video, pop it out, or take over to log in yourself.'],
  [() => (innerWidth <= 900 ? '#menuBtn' : '#nav .agent-card'), 'Your agents', 'Run more than one: press + for another. Each has its own computer.'],
]

let tourPlace = null // repositions the open tour step when the window changes size

function endTour() {
  document.querySelector('.tour')?.remove()
  if (tourPlace) removeEventListener('resize', tourPlace)
  tourPlace = null
  settings.tourPending = false
  saveSettings()
}

function startTour(i = 0) {
  document.querySelector('.tour')?.remove()
  if (tourPlace) removeEventListener('resize', tourPlace)
  if (i >= TOUR.length || view.name !== 'agent') return endTour()
  const [sel, title, text] = TOUR[i]
  const target = document.querySelector(typeof sel === 'function' ? sel() : sel)
  if (!target || !target.getClientRects().length) return startTour(i + 1)
  const spot = h('div', { class: 'tour-spot' })
  const tip = h('div', { class: 'tour-tip' },
    h('div', { class: 'row', style: 'flex-wrap: nowrap' }, h('span', { class: 'tour-n' }, String(i + 1)), h('b', { class: 'grow' }, title), h('span', { class: 'small muted' }, `${i + 1} of ${TOUR.length}`)),
    h('p', {}, text),
    h('div', { class: 'row', style: 'justify-content: flex-end' }, h('button', { class: 'btn ghost sm', type: 'button', onclick: endTour }, 'Skip tour'),
      h('button', { class: 'btn ink sm', type: 'button', onclick: () => startTour(i + 1) }, i === TOUR.length - 1 ? 'Done' : 'Next')))
  tourPlace = () => {
    const r = target.getBoundingClientRect()
    Object.assign(spot.style, { left: r.left - 6 + 'px', top: r.top - 6 + 'px', width: r.width + 12 + 'px', height: r.height + 12 + 'px' })
    const w = Math.min(360, innerWidth - 24)
    tip.style.width = w + 'px'
    tip.style.left = Math.max(12, Math.min(innerWidth - w - 12, r.left + r.width / 2 - w / 2)) + 'px'
    const above = r.top > 240
    tip.style.top = above ? '' : r.bottom + 16 + 'px'
    tip.style.bottom = above ? innerHeight - r.top + 16 + 'px' : ''
  }
  document.body.append(h('div', { class: 'tour' }, spot, tip))
  tourPlace()
  addEventListener('resize', tourPlace)
}

// ---------------------------------------------------------------- demo controls

// Only in demo mode: flip the stand-ins' state to see each case without waiting for it.
function demoControls() {
  const set = async (change, note) => {
    await fetch(apiBase() + '/__demo', { method: 'POST', body: JSON.stringify(change) }).catch(() => {})
    if (change.reset) { localStorage.clear(); sessionStorage.setItem('drop-demo', '1'); return location.replace('./?demo=1') }
    if ('credit' in change) Object.assign(settings, { aiWarned: false, aiUsedUp: false })
    machine.checked = 0
    await Promise.all([loadMachine(), loadAiCredit()])
    for (const a of agents.values()) a.machineDismissed = a.creditDismissed = false
    toast('Demo: ' + note)
    changed()
  }
  const btn = (label, change) => h('button', { class: 'btn sm', type: 'button', onclick: () => set(change, label) }, label)
  const plan = h('select', { 'aria-label': 'Plan', onchange: e => set({ plan: e.target.value }, 'plan is ' + e.target.selectedOptions[0].text) },
    h('option', { value: 'payg' }, 'Pay as you go'), h('option', { value: 'pro' }, 'Pro'), h('option', { value: 'max' }, 'Max'))
  const box = h('details', { class: 'demo-box card' }, h('summary', {}, 'Demo controls'),
    h('div', { class: 'small muted' }, 'Local stand-ins only. Nothing leaves this machine.'),
    btn('AI credit 80% used', { credit: 20 }), btn('AI credit used up', { credit: 0 }),
    btn('Machine credit out', { out: true }), btn('Machine credit back', { out: false }),
    btn('Machines full', { full: true }), btn('Machines free again', { full: false }),
    h('label', { class: 'small' }, 'Plan ', plan),
    h('label', { class: 'small' }, 'Free AI credit ', h('select', { 'aria-label': 'Free AI credit', onchange: e => set({ refuse: e.target.value }, 'free AI credit: ' + e.target.selectedOptions[0].text) },
      h('option', { value: '' }, 'given'), h('option', { value: 'verify_email' }, 'credit not ready'), h('option', { value: 'under_review' }, 'under review'), h('option', { value: 'not_eligible' }, 'not eligible'), h('option', { value: 'personal_only' }, 'team account'))),
    btn('Reset demo', { reset: true }))
  document.body.append(box)
}

// ---------------------------------------------------------------- updates

const APP_VERSION = '1.6.0'
let updateWorker = null

function updateBanner(worker) {
  updateWorker = worker
  if ($('updateBar')) return
  const bar = h('div', { class: 'updatebar', id: 'updateBar', role: 'alert' },
    h('span', {}, 'A new version of Drop is ready.'),
    h('button', { class: 'btn sm', type: 'button', onclick: () => updateWorker.postMessage('SKIP_WAITING') }, 'Update now'),
    h('button', { class: 'btn ghost sm', type: 'button', onclick: () => bar.remove() }, 'Later'))
  document.body.append(bar)
}

async function checkForUpdate(manual) {
  const reg = await navigator.serviceWorker?.getRegistration()
  if (!reg) { if (manual) toast('Updates are not available in this browser', true); return }
  try { await reg.update() } catch { if (manual) toast('Could not check for updates', true); return }
  if (reg.waiting) updateBanner(reg.waiting)
  else if (manual) toast(`You have the latest version (${APP_VERSION})`)
}

$('versionBtn').textContent = 'v' + APP_VERSION
$('versionBtn').addEventListener('click', () => checkForUpdate(true))

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').then(reg => {
    if (reg.waiting && navigator.serviceWorker.controller) updateBanner(reg.waiting)
    reg.addEventListener('updatefound', () => {
      const w = reg.installing
      w?.addEventListener('statechange', () => { if (w.state === 'installed' && navigator.serviceWorker.controller) updateBanner(w) })
    })
    setInterval(() => checkForUpdate(false), 30 * 60 * 1000)
    document.addEventListener('visibilitychange', () => { if (!document.hidden) checkForUpdate(false) })
  }).catch(() => { /* works without it */ })
  let reloading = false
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (!reloading && updateWorker) { reloading = true; location.reload() } })
}
if (CAN_SIGN_IN && store.get(AUTH)?.mode === 'redirect' && store.get(AUTH_RESULT)) { onboardStep = 'signin'; setSignin('waiting'); finishSignIn() }
if (settings.key && !LOCAL) loadVault().then(loadAiCredit).catch(() => { /* shown where it matters */ })
if (DEMO) demoControls()
loadMachine()
route()
