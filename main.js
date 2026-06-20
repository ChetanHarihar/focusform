'use strict';

const { app, BrowserWindow, ipcMain, Tray, Menu, screen, nativeImage, shell, net } = require('electron');
const path = require('path');
const fs   = require('fs');

// ── DATA PATHS ────────────────────────────────────────────────
const DATA_DIR         = app.getPath('userData');
const DB_PATH          = path.join(DATA_DIR, 'focusform.db');
const CALIBRATION_PATH = path.join(DATA_DIR, 'calibration.json');
const SETTINGS_PATH    = path.join(DATA_DIR, 'settings.json');

// ── WINDOW REFERENCES ─────────────────────────────────────────
let appWin    = null;
let islandWin = null;
let tray      = null;

// ── APP STATE ─────────────────────────────────────────────────
let sessionActive = false;

// ── ISLAND DIMENSIONS ─────────────────────────────────────────
const ISLAND_W = 320;
const ISLAND_H = 210;

// ─────────────────────────────────────────────────────────────
//  WINDOW FACTORIES
// ─────────────────────────────────────────────────────────────

function createAppWindow() {
  appWin = new BrowserWindow({
    width:     900,
    height:    620,
    minWidth:  780,
    minHeight: 560,
    frame:     false,
    show:      false,
    icon:      path.join(__dirname, 'assets', 'icon.png'),
    backgroundColor: '#0a0a0c',
    webPreferences: {
      preload:              path.join(__dirname, 'preload-app.js'),
      contextIsolation:     true,
      nodeIntegration:      false,
      backgroundThrottling: false,
    },
  });

  // Camera permission — required for MediaPipe
  appWin.webContents.session.setPermissionRequestHandler((_wc, perm, cb) => {
    cb(perm === 'media');
  });
  appWin.webContents.session.setPermissionCheckHandler((_wc, perm) => {
    return perm === 'media';
  });

  appWin.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  appWin.once('ready-to-show', () => appWin.show());

  // Minimize → show island if session active
  appWin.on('minimize', () => {
    if (sessionActive) showIsland();
  });

  // Restore → hide island
  appWin.on('restore', () => hideIsland());
  appWin.on('focus',   () => hideIsland());

  appWin.on('closed', () => { appWin = null; });
}

function createIslandWindow() {
  const { bounds } = screen.getPrimaryDisplay();
  const x = Math.round(bounds.x + (bounds.width - ISLAND_W) / 2);

  islandWin = new BrowserWindow({
    width:       ISLAND_W,
    height:      ISLAND_H,
    x,
    y:           bounds.y,
    frame:       false,
    transparent: true,
    hasShadow:   false,
    alwaysOnTop: true,
    skipTaskbar: true,
    focusable:   true,   // must be true — non-focusable windows silently drop clicks on Windows
    resizable:   false,
    show:        false,
    webPreferences: {
      preload:          path.join(__dirname, 'preload-island.js'),
      contextIsolation: true,
      nodeIntegration:  false,
    },
  });

  if (process.platform === 'darwin') {
    islandWin.setAlwaysOnTop(true, 'floating', 1);
    islandWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  } else {
    islandWin.setAlwaysOnTop(true, 'screen-saver');
  }

  islandWin.setIgnoreMouseEvents(true, { forward: true });
  islandWin.loadFile(path.join(__dirname, 'island', 'index.html'));
}

function createTray() {
  const iconPath = path.join(__dirname, 'assets', 'tray-icon.png');
  const icon = fs.existsSync(iconPath)
    ? nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 })
    : nativeImage.createFromPath(path.join(__dirname, 'assets', 'icon.png')).resize({ width: 16, height: 16 });

  tray = new Tray(icon);
  tray.setToolTip('Focusform');

  const menu = Menu.buildFromTemplate([
    {
      label: 'Open Focusform',
      click: () => { if (appWin) { appWin.show(); appWin.restore(); hideIsland(); } },
    },
    { type: 'separator' },
    {
      label: 'Quit',
      click: () => {
        // If session active, tell renderer to confirm
        if (sessionActive && appWin) {
          appWin.show(); appWin.restore(); hideIsland();
          appWin.webContents.send('quit-requested');
        } else {
          app.quit();
        }
      },
    },
  ]);

  tray.setContextMenu(menu);
  tray.on('click', () => {
    if (appWin) { appWin.show(); appWin.restore(); hideIsland(); }
  });
}

// ─────────────────────────────────────────────────────────────
//  ISLAND VISIBILITY
// ─────────────────────────────────────────────────────────────

function showIsland() {
  if (islandWin) islandWin.show();
}

function hideIsland() {
  if (islandWin) islandWin.hide();
}

// ─────────────────────────────────────────────────────────────
//  IPC — WINDOW CONTROLS
// ─────────────────────────────────────────────────────────────

ipcMain.on('window:minimize', () => {
  if (!appWin) return;
  appWin.minimize();
});

