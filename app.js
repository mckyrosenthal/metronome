// --- Constants & Configuration ---
const MIN_BPM = 20;
const MAX_BPM = 300;

// Lookahead scheduler parameters:
// JavaScript wakes up every 25 ms to check if any beats occur within the next 100 ms (0.1 s),
// handing exact sample timestamps to the Web Audio hardware clock.
// When the screen is locked/hidden, widen lookahead to 2.5 s to survive iOS timer throttling.
const LOOKAHEAD_MS = 25.0;
const SCHEDULE_AHEAD_SEC = 0.1;
const BACKGROUND_SCHEDULE_AHEAD_SEC = 2.5;

// Tap Tempo configuration: average up to the last 4 intervals (5 taps); reset if paused > 2 seconds
const TAP_MAX_HISTORY = 5;
const TAP_RESET_MS = 2000;

// Bluetooth Sync & Empirical Calibration parameters
const MAX_BT_OFFSET_MS = 300;
const BT_CALIBRATION_TAPS = 6;
const BT_KEEPALIVE_GAIN = 0.00003; // ~ -90 dB: completely inaudible, keeps Bluetooth DAC awake

// localStorage persistence key
const STORAGE_KEY = 'stage_metronome_data_v1';
const VALID_THEMES = ['hardware', 'neon', 'minimal'];
const VALID_SOUNDS = ['classic', 'daw', 'mech', 'wood'];
const SOUND_LABELS = {
  classic: 'Classic',
  daw: 'DAW',
  mech: 'Mech',
  wood: 'Wood',
};
const MASTER_DRIVE_GAIN = 2.2; // Hotter drive into fast limiter makes 100% loud & punchy without clipping

// Supported gig meters and their default accent patterns
const METERS = {
  '4/4': { beats: 4, defaultStates: ['accent', 'normal', 'normal', 'normal'] },
  '3/4': { beats: 3, defaultStates: ['accent', 'normal', 'normal'] },
  '6/8': { beats: 6, defaultStates: ['accent', 'normal', 'normal', 'accent', 'normal', 'normal'] },
};

// Subdivision grids: stepsPerBeat divides each main beat; activeSubSteps lists which sub-ticks sound
const SUBDIVISIONS = {
  off: { stepsPerBeat: 1, activeSubSteps: [0] },
  eighths: { stepsPerBeat: 2, activeSubSteps: [0, 1] },
  triplets: { stepsPerBeat: 3, activeSubSteps: [0, 1, 2] },
  sixteenths: { stepsPerBeat: 4, activeSubSteps: [0, 1, 2, 3] },
  shuffle: { stepsPerBeat: 3, activeSubSteps: [0, 2] }, // Swung triplet: skips the middle tick
};

// Ordered cycle when tapping a beat pad on screen
const BEAT_STATE_CYCLE = ['accent', 'normal', 'mute'];

// Parameterized click synthesis profiles (3:2 Perfect Fifth pitch ratio between Accent and Normal)
const CLICK_PROFILES = {
  accent: {
    waveType: 'triangle',
    freqHz: 1500,
    peakGain: 1.0,
    attackSec: 0.002,
    decaySec: 0.040,
    decayFloor: 0.001,
    stopSec: 0.045,
  },
  normal: {
    waveType: 'triangle',
    freqHz: 1000,
    peakGain: 0.65,
    attackSec: 0.002,
    decaySec: 0.032,
    decayFloor: 0.001,
    stopSec: 0.038,
  },
  subdivision: {
    waveType: 'triangle',
    freqHz: 750,
    peakGain: 0.30,
    attackSec: 0.002,
    decaySec: 0.022,
    decayFloor: 0.001,
    stopSec: 0.026,
  },
  mute: null, // Silent audio; visual beat pad still pulses
};

// --- Metronome State ---
let bpm = 120;
let isPlaying = false;
let currentMeter = '4/4';
let beatsPerBar = METERS[currentMeter].beats;
let beatStates = [...METERS[currentMeter].defaultStates];
let currentSubdivision = 'off';
let currentBeat = 0; // 0-indexed main beat counter (0..beatsPerBar-1)
let currentSubStep = 0; // 0 = main beat; 1..stepsPerBeat-1 = subdivision tick

let audioCtx = null;
let masterGainNode = null;
let limiterNode = null; // Fast DynamicsCompressorNode for loud, punchy, clip-free clicks
let transportGainNode = null; // Fresh per play session so STOP silences any pre-buffered background clicks instantly
let noiseBuffer = null; // Reusable white-noise buffer for acoustic percussive transients
let bgAudioEl = null; // Silent looping HTML5 <audio> element to keep iOS audio session active on Lock Screen
let audioNeedsRebuild = false; // Flagged when headphones connect/disconnect so AudioContext rebuilds cleanly
let nextNoteTime = 0.0; // Timestamp (in AudioContext seconds) of the next scheduled click
let schedulerTimerId = null;

// --- Audio Output & Peripheral Flash State ---
let masterVolume = 1.0; // 0.0 .. 1.0
let isMuted = false;
let currentSound = 'classic'; // 'classic' | 'daw' | 'mech' | 'wood'
let bigFlashEnabled = false;

// --- Visual Sync Queue ---
// Holds upcoming { beatIndex, time } entries so the screen flashes on the exact audio clock timestamp
const visualBeatQueue = [];
let animationFrameId = null;
let activeVisualBeat = -1;
let activeBeatClearTime = 0.0;
let visualOffsetSec = 0.0; // Future hook for Bluetooth headphone latency compensation (e.g., 0.18 s)

// --- Tap Tempo State ---
let tapTimestamps = [];
let tapFlashTimeoutId = null;

// --- Bluetooth Sync & Calibration State ---
const recentScheduledBeatTimes = [];
let isCalibratingBt = false;
let btCalibrationLagsSec = [];
let keepAliveEnabled = false;
let keepAliveOsc = null;
let keepAliveGain = null;

// --- Screen Wake Lock State (Prevents iPad / iPhone Sleep Mid-Song) ---
let wakeLockSentinel = null;

// --- DOM Elements (references to controls on the HTML page) ---
const beatRowEl = document.getElementById('beat-row');
const bpmInputEl = document.getElementById('bpm-input');
const bpmSliderEl = document.getElementById('bpm-slider');
const playStopBtn = document.getElementById('play-stop-btn');
const playStopIconEl = document.getElementById('play-stop-icon');
const playStopLabelEl = document.getElementById('play-stop-label');
const tapBtn = document.getElementById('tap-btn');
const stepButtons = document.querySelectorAll('.step-btn');
const meterButtons = document.querySelectorAll('.meter-btn');
const subdivButtons = document.querySelectorAll('.subdiv-btn');
const soundButtons = document.querySelectorAll('.sound-btn');
const rhythmToggleBtn = document.getElementById('rhythm-toggle-btn');
const rhythmControlsEl = document.getElementById('rhythm-controls');
const rhythmSummaryBadgeEl = document.getElementById('rhythm-summary-badge');
const themeButtons = document.querySelectorAll('.theme-btn');
const mobileTabButtons = document.querySelectorAll('.mobile-tab-btn');
const mobileSetlistCountEl = document.getElementById('mobile-setlist-count');

const muteBtn = document.getElementById('mute-btn');
const muteIconEl = document.getElementById('mute-icon');
const muteLabelEl = document.getElementById('mute-label');
const volumeSliderEl = document.getElementById('volume-slider');
const bigFlashBtn = document.getElementById('big-flash-btn');
const stageFlashOverlayEl = document.getElementById('stage-flash-overlay');
const stageModeBtn = document.getElementById('stage-mode-btn');
let isStageMode = false;
let beatPads = []; // Dynamically populated by renderBeatPads() whenever meter changes

const btToggleBtn = document.getElementById('bt-toggle-btn');
const btDrawerEl = document.getElementById('bt-drawer');
const btStatusBadgeEl = document.getElementById('bt-status-badge');
const btOffsetSliderEl = document.getElementById('bt-offset-slider');
const btOffsetValueEl = document.getElementById('bt-offset-value');
const btResetBtn = document.getElementById('bt-reset-btn');
const btCalibrateBtn = document.getElementById('bt-calibrate-btn');
const btCalibrateHintEl = document.getElementById('bt-calibrate-hint');
const btKeepAliveToggleEl = document.getElementById('bt-keepalive-toggle');

// Setlist DOM elements
const nowPlayingBarEl = document.getElementById('now-playing-bar');
const prevSongBtn = document.getElementById('prev-song-btn');
const nextSongBtn = document.getElementById('next-song-btn');
const nowPlayingTitleEl = document.getElementById('now-playing-title');
const nowPlayingIndexEl = document.getElementById('now-playing-index');
const nowPlayingNotesEl = document.getElementById('now-playing-notes');

const setlistSelectEl = document.getElementById('setlist-select');
const newSetlistBtn = document.getElementById('new-setlist-btn');
const renameSetlistBtn = document.getElementById('rename-setlist-btn');
const deleteSetlistBtn = document.getElementById('delete-setlist-btn');
const addSongBtn = document.getElementById('add-song-btn');
const updateActiveSongBtn = document.getElementById('update-active-song-btn');

const songFormEl = document.getElementById('song-form');
const songFormHeadingEl = document.getElementById('song-form-heading');
const songFormSnapshotEl = document.getElementById('song-form-snapshot');
const songTitleInputEl = document.getElementById('song-title-input');
const songNotesInputEl = document.getElementById('song-notes-input');
const songFormCancelBtn = document.getElementById('song-form-cancel-btn');
const songListEl = document.getElementById('song-list');

const exportJsonBtn = document.getElementById('export-json-btn');
const exportCsvBtn = document.getElementById('export-csv-btn');
const importFileBtn = document.getElementById('import-file-btn');
const importFileInputEl = document.getElementById('import-file-input');
const backupStatusEl = document.getElementById('backup-status');

