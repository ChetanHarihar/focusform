'use strict';

// ── CONFIG ─────────────────────────────────────────────────────
const AUTO_COLLAPSE_MS    = 3000;   // island stays expanded for 3s on auto-trigger
const WARNING_COOLDOWN_MS = 5000;   // ms before warning can auto-expand again

// ── AUDIO — runs here because main window is minimized during sessions ──
let _soundEnabled = true;
function playTone(type) {
  if (!_soundEnabled) return;
  try {
    const ctx    = new (window.AudioContext || window.webkitAudioContext)();
    const master = ctx.createGain();
    master.gain.setValueAtTime(0.4, ctx.currentTime);
    master.connect(ctx.destination);

    let maxEnd = 0;
    const schedule = (freq, startAt, duration) => {
      maxEnd = Math.max(maxEnd, startAt + duration);
      const osc  = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, ctx.currentTime + startAt);
      gain.gain.setValueAtTime(0, ctx.currentTime + startAt);
      gain.gain.linearRampToValueAtTime(1, ctx.currentTime + startAt + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + startAt + duration);
      osc.connect(gain);
      gain.connect(master);
      osc.start(ctx.currentTime + startAt);
      osc.stop(ctx.currentTime + startAt + duration);
    };

    if (type === 'session') {
      schedule(523, 0,    0.18);
      schedule(659, 0.22, 0.28);
    } else if (type === 'break') {
      schedule(440, 0,    0.15);
      schedule(349, 0.18, 0.35);
    } else if (type === 'posture-warn') {
      schedule(523, 0,    0.10);
      schedule(392, 0.14, 0.18);
    } else if (type === 'afk-warn') {
      schedule(330, 0,    0.22);
    }

    setTimeout(() => ctx.close(), (maxEnd + 0.3) * 1000);
  } catch (e) {}
}

// ── DOM REFS ───────────────────────────────────────────────────
const island      = document.getElementById('island');
const idleTime    = document.getElementById('idleTime');
const expLabel    = document.getElementById('expLabel');
const expTime     = document.getElementById('expTime');
const expWarn     = document.getElementById('expWarn');
const expBarFill  = document.getElementById('expBarFill');
const cooldownView= document.getElementById('cooldownView');
const cooldownNum = document.getElementById('cooldownNum');
const timerView   = document.getElementById('timerView');
const btnPause    = document.getElementById('btnPause');
const btnOpen     = document.getElementById('btnOpen');
const btnQuit     = document.getElementById('btnQuit');

// ── STATE ──────────────────────────────────────────────────────
let isExpanded        = false;
let autoCollapseTimer = null;
let warnCooldownUntil    = 0;    // posture warning cooldown
let awayWarnCooldownUntil= 0;    // away warning cooldown
let lastPhase         = null;

const expWarnText = document.getElementById('expWarnText');

// ── EXPAND / COLLAPSE ─────────────────────────────────────────
function expand(autoMs = 0) {
  isExpanded = true;
  island.classList.add('expanded');

  clearTimeout(autoCollapseTimer);
  if (autoMs > 0) {
    autoCollapseTimer = setTimeout(collapse, autoMs);
  }
}

function collapse() {
  clearTimeout(autoCollapseTimer);
  isExpanded = false;
  island.classList.remove('expanded');
}

// Manual toggle on click
island.addEventListener('click', (e) => {
  // Don't toggle if a button was clicked
  if (e.target.closest('.exp-btn')) return;
  if (isExpanded) collapse();
  else            expand();
});

// ── MOUSE PASSTHROUGH ─────────────────────────────────────────
island.addEventListener('mouseenter', () => {
  window.islandAPI.setMouseEvents(false);
});
island.addEventListener('mouseleave', () => {
  window.islandAPI.setMouseEvents(true);
});

// ── BUTTON ACTIONS ─────────────────────────────────────────────
btnPause.addEventListener('click', (e) => {
  e.stopPropagation();
  window.islandAPI.sendAction({ type: 'pause-resume' });
});

btnOpen.addEventListener('click', (e) => {
  e.stopPropagation();
  collapse();
  window.islandAPI.sendAction({ type: 'open-app' });
});

btnQuit.addEventListener('click', (e) => {
  e.stopPropagation();
  window.islandAPI.sendAction({ type: 'quit-app' });
});

