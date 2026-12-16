import { buildTransmitBuffer } from './dsp.js';
import { ClockSyncClient } from './clock-sync.js';
import {
  computeCalibrationStats,
  computeDriftCheck,
  computePingPongTrial,
  exportRunsToCsv,
  exportRunToJson,
  summarizeRun,
} from './stats.js';

const HISTORY_STORAGE_KEY = 'slc_saved_runs_v1';
const THEME_STORAGE_KEY = 'slc_theme_pref_v1';
const CHECKLIST_STORAGE_KEY = 'slc_checklist_v1';

const BLUETOOTH_RE = /bluetooth|airpods|hands-free|hfp|hsp|\bbuds\b|wh-\d+|wf-\d+|beats/i;

function sanitizeRoom(raw) {
  if (typeof raw !== 'string') return 'default';
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
  return cleaned || 'default';
}

function parseRoute() {
  const path = window.location.pathname;
  const params = new URLSearchParams(window.location.search);
  let role = null;
  if (path === '/user1' || path === '/user1/') role = 1;
  else if (path === '/user2' || path === '/user2/') role = 2;
  else if (params.get('role') === '1') role = 1;
  else if (params.get('role') === '2') role = 2;

  const room = sanitizeRoom(params.get('room') || 'default');
  return { role, room };
}

function formatMs(val, digits = 1) {
  return typeof val === 'number' && Number.isFinite(val) ? `${val.toFixed(digits)} ms` : '—';
}

function formatSignedMs(val, digits = 2) {
  if (typeof val !== 'number' || !Number.isFinite(val)) return '—';
  const sign = val >= 0 ? '+' : '';
  return `${sign}${val.toFixed(digits)} ms`;
}

function toDbFs(linear) {
  if (!Number.isFinite(linear) || linear <= 1e-6) return '-∞ dBFS';
  return `${(20 * Math.log10(linear)).toFixed(1)} dBFS`;
}

function wallNow() {
  return performance.timeOrigin + performance.now();
}

function getBrowserOutputLatencyMs(ctx) {
  if (!ctx) return null;
  const base = typeof ctx.baseLatency === 'number' && Number.isFinite(ctx.baseLatency) ? ctx.baseLatency : 0;
  const out = typeof ctx.outputLatency === 'number' && Number.isFinite(ctx.outputLatency) ? ctx.outputLatency : 0;
  const totalMs = (base + out) * 1000;
  return totalMs > 0 ? totalMs : null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function downloadBlob(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// DOM References
const el = {
  liveStatus: document.getElementById('live-status'),
  liveAlert: document.getElementById('live-alert'),
  headerRoleTag: document.getElementById('header-role-tag'),
  headerRoomTag: document.getElementById('header-room-tag'),
  switchViewLink: document.getElementById('switch-view-link'),
  copyPartnerBtn: document.getElementById('copy-partner-btn'),
  themeToggleBtn: document.getElementById('theme-toggle-btn'),

  launcherView: document.getElementById('launcher-view'),
  launcherForm: document.getElementById('launcher-form'),
  launcherRoom: document.getElementById('launcher-room'),
  randomRoomBtn: document.getElementById('random-room-btn'),

  workspaceView: document.getElementById('workspace-view'),
  workspaceHeading: document.getElementById('workspace-heading'),
  workspaceSubtitle: document.getElementById('workspace-subtitle'),
  enableAudioBtn: document.getElementById('enable-audio-btn'),
  warningBanner: document.getElementById('warning-banner'),

  audioStatusBadge: document.getElementById('audio-status-badge'),
  audioHardwareDetail: document.getElementById('audio-hardware-detail'),
  audioConstraintsDetail: document.getElementById('audio-constraints-detail'),
  wsStatusBadge: document.getElementById('ws-status-badge'),
  peerStatusDetail: document.getElementById('peer-status-detail'),
  clockSyncDetail: document.getElementById('clock-sync-detail'),
  calStatusBadge: document.getElementById('cal-status-badge'),
  calSummaryDetail: document.getElementById('cal-summary-detail'),
  driftSummaryDetail: document.getElementById('drift-summary-detail'),

  scopeCanvas: document.getElementById('scope-canvas'),
  detectorTargetLabel: document.getElementById('detector-target-label'),
  meterRms: document.getElementById('meter-rms'),
  meterPeak: document.getElementById('meter-peak'),
  meterCorr: document.getElementById('meter-corr'),
  meterThresh: document.getElementById('meter-thresh'),
  meterNoise: document.getElementById('meter-noise'),
  lastDetectionLine: document.getElementById('last-detection-line'),

  calibrateBtn: document.getElementById('calibrate-btn'),
  testChirpBtn: document.getElementById('test-chirp-btn'),
  recalibrateBtn: document.getElementById('recalibrate-btn'),
  calStabilityLabel: document.getElementById('cal-stability-label'),
  calProgress: document.getElementById('cal-progress'),
  calProgressText: document.getElementById('cal-progress-text'),
  calChips: document.getElementById('cal-chips'),

  runStatePill: document.getElementById('run-state-pill'),
  outputGain: document.getElementById('output-gain'),
  outputGainVal: document.getElementById('output-gain-val'),
  detectThreshold: document.getElementById('detect-threshold'),
  detectThresholdVal: document.getElementById('detect-threshold-val'),
  initiatorControls: document.getElementById('initiator-controls'),
  responderControls: document.getElementById('responder-controls'),
  runLabel: document.getElementById('run-label'),
  trialCount: document.getElementById('trial-count'),
  trialSpacing: document.getElementById('trial-spacing'),
  replyWait: document.getElementById('reply-wait'),
  vadWarmup: document.getElementById('vad-warmup'),
  refineIoSplit: document.getElementById('refine-io-split'),
  responderVadWarmup: document.getElementById('responder-vad-warmup'),
  startRunBtn: document.getElementById('start-run-btn'),
  stopRunBtn: document.getElementById('stop-run-btn'),
  runProgress: document.getElementById('run-progress'),
  runProgressText: document.getElementById('run-progress-text'),

  exportJsonBtn: document.getElementById('export-json-btn'),
  exportCsvBtn: document.getElementById('export-csv-btn'),
  copySummaryBtn: document.getElementById('copy-summary-btn'),
  kpiRttMedian: document.getElementById('kpi-rtt-median'),
  kpiRttSpread: document.getElementById('kpi-rtt-spread'),
  kpiHalfRtt: document.getElementById('kpi-half-rtt'),
  kpiStdDev: document.getElementById('kpi-std-dev'),
  kpi1to2: document.getElementById('kpi-1to2'),
  kpiSyncUnc: document.getElementById('kpi-sync-unc'),
  kpi2to1: document.getElementById('kpi-2to1'),
  kpiTrialsMeta: document.getElementById('kpi-trials-meta'),
  trialsTbody: document.getElementById('trials-tbody'),

  exportAllCsvBtn: document.getElementById('export-all-csv-btn'),
  clearHistoryBtn: document.getElementById('clear-history-btn'),
  historyTbody: document.getElementById('history-tbody'),
};

const route = parseRoute();

const state = {
  role: route.role,
  room: route.room,
  themePref: 'auto',

  // Audio session (single persistent AudioContext + Worklet + Worker)
  audioReady: false,
  audioInitializing: false,
  audioContext: null,
  mediaStream: null,
  micSource: null,
  workletNode: null,
  detectorWorker: null,
  sampleRate: 48000,
  latestSampleIndex: 0,
  anchorSampleIndex: 0,
  anchorContextTime: 0,
  contextToPerfOffsetMs: null,
  outLatMs: null,
  hardwareWarnings: [],

  // Pending promises for worklet & detector
  playbackSeq: 0,
  lastScheduledChirpStart: null,
  pendingScheduled: new Map(),
  detectionWaiters: [],
  detectorTarget: null,

  // WebSocket & peer
  ws: null,
  wsConnected: false,
  wsReconnectTimer: null,
  peerConnected: false,
  peerCalibration: null,
  clockSyncClient: null,
  lastClockSync: null,

  // Calibration & Drift
  calibrating: false,
  localCalibration: null,
  baselineCalMs: null,
  driftCheck: null,

  // Active ping-pong run
  runActive: false,
  runAborted: false,
  currentRun: null,
  pendingReplyResolvers: new Map(),
  responderRun: {
    active: false,
    runId: null,
    label: '',
    trialCount: 0,
    replyWaitMs: 500,
    vadWarmup: false,
    armedTrialId: null,
    repliedTrialIds: new Set(),
  },

  // History
  savedRuns: [],

  // Scope buffers
  scopeWave: new Float32Array(256),
  scopeCorr: new Float32Array(256),
  scopeWriteIdx: 0,
  scopeMeta: {
    rms: 0,
    peakAbs: 0,
    maxCorr: 0,
    noiseFloor: 0.055,
    threshold: 0.38,
    flashFrames: 0,
  },
};

function announce(text, assertive = false) {
  const node = assertive ? el.liveAlert : el.liveStatus;
  if (!node) return;
  node.textContent = '';
  requestAnimationFrame(() => {
    node.textContent = text;
  });
}

// Theme management
function applyTheme(pref) {
  state.themePref = pref;
  const root = document.documentElement;
  if (pref === 'light' || pref === 'dark') {
    root.dataset.theme = pref;
  } else {
    delete root.dataset.theme;
  }
  const labelMap = { auto: 'Theme: Auto', light: 'Theme: Light', dark: 'Theme: Dark' };
  el.themeToggleBtn.textContent = labelMap[pref] || 'Theme: Auto';
  el.themeToggleBtn.setAttribute('aria-pressed', pref !== 'auto' ? 'true' : 'false');
  try {
    localStorage.setItem(THEME_STORAGE_KEY, pref);
  } catch {
    // ignore
  }
}

function initTheme() {
  let saved = 'auto';
  try {
    const val = localStorage.getItem(THEME_STORAGE_KEY);
    if (val === 'light' || val === 'dark' || val === 'auto') saved = val;
  } catch {
    // ignore
  }
  applyTheme(saved);
  el.themeToggleBtn.addEventListener('click', () => {
    const order = ['auto', 'dark', 'light'];
    const next = order[(order.indexOf(state.themePref) + 1) % order.length];
    applyTheme(next);
  });
}

function initChecklistPersistence() {
  const boxes = document.querySelectorAll('.checklist-body input[type="checkbox"]');
  try {
    const saved = JSON.parse(localStorage.getItem(CHECKLIST_STORAGE_KEY) || '{}');
    for (const box of boxes) {
      if (saved[box.id]) box.checked = true;
    }
  } catch {
    // ignore
  }
  for (const box of boxes) {
    box.addEventListener('change', () => {
      const next = {};
      for (const b of boxes) next[b.id] = b.checked;
      try {
        localStorage.setItem(CHECKLIST_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // ignore
      }
    });
  }
}

// Warnings & UI status rendering
function updateWarningBanner() {
  const warnings = [...state.hardwareWarnings];
  if (!window.isSecureContext) {
    warnings.unshift(
      'Insecure origin detected: browser microphone capture requires HTTPS or http://localhost.'
    );
  }
  if (document.visibilityState === 'hidden' && (state.calibrating || state.runActive || state.responderRun.active)) {
    warnings.push('Tab was backgrounded during measurement—keep this tab active in the foreground.');
  }
  if (warnings.length === 0) {
    el.warningBanner.hidden = true;
    el.warningBanner.textContent = '';
  } else {
    el.warningBanner.hidden = false;
    el.warningBanner.textContent = warnings.join(' ');
  }
}

function updateClockAnchor(sampleIndex, contextTime) {
  state.anchorSampleIndex = sampleIndex;
  state.anchorContextTime = contextTime;

  let offsetCandidate = null;
  if (state.audioContext && typeof state.audioContext.getOutputTimestamp === 'function') {
    const ts = state.audioContext.getOutputTimestamp();
    if (ts && ts.performanceTime > 0 && ts.contextTime > 0) {
      offsetCandidate = ts.performanceTime - ts.contextTime * 1000;
    }
  }
  if (offsetCandidate === null) {
    offsetCandidate = performance.now() - contextTime * 1000;
  }

  if (state.contextToPerfOffsetMs === null || Math.abs(offsetCandidate - state.contextToPerfOffsetMs) > 50) {
    state.contextToPerfOffsetMs = offsetCandidate;
  } else {
    state.contextToPerfOffsetMs = state.contextToPerfOffsetMs * 0.85 + offsetCandidate * 0.15;
  }
}

function sampleToWallMs(sampleIndex) {
  if (state.contextToPerfOffsetMs === null) return wallNow();
  const dtSec = (sampleIndex - state.anchorSampleIndex) / state.sampleRate;
  const ctxTimeSec = state.anchorContextTime + dtSec;
  return performance.timeOrigin + ctxTimeSec * 1000 + state.contextToPerfOffsetMs;
}

function setDetectorConfig(cfg) {
  if (cfg.target !== undefined) {
    state.detectorTarget = cfg.target;
    const label =
      cfg.target === 'A'
        ? 'Listening: Chirp A (500→2500 Hz)'
        : cfg.target === 'B'
          ? 'Listening: Chirp B (2500→500 Hz)'
          : 'Detector: Idle';
    el.detectorTargetLabel.textContent = label;
  }
  state.detectorWorker?.postMessage({ type: 'set_config', config: cfg });
}

function setDetectorLockoutUntil(sampleIndex) {
  state.detectorWorker?.postMessage({ type: 'set_lockout', sampleIndex });
}

function clearDetectorLockout() {
  state.detectorWorker?.postMessage({ type: 'clear_lockout' });
}

function scheduleChirpPlayback({ chirpType = 'A', startSample = null, gain = null, vadWarmup = false }) {
  if (!state.audioReady || !state.workletNode) {
    return Promise.reject(new Error('Audio session is not enabled'));
  }
  const actualGain = gain ?? Number(el.outputGain.value) / 100;
  const buf = buildTransmitBuffer({
    sampleRate: state.sampleRate,
    chirpType,
    gain: actualGain,
    vadWarmup,
  });

  const id = ++state.playbackSeq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      state.pendingScheduled.delete(id);
      reject(new Error('Worklet playback scheduling timed out'));
    }, 2000);

    state.pendingScheduled.set(id, {
      resolve: (info) => {
        clearTimeout(timer);
        resolve({ ...info, bufferMeta: buf });
      },
      reject: (err) => {
        clearTimeout(timer);
        reject(err);
      },
    });

    state.workletNode.port.postMessage(
      {
        type: 'schedule_playback',
        id,
        samples: buf.samples,
        startSample,
        chirpOffsetSamples: buf.chirpOffsetSamples,
      },
      [buf.samples.buffer]
    );
  });
}

