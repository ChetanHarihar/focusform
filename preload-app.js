'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('appAPI', {

  // ── Window controls ─────────────────────────────────────────
  minimize:        () => ipcRenderer.send('window:minimize'),
  maximizeWindow:  () => ipcRenderer.send('window:maximize'),
  closeWindow:     () => ipcRenderer.send('window:close'),

  // ── Session lifecycle ────────────────────────────────────────
  sessionStart: () => ipcRenderer.send('app:session-start'),
  sessionEnd:   () => ipcRenderer.send('app:session-end'),

  // ── Island state relay ───────────────────────────────────────
  sendIslandState: (state) => ipcRenderer.send('app:island-state', state),

  // ── Data operations (async) ──────────────────────────────────
  getSessions:     ()        => ipcRenderer.invoke('data:get-sessions'),
  saveSession:     (session) => ipcRenderer.invoke('data:save-session', session),
  getCalibration:  ()        => ipcRenderer.invoke('data:get-calibration'),
  saveCalibration: (data)    => ipcRenderer.invoke('data:save-calibration', data),
  getSettings:     ()        => ipcRenderer.invoke('data:get-settings'),
  saveSettings:    (s)       => ipcRenderer.invoke('data:save-settings', s),
  clearAllData:    ()        => ipcRenderer.invoke('data:clear-all'),

  // ── Incoming events ──────────────────────────────────────────
  onFromIsland:      (cb) => ipcRenderer.on('from-island',      (_e, d)    => cb(d)),
  onQuitRequested:   (cb) => ipcRenderer.on('quit-requested',   ()         => cb()),
  onUpdateAvailable: (cb) => ipcRenderer.once('update:available', (_e, info) => cb(info)),
  openExternal:      (url) => ipcRenderer.send('open:external', url),
});