const sheetUrlToggleBtn = document.getElementById('sheet-url-toggle-btn');
const sheetUrlRowEl = document.getElementById('sheet-url-row');
const sheetUrlInputEl = document.getElementById('sheet-url-input');
const sheetPinInputEl = document.getElementById('sheet-pin-input');
const sheetSaveSyncBtn = document.getElementById('sheet-save-sync-btn');
const sheetSyncBtn = document.getElementById('sheet-sync-btn');

// --- Setlist & Preferences State ---
let setlists = [];
let activeSetlistId = null;
let activeSongId = null;
let editingSongId = null;
let currentTheme = 'hardware';
let sheetCsvUrl = '';
let sheetSyncPin = '';

// --- Audio Engine ---

/**
 * Cleanly tears down a wedged/interrupted AudioContext (e.g., after Bluetooth/wired headphone route change).
 */
function teardownAudioContext() {
  stopKeepAlive();
  if (transportGainNode) {
    try {
      transportGainNode.disconnect();
    } catch (err) {
      // Ignore disconnect errors
    }
    transportGainNode = null;
  }
  if (audioCtx) {
    try {
      audioCtx.close();
    } catch (err) {
      // Ignore close errors
    }
  }
  audioCtx = null;
  masterGainNode = null;
  limiterNode = null;
  noiseBuffer = null;
  audioNeedsRebuild = false;
}

/**
 * Initializes, wakes up, or rebuilds the browser's AudioContext.
 * Must be called inside a user gesture (tap or click) so Safari unlocks audio playback.
 */
function ensureAudioContext() {
  if (
    audioCtx &&
    (audioNeedsRebuild || audioCtx.state === 'closed' || audioCtx.state === 'interrupted')
  ) {
    teardownAudioContext();
  }

  if (!audioCtx) {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    audioCtx = new AudioContextClass();

    // Recover automatically if iOS interrupts or suspends audio during a headphone route change
    audioCtx.addEventListener('statechange', () => {
      if (!audioCtx) return;
      if (isPlaying && (audioCtx.state === 'interrupted' || audioCtx.state === 'suspended')) {
        audioCtx.resume().catch(() => {
          audioNeedsRebuild = true;
        });
      }
    });

    // Fast studio limiter so hotter click drive sounds loud & punchy without harsh clipping
    limiterNode = audioCtx.createDynamicsCompressor();
    limiterNode.threshold.setValueAtTime(-4, audioCtx.currentTime);
    limiterNode.knee.setValueAtTime(6, audioCtx.currentTime);
    limiterNode.ratio.setValueAtTime(12, audioCtx.currentTime);
    limiterNode.attack.setValueAtTime(0.001, audioCtx.currentTime);
    limiterNode.release.setValueAtTime(0.05, audioCtx.currentTime);
    limiterNode.connect(audioCtx.destination);

    masterGainNode = audioCtx.createGain();
    const initialGain = isMuted ? 0.0 : masterVolume * MASTER_DRIVE_GAIN;
    masterGainNode.gain.setValueAtTime(initialGain, audioCtx.currentTime);
    masterGainNode.connect(limiterNode);
  }

  // On iOS 17+, setting audioSession to 'playback' allows sound even if the hardware Silent switch is on.
  if ('audioSession' in navigator) {
    try {
      navigator.audioSession.type = 'playback';
    } catch (err) {
      // Safely ignore on browsers that do not support configuring audioSession
    }
  }

  if (audioCtx.state === 'suspended' || audioCtx.state === 'interrupted') {
    audioCtx.resume().catch(() => {
      audioNeedsRebuild = true;
    });
  }
}

// Listen for wired/Bluetooth headphone connect or disconnect to prevent wedged AudioContext
if (navigator.mediaDevices && typeof navigator.mediaDevices.addEventListener === 'function') {
  navigator.mediaDevices.addEventListener('devicechange', () => {
    if (!audioCtx) return;

    if (!isPlaying) {
      audioNeedsRebuild = true;
      return;
    }

    // While playing: try resuming first; if still wedged after 200 ms, seamlessly rebuild & restart
    audioCtx.resume().catch(() => {});
    window.setTimeout(() => {
      if (isPlaying && (!audioCtx || audioCtx.state !== 'running')) {
        stopMetronome();
        audioNeedsRebuild = true;
        startMetronome();
      }
    }, 200);
  });
}

function applyMasterGain() {
  if (!masterGainNode || !audioCtx) return;
  const target = isMuted ? 0.0 : masterVolume * MASTER_DRIVE_GAIN;
  // Smooth 10 ms time-constant prevents audible pops when dragging volume or muting live
  masterGainNode.gain.setTargetAtTime(target, audioCtx.currentTime, 0.01);
}

function ensureNoiseBuffer() {
  if (noiseBuffer || !audioCtx) return noiseBuffer;
  const length = Math.floor(audioCtx.sampleRate * 0.08);
  const buffer = audioCtx.createBuffer(1, length, audioCtx.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < length; i += 1) {
    data[i] = Math.random() * 2 - 1;
  }
  noiseBuffer = buffer;
  return noiseBuffer;
}

/**
 * Generates a 1-second silent 8 kHz 8-bit mono PCM WAV in memory as a Blob URL.
 * Playing this silently in an <audio> element signals iOS that the page is an active media player.
 */
function createSilentWavUrl() {
  const sampleRate = 8000;
  const numSamples = sampleRate; // 1 second
  const buffer = new ArrayBuffer(44 + numSamples);
  const view = new DataView(buffer);

  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i += 1) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + numSamples, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate, true); // Byte rate
  view.setUint16(32, 1, true); // Block align
  view.setUint16(34, 8, true); // 8-bit unsigned
  writeStr(36, 'data');
  view.setUint32(40, numSamples, true);

  // 128 is exact digital silence (zero crossing) in 8-bit unsigned PCM
  const samples = new Uint8Array(buffer, 44);
  samples.fill(128);

  return URL.createObjectURL(new Blob([buffer], { type: 'audio/wav' }));
}

function startBackgroundAudioSession() {
  if (!bgAudioEl) {
    bgAudioEl = new Audio(createSilentWavUrl());
    bgAudioEl.loop = true;
    bgAudioEl.playsInline = true;
    bgAudioEl.setAttribute('playsinline', '');
  }
  const playPromise = bgAudioEl.play();
  if (playPromise && typeof playPromise.catch === 'function') {
    playPromise.catch(() => {
      // Safely ignore if browser blocks background <audio> playback
    });
  }
}

function stopBackgroundAudioSession() {
  if (!bgAudioEl) return;
  try {
    bgAudioEl.pause();
  } catch (err) {
    // Ignore pause errors
  }
}

function updateMediaSession() {
  if (!('mediaSession' in navigator)) return;

  const activeSetlist = getActiveSetlist();
  const activeSong = activeSetlist && activeSetlist.songs.find((s) => s.id === activeSongId);
  const title = activeSong ? activeSong.title : 'Stage Metronome';

  try {
    if ('MediaMetadata' in window) {
      navigator.mediaSession.metadata = new MediaMetadata({
        title,
        artist: `${bpm} BPM • ${currentMeter}`,
        album: activeSetlist ? activeSetlist.name : 'Stage Metronome',
      });
    }
    navigator.mediaSession.playbackState = isPlaying ? 'playing' : 'paused';
    navigator.mediaSession.setActionHandler('play', () => startMetronome());
    navigator.mediaSession.setActionHandler('pause', () => stopMetronome());
    navigator.mediaSession.setActionHandler('stop', () => stopMetronome());
  } catch (err) {
    // Safely ignore on browsers with partial MediaSession support
  }
}

/**
 * Schedules a single percussive click at hardware timestamp `time` for `beatKind`
 * ('accent' | 'normal' | 'subdivision' | 'mute') using the currently selected `currentSound`.
 */
function scheduleClick(time, beatKind) {
  if (beatKind === 'mute' || !transportGainNode) return;

  if (currentSound === 'daw') {
    scheduleDawClick(time, beatKind);
    return;
  }
  if (currentSound === 'mech') {
    scheduleMechanicalClick(time, beatKind);
    return;
  }
  if (currentSound === 'wood') {
    scheduleWoodblockClick(time, beatKind);
    return;
  }

  // Default: 'classic' (our original crisp triangle click)
  const profile = CLICK_PROFILES[beatKind];
  if (!profile) return;

  const osc = audioCtx.createOscillator();
  const gainNode = audioCtx.createGain();

  osc.type = profile.waveType;
  osc.frequency.setValueAtTime(profile.freqHz, time);

  gainNode.gain.setValueAtTime(profile.decayFloor, time);
  gainNode.gain.linearRampToValueAtTime(profile.peakGain, time + profile.attackSec);
  gainNode.gain.exponentialRampToValueAtTime(profile.decayFloor, time + profile.decaySec);

  osc.connect(gainNode);
  gainNode.connect(transportGainNode);

  osc.start(time);
  osc.stop(time + profile.stopSec);
}

/**
 * DAW Click (Ableton / Pro Tools style): sharp 1.5 ms impulse + pitch-dropped percussive pop.
 */