function waitForDetection({ target, minSampleIndex, maxSampleIndex = Infinity, timeoutMs = 3000 }) {
  return new Promise((resolve, reject) => {
    const waiter = {
      target,
      minSampleIndex,
      maxSampleIndex,
      lastOutOfRange: null,
      resolve: (det) => {
        clearTimeout(waiter.timer);
        resolve(det);
      },
      reject: (err) => {
        clearTimeout(waiter.timer);
        reject(err);
      },
      timer: null,
    };
    waiter.timer = setTimeout(() => {
      const idx = state.detectionWaiters.indexOf(waiter);
      if (idx >= 0) state.detectionWaiters.splice(idx, 1);
      const err = new Error(`Detection timeout waiting for Chirp ${target}`);
      if (waiter.lastOutOfRange) err.lastOutOfRange = waiter.lastOutOfRange;
      reject(err);
    }, timeoutMs);
    state.detectionWaiters.push(waiter);
  });
}

function cancelDetectionWaiters(reason = 'Cancelled') {
  const waiters = state.detectionWaiters.splice(0);
  for (const w of waiters) {
    clearTimeout(w.timer);
    w.reject(new Error(reason));
  }
}

function handleWorkerMessage(event) {
  const msg = event.data;
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'telemetry') {
    state.scopeMeta.rms = msg.rms;
    state.scopeMeta.peakAbs = msg.peakAbs;
    state.scopeMeta.maxCorr = msg.maxCorr;
    state.scopeMeta.noiseFloor = msg.noiseFloor;
    state.scopeMeta.threshold = msg.threshold;

    const preview = msg.waveformPreview;
    if (preview && preview.length > 0) {
      let peakSigned = 0;
      let maxAbs = -1;
      for (let i = 0; i < preview.length; i++) {
        const v = preview[i];
        const a = Math.abs(v);
        if (a > maxAbs) {
          maxAbs = a;
          peakSigned = v;
        }
      }
      state.scopeWave[state.scopeWriteIdx] = peakSigned;
      state.scopeCorr[state.scopeWriteIdx] = msg.maxCorr;
      state.scopeWriteIdx = (state.scopeWriteIdx + 1) % state.scopeWave.length;
    }

    el.meterRms.textContent = toDbFs(msg.rms);
    el.meterPeak.textContent = toDbFs(msg.peakAbs);
    el.meterCorr.textContent = msg.maxCorr.toFixed(3);
    el.meterThresh.textContent = msg.threshold.toFixed(3);
    el.meterNoise.textContent = msg.noiseFloor.toFixed(3);
  } else if (msg.type === 'detection') {
    state.scopeMeta.flashFrames = 14;
    const deltaText =
      state.lastScheduledChirpStart !== null
        ? ` · Δ ${formatSignedMs(((msg.sampleIndex - state.lastScheduledChirpStart) / state.sampleRate) * 1000, 1)}`
        : '';
    el.lastDetectionLine.textContent = `Detected Chirp ${msg.target} · corr ${msg.correlation.toFixed(3)} · SNR ${msg.snr.toFixed(1)}×${deltaText} · sample ${msg.sampleIndex.toFixed(2)}`;

    // Dispatch to matching waiter first
    for (let i = 0; i < state.detectionWaiters.length; i++) {
      const w = state.detectionWaiters[i];
      if (w.target === msg.target) {
        if (msg.sampleIndex >= w.minSampleIndex && msg.sampleIndex <= w.maxSampleIndex) {
          state.detectionWaiters.splice(i, 1);
          w.resolve(msg);
          return;
        }
        w.lastOutOfRange = msg;
      }
    }

    // Otherwise if User 2 is in active responder run, trigger Chirp B reply
    if (state.role === 2 && msg.target === 'A' && state.responderRun.active) {
      handleResponderChirpA(msg);
    }
  }
}

