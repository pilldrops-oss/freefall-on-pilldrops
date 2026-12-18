'use strict'
// Freefall Control: lists your Freefall agents on PillDrops, starts new ones and
// drives each through the control panel inside its sandbox (panel/panel.py).
// The PillDrops API key stays in this browser and goes only to the PillDrops API;
// each agent is reached with a short-lived access token minted with that key.

const $ = id => document.getElementById(id)
const STORE = 'freefall-control'
const PANEL_PORT = 8080
const REPO = 'https://github.com/pilldrops-oss/freefall-on-pilldrops.git'
const STATUS = /^(status|progress|what('?s| is) (the )?(status|progress)|what are you doing( now| right now)?|where are you( at)?|how('?s| is) it going)\??$/i
const STOP = /^(stop|cancel|stop (the |this )?task)\.?$/i

// ---------- settings and API ----------

function loadSettings() {
  try { return JSON.parse(localStorage.getItem(STORE)) || {} } catch { return {} }
}
function saveSettings(s) {
  try { localStorage.setItem(STORE, JSON.stringify(s)) } catch { /* private mode: this session only */ }
}
let settings = loadSettings()
const apiBase = () => (settings.api || 'https://pilldrops.com').replace(/\/+$/, '')

async function api(path, opts = {}) {
  const r = await fetch(apiBase() + path, {
    ...opts,
    headers: { Authorization: 'Bearer ' + settings.key, 'Content-Type': 'application/json', ...(opts.headers || {}) },
  })
  const text = await r.text()
  let body
  try { body = text ? JSON.parse(text) : null } catch { body = { error: text } }
  if (!r.ok) {
    const err = new Error((body && (body.error || body.message)) || `HTTP ${r.status}`)
    err.status = r.status
    throw err
  }
  return body
}

// ---------- small helpers ----------