function scheduleDawClick(time, beatKind) {
  const cfg =
    beatKind === 'accent'
      ? { startHz: 2600, endHz: 1300, gain: 1.0, decay: 0.022 }
      : beatKind === 'subdivision'
      ? { startHz: 1200, endHz: 700, gain: 0.34, decay: 0.014 }
      : { startHz: 1750, endHz: 900, gain: 0.72, decay: 0.018 };

  const osc = audioCtx.createOscillator();
  const gainNode = audioCtx.createGain();
  osc.type = 'sine';
  osc.frequency.setValueAtTime(cfg.startHz, time);
  osc.frequency.exponentialRampToValueAtTime(cfg.endHz, time + 0.009);

  gainNode.gain.setValueAtTime(0.001, time);
  gainNode.gain.linearRampToValueAtTime(cfg.gain, time + 0.0012);
  gainNode.gain.exponentialRampToValueAtTime(0.001, time + cfg.decay);

  osc.connect(gainNode);
  gainNode.connect(transportGainNode);
  osc.start(time);
  osc.stop(time + cfg.decay + 0.005);

  // Subtle crisp 3 ms attack transient
  const snap = audioCtx.createBufferSource();
  snap.buffer = ensureNoiseBuffer();
  const hp = audioCtx.createBiquadFilter();
  hp.type = 'highpass';
  hp.frequency.setValueAtTime(2200, time);
  const snapGain = audioCtx.createGain();
  snapGain.gain.setValueAtTime(0.001, time);
  snapGain.gain.linearRampToValueAtTime(cfg.gain * 0.35, time + 0.0008);
  snapGain.gain.exponentialRampToValueAtTime(0.001, time + 0.006);

  snap.connect(hp);
  hp.connect(snapGain);
  snapGain.connect(transportGainNode);
  snap.start(time);
  snap.stop(time + 0.009);
}

/**
 * Mechanical Pendulum Tick (Wittner style): dry, ultra-short 10 ms dual-resonant wood impulse.
 */
function scheduleMechanicalClick(time, beatKind) {
  const cfg =
    beatKind === 'accent'
      ? { f1: 1180, f2: 3100, gain: 1.0, decay: 0.013 }
      : beatKind === 'subdivision'
      ? { f1: 780, f2: 1900, gain: 0.34, decay: 0.009 }
      : { f1: 900, f2: 2350, gain: 0.72, decay: 0.011 };

  const src = audioCtx.createBufferSource();
  src.buffer = ensureNoiseBuffer();

  const bp1 = audioCtx.createBiquadFilter();
  bp1.type = 'bandpass';
  bp1.frequency.setValueAtTime(cfg.f1, time);
  bp1.Q.setValueAtTime(5.0, time);

  const bp2 = audioCtx.createBiquadFilter();
  bp2.type = 'bandpass';
  bp2.frequency.setValueAtTime(cfg.f2, time);
  bp2.Q.setValueAtTime(4.0, time);

  const env = audioCtx.createGain();
  env.gain.setValueAtTime(0.001, time);
  env.gain.linearRampToValueAtTime(cfg.gain * 1.4, time + 0.0008);
  env.gain.exponentialRampToValueAtTime(0.001, time + cfg.decay);

  src.connect(bp1);
  src.connect(bp2);
  bp1.connect(env);
  bp2.connect(env);
  env.connect(transportGainNode);

  src.start(time);
  src.stop(time + cfg.decay + 0.005);
}

/**
 * Acoustic Woodblock / Clave: hollow resonant wood chamber with harmonic overtone + mallet strike.
 */
function scheduleWoodblockClick(time, beatKind) {
  const cfg =
    beatKind === 'accent'
      ? { f1: 1140, f2: 2290, gain: 0.95, decay: 0.036 }
      : beatKind === 'subdivision'
      ? { f1: 720, f2: 1450, gain: 0.30, decay: 0.022 }
      : { f1: 860, f2: 1730, gain: 0.68, decay: 0.030 };

  const osc1 = audioCtx.createOscillator();
  const osc2 = audioCtx.createOscillator();
  osc1.type = 'sine';
  osc2.type = 'sine';
  osc1.frequency.setValueAtTime(cfg.f1, time);
  osc1.frequency.exponentialRampToValueAtTime(cfg.f1 * 0.92, time + cfg.decay);
  osc2.frequency.setValueAtTime(cfg.f2, time);

  const g1 = audioCtx.createGain();
  g1.gain.setValueAtTime(0.001, time);
  g1.gain.linearRampToValueAtTime(cfg.gain, time + 0.0015);
  g1.gain.exponentialRampToValueAtTime(0.001, time + cfg.decay);

  const g2 = audioCtx.createGain();
  g2.gain.setValueAtTime(0.001, time);
  g2.gain.linearRampToValueAtTime(cfg.gain * 0.38, time + 0.001);
  g2.gain.exponentialRampToValueAtTime(0.001, time + cfg.decay * 0.55);

  osc1.connect(g1);
  osc2.connect(g2);
  g1.connect(transportGainNode);
  g2.connect(transportGainNode);

  osc1.start(time);
  osc2.start(time);
  osc1.stop(time + cfg.decay + 0.006);
  osc2.stop(time + cfg.decay + 0.006);
}

/**
 * Advances `nextNoteTime` forward by one subdivision tick and wraps beat/sub-step counters cleanly.
 */
function advanceNote() {
  const subConfig = SUBDIVISIONS[currentSubdivision];
  const stepDurationSec = (60.0 / bpm) / subConfig.stepsPerBeat;
  nextNoteTime += stepDurationSec;

  currentSubStep += 1;
  if (currentSubStep >= subConfig.stepsPerBeat) {
    currentSubStep = 0;
    currentBeat = (currentBeat + 1) % beatsPerBar;
  }
}

/**
 * Queues any clicks falling within the active lookahead window (0.1 s foreground, 2.5 s when screen is locked).
 */
function schedulePendingBeats() {
  if (!isPlaying || !audioCtx) return;

  const aheadSec =
    document.visibilityState === 'hidden'
      ? BACKGROUND_SCHEDULE_AHEAD_SEC
      : SCHEDULE_AHEAD_SEC;

  // If the OS paused JS longer than the buffer, catch up cleanly instead of bursting old beats
  if (nextNoteTime < audioCtx.currentTime - 0.1) {
    nextNoteTime = audioCtx.currentTime + 0.05;
  }

  while (nextNoteTime < audioCtx.currentTime + aheadSec) {
    if (currentSubStep === 0) {
      const stateName = beatStates[currentBeat];
      scheduleClick(nextNoteTime, stateName);

      // Record exact hardware timestamp for Bluetooth phase-lag calibration (main beats only)
      recentScheduledBeatTimes.push(nextNoteTime);
      if (recentScheduledBeatTimes.length > 16) {
        recentScheduledBeatTimes.shift();
      }

      // Push beat timestamp onto the visual queue so only main beats flash the beat pads
      visualBeatQueue.push({
        beatIndex: currentBeat,
        state: stateName,
        time: nextNoteTime,
      });
      if (visualBeatQueue.length > 64) {
        visualBeatQueue.shift(); // Cap queue size while screen is off
      }
    } else {
      const subConfig = SUBDIVISIONS[currentSubdivision];
      if (subConfig.activeSubSteps.includes(currentSubStep)) {
        scheduleClick(nextNoteTime, 'subdivision');
      }
    }

    advanceNote();
  }
}

/**
 * Lookahead loop: runs every 25 ms in foreground (or ~1000 ms when iOS throttles background tabs).
 */
function scheduler() {
  schedulePendingBeats();
  if (isPlaying) {
    schedulerTimerId = window.setTimeout(scheduler, LOOKAHEAD_MS);
  }
}

// --- Visual Display Sync Loop ---

function clearActiveBeatHighlight() {
  if (activeVisualBeat !== -1 && beatPads[activeVisualBeat]) {
    beatPads[activeVisualBeat].classList.remove('is-active');
  }
  activeVisualBeat = -1;
  stageFlashOverlayEl.classList.remove('flash-accent', 'flash-normal', 'flash-mute');
}

/**
 * Runs at the display refresh rate (60–120 Hz) via requestAnimationFrame.
 * Compares the audio hardware clock (`audioCtx.currentTime`) against queued beat timestamps.
 */
function drawVisuals() {
  if (!isPlaying) return;

  const currentTime = audioCtx.currentTime;

  // Drain any scheduled beats whose display timestamp has arrived
  while (
    visualBeatQueue.length > 0 &&
    visualBeatQueue[0].time + visualOffsetSec <= currentTime
  ) {
    const beatEvent = visualBeatQueue.shift();

    clearActiveBeatHighlight();
    if (beatEvent.beatIndex < beatPads.length) {
      activeVisualBeat = beatEvent.beatIndex;
      beatPads[activeVisualBeat].classList.add('is-active');
    }

    if (bigFlashEnabled) {
      const flashKind = beatEvent.state || beatStates[beatEvent.beatIndex] || 'normal';
      stageFlashOverlayEl.classList.add(`flash-${flashKind}`);
    }

    // Strobe duration: max 180 ms at slow/medium tempos, or 60% of a beat at very fast tempos
    const flashDurationSec = Math.min(0.18, 0.6 * (60.0 / bpm));
    activeBeatClearTime = beatEvent.time + visualOffsetSec + flashDurationSec;
  }

  // Turn off the flash cleanly once the strobe window finishes
  if (activeVisualBeat !== -1 && currentTime >= activeBeatClearTime) {
    clearActiveBeatHighlight();
  }

  animationFrameId = window.requestAnimationFrame(drawVisuals);
}

// --- Bluetooth Keep-Alive (Prevents Earbud Auto-Mute Between Clicks) ---

function startKeepAlive() {
  if (!keepAliveEnabled || !audioCtx || keepAliveOsc) return;

  keepAliveOsc = audioCtx.createOscillator();
  keepAliveGain = audioCtx.createGain();
  keepAliveOsc.type = 'sine';
  keepAliveOsc.frequency.setValueAtTime(20, audioCtx.currentTime); // Sub-audible 20 Hz
  keepAliveGain.gain.setValueAtTime(BT_KEEPALIVE_GAIN, audioCtx.currentTime);

  keepAliveOsc.connect(keepAliveGain);
  keepAliveGain.connect(audioCtx.destination);
  keepAliveOsc.start();
}

