'use strict'

const { app, BrowserWindow, ipcMain, Tray, Menu, shell, nativeImage } = require('electron')
const path = require('path')
const fs = require('fs')
const zlib = require('zlib')

// Build a solid-colour 16×16 PNG from scratch using only built-in modules
function makeSolidPng(r, g, b) {
  const crcTable = (() => {
    const t = new Uint32Array(256)
    for (let i = 0; i < 256; i++) {
      let c = i
      for (let j = 0; j < 8; j++) c = (c & 1) ? 0xEDB88320 ^ (c >>> 1) : c >>> 1
      t[i] = c
    }
    return t
  })()
  const crc32 = buf => {
    let c = 0xFFFFFFFF
    for (const byte of buf) c = crcTable[(c ^ byte) & 0xFF] ^ (c >>> 8)
    return (~c) >>> 0
  }
  const chunk = (type, data) => {
    const t = Buffer.from(type), d = Buffer.from(data)
    const len = Buffer.alloc(4); len.writeUInt32BE(d.length, 0)
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, d])), 0)
    return Buffer.concat([len, t, d, crc])
  }
  const W = 16, H = 16
  const raw = Buffer.alloc(H * (W * 3 + 1))
  for (let y = 0; y < H; y++) {
    raw[y * (W * 3 + 1)] = 0
    for (let x = 0; x < W; x++) {
      raw[y * (W * 3 + 1) + 1 + x * 3] = r
      raw[y * (W * 3 + 1) + 1 + x * 3 + 1] = g
      raw[y * (W * 3 + 1) + 1 + x * 3 + 2] = b
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4)
  ihdr[8] = 8; ihdr[9] = 2 // 8-bit RGB
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ])
}

// ─── Paths ────────────────────────────────────────────────────────────────────
const DATA_DIR = app.getPath('userData')
const CONFIG_FILE = path.join(DATA_DIR, 'config.json')
const LOGS_FILE = path.join(DATA_DIR, 'logs.json')

// ─── Default config ───────────────────────────────────────────────────────────
const DEFAULT_CONFIG = {
  connection: { host: '', port: '80' },
  schedule: {
    enabled: false,
    frequency: 'weekly',        // hourly | daily | weekly | monthly
    daysOfWeek: [1],            // array, 0=Sun … 6=Sat
    dayOfMonth: 1,
    times: [{ hour: 7, minute: 0 }], // array of {hour, minute}
    intervalHours: 1            // for hourly
  },
  thresholds: {
    cameraRms: 1.0,
    projectorRms: 1.0,
    omniCalScore: 2.0,
    autoAccept: true
  },
  retry: {
    maxRetries: 3,
    waitAfterFailMinutes: 10,
    discoveryWaitSeconds: 10
  },
  autostart: false
}

// ─── State ────────────────────────────────────────────────────────────────────
let mainWindow = null
let tray = null
let schedulerTimer = null
let nextRunTime = null
let isRunning = false
let config = loadConfig()
let logs = loadLogs()

// ─── Config persistence ───────────────────────────────────────────────────────
function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'))
      return deepMerge(DEFAULT_CONFIG, raw)
    }
  } catch (_) {}
  return deepMerge({}, DEFAULT_CONFIG)
}

function saveConfig(cfg) {
  config = cfg
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), 'utf8')
}

function deepMerge(target, source) {
  const out = Object.assign({}, target)
  for (const key of Object.keys(source)) {
    if (source[key] && typeof source[key] === 'object' && !Array.isArray(source[key])) {
      out[key] = deepMerge(target[key] || {}, source[key])
    } else {
      out[key] = source[key]
    }
  }
  return out
}

// ─── Log persistence ──────────────────────────────────────────────────────────
function loadLogs() {
  try {
    if (fs.existsSync(LOGS_FILE)) return JSON.parse(fs.readFileSync(LOGS_FILE, 'utf8'))
  } catch (_) {}
  return []
}

function saveLogs() {
  // Keep most recent 500 entries
  if (logs.length > 500) logs = logs.slice(logs.length - 500)
  fs.writeFileSync(LOGS_FILE, JSON.stringify(logs, null, 2), 'utf8')
}

function addOrUpdateLog(entry) {
  const idx = logs.findIndex(l => l.id === entry.id)
  if (idx >= 0) logs[idx] = entry
  else logs.unshift(entry)
  saveLogs()
  sendToRenderer('log-updated', entry)
}

// ─── IPC helpers ──────────────────────────────────────────────────────────────
function sendToRenderer(channel, data) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, data)
  }
}

