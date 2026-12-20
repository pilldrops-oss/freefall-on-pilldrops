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
    es.onopen = () => { this.connected = true; this.everConnected = true; this.since = nowSec() - 3; checkVoice(this); changed(this) }
    es.onmessage = m => { this.onEvent(JSON.parse(m.data)); changed(this) }
    // A sandbox that is still starting answers with an error page, which ends an
    // EventSource for good: try again until the panel is up.
    es.onerror = () => {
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
      case 'chat_state': this.thinking = e.busy; if (!e.busy) this.draft = null; break
      case 'chat_user': this.chat.push({ role: 'user', text: e.text }); break
      case 'chat_notice': this.chat.push({ role: 'notice', text: e.text }); break
      case 'chat_error':
        this.chat.push({ role: 'error', text: e.message })
        if (live) noteKeyProblem(e.message)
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
  try {
    const r = await agent.post('/chat', { text })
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
  if (a && health.claude?.ok === false) return { kind: 'key', label: 'Needs a key', line: 'Claude key rejected. Tap “Fix key”.' }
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
  if (!LOCAL && (!settings.key || onboardStep)) return mount({ name: 'onboard', id: settings.key ? onboardStep : onboardStep === 'connect' ? 'connect' : 'welcome' })
  if (!loadedOnce) { loadAgents(); return mount({ name: 'loading' }) }
  if (location.hash === '#connections' && !LOCAL) return mount({ name: 'connections' })
  const m = location.hash.match(/^#agent=(sb-[\w-]+)$/)
  if (m && agents.has(m[1])) return mount({ name: 'agent', id: m[1] })
  if (m) { location.hash = 'all'; return }
  if (agents.size && !settings.onboarded) { settings.onboarded = true; saveSettings() }
  if (!agents.size) return settings.onboarded || LOCAL ? mount({ name: 'empty' }) : goStep('keys')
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
  if (document.startViewTransition && view.name !== 'none' && !document.hidden) document.startViewTransition(swap)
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
  $('settingsWho').textContent = LOCAL ? `This page controls agent ${LOCAL} only. Open drop.pilldrops.com to manage all your agents.` : settings.key ? `Signed in to ${apiBase()}. Your API key is stored in this browser only.` : 'Not signed in.'
  $('setSpeak').checked = settings.speak
  $('setNotify').checked = settings.notify
  $('setVoice').value = settings.voiceName || 'af_heart'
  $('dlgSettings').showModal()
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
$('signOut').onclick = () => {
  for (const a of agents.values()) a.close()
  agents.clear()
  settings = { speak: settings.speak, listen: settings.listen, notify: settings.notify, names: settings.names, attach: settings.attach, voiceName: settings.voiceName }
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
      h('div', { class: 'agent-head' }, els.name, els.meta, h('span', { class: 'spacer' }), els.stops[0], menu()),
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
  const keyBad = health.claude?.ok === false
  if (els.alert.hidden === keyBad || els.alertText !== health.claude?.text) {
    els.alertText = health.claude?.text
    els.alert.hidden = !keyBad
    els.alert.replaceChildren(h('div', { class: 'grow' }, h('b', {}, 'Can’t reach Claude. '), `Anthropic rejected the key (${health.claude?.text || 'error'}). Your agent can’t answer until it’s fixed.`),
      LOCAL ? h('span', { class: 'small' }, 'Fix it in drop.pilldrops.com → Connections.')
        : h('button', { class: 'btn sm ink', type: 'button', onclick: () => openConnect(CLAUDE).then(ok => ok && toast('Saved. Start a new agent to use the new key.')) }, 'Fix key'))
  }
  renderChat(a)
  if (els.jobsTab === 'jobs') renderJobs(a)
  else renderActivity(a)
  voiceUi()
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
const needsYou = () => !LOCAL && vault.loaded && !claudeReady()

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
  if (!/x-api-key|authentication_error|invalid api key|missing_key|\b401\b/i.test(message || '')) return
  health.claude = { ok: false, text: shortError(message) }
  changed()
}

async function testAnthropic([key]) {
  const r = await fetch('https://api.anthropic.com/v1/models?limit=100', {
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' },
  })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(j.error?.message || `it answered ${r.status}`)
  return (j.data || []).some(m => /sonnet-5-5/.test(m.id)) ? 'Anthropic accepted it, and it can use Claude Sonnet 5.5.' : 'Anthropic accepted it.'
}

async function testGitHub([token]) {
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
function openConnect(c) {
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
      for (const input of inputs) input.value = ''
      if (!custom) health[c.id] = { ok: true, text: note === 'Saved.' ? 'Saved' : note }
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
  return h('div', { class: 'page conn-page' },
    h('div', { class: 'page-head' },
      h('div', { class: 'grow' }, h('h1', {}, 'Connections'), h('p', { class: 'muted', style: 'margin: 4px 0 0' }, 'What your agents can use. Saved sealed in your PillDrops vault: agents get them by name, and nobody can read them back.')),
      h('button', { class: 'btn', type: 'button', onclick: () => openConnect(null) }, icon('plus'), 'Add any key')),
    els.connBody)
}

function updateConnections() {
  const sig = JSON.stringify([vault.loaded, [...vault.names], health, settings.githubLogin])
  if (sig === els.connSig || !vault.loaded) return
  els.connSig = sig
  const tag = c => health[c.id]?.ok === false ? h('span', { class: 'tag stopped' }, 'Not working') : isConnected(c) ? h('span', { class: 'tag done' }, 'Connected') : null
  const sub = c => health[c.id]?.ok === false ? health[c.id].text
    : c.id === 'github' && isConnected(c) && settings.githubLogin ? `Signed in as @${settings.githubLogin} · can clone, push and open pull requests`
    : health[c.id]?.ok ? health[c.id].text
    : isConnected(c) ? 'In your vault as ' + c.env.filter(n => vault.names.has(n)).join(', ')
    : c.what
  const big = c => h('div', { class: 'conn-row card' }, logo(c),
    h('div', { class: 'grow' }, h('div', { class: 'row' }, h('b', {}, c.name), tag(c)), h('div', { class: 'small ' + (health[c.id]?.ok === false ? 'bad' : 'muted') }, sub(c))),
    c.check && isConnected(c) ? h('button', { class: 'btn sm', type: 'button', onclick: () => { delete health[c.id]; checkStored(c) } }, 'Test again') : null,
    h('button', { class: 'btn sm' + (isConnected(c) && health[c.id]?.ok !== false ? '' : ' ink'), type: 'button', onclick: () => openConnect(c) }, isConnected(c) ? 'Replace' : 'Connect'))
  const known = new Set(CONNECTORS.flatMap(c => [...c.env, ...c.fields.map(f => f[0])]))
  const others = [...vault.names].filter(n => !known.has(n)).sort()
  els.connBody.replaceChildren(...[
    needsYou() ? h('div', { class: 'alert' }, h('div', { class: 'grow' }, h('b', {}, '1 thing needs you: '),
      isConnected(CLAUDE) ? 'Anthropic rejected your Claude key, so agents can’t think.' : 'add a Claude key so agents can think.'),
    h('button', { class: 'btn sm ink', type: 'button', onclick: () => openConnect(CLAUDE) }, 'Fix it')) : null,
    h('h4', {}, 'Needed'), big(CLAUDE),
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

async function createAgent(attach) {
  const create = size => api('/v1/sandboxes', {
    method: 'POST',
    body: JSON.stringify({
      template: 'desktop', name: 'drop', ...size, storage_mb: 15360, timeout: 7200, port: PANEL_PORT,
      setup: [`git clone --depth 1 ${REPO} pd-repo`], start: 'cd pd-repo && bash start.sh', secret_refs: attach,
    }),
  })
  // 4 vCPUs keep the voice quick next to the browser; a smaller plan still gets an agent.
  let sb
  try {
    sb = await create({ vcpu: 4, memory_mb: 8192 })
  } catch (e) {
    if (!/plan/i.test(e.message)) throw e
    sb = await create({ vcpu: 2, memory_mb: 4096 })
  }
  if (!agents.has(sb.id)) agents.set(sb.id, new Agent({ ...sb, template: 'desktop', public_port: PANEL_PORT, created_at: new Date().toISOString() }))
  changed()
  return agents.get(sb.id)
}
const startError = e => /credit|balance/i.test(e.message) ? 'Your PillDrops account is out of credit. Add credit in PillDrops Billing, then try again.' : 'Could not start an agent: ' + e.message

// The keys a new agent gets: Claude, GitHub when connected, and the other vault keys picked.
function attachList(picked) {
  return [...CLAUDE.env, ...GITHUB.env].filter(n => vault.names.has(n)).concat(picked)
}

// One checklist row: a mark, a title, a line under it, and an action.
const checkRow = (mark, title, line, action, bad) => h('div', { class: 'check-row' },
  h('span', { class: 'mark m-' + mark }, mark === 'y' ? icon('check') : mark === 'x' ? '!' : ''),
  h('div', { class: 'grow' }, h('b', {}, title), h('div', { class: 'small ' + (bad ? 'bad' : 'muted') }, line)), action)

// The vault keys outside Claude and GitHub, as checkboxes remembered between agents.
function otherKeyPicks() {
  const names = [...vault.names].filter(n => !CLAUDE.env.includes(n) && !GITHUB.env.includes(n)).sort()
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
  return [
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
  const others = otherKeyPicks()
  const list = h('div', { class: 'checklist' })
  const hint = h('span', { class: 'small muted grow' })
  const err = h('div', { class: 'conn-status err', hidden: true })
  const start = h('button', { class: 'btn ink', type: 'button' }, 'Start agent')
  const draw = () => {
    list.replaceChildren(...keyRows(draw), ...[others.row(), others.chips()].filter(Boolean))
    start.disabled = !claudeReady()
    hint.textContent = claudeReady() ? 'Ready in about a minute.' : 'Connect Claude to start.'
  }
  const d = h('dialog', { class: 'conn' },
    h('div', { class: 'conn-head' }, h('div', { class: 'hero-orb', style: 'width: 44px; height: 44px; margin: 0' }),
      h('div', { class: 'grow' }, h('h2', {}, 'Start an agent'), h('div', { class: 'small muted' }, 'We check what it needs first, so it doesn’t fail later.')),
      h('button', { class: 'btn ghost icon', type: 'button', 'aria-label': 'Close', onclick: () => d.close() }, icon('x'))),
    list, err, h('div', { class: 'actions' }, hint, start))
  start.onclick = async () => {
    start.disabled = true
    settings.attach = others.picked()
    saveSettings()
    try {
      const a = await createAgent(attachList(others.picked()))
      d.close()
      location.hash = 'agent=' + a.id
    } catch (e) {
      err.hidden = false
      err.textContent = startError(e)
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

const STEPS = [['welcome', 'Welcome'], ['connect', 'Connect'], ['keys', 'Keys'], ['voice', 'Voice'], ['start', 'Start']]
let onboardStep = null
const onboarding = { agent: null, error: '', mic: null, picks: null }
function goStep(step) { onboardStep = step; route() }

function onboardView() {
  const step = view.id
  const at = STEPS.findIndex(([id]) => id === step)
  const bar = step === 'welcome' ? null : h('div', { class: 'ob-steps' }, ...STEPS.map(([id, label], i) => [
    i ? h('span', { class: 'ob-line' }) : null,
    h('span', { class: 'ob-step' + (i < at ? ' done' : i === at ? ' on' : '') }, h('i', {}, i < at ? '✓' : String(i + 1)), label)]).flat())
  return h('div', { class: 'ob' },
    h('div', { class: 'ob-top' }, h('div', { class: 'ob-brand' }, h('img', { src: 'icon.svg', alt: '' }), 'Drop'), bar || h('span', { class: 'grow' }),
      step === 'welcome' && !settings.key ? h('span', { class: 'small muted' }, 'Already set up? ', h('a', { href: '#', onclick: ev => { ev.preventDefault(); goStep('connect') } }, 'Sign in'))
        : h('a', { class: 'small', href: '#', onclick: ev => { ev.preventDefault(); $('dlgHelp').showModal() } }, 'Need help?')),
    h('div', { class: 'ob-body' }, ({ welcome: obWelcome, connect: obConnect, keys: obKeys, voice: obVoice, start: obStart })[step]()))
}

function obWelcome() {
  const feature = (ic, tone, title, text) => h('div', { class: 'ob-feature card' }, h('div', { class: 'logo t-' + tone }, icon(ic)), h('b', {}, title), h('div', { class: 'small muted' }, text))
  return h('div', { class: 'ob-hero' },
    h('div', { class: 'hero-orb', style: 'width: 110px; height: 110px' }),
    h('h1', {}, 'An assistant with its own computer'),
    h('p', { class: 'muted' }, 'Talk to it like a person. It works on your code and on its own desktop in the cloud, and you watch every step.'),
    h('div', { class: 'ob-features' },
      feature('mic', 'green', 'Just talk', 'It listens, answers in a few words, and you can talk over it.'),
      feature('git', 'peach', 'Works on your repos', 'Clones, fixes, runs tests and opens pull requests for you.'),
      feature('screen', 'violet', 'Uses a real desktop', 'Browses and clicks on its own screen. Record it or take over.')),
    h('div', { class: 'row center', style: 'margin-top: 28px' },
      h('button', { class: 'btn ink lg', type: 'button', onclick: () => goStep(settings.key ? 'keys' : 'connect') }, 'Get started'),
      h('span', { class: 'small muted' }, 'Takes about 2 minutes')))
}

function obCard(title, text, ...body) {
  return h('div', { class: 'ob-card card' }, h('h2', {}, title), h('p', { class: 'muted' }, text), ...body)
}

function obConnect() {
  const key = h('input', { type: 'password', autocomplete: 'off', placeholder: 'Paste your PillDrops API key', 'aria-label': 'PillDrops API key', spellcheck: false })
  const apiUrl = h('input', { type: 'url', placeholder: 'https://pilldrops.com', value: settings.api || '', 'aria-label': 'API URL' })
  const status = h('div', { class: 'conn-status', hidden: true })
  const go = h('button', { class: 'btn ink', type: 'submit' }, 'Continue')
  const show = (kind, text) => { status.hidden = false; status.className = 'conn-status ' + kind; status.textContent = text }
  if (settings.key) show('ok', 'Connected to PillDrops.')
  return h('form', { onsubmit: async ev => {
    ev.preventDefault()
    if (settings.key && !key.value.trim()) return goStep('keys')
    if (!key.value.trim()) return show('err', 'Paste your PillDrops API key first.')
    const before = { ...settings }
    settings.key = key.value.trim()
    settings.api = apiUrl.value.trim() || undefined
    go.disabled = true
    show('wait', 'Checking with PillDrops…')
    try {
      await api('/v1/sandboxes')
      await loadVault()
    } catch (e) {
      settings = before
      go.disabled = false
      return show('err', e.status === 401 ? 'PillDrops did not accept that key. Copy it again from the keys page.' : 'Could not reach PillDrops: ' + e.message)
    }
    saveSettings()
    loadedOnce = false
    await loadAgents()
    show('ok', `Connected · ${vault.names.size} key${vault.names.size === 1 ? '' : 's'} found in your vault`)
    setTimeout(() => {
      if (!agents.size) return goStep('keys')
      settings.onboarded = true
      saveSettings()
      onboardStep = null
      route()
    }, 900)
  } }, obCard('Connect your PillDrops account', 'Your agents run in your PillDrops account. This app needs a key to start and manage them.',
    h('div', { class: 'conn-step' }, h('span', { class: 'n' }, '1'), h('span', { class: 'grow' }, 'Open the API keys page in PillDrops'), h('a', { class: 'btn sm', href: 'https://pilldrops.com/dashboard/#/keys', target: '_blank', rel: 'noopener' }, 'Open PillDrops ↗')),
    h('div', { class: 'conn-step' }, h('span', { class: 'n' }, '2'), h('span', { class: 'grow' }, 'Create a key and copy it ', h('span', { class: 'muted' }, '(name it “Drop”)'))),
    h('div', { class: 'conn-step top' }, h('span', { class: 'n' }, '3'), h('div', { class: 'grow' }, h('div', { class: 'small', style: 'margin-bottom: 8px' }, 'Paste it here'), key, status,
      h('details', { class: 'small', style: 'margin-top: 10px' }, h('summary', { class: 'muted' }, 'Self-hosted PillDrops'), h('label', { class: 'field' }, 'API URL'), apiUrl))),
    h('div', { class: 'actions' }, h('span', { class: 'small muted grow' }, '🔒 The key stays in this browser and is only sent to PillDrops.'),
      h('button', { class: 'btn ghost', type: 'button', onclick: () => goStep('welcome') }, 'Back'), go)))
}

function obKeys() {
  const list = h('div', { class: 'checklist' })
  const go = h('button', { class: 'btn ink', type: 'button' }, 'Continue')
  const err = h('div', { class: 'conn-status err', hidden: true })
  const draw = () => {
    onboarding.picks = onboarding.picks || (vault.loaded ? otherKeyPicks() : null)
    list.replaceChildren(...(vault.loaded ? [...keyRows(draw), ...[onboarding.picks.row(), onboarding.picks.chips()].filter(Boolean)] : [h('div', { class: 'spinner dark' })]))
    go.disabled = !claudeReady()
  }
  els.obDraw = draw
  loadVault().then(() => { checkStored(CLAUDE); draw() }).catch(e => { err.hidden = false; err.textContent = 'Could not read your vault: ' + e.message })
  go.onclick = () => {
    if (!claudeReady()) return
    settings.attach = onboarding.picks.picked()
    saveSettings()
    // Start it now, so it boots while you check your voice.
    onboarding.error = ''
    onboarding.agent = null
    createAgent(attachList(onboarding.picks.picked()))
      .then(a => { onboarding.agent = a })
      .catch(e => { onboarding.error = startError(e) })
    goStep('voice')
  }
  draw()
  return obCard('What your agent can use', 'From your PillDrops vault. The agent gets these by name; the values never pass through this app.',
    list, err,
    h('div', { class: 'actions' }, h('a', { class: 'small grow', href: '#connections', onclick: () => { settings.onboarded = true; saveSettings(); onboardStep = null } }, 'More connections'),
      h('button', { class: 'btn ghost', type: 'button', onclick: () => goStep('connect') }, 'Back'), go))
}

function stopMicTest() {
  const m = onboarding.mic
  onboarding.mic = null
  if (m) { m.stream.getTracks().forEach(t => t.stop()); m.ctx.close(); cancelAnimationFrame(m.raf); m.rec?.abort() }
}

function obVoice() {
  const meter = h('div', { class: 'ob-meter' }, ...Array.from({ length: 9 }, () => h('i')))
  const heard = h('div', { class: 'ob-heard' })
  const status = h('div', { class: 'conn-status', hidden: true })
  const orb = h('button', { class: 'ob-orb', type: 'button', title: 'Test my microphone' }, icon('mic'))
  const show = (kind, text) => { status.hidden = false; status.className = 'conn-status ' + kind; status.textContent = text }
  const test = async () => {
    if (onboarding.mic) return
    voice.unlocked = true
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } })
      const ctx = new AudioContext()
      const an = ctx.createAnalyser()
      an.fftSize = 512
      ctx.createMediaStreamSource(stream).connect(an)
      const buf = new Float32Array(an.fftSize)
      let loudFor = 0
      const m = onboarding.mic = { stream, ctx }
      const tick = () => {
        an.getFloatTimeDomainData(buf)
        const rms = Math.sqrt(buf.reduce((s, x) => s + x * x, 0) / buf.length)
        meter.style.setProperty('--lvl', Math.min(1, rms * 12).toFixed(2))
        loudFor = rms > 0.03 ? loudFor + 1 : Math.max(0, loudFor - 1)
        if (loudFor > 20 && !m.ok) { m.ok = true; show('ok', 'Heard you clearly.') }
        m.raf = requestAnimationFrame(tick)
      }
      tick()
      if (Recognition) {
        const rec = m.rec = new Recognition()
        rec.lang = navigator.language || 'en-US'
        rec.interimResults = true
        rec.continuous = true
        rec.onresult = ev => { heard.textContent = '“' + [...ev.results].map(r => r[0].transcript).join(' ').trim() + '”' }
        rec.onerror = () => {}
        try { rec.start() } catch { /* already running */ }
      }
      orb.classList.add('on')
      show('wait', 'Say: “Hi, can you hear me?”')
    } catch {
      show('err', 'The microphone is blocked. Allow it for this site in the address bar, or type instead.')
    }
  }
  orb.onclick = test
  const voices = [['af_heart', 'Heart'], ['af_bella', 'Bella'], ['am_michael', 'Michael'], ['bf_emma', 'Emma (UK)'], ['bm_george', 'George (UK)']]
  const chips = h('div', { class: 'ob-voices' }, ...voices.map(([id, label]) => h('button', { type: 'button', class: 'ob-voice' + ((settings.voiceName || 'af_heart') === id ? ' on' : ''), onclick: ev => {
    settings.voiceName = id
    saveSettings()
    for (const b of chips.children) b.classList.toggle('on', b === ev.currentTarget)
    sampleVoice(id)
  } }, icon('speaker'), label)))
  els.obAgentLine = h('div', { class: 'ob-agent-line' })
  const leave = next => { stopMicTest(); goStep(next) }
  return obCard('Let’s check your voice', 'Tap the orb and allow the microphone, then say something. You can talk to your agent like this all the time.',
    h('div', { class: 'ob-voice-test' }, orb, meter, heard, status),
    h('div', { class: 'small muted', style: 'margin: 6px 0 10px; text-align: center' }, 'Pick how it sounds'), chips,
    els.obAgentLine,
    h('div', { class: 'actions' }, h('a', { class: 'small grow', href: '#', onclick: ev => { ev.preventDefault(); settings.listen = false; voice.want = false; saveSettings(); leave('start') } }, 'I’ll type instead'),
      h('button', { class: 'btn ghost', type: 'button', onclick: () => leave('keys') }, 'Back'),
      h('button', { class: 'btn ink', type: 'button', onclick: () => { settings.listen = true; voice.want = true; saveSettings(); leave('start') } }, 'Continue')))
}

// A voice sample, recorded from the agents' own voice (Kokoro), so it plays before any agent is up.
let samplePlaying = null
function sampleVoice(id) {
  samplePlaying?.pause()
  samplePlaying = new Audio(`voices/${id}.mp3`)
  samplePlaying.play().catch(() => {})
}

function obStart() {
  els.obList = h('div', { class: 'checklist' })
  els.obFill = h('div', { class: 'ob-fill' })
  els.obErr = h('div', { class: 'conn-status err', hidden: true })
  els.obOpen = h('button', { class: 'btn ink', type: 'button', onclick: () => {
    const a = onboarding.agent
    if (!a) return
    settings.onboarded = true
    settings.tourPending = true
    saveSettings()
    onboardStep = null
    location.hash = 'agent=' + a.id
  } }, 'Open my agent')
  els.obRetry = h('button', { class: 'btn', type: 'button', hidden: true, onclick: () => goStep('keys') }, 'Back to keys')
  return h('div', { class: 'ob-start' },
    h('div', { class: 'ob-card card' },
      h('div', { class: 'row', style: 'gap: 16px; flex-wrap: nowrap' }, h('div', { class: 'hero-orb', style: 'width: 56px; height: 56px; margin: 0' }),
        h('div', {}, els.obTitle = h('h2', { style: 'margin: 0' }, 'Starting your agent'), els.obSub = h('div', { class: 'muted' }, 'Ready in about a minute. You can leave; it keeps going.'))),
      h('div', { class: 'ob-bar' }, els.obFill), els.obList, els.obErr,
      h('div', { class: 'actions' }, h('span', { class: 'grow' }), els.obRetry, els.obOpen)),
    h('div', { class: 'ob-side' },
      h('div', { class: 'card pad' }, h('b', {}, 'While you wait, things to say'),
        ...['“How many open pull requests are on my repo?”', '“Fix the failing test and open a pull request.”', '“Open the news and read me the top story.”'].map(t => h('div', { class: 'ob-say' }, t))),
      h('div', { class: 'ob-install install-btn', hidden: !canInstall() }, h('div', { class: 'grow' }, h('b', {}, 'Install the app'), h('div', { class: 'small' }, 'Open it from your dock or home screen.')),
        h('button', { class: 'btn sm', type: 'button', onclick: install }, 'Install'))))
}

function updateOnboard() {
  if (els.obDraw && view.id === 'keys') els.obDraw()
  const a = onboarding.agent
  if (view.id === 'voice' && els.obAgentLine) {
    els.obAgentLine.textContent = onboarding.error || (a ? (a.connected ? 'Your agent is up. Finishing its voice…' : 'Your agent is starting in the background…') : 'Starting your agent in the background…')
    els.obAgentLine.classList.toggle('bad', !!onboarding.error)
  }
  if (view.id !== 'start' || !els.obList) return
  const steps = [['Computer started', !!a], ['Assistant installed', !!a?.connected], ['Natural voice ready', !!a?.voiceReady]]
  const done = steps.filter(([, d]) => d).length
  els.obFill.style.width = Math.max(8, done / steps.length * 100) + '%'
  if (done === steps.length) { els.obTitle.textContent = 'Your agent is ready'; els.obSub.textContent = 'Open it and just talk.' }
  const sig = JSON.stringify([steps, onboarding.error])
  if (sig === els.obSig) return
  els.obSig = sig
  els.obList.replaceChildren(...steps.map(([label, d], i) => checkRow(d ? 'y' : steps.slice(0, i).every(([, x]) => x) && !onboarding.error ? 'now' : 'o', label, '', null)))
  els.obErr.hidden = !onboarding.error
  els.obErr.textContent = onboarding.error
  els.obRetry.hidden = !onboarding.error
  els.obOpen.disabled = !a
}

// The agent's own voice service is polled while onboarding, since no agent page is open yet.
setInterval(async () => {
  const a = onboarding.agent
  if (view.name !== 'onboard' || !a?.base || a.voiceReady) return
  try { a.voiceReady = !!(await (await fetch(a.url('/voice/status'))).json()).ready } catch { /* not up yet */ }
}, 4000)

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

// ---------------------------------------------------------------- updates

const APP_VERSION = '1.5.0'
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
route()