function stopKeepAlive() {
  if (!keepAliveOsc) return;

  try {
    keepAliveOsc.stop();
    keepAliveOsc.disconnect();
    keepAliveGain.disconnect();
  } catch (err) {
    // Ignore if already stopped
  }
  keepAliveOsc = null;
  keepAliveGain = null;
}

// --- Screen Wake Lock (Keeps iPad / iPhone Screen Awake While Playing) ---

async function requestWakeLock() {
  if (!('wakeLock' in navigator) || wakeLockSentinel) return;
  try {
    wakeLockSentinel = await navigator.wakeLock.request('screen');
    wakeLockSentinel.addEventListener('release', () => {
      wakeLockSentinel = null;
    });
  } catch (err) {
    // Safely ignore if battery saver or browser policy blocks wake lock
  }
}

async function releaseWakeLock() {
  if (!wakeLockSentinel) return;
  try {
    await wakeLockSentinel.release();
  } catch (err) {
    // Safely ignore if already released
  }
  wakeLockSentinel = null;
}

// Handle screen lock / unlock cleanly while playing
document.addEventListener('visibilitychange', () => {
  if (!isPlaying) return;

  if (document.visibilityState === 'hidden') {
    // Immediately top up the 2.5 s background buffer before iOS throttles JS timers
    schedulePendingBeats();
    if (audioCtx && audioCtx.state === 'suspended') {
      audioCtx.resume();
    }
  } else if (document.visibilityState === 'visible') {
    requestWakeLock();
    if (audioCtx && audioCtx.state === 'suspended') {
      audioCtx.resume();
    }
  }
});

// --- Transport Start / Stop ---

function startMetronome() {
  if (isPlaying) return;

  ensureAudioContext();
  isPlaying = true;
  currentBeat = 0; // Always count in cleanly from Beat 1
  currentSubStep = 0;
  visualBeatQueue.length = 0;
  recentScheduledBeatTimes.length = 0;

  // Fresh transport gain node per run so STOP instantly mutes any pre-buffered clicks
  transportGainNode = audioCtx.createGain();
  transportGainNode.gain.setValueAtTime(1.0, audioCtx.currentTime);
  transportGainNode.connect(masterGainNode);

  startBackgroundAudioSession();
  startKeepAlive();
  requestWakeLock();
  updateMediaSession();

  // Use a tight 10 ms startup buffer when AudioContext is already warm (30 ms on first cold start)
  const startLeadSec = audioCtx.state === 'running' ? 0.01 : 0.03;
  nextNoteTime = audioCtx.currentTime + startLeadSec;
  scheduler();
  animationFrameId = window.requestAnimationFrame(drawVisuals);

  playStopIconEl.textContent = '\u25A0'; // Solid Stop square
  playStopLabelEl.textContent = 'STOP';
  playStopBtn.classList.add('is-playing');
}

function stopMetronome() {
  if (!isPlaying) return;

  isPlaying = false;
  if (schedulerTimerId !== null) {
    window.clearTimeout(schedulerTimerId);
    schedulerTimerId = null;
  }
  if (animationFrameId !== null) {
    window.cancelAnimationFrame(animationFrameId);
    animationFrameId = null;
  }

  // Disconnect transport gain immediately so any pre-scheduled background clicks go silent right away
  if (transportGainNode) {
    try {
      transportGainNode.gain.setValueAtTime(0, audioCtx.currentTime);
      transportGainNode.disconnect();
    } catch (err) {
      // Ignore if already disconnected
    }
    transportGainNode = null;
  }

  stopBackgroundAudioSession();
  stopKeepAlive();
  releaseWakeLock();
  cancelBtCalibration();
  updateMediaSession();

  visualBeatQueue.length = 0;
  recentScheduledBeatTimes.length = 0;
  clearActiveBeatHighlight();
  currentBeat = 0;
  currentSubStep = 0;

  playStopIconEl.textContent = '\u25B6'; // Solid Play triangle
  playStopLabelEl.textContent = 'START';
  playStopBtn.classList.remove('is-playing');
}

// --- Tempo Controls (Slider, Step Buttons, Direct Typing, Tap Tempo) ---

function updateSliderFill() {
  const pct = ((bpm - MIN_BPM) / (MAX_BPM - MIN_BPM)) * 100;
  bpmSliderEl.style.setProperty('--slider-pct', `${pct}%`);
}

function setBpm(newBpm) {
  bpm = Math.min(MAX_BPM, Math.max(MIN_BPM, Math.round(newBpm)));
  bpmInputEl.value = String(bpm);
  bpmSliderEl.value = String(bpm);
  updateSliderFill();
}

function commitTypedBpm() {
  const parsed = Number(bpmInputEl.value.trim());
  if (Number.isFinite(parsed) && bpmInputEl.value.trim() !== '') {
    setBpm(parsed);
  } else {
    // Restore previous valid BPM if the input was cleared or non-numeric
    bpmInputEl.value = String(bpm);
  }
}

bpmInputEl.addEventListener('focus', () => {
  bpmInputEl.select();
});

bpmInputEl.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    commitTypedBpm();
    bpmInputEl.blur();
  } else if (event.key === 'Escape') {
    bpmInputEl.value = String(bpm);
    bpmInputEl.blur();
  }
});

bpmInputEl.addEventListener('blur', commitTypedBpm);

bpmSliderEl.addEventListener('input', (event) => {
  setBpm(Number(event.target.value));
});

stepButtons.forEach((button) => {
  button.addEventListener('click', () => {
    const delta = Number(button.dataset.delta);
    setBpm(bpm + delta);
  });
});

function handleTapTempo() {
  const now = performance.now();

  // Start a fresh tap sequence if more than 2 seconds have elapsed since the previous tap
  if (tapTimestamps.length > 0 && now - tapTimestamps[tapTimestamps.length - 1] > TAP_RESET_MS) {
    tapTimestamps = [];
  }

  tapTimestamps.push(now);
  if (tapTimestamps.length > TAP_MAX_HISTORY) {
    tapTimestamps.shift();
  }

  // Average the intervals across recent taps (telescoping sum: (t_last - t_first) / (n - 1))
  if (tapTimestamps.length >= 2) {
    const spanMs = tapTimestamps[tapTimestamps.length - 1] - tapTimestamps[0];
    const avgIntervalMs = spanMs / (tapTimestamps.length - 1);
    if (avgIntervalMs > 0) {
      setBpm(60000 / avgIntervalMs);
    }
  }

  // Quick tactile button highlight
  tapBtn.classList.add('is-tapped');
  if (tapFlashTimeoutId !== null) window.clearTimeout(tapFlashTimeoutId);
  tapFlashTimeoutId = window.setTimeout(() => {
    tapBtn.classList.remove('is-tapped');
  }, 110);
}

tapBtn.addEventListener('pointerdown', (event) => {
  event.preventDefault();
  handleTapTempo();
});

// --- Dynamic Beat Pad Rendering, Meter & Subdivision Controls ---

function updateBeatPadUI(beatIndex) {
  const pad = beatPads[beatIndex];
  if (!pad) return;
  const state = beatStates[beatIndex];
  const labelEl = pad.querySelector('.beat-state-label');

  pad.classList.remove('state-accent', 'state-normal', 'state-mute');
  pad.classList.add(`state-${state}`);
  labelEl.textContent = state.toUpperCase();
  pad.setAttribute(
    'aria-label',
    `Beat ${beatIndex + 1}: ${state.charAt(0).toUpperCase() + state.slice(1)}`
  );
}

function renderBeatPads() {
  clearActiveBeatHighlight();
  beatRowEl.innerHTML = '';
  beatRowEl.classList.toggle('beats-6', beatsPerBar >= 6);

  const createdPads = [];
  for (let i = 0; i < beatsPerBar; i += 1) {
    const pad = document.createElement('button');
    pad.type = 'button';
    pad.className = 'beat-pad';
    pad.dataset.beat = String(i);
    pad.innerHTML = `
      <span class="beat-meter" aria-hidden="true"></span>
      <span class="beat-number">${i + 1}</span>
      <span class="beat-state-label"></span>
    `;

    pad.addEventListener('click', () => {
      const currentState = beatStates[i];
      const nextIndex = (BEAT_STATE_CYCLE.indexOf(currentState) + 1) % BEAT_STATE_CYCLE.length;
      beatStates[i] = BEAT_STATE_CYCLE[nextIndex];
      updateBeatPadUI(i);
    });

    beatRowEl.appendChild(pad);
    createdPads.push(pad);
  }

  beatPads = createdPads;
  for (let i = 0; i < beatsPerBar; i += 1) {
    updateBeatPadUI(i);
  }
}

function setMeter(meterKey) {
  const config = METERS[meterKey];
  if (!config) return;

  currentMeter = meterKey;
  beatsPerBar = config.beats;
  beatStates = [...config.defaultStates];
  currentBeat = currentBeat % beatsPerBar;
  visualBeatQueue.length = 0;

  meterButtons.forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.meter === meterKey);
  });

  renderBeatPads();
  updateRhythmSummary();
}

function setSubdivision(subdivKey) {
  if (!SUBDIVISIONS[subdivKey]) return;

  currentSubdivision = subdivKey;
  if (currentSubStep >= SUBDIVISIONS[subdivKey].stepsPerBeat) {
    currentSubStep = 0;
  }

  subdivButtons.forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.subdiv === subdivKey);
  });
  updateRhythmSummary();
}

function updateRhythmSummary() {
  if (!rhythmSummaryBadgeEl) return;
  const subLabel = currentSubdivision === 'off' ? 'Off' : (SUBDIV_LABELS[currentSubdivision] || currentSubdivision);
  const soundLabel = SOUND_LABELS[currentSound] || 'Classic';
  rhythmSummaryBadgeEl.textContent = `${currentMeter} • ${subLabel} • ${soundLabel}`;
}