async function enableAudioSession() {
  if (state.audioReady || state.audioInitializing) return;
  state.audioInitializing = true;
  el.enableAudioBtn.disabled = true;
  el.enableAudioBtn.textContent = 'Starting Audio...';
  el.audioStatusBadge.textContent = 'Starting';
  el.audioStatusBadge.className = 'status-badge status-warn';

  let ctx = null;
  let stream = null;

  try {
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      throw new Error(
        'Microphone access is unavailable in this context. Serve over HTTPS or http://localhost.'
      );
    }

    // Call getUserMedia BEFORE creating AudioContext so iOS Safari switches
    // AVAudioSession to PlayAndRecord before the AudioContext starts, and let
    // the OS pick the mic's native sample rate instead of forcing 48 kHz.
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 1,
      },
    });

    const track = stream.getAudioTracks()[0];
    const settings = track.getSettings ? track.getSettings() : {};
    const label = track.label || 'Default Microphone';
    const micSampleRate =
      typeof settings.sampleRate === 'number' && Number.isFinite(settings.sampleRate) && settings.sampleRate >= 8000
        ? settings.sampleRate
        : null;

    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (micSampleRate) {
      try {
        ctx = new AudioCtx({ latencyHint: 'interactive', sampleRate: micSampleRate });
      } catch {
        ctx = new AudioCtx({ latencyHint: 'interactive' });
      }
    } else {
      ctx = new AudioCtx({ latencyHint: 'interactive' });
    }
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }

    const warnings = [];
    if (BLUETOOTH_RE.test(label)) {
      warnings.push(
        `Warning: "${label}" looks like a Bluetooth device. Never use Bluetooth on the measuring device.`
      );
    }
    const activeProc = [];
    if (settings.echoCancellation === true) activeProc.push('echoCancellation');
    if (settings.noiseSuppression === true) activeProc.push('noiseSuppression');
    if (settings.autoGainControl === true) activeProc.push('autoGainControl');
    if (activeProc.length > 0) {
      warnings.push(
        `Browser reported audio processing still enabled (${activeProc.join(', ')}). Results may be filtered.`
      );
    }
    if (micSampleRate && micSampleRate !== ctx.sampleRate) {
      warnings.push(
        `Mic sample rate (${micSampleRate} Hz) differs from output (${ctx.sampleRate} Hz); browser resampling may increase drift.`
      );
    }
    state.hardwareWarnings = warnings;
    updateWarningBanner();

    await ctx.audioWorklet.addModule('/js/audio-worklet.js');

    const micSource = ctx.createMediaStreamSource(stream);
    const workletNode = new AudioWorkletNode(ctx, 'latency-processor', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
    });

    micSource.connect(workletNode);
    workletNode.connect(ctx.destination);

    const worker = new Worker('/js/detector-worker.js', { type: 'module' });
    const initialTarget = state.role === 2 ? 'A' : null;
    worker.postMessage({
      type: 'init',
      config: {
        sampleRate: ctx.sampleRate,
        target: initialTarget,
        minThreshold: Number(el.detectThreshold.value),
      },
    });
    worker.onmessage = handleWorkerMessage;

    workletNode.port.onmessage = (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'audio_chunk') {
        state.latestSampleIndex = msg.startSampleIndex + msg.samples.length;
        updateClockAnchor(msg.startSampleIndex, msg.contextTime);
        worker.postMessage(
          {
            type: 'audio_chunk',
            startSampleIndex: msg.startSampleIndex,
            samples: msg.samples,
          },
          [msg.samples.buffer]
        );
      } else if (msg.type === 'playback_scheduled') {
        state.lastScheduledChirpStart = msg.chirpStartSample;
        updateClockAnchor(msg.sampleIndex, msg.contextTime);
        const pending = state.pendingScheduled.get(msg.id);
        if (pending) {
          state.pendingScheduled.delete(msg.id);
          pending.resolve(msg);
        }
      }
    };

    state.mediaStream = stream;
    state.audioContext = ctx;
    state.micSource = micSource;
    state.workletNode = workletNode;
    state.detectorWorker = worker;
    state.sampleRate = ctx.sampleRate;
    state.outLatMs = getBrowserOutputLatencyMs(ctx);
    state.audioReady = true;

    setDetectorConfig({ target: initialTarget });

    el.enableAudioBtn.textContent = 'Audio Session Locked';
    el.enableAudioBtn.disabled = true;
    el.audioStatusBadge.textContent = `Locked · ${ctx.sampleRate} Hz`;
    el.audioStatusBadge.className = 'status-badge status-ok';
    el.audioHardwareDetail.textContent = label;
    const procFlags = [
      `AEC:${settings.echoCancellation === false ? 'off' : String(settings.echoCancellation ?? 'n/a')}`,
      `NS:${settings.noiseSuppression === false ? 'off' : String(settings.noiseSuppression ?? 'n/a')}`,
      `AGC:${settings.autoGainControl === false ? 'off' : String(settings.autoGainControl ?? 'n/a')}`,
      typeof settings.sampleRate === 'number' ? `Mic:${settings.sampleRate} Hz` : null,
      state.outLatMs !== null ? `OutLat:${state.outLatMs.toFixed(1)} ms` : null,
    ]
      .filter(Boolean)
      .join(' · ');
    el.audioConstraintsDetail.textContent = procFlags;

    refreshControlStates();
    announce('Audio session enabled and locked.');
  } catch (err) {
    if (stream) {
      for (const track of stream.getTracks()) track.stop();
    }
    if (ctx && ctx.state !== 'closed') {
      ctx.close().catch(() => {});
    }
    el.enableAudioBtn.disabled = false;
    el.enableAudioBtn.textContent = 'Enable Audio Session';
    el.audioStatusBadge.textContent = 'Error';
    el.audioStatusBadge.className = 'status-badge status-bad';
    state.hardwareWarnings = [err.message || 'Failed to initialize Web Audio session.'];
    updateWarningBanner();
    announce(err.message || 'Failed to initialize audio.', true);
  } finally {
    state.audioInitializing = false;
  }
}

// WebSocket signaling
function sendWs(payload) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify(payload));
    return true;
  }
  return false;
}