ipcMain.on('window:maximize', () => {
  if (!appWin) return;
  if (appWin.isMaximized()) appWin.unmaximize();
  else appWin.maximize();
});

ipcMain.on('window:close', () => {
  // If session is active, let the renderer handle confirmation
  if (sessionActive && appWin) {
    appWin.webContents.send('quit-requested');
  } else {
    app.quit();
  }
});

// ─────────────────────────────────────────────────────────────
//  IPC — SESSION LIFECYCLE
// ─────────────────────────────────────────────────────────────

ipcMain.on('app:session-start', () => {
  sessionActive = true;
  if (appWin) appWin.minimize();
  // Island shows via minimize event
});

ipcMain.on('app:session-end', () => {
  sessionActive = false;
  hideIsland();
});

// ─────────────────────────────────────────────────────────────
//  IPC — ISLAND STATE RELAY (app renderer → island renderer)
// ─────────────────────────────────────────────────────────────

ipcMain.on('app:island-state', (_e, state) => {
  if (islandWin) islandWin.webContents.send('state-update', state);
});

// ─────────────────────────────────────────────────────────────
//  IPC — ISLAND ACTIONS (island renderer → app renderer or main)
// ─────────────────────────────────────────────────────────────

ipcMain.on('island:action', (_e, action) => {
  switch (action.type) {
    case 'open-app':
      if (appWin) { appWin.show(); appWin.restore(); hideIsland(); }
      break;
    case 'quit-app':
      if (sessionActive && appWin) {
        appWin.show(); appWin.restore(); hideIsland();
        appWin.webContents.send('quit-requested');
      } else {
        app.quit();
      }
      break;
    default:
      // Forward pause/resume/stop to app renderer
      if (appWin) appWin.webContents.send('from-island', action);
      break;
  }
});

// Island mouse passthrough toggle
ipcMain.on('island:mouse-events', (_e, ignore) => {
  if (islandWin) islandWin.setIgnoreMouseEvents(ignore, { forward: true });
});

// ─────────────────────────────────────────────────────────────
//  FILE I/O HELPERS (calibration + settings only)
// ─────────────────────────────────────────────────────────────

function readJSON(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch { return fallback; }
}

function writeJSON(filePath, data) {
  try {
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf-8');
    return true;
  } catch { return false; }
}

// ─────────────────────────────────────────────────────────────
//  SQLITE DATABASE (node:sqlite — built into Node 22, no compile)
// ─────────────────────────────────────────────────────────────

let db = null;