function ago(iso) {
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000)
  return s < 90 ? 'just now' : s < 5400 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`
}
function left(iso) {
  if (!iso) return ''
  const m = Math.round((Date.parse(iso) - Date.now()) / 60000)
  return m <= 0 ? 'ending now' : m < 90 ? `ends in ${m} min` : `ends in ${Math.floor(m / 60)} h ${m % 60} min`
}
function el(tag, props = {}, ...kids) {
  const n = Object.assign(document.createElement(tag), props)
  n.append(...kids)
  return n
}
function confirmBox(message, ok) {
  return new Promise(resolve => {
    const d = el('dialog', {},
      el('p', { textContent: message }),
      el('div', { className: 'row', style: 'justify-content:flex-end' },
        el('button', { type: 'button', textContent: 'Cancel', onclick: () => d.close('no') }),
        el('button', { type: 'button', className: 'primary', textContent: ok, onclick: () => d.close('yes') })))
    d.addEventListener('close', () => { resolve(d.returnValue === 'yes'); d.remove() })
    document.body.append(d)
    d.showModal()
  })
}

// ---------- views ----------

function show(view) {
  for (const v of ['setup', 'list', 'agentView']) $(v).hidden = v !== view
  $('back').hidden = view !== 'agentView'
  $('label').hidden = view !== 'agentView'
  if (view !== 'agentView') $('title').textContent = 'Freefall Control'
}

function route() {
  if (!settings.key) {
    closeAgent()
    $('apiInput').value = settings.api || ''
    return show('setup')
  }
  const m = location.hash.match(/^#agent=(sb-[\w-]+)$/)
  if (m) return openAgent(m[1])
  closeAgent()
  show('list')
  loadAgents()
}
window.addEventListener('hashchange', route)

$('saveKey').onclick = async () => {
  const key = $('keyInput').value.trim()
  const apiUrl = $('apiInput').value.trim()
  if (!key) return ($('setupError').textContent = 'Paste an API key first.')
  const before = settings
  settings = { key, api: apiUrl || undefined }
  try {
    await api('/v1/sandboxes')
  } catch (e) {
    settings = before
    return ($('setupError').textContent = e.status === 401 ? 'That key was not accepted.' : 'Could not reach PillDrops: ' + e.message)
  }
  saveSettings(settings)
  $('keyInput').value = ''
  $('setupError').textContent = ''
  location.hash = ''
  route()
}

$('settingsBtn').onclick = () => {
  $('settingsWho').textContent = settings.key ? `Connected to ${apiBase()}.` : 'Not connected.'
  $('settingsDialog').showModal()
}
$('settingsClose').onclick = () => $('settingsDialog').close()
$('signOut').onclick = () => {
  settings = {}
  try { localStorage.removeItem(STORE) } catch { /* nothing stored */ }
  $('settingsDialog').close()
  location.hash = ''
  route()
}
$('back').onclick = () => { location.hash = '' }

// ---------- agents list ----------

const isAgent = s => s.template === 'desktop' && Number(s.public_port) === PANEL_PORT

async function loadAgents() {
  $('listStatus').textContent = 'Loading…'
  try {
    const d = await api('/v1/sandboxes')
    const agents = (Array.isArray(d) ? d : d.sandboxes || []).filter(isAgent)
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
    const box = $('agents')
    box.replaceChildren(...agents.map(card))
    $('listStatus').textContent = agents.length ? '' : 'No agents yet. Press New agent to start one (about a minute).'
  } catch (e) {
    if (e.status === 401) { settings = {}; saveSettings(settings); return route() }
    $('listStatus').textContent = 'Could not load agents: ' + e.message
  }
}

function card(s) {
  const open = el('button', { type: 'button', className: 'primary', textContent: 'Open', onclick: () => { location.hash = 'agent=' + s.id } })
  const del = el('button', { type: 'button', className: 'danger', textContent: 'Delete', onclick: () => deleteAgent(s.id) })
  return el('div', { className: 'card agent-card stack' },
    el('h3', { textContent: s.id }),
    el('div', { className: 'small muted', textContent: `Started ${ago(s.created_at)} · ${left(s.expires_at) || 'no end time'}` }),
    el('div', { className: 'row' }, el('span', { className: 'chip' + (s.state === 'running' ? '' : ' idle'), textContent: s.state || 'unknown' }), open, del))
}

async function deleteAgent(id) {
  if (!await confirmBox(`Delete ${id}? Its desktop and recordings are removed for good.`, 'Delete')) return
  try {
    await api(`/v1/sandboxes/${id}`, { method: 'DELETE' })
  } catch (e) {
    $('listStatus').textContent = 'Could not delete: ' + e.message
  }
  if (location.hash) location.hash = ''
  else loadAgents()
}

$('refresh').onclick = loadAgents

$('newAgent').onclick = async () => {
  const btn = $('newAgent')
  btn.disabled = true
  $('listStatus').textContent = 'Checking your model key…'
  try {
    const secrets = await api('/v1/secrets')
    const names = (Array.isArray(secrets) ? secrets : secrets.secrets || []).map(s => s.name)
    if (!names.includes('ANTHROPIC_API_KEY') && !await askForModelKey()) {
      $('listStatus').textContent = ''
      return
    }
    $('listStatus').textContent = 'Starting a new agent…'
    const sb = await api('/v1/sandboxes', {
      method: 'POST',
      body: JSON.stringify({
        template: 'desktop', name: 'freefall', vcpu: 2, memory_mb: 4096, storage_mb: 10240, timeout: 7200, port: PANEL_PORT,
        setup: [`git clone --depth 1 ${REPO} pd-repo`], start: 'cd pd-repo && bash start.sh', secret_refs: ['ANTHROPIC_API_KEY'],
      }),
    })
    location.hash = 'agent=' + sb.id
  } catch (e) {
    $('listStatus').textContent = 'Could not start an agent: ' + e.message
  } finally {
    btn.disabled = false
  }
}

function askForModelKey() {
  return new Promise(resolve => {
    const d = $('keyDialog')
    $('keyError').textContent = ''
    $('anthropicKey').value = ''
    $('keyCancel').onclick = () => { d.close(); resolve(false) }
    $('keySave').onclick = async () => {
      const value = $('anthropicKey').value.trim()
      if (!value) return ($('keyError').textContent = 'Paste the key first.')
      try {
        await api('/v1/secrets', { method: 'POST', body: JSON.stringify({ name: 'ANTHROPIC_API_KEY', value, secret: true }) })
      } catch (e) {
        return ($('keyError').textContent = 'Could not save it: ' + e.message)
      }
      $('anthropicKey').value = ''
      d.close()
      resolve(true)
    }
    d.showModal()
  })
}

// ---------- one agent ----------

class Agent {
  constructor(id) {
    this.id = id
    this.closed = false
    this.reset()
  }

  reset() {
    this.tasks = new Map() // id -> {title, state, steps, last, summary}
    this.queued = []
    this.active = null
    this.label = 'connecting'
    this.lastDone = ''
    this.recording = null
    this.recSince = 0
    $('log').replaceChildren()
  }

  async connect() {
    if (this.closed) return
    try {
      const detail = await api(`/v1/sandboxes/${this.id}`)
      this.expires = detail.expires_at
      const { token } = await api(`/v1/sandboxes/${this.id}/preview-token?port=${PANEL_PORT}`)
      this.base = detail.url ? new URL(detail.url).origin : `https://${PANEL_PORT}-${this.id}.pilldrops.app`
      this.token = token
    } catch (e) {
      if (e.status === 404) return boot('This agent no longer exists.')
      boot('Could not reach PillDrops: ' + e.message)
      return this.retry()
    }
    if (this.closed) return
    this.reset()
    const es = this.es = new EventSource(this.url('/events'))
    es.onopen = () => boot(null)
    es.onmessage = m => { this.onEvent(JSON.parse(m.data)); render() }
    // A sandbox that is still starting answers with an error page, which ends
    // an EventSource for good; try again until the panel is up.
    es.onerror = () => {
      if (es.readyState !== EventSource.CLOSED) return boot('Reconnecting…')
      boot('Starting Freefall… the first start takes about a minute.')
      this.retry()
    }
    render()
  }

  retry() {
    clearTimeout(this.retryTimer)
    this.retryTimer = setTimeout(() => this.connect(), 4000)
  }

  close() {
    this.closed = true
    clearTimeout(this.retryTimer)
    if (this.es) this.es.close()
  }

  url(path, extra = '') {
    return `${this.base}${path}?token=${encodeURIComponent(this.token)}${extra}`
  }

  post(path, body) {
    return fetch(this.url(path), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Freefall-Panel': '1' },
      body: JSON.stringify(body || {}),
    })
  }

  onEvent(e) {
    switch (e.type) {
      case 'queued': this.queued.push(e.text); log('queued: ' + e.text, 'sys'); break
      case 'request': { const i = this.queued.indexOf(e.text); if (i >= 0) this.queued.splice(i, 1); break }
      case 'task': {
        const t = this.tasks.get(e.id) || { steps: 0, last: '' }
        Object.assign(t, { title: e.title, state: e.state })
        this.tasks.set(e.id, t)
        if (e.state === 'active') this.active = e.id
        else if (this.active === e.id) { this.active = null; if (e.state === 'done') this.lastDone = t.summary || t.title }
        if (e.state === 'stopped') log('stopped: ' + e.title, 'err')
        break
      }
      case 'label': this.label = e.label; break
      case 'command': {
        const t = this.active && this.tasks.get(this.active)
        const done = e.line.match(/^done\s+"(.*)"$/)
        if (done) {
          const s = done[1].replace(/\\"/g, '"')
          if (t) { t.summary = s; t.last = 'done' }
          log('done: ' + s, 'say')
          say(s)
          break
        }
        if (/^wait\s/.test(e.line)) break
        if (t) { t.steps++; t.last = e.line }
        log(e.line)
        break
      }
      case 'result': if (!e.ok) log('failed: ' + (e.error || e.cmd_id), 'err'); break
      case 'say': log(e.text, 'say'); say(e.text); break
      case 'error': log('error: ' + (e.message || e.code), 'err'); break
      case 'log': log(e.text.replace(/^confirm true: /, 'approved: '), 'sys'); break
      case 'recording':
        if (e.file && e.file !== this.recording) this.recSince = Date.now()
        this.recording = e.file || null
        if (e.saved) log(`Recording saved: ${e.saved} (open Recordings to download it)`, 'sys')
        break
      case 'client':
        if (e.state === 'connected') { this.label = 'Listening'; log('Freefall connected.', 'sys') }
        else {
          // The session ended: without a client the brain cannot act, so what ran or waited is over.
          for (const t of this.tasks.values()) if (t.state === 'active') t.state = 'stopped'
          this.queued = []
          this.active = null
          this.label = 'reconnecting'
          log('Freefall restarting…', 'sys')
        }
        break
      case 'info': if (/^error:/.test(e.text || '')) log(e.text, 'err'); break
    }
  }

  statusText() {
    const t = this.active && this.tasks.get(this.active)
    let s = t ? `Working on: ${t.title}. ${t.steps} steps so far${t.last ? `, the last was ${t.last}` : ''}.`
      : this.lastDone ? `I'm idle. Last done: ${this.lastDone.replace(/\.$/, '')}.` : `I'm idle and waiting for a request.`
    if (this.queued.length) s += ` ${this.queued.length} more queued: ${this.queued.join('; ')}.`
    return s
  }

  caption() {
    const t = this.active && this.tasks.get(this.active)
    if (t) return { task: t.title, step: t.last ? `step ${t.steps}: ${t.last}` : 'thinking…' }
    return this.lastDone ? { task: 'Idle', step: 'Last: ' + this.lastDone } : null
  }
}

