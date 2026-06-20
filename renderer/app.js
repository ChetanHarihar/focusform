'use strict';

// ═══════════════════════════════════════════════════════════════
//  CONFIG
// ═══════════════════════════════════════════════════════════════
const CFG = {
  CONFIDENCE:          0.5,
  SMOOTHING:           0.35,       // EMA alpha for calibration smoothing

  // Calibration
  CALIB_SAMPLES:       5,
  CALIB_TIMEOUT_MS:    15000,
  CALIB_SAMPLE_MS:     1000,

  // Detection — EMA + streak approach (zero false positives, some delay OK)
  DETECT_INTERVAL_MS:  500,        // 2 Hz — check posture twice per second
  EMA_ALPHA:           0.3,        // 0.3 = faster response; still absorbs single-frame noise
  BAD_STREAK_NEEDED:   5,          // 5 × 500ms = 2.5s of bad EMA → warning fires
  GOOD_STREAK_NEEDED:  3,          // 3 × 500ms = 1.5s of good EMA → warning clears

  // Thresholds (SLOUCH_THRESHOLD overridden by settings at runtime)
  SLOUCH_THRESHOLD:    0.85,
  LEAN_THRESHOLD:      1.20,
  COOLDOWN_SECS:       5,
};

// MediaPipe landmark indices
const LM = { NOSE: 0, L_EYE: 2, R_EYE: 5, L_SHLDR: 11, R_SHLDR: 12 };
const LM_VALS = Object.values(LM);

// ═══════════════════════════════════════════════════════════════
//  APP STATE
// ═══════════════════════════════════════════════════════════════
const state = {
  currentScreen:  'dashboard',
  timerMode:      'single',       // 'single' | 'cycle'
  selectedSinglePreset: null,
  selectedCyclePreset:  null,
  presetModalMode:      null,
  cycleCount:     2,
  postureEnabled: true,
  settings:       null,
  calibration:    null,

  // Active session
  timer:                null,     // FocusTimer instance
  engine:               null,     // PostureEngine instance
  pose:                 null,     // MediaPipe Pose
  isRunning:            false,
  slouchCount:          0,        // number of times slouch warning fired in current focus phase
  sessionSetId:         null,     // uuid for cycles
  cameraInterval:       null,     // setInterval handle for camera loop
  // custom preset fields
  customFocus: 25,
  customBreak: 5,
};

// ═══════════════════════════════════════════════════════════════
//  POSTURE ENGINE
// ═══════════════════════════════════════════════════════════════
class PostureEngine {
  constructor() {
    this.smoothed       = null;
    this.firstFrame     = true;
    this.baseRatio      = null;
    this.baseScale      = null;

    // Calibration
    this.calibSamples   = [];
    this.calibStart     = null;
    this.lastCalibSamp  = 0;
    this.onCalibSample  = null;   // cb(n, total)
    this.onCalibDone    = null;   // cb(baseRatio, baseScale)
    this.onCalibFail    = null;   // cb(reason)
    this.calibMode      = false;

    // Detection — EMA + streak (zero false positives; some latency is OK)
    this.detecting    = false;
    this.warningActive= false;
    this.onWarning    = null;
    this.emaRatio     = null;  // exponential moving average of posture ratio
    this.emaScale     = null;  // exponential moving average of eye scale
    this.badStreak    = 0;     // consecutive 500ms ticks where EMA is below threshold
    this.goodStreak   = 0;     // consecutive 500ms ticks where EMA is above clear threshold
    this.lastDetect   = 0;     // timestamp of last detection tick

    // AFK detection (core landmarks missing for 5 continuous seconds)
    this.awayStartTime      = null;
    this.awayWarningActive  = false;
    this.onAway             = null;

    // Canvas for calibration preview
    this.calibCtx       = null;
  }

  loadCalibration(data) {
    if (!data) return;
    this.baseRatio = data.baseRatio;
    this.baseScale = data.baseScale;
  }

  isCalibrated() {
    return this.baseRatio !== null && this.baseScale !== null;
  }

  startCalibration(ctx, onSample, onDone, onFail) {
    this.calibCtx      = ctx;
    this.onCalibSample = onSample;
    this.onCalibDone   = onDone;
    this.onCalibFail   = onFail;
    this.calibSamples  = [];
    this.calibStart    = performance.now();
    this.lastCalibSamp = performance.now() - CFG.CALIB_SAMPLE_MS;
    this.calibMode     = true;
    this.detecting     = false;
  }

  stopCalibration() {
    this.calibMode = false;
    this.calibCtx  = null;
  }

  startDetection(onWarning, onAway) {
    this.detecting        = true;
    this.calibMode        = false;
    this.warningActive    = false;
    this.emaRatio         = null;   // reset so first frame seeds fresh EMA
    this.emaScale         = null;
    this.badStreak        = 0;
    this.goodStreak       = 0;
    this.lastDetect       = 0;
    this.awayStartTime    = null;
    this.awayWarningActive= false;
    this.onWarning        = onWarning;
    this.onAway           = onAway || null;
  }

  stopDetection() {
    this.detecting        = false;
    this.warningActive    = false;
    this.emaRatio         = null;
    this.emaScale         = null;
    this.badStreak        = 0;
    this.goodStreak       = 0;
    this.awayStartTime    = null;
    this.awayWarningActive= false;
    if (this.onWarning) this.onWarning(false);
    if (this.onAway)    this.onAway(false);
  }

  // ── LANDMARK VALIDATION ──────────────────────────────────────
  // Full check — all 5 needed for posture ratio + scale calculation.
  _allValid(lm) {
    for (const idx of LM_VALS) {
      const p = lm[idx];
      if (!p || p.visibility < CFG.CONFIDENCE) return false;
      if (p.x < 0 || p.x > 1 || p.y < 0 || p.y > 1) return false;
    }
    return true;
  }

  // Core check — only NOSE + SHOULDERS.
  // Eyes are intentionally excluded: glasses glare, slight head turn,
  // or looking to the side can drop eye confidence while the user is
  // clearly still in frame. AFK should only fire when the main body
  // landmarks are gone, not when eyes are briefly occluded.
  _coreValid(lm) {
    const CORE = [LM.NOSE, LM.L_SHLDR, LM.R_SHLDR];
    for (const idx of CORE) {
      const p = lm[idx];
      if (!p || p.visibility < CFG.CONFIDENCE) return false;
      if (p.x < 0 || p.x > 1 || p.y < 0 || p.y > 1) return false;
    }
    return true;
  }

  _smooth(raw) {
    if (this.firstFrame || !this.smoothed) {
      this.smoothed = {};
      for (const idx of LM_VALS) this.smoothed[idx] = { x: raw[idx].x, y: raw[idx].y };
      this.firstFrame = false;
      return;
    }
    const a = CFG.SMOOTHING;
    for (const idx of LM_VALS) {
      this.smoothed[idx].x = a * raw[idx].x + (1 - a) * this.smoothed[idx].x;
      this.smoothed[idx].y = a * raw[idx].y + (1 - a) * this.smoothed[idx].y;
    }
  }

  _extract(poseLM) {
    const raw = {};
    for (const idx of LM_VALS) raw[idx] = { x: 1 - poseLM[idx].x, y: poseLM[idx].y };
    this._smooth(raw);
  }

  _scale() {
    const le = this.smoothed[LM.L_EYE], re = this.smoothed[LM.R_EYE];
    return Math.sqrt((re.x - le.x) ** 2 + (re.y - le.y) ** 2);
  }