// ── STATE UPDATE HANDLER ───────────────────────────────────────
window.islandAPI.onStateUpdate((state) => {
  if (!state) return;

  const {
    phase,
    timeDisplay,
    progress,
    isPaused,
    postureWarning,
    awayWarning,
    minimalIsland,
    soundEnabled,
    sessionLabel,
    cycleInfo,
    cooldownCount,
  } = state;
  _soundEnabled = soundEnabled !== false;

  // ── Idle pill ────────────────────────────────────────────────
  idleTime.textContent = timeDisplay || '00:00';
  island.classList.toggle('paused',  !!isPaused && phase === 'focus');
  island.classList.toggle('minimal', !!minimalIsland);

  // ── Expanded label ───────────────────────────────────────────
  expLabel.textContent = sessionLabel || 'Focus Session';

  // ── Cooldown vs timer view ────────────────────────────────────
  const isCooldown = phase === 'cooldown';
  cooldownView.style.display = isCooldown ? 'block' : 'none';
  timerView.style.display    = isCooldown ? 'none'  : 'block';
  island.classList.toggle('is-cooldown', isCooldown);

  if (isCooldown) {
    cooldownNum.textContent = Math.ceil(cooldownCount || 5);
  }

  // ── Timer display ─────────────────────────────────────────────
  expTime.textContent = timeDisplay || '00:00';
  expTime.classList.toggle('complete', phase === 'session-complete' || phase === 'cycle-complete');

  // ── Progress bar ──────────────────────────────────────────────
  const pct = Math.round((progress || 0) * 100);
  expBarFill.style.width = pct + '%';

  const minBarFill = document.getElementById('minimalBarFill');
  if (minBarFill) {
    minBarFill.style.width = pct + '%';
  }

  // ── Warning row — posture and away are mutually exclusive ─────
  const showPosture = !!postureWarning && phase === 'focus';
  const showAway    = !!awayWarning    && phase === 'focus';
  const showAnyWarn = showPosture || showAway;

  expWarn.classList.toggle('show', showAnyWarn);
  island.classList.toggle('has-warning', showAnyWarn);

  // Set warning text based on which type is active
  if (expWarnText) {
    expWarnText.textContent = showAway ? 'Move into frame' : 'Sit straight up';
  }

  // ── Pause button ──────────────────────────────────────────────
  const canPause = phase === 'focus';
  btnPause.classList.toggle('disabled', !canPause);

  const pauseIco = document.getElementById('islandPauseIco');
  if (pauseIco) {
    if (isPaused) {
      pauseIco.className = 'island-play-ico';
      pauseIco.innerHTML = '';
      btnPause.childNodes[btnPause.childNodes.length - 1].textContent = 'Resume';
    } else {
      pauseIco.className = 'island-pause-ico';
      pauseIco.innerHTML = '<span></span><span></span>';
      btnPause.childNodes[btnPause.childNodes.length - 1].textContent = 'Pause';
    }
  }

  // ── AUTO-EXPAND TRIGGERS ──────────────────────────────────────
  const now = Date.now();

  // 1. Phase transition notifications
  const isNotification = ['session-complete', 'break-complete', 'cooldown', 'cycle-complete'].includes(phase);
  if (isNotification && phase !== lastPhase) {
    expand(phase === 'cycle-complete' ? 6000 : AUTO_COLLAPSE_MS);
    if (phase === 'session-complete') playTone('session');
    if (phase === 'break-complete')   playTone('break');
  }

  // 2. Posture warning — repeats every cooldown cycle while posture stays bad
  if (showPosture && now > warnCooldownUntil) {
    expand(AUTO_COLLAPSE_MS);
    playTone('posture-warn');
    warnCooldownUntil = now + AUTO_COLLAPSE_MS + WARNING_COOLDOWN_MS;
  }

  // 3. Away warning — same repeat logic, separate cooldown
  if (showAway && now > awayWarnCooldownUntil) {
    expand(AUTO_COLLAPSE_MS);
    playTone('afk-warn');
    awayWarnCooldownUntil = now + AUTO_COLLAPSE_MS + WARNING_COOLDOWN_MS;
  }

  // Reset warning cooldowns at the start of any new focus phase so the
  // first posture/away event in a fresh session or cycle always fires.
  if (phase === 'focus' && lastPhase !== 'focus') {
    warnCooldownUntil     = 0;
    awayWarnCooldownUntil = 0;
  }

  lastPhase = phase;
});