let agent = null

function openAgent(id) {
  if (agent && agent.id === id) return
  closeAgent()
  show('agentView')
  $('title').textContent = 'Agent ' + id.slice(-8)
  $('screen').removeAttribute('src')
  boot('Connecting…')
  agent = new Agent(id)
  agent.connect()
  refreshScreen()
}

function closeAgent() {
  if (agent) agent.close()
  agent = null
  if (pip) closePip()
}

function boot(text) {
  $('boot').hidden = !text
  if (text) $('boot').textContent = text
}

function log(text, cls) {
  const box = $('log')
  box.append(el('li', { textContent: text, className: cls || '' }))
  while (box.children.length > 300) box.firstChild.remove()
  box.parentElement.scrollTop = box.parentElement.scrollHeight
}

function say(text) {
  if (!$('speak').checked || !window.speechSynthesis) return
  speechSynthesis.cancel()
  speechSynthesis.speak(new SpeechSynthesisUtterance(text))
}

function hint(text) { $('hint').textContent = text }

function render() {
  if (!agent) return
  const a = agent
  const chip = $('label')
  chip.textContent = a.label
  chip.className = 'chip' + (a.label === 'Listening' ? ' idle' : /reconnecting|offline/.test(a.label) ? ' off' : '')
  const t = a.active && a.tasks.get(a.active)
  const now = $('now')
  now.replaceChildren()
  if (t) {
    now.append('Working on ', el('b', { textContent: t.title }))
    if (t.last) now.append(` · step ${t.steps}: ${t.last}`)
  } else {
    now.append(a.lastDone ? `Idle. Last: ${a.lastDone}` : 'Idle. Waiting for a request.')
  }
  if (a.queued.length) now.append(` · ${a.queued.length} queued`)
  if (a.expires) now.append(el('div', { className: 'small', textContent: 'Desktop ' + left(a.expires) }))

  const rows = [...a.queued.map(title => ({ title, state: 'queued' })), ...[...a.tasks.values()].reverse()]
  $('tasks').replaceChildren(...(rows.length ? rows.slice(0, 12).map(r => el('li', {},
    el('span', { className: 'state ' + r.state, textContent: r.state }), el('span', { textContent: r.title })))
    : [el('li', { className: 'muted', textContent: 'No tasks yet.' })]))

  const cap = a.caption()
  $('caption').replaceChildren(...(cap ? [el('b', { textContent: cap.task }), el('br'), cap.step] : []))
  $('stop').disabled = !a.active
  $('recBadge').hidden = !a.recording
  const rec = $('rec')
  rec.className = a.recording ? 'rec-on' : ''
  rec.textContent = a.recording ? `■ Stop recording ${clock(Date.now() - a.recSince)}` : '● Record'
  renderPip()
}