function sendStatus(status, message, progress = null) {
  sendToRenderer('status-update', { status, message, progress })
  updateTray(status)
}

// ─── Scheduling ───────────────────────────────────────────────────────────────
function getNextRunDate(sched) {
  const now = new Date()
  // Support both old single-value format and new arrays
  const times = sched.times?.length ? sched.times : [{ hour: sched.hour ?? 7, minute: sched.minute ?? 0 }]
  const days  = sched.daysOfWeek?.length ? sched.daysOfWeek : [sched.dayOfWeek ?? 1]
  const candidates = []

  for (const { hour, minute } of times) {
    switch (sched.frequency) {
      case 'hourly': {
        const h = new Date(now)
        h.setMinutes(minute); h.setSeconds(0); h.setMilliseconds(0)
        if (h <= now) h.setHours(h.getHours() + (sched.intervalHours || 1))
        candidates.push(new Date(h))
        break
      }
      case 'daily': {
        const d = new Date()
        d.setHours(hour); d.setMinutes(minute); d.setSeconds(0); d.setMilliseconds(0)
        if (d <= now) d.setDate(d.getDate() + 1)
        candidates.push(d)
        break
      }
      case 'weekly': {
        for (const dow of days) {
          const d = new Date()
          d.setHours(hour); d.setMinutes(minute); d.setSeconds(0); d.setMilliseconds(0)
          const cur = now.getDay()
          let diff = (dow - cur + 7) % 7
          if (diff === 0 && d <= now) diff = 7
          d.setDate(d.getDate() + diff)
          candidates.push(d)
        }
        break
      }
      case 'monthly': {
        const d = new Date()
        d.setHours(hour); d.setMinutes(minute); d.setSeconds(0); d.setMilliseconds(0)
        d.setDate(sched.dayOfMonth || 1)
        if (d <= now) { d.setMonth(d.getMonth() + 1); d.setDate(sched.dayOfMonth || 1) }
        candidates.push(d)
        break
      }
      default: {
        const d = new Date()
        d.setDate(d.getDate() + 1)
        candidates.push(d)
      }
    }
  }

  return candidates.sort((a, b) => a - b)[0] ?? (() => {
    const d = new Date(); d.setDate(d.getDate() + 1); return d
  })()
}

function scheduleNextRun() {
  if (schedulerTimer) clearTimeout(schedulerTimer)
  schedulerTimer = null
  nextRunTime = null

  if (!config.schedule.enabled) {
    sendToRenderer('next-run-time', null)
    return
  }

  nextRunTime = getNextRunDate(config.schedule)
  const ms = nextRunTime.getTime() - Date.now()
  sendToRenderer('next-run-time', nextRunTime.toISOString())

  schedulerTimer = setTimeout(async () => {
    await performRigCheck('scheduled')
    scheduleNextRun()
  }, Math.max(ms, 1000))
}

// ─── API calls ────────────────────────────────────────────────────────────────
const sleep = ms => new Promise(r => setTimeout(r, ms))

function isTimeoutErr(err) {
  return err.name === 'TimeoutError' || err.name === 'AbortError' ||
    err.message.includes('timed out') || err.message.includes('timeout') ||
    err.message.includes('fetch failed') || err.message.includes('ECONNREFUSED') ||
    err.message.includes('ETIMEDOUT') || err.message.includes('network')
}

async function apiCall(method, urlPath, body = null) {
  const { host, port } = config.connection
  const url = `http://${host}:${port}${urlPath}`
  const opts = {
    method,
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(30000)
  }
  if (body !== null) opts.body = JSON.stringify(body)
  const res = await fetch(url, opts)
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`HTTP ${res.status}: ${text || res.statusText}`)
  }
  return res.json()
}

// ─── Rig check logic ──────────────────────────────────────────────────────────
let runSeq = 0

