// Freefall Control: runs and drives Freefall agents on PillDrops.
// Each agent is a PillDrops desktop sandbox running this repo's control panel
// (panel/panel.py). The PillDrops API key stays in this browser and goes only to
// the PillDrops API; each agent is reached with a short-lived access token.

const $ = id => document.getElementById(id)
const STORE = 'freefall-control'
const PANEL_PORT = 8080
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
    try {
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
    es.onopen = () => { this.connected = true; this.everConnected = true; this.since = nowSec() - 3; changed(this) }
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

  url(path, extra = '') { return `${this.base}${path}?token=${encodeURIComponent(this.token)}${extra}` }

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
      case 'error': this.addLog('error: ' + (e.message || e.code), 'err'); break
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
      case 'chat_error': this.chat.push({ role: 'error', text: e.message }); break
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
    voice.queue.push({ clip, gen })
    if (!voice.playing) playNext()
  } else if (window.speechSynthesis) {
    const u = new SpeechSynthesisUtterance(text)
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

async function newAgent() {
  try {
    const secrets = await api('/v1/secrets')
    const names = (Array.isArray(secrets) ? secrets : secrets.secrets || []).map(s => s.name)
    if (!names.includes('ANTHROPIC_API_KEY')) {
      if (!await askForModelKey()) return
      secrets.push({ name: 'ANTHROPIC_API_KEY' })
    }
    const attach = await pickSecrets(Array.isArray(secrets) ? secrets : secrets.secrets || [])
    if (!attach) return
    toast('Starting a new agent… it is ready in about a minute.')
    const create = size => api('/v1/sandboxes', {
      method: 'POST',
      body: JSON.stringify({
        template: 'desktop', name: 'freefall', ...size, storage_mb: 15360, timeout: 7200, port: PANEL_PORT,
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
      toast('Your plan allows 2 vCPUs, so the voice will answer a little slower.')
    }
    if (!agents.has(sb.id)) agents.set(sb.id, new Agent({ ...sb, template: 'desktop', public_port: PANEL_PORT, created_at: new Date().toISOString() }))
    location.hash = 'agent=' + sb.id
  } catch (e) {
    toast('Could not start an agent: ' + e.message, true)
  }
}

// Which vault keys the new agent gets, by name; the values never pass through this app.
function pickSecrets(secrets) {
  return new Promise(resolve => {
    const d = $('dlgNew')
    const looksGit = n => /git|github|^gh_/i.test(n)
    const boxes = secrets.map(s => {
      const required = s.name === 'ANTHROPIC_API_KEY'
      const auto = s.auto_inject || s.autoInject
      const on = required || auto || (settings.attach ? settings.attach.includes(s.name) : looksGit(s.name))
      const box = h('input', { type: 'checkbox', checked: on, disabled: required || auto, value: s.name })
      const note = required ? 'needed: the model key' : auto ? 'every sandbox gets this one' : looksGit(s.name) ? 'lets it use git and GitHub as you' : ''
      return { box, row: h('label', { class: 'pick' }, box, h('span', {}, h('b', {}, s.name), note ? h('span', { class: 'small muted' }, ' · ' + note) : null)) }
    })
    $('newList').replaceChildren(...boxes.map(b => b.row))
    $('newCancel').onclick = () => { d.close(); resolve(null) }
    $('newStart').onclick = () => {
      const picked = boxes.filter(b => b.box.checked && !b.box.disabled || b.box.value === 'ANTHROPIC_API_KEY').map(b => b.box.value)
      settings.attach = picked
      saveSettings()
      d.close()
      resolve(picked)
    }
    d.showModal()
  })
}

function askForModelKey() {
  return new Promise(resolve => {
    const d = $('dlgKey')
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
  toast(voice.want ? 'Listening. Just talk.' : 'Voice is off.')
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

function voiceToggle() {
  const s = voiceState().key
  if (s === 'speaking') return stopSpeaking()
  if (s === 'wait') return unlockVoice()
  setListening(s === 'off')
}

function voiceButton() {
  return h('button', { class: 'orb voice-btn', type: 'button', onclick: voiceToggle })
}

function voiceUi() {
  const s = voiceState()
  const busy = voiceAgent()?.thinking || voiceAgent()?.active
  for (const b of document.querySelectorAll('.voice-btn')) {
    // The big orb shows the agent at work even with the microphone off.
    const key = busy && (s.key === 'on' || (s.key === 'off' && b.classList.contains('big-orb'))) ? 'thinking' : s.key
    if (b.dataset.v !== key && !b.classList.contains('big-orb')) b.replaceChildren(icon(key === 'speaking' ? 'speaker' : key === 'off' || key === 'none' ? 'mic-off' : 'mic'))
    b.dataset.v = key
    if (b.parentElement?.classList.contains('orb-wrap')) b.parentElement.dataset.v = key // its glow takes the same colour
    b.disabled = key === 'none'
    b.title = s.text
    b.setAttribute('aria-label', s.text)
  }
  for (const t of document.querySelectorAll('.voice-text')) t.textContent = s.hint
  $('tapToTalk').hidden = !(voice.want && !voice.unlocked && settings.key)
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
setInterval(async () => {
  const a = voiceAgent()
  if (!a?.base || document.hidden) return
  try {
    const j = await (await fetch(a.url('/voice/status'))).json()
    if (!!j.ready !== !!a.voiceReady) { a.voiceReady = !!j.ready; listenStart() }
  } catch { /* not up yet */ }
}, 5000)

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
  if (ev.key === '/' && !typing() && composer) { ev.preventDefault(); composer.input.focus() }
  if (ev.key === 'Escape' && voice.speaking) stopSpeaking()
})

// ---------------------------------------------------------------- views

let view = { name: 'none', id: null }
let els = {} // elements of the mounted view

function route() {
  if (!settings.key) return mount({ name: 'setup' })
  if (!loadedOnce) { loadAgents(); return mount({ name: 'loading' }) }
  const m = location.hash.match(/^#agent=(sb-[\w-]+)$/)
  if (m && agents.has(m[1])) return mount({ name: 'agent', id: m[1] })
  if (m) { location.hash = 'all'; return }
  if (!agents.size) return mount({ name: 'empty' })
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
    $('view').replaceChildren(({ setup: setupView, loading: loadingView, empty: emptyView, overview: overviewView, agent: agentView })[v.name]())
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
setInterval(() => { if (view.name === 'agent' || view.name === 'overview') update() }, 1000)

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
function renderNav() {
  const list = sortedAgents()
  const sig = JSON.stringify([view.name, view.id, !!settings.key, list.map(a => [a.id, a.name, a.status().key, agentLine(a)])])
  if (sig === navSig) return
  navSig = sig
  document.body.classList.toggle('signed-out', !settings.key)
  const nav = $('nav')
  if (!settings.key) return nav.replaceChildren()
  nav.replaceChildren(...[
    list.length > 1 ? h('button', { class: 'nav-item' + (view.name === 'overview' ? ' on' : ''), type: 'button', onclick: () => { location.hash = 'all' } },
      icon('grid'), h('div', {}, h('div', { class: 't' }, 'All agents'), h('div', { class: 'sub' }, `${list.length} agents · ${list.filter(a => a.active || a.thinking).length} busy`))) : null,
    list.length ? h('div', { class: 'nav-title' }, 'Your agents') : null,
    ...list.map(a => h('button', { class: 'nav-item' + (view.id === a.id ? ' on' : ''), type: 'button', onclick: () => { location.hash = 'agent=' + a.id } },
      h('span', { class: 'pill bare s-' + (a.thinking && a.connected ? 'thinking' : a.status().key) }, h('span', { class: 'dot' })),
      h('div', {}, h('div', { class: 't' }, a.name), h('div', { class: 'sub' }, agentLine(a))))),
    list.length ? null : h('p', { class: 'small muted', style: 'padding: 8px' }, 'No agents yet.'),
  ].filter(Boolean))
}

function openSidebar() { $('sidebar').classList.add('open'); $('scrim').classList.add('open') }
function closeSidebar() { $('sidebar').classList.remove('open'); $('scrim').classList.remove('open') }
$('menuBtn').onclick = openSidebar
$('scrim').onclick = closeSidebar
$('newBtn').onclick = newAgent
$('helpBtn').onclick = () => $('dlgHelp').showModal()
$('settingsBtn').onclick = () => {
  $('settingsWho').textContent = settings.key ? `Signed in to ${apiBase()}. Your API key is stored in this browser only.` : 'Not signed in.'
  $('setSpeak').checked = settings.speak
  $('setNotify').checked = settings.notify
  $('setVoice').value = settings.voiceName || 'af_heart'
  $('dlgSettings').showModal()
}
$('setVoice').onchange = e => { settings.voiceName = e.target.value; saveSettings(); speak('This is how I sound.') }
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
window.addEventListener('appinstalled', () => { installPrompt = null; installUi(); toast('Installed. Open Freefall from your apps.') })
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

// Setup ------------------------------------------------------------------

function setupView() {
  const key = h('input', { type: 'password', autocomplete: 'off', placeholder: 'Paste your PillDrops API key', 'aria-label': 'PillDrops API key' })
  const apiUrl = h('input', { type: 'url', placeholder: 'https://pilldrops.com', value: settings.api || '', 'aria-label': 'API URL' })
  const err = h('p', { class: 'small', style: 'color: var(--bad); min-height: 1.5em; margin: 6px 0' })
  const go = h('button', { class: 'btn primary lg block', type: 'submit' }, 'Sign in')
  return h('div', { class: 'page' }, h('div', { class: 'hero' },
    heroOrb(),
    h('h1', {}, 'Talk to your ', h('span', { class: 'grad' }, 'agents')),
    h('p', { class: 'muted' }, 'Each agent is a computer in the cloud. Tell it what you need: it works on your GitHub repositories and its own desktop, and you watch it happen.'),
    h('form', { class: 'card pad', style: 'text-align:left; margin-top: 24px', onsubmit: async ev => {
      ev.preventDefault()
      if (!key.value.trim()) return (err.textContent = 'Paste an API key first.')
      const before = { ...settings }
      settings.key = key.value.trim()
      settings.api = apiUrl.value.trim() || undefined
      go.disabled = true
      try {
        await api('/v1/sandboxes')
      } catch (e) {
        settings = before
        go.disabled = false
        return (err.textContent = e.status === 401 ? 'That key was not accepted.' : 'Could not reach PillDrops: ' + e.message)
      }
      saveSettings()
      route()
    } },
      h('label', { class: 'field' }, 'PillDrops API key'), key,
      h('p', { class: 'small muted', style: 'margin: 8px 0 0' }, 'No key yet? ', h('a', { href: 'https://pilldrops.com/dashboard/#/keys', target: '_blank', rel: 'noopener' }, 'Create one in PillDrops'), '. It stays in this browser and is sent only to PillDrops.'),
      err, go,
      h('details', { class: 'small', style: 'margin-top:12px' }, h('summary', { class: 'muted' }, 'Self-hosted PillDrops'), h('label', { class: 'field' }, 'API URL'), apiUrl)),
    h('div', { class: 'row center', style: 'margin-top: 16px' }, installButton('btn'))))
}

function heroOrb() {
  return h('div', { class: 'orb-wrap', style: 'width: 132px; margin: 0 auto', 'data-v': 'speaking' }, h('div', { class: 'big-orb brand', 'data-v': 'speaking' }))
}

function loadingView() {
  return h('div', { class: 'page' }, h('div', { class: 'hero' }, h('div', { class: 'spinner dark' }), h('div', { class: 'muted' }, 'Loading your agents…')))
}

function emptyView() {
  return h('div', { class: 'page' }, h('div', { class: 'hero' },
    heroOrb(),
    h('h1', {}, 'Start your ', h('span', { class: 'grad' }, 'agent')),
    h('p', { class: 'muted' }, 'It gets its own computer in the cloud and is ready in about a minute. Then just talk to it.'),
    listError ? h('p', { style: 'color: var(--bad)' }, listError) : null,
    h('div', { class: 'row center', style: 'margin-top: 22px' },
      h('button', { class: 'btn primary lg', type: 'button', onclick: newAgent }, icon('plus'), 'Start an agent'), installButton()),
    h('p', { class: 'small' }, h('a', { href: '#', onclick: ev => { ev.preventDefault(); $('dlgHelp').showModal() } }, 'How it works'))))
}

// The message box with the voice button, shared by the agent page and All agents.
function composerBox(input, send, ...extra) {
  return h('div', { class: 'composer' },
    h('form', { onsubmit: ev => { ev.preventDefault(); send(input.value); input.value = '' } },
      voiceButton(),
      h('div', { class: 'field' }, input, ...extra, h('button', { class: 'btn primary send', type: 'submit', 'aria-label': 'Send' }, icon('send')))),
    h('div', { class: 'hint voice-text' }))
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
    h('div', { class: 'card' }, composerBox(input, submit, target)),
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
      t = { img: h('img', { alt: 'Live view of ' + a.name }), pillBox: h('span'), name: h('span'), what: h('div', { class: 'what' }), stop: h('button', { class: 'btn sm stop', type: 'button', onclick: () => stopTask(a) }, icon('stop'), 'Stop') }
      t.root = h('div', { class: 'card tile' },
        h('div', { class: 'shot', onclick: open, title: 'Open ' + a.name }, t.img, t.pillBox),
        h('div', { class: 'body' },
          h('div', { class: 'name' }, t.name, h('span', { class: 'spacer' }), t.stop, h('button', { class: 'btn sm', type: 'button', onclick: open }, 'Open')),
          t.what,
          h('form', { class: 'mini', onsubmit: ev => { ev.preventDefault(); request(a, input.value); input.value = '' } }, input, h('button', { class: 'btn primary send', type: 'submit', 'aria-label': 'Send' }, icon('send')))))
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
  const input = h('input', { type: 'text', autocomplete: 'off', placeholder: 'Message ' + a.name + '…', 'aria-label': 'Message' })
  composer = { input, submit: text => request(a, text) }
  els.input = input
  els.side = 'tasks'
  els.pane = 'main'
  els.seen = 0
  els.openSteps = new Set()
  els.openTools = new Set()
  const item = (ic, label, fn, cls) => h('button', { type: 'button', class: cls || '', onclick: () => { closeMenus(); fn() } }, icon(ic), label)
  const menu = () => {
    const list = h('div', { class: 'card menu-list', hidden: true },
      item('film', 'Recordings', () => showRecordings(a)),
      item('hand', 'Take control of the desktop', () => takeControl(a)),
      item('edit', 'Rename', () => rename(a)),
      item('chat', 'New conversation', async () => { if (await confirmBox('The agent forgets this conversation. Its desktop and files stay as they are.', 'New conversation')) a.post('/chat/clear') }),
      h('hr'),
      item('stop', 'Stop everything and clear the queue', () => stopAll(a)),
      item('trash', 'Delete agent', () => deleteAgent(a), 'danger'))
    return h('div', { class: 'menu' },
      h('button', { class: 'btn icon ghost', type: 'button', 'aria-label': 'More', onclick: ev => { ev.stopPropagation(); const open = list.hidden; closeMenus(); list.hidden = !open } }, icon('more')),
      list)
  }
  const stopBtn = () => h('button', { class: 'btn sm stop', type: 'button', title: 'Stop what it is doing', onclick: () => stopTask(a) }, icon('stop'), 'Stop')
  els.stops = [stopBtn(), stopBtn()]
  $('mobileActions').replaceChildren(els.stops[1], menu())
  // Voice and Chat switch the conversation; on a phone, Screen shows the desktop instead.
  const modeBtn = id => h('button', { type: 'button', 'data-k': id, onclick: () => {
    if (id === 'screen') els.pane = 'screen'
    else {
      els.pane = 'main'
      settings.mode = id
      saveSettings()
      els.chatSig = ''
      els.forceEnd = true
    }
    update()
  } }, icon({ voice: 'wave', chat: 'chat', screen: 'screen' }[id]), { voice: 'Voice', chat: 'Chat', screen: 'Screen' }[id])
  els.screenDot = h('span', { class: 'pill bare s-working' }, h('span', { class: 'dot' }))
  els.segs = [h('div', { class: 'seg', role: 'tablist' }, modeBtn('voice'), modeBtn('chat')),
    h('div', { class: 'seg panes', role: 'tablist' }, modeBtn('voice'), modeBtn('chat'), modeBtn('screen'))]
  els.segs[1].lastChild.append(els.screenDot)
  els.name = h('h1', { title: 'Rename', onclick: () => rename(a) })
  els.pill = h('span')
  els.meta = h('span', { class: 'small muted meta' })

  els.bigOrb = h('button', { class: 'big-orb voice-btn', type: 'button', onclick: voiceToggle })
  els.vState = h('div', { class: 'v-state' })
  els.vYou = h('div', { class: 'v-you' })
  els.vBot = h('div', { class: 'v-bot' })
  els.vNow = h('div', { class: 'v-now' })
  els.vReady = h('div')
  els.vTip = h('div', { class: 'small muted' }, 'Just talk. Try “How many open pull requests are on owner/repo?”')
  els.vMute = h('button', { class: 'btn', type: 'button', onclick: () => setListening(!voice.want) })
  els.voiceView = h('div', { class: 'voice-view' },
    h('div', { class: 'orb-wrap' }, els.bigOrb), els.vState, els.vYou, els.vBot, els.vNow, els.vReady, els.vTip,
    h('div', { class: 'v-controls' }, els.vMute,
      h('button', { class: 'btn', type: 'button', onclick: () => els.segs[0].children[1].click() }, icon('keyboard'), 'Type instead')))
  els.chatBody = h('div', { class: 'chat-scroll' })
  els.chatWrap = h('div', { class: 'chat-wrap' }, els.chatBody, composerBox(input, composer.submit))

  els.rec = h('button', { class: 'btn ghost sm', type: 'button', title: 'Record the desktop as a video', onclick: () => toggleRecord(a) })
  els.pip = h('button', { class: 'btn ghost sm', type: 'button', title: 'Keep a small live window on top', onclick: () => openPip(a).catch(e => toast('Picture-in-picture failed: ' + e.message, true)) })
  els.img = h('img', { alt: 'Live view of ' + a.name })
  els.overlay = h('div', { class: 'overlay' })
  els.live = h('span', { class: 'live' })
  els.caption = h('div', { class: 'caption', 'aria-live': 'polite' })
  els.sideBody = h('div', { class: 'side-scroll' })
  const sideBtn = (id, label) => h('button', { type: 'button', 'data-k': id, onclick: () => { els.side = id; els.sideSig = ''; update() } }, label)
  els.sideTabs = h('div', { class: 'seg', role: 'tablist' }, sideBtn('tasks', 'Desktop jobs'), sideBtn('log', 'Activity'))
  els.body = h('div', { class: 'agent-body' },
    h('div', { class: 'card convo' }, els.voiceView, els.chatWrap),
    h('div', { class: 'screen-col' },
      h('div', { class: 'card screen-card' },
        h('div', { class: 'screen' }, els.img, els.live, els.caption, els.overlay),
        h('div', { class: 'screen-bar' }, els.rec, els.pip,
          h('button', { class: 'btn ghost sm', type: 'button', title: 'Use the desktop yourself', onclick: () => takeControl(a) }, icon('hand'), h('span', { class: 'lbl' }, 'Take control')))),
      h('div', { class: 'card side-panel' }, els.sideTabs, els.sideBody)))
  return h('div', { class: 'agent' },
    h('div', { class: 'agent-head' }, els.name, els.pill, els.meta, h('span', { class: 'spacer' }), els.segs[0], els.stops[0], menu()),
    els.segs[1], els.body)
}

function updateAgent() {
  const a = agents.get(view.id)
  if (!a) return
  const s = a.status()
  const mode = settings.mode === 'chat' ? 'chat' : 'voice'
  els.name.textContent = a.name
  els.pill.replaceChildren(pillFor(a))
  els.meta.textContent = [a.queue.length ? `${a.queue.length} queued` : '', left(a.info.expires_at)].filter(Boolean).join(' · ')
  for (const b of els.stops) b.hidden = !a.active && !a.thinking
  els.rec.className = 'btn ghost sm' + (a.recording ? ' rec-on' : '')
  els.rec.replaceChildren(icon('rec'), h('span', { class: a.recording ? '' : 'lbl' }, a.recording ? 'Stop recording' : 'Record'))
  els.rec.disabled = !a.connected
  els.pip.replaceChildren(icon('pip'), h('span', { class: 'lbl' }, pip?.agent === a ? 'Close PiP' : 'Picture-in-picture'))
  els.live.className = 'live' + (a.recording ? ' rec' : '')
  els.live.hidden = !a.connected || !a.screen
  els.live.replaceChildren(h('span', { class: 'dot' }), a.recording ? 'Rec ' + dur(nowSec() - a.recSince) : 'Live')
  if (a.screen && els.img.src !== a.screen) els.img.src = a.screen
  const cap = a.caption()
  const capText = cap ? cap.task + '\n' + cap.step : ''
  if (capText !== els.capText) {
    els.capText = capText
    els.caption.replaceChildren(...(cap ? [h('b', {}, cap.task), cap.step] : []))
  }
  els.overlay.hidden = a.connected && !!a.screen
  els.overlay.replaceChildren(h('div', {},
    a.gone ? 'This agent no longer exists.' : [h('div', { class: 'spinner' }), s.text === 'Starting' ? 'Getting ready… the first start takes about a minute.' : !a.connected ? s.text + '…' : 'Loading the screen…']))
  $('mobileTitle').textContent = a.name
  $('mobilePill').replaceChildren(pillFor(a))
  els.body.dataset.pane = els.pane
  for (const seg of els.segs) for (const b of seg.children) b.classList.toggle('on', b.dataset.k === 'screen' ? els.pane === 'screen' : els.pane === 'main' && b.dataset.k === mode)
  els.screenDot.hidden = !a.active
  els.voiceView.hidden = mode !== 'voice'
  els.chatWrap.hidden = mode !== 'chat'
  for (const b of els.sideTabs.children) b.classList.toggle('on', b.dataset.k === els.side)
  if (mode === 'voice') updateVoiceView(a)
  else renderChat(a)
  if (els.side === 'tasks') renderTasks(a)
  else renderActivity(a)
  voiceUi()
}

// Voice mode: the orb, the last thing you said, the reply, and what it is doing right now.
function updateVoiceView(a) {
  const v = voiceState()
  const working = a.thinking || !!a.active
  els.vState.textContent = v.key === 'speaking' ? 'Speaking' : working ? 'Working' : v.key === 'hearing' ? v.text : !a.connected ? (a.status().text === 'Starting' ? 'Getting ready' : a.status().text) : v.text
  const lastUser = [...a.chat].reverse().find(c => c.role === 'user')
  const lastBot = [...a.chat].reverse().find(c => c.role === 'assistant')
  els.vYou.textContent = lastUser ? lastUser.text : ''
  const bot = a.draft?.text || lastBot?.text || (a.connected ? 'What should I do?' : a.status().text === 'Starting' ? 'Getting ready…' : a.status().text + '…')
  const key = a.draft ? 'd' + a.draft.mid : 'm' + a.chat.indexOf(lastBot)
  if (key !== els.vKey) {
    els.vKey = key
    els.vBot.classList.remove('swap')
    void els.vBot.offsetWidth // restart the animation
    els.vBot.classList.add('swap')
  }
  if (els.vBot.textContent !== bot) els.vBot.textContent = bot
  const results = new Set(a.chat.filter(c => c.role === 'tool_result').map(c => c.tid))
  const running = a.thinking && [...a.chat].reverse().find(c => c.role === 'tool' && !results.has(c.tid))
  const t = a.activeTask()
  const now = running ? toolLabel(running)[1] : t ? 'Desktop: ' + (t.steps.at(-1)?.line || t.title) : ''
  els.vNow.hidden = !now
  if (now && els.vNow.textContent !== now) els.vNow.replaceChildren(h('span', { class: 'spinner' }), h('span', {}, now))
  els.vReady.replaceChildren(...[readySteps(a)].filter(Boolean))
  els.vTip.hidden = !a.connected || a.chat.length > 0
  els.vMute.replaceChildren(icon(voice.want ? 'mic-off' : 'mic'), voice.want ? 'Mute' : 'Unmute')
}

function toolLabel(item) {
  const i = item.input || {}
  if (item.name === 'shell') return ['term', 'Ran ' + String(i.command || '').split('\n')[0].slice(0, 90)]
  if (item.name === 'computer_task') return ['screen', 'Desktop: ' + String(i.task || '')]
  if (item.name === 'look_at_screen') return ['eye', 'Looked at the screen']
  if (item.name === 'stop_computer_task') return ['stop', 'Stopped the desktop job']
  return ['gear', item.name]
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
    els.input.value = text
    els.input.focus()
    const at = text.indexOf('owner/repo')
    if (at >= 0) els.input.setSelectionRange(at, at + 10)
  }
  const ready = a.connected && a.voiceReady
  return h('div', { class: 'welcome' },
    h('h2', {}, ready ? 'What should I do?' : a.connected ? 'Almost ready' : 'Getting ready…'),
    h('p', { class: 'muted' }, a.connected ? 'Just talk, or type below. I work on your GitHub repositories, use my desktop, and answer questions.' : 'This takes about a minute the first time.'),
    readySteps(a),
    a.connected ? h('div', { class: 'ideas' }, ...IDEAS.map(([ic, title, text]) =>
      h('button', { class: 'idea', type: 'button', onclick: () => fill(text) }, h('b', {}, icon(ic), title), h('span', {}, text)))) : null)
}

function renderChat(a) {
  const body = els.chatBody
  const sig = JSON.stringify([a.chat.length, a.draft?.text.length, a.thinking, a.connected, !!a.voiceReady, [...els.openTools]])
  if (sig === els.chatSig) return
  els.chatSig = sig
  const atEnd = body.scrollTop + body.clientHeight >= body.scrollHeight - 40
  const results = new Map(a.chat.filter(c => c.role === 'tool_result').map(c => [c.tid, c]))
  const toggle = id => ev => { if (ev.target.open) els.openTools.add(id); else els.openTools.delete(id); els.chatSig = '' }
  const toolRow = c => {
    const r = results.get(c.tid)
    const [ic, label] = toolLabel(c)
    const state = !r ? 'run' : r.ok ? 'ok' : 'bad'
    const full = c.name === 'shell' ? String(c.input?.command || '') : ''
    return h('details', { class: 'tool t-' + state, open: els.openTools.has(c.tid), ontoggle: toggle(c.tid) },
      h('summary', {}, icon(ic), h('span', { class: 'tl' }, label), h('span', { class: 'ts' }, state === 'run' ? 'running…' : state === 'ok' ? 'done' : 'failed')),
      full.includes('\n') || full.length > 90 ? h('pre', {}, full) : null,
      r && r.output && r.output !== 'screenshot' ? h('pre', {}, r.output) : null)
  }
  // Steps between two messages fold into one line, like a chat assistant shows its work.
  const out = []
  let steps = []
  const flush = () => {
    if (steps.length === 1) out.push(toolRow(steps[0]))
    else if (steps.length) {
      const id = 'g' + steps[0].tid
      const last = steps.at(-1)
      const running = !results.has(last.tid)
      out.push(h('details', { class: 'tool group t-' + (running ? 'run' : 'ok'), open: els.openTools.has(id), ontoggle: toggle(id) },
        h('summary', {}, icon(toolLabel(last)[0]), h('span', { class: 'tl' }, running ? toolLabel(last)[1] : `Worked · ${steps.length} steps`), h('span', { class: 'ts' }, running ? `step ${steps.length}…` : 'done')),
        h('div', { class: 'group-body' }, ...steps.map(toolRow))))
    }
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
  else if (a.thinking) out.push(h('div', { class: 'msg bot typing', 'aria-label': 'Working' }, h('span'), h('span'), h('span')))
  out.forEach((node, i) => { if (i >= els.seen) node.classList.add('enter') })
  els.seen = out.length
  if (!out.length) out.push(welcome(a))
  body.replaceChildren(...out)
  if (atEnd || a.draft || els.forceEnd) body.scrollTop = body.scrollHeight
  els.forceEnd = false
}

function renderTasks(a) {
  const body = els.sideBody
  const tasks = [...a.tasks.values()].reverse()
  const sig = JSON.stringify(['tasks', a.connected, a.queue, tasks.map(t => [t.id, t.state, t.steps.length, t.steps.filter(x => !x.ok).length, t.summary])])
  if (sig === els.sideSig) return
  els.sideSig = sig
  const items = []
  if (a.queue.length) {
    items.push(h('div', { class: 'row', style: 'justify-content:space-between; margin-bottom:6px' },
      h('b', { class: 'small' }, `Waiting (${a.queue.length})`),
      h('button', { class: 'btn ghost sm', type: 'button', onclick: () => a.post('/queue/clear') }, 'Clear')))
    for (const q of a.queue) {
      items.push(h('div', { class: 'task' }, h('div', { class: 'task-head' },
        h('span', { class: 'tag queued' }, 'Waiting'), h('span', { class: 'title' }, q.text),
        h('button', { class: 'btn ghost icon sm', type: 'button', 'aria-label': 'Remove from queue', title: 'Remove', onclick: () => a.post('/queue/remove', { qid: q.qid }) }, icon('x')))))
    }
  }
  for (const t of tasks) {
    const time = t.state === 'active' ? 'Running' : dur(t.end - t.start)
    const steps = h('details', { open: els.openSteps.has(t.id), ontoggle: ev => { if (ev.target.open) els.openSteps.add(t.id); else els.openSteps.delete(t.id) } },
      h('summary', {}, `${t.steps.length} step${t.steps.length === 1 ? '' : 's'}`),
      h('ol', {}, ...t.steps.map(s => h('li', { class: s.ok ? '' : 'bad' }, s.line))))
    items.push(h('div', { class: 'task' },
      h('div', { class: 'task-head' }, h('span', { class: 'tag ' + t.state }, t.state === 'active' ? 'Running' : t.state === 'done' ? 'Done' : 'Stopped'), h('span', { class: 'title' }, t.title)),
      h('div', { class: 'meta' }, time),
      t.summary ? h('div', { class: 'summary' }, t.summary) : null,
      t.steps.length ? steps : null))
  }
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
  if (view.name === 'agent') return updateAgent(), renderPip()
  $('mobileActions').replaceChildren()
  if (view.name === 'overview') {
    updateOverview()
    $('mobileTitle').textContent = 'All agents'
  } else {
    $('mobileTitle').textContent = 'Freefall'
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
    const every = focus ? 0.8 : view.name === 'overview' ? 3 : 0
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
  const img = view.id === agent.id ? els.img : null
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

// ---------------------------------------------------------------- updates

const APP_VERSION = '1.1.0'
let updateWorker = null

function updateBanner(worker) {
  updateWorker = worker
  if ($('updateBar')) return
  const bar = h('div', { class: 'updatebar', id: 'updateBar', role: 'alert' },
    h('span', {}, 'A new version of Freefall is ready.'),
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