  _ratio() {
    const n  = this.smoothed[LM.NOSE];
    const ls = this.smoothed[LM.L_SHLDR], rs = this.smoothed[LM.R_SHLDR];
    const sc = this._scale();
    return sc > 0 ? ((ls.y + rs.y) / 2 - n.y) / sc : null;
  }

  // ── PER-FRAME TICK ───────────────────────────────────────────
  tick(results, now) {
    const poseLM = results.poseLandmarks;

    // ── Step 1: AFK gate — NOSE + SHOULDERS only (_coreValid) ────
    // Eyes excluded intentionally: glasses glare or slight head turn
    // can drop eye confidence while the user is clearly still present.
    // AFK should only fire when the main body landmarks are gone.
    const coreOK = poseLM && this._coreValid(poseLM);

    if (!coreOK) {
      if (this.detecting) {
        if (this.warningActive) {
          this.warningActive = false;
          this.onWarning && this.onWarning(false);
        }
        if (!this.awayStartTime) this.awayStartTime = now;
        const secs = (now - this.awayStartTime) / 1000;
        if (secs >= 5 && !this.awayWarningActive) {
          this.awayWarningActive = true;
          this.onAway && this.onAway(true);
        }
      }
      if (this.calibMode && this.calibCtx && results.image) {
        const ctx = this.calibCtx;
        ctx.save(); ctx.scale(-1, 1);
        ctx.drawImage(results.image, -ctx.canvas.width, 0, ctx.canvas.width, ctx.canvas.height);
        ctx.restore();
      }
      return;
    }

    // ── Step 2: Core landmarks back — clear AFK ───────────────────
    if (this.awayStartTime) {
      this.awayStartTime = null;
      if (this.awayWarningActive) {
        this.emaRatio   = null;
        this.emaScale   = null;
        this.badStreak  = 0;
        this.goodStreak = 0;
        this.awayWarningActive= false;
        this.onAway && this.onAway(false);
      }
    }

    // ── Step 3: EMA smoothed values (for calibration) ─────────────
    this._extract(poseLM);

    // ── Step 4: Calibration mode ──────────────────────────────────
    if (this.calibMode) {
      this._drawCalibPreview(poseLM, results.image);

      if (now - this.calibStart > CFG.CALIB_TIMEOUT_MS) {
        this.calibMode = false;
        this.onCalibFail && this.onCalibFail('Timed out. Improve lighting and try again.');
        return;
      }

      if (now - this.lastCalibSamp >= CFG.CALIB_SAMPLE_MS) {
        this.lastCalibSamp = now;
        const ratio = this._ratio();
        const scale = this._scale();
        if (ratio !== null) {
          this.calibSamples.push({ ratio, scale });
          this.onCalibSample && this.onCalibSample(this.calibSamples.length, CFG.CALIB_SAMPLES);
          if (this.calibSamples.length >= CFG.CALIB_SAMPLES) {
            const n = this.calibSamples.length;
            this.baseRatio    = this.calibSamples.reduce((s, x) => s + x.ratio, 0) / n;
            this.baseScale    = this.calibSamples.reduce((s, x) => s + x.scale, 0) / n;
            this.calibSamples = [];
            this.calibMode    = false;
            this.onCalibDone && this.onCalibDone(this.baseRatio, this.baseScale);
          }
        }
      }
      return;
    }

    // ── Step 5: Posture detection — EMA + streak counting ──────
    // Uses eyes for scale. If eyes missing but core present (Step 1
    // passed), we simply skip detection — user is present, not AFK.
    if (!this._allValid(poseLM)) return;
    if (!this.detecting || !this.isCalibrated()) return;
    if (now - this.lastDetect < CFG.DETECT_INTERVAL_MS) return;
    this.lastDetect = now;

    // Raw values for this frame
    const lm       = poseLM;
    const rawScale = Math.sqrt(
      (lm[LM.R_EYE].x - lm[LM.L_EYE].x) ** 2 +
      (lm[LM.R_EYE].y - lm[LM.L_EYE].y) ** 2
    );
    if (rawScale === 0) return;
    const rawRatio = ((lm[LM.L_SHLDR].y + lm[LM.R_SHLDR].y) / 2 - lm[LM.NOSE].y) / rawScale;

    // EMA smoothing — a single noisy frame moves the EMA by only 20%
    // of the distance to the new value, so MediaPipe glitches can't
    // spike the EMA past the threshold by themselves.
    if (this.emaRatio === null) {
      this.emaRatio = rawRatio;   // seed with first real value
      this.emaScale = rawScale;
    } else {
      const a       = CFG.EMA_ALPHA;
      this.emaRatio = a * rawRatio + (1 - a) * this.emaRatio;
      this.emaScale = a * rawScale + (1 - a) * this.emaScale;
    }

    // Decision uses smoothed values — not raw
    const isBad = this.emaRatio < this.baseRatio * CFG.SLOUCH_THRESHOLD ||
                  this.emaScale > this.baseScale * CFG.LEAN_THRESHOLD;

    if (isBad) {
      this.badStreak++;
      this.goodStreak = 0;
      // Only trigger after EMA has stayed bad for BAD_STREAK_NEEDED consecutive ticks
      if (!this.warningActive && this.badStreak >= CFG.BAD_STREAK_NEEDED) {
        this.warningActive = true;
        this.onWarning && this.onWarning(true);
      }
    } else {
      this.goodStreak++;
      this.badStreak = 0;
      // Only clear after EMA has stayed good for GOOD_STREAK_NEEDED consecutive ticks
      if (this.warningActive && this.goodStreak >= CFG.GOOD_STREAK_NEEDED) {
        this.warningActive = false;
        this.goodStreak    = 0;
        this.onWarning && this.onWarning(false);
      }
    }
  }


  _drawCalibPreview(poseLM, image) {
    if (!this.calibCtx) return;
    const ctx = this.calibCtx;
    const W = ctx.canvas.width, H = ctx.canvas.height;

    // Draw mirrored camera feed
    ctx.save();
    ctx.scale(-1, 1);
    ctx.drawImage(image, -W, 0, W, H);
    ctx.restore();

    // Draw skeleton
    const pt = (idx) => ({
      x: Math.round((1 - poseLM[idx].x) * W),
      y: Math.round(poseLM[idx].y * H),
    });
    const nose = pt(LM.NOSE), ls = pt(LM.L_SHLDR), rs = pt(LM.R_SHLDR);

    ctx.strokeStyle = 'rgba(0,255,136,.7)';
    ctx.lineWidth = 2;
    [[nose, ls], [nose, rs], [ls, rs]].forEach(([a, b]) => {
      ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
    });
    ctx.fillStyle = '#00ff88';
    [nose, ls, rs].forEach(p => {
      ctx.beginPath(); ctx.arc(p.x, p.y, 5, 0, 2 * Math.PI); ctx.fill();
    });
  }
}

// ═══════════════════════════════════════════════════════════════
//  FOCUS TIMER
// ═══════════════════════════════════════════════════════════════
class FocusTimer {
  constructor({ focusMins, breakMins, cycles = 1, onTick, onPhaseChange, onComplete }) {
    this.focusMins     = focusMins;
    this.breakMins     = breakMins;
    this.totalCycles   = cycles;
    this.currentCycle  = 0;
    this.phase         = null;
    this.elapsed       = 0;
    this.duration      = 0;
    this.isPaused      = false;
    this.startTime     = null;
    this.pausedElapsed = 0;
    this.interval      = null;
    this.onTick        = onTick;
    this.onPhaseChange = onPhaseChange;
    this.onComplete    = onComplete;
  }

  start() {
    this.currentCycle = 1;
    this._startFocus();
  }