rhythmToggleBtn.addEventListener('click', () => {
  const willOpen = rhythmControlsEl.hidden;
  rhythmControlsEl.hidden = !willOpen;
  rhythmToggleBtn.setAttribute('aria-expanded', String(willOpen));
});

meterButtons.forEach((btn) => {
  btn.addEventListener('click', () => setMeter(btn.dataset.meter));
});

subdivButtons.forEach((btn) => {
  btn.addEventListener('click', () => setSubdivision(btn.dataset.subdiv));
});

// --- Click Sound, Master Volume, Mute & Big Flash Controls ---

function setSound(soundKey, shouldPersist = true) {
  const normalized = VALID_SOUNDS.includes(soundKey) ? soundKey : 'classic';
  currentSound = normalized;
  soundButtons.forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.sound === normalized);
  });
  updateRhythmSummary();
  if (shouldPersist) saveStateToStorage();
}

function setMasterVolumePct(pct, shouldPersist = true) {
  const clamped = Math.min(100, Math.max(0, Math.round(pct)));
  masterVolume = clamped / 100.0;
  volumeSliderEl.value = String(clamped);
  volumeSliderEl.style.setProperty('--vol-slider-pct', `${clamped}%`);

  if (clamped > 0 && isMuted) {
    isMuted = false;
    updateMuteUI();
  }
  applyMasterGain();
  if (shouldPersist) saveStateToStorage();
}

function updateMuteUI() {
  const effectivelyMuted = isMuted || masterVolume === 0;
  muteBtn.classList.toggle('is-muted', effectivelyMuted);
  muteBtn.setAttribute('aria-pressed', String(effectivelyMuted));
  muteIconEl.textContent = effectivelyMuted ? '\uD83D\uDD07' : '\uD83D\uDD0A';
  muteLabelEl.textContent = effectivelyMuted ? 'Muted' : 'Audio';
  volumeSliderEl.classList.toggle('is-muted-track', effectivelyMuted);
}

function setMuted(muted, shouldPersist = true) {
  isMuted = Boolean(muted);
  if (!isMuted && masterVolume === 0) {
    masterVolume = 0.8;
    volumeSliderEl.value = '80';
    volumeSliderEl.style.setProperty('--vol-slider-pct', '80%');
  }
  updateMuteUI();
  applyMasterGain();
  if (shouldPersist) saveStateToStorage();
}

function setBigFlash(enabled, shouldPersist = true) {
  bigFlashEnabled = Boolean(enabled);
  bigFlashBtn.classList.toggle('is-active-chip', bigFlashEnabled);
  bigFlashBtn.setAttribute('aria-pressed', String(bigFlashEnabled));
  if (!bigFlashEnabled) {
    stageFlashOverlayEl.classList.remove('flash-accent', 'flash-normal', 'flash-mute');
  }
  if (shouldPersist) saveStateToStorage();
}

soundButtons.forEach((btn) => {
  btn.addEventListener('click', () => setSound(btn.dataset.sound));
});

volumeSliderEl.addEventListener('input', (event) => {
  setMasterVolumePct(Number(event.target.value));
});

muteBtn.addEventListener('click', () => {
  setMuted(!isMuted);
});

bigFlashBtn.addEventListener('click', () => {
  setBigFlash(!bigFlashEnabled);
});

// --- Stripped-Down Stage Mode Toggle ---

function setStageMode(enabled) {
  isStageMode = Boolean(enabled);
  document.body.dataset.stageMode = String(isStageMode);
  stageModeBtn.classList.toggle('is-active', isStageMode);
  stageModeBtn.setAttribute('aria-pressed', String(isStageMode));
  stageModeBtn.textContent = isStageMode ? 'Exit Stage' : 'Stage Mode';
}

stageModeBtn.addEventListener('click', () => {
  setStageMode(!isStageMode);
});

// --- Theme Switcher ---

function setTheme(choice, shouldPersist = true) {
  if (!VALID_THEMES.includes(choice)) return;
  currentTheme = choice;
  document.body.dataset.theme = choice;

  themeButtons.forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.themeChoice === choice);
  });

  if (shouldPersist) saveStateToStorage();
}

themeButtons.forEach((button) => {
  button.addEventListener('click', () => setTheme(button.dataset.themeChoice));
});

// --- Phone-Only Tab Switcher (Metronome | Setlist) ---

function setMobileTab(tabName) {
  document.body.dataset.mobileTab = tabName;
  mobileTabButtons.forEach((btn) => {
    const isActive = btn.dataset.mobileTabChoice === tabName;
    btn.classList.toggle('is-active', isActive);
    btn.setAttribute('aria-selected', String(isActive));
  });
}

mobileTabButtons.forEach((btn) => {
  btn.addEventListener('click', () => setMobileTab(btn.dataset.mobileTabChoice));
});

// --- Transport & Keyboard Shortcuts ---

playStopBtn.addEventListener('pointerdown', (event) => {
  event.preventDefault();
  if (isPlaying) {
    stopMetronome();
  } else {
    startMetronome();
  }
});

// Allow pressing Spacebar on a Mac keyboard to toggle Start / Stop, or Escape to exit Stage Mode
window.addEventListener('keydown', (event) => {
  const tag = event.target.tagName;
  if (event.key === 'Escape' && isStageMode && tag !== 'INPUT' && tag !== 'TEXTAREA') {
    setStageMode(false);
    return;
  }
  if (event.code === 'Space' && tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') {
    event.preventDefault();
    if (isPlaying) {
      stopMetronome();
    } else {
      startMetronome();
    }
  }
});

// --- Bluetooth Sync Controls & Empirical 6-Tap Median Calibration ---

function setVisualOffsetMs(offsetMs, shouldPersist = true) {
  const clamped = Math.min(MAX_BT_OFFSET_MS, Math.max(0, Math.round(offsetMs / 5) * 5));
  visualOffsetSec = clamped / 1000.0;

  btOffsetSliderEl.value = String(clamped);
  btOffsetValueEl.textContent = `+${clamped} ms`;
  btStatusBadgeEl.textContent = clamped > 0 ? `+${clamped} ms` : '0 ms';
  btToggleBtn.classList.toggle('has-offset', clamped > 0);

  const pct = (clamped / MAX_BT_OFFSET_MS) * 100;
  btOffsetSliderEl.style.setProperty('--bt-slider-pct', `${pct}%`);

  if (shouldPersist) saveStateToStorage();
}

function cancelBtCalibration(message) {
  isCalibratingBt = false;
  btCalibrationLagsSec = [];
  btCalibrateBtn.classList.remove('is-calibrating');
  btCalibrateBtn.textContent = `Calibrate by Ear (${BT_CALIBRATION_TAPS} Taps)`;
  if (message) {
    btCalibrateHintEl.textContent = message;
  }
}

function measureTapLagSec(tapAudioTime) {
  const beatDurationSec = 60.0 / bpm;
  // Allow up to 80 ms of early human anticipation on wired output, while measuring positive BT lag cleanly
  const minWindow = -0.08;
  const maxWindow = beatDurationSec - 0.08;

  for (let i = recentScheduledBeatTimes.length - 1; i >= 0; i -= 1) {
    const lag = tapAudioTime - recentScheduledBeatTimes[i];
    if (lag >= minWindow && lag <= maxWindow) {
      return Math.max(0, lag);
    }
  }
  return null;
}

function computeMedian(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 0) {
    return (sorted[mid - 1] + sorted[mid]) / 2;
  }
  return sorted[mid];
}

btToggleBtn.addEventListener('click', () => {
  const willOpen = btDrawerEl.hidden;
  btDrawerEl.hidden = !willOpen;
  btToggleBtn.setAttribute('aria-expanded', String(willOpen));
  if (!willOpen) {
    cancelBtCalibration();
  }
});

btOffsetSliderEl.addEventListener('input', (event) => {
  setVisualOffsetMs(Number(event.target.value));
});

btResetBtn.addEventListener('click', () => {
  cancelBtCalibration('Reset to 0 ms (wired).');
  setVisualOffsetMs(0);
});

btCalibrateBtn.addEventListener('pointerdown', (event) => {
  event.preventDefault();
  if (!isCalibratingBt) {
    if (!isPlaying) {
      startMetronome();
    }
    isCalibratingBt = true;
    btCalibrationLagsSec = [];
    btCalibrateBtn.classList.add('is-calibrating');
    btCalibrateBtn.textContent = `Tap in Time with Ears (0 / ${BT_CALIBRATION_TAPS})`;
    btCalibrateHintEl.textContent = 'Close your eyes and tap strictly on the clicks you hear.';
    return;
  }

  const lagSec = measureTapLagSec(audioCtx.currentTime);
  if (lagSec !== null) {
    btCalibrationLagsSec.push(lagSec);
  }

  const count = btCalibrationLagsSec.length;
  if (count < BT_CALIBRATION_TAPS) {
    btCalibrateBtn.textContent = `Tap in Time with Ears (${count} / ${BT_CALIBRATION_TAPS})`;
  } else {
    const medianMs = computeMedian(btCalibrationLagsSec) * 1000.0;
    setVisualOffsetMs(medianMs);
    const appliedMs = Math.round(visualOffsetSec * 1000);
    cancelBtCalibration(`Calibrated to +${appliedMs} ms (median of ${BT_CALIBRATION_TAPS} taps).`);
  }
});

btKeepAliveToggleEl.addEventListener('change', (event) => {
  keepAliveEnabled = event.target.checked;
  if (keepAliveEnabled && isPlaying) {
    startKeepAlive();
  } else if (!keepAliveEnabled) {
    stopKeepAlive();
  }
  saveStateToStorage();
});

// --- Setlist Manager, localStorage Persistence & JSON/CSV Backup ---