async function performRigCheck(trigger = 'scheduled') {
  if (isRunning) {
    sendToRenderer('run-skipped', { reason: 'A rig check is already in progress' })
    return
  }
  isRunning = true
  runSeq++

  const entry = {
    id: `run-${Date.now()}-${runSeq}`,
    timestamp: new Date().toISOString(),
    trigger,
    status: 'running',
    finalAction: null,
    attempts: []
  }

  addOrUpdateLog(entry)
  sendToRenderer('run-started', entry)
  sendStatus('running', 'Rig check started…', 0)

  const maxRetries = config.retry.maxRetries || 3
  let consecutiveTimeouts = 0

  for (let a = 1; a <= maxRetries; a++) {
    const attempt = {
      number: a,
      isRecovery: false,
      status: 'running',
      result: null,
      action: null,
      messages: [],
      apiResponses: []
    }
    entry.attempts.push(attempt)

    const addMsg = msg => {
      attempt.messages.push(`[${new Date().toLocaleTimeString('en-GB')}] ${msg}`)
      sendToRenderer('log-line', { entryId: entry.id, msg })
    }

    try {
      const outcome = await runSingleAttempt(attempt, addMsg, a, maxRetries)
      consecutiveTimeouts = 0

      if (outcome === 'accepted' || outcome === 'pending') {
        entry.status = outcome === 'accepted' ? 'success' : 'pending'
        entry.finalAction = outcome
        break
      }
      // threshold_exceeded → continue loop (retry)
      if (a === maxRetries) {
        entry.status = 'failed'
        entry.finalAction = 'max_retries_exceeded'
      }

    } catch (err) {
      attempt.action = isTimeoutErr(err) ? 'timeout' : 'error'
      attempt.status = attempt.action
      addMsg(`✗ ${err.message}`)

      if (isTimeoutErr(err)) {
        consecutiveTimeouts++
        addMsg(`Consecutive timeouts: ${consecutiveTimeouts}/${maxRetries}`)

        if (consecutiveTimeouts >= 3) {
          // ── Recovery: disable cameras, wait, one final attempt ────────────
          addMsg('3 consecutive timeouts — disabling camera discovery…')
          sendStatus('waiting', 'Camera discovery disabled — waiting before retry…', 0)

          try {
            const disRes = await apiCall('POST', '/api/session/omnical/cameradiscovery', { enabled: false })
            attempt.apiResponses.push({ endpoint: 'POST /api/session/omnical/cameradiscovery (disable)', response: disRes, ts: new Date().toISOString() })
            addMsg('Camera discovery disabled.')
          } catch (e) {
            addMsg(`Warning: could not disable camera discovery — ${e.message}`)
          }

          addOrUpdateLog(entry)

          const waitMin = config.retry.waitAfterFailMinutes || 10
          for (let m = waitMin; m > 0; m--) {
            sendStatus('waiting', `Cameras disabled — waiting ${m} min before recovery attempt…`)
            await sleep(60000)
          }

          // Final recovery attempt
          const recovAttempt = {
            number: a + 1,
            isRecovery: true,
            status: 'running',
            result: null,
            action: null,
            messages: [],
            apiResponses: []
          }
          entry.attempts.push(recovAttempt)
          const addR = msg => {
            recovAttempt.messages.push(`[${new Date().toLocaleTimeString('en-GB')}] ${msg}`)
            sendToRenderer('log-line', { entryId: entry.id, msg: `[Recovery] ${msg}` })
          }

          try {
            const outcome = await runSingleAttempt(recovAttempt, addR, 'recovery', 'recovery')
            consecutiveTimeouts = 0
            if (outcome === 'accepted') {
              entry.status = 'success'
              entry.finalAction = 'accepted'
            } else if (outcome === 'pending') {
              entry.status = 'pending'
              entry.finalAction = 'pending'
            } else {
              entry.status = 'failed'
              entry.finalAction = 'threshold_exceeded_after_recovery'
            }
          } catch (re) {
            recovAttempt.status = isTimeoutErr(re) ? 'timeout' : 'error'
            recovAttempt.action = recovAttempt.status
            addR(`✗ Recovery attempt failed: ${re.message}`)
            entry.status = 'failed'
            entry.finalAction = 'failed_after_recovery'
          }

          addOrUpdateLog(entry)
          break // Done — no more retries after recovery sequence
        }

      } else {
        // Non-timeout error — still retry if attempts remain
        if (a === maxRetries) {
          entry.status = 'error'
          entry.finalAction = 'error'
        }
      }
    }

    addOrUpdateLog(entry)
  }

  if (!entry.finalAction) {
    entry.status = 'failed'
    entry.finalAction = 'failed'
  }

  entry.status = entry.status === 'running' ? 'failed' : entry.status
  addOrUpdateLog(entry)

  const ok = entry.status === 'success'
  sendStatus('idle',
    ok ? `Last run ${new Date(entry.timestamp).toLocaleString()}: ✓ Accepted` :
      `Last run ${new Date(entry.timestamp).toLocaleString()}: ✗ ${entry.finalAction}`)

  isRunning = false
}

