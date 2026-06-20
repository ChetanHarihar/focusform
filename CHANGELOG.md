# Changelog

## v1.0.0 — Initial public release

### Features

- Focus timer with single session and session cycle modes
- Independent presets for each mode (25/5, 50/10, 90/20 + custom)
- Floating island widget — appears when app is minimised, stays above all windows; shows live countdown, posture state, and session controls
- Compact island mode — collapses to a slim progress bar pill
- Real-time posture detection via webcam using MediaPipe Pose
- 5-second calibration to your posture baseline; three sensitivity levels (Sensitive, Default, Relaxed)
- AFK detection — amber warning when face leaves frame for 5+ seconds
- Sound notifications on session end, break end, posture warning, and AFK warning
- Session analytics — today's focus time, completed sessions, weekly streak, 7-day bar chart with day-drill-down
- Update checker — checks GitHub releases on startup and shows a banner when a newer version is available

### Technical

- SQLite session storage via `node:sqlite` (Node.js 22 built-in — no native compilation needed)
- All data stored locally; nothing sent externally
- `contextIsolation: true`, `nodeIntegration: false` — secure IPC via context bridge
- Content Security Policy on all renderer windows
- `backgroundThrottling: false` keeps timers and posture detection running when minimised