const clock = ms => { const s = Math.max(0, Math.floor(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` }
setInterval(() => { if (agent && agent.recording) render() }, 1000)

// ---------- live screen ----------

let screenUrl = null

// One fetch per frame; the blob URL feeds the page, the PiP window and the PiP canvas.
async function refreshScreen() {
  const a = agent
  if (!a) return
  const visible = !document.hidden || pip
  if (a.base && visible) {
    try {
      const r = await fetch(a.url('/screen.jpg', '&t=' + Date.now()))
      if (r.ok && a === agent) {
        const next = URL.createObjectURL(await r.blob())
        await new Promise(res => { const i = $('screen'); i.onload = i.onerror = res; i.src = next })
        if (screenUrl) URL.revokeObjectURL(screenUrl)
        screenUrl = next
        if (pip && pip.img) pip.img.src = next
        drawPipCanvas()
      }
    } catch { /* not up yet; the next round tries again */ }
  }
  if (a === agent) setTimeout(refreshScreen, visible ? 700 : 1500)
}

// ---------- requests, stop, status ----------

async function request(text) {
  text = text.trim()
  if (!text || !agent) return
  log('> ' + text, 'me')
  if (STATUS.test(text)) { const s = agent.statusText(); log(s, 'say'); say(s); return }
  if (STOP.test(text)) return stopTask()
  try {
    const r = await agent.post('/request', { text })
    if (!r.ok) throw new Error()
  } catch {
    log('Not sent: Freefall is not connected yet. Try again in a moment.', 'err')
  }
}
function stopTask() {
  if (agent && agent.active) { agent.post('/stop', { id: agent.active }); log('Stopping the current task…', 'sys') }
}

$('ask').onsubmit = ev => { ev.preventDefault(); request($('text').value); $('text').value = '' }
$('statusBtn').onclick = () => request('status')
$('stop').onclick = stopTask
$('stopAll').onclick = () => { if (agent) { agent.post('/stop-all'); log('Stopping everything…', 'sys') } }

// ---------- recording ----------

$('rec').onclick = async () => {
  if (!agent || !agent.base) return
  const r = await agent.post(agent.recording ? '/record/stop' : '/record/start').catch(() => null)
  if (!r || !r.ok) {
    const b = r ? await r.json().catch(() => ({})) : {}
    hint(b.error || 'Could not reach the recorder.')
  }
}

$('recordings').onclick = async () => {
  if (!agent || !agent.base) return
  const list = $('recList')
  list.replaceChildren(el('li', { className: 'muted', textContent: 'Loading…' }))
  $('recDialog').showModal()
  try {
    const d = await (await fetch(agent.url('/recordings'))).json()
    list.replaceChildren(...(d.files.length ? d.files.map(f => el('li', {},
      el('span', { textContent: `${f.name} · ${(f.bytes / 1048576).toFixed(1)} MB` }),
      el('a', { className: 'btn', href: agent.url('/recordings/' + f.name), target: '_blank', rel: 'noopener', textContent: 'Download' })))
      : [el('li', { className: 'muted', textContent: 'No recordings yet. Press Record while Freefall works.' })]))
  } catch {
    list.replaceChildren(el('li', { className: 'error', textContent: 'Could not load the recordings.' }))
  }
}
$('recClose').onclick = () => $('recDialog').close()

// ---------- voice ----------

const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition
let rec = null
let heard = ''

function talkStart(button) {
  if (rec || !Recognition) return
  heard = ''
  rec = new Recognition()
  rec.lang = navigator.language || 'en-US'
  rec.interimResults = true
  rec.continuous = true
  rec.onresult = r => { heard = [...r.results].map(x => x[0].transcript).join(' '); $('text').value = heard }
  rec.onerror = r => { if (r.error !== 'aborted') hint('Voice error: ' + r.error) }
  rec.onend = () => {
    rec = null
    for (const b of talkButtons()) { b.classList.remove('on'); b.textContent = 'Hold to talk' }
    if (heard) { $('text').value = ''; request(heard) }
  }
  if (window.speechSynthesis) speechSynthesis.cancel()
  rec.start()
  button.classList.add('on')
  button.textContent = 'Listening… release to send'
}
function talkEnd() { if (rec) rec.stop() }
const talkButtons = () => [$('talk'), pip && pip.talk].filter(Boolean)

function bindTalk(button) {
  button.addEventListener('pointerdown', ev => { ev.preventDefault(); talkStart(button) })
  button.addEventListener('pointerup', talkEnd)
  button.addEventListener('pointerleave', talkEnd)
}

if (!Recognition) {
  $('talk').disabled = true
  hint('Voice needs Chrome, Edge or Safari. Typing works everywhere.')
} else {
  bindTalk($('talk'))
  hint('Hold the button (or Space when not typing) and speak. Ask “status” any time.')
  const typing = () => ['INPUT', 'TEXTAREA'].includes(document.activeElement && document.activeElement.tagName)
  document.addEventListener('keydown', ev => {
    if (ev.code === 'Space' && !ev.repeat && agent && !typing() && !document.querySelector('dialog[open]')) { ev.preventDefault(); talkStart($('talk')) }
  })
  document.addEventListener('keyup', ev => { if (ev.code === 'Space' && !typing()) talkEnd() })
}

// ---------- picture-in-picture ----------

let pip = null // {win, img, cap, chip, talk} for a PiP window, or {canvas, ctx, video} for video PiP

const PIP_CSS = `
  body { margin: 0; background: #111; color: #eee; font: 13px/1.4 system-ui, sans-serif; display: flex; flex-direction: column; height: 100vh; }
  .scr { position: relative; flex: 1; min-height: 0; background: #000; }
  .scr img { width: 100%; height: 100%; object-fit: contain; display: block; }
  .cap { position: absolute; left: 6px; right: 6px; bottom: 6px; max-width: max-content; background: rgba(0,0,0,.7); padding: 4px 8px; border-radius: 6px; }
  .cap:empty { display: none; }
  .bar { display: flex; gap: 6px; padding: 6px; align-items: center; }
  .chip { font-size: 11px; padding: 2px 8px; border-radius: 999px; background: #24324d; color: #9cbcff; margin-right: auto; }
  button { padding: 6px 10px; border-radius: 6px; border: 1px solid #333; background: #1d1e20; color: #eee; font: inherit; cursor: pointer; touch-action: none; user-select: none; }
  button.on { background: #c0392b; border-color: #c0392b; }`

async function openPip() {
  if (pip) return closePip()
  if ('documentPictureInPicture' in window) {
    const win = await documentPictureInPicture.requestWindow({ width: 520, height: 360 })
    const doc = win.document
    doc.head.append(Object.assign(doc.createElement('style'), { textContent: PIP_CSS }))
    const img = doc.createElement('img')
    const cap = doc.createElement('div')
    cap.className = 'cap'
    const chip = doc.createElement('span')
    chip.className = 'chip'
    const talk = doc.createElement('button')
    talk.textContent = 'Hold to talk'
    const stop = doc.createElement('button')
    stop.textContent = 'Stop'
    stop.onclick = stopTask
    const scr = doc.createElement('div')
    scr.className = 'scr'
    scr.append(img, cap)
    const bar = doc.createElement('div')
    bar.className = 'bar'
    bar.append(chip, ...(Recognition ? [talk] : []), stop)
    doc.body.append(scr, bar)
    if (Recognition) bindTalk(talk)
    pip = { win, img, cap, chip, talk }
    if (screenUrl) img.src = screenUrl
    win.addEventListener('pagehide', () => { pip = null; render() })
  } else if (document.pictureInPictureEnabled) {
    // Safari and others: a video made from a canvas with the screen and the caption drawn in.
    const canvas = el('canvas', { width: 960, height: 540 })
    const video = $('pipVideo')
    video.srcObject = canvas.captureStream(4)
    pip = { canvas, ctx: canvas.getContext('2d'), video }
    drawPipCanvas()
    await video.play()
    await video.requestPictureInPicture()
    video.addEventListener('leavepictureinpicture', () => { pip = null; render() }, { once: true })
  } else {
    return hint('This browser has no picture-in-picture. Use Chrome, Edge or Safari.')
  }
  render()
}

function closePip() {
  if (!pip) return
  if (pip.win) pip.win.close()
  else if (document.pictureInPictureElement) document.exitPictureInPicture()
  pip = null
}

function renderPip() {
  $('pip').textContent = pip ? 'Close picture-in-picture' : 'Picture-in-picture'
  if (!pip || !agent) return
  if (pip.win) {
    pip.chip.textContent = agent.recording ? `● REC · ${agent.label}` : agent.label
    const cap = agent.caption()
    pip.cap.textContent = cap ? `${cap.task} — ${cap.step}` : ''
  } else {
    drawPipCanvas()
  }
}

function drawPipCanvas() {
  if (!pip || !pip.ctx || !agent) return
  const { ctx, canvas } = pip
  const img = $('screen')
  ctx.fillStyle = '#000'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  if (img.complete && img.naturalWidth) ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
  const lines = []
  const cap = agent.caption()
  if (cap) lines.push(cap.task.slice(0, 70), cap.step.slice(0, 80))
  lines.unshift((agent.recording ? '● REC · ' : '') + agent.label)
  ctx.font = '22px system-ui, sans-serif'
  const w = Math.max(...lines.map(l => ctx.measureText(l).width)) + 24
  const h = lines.length * 28 + 14
  ctx.fillStyle = 'rgba(0,0,0,.7)'
  ctx.fillRect(12, canvas.height - h - 12, w, h)
  ctx.fillStyle = '#fff'
  lines.forEach((l, i) => ctx.fillText(l, 24, canvas.height - h + 16 + i * 28))
}

$('pip').onclick = () => openPip().catch(e => hint('Picture-in-picture failed: ' + e.message))

// ---------- start ----------

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => { /* works without it */ })
route()