function updateCalibrationCard() {
  const localC = state.localCalibration;
  const peerC = state.peerCalibration;

  const localStr = localC?.medianMs != null
    ? `${localC.medianMs.toFixed(1)} ± ${(localC.spreadMs ?? 0).toFixed(1)} ms`
    : '—';
  const peerStr = peerC?.medianMs != null
    ? `${peerC.medianMs.toFixed(1)} ± ${(peerC.spreadMs ?? 0).toFixed(1)} ms`
    : '—';

  const label1 = state.role === 1 ? `C₁ (You): ${localStr}` : `C₁ (Peer): ${peerStr}`;
  const label2 = state.role === 2 ? `C₂ (You): ${localStr}` : `C₂ (Peer): ${peerStr}`;
  el.calSummaryDetail.textContent = `${label1} · ${label2}`;

  if (localC?.medianMs != null && peerC?.medianMs != null) {
    el.calStatusBadge.textContent = localC.stable ? 'Both Ready' : 'High Spread';
    el.calStatusBadge.className = localC.stable ? 'status-badge status-ok' : 'status-badge status-warn';
  } else if (localC?.medianMs != null) {
    el.calStatusBadge.textContent = localC.stable ? 'Local Ready' : 'High Spread';
    el.calStatusBadge.className = localC.stable ? 'status-badge status-warn' : 'status-badge status-warn';
  } else {
    el.calStatusBadge.textContent = 'Uncalibrated';
    el.calStatusBadge.className = 'status-badge status-idle';
  }

  if (state.driftCheck && state.driftCheck.driftMs !== null) {
    const d = state.driftCheck;
    const tag = d.status === 'ok' ? 'OK' : d.status === 'warn' ? 'Slight drift' : 'Drift > 2.5 ms';
    el.driftSummaryDetail.textContent = `Post-test drift: ${formatSignedMs(d.driftMs)} (${tag})`;
  } else {
    el.driftSummaryDetail.textContent = 'Post-test drift: not checked';
  }
}

function refreshControlStates() {
  const busy = state.calibrating || state.runActive;
  el.calibrateBtn.disabled = !state.audioReady || busy;
  el.testChirpBtn.disabled = !state.audioReady || busy;
  el.recalibrateBtn.disabled =
    !state.audioReady ||
    busy ||
    !(state.baselineCalMs !== null || state.localCalibration?.medianMs != null);

  if (state.role === 1) {
    const canStart =
      state.audioReady &&
      !busy &&
      state.wsConnected &&
      state.peerConnected &&
      state.localCalibration?.medianMs != null &&
      state.peerCalibration?.medianMs != null;
    el.startRunBtn.disabled = !canStart;
    el.stopRunBtn.disabled = !state.runActive;
  }

  const hasRun = Boolean(state.currentRun && state.currentRun.trials?.length > 0);
  el.exportJsonBtn.disabled = !hasRun;
  el.exportCsvBtn.disabled = !hasRun;
  el.copySummaryBtn.disabled = !hasRun;

  el.exportAllCsvBtn.disabled = state.savedRuns.length === 0;
  el.clearHistoryBtn.disabled = state.savedRuns.length === 0;
}

function connectWebSocket() {
  if (!state.role) return;
  if (state.wsReconnectTimer) {
    clearTimeout(state.wsReconnectTimer);
    state.wsReconnectTimer = null;
  }

  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${proto}//${window.location.host}/ws?room=${encodeURIComponent(state.room)}&role=${state.role}`;

  el.wsStatusBadge.textContent = 'Connecting';
  el.wsStatusBadge.className = 'status-badge status-warn';

  const ws = new WebSocket(wsUrl);
  state.ws = ws;

  state.clockSyncClient = new ClockSyncClient({
    sendPing: (payload) => sendWs(payload),
    wallNow,
  });

  ws.onopen = () => {
    if (state.ws !== ws) return;
    state.wsConnected = true;
    el.wsStatusBadge.textContent = 'Connected';
    el.wsStatusBadge.className = 'status-badge status-ok';

    if (state.localCalibration) {
      sendWs({
        type: 'calibration_update',
        ...state.localCalibration,
        sampleRate: state.sampleRate,
        outLatMs: state.outLatMs,
      });
    }
    refreshControlStates();
  };

  ws.onmessage = (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'peer_status') {
      const partnerConnected = state.role === 1 ? msg.user2Connected : msg.user1Connected;
      const partnerCal = state.role === 1 ? msg.user2Calibration : msg.user1Calibration;
      state.peerConnected = Boolean(partnerConnected);
      state.peerCalibration = partnerCal || null;

      const partnerLabel = state.role === 1 ? 'User 2 (Responder)' : 'User 1 (Initiator)';
      el.peerStatusDetail.textContent = state.peerConnected
        ? `${partnerLabel} connected in room "${msg.room}"`
        : `Waiting for ${partnerLabel} in room "${msg.room}"...`;

      updateCalibrationCard();
      refreshControlStates();
    } else if (msg.type === 'clock_ping') {
      const t2 = wallNow();
      const t3 = wallNow();
      sendWs({
        type: 'clock_pong',
        seq: msg.seq,
        t1: msg.t1,
        t2,
        t3,
      });
    } else if (msg.type === 'clock_pong') {
      state.clockSyncClient?.handlePong(msg);
    } else if (msg.type === 'calibration_update') {
      state.peerCalibration = msg;
      updateCalibrationCard();
      refreshControlStates();
    } else if (msg.type === 'chirp_reply_meta') {
      const resolver = state.pendingReplyResolvers.get(`${msg.runId}:${msg.trialId}`);
      if (resolver) {
        state.pendingReplyResolvers.delete(`${msg.runId}:${msg.trialId}`);
        resolver(msg);
      }
    } else if (msg.type === 'start_run' && state.role === 2) {
      onResponderStartRun(msg);
    } else if (msg.type === 'trial_armed' && state.role === 2) {
      onResponderTrialArmed(msg);
    } else if (msg.type === 'trial_result' && state.role === 2) {
      onResponderTrialResult(msg);
    } else if (msg.type === 'run_complete' && state.role === 2) {
      onResponderRunComplete(msg);
    } else if (msg.type === 'stop_run' && state.role === 2) {
      onResponderStopRun();
    }
  };

  ws.onclose = (ev) => {
    if (state.ws !== ws) return;
    state.wsConnected = false;
    state.peerConnected = false;
    el.wsStatusBadge.textContent = ev.code === 4001 ? 'Replaced' : 'Disconnected';
    el.wsStatusBadge.className = 'status-badge status-bad';
    el.peerStatusDetail.textContent =
      ev.code === 4001
        ? 'Session replaced by another tab with the same role.'
        : 'WebSocket disconnected. Reconnecting...';
    refreshControlStates();

    if (ev.code !== 4000 && ev.code !== 4001) {
      state.wsReconnectTimer = setTimeout(connectWebSocket, 1500);
    }
  };
}

// Calibration & Test Chirp
function renderCalibrationChips(entries) {
  el.calChips.replaceChildren();
  for (let i = 0; i < entries.length; i++) {
    const chip = document.createElement('span');
    chip.className = 'cal-chip';
    chip.textContent = entries[i];
    el.calChips.appendChild(chip);
  }
}