async function runSingleAttempt(attempt, addMsg, attemptNum, maxRetries) {
  const { discoveryWaitSeconds } = config.retry

  // 1. Enable camera discovery
  addMsg('Enabling camera discovery…')
  const discRes = await apiCall('POST', '/api/session/omnical/cameradiscovery', { enabled: true })
  attempt.apiResponses.push({ endpoint: 'POST /api/session/omnical/cameradiscovery', response: discRes, ts: new Date().toISOString() })
  if (discRes.status?.code !== 0) throw new Error(`Camera discovery failed: ${discRes.status?.message || JSON.stringify(discRes)}`)

  // 2. Wait for cameras
  const wait = discoveryWaitSeconds || 10
  addMsg(`Waiting ${wait}s for cameras to initialise…`)
  sendStatus('running', `Camera warmup (${wait}s)…`, 10)
  await sleep(wait * 1000)

  // 3. Execute rig check plan
  addMsg('Executing rig check plan…')
  sendStatus('running', `Executing plan (attempt ${attemptNum})…`, 20)
  const execRes = await apiCall('POST', '/api/session/omnical/rigcheck/executeplan', {})
  attempt.apiResponses.push({ endpoint: 'POST /api/session/omnical/rigcheck/executeplan', response: execRes, ts: new Date().toISOString() })

  // 4. Poll for completion
  addMsg('Polling for results…')
  const maxPolls = 120
  let resultData = null

  for (let p = 0; p < maxPolls; p++) {
    await sleep(2000)
    const pollRes = await apiCall('GET', '/api/session/omnical/rigcheck/checkresult')

    const pct = Math.min(20 + (p / maxPolls) * 70, 90)
    sendStatus('running', `Calibrating… ${Math.round(pct)}%`, pct)

    const msg = pollRes.status?.message || ''
    if (msg.includes('No OmniCal Tasks in progress')) {
      attempt.apiResponses.push({ endpoint: 'GET /api/session/omnical/rigcheck/checkresult (final)', response: pollRes, ts: new Date().toISOString() })
      resultData = pollRes.result
      break
    }

    // Log every 15 seconds (every ~7-8 polls)
    if (p % 8 === 0) {
      attempt.apiResponses.push({ endpoint: `GET /api/session/omnical/rigcheck/checkresult (poll ${p})`, response: pollRes, ts: new Date().toISOString() })
    }
  }

  if (!resultData) throw new Error('Rig check timed out after 4 minutes of polling')

  attempt.result = resultData
  const { cameraRmsError: camRms, projectorRmsError: projRms, omniCalScore: score, status: calStatus, feedback } = resultData
  const scoreValid = score !== undefined && score !== 10000

  addMsg(`Result: Status=${calStatus} | OmniCal=${scoreValid ? score.toFixed(4) : 'N/A'} | CamRMS=${(camRms || 0).toFixed(4)} | ProjRMS=${(projRms || 0).toFixed(4)}${feedback ? ' | ' + feedback : ''}`)

  // 5. Evaluate thresholds
  const { thresholds } = config
  const camOk = (camRms || 0) <= thresholds.cameraRms
  const projOk = (projRms || 0) <= thresholds.projectorRms
  const scoreOk = !scoreValid || score <= thresholds.omniCalScore
  const within = camOk && projOk && scoreOk

  if (within && thresholds.autoAccept) {
    addMsg('Within threshold — accepting result…')
    sendStatus('running', 'Accepting calibration result…', 95)
    const acceptRes = await apiCall('POST', '/api/session/omnical/rigcheck/acceptresult', {})
    attempt.apiResponses.push({ endpoint: 'POST /api/session/omnical/rigcheck/acceptresult', response: acceptRes, ts: new Date().toISOString() })
    attempt.status = 'success'
    attempt.action = 'accepted'
    addMsg('✓ Result accepted and saved as new fallback.')
    sendStatus('running', 'Accepted ✓', 100)
    return 'accepted'

  } else if (!thresholds.autoAccept) {
    addMsg('Auto-accept disabled — result logged for manual review.')
    attempt.status = 'pending'
    attempt.action = 'pending'
    return 'pending'

  } else {
    const reasons = []
    if (!camOk) reasons.push(`CamRMS ${(camRms || 0).toFixed(4)} > ${thresholds.cameraRms}`)
    if (!projOk) reasons.push(`ProjRMS ${(projRms || 0).toFixed(4)} > ${thresholds.projectorRms}`)
    if (!scoreOk) reasons.push(`Score ${score.toFixed(4)} > ${thresholds.omniCalScore}`)
    addMsg(`Threshold exceeded: ${reasons.join(', ')} — reverting to fallback…`)

    const revertRes = await apiCall('POST', '/api/session/omnical/rigcheck/revertresult', {})
    attempt.apiResponses.push({ endpoint: 'POST /api/session/omnical/rigcheck/revertresult', response: revertRes, ts: new Date().toISOString() })
    attempt.status = 'threshold_exceeded'
    attempt.action = 'reverted'

    if (attemptNum !== 'recovery' && attemptNum < maxRetries) {
      addMsg(`Retrying (${attemptNum}/${maxRetries})…`)
    } else {
      addMsg('Max retries reached — giving up.')
    }
    return 'threshold_exceeded'
  }
}