  _startFocus() {
    this.phase         = 'focus';
    this.elapsed       = 0;
    this.pausedElapsed = 0;
    this.duration      = this.focusMins * 60;
    this.startTime     = Date.now();
    this.isPaused      = false;
    this.onPhaseChange({ type: 'focus', cycle: this.currentCycle, total: this.totalCycles });
    this._run();
  }

  _startBreak() {
    this.phase         = 'break';
    this.elapsed       = 0;
    this.pausedElapsed = 0;
    this.duration      = this.breakMins * 60;
    this.startTime     = Date.now();
    this.isPaused      = false;
    this.onPhaseChange({ type: 'break', cycle: this.currentCycle, total: this.totalCycles });
    this._run();
  }

  _startCooldown() {
    this.phase         = 'cooldown';
    this.elapsed       = 0;
    this.pausedElapsed = 0;
    this.duration      = CFG.COOLDOWN_SECS;
    this.startTime     = Date.now();
    this.isPaused      = false;
    this.onPhaseChange({ type: 'cooldown', cycle: this.currentCycle, total: this.totalCycles });
    this._run();
  }

  _run() {
    clearInterval(this.interval);
    this.interval = setInterval(() => {
      if (this.isPaused) return;
      this.elapsed = this.pausedElapsed + Math.floor((Date.now() - this.startTime) / 1000);
      if (this.elapsed >= this.duration) {
        this.elapsed = this.duration;
        clearInterval(this.interval);
        this._phaseEnd();
        return;
      }
      this.onTick(this._state());
    }, 400);
  }

  _phaseEnd() {
    if (this.phase === 'focus') {
      this.onPhaseChange({ type: 'session-complete', cycle: this.currentCycle, total: this.totalCycles });
      if (this.currentCycle < this.totalCycles) {
        setTimeout(() => this._startBreak(), 50);
      } else {
        this.phase = null;
        this.onComplete();
      }
    } else if (this.phase === 'break') {
      this.onPhaseChange({ type: 'break-complete', cycle: this.currentCycle, total: this.totalCycles });
      this.currentCycle++;
      setTimeout(() => this._startCooldown(), 50);
    } else if (this.phase === 'cooldown') {
      this._startFocus();
    }
  }

  pause() {
    if (this.isPaused || this.phase === 'break' || this.phase === 'cooldown') return;
    this.isPaused      = true;
    this.pausedElapsed = this.elapsed;
    this.onTick(this._state());
  }

  resume() {
    if (!this.isPaused) return;
    this.isPaused  = false;
    this.startTime = Date.now();
    this._run();
  }

  stop() {
    clearInterval(this.interval);
    this.phase    = null;
    this.isPaused = false;
  }

  _state() {
    const rem = Math.max(0, this.duration - this.elapsed);
    const m   = Math.floor(rem / 60);
    const s   = rem % 60;
    return {
      phase:       this.phase,
      timeDisplay: `${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}`,
      progress:    this.duration > 0 ? this.elapsed / this.duration : 0,
      isPaused:    this.isPaused,
      cycle:       this.currentCycle,
      totalCycles: this.totalCycles,
      remaining:   rem,
    };
  }

  currentState() { return this._state(); }
}

// ═══════════════════════════════════════════════════════════════
//  DOM HELPERS
// ═══════════════════════════════════════════════════════════════
const $ = (id) => document.getElementById(id);

function showScreen(name) {
  document.querySelectorAll('.screen').forEach(s => s.classList.remove('on'));
  document.querySelectorAll('.ni').forEach(n => n.classList.remove('on'));
  const sc = document.getElementById('screen-' + name);
  if (sc) sc.classList.add('on');
  const ni = document.querySelector(`.ni[data-screen="${name}"]`);
  if (ni) ni.classList.add('on');
  state.currentScreen = name;

  if (name === 'dashboard') loadDashboard();
  if (name === 'history')   loadHistory();
  if (name === 'settings')  loadSettings();
}

// ═══════════════════════════════════════════════════════════════
//  CIRCULAR TIMER ARC
// ═══════════════════════════════════════════════════════════════
const ARC_R = 68;
const ARC_C = 2 * Math.PI * ARC_R; // ≈ 427

function setArc(progress) {
  const offset = ARC_C * (1 - Math.min(1, Math.max(0, progress)));
  $('timerArc').setAttribute('stroke-dashoffset', offset.toFixed(1));
}

// ═══════════════════════════════════════════════════════════════
//  ISLAND STATE PUSH
// ═══════════════════════════════════════════════════════════════
function pushIslandState(timerState, postureWarning = false, awayWarning = false) {
  if (!timerState) return;

  const phaseMap = {
    'focus':            'Focus Session',
    'break':            'Break',
    'cooldown':         'Break complete',
    'session-complete': 'Session complete',
    'break-complete':   'Break complete',
  };

  window.appAPI.sendIslandState({
    phase:        timerState.phase,
    timeDisplay:  timerState.timeDisplay,
    progress:     timerState.progress,
    isPaused:     timerState.isPaused,
    postureWarning,
    awayWarning,
    soundEnabled:  state.settings?.soundEnabled !== false,
    minimalIsland: state.settings?.minimalIsland || false,
    sessionLabel: phaseMap[timerState.phase] || 'Focus Session',
    cycleInfo:    timerState.totalCycles > 1
                    ? { current: timerState.cycle, total: timerState.totalCycles }
                    : null,
    cooldownCount: timerState.remaining,
  });
}

// ═══════════════════════════════════════════════════════════════
//  SESSION LOCK — disable/enable settings controls
// ═══════════════════════════════════════════════════════════════
function setSessionLocks(locked) {
  // Wrappers that get locked — everything in settings + the timer setup tabs/config
  const LOCK_IDS = [
    'lockAllSettings',   // entire settings content area (single wrapper)
    'lockTimerSetup',    // mode tabs + single/cycle config (not the active timer view)
  ];

  LOCK_IDS.forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    locked ? el.classList.add('locked') : el.classList.remove('locked');
  });

  const note = $('sessionActiveNote');
  if (note) note.style.display = locked ? 'flex' : 'none';
}
// ═══════════════════════════════════════════════════════════════

// Returns all video input devices. Labels are only populated after
// camera permission has been granted (first calibration/session).
async function getCameras() {
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.filter(d => d.kind === 'videoinput');
  } catch { return []; }
}

async function populateCameraDropdown() {
  const select = $('cameraSelect');
  if (!select) return;

  const cameras  = await getCameras();
  const savedId  = state.settings?.cameraDeviceId || '';

  // Preserve scroll position
  select.innerHTML = '<option value="">Default camera</option>';

  cameras.forEach((cam, i) => {
    const label = cam.label || `Camera ${i + 1}`;
    const opt   = document.createElement('option');
    opt.value       = cam.deviceId;
    opt.textContent = label;
    if (cam.deviceId === savedId) opt.selected = true;
    select.appendChild(opt);
  });
}
// ─────────────────────────────────────────────────────────────
//  SOUND NOTIFICATIONS — Web Audio API, no external files needed
// ─────────────────────────────────────────────────────────────