function initDatabase() {
  try {
    const { DatabaseSync } = require('node:sqlite');
    db = new DatabaseSync(DB_PATH);

    db.exec('PRAGMA journal_mode = WAL');

    db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id             TEXT PRIMARY KEY,
        date           TEXT NOT NULL,
        startedAt      TEXT NOT NULL,
        type           TEXT NOT NULL,
        plannedMins    INTEGER NOT NULL,
        actualMins     INTEGER NOT NULL,
        completed      INTEGER NOT NULL DEFAULT 0,
        postureEnabled INTEGER DEFAULT 1,
        warningCount   INTEGER DEFAULT 0,
        setId          TEXT,
        setSequence    INTEGER
      )
    `);

    db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_date ON sessions(date)');

    return true;
  } catch (e) {
    console.error('Database init failed:', e.message);
    db = null;
    return false;
  }
}

function cleanOldSessions() {
  if (!db) return;
  try {
    db.prepare(`DELETE FROM sessions WHERE date < date('now', '-7 days')`).run();
  } catch (e) {
    console.warn('Session cleanup failed:', e.message);
  }
}

// ─────────────────────────────────────────────────────────────
//  IPC — SESSION DATA (SQLite)
// ─────────────────────────────────────────────────────────────

ipcMain.handle('data:get-sessions', () => {
  if (!db) return [];
  try {
    const rows = db.prepare(`
      SELECT * FROM sessions
      WHERE date >= date('now', '-7 days')
      ORDER BY date ASC, startedAt ASC
    `).all();

    // Convert SQLite integers back to booleans for renderer compatibility
    return rows.map(s => ({
      ...s,
      completed:      s.completed      === 1,
      postureEnabled: s.postureEnabled === 1,
    }));
  } catch (e) {
    console.error('get-sessions failed:', e.message);
    return [];
  }
});

ipcMain.handle('data:save-session', (_e, session) => {
  if (!db) return false;
  try {
    db.prepare(`
      INSERT OR REPLACE INTO sessions
        (id, date, startedAt, type, plannedMins, actualMins, completed,
         postureEnabled, warningCount, setId, setSequence)
      VALUES
        ($id, $date, $startedAt, $type, $plannedMins, $actualMins, $completed,
         $postureEnabled, $warningCount, $setId, $setSequence)
    `).run({
      $id:             session.id,
      $date:           session.date,
      $startedAt:      session.startedAt,
      $type:           session.type,
      $plannedMins:    session.plannedMins,
      $actualMins:     session.actualMins,
      $completed:      session.completed      ? 1 : 0,
      $postureEnabled: session.postureEnabled ? 1 : 0,
      $warningCount:   session.warningCount   || 0,
      $setId:          session.setId          || null,
      $setSequence:    session.setSequence    || null,
    });
    return true;
  } catch (e) {
    console.error('save-session failed:', e.message);
    return false;
  }
});

// ─────────────────────────────────────────────────────────────
//  IPC — CALIBRATION + SETTINGS (still JSON)
// ─────────────────────────────────────────────────────────────

ipcMain.handle('data:get-calibration', () => readJSON(CALIBRATION_PATH, null));
ipcMain.handle('data:save-calibration', (_e, data) => {
  return writeJSON(CALIBRATION_PATH, { ...data, calibratedAt: new Date().toISOString() });
});

const DEFAULT_SETTINGS = {
  defaultPostureEnabled: true,
  soundEnabled:    true,
  minimalIsland:   false,
  launchAtStartup: false,
  cameraDeviceId:  '',       // empty = system default
  slouchThreshold: 0.85,     // 0.93 sensitive · 0.85 default · 0.75 relaxed
  singlePresets: [
    { id: 'sp1', focusMins: 25, breakMins: 5  },
    { id: 'sp2', focusMins: 50, breakMins: 10 },
    { id: 'sp3', focusMins: 90, breakMins: 20 },
  ],
  cyclePresets: [
    { id: 'cp1', focusMins: 25, breakMins: 5  },
    { id: 'cp2', focusMins: 50, breakMins: 10 },
    { id: 'cp3', focusMins: 90, breakMins: 20 },
  ],
};

ipcMain.handle('data:get-settings', () => {
  const saved = readJSON(SETTINGS_PATH, {});
  return { ...DEFAULT_SETTINGS, ...saved };
});

ipcMain.handle('data:save-settings', (_e, settings) => {
  return writeJSON(SETTINGS_PATH, settings);
});

// ─────────────────────────────────────────────────────────────
//  IPC — MISC
// ─────────────────────────────────────────────────────────────

ipcMain.on('open:external', (_e, url) => {
  if (typeof url === 'string' && url.startsWith('https://')) {
    shell.openExternal(url);
  }
});

// Clear all user data (sessions DB + calibration + settings → restored to defaults)
ipcMain.handle('data:clear-all', () => {
  try {
    if (db) db.prepare('DELETE FROM sessions').run();
    if (fs.existsSync(CALIBRATION_PATH)) fs.unlinkSync(CALIBRATION_PATH);
    if (fs.existsSync(SETTINGS_PATH))    fs.unlinkSync(SETTINGS_PATH);
    return true;
  } catch (e) { return false; }
});

// ─────────────────────────────────────────────────────────────
//  UPDATE CHECKER
// ─────────────────────────────────────────────────────────────

async function checkForUpdate(win) {
  try {
    const res = await net.fetch(
      'https://api.github.com/repos/ChetanHarihar/focusform/releases',
      { headers: { 'Accept': 'application/vnd.github+json', 'User-Agent': 'Focusform-App' } }
    );
    if (!res.ok) return;

    const releases = await res.json();
    if (!Array.isArray(releases) || releases.length === 0) return;

    const latest    = releases[0];
    const latestVer = latest.tag_name.replace(/^v/, '');
    const currentVer= app.getVersion();

    if (latestVer === currentVer) return;

    const parts = (v) => v.split('.').map(Number);
    const [lMaj, lMin, lPat] = parts(latestVer);
    const [cMaj, cMin, cPat] = parts(currentVer);

    const isNewer =
      lMaj > cMaj ||
      (lMaj === cMaj && lMin > cMin) ||
      (lMaj === cMaj && lMin === cMin && lPat > cPat);

    if (!isNewer) return;

    const asset = latest.assets.find(a => a.name.endsWith('.exe'));
    if (!asset) return;

    const sendUpdate = () => win.webContents.send('update:available', {
      version:     latestVer,
      downloadUrl: asset.browser_download_url,
    });
    if (win.webContents.isLoading()) {
      win.webContents.once('did-finish-load', sendUpdate);
    } else {
      sendUpdate();
    }

  } catch (e) {
    console.warn('Update check failed silently:', e.message);
  }
}

// ─────────────────────────────────────────────────────────────
//  APP LIFECYCLE
// ─────────────────────────────────────────────────────────────

app.whenReady().then(() => {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

  initDatabase();
  cleanOldSessions();

  createAppWindow();
  checkForUpdate(appWin);
  createIslandWindow();
  createTray();

  app.on('activate', () => {
    if (!appWin) createAppWindow();
    else { appWin.show(); hideIsland(); }
  });
});

app.on('window-all-closed', () => {
  // Only quit on non-macOS when all windows closed
  if (process.platform !== 'darwin') app.quit();
});