async function runCalibration({ isDriftCheck = false } = {}) {
  if (!state.audioReady || state.calibrating || state.runActive) return;

  state.calibrating = true;
  refreshControlStates();

  const totalChirps = 5;
  const samplesMs = [];
  const chipLabels = [];
  renderCalibrationChips(chipLabels);
  el.calProgress.max = totalChirps;
  el.calProgress.value = 0;
  el.calProgressText.textContent = `0 / ${totalChirps}`;
  el.calStabilityLabel.textContent = isDriftCheck ? 'Measuring drift...' : 'Calibrating...';

  const prevTarget = state.detectorTarget;
  setDetectorConfig({ target: 'A', lockoutSec: 0.45 });
  clearDetectorLockout();
  await sleep(60);

  try {
    for (let i = 0; i < totalChirps; i++) {
      const startAt = state.latestSampleIndex + Math.round(0.05 * state.sampleRate);
      const sched = await scheduleChirpPlayback({
        chirpType: 'A',
        startSample: startAt,
        vadWarmup: false,
      });
      const sCal = sched.chirpStartSample;

      try {
        const det = await waitForDetection({
          target: 'A',
          minSampleIndex: sCal - 4,
          maxSampleIndex: sCal + Math.round(0.90 * state.sampleRate),
          timeoutMs: 1200,
        });
        const delayMs = ((det.sampleIndex - sCal) / state.sampleRate) * 1000;
        const clamped = Math.max(0, delayMs);
        samplesMs.push(clamped);
        chipLabels.push(`#${i + 1}: ${clamped.toFixed(2)} ms`);
      } catch (err) {
        if (err?.lastOutOfRange) {
          const oomMs = ((err.lastOutOfRange.sampleIndex - sCal) / state.sampleRate) * 1000;
          chipLabels.push(`#${i + 1}: out of range (${formatSignedMs(oomMs, 1)})`);
        } else {
          chipLabels.push(`#${i + 1}: missed`);
        }
      }
      renderCalibrationChips(chipLabels);

      el.calProgress.value = i + 1;
      el.calProgressText.textContent = `${i + 1} / ${totalChirps}`;

      if (i < totalChirps - 1) {
        await sleep(850);
      }
    }

    const stats = computeCalibrationStats(samplesMs);
    if (stats.count === 0) {
      el.calStabilityLabel.textContent = 'No valid echo in 0–900 ms window — check volume or reload audio';
      announce('Calibration failed: no valid chirps detected.', true);
      return;
    }

    if (isDriftCheck) {
      const baseMs = state.baselineCalMs ?? state.localCalibration?.medianMs;
      const drift = computeDriftCheck(baseMs, stats.medianMs);
      state.driftCheck = { ...drift, postMedianMs: stats.medianMs, preMedianMs: baseMs };
      if (state.currentRun) {
        state.currentRun.driftCheck = state.driftCheck;
        saveOrUpdateRunInHistory(state.currentRun);
      }
      el.calStabilityLabel.textContent = `Post: ${stats.medianMs.toFixed(2)} ± ${stats.spreadMs.toFixed(2)} ms (${formatSignedMs(drift.driftMs)} drift)`;
      announce(`Post-test drift check complete: ${formatSignedMs(drift.driftMs)}.`);
    } else {
      state.localCalibration = stats;
      if (state.baselineCalMs === null || !state.currentRun) {
        state.baselineCalMs = stats.medianMs;
      }
      el.calStabilityLabel.textContent = `${stats.medianMs.toFixed(2)} ± ${stats.spreadMs.toFixed(2)} ms · ${stats.stable ? 'Stable' : 'Unstable (>2 ms)'}`;
      sendWs({
        type: 'calibration_update',
        ...stats,
        sampleRate: state.sampleRate,
        outLatMs: state.outLatMs,
      });
      announce(`Calibration complete: ${stats.medianMs.toFixed(1)} milliseconds.`);
    }

    updateCalibrationCard();
  } finally {
    state.calibrating = false;
    setDetectorConfig({ target: prevTarget, lockoutSec: 0.6 });
    refreshControlStates();
  }
}

async function runSingleTestChirp() {
  if (!state.audioReady || state.calibrating || state.runActive) return;
  const prevTarget = state.detectorTarget;
  setDetectorConfig({ target: 'A', lockoutSec: 0.45 });
  clearDetectorLockout();
  await sleep(50);

  let sTest = null;
  try {
    const startAt = state.latestSampleIndex + Math.round(0.04 * state.sampleRate);
    const sched = await scheduleChirpPlayback({
      chirpType: 'A',
      startSample: startAt,
      vadWarmup: Boolean(el.vadWarmup?.checked || el.responderVadWarmup?.checked),
    });
    sTest = sched.chirpStartSample;
    const det = await waitForDetection({
      target: 'A',
      minSampleIndex: sTest - 4,
      maxSampleIndex: sTest + Math.round(0.90 * state.sampleRate),
      timeoutMs: 1200,
    });
    const delayMs = ((det.sampleIndex - sTest) / state.sampleRate) * 1000;
    el.lastDetectionLine.textContent = `Test Chirp A detected · local delay ${Math.max(0, delayMs).toFixed(2)} ms · corr ${det.correlation.toFixed(3)}`;
  } catch (err) {
    if (err?.lastOutOfRange && sTest !== null) {
      const oomMs = ((err.lastOutOfRange.sampleIndex - sTest) / state.sampleRate) * 1000;
      el.lastDetectionLine.textContent = `Test Chirp detected outside 0–900 ms window (offset ${formatSignedMs(oomMs, 1)}, corr ${err.lastOutOfRange.correlation.toFixed(3)}).`;
    } else {
      el.lastDetectionLine.textContent = 'Test Chirp played, but was not detected on local mic. Raise volume or check threshold.';
    }
  } finally {
    setDetectorConfig({ target: prevTarget, lockoutSec: 0.6 });
  }
}

// Ping-Pong Run Orchestrator (User 1)
function renderRunResults(run) {
  if (!run) return;
  const summary = run.summary || summarizeRun(run.trials || []);

  el.kpiRttMedian.textContent = formatMs(summary.rtt.median);
  el.kpiRttSpread.textContent = `Min ${formatMs(summary.rtt.min)} · P95 ${formatMs(summary.rtt.p95)} · IQR ${formatMs(summary.rtt.iqr)}`;

  el.kpiHalfRtt.textContent = formatMs(summary.halfRtt.median);
  el.kpiStdDev.textContent = `Jitter (Std Dev): ${formatMs(summary.rtt.stdDev, 2)}`;

  el.kpi1to2.textContent = formatMs(summary.est1to2.median);
  el.kpiSyncUnc.textContent =
    run.clockSync?.uncertaintyMs != null
      ? `Clock sync ±${run.clockSync.uncertaintyMs.toFixed(1)} ms (min WS RTT ${run.clockSync.minRttMs.toFixed(1)} ms)`
      : 'Clock sync: unavailable';

  el.kpi2to1.textContent = formatMs(summary.est2to1.median);
  el.kpiTrialsMeta.textContent = `Valid: ${summary.validCount} / ${summary.totalTrials} · Missed: ${summary.missedCount} (1→2: ${summary.missed1to2Count}, 2→1: ${summary.missed2to1Count})`;

  el.trialsTbody.replaceChildren();
  const trials = run.trials || [];
  if (trials.length === 0) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 8;
    td.className = 'empty-cell';
    td.textContent = 'Waiting for trial #1...';
    tr.appendChild(td);
    el.trialsTbody.appendChild(tr);
  } else {
    for (const t of trials) {
      const tr = document.createElement('tr');
      const statusText =
        t.status === 'ok'
          ? t.anomaly
            ? 'Anomaly (<0)'
            : 'OK'
          : t.status === 'missed_1to2'
            ? 'Missed 1→2'
            : 'Missed 2→1';
      const statusCls = t.status === 'ok' ? (t.anomaly ? 'trial-warn' : 'trial-ok') : 'trial-miss';
      const corrStr = `${typeof t.corr2 === 'number' ? t.corr2.toFixed(2) : '—'} / ${typeof t.corr1 === 'number' ? t.corr1.toFixed(2) : '—'}`;

      const cells = [
        { text: String(t.trialId), cls: '' },
        { text: statusText, cls: statusCls },
        { text: formatMs(t.rttMs, 2), cls: '' },
        { text: formatMs(t.halfRttMs, 2), cls: '' },
        { text: formatMs(t.est1to2Ms, 2), cls: '' },
        { text: formatMs(t.est2to1Ms, 2), cls: '' },
        { text: formatMs(t.d2Ms, 1), cls: '' },
        { text: corrStr, cls: '' },
      ];
      for (const c of cells) {
        const td = document.createElement('td');
        td.textContent = c.text;
        if (c.cls) td.className = c.cls;
        tr.appendChild(td);
      }
      el.trialsTbody.appendChild(tr);
    }
  }

  refreshControlStates();
}

function waitForPeerReplyMeta(runId, trialId, timeoutMs) {
  return new Promise((resolve, reject) => {
    const key = `${runId}:${trialId}`;
    const timer = setTimeout(() => {
      state.pendingReplyResolvers.delete(key);
      reject(new Error('Peer reply metadata timeout'));
    }, timeoutMs);

    state.pendingReplyResolvers.set(key, (msg) => {
      clearTimeout(timer);
      resolve(msg);
    });
  });
}