//  Uses getUserMedia + setInterval (NOT Camera class) so the
//  detection loop continues running when the window is minimized.
// ═══════════════════════════════════════════════════════════════
async function startCamera() {
  if (state.cameraInterval) return;   // already running

  const videoEl = $('videoEl');

  // Use saved camera device if set, otherwise fall back to system default
  const deviceId = state.settings?.cameraDeviceId;
  const videoConstraints = deviceId
    ? { deviceId: { exact: deviceId }, width: 640, height: 480 }
    : { width: 640, height: 480, facingMode: 'user' };

  const stream = await navigator.mediaDevices.getUserMedia({ video: videoConstraints });
  videoEl.srcObject = stream;

  // Guard against race condition: if metadata already loaded (2nd camera start
  // after calibration), onloadedmetadata won't fire again — check readyState first.
  await new Promise((resolve, reject) => {
    if (videoEl.readyState >= HTMLMediaElement.HAVE_METADATA) {
      videoEl.play().then(resolve).catch(reject);
    } else {
      videoEl.onloadedmetadata = () => videoEl.play().then(resolve).catch(reject);
      setTimeout(() => reject(new Error('Camera timeout')), 8000);
    }
  });

  // Refresh dropdown now that permission is granted — device labels now available
  populateCameraDropdown();

  // Initialise engine if needed
  if (!state.engine) state.engine = new PostureEngine();
  state.engine.loadCalibration(state.calibration);

  // Setup MediaPipe Pose
  state.pose = new Pose({
    locateFile: (f) => `https://cdn.jsdelivr.net/npm/@mediapipe/pose@0.5.1675469404/${f}`,
  });
  state.pose.setOptions({
    modelComplexity:        1,
    smoothLandmarks:        false,
    minDetectionConfidence: CFG.CONFIDENCE,
    minTrackingConfidence:  CFG.CONFIDENCE,
  });
  state.pose.onResults((results) => {
    state.engine.tick(results, performance.now());
  });

  // setInterval keeps firing even when window is minimized
  // 250ms = 4 FPS — detection rate and calibration rate
  state.cameraInterval = setInterval(async () => {
    if (state.pose && videoEl.readyState >= 2) {
      try { await state.pose.send({ image: videoEl }); } catch (_) {}
    }
  }, 250);
}

async function stopCamera() {
  if (state.cameraInterval) {
    clearInterval(state.cameraInterval);
    state.cameraInterval = null;
  }
  state.pose = null;
  const videoEl = $('videoEl');
  if (videoEl && videoEl.srcObject) {
    videoEl.srcObject.getTracks().forEach(t => t.stop());
    videoEl.srcObject = null;
  }
}

// ═══════════════════════════════════════════════════════════════
//  SESSION LOG HELPERS
// ═══════════════════════════════════════════════════════════════
function makeSessionId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

function localDateISO(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}

function todayISO() {
  return localDateISO();
}

async function logSession({ type, plannedMins, actualMins, completed, slouchCount, setId, setSequence }) {
  const session = {
    id:             makeSessionId(),
    date:           todayISO(),
    startedAt:      new Date().toISOString(),
    type,
    plannedMins,
    actualMins:     Math.max(0, actualMins),
    completed,
    postureEnabled: state.postureEnabled,
    warningCount:   slouchCount || 0,
    setId:          setId || null,
    setSequence:    setSequence || null,
  };
  await window.appAPI.saveSession(session);
}

// ═══════════════════════════════════════════════════════════════
//  TIMER SCREEN
// ═══════════════════════════════════════════════════════════════
function buildPresetButtons() {
  ['presetsRow', 'presetsRowCycle'].forEach(rowId => {
    const row = $(rowId);
    if (!row) return;
    row.innerHTML = '';

    const isSingle = rowId === 'presetsRow';
    const presets  = (isSingle ? state.settings?.singlePresets : state.settings?.cyclePresets) || [];
    const selKey   = isSingle ? 'selectedSinglePreset' : 'selectedCyclePreset';

    presets.forEach(p => {
      const btn = document.createElement('button');
      btn.className   = 'pbtn';
      btn.textContent = isSingle ? `${p.focusMins}m` : `${p.focusMins}m/${p.breakMins}m`;
      btn.dataset.id  = p.id;
      btn.addEventListener('click', () => selectPreset(p, rowId));
      row.appendChild(btn);
    });

    const custom = document.createElement('button');
    custom.className   = 'pbtn';
    custom.textContent = '+ Custom';
    custom.addEventListener('click', () => openPresetModal(isSingle ? 'single' : 'cycle'));
    row.appendChild(custom);

    if (presets.length > 0 && !state[selKey]) {
      state[selKey] = presets[0];
      updateTimerMeta();
    }
    if (state[selKey]) {
      const activeBtn = document.querySelector(`#${rowId} .pbtn[data-id="${state[selKey].id}"]`);
      if (activeBtn) activeBtn.classList.add('on');
    }
  });
}

function selectPreset(preset, rowId) {
  if (rowId === 'presetsRow') state.selectedSinglePreset = preset;
  else                        state.selectedCyclePreset  = preset;
  document.querySelectorAll(`#${rowId} .pbtn`).forEach(b => b.classList.remove('on'));
  const btn = document.querySelector(`#${rowId} .pbtn[data-id="${preset.id}"]`);
  if (btn) btn.classList.add('on');
  updateTimerMeta();
}

function updateTimerMeta() {
  const sp = state.selectedSinglePreset;
  if (sp) $('cfgFocusVal')  && ($('cfgFocusVal').textContent  = sp.focusMins + ' min');

  const cp = state.selectedCyclePreset;
  if (cp) {
    $('cfgFocusValC') && ($('cfgFocusValC').textContent = cp.focusMins + ' min');
    $('cfgBreakValC') && ($('cfgBreakValC').textContent = cp.breakMins + ' min');
  }
  updateTotalTime();
}

function updateTotalTime() {
  const p = state.selectedCyclePreset;
  if (!p || !$('cfgTotalVal')) return;
  const total = state.cycleCount * (p.focusMins + p.breakMins) - p.breakMins;
  const h = Math.floor(total / 60), m = total % 60;
  $('cfgTotalVal').textContent = h > 0 ? `~${h}h ${m > 0 ? m + 'm' : ''}` : `~${m}m`;
}

function openPresetModal(mode) {
  state.presetModalMode = mode;
  $('presetModal').style.display = 'flex';
  $('customFocus').value = state.customFocus;
  $('customBreak').value = state.customBreak;
  const breakRow = $('customBreakRow');
  if (breakRow) breakRow.style.display = mode === 'single' ? 'none' : '';
}