// ─── Window ───────────────────────────────────────────────────────────────────
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 960,
    height: 720,
    minWidth: 700,
    minHeight: 560,
    backgroundColor: '#0d0f14',
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#131620', symbolColor: '#5a6a8a', height: 36 },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  })

  mainWindow.loadFile('index.html')

  mainWindow.on('close', e => {
    if (!app.isQuitting) {
      e.preventDefault()
      mainWindow.hide()
    }
  })

  mainWindow.webContents.on('did-finish-load', () => {
    sendToRenderer('config-loaded', config)
    sendToRenderer('logs-loaded', logs)
    sendToRenderer('next-run-time', nextRunTime?.toISOString() || null)
    sendToRenderer('status-update', { status: isRunning ? 'running' : 'idle', message: '' })
  })
}

// ─── Tray ─────────────────────────────────────────────────────────────────────
function createTray() {
  // Generate a 16×16 purple square as the tray icon (matches disguise brand)
  const img = nativeImage.createFromBuffer(makeSolidPng(79, 142, 247))
  tray = new Tray(img)
  tray.setToolTip('OmniCal Scheduler')
  updateTray('idle')
  tray.on('click', () => {
    mainWindow.show()
    mainWindow.focus()
  })
}

function updateTray(status) {
  if (!tray) return
  const map = { running: '🔄 Running rig check…', waiting: '⏳ Waiting (recovery)…', idle: '✓ Idle' }
  const label = map[status] || 'OmniCal Scheduler'
  tray.setToolTip(`OmniCal Scheduler — ${label}`)
  const menu = Menu.buildFromTemplate([
    { label: 'OmniCal Scheduler', enabled: false },
    { label: label, enabled: false },
    { type: 'separator' },
    { label: 'Show Window', click: () => { mainWindow.show(); mainWindow.focus() } },
    { label: 'Run Now', click: () => performRigCheck('manual'), enabled: !isRunning },
    { type: 'separator' },
    { label: 'Quit', click: () => { app.isQuitting = true; app.quit() } }
  ])
  tray.setContextMenu(menu)
}

// ─── IPC handlers ─────────────────────────────────────────────────────────────
ipcMain.handle('get-config', () => config)
ipcMain.handle('get-logs', () => logs)
ipcMain.handle('get-status', () => ({
  isRunning,
  nextRunTime: nextRunTime?.toISOString() || null
}))

ipcMain.handle('save-config', (_, newConfig) => {
  saveConfig(newConfig)
  app.setLoginItemSettings({ openAtLogin: newConfig.autostart, openAsHidden: true })
  scheduleNextRun()
  return { ok: true }
})

ipcMain.handle('run-now', () => {
  if (isRunning) return { error: 'Already running' }
  performRigCheck('manual')
  return { ok: true }
})

ipcMain.handle('clear-logs', () => {
  logs = []
  saveLogs()
  return { ok: true }
})

ipcMain.handle('test-connection', async (_, { host, port }) => {
  try {
    const url = `http://${host}:${port}/api/session/omnical/cameradiscovery`
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) })
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` }
    const data = await res.json()
    return { ok: true, detail: `Connected — ${JSON.stringify(data.status || data).substring(0, 80)}` }
  } catch (e) {
    return { ok: false, error: e.message }
  }
})

ipcMain.handle('open-logs-folder', () => {
  shell.openPath(DATA_DIR)
})

// ─── App lifecycle ────────────────────────────────────────────────────────────
app.whenReady().then(() => {
  createWindow()
  createTray()
  scheduleNextRun()
  app.setLoginItemSettings({ openAtLogin: config.autostart, openAsHidden: true })
})

app.on('window-all-closed', e => e.preventDefault()) // keep running in tray

app.on('activate', () => {
  if (mainWindow) { mainWindow.show(); mainWindow.focus() }
})