async function startPingPongRun() {
  if (state.role !== 1 || !state.audioReady || state.calibrating || state.runActive) return;

  const trialCount = Math.max(1, Math.min(50, Math.round(Number(el.trialCount.value) || 10)));
  const spacingMs = Math.max(1200, Math.min(10000, Math.round((Number(el.trialSpacing.value) || 2.0) * 1000)));
  const replyWaitMs = Math.max(200, Math.min(2000, Math.round(Number(el.replyWait.value) || 500)));
  const vadWarmup = Boolean(el.vadWarmup.checked);
  const useRefinedIoSplit = Boolean(el.refineIoSplit.checked);
  const label = (el.runLabel.value || 'Unlabeled Run').trim();

  const c1Ms = state.localCalibration?.medianMs;
  const c2Ms = state.peerCalibration?.medianMs;
  if (!Number.isFinite(c1Ms) || !Number.isFinite(c2Ms)) {
    announce('Both User 1 and User 2 must complete calibration first.', true);
    return;
  }

  state.runActive = true;
  state.runAborted = false;
  state.baselineCalMs = c1Ms;
  state.driftCheck = null;
  updateCalibrationCard();

  const runId = `run_${Date.now()}`;
  state.currentRun = {
    id: runId,
    label,
    room: state.room,
    startedAt: new Date().toISOString(),
    c1Ms,
    c2Ms,
    fs1: state.sampleRate,
    fs2: state.peerCalibration?.sampleRate ?? null,
    clockSync: null,
    config: { trialCount, spacingMs, replyWaitMs, vadWarmup, useRefinedIoSplit },
    trials: [],
    summary: null,
    driftCheck: null,
  };

  el.runStatePill.textContent = 'Clock Sync';
  el.runProgress.max = trialCount;
  el.runProgress.value = 0;
  el.runProgressText.textContent = 'Syncing clocks (0 / 30)...';
  renderRunResults(state.currentRun);
  refreshControlStates();

  try {
    const syncResult = await state.clockSyncClient.run({
      count: 30,
      spacingMs: 15,
      onProgress: (done, total) => {
        el.runProgressText.textContent = `Syncing clocks (${done} / ${total})...`;
      },
    });
    if (state.runAborted) return;

    state.lastClockSync = syncResult;
    state.currentRun.clockSync = syncResult;
    el.clockSyncDetail.textContent =
      syncResult.offsetMs !== null
        ? `NTP WS Sync: offset ${syncResult.offsetMs.toFixed(1)} ms · ±${syncResult.uncertaintyMs.toFixed(1)} ms (${syncResult.sampleCount} pings)`
        : 'NTP WS Sync: failed';

    sendWs({
      type: 'start_run',
      runId,
      label,
      trialCount,
      replyWaitMs,
      vadWarmup,
    });

    setDetectorConfig({ target: 'B', lockoutSec: 0.6 });
    clearDetectorLockout();
    await sleep(140);

    el.runStatePill.textContent = 'Running';

    for (let trialId = 1; trialId <= trialCount; trialId++) {
      if (state.runAborted) break;

      const trialStartPerf = performance.now();
      el.runProgressText.textContent = `Trial ${trialId} / ${trialCount} · Sending Chirp A`;

      sendWs({
        type: 'trial_armed',
        runId,
        trialId,
        replyWaitMs,
        vadWarmup,
      });

      const startSample = state.latestSampleIndex + Math.round(0.10 * state.sampleRate);
      const sched = await scheduleChirpPlayback({
        chirpType: 'A',
        startSample,
        vadWarmup,
      });
      const s1Sample = sched.chirpStartSample;
      const s1WallMs = sampleToWallMs(s1Sample);

      const waitTimeoutMs = replyWaitMs + 3400 + (vadWarmup ? 500 : 0);
      const replyPromise = waitForPeerReplyMeta(runId, trialId, waitTimeoutMs).catch(() => null);
      const detPromise = waitForDetection({
        target: 'B',
        minSampleIndex: s1Sample + Math.round(0.05 * state.sampleRate),
        timeoutMs: waitTimeoutMs,
      }).catch(() => null);

      const [replyMeta, detB] = await Promise.all([replyPromise, detPromise]);
      if (state.runAborted) break;

      let trialRecord;
      if (replyMeta && detB) {
        const r1Sample = detB.sampleIndex;
        const r1WallMs = sampleToWallMs(r1Sample);
        const calc = computePingPongTrial({
          s1Sample,
          r1Sample,
          fs1: state.sampleRate,
          c1Ms,
          c2Ms,
          d2Ms: replyMeta.d2_ms,
          s1WallMs,
          r1WallMs,
          r2WallMs: replyMeta.r2_wall_ms,
          s2WallMs: replyMeta.s2_wall_ms,
          clockOffsetMs: syncResult.offsetMs,
          useRefinedIoSplit,
          outLat1Ms: state.outLatMs,
          outLat2Ms: state.peerCalibration?.outLatMs ?? null,
        });
        trialRecord = {
          trialId,
          status: 'ok',
          ...calc,
          corr2: replyMeta.corr2 ?? null,
          corr1: detB.correlation,
        };
      } else if (!replyMeta) {
        trialRecord = {
          trialId,
          status: 'missed_1to2',
          rttMs: null,
          halfRttMs: null,
          est1to2Ms: null,
          est2to1Ms: null,
          d2Ms: null,
          corr2: null,
          corr1: detB?.correlation ?? null,
        };
      } else {
        trialRecord = {
          trialId,
          status: 'missed_2to1',
          rttMs: null,
          halfRttMs: null,
          est1to2Ms: null,
          est2to1Ms: null,
          d2Ms: replyMeta.d2_ms,
          corr2: replyMeta.corr2 ?? null,
          corr1: null,
        };
      }

      state.currentRun.trials.push(trialRecord);
      state.currentRun.summary = summarizeRun(state.currentRun.trials);
      renderRunResults(state.currentRun);
      sendWs({ type: 'trial_result', runId, trial: trialRecord, summary: state.currentRun.summary });

      el.runProgress.value = trialId;
      el.runProgressText.textContent = `Trial ${trialId} / ${trialCount} · ${trialRecord.status === 'ok' ? `RTT ${trialRecord.rttMs.toFixed(1)} ms` : trialRecord.status}`;

      if (trialId < trialCount && !state.runAborted) {
        const elapsed = performance.now() - trialStartPerf;
        const remaining = Math.max(450, spacingMs - elapsed);
        await sleep(remaining);
      }
    }
  } finally {
    const wasAborted = state.runAborted;
    state.runActive = false;
    state.pendingReplyResolvers.clear();
    setDetectorConfig({ target: null });

    if (state.currentRun) {
      state.currentRun.completedAt = new Date().toISOString();
      state.currentRun.aborted = wasAborted;
      state.currentRun.summary = summarizeRun(state.currentRun.trials);
      renderRunResults(state.currentRun);
      if (state.currentRun.trials.length > 0) {
        saveOrUpdateRunInHistory(state.currentRun);
      }
      sendWs({
        type: 'run_complete',
        runId: state.currentRun.id,
        aborted: wasAborted,
        run: state.currentRun,
      });
    }

    el.runStatePill.textContent = wasAborted ? 'Stopped' : 'Complete';
    el.runProgressText.textContent = wasAborted
      ? 'Run stopped by operator'
      : `Completed (${state.currentRun?.summary?.validCount ?? 0} valid)`;
    refreshControlStates();
    announce(wasAborted ? 'Measurement run stopped.' : 'Measurement run complete.');
  }
}

function stopPingPongRun() {
  if (!state.runActive) return;
  state.runAborted = true;
  state.clockSyncClient?.cancelAll();
  cancelDetectionWaiters('Run stopped');
  for (const [, resolve] of state.pendingReplyResolvers) {
    resolve(null);
  }
  state.pendingReplyResolvers.clear();
  state.workletNode?.port.postMessage({ type: 'clear_queue' });
  sendWs({ type: 'stop_run', runId: state.currentRun?.id });
}

// Responder (User 2) handlers
function onResponderStartRun(msg) {
  state.responderRun = {
    active: true,
    runId: msg.runId,
    label: msg.label || 'Active Run',
    trialCount: msg.trialCount || 10,
    replyWaitMs: msg.replyWaitMs || 500,
    vadWarmup: Boolean(msg.vadWarmup),
    armedTrialId: null,
    repliedTrialIds: new Set(),
  };

  state.currentRun = {
    id: msg.runId,
    label: msg.label || 'Active Run',
    room: state.room,
    startedAt: new Date().toISOString(),
    c1Ms: state.peerCalibration?.medianMs ?? null,
    c2Ms: state.localCalibration?.medianMs ?? null,
    clockSync: null,
    config: {
      trialCount: state.responderRun.trialCount,
      replyWaitMs: state.responderRun.replyWaitMs,
      vadWarmup: state.responderRun.vadWarmup,
    },
    trials: [],
    summary: null,
    driftCheck: null,
  };
  state.baselineCalMs = state.localCalibration?.medianMs ?? state.baselineCalMs;

  setDetectorConfig({ target: 'A', lockoutSec: 0.6 });
  clearDetectorLockout();
  el.runStatePill.textContent = 'Active';
  el.runProgress.max = state.responderRun.trialCount;
  el.runProgress.value = 0;
  el.runProgressText.textContent = `Armed for "${state.responderRun.label}"`;
  renderRunResults(state.currentRun);
}