// Start session
async function startSession(mode) {
  const preset = mode === 'single' ? state.selectedSinglePreset : state.selectedCyclePreset;
  if (!preset) return;
  const cycles = mode === 'cycle' ? state.cycleCount : 1;
  state.timerMode    = mode;
  state.postureEnabled = mode === 'single'
    ? $('togglePostureSingle').classList.contains('on')
    : $('togglePostureCycle').classList.contains('on');
  state.slouchCount  = 0;
  state.sessionSetId = cycles > 1 ? makeSessionId() : null;

  // Show active view
  $('timer-setup').style.display = 'none';
  $('timer-active').style.display = 'block';
  $('postureWarn').style.display  = 'none';

  // Create and start timer
  let currentPhaseLog = null;
  let phaseSequence   = 0;

  state.timer = new FocusTimer({
    focusMins: preset.focusMins,
    breakMins: preset.breakMins,
    cycles,
    onTick: (ts) => {
      // Update circular arc and text
      $('timerText').textContent      = ts.timeDisplay;
      setArc(ts.progress);
      $('timerPhaseText').textContent  = ts.isPaused ? 'PAUSED' : ts.phase?.toUpperCase() || '';

      // Update pause button icon (CSS bars vs play triangle, no emoji)
      const pauseIcon  = $('pauseIcon');
      const pauseLabel = $('pauseLabel');
      if (pauseIcon && pauseLabel) {
        if (ts.isPaused) {
          pauseIcon.className = 'btn-pause-icon is-play';
          pauseLabel.textContent = 'Resume';
        } else {
          pauseIcon.className = 'btn-pause-icon';
          pauseIcon.innerHTML = '<span></span><span></span>';
          pauseLabel.textContent = 'Pause';
        }
      }
      // Push to island — include both warning types
      pushIslandState(ts,
        state.engine?.warningActive    || false,
        state.engine?.awayWarningActive|| false
      );
    },
    onPhaseChange: async ({ type, cycle, total }) => {
      phaseSequence++;

      // Log the phase that just completed
      if (currentPhaseLog) {
        // 'session-complete' / 'break-complete' means the timer elapsed naturally
        const wasCompleted = ['session-complete', 'break-complete'].includes(type);
        // state.timer.elapsed is the seconds actually spent in the phase that just ended.
        // When wasCompleted=true it equals state.timer.duration (timer ran to 0).
        const actualMins = state.timer
          ? Math.max(1, Math.round(state.timer.elapsed / 60))
          : (wasCompleted ? currentPhaseLog.plannedMins : 0);

        await logSession({
          type:         currentPhaseLog.type,
          plannedMins:  currentPhaseLog.plannedMins,
          actualMins,
          completed:    wasCompleted,
          slouchCount:  currentPhaseLog.type === 'focus' ? state.slouchCount : 0,
          setId:        state.sessionSetId,
          setSequence:  phaseSequence - 1,
        });
        if (currentPhaseLog.type === 'focus') state.slouchCount = 0;
      }

      // Update label
      const labelMap = {
        'focus':            cycles > 1 ? `Session cycle · ${cycle} of ${total}` : 'Focus session',
        'break':            'Break',
        'cooldown':         'Break complete',
        'session-complete': cycles > 1 ? `Session cycle · ${cycle} of ${total}` : 'Session complete',
        'break-complete':   'Break complete',
      };
      $('activeLabel').textContent = labelMap[type] || type;
      $('timerPhaseText').textContent = type.toUpperCase().replace('-', ' ');

      // Posture detection: on during focus, off during break/cooldown
      if (state.postureEnabled && state.engine) {
        if (type === 'focus') {
          state.engine.startDetection(
            // Posture warning callback
            (isActive) => {
              $('postureWarn').style.display = isActive ? 'flex' : 'none';
              if (isActive) state.slouchCount++;
              if (state.timer) pushIslandState(state.timer.currentState(), isActive, state.engine.awayWarningActive);
            },
            // Away warning callback (landmarks missing for 5s)
            (isAway) => {
              $('awayWarn').style.display = isAway ? 'flex' : 'none';
              if (state.timer) pushIslandState(state.timer.currentState(), state.engine.warningActive, isAway);
            }
          );
        } else {
          state.engine.stopDetection();
          $('postureWarn').style.display = 'none';
          if ($('awayWarn')) $('awayWarn').style.display = 'none';
        }
      }

      // Track which phase is currently running (for logging when it ends)
      if (['focus', 'break'].includes(type)) {
        currentPhaseLog = {
          type,
          plannedMins: type === 'focus' ? preset.focusMins : preset.breakMins,
        };
      } else {
        currentPhaseLog = null;
      }

      // Push island notification state
      if (type === 'session-complete' || type === 'break-complete' || type === 'cooldown') {
        const remaining = type === 'cooldown' ? CFG.COOLDOWN_SECS : 0;
        window.appAPI.sendIslandState({
          phase:        type,
          timeDisplay:  type === 'cooldown' ? `${CFG.COOLDOWN_SECS}` : state.timer?.currentState()?.timeDisplay || '00:00',
          progress:     type === 'session-complete' ? 1 : 0,
          isPaused:     false,
          postureWarning: false,
          sessionLabel: labelMap[type],
          cycleInfo:    total > 1 ? { current: cycle, total } : null,
          cooldownCount: remaining,
        });
      }
    },
    onComplete: async () => {
      // Push completion state to island — it auto-expands for 5s
      const label = state.timerMode === 'cycle' ? 'Session cycle complete' : 'Session complete';
      window.appAPI.sendIslandState({
        phase:          'cycle-complete',
        timeDisplay:    '00:00',
        progress:       1,
        isPaused:       false,
        postureWarning: false,
        awayWarning:    false,
        sessionLabel:   label,
        cycleInfo:      null,
        cooldownCount:  0,
      });
      // Wait for the island completion card to be visible, then hide island
      await endSession(true, 5200);
    },
  });

  // Start camera and detection if posture enabled
  if (state.postureEnabled) {
    try {
      await startCamera();
    } catch (e) {
      console.error('Camera start failed:', e);
      await stopCamera();   // release any partial stream acquired before the failure
      // Disable posture for this session rather than silently failing
      state.postureEnabled = false;
      $('togglePostureSingle')?.classList.replace('on', 'off');
      $('togglePostureCycle')?.classList.replace('on', 'off');
      console.warn('Posture detection disabled for this session — camera unavailable');
    }
  }

  state.isRunning = true;
  state.timer.start();
  setSessionLocks(true);   // lock settings controls for duration of session

  // Tell main to minimize app and show island
  window.appAPI.sessionStart();
}

async function endSession(completed = false, completionDisplayMs = 0) {
  if (!state.isRunning) return;
  state.isRunning = false;
  state.sessionSetId = null;

  if (state.timer) { state.timer.stop(); state.timer = null; }
  if (state.engine) { state.engine.stopDetection(); }
  if (state.postureEnabled) await stopCamera();

  // If called after a natural completion, keep island visible briefly
  if (completionDisplayMs > 0) {
    await new Promise(r => setTimeout(r, completionDisplayMs));
  }

  window.appAPI.sessionEnd();
  setSessionLocks(false);  // unlock settings controls

  // Reset timer UI
  $('timer-setup').style.display = 'block';
  $('timer-active').style.display = 'none';
  $('postureWarn').style.display  = 'none';
  if ($('awayWarn')) $('awayWarn').style.display = 'none';
  $('timerText').textContent      = '00:00';
  $('timerPhaseText').textContent = 'FOCUS';
  setArc(0);
}

// Pause / Resume from UI
function handlePauseResume() {
  if (!state.timer) return;
  if (state.timer.isPaused) { state.timer.resume(); }
  else                      { state.timer.pause();  }
}

// Stop from UI
async function handleStop() {
  if (!state.timer || !state.isRunning) return;
  // Log current partial phase
  const ts = state.timer.currentState();
  if (ts.phase === 'focus' || ts.phase === 'break') {
    await logSession({
      type:         ts.phase,
      plannedMins:  ts.phase === 'focus' ? state.timer.focusMins : state.timer.breakMins,
      actualMins:   state.timer.elapsed ? Math.round(state.timer.elapsed / 60) : 0,
      completed:    false,
      slouchCount:  ts.phase === 'focus' ? state.slouchCount : 0,
      setId:        state.sessionSetId,
      setSequence:  state.timer.currentCycle,
    });
  }
  await endSession(false);
}

// ═══════════════════════════════════════════════════════════════
//  DASHBOARD
// ═══════════════════════════════════════════════════════════════
async function loadDashboard() {
  const sessions = await window.appAPI.getSessions();
  const today    = todayISO();
  const todaySess= sessions.filter(s => s.date === today && s.type === 'focus');
  const focusMins= todaySess.reduce((t, s) => t + (s.actualMins || 0), 0);
  const completed= todaySess.filter(s => s.completed).length;

  // Format focus time
  const h = Math.floor(focusMins / 60), m = focusMins % 60;
  $('statFocusTime').textContent = focusMins === 0 ? '0m' : h > 0 ? `${h}h ${m > 0 ? m + 'm' : ''}` : `${m}m`;
  $('statFocusSub').textContent  = `${todaySess.length} session${todaySess.length !== 1 ? 's' : ''}`;
  $('statCompleted').textContent = completed;

  // Streak
  const streak = calcStreak(sessions);
  $('statStreak').textContent    = streak;

  // Weekly chart
  buildWeekChart(sessions);

  // Today's sessions block — independent of chart interaction
  const todaySessions = sessions.filter(s => s.date === today);
  buildRecentList(todaySessions);
}