const SUBDIV_LABELS = {
  off: 'Quarter',
  eighths: '8ths',
  triplets: 'Triplets',
  sixteenths: '16ths',
  shuffle: 'Shuffle',
};

function generateId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function createDefaultSetlists() {
  return [
    {
      id: generateId('set'),
      name: 'Main Gig Setlist',
      songs: [
        {
          id: generateId('song'),
          title: 'Example: Funk Opener',
          bpm: 108,
          meter: '4/4',
          subdivision: 'sixteenths',
          beatStates: ['accent', 'normal', 'normal', 'normal'],
          notes: '4-bar hi-hat count-in, crisp snare on 2 & 4',
        },
        {
          id: generateId('song'),
          title: 'Example: 6/8 Ballad',
          bpm: 132,
          meter: '6/8',
          subdivision: 'off',
          beatStates: ['accent', 'normal', 'normal', 'accent', 'normal', 'normal'],
          notes: 'Rim click on 4 during verse, open up on chorus',
        },
      ],
    },
  ];
}

function sanitizeSong(raw) {
  const meter = METERS[raw.meter] ? raw.meter : '4/4';
  const expectedBeats = METERS[meter].beats;
  const subdivision = SUBDIVISIONS[raw.subdivision] ? raw.subdivision : 'off';
  const parsedBpm = Number(raw.bpm);
  const safeBpm = Number.isFinite(parsedBpm)
    ? Math.min(MAX_BPM, Math.max(MIN_BPM, Math.round(parsedBpm)))
    : 120;

  let states = [...METERS[meter].defaultStates];
  if (Array.isArray(raw.beatStates) && raw.beatStates.length === expectedBeats) {
    states = raw.beatStates.map((s) => (BEAT_STATE_CYCLE.includes(s) ? s : 'normal'));
  }

  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id : generateId('song'),
    title: String(raw.title || 'Untitled Song').trim().slice(0, 80) || 'Untitled Song',
    bpm: safeBpm,
    meter,
    subdivision,
    beatStates: states,
    notes: String(raw.notes || '').trim().slice(0, 240),
  };
}

function getActiveSetlist() {
  return setlists.find((s) => s.id === activeSetlistId) || setlists[0] || null;
}

function saveStateToStorage() {
  const payload = {
    version: 1,
    preferences: {
      theme: currentTheme,
      btOffsetMs: Math.round(visualOffsetSec * 1000),
      btKeepAlive: keepAliveEnabled,
      sheetCsvUrl,
      sheetSyncPin,
      sound: currentSound,
      volumePct: Math.round(masterVolume * 100),
      muted: isMuted,
      bigFlash: bigFlashEnabled,
    },
    activeSetlistId,
    activeSongId,
    setlists,
  };

  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
  } catch (err) {
    setBackupStatus('Warning: Could not auto-save to browser storage. Export JSON to back up.');
  }
}

function loadStateFromStorage() {
  let loaded = null;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw) loaded = JSON.parse(raw);
  } catch (err) {
    loaded = null;
  }

  if (loaded && Array.isArray(loaded.setlists) && loaded.setlists.length > 0) {
    setlists = loaded.setlists.map((sl) => ({
      id: typeof sl.id === 'string' && sl.id ? sl.id : generateId('set'),
      name: String(sl.name || 'Untitled Setlist').trim() || 'Untitled Setlist',
      songs: Array.isArray(sl.songs) ? sl.songs.map(sanitizeSong) : [],
    }));
    activeSetlistId = setlists.some((s) => s.id === loaded.activeSetlistId)
      ? loaded.activeSetlistId
      : setlists[0].id;
    activeSongId = loaded.activeSongId || null;

    if (loaded.preferences) {
      if (loaded.preferences.theme) setTheme(loaded.preferences.theme, false);
      if (Number.isFinite(loaded.preferences.btOffsetMs)) {
        setVisualOffsetMs(loaded.preferences.btOffsetMs, false);
      }
      keepAliveEnabled = Boolean(loaded.preferences.btKeepAlive);
      btKeepAliveToggleEl.checked = keepAliveEnabled;
      if (typeof loaded.preferences.sheetCsvUrl === 'string') {
        sheetCsvUrl = loaded.preferences.sheetCsvUrl.trim();
      }
      if (typeof loaded.preferences.sheetSyncPin === 'string') {
        sheetSyncPin = loaded.preferences.sheetSyncPin.trim();
      }
      if (loaded.preferences.sound) setSound(loaded.preferences.sound, false);
      if (Number.isFinite(loaded.preferences.volumePct)) {
        setMasterVolumePct(loaded.preferences.volumePct, false);
      }
      if (typeof loaded.preferences.muted === 'boolean') {
        setMuted(loaded.preferences.muted, false);
      }
      if (typeof loaded.preferences.bigFlash === 'boolean') {
        setBigFlash(loaded.preferences.bigFlash, false);
      }
    }
  } else {
    setlists = createDefaultSetlists();
    activeSetlistId = setlists[0].id;
    activeSongId = null;
  }
}

function setBackupStatus(message) {
  backupStatusEl.textContent = message;
}

function loadSongIntoMetronome(song) {
  if (!song) return;
  activeSongId = song.id;

  setBpm(song.bpm);
  setMeter(song.meter);
  beatStates = [...song.beatStates];
  for (let i = 0; i < beatsPerBar; i += 1) {
    updateBeatPadUI(i);
  }
  setSubdivision(song.subdivision);

  renderNowPlaying();
  renderSongList();
  saveStateToStorage();
}

function renderNowPlaying() {
  const setlist = getActiveSetlist();
  if (!setlist || !activeSongId) {
    nowPlayingBarEl.hidden = true;
    updateActiveSongBtn.hidden = true;
    return;
  }

  const idx = setlist.songs.findIndex((s) => s.id === activeSongId);
  if (idx === -1) {
    activeSongId = null;
    nowPlayingBarEl.hidden = true;
    updateActiveSongBtn.hidden = true;
    return;
  }

  const song = setlist.songs[idx];
  nowPlayingBarEl.hidden = false;
  updateActiveSongBtn.hidden = false;
  nowPlayingTitleEl.textContent = song.title;
  nowPlayingIndexEl.textContent = `${idx + 1} / ${setlist.songs.length}`;

  if (song.notes) {
    nowPlayingNotesEl.textContent = song.notes;
    nowPlayingNotesEl.hidden = false;
  } else {
    nowPlayingNotesEl.textContent = '';
    nowPlayingNotesEl.hidden = true;
  }
}

function renderSetlistSelect() {
  setlistSelectEl.innerHTML = '';
  setlists.forEach((sl) => {
    const opt = document.createElement('option');
    opt.value = sl.id;
    opt.textContent = `${sl.name} (${sl.songs.length})`;
    if (sl.id === activeSetlistId) opt.selected = true;
    setlistSelectEl.appendChild(opt);
  });
}

function renderSongList() {
  const setlist = getActiveSetlist();
  songListEl.innerHTML = '';

  if (!setlist || setlist.songs.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'song-empty';
    empty.textContent = 'No songs in this setlist yet. Dial in a tempo and click "+ Save Current as Song".';
    songListEl.appendChild(empty);
    return;
  }

  setlist.songs.forEach((song, index) => {
    const li = document.createElement('li');
    li.className = 'song-item';
    if (song.id === activeSongId) li.classList.add('is-selected');

    const subdivText = song.subdivision === 'off' ? '' : ` • ${SUBDIV_LABELS[song.subdivision]}`;

    li.innerHTML = `
      <span class="song-num">${index + 1}</span>
      <div class="song-main">
        <div class="song-title"></div>
        <div class="song-meta">${song.bpm} BPM &bull; ${song.meter}${subdivText}</div>
        ${song.notes ? '<div class="song-notes-preview"></div>' : ''}
      </div>
      <div class="song-row-actions">
        <button type="button" class="row-icon-btn row-up" title="Move Up" aria-label="Move Up">&#8593;</button>
        <button type="button" class="row-icon-btn row-down" title="Move Down" aria-label="Move Down">&#8595;</button>
        <button type="button" class="row-icon-btn row-edit" title="Edit Song" aria-label="Edit Song">&#9998;</button>
        <button type="button" class="row-icon-btn row-delete" title="Delete Song" aria-label="Delete Song">&times;</button>
      </div>
    `;

    // Use textContent for user-entered strings to prevent HTML injection
    li.querySelector('.song-title').textContent = song.title;
    const notesEl = li.querySelector('.song-notes-preview');
    if (notesEl) notesEl.textContent = song.notes;

    li.addEventListener('click', (event) => {
      if (event.target.closest('.song-row-actions')) return;
      loadSongIntoMetronome(song);
    });

    li.querySelector('.row-up').addEventListener('click', () => moveSong(index, -1));
    li.querySelector('.row-down').addEventListener('click', () => moveSong(index, 1));
    li.querySelector('.row-edit').addEventListener('click', () => openSongForm(song));
    li.querySelector('.row-delete').addEventListener('click', () => deleteSong(song.id));

    songListEl.appendChild(li);
  });
}

function renderAllSetlistUI() {
  renderSetlistSelect();
  renderSongList();
  renderNowPlaying();
  const active = getActiveSetlist();
  if (mobileSetlistCountEl) {
    mobileSetlistCountEl.textContent = `(${active ? active.songs.length : 0})`;
  }
}

function moveSong(index, delta) {
  const setlist = getActiveSetlist();
  if (!setlist) return;
  const target = index + delta;
  if (target < 0 || target >= setlist.songs.length) return;

  const [moved] = setlist.songs.splice(index, 1);
  setlist.songs.splice(target, 0, moved);
  saveStateToStorage();
  renderAllSetlistUI();
}

function deleteSong(songId) {
  const setlist = getActiveSetlist();
  if (!setlist) return;
  setlist.songs = setlist.songs.filter((s) => s.id !== songId);
  if (activeSongId === songId) activeSongId = null;
  saveStateToStorage();
  renderAllSetlistUI();
}

