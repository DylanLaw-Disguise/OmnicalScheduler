'use strict'

const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('api', {
  // ── queries ────────────────────────────────────────────────────────────────
  getConfig:       ()      => ipcRenderer.invoke('get-config'),
  getLogs:         ()      => ipcRenderer.invoke('get-logs'),
  getStatus:       ()      => ipcRenderer.invoke('get-status'),

  // ── actions ────────────────────────────────────────────────────────────────
  saveConfig:      cfg     => ipcRenderer.invoke('save-config', cfg),
  runNow:          ()      => ipcRenderer.invoke('run-now'),
  clearLogs:       ()      => ipcRenderer.invoke('clear-logs'),
  testConnection:  params  => ipcRenderer.invoke('test-connection', params),
  openLogsFolder:  ()      => ipcRenderer.invoke('open-logs-folder'),

  // ── events from main ───────────────────────────────────────────────────────
  on: (channel, fn) => {
    const allowed = [
      'config-loaded', 'logs-loaded', 'status-update',
      'next-run-time', 'run-started', 'run-skipped',
      'log-updated', 'log-line'
    ]
    if (!allowed.includes(channel)) return
    const wrapped = (_, ...args) => fn(...args)
    ipcRenderer.on(channel, wrapped)
    return () => ipcRenderer.removeListener(channel, wrapped)
  }
})