function calcStreak(sessions) {
  const focusDays = new Set(sessions.filter(s => s.type === 'focus' && s.completed).map(s => s.date));
  let streak = 0;
  let d = new Date();
  while (true) {
    const iso = localDateISO(d);
    if (focusDays.has(iso)) { streak++; d.setDate(d.getDate() - 1); }
    else break;
  }
  return streak;
}

function buildWeekChart(sessions) {
  const chart   = $('weekChart');
  const tooltip = $('chartTooltip');
  if (!chart) return;

  chart.innerHTML = '';
  if (tooltip) tooltip.style.display = 'none';

  const today = new Date();
  const vals  = [];
  for (let i = 6; i >= 0; i--) {
    const d       = new Date(today);
    d.setDate(today.getDate() - i);
    const dateStr = localDateISO(d);
    const label   = d.toLocaleDateString('en', { weekday: 'short' }).slice(0, 1).toUpperCase();
    const mins    = sessions
      .filter(s => s.date === dateStr && s.type === 'focus')
      .reduce((sum, s) => sum + (s.actualMins || 0), 0);
    vals.push({ dateStr, label, mins, d });
  }

  const mx       = Math.max(...vals.map(v => v.mins), 1);
  let activeBar  = null;

  vals.forEach(v => {
    const pct = (v.mins / mx) * 100;

    const bw = document.createElement('div');
    bw.className    = 'bw';
    bw.dataset.date = v.dateStr;
    bw.innerHTML    = `
      <div class="bt">
        <div class="bf" style="height:${pct}%"></div>
      </div>
      <div class="bl">${v.label}</div>`;

    bw.addEventListener('click', (e) => {
      e.stopPropagation();

      if (activeBar === bw) {
        bw.classList.remove('ct-active');
        activeBar = null;
        if (tooltip) tooltip.style.display = 'none';
        return;
      }

      if (activeBar) activeBar.classList.remove('ct-active');
      activeBar = bw;
      bw.classList.add('ct-active');

      // Compute stats for this day
      const dayFocus     = sessions.filter(s => s.date === v.dateStr && s.type === 'focus');
      const totalMins    = dayFocus.reduce((sum, s) => sum + (s.actualMins || 0), 0);
      const sessionCount = dayFocus.filter(s => s.completed).length;

      const focusStr = totalMins === 0 ? '—'
        : totalMins < 60 ? `${totalMins}m`
        : `${Math.floor(totalMins / 60)}h${totalMins % 60 > 0 ? ` ${totalMins % 60}m` : ''}`;

      const todayStr     = localDateISO(today);
      const yesterdayStr = localDateISO(new Date(Date.now() - 86400000));
      const dayLabel     = v.dateStr === todayStr     ? 'Today'
                         : v.dateStr === yesterdayStr ? 'Yesterday'
                         : v.d.toLocaleDateString('en', { weekday: 'long', month: 'short', day: 'numeric' });

      const ctDay   = $('ctDay');
      const ctFocus = $('ctFocus');
      const ctDone  = $('ctDone');
      if (ctDay)   ctDay.textContent   = dayLabel;
      if (ctFocus) ctFocus.textContent = focusStr;
      if (ctDone)  ctDone.textContent  = sessionCount === 0 ? '—' : `${sessionCount}`;

      if (tooltip) {
        tooltip.style.display = 'block';
        const barRect  = bw.getBoundingClientRect();
        const cardEl   = chart.closest('.card') || chart.parentElement;
        const cardRect = cardEl.getBoundingClientRect();
        tooltip.style.left   = `${barRect.left - cardRect.left + barRect.width / 2}px`;
        tooltip.style.bottom = `${cardRect.bottom - barRect.top + 4}px`;
      }
    });

    chart.appendChild(bw);
  });

  // Click outside chart hides tooltip and deselects bar
  const outsideClick = () => {
    if (activeBar) { activeBar.classList.remove('ct-active'); activeBar = null; }
    if (tooltip) tooltip.style.display = 'none';
  };
  document.removeEventListener('click', chart._outsideClick);
  chart._outsideClick = outsideClick;
  document.addEventListener('click', outsideClick);
}

function buildRecentList(sessions) {
  const list = $('recentList');
  if (!list) return;
  const recent = [...sessions].reverse();
  if (recent.length === 0) { list.innerHTML = '<div class="empty-state">No sessions today.</div>'; return; }
  list.innerHTML = recent.map(s => {
    const dur  = s.actualMins >= 60 ? `${Math.floor(s.actualMins/60)}h ${s.actualMins%60}m` : `${s.actualMins}m`;
    const type = s.setId ? 'cycle' : s.type;
    const time = s.startedAt ? new Date(s.startedAt).toLocaleTimeString('en', { hour: '2-digit', minute: '2-digit' }) : '';
    return `<div class="srow">
      <div class="sdot ${type}"></div>
      <span class="sname">${s.type === 'focus' ? 'Focus' : 'Break'}${s.setId ? ' · cycle' : ''}</span>
      <span class="stime">${time}</span>
      <span class="sdur">${dur}</span>
      <span class="sbadge ${s.completed ? 'ok' : 'no'}">${s.completed ? 'Completed' : 'Incomplete'}</span>
    </div>`;
  }).join('');
}

// ═══════════════════════════════════════════════════════════════
//  HISTORY
// ═══════════════════════════════════════════════════════════════
async function loadHistory() {
  const sessions = await window.appAPI.getSessions();
  const histList = $('histList');
  const histSum  = $('histSummary');
  if (!histList || !histSum) return;

  if (sessions.length === 0) {
    histList.innerHTML = '<div class="empty-state">No sessions yet.</div>';
    histSum.textContent = '';
    return;
  }

  // Weekly total
  const weekAgo   = new Date(); weekAgo.setDate(weekAgo.getDate() - 7);
  const weekSess  = sessions.filter(s => s.type === 'focus' && new Date(s.startedAt) >= weekAgo);
  const weekMins  = weekSess.reduce((t,s) => t + (s.actualMins||0), 0);
  const wh = Math.floor(weekMins/60), wm = weekMins%60;
  histSum.textContent = `This week · ${wh > 0 ? wh+'h ':''}${wm}m focus · ${weekSess.length} sessions`;

  // Group by date
  const grouped = {};
  [...sessions].reverse().forEach(s => {
    const d = s.date || s.startedAt?.slice(0,10) || 'Unknown';
    if (!grouped[d]) grouped[d] = [];
    grouped[d].push(s);
  });

  const focusIco = `<svg viewBox="0 0 24 24"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>`;
  const breakIco = `<svg viewBox="0 0 24 24"><path d="M18 8h1a4 4 0 0 1 0 8h-1"/><path d="M2 8h16v9a4 4 0 0 1-4 4H6a4 4 0 0 1-4-4V8z"/></svg>`;
  const cycleIco = `<svg viewBox="0 0 24 24"><polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/></svg>`;

  const today     = todayISO();
  const yesterday = new Date(); yesterday.setDate(yesterday.getDate()-1);
  const yISO      = localDateISO(yesterday);

  histList.innerHTML = Object.entries(grouped).map(([date, items]) => {
    const label = date === today ? 'Today' : date === yISO ? 'Yesterday' : date;
    const rows  = items.map(s => {
      const dur = s.actualMins >= 60 ? `${Math.floor(s.actualMins/60)}h ${s.actualMins%60}m` : `${s.actualMins}m`;
      const cls = s.setId ? 'cycle' : s.type;
      const ico = s.setId ? cycleIco : s.type === 'focus' ? focusIco : breakIco;
      const name = s.type === 'focus' ? 'Focus session' : 'Break';
      const time = s.startedAt ? new Date(s.startedAt).toLocaleTimeString('en',{hour:'2-digit',minute:'2-digit',hour12:false}) : '';
      return `<div class="hr">
        <div class="hi ${cls}">${ico}</div>
        <div class="hm">
          <div class="hn">${name}</div>
          <div class="hmt">${time}${s.plannedMins?' · '+s.plannedMins+'m planned':''}</div>
        </div>
        <div class="hrt">
          <div class="hdur">${dur}</div>
          <div class="hst ${s.completed?'ok':'no'}">${s.completed?'Completed':'Incomplete'}</div>
        </div>
      </div>`;
    }).join('');
    return `<div class="hg">${label}</div>${rows}`;
  }).join('');
}