function onResponderTrialArmed(msg) {
  if (!state.responderRun.active || msg.runId !== state.responderRun.runId) return;
  state.responderRun.armedTrialId = msg.trialId;
  if (Number.isFinite(msg.replyWaitMs)) state.responderRun.replyWaitMs = msg.replyWaitMs;
  if (typeof msg.vadWarmup === 'boolean') state.responderRun.vadWarmup = msg.vadWarmup;
  el.runProgressText.textContent = `Trial ${msg.trialId} / ${state.responderRun.trialCount} · Listening for Chirp A`;
}

async function handleResponderChirpA(det) {
  const rr = state.responderRun;
  const trialId = rr.armedTrialId;
  if (!rr.active || !trialId || rr.repliedTrialIds.has(trialId)) return;
  rr.repliedTrialIds.add(trialId);

  const r2Sample = det.sampleIndex;
  const r2WallMs = sampleToWallMs(r2Sample);
  const replyWaitSamples = Math.round((rr.replyWaitMs / 1000) * state.sampleRate);
  const useWarmup = rr.vadWarmup || Boolean(el.responderVadWarmup?.checked);

  const previewBuf = buildTransmitBuffer({
    sampleRate: state.sampleRate,
    chirpType: 'B',
    gain: Number(el.outputGain.value) / 100,
    vadWarmup: useWarmup,
  });

  const minBufferStart = state.latestSampleIndex + Math.round(0.02 * state.sampleRate);
  const targetChirpStart = Math.round(r2Sample + replyWaitSamples);
  const desiredBufferStart = Math.max(minBufferStart, targetChirpStart - previewBuf.chirpOffsetSamples);

  try {
    const sched = await scheduleChirpPlayback({
      chirpType: 'B',
      startSample: desiredBufferStart,
      vadWarmup: useWarmup,
    });
    const s2Sample = sched.chirpStartSample;
    const d2Ms = ((s2Sample - r2Sample) / state.sampleRate) * 1000;
    const s2WallMs = sampleToWallMs(s2Sample);

    setDetectorLockoutUntil(sched.endSample + Math.round(0.25 * state.sampleRate));

    sendWs({
      type: 'chirp_reply_meta',
      runId: rr.runId,
      trialId,
      d2_ms: d2Ms,
      r2_wall_ms: r2WallMs,
      s2_wall_ms: s2WallMs,
      corr2: det.correlation,
      fs2: state.sampleRate,
    });

    el.runProgressText.textContent = `Trial ${trialId} · Replied Chirp B (D₂ = ${d2Ms.toFixed(1)} ms)`;
  } catch {
    // Ignore if audio stopped
  }
}

function onResponderTrialResult(msg) {
  if (!state.currentRun || msg.runId !== state.currentRun.id) return;
  state.currentRun.trials.push(msg.trial);
  state.currentRun.summary = msg.summary || summarizeRun(state.currentRun.trials);
  el.runProgress.value = state.currentRun.trials.length;
  renderRunResults(state.currentRun);
}

function onResponderRunComplete(msg) {
  state.responderRun.active = false;
  if (msg.run) {
    state.currentRun = msg.run;
    saveOrUpdateRunInHistory(msg.run);
    renderRunResults(state.currentRun);
  }
  el.runStatePill.textContent = msg.aborted ? 'Stopped' : 'Complete';
  el.runProgressText.textContent = msg.aborted ? 'Stopped by User 1' : 'Run complete';
  refreshControlStates();
}

function onResponderStopRun() {
  state.responderRun.active = false;
  state.workletNode?.port.postMessage({ type: 'clear_queue' });
  el.runStatePill.textContent = 'Stopped';
  el.runProgressText.textContent = 'Stopped by User 1';
}

// Saved Runs History
function loadSavedRuns() {
  try {
    const raw = JSON.parse(localStorage.getItem(HISTORY_STORAGE_KEY) || '[]');
    if (Array.isArray(raw)) state.savedRuns = raw;
  } catch {
    state.savedRuns = [];
  }
  renderSavedRuns();
}

function persistSavedRuns() {
  try {
    localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(state.savedRuns));
  } catch {
    // ignore
  }
}

function saveOrUpdateRunInHistory(run) {
  const clone = structuredClone(run);
  const idx = state.savedRuns.findIndex((r) => r.id === clone.id);
  if (idx >= 0) state.savedRuns[idx] = clone;
  else state.savedRuns.unshift(clone);
  if (state.savedRuns.length > 30) state.savedRuns.length = 30;
  persistSavedRuns();
  renderSavedRuns();
}

function renderSavedRuns() {
  el.historyTbody.replaceChildren();
  if (state.savedRuns.length === 0) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 7;
    td.className = 'empty-cell';
    td.textContent = 'Completed runs save locally in this browser for comparison.';
    tr.appendChild(td);
    el.historyTbody.appendChild(tr);
    refreshControlStates();
    return;
  }

  for (const run of state.savedRuns) {
    const s = run.summary || summarizeRun(run.trials || []);
    const tr = document.createElement('tr');

    const tdLabel = document.createElement('td');
    tdLabel.textContent = run.label || 'Run';
    tr.appendChild(tdLabel);

    const tdValid = document.createElement('td');
    tdValid.textContent = `${s.validCount}/${s.totalTrials}`;
    tr.appendChild(tdValid);

    const tdMed = document.createElement('td');
    tdMed.textContent = formatMs(s.rtt.median);
    tr.appendChild(tdMed);

    const tdSpread = document.createElement('td');
    tdSpread.textContent = `${formatMs(s.rtt.p95)} / ${formatMs(s.rtt.iqr)}`;
    tr.appendChild(tdSpread);

    const tdOneWay = document.createElement('td');
    tdOneWay.textContent = `${formatMs(s.est1to2.median)} / ${formatMs(s.est2to1.median)}`;
    tr.appendChild(tdOneWay);

    const tdDrift = document.createElement('td');
    tdDrift.textContent = run.driftCheck?.driftMs != null ? formatSignedMs(run.driftCheck.driftMs) : '—';
    tr.appendChild(tdDrift);

    const tdAct = document.createElement('td');
    tdAct.className = 'table-actions';
    const loadBtn = document.createElement('button');
    loadBtn.type = 'button';
    loadBtn.className = 'btn btn-secondary btn-sm';
    loadBtn.textContent = 'View';
    loadBtn.addEventListener('click', () => {
      state.currentRun = run;
      renderRunResults(run);
    });

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'btn btn-ghost btn-sm';
    delBtn.textContent = 'Delete';
    delBtn.addEventListener('click', () => {
      state.savedRuns = state.savedRuns.filter((r) => r.id !== run.id);
      persistSavedRuns();
      renderSavedRuns();
    });

    tdAct.append(loadBtn, delBtn);
    tr.appendChild(tdAct);
    el.historyTbody.appendChild(tr);
  }
  refreshControlStates();
}