function openSongForm(songToEdit = null) {
  editingSongId = songToEdit ? songToEdit.id : null;
  const subdivLabel = currentSubdivision === 'off' ? '' : ` • ${SUBDIV_LABELS[currentSubdivision]}`;

  if (songToEdit) {
    songFormHeadingEl.textContent = 'Edit Song';
    songFormSnapshotEl.textContent = `${songToEdit.bpm} BPM • ${songToEdit.meter}`;
    songTitleInputEl.value = songToEdit.title;
    songNotesInputEl.value = songToEdit.notes;
  } else {
    songFormHeadingEl.textContent = 'Save Current Settings';
    songFormSnapshotEl.textContent = `${bpm} BPM • ${currentMeter}${subdivLabel}`;
    songTitleInputEl.value = '';
    songNotesInputEl.value = '';
  }

  songFormEl.hidden = false;
  songTitleInputEl.focus();
}

function closeSongForm() {
  editingSongId = null;
  songFormEl.hidden = true;
  songFormEl.reset();
}

// Prev / Next Song Navigation
function stepActiveSong(delta) {
  const setlist = getActiveSetlist();
  if (!setlist || setlist.songs.length === 0) return;

  const currentIndex = setlist.songs.findIndex((s) => s.id === activeSongId);
  const nextIndex =
    currentIndex === -1
      ? 0
      : (currentIndex + delta + setlist.songs.length) % setlist.songs.length;

  loadSongIntoMetronome(setlist.songs[nextIndex]);
}

prevSongBtn.addEventListener('click', () => stepActiveSong(-1));
nextSongBtn.addEventListener('click', () => stepActiveSong(1));

setlistSelectEl.addEventListener('change', () => {
  activeSetlistId = setlistSelectEl.value;
  activeSongId = null;
  closeSongForm();
  saveStateToStorage();
  renderAllSetlistUI();
});

newSetlistBtn.addEventListener('click', () => {
  const name = window.prompt('New setlist name:', `Gig Setlist ${setlists.length + 1}`);
  if (!name || !name.trim()) return;

  const newList = { id: generateId('set'), name: name.trim().slice(0, 60), songs: [] };
  setlists.push(newList);
  activeSetlistId = newList.id;
  activeSongId = null;
  saveStateToStorage();
  renderAllSetlistUI();
});

renameSetlistBtn.addEventListener('click', () => {
  const setlist = getActiveSetlist();
  if (!setlist) return;
  const name = window.prompt('Rename setlist:', setlist.name);
  if (!name || !name.trim()) return;

  setlist.name = name.trim().slice(0, 60);
  saveStateToStorage();
  renderSetlistSelect();
});

deleteSetlistBtn.addEventListener('click', () => {
  const setlist = getActiveSetlist();
  if (!setlist) return;
  if (setlists.length <= 1) {
    setBackupStatus('Keep at least one setlist (you can rename or clear it).');
    return;
  }
  const confirmed = window.confirm(`Delete setlist "${setlist.name}" and its ${setlist.songs.length} song(s)?`);
  if (!confirmed) return;

  setlists = setlists.filter((s) => s.id !== setlist.id);
  activeSetlistId = setlists[0].id;
  activeSongId = null;
  saveStateToStorage();
  renderAllSetlistUI();
});

addSongBtn.addEventListener('click', () => openSongForm(null));

updateActiveSongBtn.addEventListener('click', () => {
  const setlist = getActiveSetlist();
  if (!setlist || !activeSongId) return;
  const song = setlist.songs.find((s) => s.id === activeSongId);
  if (!song) return;

  const oldSub = SUBDIV_LABELS[song.subdivision] || 'Quarter';
  const newSub = SUBDIV_LABELS[currentSubdivision] || 'Quarter';
  const confirmed = window.confirm(
    `Overwrite "${song.title}"?\n\n` +
      `Saved: ${song.bpm} BPM • ${song.meter} • ${oldSub}\n` +
      `New:   ${bpm} BPM • ${currentMeter} • ${newSub} (plus current accents)`
  );
  if (!confirmed) return;

  song.bpm = bpm;
  song.meter = currentMeter;
  song.subdivision = currentSubdivision;
  song.beatStates = [...beatStates];
  saveStateToStorage();
  renderAllSetlistUI();
  setBackupStatus(`Updated "${song.title}" locally.`);
  pushSongToGoogleSheet(setlist.name, song, song.title);
});

songFormCancelBtn.addEventListener('click', closeSongForm);

songFormEl.addEventListener('submit', (event) => {
  event.preventDefault();
  const setlist = getActiveSetlist();
  if (!setlist) return;

  const title = songTitleInputEl.value.trim();
  const notes = songNotesInputEl.value.trim();
  if (!title) return;

  let savedSong = null;
  let previousTitle = title;

  if (editingSongId) {
    const existing = setlist.songs.find((s) => s.id === editingSongId);
    if (existing) {
      previousTitle = existing.title;
      existing.title = title;
      existing.notes = notes;
      savedSong = existing;
    }
  } else {
    const newSong = sanitizeSong({
      id: generateId('song'),
      title,
      bpm,
      meter: currentMeter,
      subdivision: currentSubdivision,
      beatStates: [...beatStates],
      notes,
    });
    setlist.songs.push(newSong);
    activeSongId = newSong.id;
    savedSong = newSong;
  }

  closeSongForm();
  saveStateToStorage();
  renderAllSetlistUI();
  if (savedSong) {
    pushSongToGoogleSheet(setlist.name, savedSong, previousTitle);
  }
});

// --- JSON & CSV Export / Import ---