// ═══════════════════════════════════════════════════════════════
//  SETTINGS
// ═══════════════════════════════════════════════════════════════
async function loadSettings() {
  // Calibration status
  updateCalibStatus();

  // Default posture toggle
  const toggle = $('toggleDefaultPosture');
  if (toggle) {
    toggle.classList.toggle('on',  state.settings?.defaultPostureEnabled !== false);
    toggle.classList.toggle('off', state.settings?.defaultPostureEnabled === false);
  }

  // Sound notifications toggle
  const soundToggle = $('toggleSound');
  if (soundToggle) {
    soundToggle.classList.toggle('on',  state.settings?.soundEnabled !== false);
    soundToggle.classList.toggle('off', state.settings?.soundEnabled === false);
  }

  const minToggle = $('toggleMinimalIsland');
  if (minToggle) {
    const isMin = state.settings?.minimalIsland === true;
    minToggle.classList.toggle('on',  isMin);
    minToggle.classList.toggle('off', !isMin);
  }

  // Camera dropdown
  await populateCameraDropdown();

  // Slouch sensitivity buttons — mark whichever matches saved threshold
  const saved = state.settings?.slouchThreshold ?? 0.85;
  document.querySelectorAll('.sens-btn').forEach(btn => {
    const val = parseFloat(btn.dataset.threshold);
    btn.classList.toggle('on', val === saved);
  });

  // Sync lock state in case user navigated to Settings mid-session
  setSessionLocks(state.isRunning);
}

function updateCalibStatus() {
  const calStatus = $('calStatus');
  if (!calStatus) return;
  if (state.calibration) {
    const d  = new Date(state.calibration.calibratedAt);
    const ds = d.toLocaleDateString('en', { month:'short', day:'numeric', year:'numeric' });
    calStatus.innerHTML = `<div class="cald ok"></div><span>Calibrated · ${ds}</span>`;
    // Change button label to indicate this is a re-run
    const btn = $('btnCalibrate');
    if (btn) btn.textContent = 'Re-calibrate';
  } else {
    calStatus.innerHTML = `<div class="cald no"></div><span>Not calibrated — posture detection unavailable</span>`;
    const btn = $('btnCalibrate');
    if (btn) btn.textContent = 'Calibrate';
  }
}

// ═══════════════════════════════════════════════════════════════
//  CALIBRATION MODAL
// ═══════════════════════════════════════════════════════════════
// ── Waits until PostureEngine has processed at least one frame ─
function waitForFirstResult(timeoutMs = 12000) {
  return new Promise(resolve => {
    const iv = setInterval(() => {
      if (state.engine?.smoothed) { clearInterval(iv); resolve(true); }
    }, 150);
    setTimeout(() => { clearInterval(iv); resolve(false); }, timeoutMs);
  });
}

async function openCalibModal() {
  $('calibModal').style.display = 'flex';

  // Reset dots and status
  for (let i = 0; i < 5; i++) $(`cd${i}`).classList.remove('filled');
  const setStatus  = (s) => { $('calibStatusText').textContent  = s; };
  const setOverlay = (s) => { $('calibOverlayText').textContent = s; $('calibOverlayText').style.display = s ? 'flex' : 'none'; };

  setStatus('Starting camera…');
  setOverlay('Starting camera…');

  if (!state.engine) state.engine = new PostureEngine();
  state.engine.loadCalibration(state.calibration);
  // Reset smoothed so waitForFirstResult detects fresh start
  state.engine.smoothed   = null;
  state.engine.firstFrame = true;

  // Step 1 — camera stream
  try {
    await startCamera();
  } catch (e) {
    setStatus('Camera error: ' + e.message);
    setOverlay('Camera unavailable');
    return;
  }

  // Step 2 — wait for MediaPipe WASM to initialise and produce first frame
  setStatus('Loading pose detection model… (first run may take ~10s)');
  setOverlay('Loading model…');

  const ready = await waitForFirstResult(15000);

  if (!ready) {
    setStatus('Model timed out. Check your internet connection and try again.');
    setOverlay('Timed out');
    await stopCamera();
    return;
  }

  setOverlay('');   // hide overlay — camera preview is now visible
  setStatus('Sit up straight and hold still…');

  // Step 3 — collect calibration samples
  const canvas = $('calibCanvas');
  const ctx    = canvas.getContext('2d');

  state.engine.startCalibration(
    ctx,
    (n, total) => {
      setStatus(`Collecting sample ${n} of ${total}…`);
      for (let i = 0; i < n; i++) $(`cd${i}`).classList.add('filled');
    },
    async (baseRatio, baseScale) => {
      state.calibration = { baseRatio, baseScale, calibratedAt: new Date().toISOString() };
      await window.appAPI.saveCalibration({ baseRatio, baseScale });
      setStatus('Calibration complete!');
      for (let i = 0; i < 5; i++) $(`cd${i}`).classList.add('filled');
      await stopCamera();
      setTimeout(() => { $('calibModal').style.display = 'none'; updateCalibStatus(); }, 1200);
    },
    async (reason) => {
      setStatus('Failed: ' + reason);
      setOverlay('Try again');
      await stopCamera();
    },
  );
}

async function closeCalibModal() {
  $('calibModal').style.display = 'none';
  if (state.engine) state.engine.stopCalibration();
  if (!state.isRunning) await stopCamera();
}

// ═══════════════════════════════════════════════════════════════
//  QUIT CONFIRM
// ═══════════════════════════════════════════════════════════════
function showQuitConfirm() {
  $('quitModal').style.display = 'flex';
}

async function confirmQuit() {
  $('quitModal').style.display = 'none';
  // Log partial session if running
  if (state.isRunning) await handleStop();
  window.appAPI.closeWindow();
}

