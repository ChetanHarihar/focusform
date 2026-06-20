# Focusform

A desktop focus timer with real-time posture detection. Runs quietly in the background — tracks your focus time and monitors your posture so you can work without thinking about either.

Built with Electron and MediaPipe.

---

## Download

Get the latest installer from the [Releases](https://github.com/ChetanHarihar/focusform/releases) page.

---

## Features

- **Focus Timer** — Single sessions or chained session cycles. Independent presets for each mode. No break in single sessions — just pure focus.
- **Posture Detection** — Uses your webcam and MediaPipe to track facial and shoulder landmarks in real time. EMA smoothing eliminates false triggers — only sustained slouching fires a warning.
- **Sound Notifications** — Audio tones play when a session or break ends, and when a posture or AFK warning fires. Can be toggled in Settings.
- **Island Widget** — When you minimise the app, a compact overlay appears at the top of your screen. Shows your countdown, posture state, and session controls without reopening the app. Also available in a slim compact mode.
- **AFK Detection** — If your face leaves the frame for 5 seconds, a separate amber warning triggers. Timer keeps running.
- **Session Analytics** — Dashboard shows today's focus time, completed sessions, weekly streak, and a 7-day bar chart. Click any bar for a day breakdown.
- **Calibration** — Takes 5 seconds to calibrate to your posture baseline. Three sensitivity levels: Sensitive, Default, Relaxed.
- **Update Checker** — Checks GitHub releases on startup and shows a banner if a newer version is available.

---

## Requirements

- Node.js 22+
- Webcam (required for posture detection)
- Internet connection on first run (MediaPipe WASM downloads from CDN)

---

## Getting Started

```bash
# Install dependencies
npm install

# Run the app
npm start
```

---

## Building

```bash
# Windows
npm run build:win

# Linux
npm run build:linux
```

Output goes to `dist/`.

### Icons required before building

| File | Platform |
|---|---|
| `assets/icon.ico` | Windows |
| `assets/icon.icns` | macOS |
| `assets/icon.png` | Linux (512×512) |
| `assets/tray-icon.png` | System tray (32×32) |

---

## Settings

| Setting | Description |
|---|---|
| Calibration | Captures your upright posture baseline — required for detection |
| Default posture detection | Toggle posture detection on by default for new sessions |
| Sound notifications | Play audio tones on session end, posture warning, and AFK warning |
| Camera | Select which webcam to use |
| Slouch sensitivity | Sensitive / Default / Relaxed |
| Compact island | Collapse the island widget to a slim progress bar pill |
| Clear all data | Permanently deletes session history and calibration data |

Settings are locked while a session is active.

---

## Detection Algorithm

Posture is evaluated at 2Hz using a two-layer filter:

1. **EMA smoothing** (α = 0.3) — raw MediaPipe output is smoothed so a single noisy frame cannot cross the threshold alone
2. **Streak confirmation** — 5 consecutive bad EMA checks (2.5s) must occur before a warning fires; 3 consecutive good checks clear it

AFK detection uses only nose and shoulder landmarks (eyes excluded) so glasses glare or a slight head turn does not trigger a false AFK.

---

## Data Storage

All data is stored locally in the app's user data directory. Nothing leaves your machine.

| File | Contents |
|---|---|
| `focusform.db` | Session history — SQLite, WAL mode, 7-day rolling window |
| `calibration.json` | Posture baseline values |
| `settings.json` | App preferences and presets |

---

## Tech Stack

- [Electron](https://www.electronjs.org/) — desktop shell
- [MediaPipe Pose](https://developers.google.com/mediapipe/solutions/vision/pose_landmarker) — landmark detection
- `node:sqlite` — built-in Node.js 22 SQLite, no native compilation needed
- Inter, JetBrains Mono — UI fonts

---

## License

MIT