function downloadTextFile(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function todayStamp() {
  return new Date().toISOString().slice(0, 10);
}

function escapeCsvCell(value) {
  const str = String(value ?? '');
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function parseCsvRows(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(cell);
      if (row.some((c) => c.trim() !== '')) rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  row.push(cell);
  if (row.some((c) => c.trim() !== '')) rows.push(row);
  return rows;
}

exportJsonBtn.addEventListener('click', () => {
  const backup = {
    app: 'Stage Metronome',
    version: 1,
    exportedAt: new Date().toISOString(),
    setlists,
  };
  const filename = `stage-metronome-backup-${todayStamp()}.json`;
  downloadTextFile(filename, JSON.stringify(backup, null, 2), 'application/json');
  setBackupStatus(`Exported all ${setlists.length} setlist(s) to ${filename}`);
});

exportCsvBtn.addEventListener('click', () => {
  const setlist = getActiveSetlist();
  if (!setlist) return;

  const header = ['setlist', 'title', 'bpm', 'meter', 'subdivision', 'accents', 'notes'];
  const lines = [header.join(',')];

  setlist.songs.forEach((song) => {
    lines.push(
      [
        setlist.name,
        song.title,
        song.bpm,
        song.meter,
        song.subdivision,
        song.beatStates.join('|'),
        song.notes,
      ]
        .map(escapeCsvCell)
        .join(',')
    );
  });

  const safeName = setlist.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'setlist';
  const filename = `${safeName}-${todayStamp()}.csv`;
  downloadTextFile(filename, lines.join('\n'), 'text/csv;charset=utf-8');
  setBackupStatus(`Exported "${setlist.name}" (${setlist.songs.length} songs) to ${filename}`);
});

importFileBtn.addEventListener('click', () => {
  importFileInputEl.value = '';
  importFileInputEl.click();
});

importFileInputEl.addEventListener('change', (event) => {
  const file = event.target.files[0];
  if (!file) return;

  const reader = new FileReader();
  reader.onload = () => {
    const content = String(reader.result || '');
    const lowerName = file.name.toLowerCase();

    try {
      if (lowerName.endsWith('.json') || content.trim().startsWith('{') || content.trim().startsWith('[')) {
        importJsonBackup(content);
      } else {
        const { totalSongs, listCount } = importCsvBackup(content, file.name, false);
        setBackupStatus(`Imported ${totalSongs} song(s) into ${listCount} setlist(s).`);
      }
    } catch (err) {
      setBackupStatus(`Import failed: ${err.message}`);
    }
  };
  reader.readAsText(file);
});

function importJsonBackup(text) {
  const data = JSON.parse(text);
  const incomingLists = Array.isArray(data) ? data : data.setlists;
  if (!Array.isArray(incomingLists) || incomingLists.length === 0) {
    throw new Error('No setlists found in JSON file.');
  }

  let addedSongs = 0;
  incomingLists.forEach((rawList) => {
    const songs = Array.isArray(rawList.songs) ? rawList.songs.map((s) => sanitizeSong({ ...s, id: generateId('song') })) : [];
    addedSongs += songs.length;
    setlists.push({
      id: generateId('set'),
      name: String(rawList.name || 'Imported Setlist').trim() || 'Imported Setlist',
      songs,
    });
  });

  activeSetlistId = setlists[setlists.length - 1].id;
  activeSongId = null;
  saveStateToStorage();
  renderAllSetlistUI();
  setBackupStatus(`Imported ${incomingLists.length} setlist(s) (${addedSongs} songs).`);
}

function importCsvBackup(text, filename, replaceMatchingSetlists = false) {
  const rows = parseCsvRows(text);
  if (rows.length < 2) {
    throw new Error('CSV needs a header row and at least one song.');
  }

  const headers = rows[0].map((h) => h.trim().toLowerCase());
  const col = (name) => headers.indexOf(name);
  const titleIdx = col('title');
  const bpmIdx = col('bpm');
  if (titleIdx === -1 || bpmIdx === -1) {
    throw new Error('CSV must include "title" and "bpm" columns.');
  }

  const setlistIdx = col('setlist');
  const meterIdx = col('meter');
  const subdivIdx = col('subdivision');
  const accentsIdx = col('accents');
  const notesIdx = col('notes');

  const fallbackName = filename.replace(/\.csv$/i, '') || 'Imported CSV';
  const grouped = new Map();

  for (let i = 1; i < rows.length; i += 1) {
    const r = rows[i];
    const listName = (setlistIdx !== -1 && r[setlistIdx] ? r[setlistIdx].trim() : '') || fallbackName;
    if (!grouped.has(listName)) grouped.set(listName, []);

    const rawAccents = accentsIdx !== -1 && r[accentsIdx]
      ? r[accentsIdx].split('|').map((s) => s.trim().toLowerCase())
      : null;

    grouped.get(listName).push(
      sanitizeSong({
        title: r[titleIdx],
        bpm: r[bpmIdx],
        meter: meterIdx !== -1 ? r[meterIdx]?.trim() : '4/4',
        subdivision: subdivIdx !== -1 ? r[subdivIdx]?.trim().toLowerCase() : 'off',
        beatStates: rawAccents,
        notes: notesIdx !== -1 ? r[notesIdx] : '',
      })
    );
  }

  let totalSongs = 0;
  let lastTouchedId = activeSetlistId;

  grouped.forEach((songs, name) => {
    totalSongs += songs.length;
    const existing = replaceMatchingSetlists
      ? setlists.find((s) => s.name.toLowerCase() === name.toLowerCase())
      : null;

    if (existing) {
      existing.songs = songs;
      lastTouchedId = existing.id;
    } else {
      const created = { id: generateId('set'), name, songs };
      setlists.push(created);
      lastTouchedId = created.id;
    }
  });

  activeSetlistId = lastTouchedId;
  activeSongId = null;
  saveStateToStorage();
  renderAllSetlistUI();
  return { totalSongs, listCount: grouped.size };
}

// --- Google Sheet Live Sync (2-Way Apps Script JSON or Read-Only Published CSV) ---

function isAppsScriptUrl(url) {
  return typeof url === 'string' && url.includes('script.google.com');
}

function updateSheetSyncUI() {
  const hasUrl = Boolean(sheetCsvUrl);
  sheetSyncBtn.hidden = !hasUrl;
  sheetUrlToggleBtn.textContent = hasUrl ? 'Edit URL' : 'Set URL';
  if (hasUrl) {
    sheetUrlInputEl.value = sheetCsvUrl;
    sheetPinInputEl.value = sheetSyncPin;
    sheetSyncBtn.textContent = isAppsScriptUrl(sheetCsvUrl)
      ? '\u21BB Sync Google Sheet (2-Way)'
      : '\u21BB Sync from Google Sheet';
  }
}

function applySyncedSongRows(rows, fallbackSetlistName) {
  const activeSetlist = getActiveSetlist();
  const activeSongObj = activeSetlist && activeSetlist.songs.find((s) => s.id === activeSongId);
  const previousActiveTitle = activeSongObj ? activeSongObj.title.toLowerCase() : null;

  const grouped = new Map();
  rows.forEach((raw) => {
    const listName = String(raw.setlist || '').trim() || fallbackSetlistName;
    if (!grouped.has(listName)) grouped.set(listName, []);
    const rawAccents = typeof raw.accents === 'string' && raw.accents.trim()
      ? raw.accents.split('|').map((s) => s.trim().toLowerCase())
      : Array.isArray(raw.beatStates)
      ? raw.beatStates
      : null;

    grouped.get(listName).push(
      sanitizeSong({
        title: raw.title,
        bpm: raw.bpm,
        meter: raw.meter || '4/4',
        subdivision: raw.subdivision || 'off',
        beatStates: rawAccents,
        notes: raw.notes || '',
      })
    );
  });

  let totalSongs = 0;
  let lastTouchedId = activeSetlistId;

  grouped.forEach((songs, name) => {
    totalSongs += songs.length;
    const existing = setlists.find((s) => s.name.toLowerCase() === name.toLowerCase());
    if (existing) {
      existing.songs = songs;
      lastTouchedId = existing.id;
    } else {
      const created = { id: generateId('set'), name, songs };
      setlists.push(created);
      lastTouchedId = created.id;
    }
  });

  activeSetlistId = lastTouchedId;
  const refreshedList = getActiveSetlist();
  const matchedSong =
    previousActiveTitle && refreshedList
      ? refreshedList.songs.find((s) => s.title.toLowerCase() === previousActiveTitle)
      : null;
  activeSongId = matchedSong ? matchedSong.id : null;

  saveStateToStorage();
  renderAllSetlistUI();
  return { totalSongs, listCount: grouped.size };
}

async function pushSongToGoogleSheet(setlistName, song, matchTitle) {
  if (!isAppsScriptUrl(sheetCsvUrl)) return;

  try {
    const response = await fetch(sheetCsvUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({
        pin: sheetSyncPin,
        action: 'upsert_song',
        setlist: setlistName,
        matchTitle: matchTitle || song.title,
        song: {
          title: song.title,
          bpm: song.bpm,
          meter: song.meter,
          subdivision: song.subdivision,
          beatStates: song.beatStates,
          notes: song.notes,
        },
      }),
    });

    const data = await response.json();
    if (!data || !data.ok) {
      throw new Error((data && data.error) || 'Sheet write rejected.');
    }
    setBackupStatus(`Saved & synced "${song.title}" to Google Sheet!`);
  } catch (err) {
    setBackupStatus(`Saved locally (Sheet sync offline/failed: ${err.message})`);
  }
}

async function syncFromGoogleSheet() {
  if (!sheetCsvUrl) {
    setBackupStatus('Paste your Apps Script Web App URL (or Published CSV URL) first.');
    return;
  }

  if (sheetCsvUrl.includes('/edit') && !sheetCsvUrl.includes('output=csv')) {
    setBackupStatus('Paste your Apps Script /exec URL or File → Share → Publish to web → CSV link.');
    return;
  }

  sheetSyncBtn.disabled = true;
  sheetSaveSyncBtn.disabled = true;
  setBackupStatus('Syncing from Google Sheet...');

  try {
    const sep = sheetCsvUrl.includes('?') ? '&' : '?';

    if (isAppsScriptUrl(sheetCsvUrl)) {
      const pinParam = sheetSyncPin ? `pin=${encodeURIComponent(sheetSyncPin)}&` : '';
      const response = await fetch(`${sheetCsvUrl}${sep}${pinParam}_t=${Date.now()}`, {
        cache: 'no-store',
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} — verify Apps Script Web App deployment.`);
      }
      const data = await response.json();
      if (!data || !data.ok) {
        throw new Error((data && data.error) || 'Invalid response from Apps Script.');
      }
      const { totalSongs, listCount } = applySyncedSongRows(data.rows || [], 'Google Sheet Setlist');
      const timeStr = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
      setBackupStatus(`2-Way synced ${totalSongs} song(s) across ${listCount} setlist(s) at ${timeStr}.`);
    } else {
      const response = await fetch(`${sheetCsvUrl}${sep}_t=${Date.now()}`, { cache: 'no-store' });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} — check that the sheet is published as CSV.`);
      }

      const csvText = await response.text();
      if (csvText.trim().startsWith('<!DOCTYPE') || csvText.trim().startsWith('<html')) {
        throw new Error('Link returned a webpage instead of CSV. Pick "Comma-separated values (.csv)" when publishing.');
      }

      const { totalSongs, listCount } = importCsvBackup(csvText, 'Google Sheet Setlist', true);
      const timeStr = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
      setBackupStatus(`Synced ${totalSongs} song(s) across ${listCount} setlist(s) at ${timeStr}.`);
    }

    sheetUrlRowEl.hidden = true;
    updateSheetSyncUI();
  } catch (err) {
    setBackupStatus(`Sync failed: ${err.message}`);
  } finally {
    sheetSyncBtn.disabled = false;
    sheetSaveSyncBtn.disabled = false;
  }
}

sheetUrlToggleBtn.addEventListener('click', () => {
  sheetUrlRowEl.hidden = !sheetUrlRowEl.hidden;
  if (!sheetUrlRowEl.hidden) {
    sheetUrlInputEl.value = sheetCsvUrl;
    sheetPinInputEl.value = sheetSyncPin;
    sheetUrlInputEl.focus();
  }
});

sheetSaveSyncBtn.addEventListener('click', () => {
  const cleaned = sheetUrlInputEl.value.trim();
  sheetSyncPin = sheetPinInputEl.value.trim();
  if (!cleaned) {
    sheetCsvUrl = '';
    saveStateToStorage();
    updateSheetSyncUI();
    sheetUrlRowEl.hidden = true;
    setBackupStatus('Cleared Google Sheet URL.');
    return;
  }
  sheetCsvUrl = cleaned;
  saveStateToStorage();
  updateSheetSyncUI();
  syncFromGoogleSheet();
});

sheetSyncBtn.addEventListener('click', syncFromGoogleSheet);

// --- Startup Initialization ---
loadStateFromStorage();
updateSheetSyncUI();
renderBeatPads();
updateSliderFill();
setVisualOffsetMs(Math.round(visualOffsetSec * 1000), false);
volumeSliderEl.style.setProperty('--vol-slider-pct', `${Math.round(masterVolume * 100)}%`);
updateMuteUI();
updateRhythmSummary();

// If a song was active before reload, restore its BPM, meter, accents, and subdivision
const initialSetlist = getActiveSetlist();
const initialSong = initialSetlist && initialSetlist.songs.find((s) => s.id === activeSongId);
if (initialSong) {
  loadSongIntoMetronome(initialSong);
} else {
  renderAllSetlistUI();
}

// Register offline Service Worker when served over HTTPS or localhost (skipped on file://)
if ('serviceWorker' in navigator && window.location.protocol !== 'file:') {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {
      // Safely ignore if offline registration is unavailable
    });
  });
}