// ═══════════════════════════════════════════════════════════════
//  INIT
// ═══════════════════════════════════════════════════════════════
async function init() {
  // Load settings and calibration
  state.settings    = await window.appAPI.getSettings();
  state.calibration = await window.appAPI.getCalibration();

  // Apply saved slouch threshold immediately
  CFG.SLOUCH_THRESHOLD = state.settings?.slouchThreshold ?? CFG.SLOUCH_THRESHOLD;

  // Init engine with calibration
  state.engine = new PostureEngine();
  state.engine.loadCalibration(state.calibration);

  // Apply default posture setting to toggles
  const defPosture = state.settings?.defaultPostureEnabled !== false;
  $('togglePostureSingle')?.classList.toggle('off', !defPosture);
  $('togglePostureSingle')?.classList.toggle('on',   defPosture);
  $('togglePostureCycle')?.classList.toggle('off',  !defPosture);
  $('togglePostureCycle')?.classList.toggle('on',    defPosture);
  state.postureEnabled = defPosture;

  // Build preset buttons
  buildPresetButtons();

  // Load dashboard
  loadDashboard();

  // ── EVENT LISTENERS ─────────────────────────────────────────

  // Titlebar
  $('btnMin').addEventListener('click',   () => window.appAPI.minimize());
  $('btnMax').addEventListener('click',   () => window.appAPI.maximizeWindow());
  $('btnClose').addEventListener('click', () => {
    if (state.isRunning) showQuitConfirm();
    else window.appAPI.closeWindow();
  });

  // Sidebar navigation
  document.querySelectorAll('.ni').forEach(n => {
    n.addEventListener('click', () => showScreen(n.dataset.screen));
  });

  // Timer mode tabs
  document.querySelectorAll('.tab').forEach(tab => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach(t => t.classList.remove('on'));
      tab.classList.add('on');
      state.timerMode = tab.dataset.mode;
      $('cfg-single').style.display = state.timerMode === 'single' ? 'block' : 'none';
      $('cfg-cycle').style.display  = state.timerMode === 'cycle'  ? 'block' : 'none';
    });
  });

  // Cycle count buttons
  document.querySelectorAll('.cbtn').forEach(b => {
    b.addEventListener('click', () => {
      document.querySelectorAll('.cbtn').forEach(x => x.classList.remove('on'));
      b.classList.add('on');
      if (b.dataset.count === 'custom') {
        $('cycleCustomInput').style.display = 'block';
        $('cycleCustomCount').focus();
      } else {
        $('cycleCustomInput').style.display = 'none';
        state.cycleCount = parseInt(b.dataset.count);
        updateTotalTime();
      }
    });
  });

  $('cycleCustomCount')?.addEventListener('input', (e) => {
    state.cycleCount = Math.max(2, Math.min(20, parseInt(e.target.value) || 2));
    updateTotalTime();
  });

  // Posture toggles
  ['togglePostureSingle','togglePostureCycle'].forEach(id => {
    $(id)?.addEventListener('click', function() {
      this.classList.toggle('on');
      this.classList.toggle('off');
      state.postureEnabled = this.classList.contains('on');
    });
  });

  // Start buttons
  $('btnStartSingle')?.addEventListener('click', () => startSession('single'));
  $('btnStartCycle')?.addEventListener('click',  () => startSession('cycle'));

  // Active timer controls
  $('btnPauseResume')?.addEventListener('click', handlePauseResume);
  $('btnStop')?.addEventListener('click',        handleStop);

  // Settings
  $('btnCalibrate')?.addEventListener('click',   openCalibModal);
  $('btnCancelCalib')?.addEventListener('click', closeCalibModal);

  // Camera selection
  $('cameraSelect')?.addEventListener('change', async function () {
    state.settings.cameraDeviceId = this.value;
    await window.appAPI.saveSettings(state.settings);
  });

  $('btnRefreshCams')?.addEventListener('click', () => populateCameraDropdown());

  // Slouch sensitivity picker
  document.querySelectorAll('.sens-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const val = parseFloat(btn.dataset.threshold);
      CFG.SLOUCH_THRESHOLD = val;
      state.settings.slouchThreshold = val;
      await window.appAPI.saveSettings(state.settings);
      // Update active state on buttons
      document.querySelectorAll('.sens-btn').forEach(b => b.classList.remove('on'));
      btn.classList.add('on');
    });
  });

  $('btnClearData')?.addEventListener('click', async () => {
    if (!confirm('This will permanently delete all session history, calibration data, and reset all settings to defaults.\n\nThis cannot be undone. Continue?')) return;
    const ok = await window.appAPI.clearAllData();
    if (ok) {
      state.calibration = null;
      state.settings    = await window.appAPI.getSettings();
      loadSettings();
      loadDashboard();
    }
  });

  $('toggleDefaultPosture')?.addEventListener('click', async function() {
    this.classList.toggle('on');
    this.classList.toggle('off');
    const val = this.classList.contains('on');
    state.settings.defaultPostureEnabled = val;
    await window.appAPI.saveSettings(state.settings);
  });

  $('toggleSound')?.addEventListener('click', async function () {
    this.classList.toggle('on');
    this.classList.toggle('off');
    state.settings.soundEnabled = this.classList.contains('on');
    await window.appAPI.saveSettings(state.settings);
  });

  $('toggleMinimalIsland')?.addEventListener('click', async function () {
    this.classList.toggle('on');
    this.classList.toggle('off');
    state.settings.minimalIsland = this.classList.contains('on');
    await window.appAPI.saveSettings(state.settings);
    if (state.timer && state.isRunning) {
      pushIslandState(
        state.timer.currentState(),
        state.engine?.warningActive     || false,
        state.engine?.awayWarningActive || false
      );
    }
  });

  // Quit modal
  $('btnQuitCancel')?.addEventListener('click',  () => $('quitModal').style.display = 'none');
  $('btnQuitConfirm')?.addEventListener('click', confirmQuit);

  // Custom preset modal
  $('btnClosePreset')?.addEventListener('click', () => $('presetModal').style.display = 'none');
  $('btnPresetCancel')?.addEventListener('click', () => $('presetModal').style.display = 'none');
  $('btnPresetApply')?.addEventListener('click', async () => {
    const f = Math.max(1, Math.min(180, parseInt($('customFocus').value) || 25));
    const b = Math.max(1, Math.min(60,  parseInt($('customBreak').value)  || 5));
    state.customFocus = f; state.customBreak = b;
    const newPreset = { id: makeSessionId(), focusMins: f, breakMins: b };
    const listKey   = state.presetModalMode === 'single' ? 'singlePresets' : 'cyclePresets';
    const rowId     = state.presetModalMode === 'single' ? 'presetsRow'    : 'presetsRowCycle';
    if (!state.settings[listKey]) state.settings[listKey] = [];
    state.settings[listKey].push(newPreset);
    await window.appAPI.saveSettings(state.settings);
    $('presetModal').style.display = 'none';
    buildPresetButtons();
    selectPreset(newPreset, rowId);
  });

  // ── IPC FROM MAIN ────────────────────────────────────────────

  // Update banner
  window.appAPI.onUpdateAvailable((info) => {
    const banner = $('updateBanner');
    const text   = $('updateBannerText');
    if (!banner) return;

    if (text) text.textContent = `Focusform v${info.version} is available`;
    banner.style.display = 'flex';

    $('btnUpdate')?.addEventListener('click', () => {
      window.appAPI.openExternal(info.downloadUrl);
    });

    $('btnDismissUpdate')?.addEventListener('click', () => {
      banner.style.display = 'none';
    });
  });

  // Island actions forwarded here (pause/resume, stop)
  window.appAPI.onFromIsland(({ type }) => {
    if (type === 'pause-resume') handlePauseResume();
    if (type === 'stop')         handleStop();
  });

  // Quit requested (from tray or island quit button while session active)
  window.appAPI.onQuitRequested(() => {
    if (state.isRunning) showQuitConfirm();
    else window.appAPI.closeWindow();
  });
}

// ── BOOT ──────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', async () => {
  await init();
  // Ensure dashboard is visible and data is loaded on first paint
  showScreen('dashboard');
});