// Canvas Live Scope Renderer
function startScopeLoop() {
  const canvas = el.scopeCanvas;
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  function draw() {
    const w = canvas.width;
    const h = canvas.height;
    const styles = getComputedStyle(document.documentElement);
    const bg = styles.getPropertyValue('--scope-bg').trim() || '#0f1720';
    const grid = styles.getPropertyValue('--scope-grid').trim() || '#203040';
    const waveCol = styles.getPropertyValue('--scope-wave').trim() || '#38bdf8';
    const corrCol = styles.getPropertyValue('--scope-corr').trim() || '#34d399';
    const threshCol = styles.getPropertyValue('--scope-thresh').trim() || '#fbbf24';
    const noiseCol = styles.getPropertyValue('--scope-noise').trim() || '#94a3b8';

    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);

    if (state.scopeMeta.flashFrames > 0) {
      state.scopeMeta.flashFrames -= 1;
      ctx.fillStyle = `rgba(52, 211, 153, ${(state.scopeMeta.flashFrames / 14) * 0.22})`;
      ctx.fillRect(0, 0, w, h);
    }

    // Center & quarter grid lines
    ctx.strokeStyle = grid;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let g = 1; g < 4; g++) {
      const y = (h * g) / 4;
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
    }
    ctx.stroke();

    const len = state.scopeWave.length;
    const dx = w / (len - 1);

    // Threshold line (mapped onto bottom 0..1 correlation axis across full height)
    const threshY = h - Math.min(1, state.scopeMeta.threshold) * (h - 14) - 7;
    ctx.save();
    ctx.setLineDash([5, 5]);
    ctx.strokeStyle = threshCol;
    ctx.beginPath();
    ctx.moveTo(0, threshY);
    ctx.lineTo(w, threshY);
    ctx.stroke();

    const noiseY = h - Math.min(1, state.scopeMeta.noiseFloor) * (h - 14) - 7;
    ctx.strokeStyle = noiseCol;
    ctx.beginPath();
    ctx.moveTo(0, noiseY);
    ctx.lineTo(w, noiseY);
    ctx.stroke();
    ctx.restore();

    // Waveform trace (centered at h/2)
    ctx.strokeStyle = waveCol;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    for (let i = 0; i < len; i++) {
      const idx = (state.scopeWriteIdx + i) % len;
      const val = Math.max(-1, Math.min(1, state.scopeWave[idx] * 2.2));
      const x = i * dx;
      const y = h / 2 - val * (h * 0.42);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();

    // Normalized correlation trace (0 at bottom -> 1 at top)
    ctx.strokeStyle = corrCol;
    ctx.lineWidth = 2;
    ctx.beginPath();
    for (let i = 0; i < len; i++) {
      const idx = (state.scopeWriteIdx + i) % len;
      const c = Math.max(0, Math.min(1, state.scopeCorr[idx]));
      const x = i * dx;
      const y = h - c * (h - 14) - 7;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();

    requestAnimationFrame(draw);
  }

  requestAnimationFrame(draw);
}

// Export helpers
function buildTextSummary(run) {
  const s = run.summary || summarizeRun(run.trials || []);
  return [
    `Sound Latency Checker — ${run.label}`,
    `Room: ${run.room} | Trials: ${s.validCount}/${s.totalTrials} valid (${s.missedCount} missed)`,
    `Exact RTT: median ${formatMs(s.rtt.median, 2)} | min ${formatMs(s.rtt.min, 2)} | P95 ${formatMs(s.rtt.p95, 2)} | IQR ${formatMs(s.rtt.iqr, 2)} | stdDev ${formatMs(s.rtt.stdDev, 2)}`,
    `Exact Half-RTT: median ${formatMs(s.halfRtt.median, 2)}`,
    `Est. 1->2: ${formatMs(s.est1to2.median, 2)} | Est. 2->1: ${formatMs(s.est2to1.median, 2)} (clock sync ±${run.clockSync?.uncertaintyMs?.toFixed(1) ?? '—'} ms)`,
    `Calibration: C1=${formatMs(run.c1Ms, 2)}, C2=${formatMs(run.c2Ms, 2)}${run.driftCheck?.driftMs != null ? ` | Drift=${formatSignedMs(run.driftCheck.driftMs)}` : ''}`,
  ].join('\n');
}

// View Initialization
function initLauncher() {
  el.launcherView.hidden = false;
  el.workspaceView.hidden = true;
  el.headerRoleTag.hidden = true;
  el.headerRoomTag.hidden = true;
  el.switchViewLink.hidden = true;
  el.copyPartnerBtn.hidden = true;

  if (route.room && route.room !== 'default') {
    el.launcherRoom.value = route.room;
  }

  el.randomRoomBtn.addEventListener('click', () => {
    const code = Math.random().toString(36).slice(2, 8);
    el.launcherRoom.value = `room-${code}`;
    el.launcherRoom.focus();
  });

  el.launcherForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const room = sanitizeRoom(el.launcherRoom.value);
    const submitter = e.submitter;
    const role = submitter?.value === '2' ? 2 : 1;
    window.location.assign(`/user${role}?room=${encodeURIComponent(room)}`);
  });
}

function initWorkspace() {
  el.launcherView.hidden = true;
  el.workspaceView.hidden = false;

  const isInitiator = state.role === 1;
  document.title = `${isInitiator ? 'User 1 (Initiator)' : 'User 2 (Responder)'} · ${state.room} | Sound Latency Checker`;

  el.headerRoleTag.hidden = false;
  el.headerRoleTag.textContent = isInitiator
    ? 'User 1 · Initiator (500→2500 Hz)'
    : 'User 2 · Responder (2500→500 Hz)';

  el.headerRoomTag.hidden = false;
  el.headerRoomTag.textContent = `Room: ${state.room}`;

  el.switchViewLink.hidden = false;
  el.copyPartnerBtn.hidden = false;

  el.workspaceHeading.textContent = isInitiator
    ? 'User 1 · Initiator Console'
    : 'User 2 · Responder Console';
  el.workspaceSubtitle.textContent = isInitiator
    ? 'Plays 500→2500 Hz Chirp A, waits for Chirp B reply, and calculates exact call RTT.'
    : 'Listens for Chirp A, waits fixed D₂, and replies with 2500→500 Hz Chirp B.';

  el.initiatorControls.hidden = !isInitiator;
  el.responderControls.hidden = isInitiator;

  el.copyPartnerBtn.addEventListener('click', async () => {
    const partnerRole = isInitiator ? 2 : 1;
    const url = `${window.location.origin}/user${partnerRole}?room=${encodeURIComponent(state.room)}`;
    try {
      await navigator.clipboard.writeText(url);
      const orig = el.copyPartnerBtn.textContent;
      el.copyPartnerBtn.textContent = 'Copied Link';
      setTimeout(() => {
        el.copyPartnerBtn.textContent = orig;
      }, 1500);
    } catch {
      window.prompt('Copy partner link:', url);
    }
  });

  el.enableAudioBtn.addEventListener('click', enableAudioSession);
  el.calibrateBtn.addEventListener('click', () => runCalibration({ isDriftCheck: false }));
  el.recalibrateBtn.addEventListener('click', () => runCalibration({ isDriftCheck: true }));
  el.testChirpBtn.addEventListener('click', runSingleTestChirp);

  el.outputGain.addEventListener('input', () => {
    el.outputGainVal.textContent = `${el.outputGain.value}%`;
  });

  el.detectThreshold.addEventListener('input', () => {
    const val = Number(el.detectThreshold.value);
    el.detectThresholdVal.textContent = val.toFixed(2);
    setDetectorConfig({ minThreshold: val });
  });

  if (isInitiator) {
    el.startRunBtn.addEventListener('click', startPingPongRun);
    el.stopRunBtn.addEventListener('click', stopPingPongRun);
  }

  el.exportJsonBtn.addEventListener('click', () => {
    if (!state.currentRun) return;
    const slug = (state.currentRun.label || 'run').toLowerCase().replace(/[^a-z0-9]+/g, '-');
    downloadBlob(`${slug}-${state.currentRun.id}.json`, exportRunToJson(state.currentRun), 'application/json');
  });

  el.exportCsvBtn.addEventListener('click', () => {
    if (!state.currentRun) return;
    const slug = (state.currentRun.label || 'run').toLowerCase().replace(/[^a-z0-9]+/g, '-');
    downloadBlob(`${slug}-${state.currentRun.id}.csv`, exportRunsToCsv(state.currentRun), 'text/csv;charset=utf-8');
  });

  el.copySummaryBtn.addEventListener('click', async () => {
    if (!state.currentRun) return;
    const text = buildTextSummary(state.currentRun);
    try {
      await navigator.clipboard.writeText(text);
      const orig = el.copySummaryBtn.textContent;
      el.copySummaryBtn.textContent = 'Copied!';
      setTimeout(() => {
        el.copySummaryBtn.textContent = orig;
      }, 1400);
    } catch {
      // ignore
    }
  });

  el.exportAllCsvBtn.addEventListener('click', () => {
    if (state.savedRuns.length === 0) return;
    downloadBlob(`sound-latency-runs-${state.room}.csv`, exportRunsToCsv(state.savedRuns), 'text/csv;charset=utf-8');
  });

  el.clearHistoryBtn.addEventListener('click', () => {
    state.savedRuns = [];
    persistSavedRuns();
    renderSavedRuns();
  });

  document.addEventListener('visibilitychange', updateWarningBanner);

  initChecklistPersistence();
  updateWarningBanner();
  loadSavedRuns();
  connectWebSocket();
  startScopeLoop();
  refreshControlStates();
}

initTheme();
if (state.role === 1 || state.role === 2) {
  initWorkspace();
} else {
  initLauncher();
}
