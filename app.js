(() => {
  'use strict';

  // =========================================================================
  // IndexedDB Storage for Audio Files & Show State
  // =========================================================================
  const DB_NAME = 'StageCueDB';
  const DB_VERSION = 1;
  const AUDIO_STORE = 'audioFiles';
  const STATE_KEY = 'stagecue_show_state_v1';

  function openDB() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(AUDIO_STORE)) {
          db.createObjectStore(AUDIO_STORE, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function dbPutAudioLocal(record) {
    return openDB().then((db) => new Promise((resolve, reject) => {
      const tx = db.transaction(AUDIO_STORE, 'readwrite');
      tx.objectStore(AUDIO_STORE).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    }));
  }

  async function uploadAudioToServer(record) {
    try {
      await fetch(`/api/audio/${encodeURIComponent(record.id)}`, {
        method: 'PUT',
        headers: {
          'Content-Type': record.mime || 'application/octet-stream',
          'X-Audio-Name': encodeURIComponent(record.name || record.id),
        },
        body: record.arrayBuffer,
      });
    } catch (e) {
      console.warn('Could not upload audio to server:', e);
    }
  }

  async function dbPutAudio(record) {
    await dbPutAudioLocal(record);
    await uploadAudioToServer(record);
  }

  async function dbGetAudio(id) {
    const db = await openDB();
    const localRec = await new Promise((resolve, reject) => {
      const tx = db.transaction(AUDIO_STORE, 'readonly');
      const req = tx.objectStore(AUDIO_STORE).get(id);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
    if (localRec && localRec.arrayBuffer) {
      return localRec;
    }

    // Fallback 1: fetch shared audio from LAN server (/api/audio)
    try {
      const res = await fetch(`/api/audio/${encodeURIComponent(id)}`);
      const ct = res.headers.get('Content-Type') || '';
      if (res.ok && !ct.includes('text/html')) {
        const arrayBuffer = await res.arrayBuffer();
        const rawName = res.headers.get('X-Audio-Name');
        const rec = {
          id,
          name: rawName ? decodeURIComponent(rawName) : id,
          mime: ct || 'application/octet-stream',
          arrayBuffer,
        };
        await dbPutAudioLocal(rec);
        return rec;
      }
    } catch (e) {
      console.warn('Could not fetch audio from /api/audio:', e);
    }

    // Fallback 2: fetch static bundled audio from show_data/audio/ (for Netlify / GitHub Pages / Cloudflare)
    try {
      const res = await fetch(`show_data/audio/${encodeURIComponent(id)}`);
      const ct = res.headers.get('Content-Type') || '';
      if (res.ok && !ct.includes('text/html')) {
        const arrayBuffer = await res.arrayBuffer();
        let meta = {};
        try {
          const mRes = await fetch(`show_data/audio/${encodeURIComponent(id)}.json`);
          if (mRes.ok) meta = await mRes.json();
        } catch (_) {}
        const rec = {
          id,
          name: meta.name || id,
          mime: meta.mime || ct || 'audio/mpeg',
          arrayBuffer,
        };
        await dbPutAudioLocal(rec);
        return rec;
      }
    } catch (e) {
      console.warn('Could not fetch static audio from show_data:', e);
    }

    return null;
  }

  async function dbGetAllAudioLocal() {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(AUDIO_STORE, 'readonly');
      const req = tx.objectStore(AUDIO_STORE).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }

  async function dbClearAudio() {
    const db = await openDB();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(AUDIO_STORE, 'readwrite');
      tx.objectStore(AUDIO_STORE).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    try {
      await fetch('/api/audio', { method: 'DELETE' });
    } catch (_) {}
  }

  // =========================================================================
  // Web Audio Engine
  // =========================================================================
  let audioCtx = null;
  let masterGain = null;
  let analyser = null;
  let bgmGain = null;

  const bufferCache = new Map(); // audioId -> AudioBuffer
  const rawCache = new Map();    // audioId -> { id, name, mime, arrayBuffer }

  function ensureAudioContext() {
    if (!audioCtx) {
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      audioCtx = new AudioContextClass();

      masterGain = audioCtx.createGain();
      masterGain.gain.value = state.masterVolume / 100;

      bgmGain = audioCtx.createGain();
      bgmGain.gain.value = state.bgm.volume / 100;
      bgmGain.connect(masterGain);

      analyser = audioCtx.createAnalyser();
      analyser.fftSize = 256;

      masterGain.connect(analyser);
      analyser.connect(audioCtx.destination);
    }
    if (audioCtx.state === 'suspended') {
      audioCtx.resume();
    }
    return audioCtx;
  }

  async function decodeAudioRecord(record) {
    if (bufferCache.has(record.id)) return bufferCache.get(record.id);
    const ctx = ensureAudioContext();
    const copy = record.arrayBuffer.slice(0);
    const decoded = await ctx.decodeAudioData(copy);
    bufferCache.set(record.id, decoded);
    rawCache.set(record.id, record);
    return decoded;
  }

  async function getAudioBuffer(audioId) {
    if (!audioId) return null;
    if (bufferCache.has(audioId)) return bufferCache.get(audioId);
    let record = rawCache.get(audioId);
    if (!record) {
      record = await dbGetAudio(audioId);
    }
    if (!record) return null;
    return decodeAudioRecord(record);
  }

  async function ingestFile(file) {
    const arrayBuffer = await file.arrayBuffer();
    const id = 'aud_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
    const record = {
      id,
      name: file.name,
      mime: file.type || 'audio/mpeg',
      arrayBuffer
    };
    rawCache.set(id, record);
    await dbPutAudio(record);
    // Decode if audioCtx already active, otherwise decode lazily on play or preload
    if (audioCtx) {
      try {
        await decodeAudioRecord(record);
      } catch (e) {
        console.warn('Decode warning:', e);
      }
    }
    return { id, name: file.name, duration: bufferCache.get(id)?.duration || 0 };
  }

  // =========================================================================
  // Application State
  // =========================================================================
  const state = {
    showTitle: 'ชื่อเรื่องละครเวที (Untitled Show)',
    masterVolume: 100,
    showLocked: false,
    standbyIndex: 0,
    selectedCueId: null,
    cues: [],
    bgm: {
      tracks: [], // [{ audioId, name, duration }]
      currentIndex: 0,
      volume: 60,
      loop: true,
      shuffle: false,
      autoDuck: true
    },
    soundboard: Array.from({ length: 9 }, (_, i) => ({
      slot: i + 1,
      audioId: null,
      name: '',
      volume: 100
    })),
    scenes: [],
    sceneFadeEnable: true,
    sceneFade: 1.5,
    sceneLoop: true
  };

  // Runtime Playback Maps
  const activeCues = new Map(); // cueId -> PlaybackInstance
  const activePads = new Map(); // slot -> PlaybackInstance
  const followTimers = new Map(); // cueId -> timeoutId
  const preSignalTimers = new Map(); // cueId -> timeoutId
  const stageChannel = ('BroadcastChannel' in window) ? new BroadcastChannel('stagecue_stage_channel') : null;
  let stageBlackout = false;
  let activeSceneId = null;
  let bgmInstance = null;       // PlaybackInstance for BGM
  let bgmManualDuck = false;
  let globalPaused = false;

  // Show Timer Runtime
  let showTimerRunning = false;
  let showTimerAccumMs = 0;
  let showTimerStartPerf = 0;

  // =========================================================================
  // DOM Elements
  // =========================================================================
  const el = {
    showTitleInput: document.getElementById('showTitleInput'),
    goBtn: document.getElementById('goBtn'),
    pauseAllBtn: document.getElementById('pauseAllBtn'),
    fadeAllBtn: document.getElementById('fadeAllBtn'),
    panicBtn: document.getElementById('panicBtn'),
    masterVolSlider: document.getElementById('masterVolSlider'),
    masterVolText: document.getElementById('masterVolText'),
    masterMeterFill: document.getElementById('masterMeterFill'),
    themeSelect: document.getElementById('themeSelect'),
    showModeBtn: document.getElementById('showModeBtn'),
    exportBtn: document.getElementById('exportBtn'),
    importInput: document.getElementById('importInput'),
    openStageBtn: document.getElementById('openStageBtn'),
    stageBlackoutBtn: document.getElementById('stageBlackoutBtn'),
    syncOfflineBtn: document.getElementById('syncOfflineBtn'),
    wallClockText: document.getElementById('wallClockText'),
    showTimerText: document.getElementById('showTimerText'),
    timerToggleBtn: document.getElementById('timerToggleBtn'),
    timerResetBtn: document.getElementById('timerResetBtn'),

    bgmDropZone: document.getElementById('bgmDropZone'),
    bgmFileInput: document.getElementById('bgmFileInput'),
    bgmTrackName: document.getElementById('bgmTrackName'),
    bgmTimeText: document.getElementById('bgmTimeText'),
    bgmPlayBtn: document.getElementById('bgmPlayBtn'),
    bgmNextBtn: document.getElementById('bgmNextBtn'),
    bgmStopBtn: document.getElementById('bgmStopBtn'),
    bgmDuckBtn: document.getElementById('bgmDuckBtn'),
    bgmPlaylistToggleBtn: document.getElementById('bgmPlaylistToggleBtn'),
    bgmCountText: document.getElementById('bgmCountText'),
    bgmAutoDuck: document.getElementById('bgmAutoDuck'),
    bgmShuffle: document.getElementById('bgmShuffle'),
    bgmLoop: document.getElementById('bgmLoop'),
    bgmVolSlider: document.getElementById('bgmVolSlider'),
    bgmVolText: document.getElementById('bgmVolText'),
    bgmPlaylistDrawer: document.getElementById('bgmPlaylistDrawer'),
    bgmPlaylistItems: document.getElementById('bgmPlaylistItems'),
    bgmClearListBtn: document.getElementById('bgmClearListBtn'),

    activeCountBadge: document.getElementById('activeCountBadge'),
    addAudioInput: document.getElementById('addAudioInput'),
    clearAllBtn: document.getElementById('clearAllBtn'),
    nowPlayingBar: document.getElementById('nowPlayingBar'),
    nowPlayingChips: document.getElementById('nowPlayingChips'),
    cueDropZone: document.getElementById('cueDropZone'),
    cueListBody: document.getElementById('cueListBody'),
    emptyCueState: document.getElementById('emptyCueState'),
    saveStatusText: document.getElementById('saveStatusText'),

    inspectorCueNum: document.getElementById('inspectorCueNum'),
    inspectorEmpty: document.getElementById('inspectorEmpty'),
    inspectorForm: document.getElementById('inspectorForm'),
    inspNumber: document.getElementById('inspNumber'),
    inspColor: document.getElementById('inspColor'),
    inspName: document.getElementById('inspName'),
    inspNotes: document.getElementById('inspNotes'),
    inspVol: document.getElementById('inspVol'),
    inspVolVal: document.getElementById('inspVolVal'),
    inspPan: document.getElementById('inspPan'),
    inspPanVal: document.getElementById('inspPanVal'),
    inspFadeIn: document.getElementById('inspFadeIn'),
    inspFadeOut: document.getElementById('inspFadeOut'),
    inspLoop: document.getElementById('inspLoop'),
    inspStopOthers: document.getElementById('inspStopOthers'),
    inspAutoFadeOut: document.getElementById('inspAutoFadeOut'),
    inspPreSignal: document.getElementById('inspPreSignal'),
    inspVisualName: document.getElementById('inspVisualName'),
    inspVisualInput: document.getElementById('inspVisualInput'),
    inspClearVisualBtn: document.getElementById('inspClearVisualBtn'),
    inspVisualFadeEnable: document.getElementById('inspVisualFadeEnable'),
    inspVisualFadeWrap: document.getElementById('inspVisualFadeWrap'),
    inspVisualFade: document.getElementById('inspVisualFade'),
    inspVisualLoop: document.getElementById('inspVisualLoop'),
    inspVisualBlackout: document.getElementById('inspVisualBlackout'),
    inspVisualHoldFinale: document.getElementById('inspVisualHoldFinale'),
    inspStartTime: document.getElementById('inspStartTime'),
    inspEndTime: document.getElementById('inspEndTime'),
    inspStartSlider: document.getElementById('inspStartSlider'),
    inspEndSlider: document.getElementById('inspEndSlider'),
    inspTrimSummary: document.getElementById('inspTrimSummary'),
    inspAutoFollow: document.getElementById('inspAutoFollow'),
    inspPostWait: document.getElementById('inspPostWait'),
    inspPostWaitWrap: document.getElementById('inspPostWaitWrap'),
    inspAudioInput: document.getElementById('inspAudioInput'),
    inspTestBtn: document.getElementById('inspTestBtn'),
    inspDuplicateBtn: document.getElementById('inspDuplicateBtn'),
    inspDeleteBtn: document.getElementById('inspDeleteBtn'),

    soundboardGrid: document.getElementById('soundboardGrid'),
    padFileInput: document.getElementById('padFileInput'),
    tabInspectorBtn: document.getElementById('tabInspectorBtn'),
    tabSoundboardBtn: document.getElementById('tabSoundboardBtn'),
    tabScenesBtn: document.getElementById('tabScenesBtn'),
    inspectorCard: document.getElementById('inspectorCard'),
    soundboardCard: document.getElementById('soundboardCard'),
    scenesCard: document.getElementById('scenesCard'),
    sceneActiveBadge: document.getElementById('sceneActiveBadge'),
    addSceneInput: document.getElementById('addSceneInput'),
    sceneGlobalFadeEnable: document.getElementById('sceneGlobalFadeEnable'),
    sceneGlobalFadeWrap: document.getElementById('sceneGlobalFadeWrap'),
    sceneGlobalFade: document.getElementById('sceneGlobalFade'),
    sceneGlobalLoop: document.getElementById('sceneGlobalLoop'),
    sceneDropZone: document.getElementById('sceneDropZone'),
    emptySceneState: document.getElementById('emptySceneState'),
    bgmOpeningSceneSelect: document.getElementById('bgmOpeningSceneSelect'),
    bgmReturnSceneCheck: document.getElementById('bgmReturnSceneCheck'),
    toastContainer: document.getElementById('toastContainer'),
    pinModal: document.getElementById('pinModal'),
    pinInput: document.getElementById('pinInput'),
    pinCancelBtn: document.getElementById('pinCancelBtn'),
    pinConfirmBtn: document.getElementById('pinConfirmBtn')
  };

  // =========================================================================
  // Helpers
  // =========================================================================
  function showToast(message, type = 'info') {
    if (!el.toastContainer) return;
    const toast = document.createElement('div');
    toast.className = `toast ${type}`;
    toast.textContent = message;
    el.toastContainer.appendChild(toast);
    setTimeout(() => {
      toast.style.opacity = '0';
      toast.style.transition = 'opacity 0.2s ease';
      setTimeout(() => toast.remove(), 220);
    }, 3200);
  }

  function formatTime(sec) {
    if (!Number.isFinite(sec) || sec < 0) sec = 0;
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  function stripExt(filename) {
    return filename.replace(/\.[^/.]+$/, '');
  }

  let serverSaveTimer = null;
  function pushStateToServer() {
    fetch('/api/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(state),
    }).catch((e) => console.warn('Could not sync state to server:', e));
  }

  function saveState() {
    try {
      localStorage.setItem(STATE_KEY, JSON.stringify(state));
      el.saveStatusText.textContent = 'บันทึกอัตโนมัติแล้ว';
    } catch (e) {
      console.warn('Could not save state:', e);
    }
    clearTimeout(serverSaveTimer);
    serverSaveTimer = setTimeout(pushStateToServer, 300);
  }

  function nextCueNumber() {
    return `Q${state.cues.length + 1}`;
  }

  // =========================================================================
  // Audio Playback Core
  // =========================================================================
  function createPlayback(buffer, options) {
    const ctx = ensureAudioContext();
    const {
      volume = 1,
      pan = 0,
      fadeIn = 0,
      fadeOut = 0,
      autoFadeOut = false,
      startSec = 0,
      endSec = 0,
      loop = false,
      offset = 0,
      destinationNode = masterGain,
      onEnded = null
    } = options;

    const safeStart = Math.max(0, Math.min(startSec, Math.max(0, buffer.duration - 0.05)));
    const effectiveEnd = (endSec > safeStart && endSec <= buffer.duration) ? endSec : buffer.duration;
    const segmentDuration = Math.max(0.05, effectiveEnd - safeStart);

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.loop = loop;
    if (loop) {
      source.loopStart = safeStart;
      source.loopEnd = effectiveEnd;
    }

    const gainNode = ctx.createGain();
    const pannerNode = ctx.createStereoPanner();
    pannerNode.pan.value = pan;

    source.connect(gainNode);
    gainNode.connect(pannerNode);
    pannerNode.connect(destinationNode);

    const now = ctx.currentTime;
    if (fadeIn > 0) {
      gainNode.gain.setValueAtTime(0.0001, now);
      gainNode.gain.linearRampToValueAtTime(Math.max(0.0001, volume), now + fadeIn);
    } else {
      gainNode.gain.setValueAtTime(volume, now);
    }

    const safeOffset = loop ? (offset % segmentDuration) : Math.min(offset, Math.max(0, segmentDuration - 0.01));
    const remainingDur = Math.max(0.01, segmentDuration - safeOffset);
    if (autoFadeOut && !loop && fadeOut > 0 && remainingDur > 0.05) {
      const fadeLen = Math.min(fadeOut, remainingDur);
      const fadeStart = now + remainingDur - fadeLen;
      if (fadeStart > now + fadeIn) {
        gainNode.gain.setValueAtTime(Math.max(0.0001, volume), fadeStart);
      }
      gainNode.gain.linearRampToValueAtTime(0.0001, now + remainingDur);
    }

    if (loop) {
      source.start(now, safeStart + safeOffset);
    } else {
      source.start(now, safeStart + safeOffset, remainingDur);
    }

    const instance = {
      source,
      gainNode,
      pannerNode,
      buffer,
      duration: segmentDuration,
      startedAt: now - safeOffset,
      pausedAt: 0,
      isPaused: false,
      isFadingOut: false,
      loop,
      volume,
      pan,
      stoppedManually: false
    };

    source.onended = () => {
      if (!instance.stoppedManually && !instance.isPaused && onEnded) {
        onEnded(instance);
      }
    };

    return instance;
  }

  function stopPlayback(instance, fadeDuration = 0.08) {
    if (!instance || !audioCtx) return;
    instance.stoppedManually = true;
    const now = audioCtx.currentTime;
    try {
      instance.gainNode.gain.cancelScheduledValues(now);
      const current = instance.gainNode.gain.value;
      instance.gainNode.gain.setValueAtTime(Math.max(0.0001, current), now);
      instance.gainNode.gain.linearRampToValueAtTime(0.0001, now + fadeDuration);
      instance.source.stop(now + fadeDuration + 0.02);
    } catch (_) {
      try { instance.source.stop(); } catch (__) {}
    }
  }

  // =========================================================================
  // BGM Underscore Playlist, Crossfade & Ducking
  // =========================================================================
  function getCurrentBgmTrack() {
    if (!state.bgm.tracks?.length) return null;
    const idx = Math.max(0, Math.min(state.bgm.currentIndex || 0, state.bgm.tracks.length - 1));
    return state.bgm.tracks[idx] || null;
  }

  function updateBgmGain(rampSec = 0.5) {
    if (!bgmGain || !audioCtx) return;
    const base = state.bgm.volume / 100;
    const shouldDuck = bgmManualDuck || (state.bgm.autoDuck && activeCues.size > 0);
    const target = shouldDuck ? base * 0.22 : base;
    const now = audioCtx.currentTime;
    bgmGain.gain.cancelScheduledValues(now);
    bgmGain.gain.setValueAtTime(bgmGain.gain.value, now);
    bgmGain.gain.linearRampToValueAtTime(target, now + rampSec);

    el.bgmDuckBtn.classList.toggle('ducked', shouldDuck);
  }

  async function startBgmTrackAt(index, fadeInSec = 1.0, offset = 0) {
    if (!state.bgm.tracks.length) return;
    state.bgm.currentIndex = ((index % state.bgm.tracks.length) + state.bgm.tracks.length) % state.bgm.tracks.length;
    const track = state.bgm.tracks[state.bgm.currentIndex];
    if (!track) return;

    const buffer = await getAudioBuffer(track.audioId);
    if (!buffer) return;
    track.duration = buffer.duration;

    const singleTrackLoop = state.bgm.loop && state.bgm.tracks.length === 1;

    bgmInstance = createPlayback(buffer, {
      volume: 1,
      fadeIn: fadeInSec,
      loop: singleTrackLoop,
      offset,
      destinationNode: bgmGain,
      onEnded: () => {
        bgmInstance = null;
        if (state.bgm.tracks.length > 1) {
          const nextIdx = pickNextBgmIndex();
          if (nextIdx !== null) {
            startBgmTrackAt(nextIdx, 0.8, 0);
            return;
          }
        }
        el.bgmPlayBtn.textContent = '▶ เล่นคลอ';
        el.bgmTimeText.textContent = `00:00 / ${formatTime(track.duration)}`;
      }
    });
    updateBgmGain(0.2);
    el.bgmPlayBtn.textContent = '⏸ พักคลอ';
    renderBgmDeck();
  }

  function pickNextBgmIndex() {
    const len = state.bgm.tracks.length;
    if (len === 0) return null;
    if (len === 1) return state.bgm.loop ? 0 : null;
    if (state.bgm.shuffle) {
      let next = Math.floor(Math.random() * len);
      if (next === state.bgm.currentIndex) next = (next + 1) % len;
      return next;
    }
    const next = state.bgm.currentIndex + 1;
    if (next >= len) return state.bgm.loop ? 0 : null;
    return next;
  }

  async function playBgm() {
    const track = getCurrentBgmTrack();
    if (!track) return;

    if (bgmInstance && !bgmInstance.isPaused) {
      const elapsed = audioCtx.currentTime - bgmInstance.startedAt;
      bgmInstance.pausedAt = elapsed % bgmInstance.duration;
      bgmInstance.isPaused = true;
      stopPlayback(bgmInstance, 0.15);
      el.bgmPlayBtn.textContent = '▶ เล่นต่อ';
      return;
    }

    const offset = bgmInstance?.isPaused ? bgmInstance.pausedAt : 0;
    if (state.bgm.openingSceneId && offset === 0) {
      playScene(state.bgm.openingSceneId);
    }
    await startBgmTrackAt(state.bgm.currentIndex, offset === 0 ? 1.0 : 0.25, offset);
  }

  async function switchBgmTrack(index) {
    if (index < 0 || index >= state.bgm.tracks.length) return;
    if (bgmInstance) {
      stopPlayback(bgmInstance, 1.2);
      bgmInstance = null;
    }
    await startBgmTrackAt(index, 1.2, 0);
    saveState();
  }

  async function nextBgmTrack() {
    const nextIdx = pickNextBgmIndex();
    if (nextIdx === null) return;
    await switchBgmTrack(nextIdx);
  }

  function stopBgm(fadeSec = 0.8) {
    if (!bgmInstance) return;
    stopPlayback(bgmInstance, fadeSec);
    bgmInstance = null;
    const track = getCurrentBgmTrack();
    el.bgmPlayBtn.textContent = '▶ เล่นคลอ';
    el.bgmTimeText.textContent = `00:00 / ${formatTime(track?.duration || 0)}`;
  }

  function renderBgmDeck() {
    const tracks = state.bgm.tracks || [];
    const track = getCurrentBgmTrack();
    const hasTrack = Boolean(track);

    el.bgmTrackName.textContent = hasTrack
      ? `${tracks.length > 1 ? `[${state.bgm.currentIndex + 1}/${tracks.length}] ` : ''}${track.name}`
      : 'ยังไม่ได้เลือกเพลงคลอ (ลากไฟล์มาวางได้หลายเพลง)';
    el.bgmCountText.textContent = String(tracks.length);
    el.bgmPlayBtn.disabled = !hasTrack;
    el.bgmNextBtn.disabled = tracks.length < 2;
    el.bgmStopBtn.disabled = !hasTrack;
    el.bgmDuckBtn.disabled = !hasTrack;
    el.bgmVolSlider.value = state.bgm.volume;
    el.bgmVolText.textContent = `${state.bgm.volume}%`;
    el.bgmLoop.checked = state.bgm.loop;
    el.bgmShuffle.checked = Boolean(state.bgm.shuffle);
    el.bgmAutoDuck.checked = state.bgm.autoDuck;
    if (!bgmInstance) {
      el.bgmTimeText.textContent = `00:00 / ${formatTime(track?.duration || 0)}`;
    }
    renderBgmPlaylist();
  }

  function renderBgmPlaylist() {
    el.bgmPlaylistItems.innerHTML = '';
    const tracks = state.bgm.tracks || [];
    if (tracks.length === 0) {
      el.bgmPlaylistItems.innerHTML = '<span class="badge-muted">ยังไม่มีเพลงในเพลย์ลิสต์</span>';
      return;
    }
    tracks.forEach((t, idx) => {
      const item = document.createElement('div');
      item.className = `bgm-track-item ${idx === state.bgm.currentIndex ? 'active' : ''}`;
      item.innerHTML = `
        <span>${idx + 1}. ${t.name}</span>
        <button class="bgm-track-remove edit-only" title="ลบออกจากเพลย์ลิสต์">✕</button>
      `;
      item.addEventListener('click', (e) => {
        if (e.target.closest('.bgm-track-remove')) {
          if (state.showLocked) return;
          if (idx === state.bgm.currentIndex && bgmInstance) stopBgm(0.2);
          state.bgm.tracks.splice(idx, 1);
          if (state.bgm.currentIndex >= state.bgm.tracks.length) {
            state.bgm.currentIndex = Math.max(0, state.bgm.tracks.length - 1);
          }
          saveState();
          renderBgmDeck();
          return;
        }
        switchBgmTrack(idx);
      });
      el.bgmPlaylistItems.appendChild(item);
    });
  }

  // =========================================================================
  // Cue Playback & Transport
  // =========================================================================
  function clearFollowTimer(cueId) {
    if (followTimers.has(cueId)) {
      clearTimeout(followTimers.get(cueId));
      followTimers.delete(cueId);
    }
    if (preSignalTimers.has(cueId)) {
      clearTimeout(preSignalTimers.get(cueId));
      preSignalTimers.delete(cueId);
    }
  }

  function clearAllFollowTimers() {
    for (const timerId of followTimers.values()) clearTimeout(timerId);
    followTimers.clear();
    for (const timerId of preSignalTimers.values()) clearTimeout(timerId);
    preSignalTimers.clear();
  }

  function playPreSignal(type) {
    const ctx = ensureAudioContext();
    const now = ctx.currentTime;

    const tone = (freq, startOffset, dur, wave = 'sine', peak = 0.28) => {
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = wave;
      osc.frequency.setValueAtTime(freq, now + startOffset);
      g.gain.setValueAtTime(0.0001, now + startOffset);
      g.gain.linearRampToValueAtTime(peak, now + startOffset + 0.015);
      g.gain.exponentialRampToValueAtTime(0.0001, now + startOffset + dur);
      osc.connect(g);
      g.connect(masterGain);
      osc.start(now + startOffset);
      osc.stop(now + startOffset + dur + 0.02);
    };

    if (type === 'chime') {
      tone(880, 0, 0.55, 'sine', 0.25);
      tone(1318.5, 0.04, 0.55, 'sine', 0.16);
      return 650;
    }
    if (type === 'count4') {
      for (let i = 0; i < 4; i++) {
        tone(i === 0 ? 1050 : 760, i * 0.48, 0.09, 'triangle', i === 0 ? 0.35 : 0.24);
      }
      return 1920;
    }
    if (type === 'beep2') {
      tone(920, 0, 0.16, 'sine', 0.26);
      tone(920, 0.34, 0.16, 'sine', 0.26);
      return 720;
    }
    if (type === 'wait2') {
      return 2000;
    }
    return 0;
  }

  function triggerFollowNext(cueId) {
    const idx = state.cues.findIndex(c => c.id === cueId);
    if (idx === -1 || idx + 1 >= state.cues.length) return;
    const nextCue = state.cues[idx + 1];
    state.standbyIndex = idx + 2 < state.cues.length ? idx + 2 : idx + 1;
    state.selectedCueId = state.cues[state.standbyIndex].id;
    playCue(nextCue.id);
    renderInspector();
  }

  function updateBlackoutBtn() {
    if (!el.stageBlackoutBtn) return;
    el.stageBlackoutBtn.classList.toggle('active-lock', stageBlackout);
    el.stageBlackoutBtn.textContent = stageBlackout ? '💡 เปิดจอเวที' : '⬛ Blackout';
  }

  function maybeReturnToBgmScene(endedCue) {
    if (!state.bgm?.returnSceneOnCueEnd || !state.bgm?.openingSceneId) return;
    if (!endedCue || (!endedCue.visualId && !endedCue.visualBlackout)) return;
    if (endedCue.visualHoldFinale) return;
    // Check if any other currently playing cue still owns a visual
    for (const otherId of activeCues.keys()) {
      const otherCue = state.cues.find(c => c.id === otherId);
      if (otherCue && (otherCue.visualId || otherCue.visualBlackout)) return;
    }
    playScene(state.bgm.openingSceneId);
  }

  function sendStageMessage(msg) {
    const payload = { ...msg, _ts: Date.now() };
    try { localStorage.setItem('stagecue_last_stage_msg', JSON.stringify(payload)); } catch (_) {}
    if (stageChannel) stageChannel.postMessage(payload);
  }

  function triggerCueVisual(cue) {
    if (!cue) return;
    const fadeSec = (cue.visualFadeEnable === false) ? 0 : Number(cue.visualFade ?? 1.5);
    if (cue.visualBlackout) {
      stageBlackout = true;
      updateBlackoutBtn();
      sendStageMessage({ type: 'BLACKOUT', active: true, fadeSec });
    } else if (cue.visualId) {
      stageBlackout = false;
      updateBlackoutBtn();
      sendStageMessage({
        type: 'SHOW_MEDIA',
        mediaId: cue.visualId,
        fadeSec,
        fit: 'cover',
        loopVideo: cue.visualHoldFinale ? false : (cue.visualLoop ?? true)
      });
    }
  }

  async function playCue(cueId, skipPreSignal = false) {
    const cue = state.cues.find(c => c.id === cueId);
    if (!cue) return;
    const hasVisual = Boolean(cue.visualId || cue.visualBlackout);
    if (!cue.audioId && !hasVisual) {
      showToast(`คิว ${cue.number} (${cue.name}) ยังไม่มีไฟล์เสียงหรือฉาก — ลากไฟล์มาวางได้เลย`, 'warn');
      return;
    }

    clearFollowTimer(cue.id);

    if (!skipPreSignal && cue.preSignal && cue.preSignal !== 'none') {
      const delayMs = playPreSignal(cue.preSignal);
      if (delayMs > 0) {
        showToast(`🔔 สัญญาณก่อนเริ่มคิว ${cue.number}...`, 'info');
        const tId = setTimeout(() => {
          preSignalTimers.delete(cue.id);
          playCue(cue.id, true);
        }, delayMs);
        preSignalTimers.set(cue.id, tId);
        return;
      }
    }

    // Trigger stage backdrop if attached
    if (hasVisual) {
      triggerCueVisual(cue);
    }

    // Visual-only cue (no audio)
    if (!cue.audioId) {
      showToast(cue.visualBlackout ? `⬛ Blackout จอเวที (${cue.number})` : `🖼️ แสดงฉาก ${cue.number}`, 'info');
      if (cue.autoFollow === 'with_next') {
        triggerFollowNext(cue.id);
      } else if (cue.autoFollow === 'after_delay') {
        const waitMs = Math.max(0, (Number(cue.postWait) || 0) * 1000);
        const tId = setTimeout(() => {
          followTimers.delete(cue.id);
          triggerFollowNext(cue.id);
        }, waitMs);
        followTimers.set(cue.id, tId);
      }
      return;
    }

    const buffer = await getAudioBuffer(cue.audioId);
    if (!buffer) {
      showToast(`ไม่พบไฟล์เสียงของคิว ${cue.number} (${cue.name})`, 'warn');
      return;
    }

    if (!cue.duration) {
      cue.duration = buffer.duration;
    }

    // If cue is already playing, restart it cleanly
    if (activeCues.has(cue.id)) {
      stopPlayback(activeCues.get(cue.id), 0.05);
      activeCues.delete(cue.id);
    }

    // Stop Others if configured
    if (cue.stopOthers) {
      for (const [otherId, inst] of activeCues.entries()) {
        clearFollowTimer(otherId);
        const otherCue = state.cues.find(c => c.id === otherId);
        const fadeOut = otherCue ? otherCue.fadeOut : 1.0;
        stopPlayback(inst, Math.max(0.1, fadeOut));
        activeCues.delete(otherId);
      }
    }

    const inst = createPlayback(buffer, {
      volume: cue.volume / 100,
      pan: cue.pan / 100,
      fadeIn: cue.fadeIn,
      fadeOut: cue.fadeOut,
      autoFadeOut: Boolean(cue.autoFadeOut),
      startSec: Number(cue.startTime) || 0,
      endSec: Number(cue.endTime) || 0,
      loop: cue.loop,
      destinationNode: masterGain,
      onEnded: () => {
        activeCues.delete(cue.id);
        updateBgmGain(0.8);
        renderCueList();
        renderNowPlaying();
        maybeReturnToBgmScene(cue);
        if (cue.autoFollow === 'after_end') {
          triggerFollowNext(cue.id);
        }
      }
    });

    activeCues.set(cue.id, inst);
    updateBgmGain(0.5);
    renderCueList();
    renderNowPlaying();

    // Auto-Follow: with_next or after_delay
    if (cue.autoFollow === 'with_next') {
      triggerFollowNext(cue.id);
    } else if (cue.autoFollow === 'after_delay') {
      const waitMs = Math.max(0, (Number(cue.postWait) || 0) * 1000);
      const tId = setTimeout(() => {
        followTimers.delete(cue.id);
        triggerFollowNext(cue.id);
      }, waitMs);
      followTimers.set(cue.id, tId);
    }
  }

  function stopCue(cueId, useFade = true) {
    clearFollowTimer(cueId);
    const inst = activeCues.get(cueId);
    if (!inst) return;
    const cue = state.cues.find(c => c.id === cueId);
    const fadeSec = useFade ? Math.max(0.08, cue?.fadeOut ?? 1.0) : 0.08;
    stopPlayback(inst, fadeSec);
    activeCues.delete(cueId);
    updateBgmGain(0.8);
    renderCueList();
    renderNowPlaying();
    maybeReturnToBgmScene(cue);
  }

  function triggerGo() {
    if (state.cues.length === 0) return;
    const idx = Math.max(0, Math.min(state.standbyIndex, state.cues.length - 1));
    const cue = state.cues[idx];
    if (!cue) return;

    playCue(cue.id);

    // Advance standby to next cue
    if (idx + 1 < state.cues.length) {
      state.standbyIndex = idx + 1;
      state.selectedCueId = state.cues[state.standbyIndex].id;
    }
    saveState();
    renderCueList();
    renderInspector();
  }

  function togglePauseAll() {
    if (!audioCtx) return;
    if (!globalPaused) {
      // Pause all active cues
      for (const [cueId, inst] of activeCues.entries()) {
        if (!inst.isPaused) {
          const elapsed = audioCtx.currentTime - inst.startedAt;
          inst.pausedAt = inst.loop ? (elapsed % inst.duration) : Math.min(elapsed, inst.duration);
          inst.isPaused = true;
          stopPlayback(inst, 0.08);
        }
      }
      globalPaused = true;
      el.pauseAllBtn.innerHTML = '<span>▶ Resume</span><span class="kbd">P</span>';
    } else {
      // Resume paused cues
      for (const [cueId, inst] of activeCues.entries()) {
        if (inst.isPaused) {
          const cue = state.cues.find(c => c.id === cueId);
          if (!cue) continue;
          const resumed = createPlayback(inst.buffer, {
            volume: cue.volume / 100,
            pan: cue.pan / 100,
            fadeIn: 0.15,
            fadeOut: cue.fadeOut,
            autoFadeOut: Boolean(cue.autoFadeOut),
            startSec: Number(cue.startTime) || 0,
            endSec: Number(cue.endTime) || 0,
            loop: cue.loop,
            offset: inst.pausedAt,
            destinationNode: masterGain,
            onEnded: () => {
              activeCues.delete(cue.id);
              updateBgmGain(0.8);
              renderCueList();
              renderNowPlaying();
            }
          });
          activeCues.set(cueId, resumed);
        }
      }
      globalPaused = false;
      el.pauseAllBtn.innerHTML = '<span>⏸ Pause</span><span class="kbd">P</span>';
    }
    renderCueList();
    renderNowPlaying();
  }

  function fadeAllCues() {
    clearAllFollowTimers();
    for (const [cueId, inst] of activeCues.entries()) {
      const cue = state.cues.find(c => c.id === cueId);
      const fadeSec = Math.max(0.5, cue?.fadeOut ?? 1.8);
      stopPlayback(inst, fadeSec);
      activeCues.delete(cueId);
    }
    globalPaused = false;
    el.pauseAllBtn.innerHTML = '<span>⏸ Pause</span><span class="kbd">P</span>';
    updateBgmGain(0.8);
    renderCueList();
    renderNowPlaying();
  }

  function panicStopAll() {
    clearAllFollowTimers();
    for (const [, inst] of activeCues.entries()) {
      stopPlayback(inst, 0.08);
    }
    activeCues.clear();

    for (const [, inst] of activePads.entries()) {
      stopPlayback(inst, 0.08);
    }
    activePads.clear();

    if (bgmInstance) {
      stopBgm(0.1);
    }

    globalPaused = false;
    el.pauseAllBtn.innerHTML = '<span>⏸ Pause</span><span class="kbd">P</span>';
    renderCueList();
    renderNowPlaying();
    renderSoundboard();
  }

  // =========================================================================
  // Soundboard (Pads 1-9)
  // =========================================================================
  async function triggerPad(slot) {
    const pad = state.soundboard.find(p => p.slot === slot);
    if (!pad || !pad.audioId) return;

    if (activePads.has(slot)) {
      stopPlayback(activePads.get(slot), 0.1);
      activePads.delete(slot);
      renderSoundboard();
      return;
    }

    const buffer = await getAudioBuffer(pad.audioId);
    if (!buffer) return;

    const inst = createPlayback(buffer, {
      volume: (pad.volume ?? 100) / 100,
      fadeIn: 0.02,
      loop: false,
      destinationNode: masterGain,
      onEnded: () => {
        activePads.delete(slot);
        renderSoundboard();
      }
    });
    activePads.set(slot, inst);
    renderSoundboard();
  }

  let pendingPadSlot = null;

  function renderSoundboard() {
    el.soundboardGrid.innerHTML = '';
    for (const pad of state.soundboard) {
      const isPlaying = activePads.has(pad.slot);
      const div = document.createElement('div');
      div.className = `sb-pad ${isPlaying ? 'playing' : ''}`;
      div.dataset.slot = pad.slot;

      if (pad.audioId) {
        div.innerHTML = `
          <div class="sb-pad-top">
            <span class="sb-key">${pad.slot}</span>
            <button class="sb-pad-clear edit-only" title="ล้างช่องนี้">✕</button>
          </div>
          <div class="sb-pad-name" title="${pad.name}">${pad.name}</div>
        `;
        div.addEventListener('click', (e) => {
          if (e.target.closest('.sb-pad-clear')) {
            if (state.showLocked) return;
            if (activePads.has(pad.slot)) {
              stopPlayback(activePads.get(pad.slot), 0.05);
              activePads.delete(pad.slot);
            }
            pad.audioId = null;
            pad.name = '';
            saveState();
            renderSoundboard();
            return;
          }
          triggerPad(pad.slot);
        });
      } else {
        div.innerHTML = `
          <div class="sb-pad-top">
            <span class="sb-key">${pad.slot}</span>
            <span>+</span>
          </div>
          <div class="sb-pad-empty">ว่าง</div>
        `;
        div.addEventListener('click', () => {
          if (state.showLocked) return;
          pendingPadSlot = pad.slot;
          el.padFileInput.click();
        });
      }

      // Drag & Drop onto pad
      div.addEventListener('dragover', (e) => {
        e.preventDefault();
        div.style.borderColor = '#3b82f6';
      });
      div.addEventListener('dragleave', () => {
        div.style.borderColor = '';
      });
      div.addEventListener('drop', async (e) => {
        e.preventDefault();
        div.style.borderColor = '';
        if (state.showLocked) return;
        const file = e.dataTransfer?.files?.[0];
        if (!file || !file.type.startsWith('audio/')) return;
        const info = await ingestFile(file);
        pad.audioId = info.id;
        pad.name = stripExt(info.name);
        saveState();
        renderSoundboard();
      });

      el.soundboardGrid.appendChild(div);
    }
  }

  // =========================================================================
  // Cue List Rendering & Management
  // =========================================================================
  function renderNowPlaying() {
    const count = activeCues.size;
    el.activeCountBadge.textContent = `${count} กำลังเล่น`;
    el.activeCountBadge.classList.toggle('playing', count > 0);

    if (count === 0) {
      el.nowPlayingBar.classList.add('hidden');
      el.nowPlayingChips.innerHTML = '';
      return;
    }

    el.nowPlayingBar.classList.remove('hidden');
    el.nowPlayingChips.innerHTML = '';
    for (const [cueId] of activeCues.entries()) {
      const cue = state.cues.find(c => c.id === cueId);
      if (!cue) continue;
      const chip = document.createElement('div');
      chip.className = 'np-chip';
      chip.innerHTML = `
        <span><strong>${cue.number}</strong> ${cue.name}</span>
        <button title="Fade Out คิวนี้">✕</button>
      `;
      chip.querySelector('button').addEventListener('click', () => stopCue(cue.id, true));
      el.nowPlayingChips.appendChild(chip);
    }
  }

  function renderCueList() {
    el.cueListBody.innerHTML = '';
    el.emptyCueState.classList.toggle('hidden', state.cues.length > 0);

    state.cues.forEach((cue, index) => {
      const isStandby = index === state.standbyIndex;
      const inst = activeCues.get(cue.id);
      const isPlaying = Boolean(inst);
      const isSelected = cue.id === state.selectedCueId;

      const tr = document.createElement('tr');
      tr.className = 'cue-row';
      if (isPlaying) tr.classList.add('playing');
      else if (isStandby) tr.classList.add('standby');
      if (isSelected) tr.classList.add('selected');
      tr.dataset.cueId = cue.id;

      const statusIcon = isPlaying
        ? (inst.isPaused ? '⏸' : '▶')
        : (isStandby ? '🟡' : '•');

      const st = Number(cue.startTime) || 0;
      const en = Number(cue.endTime) || 0;
      const effDur = (en > st && cue.duration > 0) ? Math.min(en, cue.duration) - st : Math.max(0, (cue.duration || 0) - st);
      const isTrimmed = st > 0 || (en > st && cue.duration > 0 && en < cue.duration);

      const badges = [];
      if (!cue.audioId && !cue.visualId && !cue.visualBlackout) badges.push('⏳ รอใส่ไฟล์เสียง');
      if (cue.visualBlackout) badges.push('⬛ Blackout');
      else if (cue.visualId) badges.push(`🖼️ ${cue.visualName || 'ฉากหลัง'}`);
      if (cue.visualHoldFinale) badges.push('🏁 ฉากจบ');
      if (isTrimmed) badges.push(`✂️ ${formatTime(st)}–${formatTime(en || cue.duration)}`);
      if (cue.loop) badges.push('Loop');
      if (cue.stopOthers) badges.push('Stop Others');
      if (cue.autoFadeOut) badges.push('Auto Fade Out');
      if (cue.preSignal === 'chime') badges.push('🔔 ติ๊งนำ');
      else if (cue.preSignal === 'count4') badges.push('🥁 นับ 1-2-3-4');
      else if (cue.preSignal === 'beep2') badges.push('📢 บี๊บนำ');
      else if (cue.preSignal === 'wait2') badges.push('⏳ รอ 2s');
      if (cue.autoFollow === 'after_end') badges.push('Auto: จบแล้วต่อ');
      else if (cue.autoFollow === 'with_next') badges.push('Auto: เล่นพร้อมกัน');
      else if (cue.autoFollow === 'after_delay') badges.push(`Auto: +${cue.postWait || 0}s`);

      tr.innerHTML = `
        <td class="cue-num">
          <span class="color-dot tag-${cue.color || 'none'}"></span>${cue.number}
        </td>
        <td>
          <div class="cue-title">${cue.name}</div>
          ${badges.length ? `<div class="cue-badges">${badges.map(b => `<span class="cue-badge">${b}</span>`).join('')}</div>` : ''}
          ${cue.notes ? `<div class="cue-notes">${cue.notes}</div>` : ''}
        </td>
        <td class="time-cell">
          <span class="cue-time-text">${formatTime(effDur)}</span>
          <div class="progress-bar"><div class="progress-fill"></div></div>
        </td>
        <td>${cue.volume}%</td>
        <td style="font-family:var(--mono);font-size:11.5px;">${cue.fadeIn}s / ${cue.fadeOut}s</td>
        <td>
          <div class="row-actions">
            ${isPlaying
              ? `<button class="row-btn fade-btn" data-act="fade" title="Fade Out คิวนี้ (${cue.fadeOut}s)">↘ Fade</button>
                 <button class="row-btn stop-btn" data-act="stop" title="หยุดทันที">⏹</button>`
              : `<button class="row-btn play-btn" data-act="play" title="เล่นคิวนี้">▶ เล่น</button>`
            }
            <div class="row-move-group edit-only">
              <button class="icon-btn" data-act="up" title="เลื่อนขึ้น">▲</button>
              <button class="icon-btn" data-act="down" title="เลื่อนลง">▼</button>
            </div>
          </div>
        </td>
      `;

      tr.addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-act]');
        if (btn) {
          e.stopPropagation();
          const act = btn.dataset.act;
          if (act === 'play') playCue(cue.id);
          else if (act === 'fade') stopCue(cue.id, true);
          else if (act === 'stop') stopCue(cue.id, false);
          else if (act === 'up' && !state.showLocked && index > 0) {
            [state.cues[index - 1], state.cues[index]] = [state.cues[index], state.cues[index - 1]];
            state.standbyIndex = index - 1;
            saveState();
            renderCueList();
          } else if (act === 'down' && !state.showLocked && index < state.cues.length - 1) {
            [state.cues[index + 1], state.cues[index]] = [state.cues[index], state.cues[index + 1]];
            state.standbyIndex = index + 1;
            saveState();
            renderCueList();
          }
          return;
        }

        state.standbyIndex = index;
        state.selectedCueId = cue.id;
        renderCueList();
        renderInspector();
      });

      tr.addEventListener('dblclick', () => {
        playCue(cue.id);
      });

      tr.addEventListener('dragover', (e) => {
        if (state.showLocked) return;
        e.preventDefault();
        e.stopPropagation();
        tr.style.outline = '1px dashed #3b82f6';
      });
      tr.addEventListener('dragleave', () => {
        tr.style.outline = '';
      });
      tr.addEventListener('drop', async (e) => {
        tr.style.outline = '';
        if (state.showLocked) return;
        const file = e.dataTransfer?.files?.[0];
        if (!file || (!file.type.startsWith('audio/') && !/\.(mp3|wav|ogg|m4a|flac|aac)$/i.test(file.name))) return;
        e.preventDefault();
        e.stopPropagation();
        await attachAudioToCue(cue.id, file);
      });

      el.cueListBody.appendChild(tr);
    });
  }

  // =========================================================================
  // Cue Inspector
  // =========================================================================
  function renderInspector() {
    const cue = state.cues.find(c => c.id === state.selectedCueId);
    if (!cue) {
      el.inspectorCueNum.textContent = 'ไม่ได้เลือก';
      el.inspectorEmpty.classList.remove('hidden');
      el.inspectorForm.classList.add('hidden');
      return;
    }

    el.inspectorCueNum.textContent = cue.number;
    el.inspectorEmpty.classList.add('hidden');
    el.inspectorForm.classList.remove('hidden');

    el.inspNumber.value = cue.number;
    el.inspColor.value = cue.color || 'none';
    el.inspName.value = cue.name;
    el.inspNotes.value = cue.notes || '';
    el.inspVol.value = cue.volume;
    el.inspVolVal.textContent = `${cue.volume}%`;
    el.inspPan.value = cue.pan;
    el.inspPanVal.textContent = cue.pan === 0 ? 'C' : (cue.pan < 0 ? `L${Math.abs(cue.pan)}` : `R${cue.pan}`);
    el.inspFadeIn.value = cue.fadeIn;
    el.inspFadeOut.value = cue.fadeOut;
    el.inspLoop.checked = cue.loop;
    el.inspStopOthers.checked = cue.stopOthers;
    el.inspAutoFadeOut.checked = Boolean(cue.autoFadeOut);
    el.inspPreSignal.value = cue.preSignal || 'none';
    el.inspVisualName.textContent = cue.visualName || (cue.visualId ? 'มีไฟล์ฉาก' : 'ไม่มี');
    el.inspVisualName.title = cue.visualName || '';
    const vFadeOn = cue.visualFadeEnable !== false;
    if (el.inspVisualFadeEnable) el.inspVisualFadeEnable.checked = vFadeOn;
    if (el.inspVisualFadeWrap) el.inspVisualFadeWrap.style.opacity = vFadeOn ? '1' : '0.4';
    el.inspVisualFade.value = cue.visualFade ?? 1.5;
    el.inspVisualLoop.checked = cue.visualLoop ?? true;
    el.inspVisualBlackout.checked = Boolean(cue.visualBlackout);
    if (el.inspVisualHoldFinale) el.inspVisualHoldFinale.checked = Boolean(cue.visualHoldFinale);
    el.inspAutoFollow.value = cue.autoFollow || 'none';
    el.inspPostWait.value = cue.postWait ?? 2;
    el.inspPostWaitWrap.style.opacity = el.inspAutoFollow.value === 'after_delay' ? '1' : '0.45';

    const maxDur = Math.max(1, Math.round((cue.duration || 0) * 10) / 10);
    const st = Number(cue.startTime) || 0;
    const en = Number(cue.endTime) || 0;
    el.inspStartTime.value = st;
    el.inspEndTime.value = en;
    el.inspStartSlider.max = maxDur;
    el.inspEndSlider.max = maxDur;
    el.inspStartSlider.value = Math.min(st, maxDur);
    el.inspEndSlider.value = en > 0 ? Math.min(en, maxDur) : maxDur;
    const effEnd = (en > st && cue.duration > 0) ? Math.min(en, cue.duration) : (cue.duration || 0);
    el.inspTrimSummary.textContent = cue.duration > 0
      ? `${formatTime(st)} → ${formatTime(effEnd)} (${formatTime(Math.max(0, effEnd - st))})`
      : 'ยังไม่มีไฟล์เสียง';
  }

  async function attachAudioToCue(cueId, file) {
    ensureAudioContext();
    const cue = state.cues.find(c => c.id === cueId);
    if (!cue) return;
    const info = await ingestFile(file);
    const buffer = await getAudioBuffer(info.id);
    cue.audioId = info.id;
    cue.duration = buffer ? buffer.duration : 0;
    saveState();
    renderCueList();
    renderInspector();
  }

  function bindInspectorInputs() {
    const updateCue = (updater) => {
      if (state.showLocked) return;
      const cue = state.cues.find(c => c.id === state.selectedCueId);
      if (!cue) return;
      updater(cue);
      saveState();
      renderCueList();
    };

    el.inspNumber.addEventListener('input', () => updateCue(c => {
      c.number = el.inspNumber.value;
      el.inspectorCueNum.textContent = c.number;
    }));
    el.inspColor.addEventListener('change', () => updateCue(c => { c.color = el.inspColor.value; }));
    el.inspName.addEventListener('input', () => updateCue(c => { c.name = el.inspName.value; }));
    el.inspNotes.addEventListener('input', () => updateCue(c => { c.notes = el.inspNotes.value; }));
    el.inspVol.addEventListener('input', () => updateCue(c => {
      c.volume = Number(el.inspVol.value);
      el.inspVolVal.textContent = `${c.volume}%`;
      const inst = activeCues.get(c.id);
      if (inst && audioCtx) {
        inst.gainNode.gain.setTargetAtTime(c.volume / 100, audioCtx.currentTime, 0.03);
      }
    }));
    el.inspPan.addEventListener('input', () => updateCue(c => {
      c.pan = Number(el.inspPan.value);
      el.inspPanVal.textContent = c.pan === 0 ? 'C' : (c.pan < 0 ? `L${Math.abs(c.pan)}` : `R${c.pan}`);
      const inst = activeCues.get(c.id);
      if (inst && audioCtx) {
        inst.pannerNode.pan.setTargetAtTime(c.pan / 100, audioCtx.currentTime, 0.03);
      }
    }));
    el.inspFadeIn.addEventListener('change', () => updateCue(c => { c.fadeIn = Math.max(0, Number(el.inspFadeIn.value) || 0); }));
    el.inspFadeOut.addEventListener('change', () => updateCue(c => { c.fadeOut = Math.max(0, Number(el.inspFadeOut.value) || 0); }));
    el.inspLoop.addEventListener('change', () => updateCue(c => { c.loop = el.inspLoop.checked; }));
    el.inspStopOthers.addEventListener('change', () => updateCue(c => { c.stopOthers = el.inspStopOthers.checked; }));
    el.inspAutoFadeOut.addEventListener('change', () => updateCue(c => { c.autoFadeOut = el.inspAutoFadeOut.checked; }));
    el.inspPreSignal.addEventListener('change', () => updateCue(c => { c.preSignal = el.inspPreSignal.value; }));

    el.inspVisualInput.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file || state.showLocked) return;
      const cue = state.cues.find(c => c.id === state.selectedCueId);
      if (!cue) return;
      const info = await ingestFile(file);
      cue.visualId = info.id;
      cue.visualName = info.name;
      cue.visualBlackout = false;
      saveState();
      renderCueList();
      renderInspector();
      refreshOfflineSyncStatus();
      showToast(`🖼️ แนบฉาก "${info.name}" ให้คิว ${cue.number} แล้ว`, 'success');
      e.target.value = '';
    });

    el.inspClearVisualBtn.addEventListener('click', () => updateCue(c => {
      c.visualId = null;
      c.visualName = '';
      c.visualBlackout = false;
      renderInspector();
      refreshOfflineSyncStatus();
    }));

    if (el.inspVisualFadeEnable) {
      el.inspVisualFadeEnable.addEventListener('change', () => updateCue(c => {
        c.visualFadeEnable = el.inspVisualFadeEnable.checked;
        if (el.inspVisualFadeWrap) el.inspVisualFadeWrap.style.opacity = c.visualFadeEnable ? '1' : '0.4';
      }));
    }
    el.inspVisualFade.addEventListener('change', () => updateCue(c => {
      c.visualFade = Math.max(0, Number(el.inspVisualFade.value) || 0);
    }));
    el.inspVisualLoop.addEventListener('change', () => updateCue(c => {
      c.visualLoop = el.inspVisualLoop.checked;
    }));
    el.inspVisualBlackout.addEventListener('change', () => updateCue(c => {
      c.visualBlackout = el.inspVisualBlackout.checked;
    }));
    if (el.inspVisualHoldFinale) {
      el.inspVisualHoldFinale.addEventListener('change', () => updateCue(c => {
        c.visualHoldFinale = el.inspVisualHoldFinale.checked;
        if (c.visualHoldFinale) {
          c.visualLoop = false;
          if (el.inspVisualLoop) el.inspVisualLoop.checked = false;
        }
      }));
    }
    el.inspAutoFollow.addEventListener('change', () => updateCue(c => {
      c.autoFollow = el.inspAutoFollow.value;
      el.inspPostWaitWrap.style.opacity = c.autoFollow === 'after_delay' ? '1' : '0.45';
    }));
    el.inspPostWait.addEventListener('change', () => updateCue(c => {
      c.postWait = Math.max(0, Number(el.inspPostWait.value) || 0);
    }));

    const syncTrimDisplay = (c) => {
      const st = Number(c.startTime) || 0;
      const en = Number(c.endTime) || 0;
      const effEnd = (en > st && c.duration > 0) ? Math.min(en, c.duration) : (c.duration || 0);
      el.inspTrimSummary.textContent = c.duration > 0
        ? `${formatTime(st)} → ${formatTime(effEnd)} (${formatTime(Math.max(0, effEnd - st))})`
        : 'ยังไม่มีไฟล์เสียง';
    };

    el.inspStartTime.addEventListener('input', () => updateCue(c => {
      c.startTime = Math.max(0, Number(el.inspStartTime.value) || 0);
      el.inspStartSlider.value = c.startTime;
      syncTrimDisplay(c);
    }));
    el.inspEndTime.addEventListener('input', () => updateCue(c => {
      c.endTime = Math.max(0, Number(el.inspEndTime.value) || 0);
      el.inspEndSlider.value = c.endTime > 0 ? c.endTime : (c.duration || 100);
      syncTrimDisplay(c);
    }));
    el.inspStartSlider.addEventListener('input', () => updateCue(c => {
      c.startTime = Number(el.inspStartSlider.value) || 0;
      el.inspStartTime.value = c.startTime;
      syncTrimDisplay(c);
    }));
    el.inspEndSlider.addEventListener('input', () => updateCue(c => {
      const val = Number(el.inspEndSlider.value) || 0;
      c.endTime = (c.duration > 0 && Math.abs(val - c.duration) < 0.6) ? 0 : val;
      el.inspEndTime.value = c.endTime;
      syncTrimDisplay(c);
    }));

    el.inspAudioInput.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (file && state.selectedCueId && !state.showLocked) {
        await attachAudioToCue(state.selectedCueId, file);
      }
      e.target.value = '';
    });

    el.inspTestBtn.addEventListener('click', () => {
      if (state.selectedCueId) playCue(state.selectedCueId);
    });

    el.inspDuplicateBtn.addEventListener('click', () => {
      if (state.showLocked) return;
      const idx = state.cues.findIndex(c => c.id === state.selectedCueId);
      if (idx === -1) return;
      const orig = state.cues[idx];
      const copy = {
        ...orig,
        id: 'cue_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
        number: nextCueNumber(),
        name: orig.name + ' (สำเนา)'
      };
      state.cues.splice(idx + 1, 0, copy);
      state.selectedCueId = copy.id;
      state.standbyIndex = idx + 1;
      saveState();
      renderCueList();
      renderInspector();
    });

    el.inspDeleteBtn.addEventListener('click', () => {
      if (state.showLocked) return;
      const idx = state.cues.findIndex(c => c.id === state.selectedCueId);
      if (idx === -1) return;
      stopCue(state.selectedCueId, false);
      state.cues.splice(idx, 1);
      state.standbyIndex = Math.max(0, Math.min(state.standbyIndex, state.cues.length - 1));
      state.selectedCueId = state.cues[state.standbyIndex]?.id || null;
      saveState();
      renderCueList();
      renderInspector();
    });
  }

  // =========================================================================
  // Adding Audio Files
  // =========================================================================
  async function addFilesAsCues(files) {
    ensureAudioContext();
    for (const file of files) {
      if (!file.type.startsWith('audio/') && !/\.(mp3|wav|ogg|m4a|flac|aac)$/i.test(file.name)) continue;
      const info = await ingestFile(file);
      const buffer = await getAudioBuffer(info.id);
      const cue = {
        id: 'cue_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
        number: nextCueNumber(),
        name: stripExt(info.name),
        notes: '',
        color: 'none',
        audioId: info.id,
        duration: buffer ? buffer.duration : 0,
        volume: 100,
        pan: 0,
        fadeIn: 0,
        fadeOut: 1.5,
        loop: false,
        stopOthers: false,
        autoFollow: 'none',
        postWait: 2
      };
      state.cues.push(cue);
      if (state.cues.length === 1) {
        state.standbyIndex = 0;
        state.selectedCueId = cue.id;
      }
    }
    saveState();
    renderCueList();
    renderInspector();
  }

  // =========================================================================
  // Demo Sound Generator (Synthesized offline buffers)
  // =========================================================================
  function bufferToWavArrayBuffer(audioBuffer) {
    const numChannels = audioBuffer.numberOfChannels;
    const sampleRate = audioBuffer.sampleRate;
    const length = audioBuffer.length * numChannels * 2 + 44;
    const buffer = new ArrayBuffer(length);
    const view = new DataView(buffer);

    const writeStr = (offset, str) => {
      for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
    };

    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + audioBuffer.length * numChannels * 2, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, numChannels, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * numChannels * 2, true);
    view.setUint16(32, numChannels * 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, 'data');
    view.setUint32(40, audioBuffer.length * numChannels * 2, true);

    let offset = 44;
    for (let i = 0; i < audioBuffer.length; i++) {
      for (let ch = 0; ch < numChannels; ch++) {
        const sample = Math.max(-1, Math.min(1, audioBuffer.getChannelData(ch)[i]));
        view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7FFF, true);
        offset += 2;
      }
    }
    return buffer;
  }

  async function createSynthRecord(name, durationSec, generatorFn) {
    const ctx = ensureAudioContext();
    const sr = ctx.sampleRate;
    const buf = ctx.createBuffer(1, Math.floor(sr * durationSec), sr);
    const data = buf.getChannelData(0);
    generatorFn(data, sr);
    const wavBytes = bufferToWavArrayBuffer(buf);
    const id = 'demo_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
    const record = { id, name, mime: 'audio/wav', arrayBuffer: wavBytes };
    rawCache.set(id, record);
    bufferCache.set(id, buf);
    await dbPutAudio(record);
    return { id, name, duration: buf.duration };
  }

  async function loadDemoShow() {
    ensureAudioContext();
    // 1. BGM Pad (Warm ambient chord)
    const bgmInfo = await createSynthRecord('Ambient Underscore (ตัวอย่างเพลงคลอ)', 6.0, (data, sr) => {
      const freqs = [220, 277.18, 329.63, 440]; // A major warm pad
      for (let i = 0; i < data.length; i++) {
        const t = i / sr;
        let v = 0;
        for (const f of freqs) v += Math.sin(2 * Math.PI * f * t) * 0.14;
        const lfo = 0.8 + 0.2 * Math.sin(2 * Math.PI * 0.333 * t);
        data[i] = v * lfo;
      }
    });
    const bgmInfo2 = await createSynthRecord('Piano Underscore (เพลงคลอ 2)', 5.0, (data, sr) => {
      const freqs = [261.63, 329.63, 392.00, 493.88]; // Cmaj7 warm pad
      for (let i = 0; i < data.length; i++) {
        const t = i / sr;
        let v = 0;
        for (const f of freqs) v += Math.sin(2 * Math.PI * f * t) * 0.12;
        data[i] = v * (0.75 + 0.25 * Math.sin(2 * Math.PI * 0.4 * t));
      }
    });
    state.bgm.tracks = [
      { audioId: bgmInfo.id, name: bgmInfo.name, duration: bgmInfo.duration },
      { audioId: bgmInfo2.id, name: bgmInfo2.name, duration: bgmInfo2.duration }
    ];
    state.bgm.currentIndex = 0;

    // 2. Cue 1: Rain ambience
    const rainInfo = await createSynthRecord('เสียงฝนตกเปิดฉาก (ตัวอย่าง)', 4.0, (data, sr) => {
      let lastOut = 0;
      for (let i = 0; i < data.length; i++) {
        const white = Math.random() * 2 - 1;
        lastOut = (lastOut + 0.04 * white) / 1.04;
        data[i] = lastOut * 1.4;
      }
    });

    // 3. Cue 2: Doorbell ding-dong
    const bellInfo = await createSynthRecord('เสียงกริ่งประตู (ตัวอย่าง)', 1.8, (data, sr) => {
      for (let i = 0; i < data.length; i++) {
        const t = i / sr;
        if (t < 0.7) {
          data[i] = Math.sin(2 * Math.PI * 784 * t) * Math.exp(-t * 4) * 0.5;
        } else {
          const t2 = t - 0.7;
          data[i] = Math.sin(2 * Math.PI * 659.25 * t2) * Math.exp(-t2 * 3.5) * 0.5;
        }
      }
    });

    // 4. Cue 3: Dramatic Hit
    const hitInfo = await createSynthRecord('เสียงดราม่ากระแทกฉาก (ตัวอย่าง)', 2.5, (data, sr) => {
      for (let i = 0; i < data.length; i++) {
        const t = i / sr;
        const freq = 110 * Math.exp(-t * 1.8) + 45;
        data[i] = Math.sin(2 * Math.PI * freq * t) * Math.exp(-t * 1.5) * 0.75;
      }
    });

    const demoCues = [
      {
        id: 'cue_' + Date.now() + '_1',
        number: nextCueNumber(),
        name: rainInfo.name,
        notes: 'รอไฟเวทีค่อยๆ สว่างขึ้น แล้วกด GO (เปิดวนซ้ำได้)',
        color: 'blue',
        audioId: rainInfo.id,
        duration: rainInfo.duration,
        volume: 85,
        pan: 0,
        fadeIn: 1.5,
        fadeOut: 2.0,
        loop: true,
        stopOthers: false
      },
      {
        id: 'cue_' + Date.now() + '_2',
        number: `Q${state.cues.length + 2}`,
        name: bellInfo.name,
        notes: 'จังหวะตัวละครเดินมาถึงหน้าประตู',
        color: 'amber',
        audioId: bellInfo.id,
        duration: bellInfo.duration,
        volume: 100,
        pan: 0,
        fadeIn: 0,
        fadeOut: 0.5,
        loop: false,
        stopOthers: false,
        autoFollow: 'after_delay',
        postWait: 2
      },
      {
        id: 'cue_' + Date.now() + '_3',
        number: `Q${state.cues.length + 3}`,
        name: hitInfo.name,
        notes: 'จบฉากที่ 1 — สั่งตัดเสียงฝนอัตโนมัติ (Stop Others)',
        color: 'red',
        audioId: hitInfo.id,
        duration: hitInfo.duration,
        volume: 100,
        pan: 0,
        fadeIn: 0,
        fadeOut: 1.0,
        loop: false,
        stopOthers: true,
        autoFollow: 'none',
        postWait: 2
      }
    ];

    state.cues.push(...demoCues);
    state.standbyIndex = 0;
    state.selectedCueId = state.cues[0].id;

    // Put bell in Soundboard pad 1
    state.soundboard[0].audioId = bellInfo.id;
    state.soundboard[0].name = 'กริ่งประตู';

    saveState();
    renderBgmDeck();
    renderCueList();
    renderInspector();
    renderSoundboard();
  }

  // =========================================================================
  // Export / Import Show (.json)
  // =========================================================================
  function arrayBufferToBase64(buf) {
    const bytes = new Uint8Array(buf);
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  function base64ToArrayBuffer(b64) {
    const binary = atob(b64);
    const len = binary.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) bytes[i] = binary.charCodeAt(i);
    return bytes.buffer;
  }

  async function exportShow() {
    const audioIds = new Set();
    (state.bgm.tracks || []).forEach(t => t.audioId && audioIds.add(t.audioId));
    state.cues.forEach(c => {
      if (c.audioId) audioIds.add(c.audioId);
      if (c.visualId) audioIds.add(c.visualId);
    });
    (state.scenes || []).forEach(s => s.mediaId && audioIds.add(s.mediaId));
    state.soundboard.forEach(p => p.audioId && audioIds.add(p.audioId));

    const audioBundle = {};
    for (const id of audioIds) {
      let rec = rawCache.get(id) || (await dbGetAudio(id));
      if (rec) {
        audioBundle[id] = {
          id: rec.id,
          name: rec.name,
          mime: rec.mime,
          base64: arrayBufferToBase64(rec.arrayBuffer)
        };
      }
    }

    const payload = {
      version: 1,
      state,
      audioBundle
    };

    const blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${(state.showTitle || 'stagecue-show').replace(/[^\w\u0E00-\u0E7F-]+/g, '_')}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  async function importShow(file) {
    const text = await file.text();
    const payload = JSON.parse(text);
    if (!payload?.state) throw new Error('Invalid show file');

    panicStopAll();
    bufferCache.clear();
    rawCache.clear();
    await dbClearAudio();

    if (payload.audioBundle) {
      for (const rec of Object.values(payload.audioBundle)) {
        const record = {
          id: rec.id,
          name: rec.name,
          mime: rec.mime,
          arrayBuffer: base64ToArrayBuffer(rec.base64)
        };
        rawCache.set(rec.id, record);
        await dbPutAudio(record);
      }
    }

    Object.assign(state, payload.state);
    saveState();
    syncAllUI();
  }

  // =========================================================================
  // Live Animation Loop (Timecode, Progress Bars & Master Meter)
  // =========================================================================
  const meterData = new Uint8Array(128);

  function formatHMS(ms) {
    const totalSec = Math.floor(ms / 1000);
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  function tickUI() {
    // Wall Clock & Show Timer
    const nowDate = new Date();
    el.wallClockText.textContent = `${String(nowDate.getHours()).padStart(2, '0')}:${String(nowDate.getMinutes()).padStart(2, '0')}`;
    const totalShowMs = showTimerRunning
      ? showTimerAccumMs + (performance.now() - showTimerStartPerf)
      : showTimerAccumMs;
    el.showTimerText.textContent = formatHMS(totalShowMs);
    el.showTimerText.classList.toggle('running', showTimerRunning);

    if (audioCtx) {
      // Master Meter
      if (analyser) {
        analyser.getByteTimeDomainData(meterData);
        let peak = 0;
        for (let i = 0; i < meterData.length; i++) {
          const v = Math.abs(meterData[i] - 128) / 128;
          if (v > peak) peak = v;
        }
        const pct = Math.min(100, Math.round(peak * 165));
        el.masterMeterFill.style.width = `${pct}%`;
      }

      // BGM Timecode
      if (bgmInstance && !bgmInstance.isPaused) {
        const elapsed = (audioCtx.currentTime - bgmInstance.startedAt) % bgmInstance.duration;
        el.bgmTimeText.textContent = `${formatTime(elapsed)} / ${formatTime(bgmInstance.duration)}`;
      }

      // Active Cues Timecode & Progress
      for (const [cueId, inst] of activeCues.entries()) {
        const row = el.cueListBody.querySelector(`tr[data-cue-id="${cueId}"]`);
        if (!row) continue;
        const elapsed = inst.isPaused
          ? inst.pausedAt
          : (inst.loop ? (audioCtx.currentTime - inst.startedAt) % inst.duration : Math.min(audioCtx.currentTime - inst.startedAt, inst.duration));
        const remaining = Math.max(0, inst.duration - elapsed);
        const pct = inst.duration > 0 ? Math.min(100, (elapsed / inst.duration) * 100) : 0;

        const timeEl = row.querySelector('.cue-time-text');
        const fillEl = row.querySelector('.progress-fill');
        if (timeEl) timeEl.textContent = `-${formatTime(remaining)} / ${formatTime(inst.duration)}`;
        if (fillEl) fillEl.style.width = `${pct}%`;
      }
    }
    requestAnimationFrame(tickUI);
  }

  // =========================================================================
  // Event Bindings & Keyboard Shortcuts
  // =========================================================================
  function syncAllUI() {
    el.showTitleInput.value = state.showTitle;
    el.masterVolSlider.value = state.masterVolume;
    el.masterVolText.textContent = `${state.masterVolume}%`;
    document.body.classList.toggle('show-locked', state.showLocked);
    el.showModeBtn.textContent = state.showLocked ? '🔒 Show Mode' : '🔓 Edit Mode';
    el.showModeBtn.classList.toggle('active-lock', state.showLocked);

    renderBgmDeck();
    renderCueList();
    renderInspector();
    renderSoundboard();
    renderScenes();
    renderNowPlaying();
    refreshOfflineSyncStatus();
  }

  function getEffectiveSceneFade() {
    if (state.sceneFadeEnable === false) return 0;
    return Number(state.sceneFade ?? 1.5);
  }

  function playScene(sceneId) {
    const scene = (state.scenes || []).find(s => s.id === sceneId);
    if (!scene || !scene.mediaId) return;
    activeSceneId = scene.id;
    stageBlackout = false;
    updateBlackoutBtn();
    sendStageMessage({
      type: 'SHOW_MEDIA',
      mediaId: scene.mediaId,
      fadeSec: getEffectiveSceneFade(),
      fit: 'cover',
      loopVideo: state.sceneLoop ?? true
    });
    renderScenes();
    showToast(`🖼️ ฉายฉาก: ${scene.name}`, 'info');
  }

  async function addSceneFiles(files) {
    if (!Array.isArray(state.scenes)) state.scenes = [];
    for (const file of files) {
      if (!file.type.startsWith('image/') && !file.type.startsWith('video/') && !/\.(jpg|jpeg|png|webp|gif|mp4|webm|mov)$/i.test(file.name)) continue;
      const info = await ingestFile(file);
      state.scenes.push({
        id: 'scn_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
        name: stripExt(info.name),
        mediaId: info.id,
        isVideo: file.type.startsWith('video/') || /\.(mp4|webm|mov)$/i.test(file.name)
      });
    }
    saveState();
    renderScenes();
    refreshOfflineSyncStatus();
  }

  function renderScenes() {
    if (!el.sceneDropZone) return;
    const scenes = state.scenes || [];
    const fadeOn = state.sceneFadeEnable !== false;
    if (el.sceneGlobalFadeEnable) el.sceneGlobalFadeEnable.checked = fadeOn;
    if (el.sceneGlobalFade) el.sceneGlobalFade.value = state.sceneFade ?? 1.5;
    if (el.sceneGlobalFadeWrap) el.sceneGlobalFadeWrap.style.opacity = fadeOn ? '1' : '0.4';
    if (el.sceneGlobalLoop) el.sceneGlobalLoop.checked = state.sceneLoop ?? true;

    const activeScene = scenes.find(s => s.id === activeSceneId);
    if (el.sceneActiveBadge) {
      el.sceneActiveBadge.textContent = stageBlackout
        ? '⬛ Blackout'
        : (activeScene ? `ON STAGE: ${activeScene.name}` : 'ยังไม่ฉาย');
    }

    if (el.bgmOpeningSceneSelect) {
      const currentVal = state.bgm.openingSceneId || '';
      el.bgmOpeningSceneSelect.innerHTML = '<option value="">ไม่เปิดอัตโนมัติ</option>';
      scenes.forEach(s => {
        const opt = document.createElement('option');
        opt.value = s.id;
        opt.textContent = `${s.isVideo ? '🎬' : '🖼️'} ${s.name}`;
        el.bgmOpeningSceneSelect.appendChild(opt);
      });
      el.bgmOpeningSceneSelect.value = scenes.some(s => s.id === currentVal) ? currentVal : '';
    }
    if (el.bgmReturnSceneCheck) {
      el.bgmReturnSceneCheck.checked = Boolean(state.bgm.returnSceneOnCueEnd);
    }

    // Clear existing items except emptySceneState
    el.sceneDropZone.querySelectorAll('.scene-item').forEach(n => n.remove());
    if (el.emptySceneState) {
      el.emptySceneState.classList.toggle('hidden', scenes.length > 0);
    }

    scenes.forEach((scn, idx) => {
      const row = document.createElement('div');
      row.className = `scene-item ${scn.id === activeSceneId && !stageBlackout ? 'active' : ''}`;
      row.innerHTML = `
        <div class="scene-item-left">
          <span class="scene-type-tag">${scn.isVideo ? '🎬' : '🖼️'}</span>
          <input class="scene-name-input" type="text" value="${scn.name.replace(/"/g, '&quot;')}" aria-label="ชื่อฉาก" />
        </div>
        <div class="scene-item-actions">
          <button type="button" class="row-btn play-btn" style="min-width:auto;height:30px;padding:0 10px;" data-sact="show">▶ ฉาย</button>
          <button type="button" class="icon-btn edit-only" data-sact="up" title="ขึ้น">▲</button>
          <button type="button" class="icon-btn edit-only" data-sact="down" title="ลง">▼</button>
          <button type="button" class="icon-btn edit-only btn-danger-text" data-sact="del" title="ลบ">✕</button>
        </div>
      `;

      const nameInput = row.querySelector('.scene-name-input');
      nameInput.addEventListener('input', () => {
        if (state.showLocked) return;
        scn.name = nameInput.value;
        saveState();
      });

      row.addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-sact]');
        if (!btn) return;
        const act = btn.dataset.sact;
        if (act === 'show') {
          playScene(scn.id);
        } else if (act === 'up' && !state.showLocked && idx > 0) {
          [state.scenes[idx - 1], state.scenes[idx]] = [state.scenes[idx], state.scenes[idx - 1]];
          saveState();
          renderScenes();
        } else if (act === 'down' && !state.showLocked && idx < state.scenes.length - 1) {
          [state.scenes[idx + 1], state.scenes[idx]] = [state.scenes[idx], state.scenes[idx + 1]];
          saveState();
          renderScenes();
        } else if (act === 'del' && !state.showLocked) {
          state.scenes.splice(idx, 1);
          if (activeSceneId === scn.id) activeSceneId = null;
          saveState();
          renderScenes();
          refreshOfflineSyncStatus();
        }
      });

      el.sceneDropZone.appendChild(row);
    });
  }

  async function refreshOfflineSyncStatus() {
    if (!el.syncOfflineBtn) return;
    const ids = new Set();
    (state.bgm?.tracks || []).forEach(t => t.audioId && ids.add(t.audioId));
    (state.cues || []).forEach(c => {
      if (c.audioId) ids.add(c.audioId);
      if (c.visualId) ids.add(c.visualId);
    });
    (state.scenes || []).forEach(s => s.mediaId && ids.add(s.mediaId));
    (state.soundboard || []).forEach(p => p.audioId && ids.add(p.audioId));
    const total = ids.size;
    if (total === 0) {
      el.syncOfflineBtn.textContent = '📥 Sync Offline';
      el.syncOfflineBtn.style.borderColor = '';
      el.syncOfflineBtn.style.color = '';
      return;
    }
    try {
      const localAll = await dbGetAllAudioLocal();
      const localSet = new Set(localAll.map(r => r.id));
      let cached = 0;
      for (const id of ids) {
        if (localSet.has(id)) cached++;
      }
      if (cached === total) {
        el.syncOfflineBtn.textContent = `✅ พร้อมใช้ Offline (${total})`;
        el.syncOfflineBtn.style.borderColor = 'rgba(34, 197, 94, 0.55)';
        el.syncOfflineBtn.style.color = '#4ade80';
      } else {
        el.syncOfflineBtn.textContent = `📥 Sync Offline (${cached}/${total})`;
        el.syncOfflineBtn.style.borderColor = '';
        el.syncOfflineBtn.style.color = '';
      }
    } catch (_) {}
  }

  function bindEvents() {
    el.showTitleInput.addEventListener('input', () => {
      state.showTitle = el.showTitleInput.value;
      saveState();
    });

    el.goBtn.addEventListener('click', triggerGo);
    el.pauseAllBtn.addEventListener('click', togglePauseAll);
    el.fadeAllBtn.addEventListener('click', fadeAllCues);
    el.panicBtn.addEventListener('click', panicStopAll);

    el.masterVolSlider.addEventListener('input', () => {
      state.masterVolume = Number(el.masterVolSlider.value);
      el.masterVolText.textContent = `${state.masterVolume}%`;
      if (masterGain && audioCtx) {
        masterGain.gain.setTargetAtTime(state.masterVolume / 100, audioCtx.currentTime, 0.02);
      }
      saveState();
    });

    const EDIT_PASSCODE = 'viv2026';

    const closePinModal = () => {
      el.pinModal.classList.add('hidden');
      el.pinInput.value = '';
    };

    const verifyAndUnlock = () => {
      if (el.pinInput.value.trim() === EDIT_PASSCODE) {
        state.showLocked = false;
        closePinModal();
        saveState();
        syncAllUI();
        showToast('🔓 ปลดล็อกเข้า Edit Mode แล้ว', 'success');
      } else {
        showToast('❌ รหัสผ่านไม่ถูกต้อง', 'warn');
        el.pinInput.value = '';
        el.pinInput.focus();
      }
    };

    el.showModeBtn.addEventListener('click', () => {
      if (!state.showLocked) {
        state.showLocked = true;
        saveState();
        syncAllUI();
        showToast('🔒 ล็อกเป็น Show Mode แล้ว (ปลดล็อกต้องใส่รหัส)', 'info');
      } else {
        el.pinInput.value = '';
        el.pinModal.classList.remove('hidden');
        setTimeout(() => el.pinInput.focus(), 30);
      }
    });

    el.pinCancelBtn.addEventListener('click', closePinModal);
    el.pinConfirmBtn.addEventListener('click', verifyAndUnlock);
    el.pinInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        verifyAndUnlock();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        closePinModal();
      }
    });
    el.pinModal.addEventListener('click', (e) => {
      if (e.target === el.pinModal) closePinModal();
    });

    el.exportBtn.addEventListener('click', exportShow);

    // Stage Display Controls
    if (el.openStageBtn) {
      el.openStageBtn.addEventListener('click', () => {
        window.open('stage.html', 'StageCueDisplay', 'width=1280,height=720,menubar=no,toolbar=no,location=no,status=no');
        showToast('📺 เปิดหน้าต่างจอเวทีแล้ว — ลากไปจอโปรเจกเตอร์แล้วกด F11', 'info');
      });
    }
    if (el.stageBlackoutBtn) {
      el.stageBlackoutBtn.addEventListener('click', () => {
        stageBlackout = !stageBlackout;
        updateBlackoutBtn();
        renderScenes();
        sendStageMessage({ type: 'BLACKOUT', active: stageBlackout, fadeSec: getEffectiveSceneFade() });
      });
    }

    // Sync All Media Offline (Latest State + Audio + Stage Scenes into IndexedDB)
    if (el.syncOfflineBtn) {
      el.syncOfflineBtn.addEventListener('click', async () => {
        ensureAudioContext();
        el.syncOfflineBtn.disabled = true;
        el.syncOfflineBtn.textContent = '⏳ กำลังซิงก์รายการ...';
        await syncWithServer(true);

        const audioIds = new Set();
        const visualIds = new Set();
        (state.bgm?.tracks || []).forEach(t => t.audioId && audioIds.add(t.audioId));
        (state.cues || []).forEach(c => {
          if (c.audioId) audioIds.add(c.audioId);
          if (c.visualId) visualIds.add(c.visualId);
        });
        (state.scenes || []).forEach(s => s.mediaId && visualIds.add(s.mediaId));
        (state.soundboard || []).forEach(p => p.audioId && audioIds.add(p.audioId));

        const tasks = [
          ...Array.from(audioIds).map(id => ({ id, isVisual: false })),
          ...Array.from(visualIds).map(id => ({ id, isVisual: true }))
        ];
        if (tasks.length === 0) {
          el.syncOfflineBtn.disabled = false;
          refreshOfflineSyncStatus();
          showToast('ยังไม่มีไฟล์เสียงหรือฉากให้โหลดลงเครื่อง', 'warn');
          return;
        }

        let okCount = 0;
        let failCount = 0;

        for (let i = 0; i < tasks.length; i++) {
          el.syncOfflineBtn.textContent = `⏳ กำลังโหลด ${i + 1}/${tasks.length}...`;
          try {
            const res = tasks[i].isVisual
              ? await dbGetAudio(tasks[i].id)
              : await getAudioBuffer(tasks[i].id);
            if (res) okCount++;
            else failCount++;
          } catch (_) {
            failCount++;
          }
        }

        el.syncOfflineBtn.disabled = false;
        if (failCount === 0) {
          el.syncOfflineBtn.textContent = `✅ พร้อมใช้ Offline (${okCount})`;
          el.syncOfflineBtn.style.borderColor = 'rgba(34, 197, 94, 0.55)';
          el.syncOfflineBtn.style.color = '#4ade80';
          showToast(`✅ โหลดครบทั้งเสียง (${audioIds.size}) และฉาก (${visualIds.size}) ลงเครื่องแล้ว!`, 'success');
        } else {
          el.syncOfflineBtn.textContent = `📥 Sync (${okCount}/${tasks.length})`;
          showToast(`โหลดสำเร็จ ${okCount} ไฟล์, ไม่พบ ${failCount} ไฟล์`, 'warn');
        }
      });
    }
    el.importInput.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        await importShow(file);
      } catch (err) {
        alert('ไม่สามารถเปิดไฟล์โปรเจกต์ได้: ' + err.message);
      }
      e.target.value = '';
    });

    // Show Timer Events
    el.timerToggleBtn.addEventListener('click', () => {
      if (!showTimerRunning) {
        showTimerStartPerf = performance.now();
        showTimerRunning = true;
        el.timerToggleBtn.textContent = '⏸';
      } else {
        showTimerAccumMs += performance.now() - showTimerStartPerf;
        showTimerRunning = false;
        el.timerToggleBtn.textContent = '▶';
      }
    });
    el.timerResetBtn.addEventListener('click', () => {
      showTimerRunning = false;
      showTimerAccumMs = 0;
      el.timerToggleBtn.textContent = '▶';
    });

    // BGM Events (Multi-file Playlist)
    async function addBgmFiles(files) {
      ensureAudioContext();
      for (const file of files) {
        if (!file.type.startsWith('audio/') && !/\.(mp3|wav|ogg|m4a|flac|aac)$/i.test(file.name)) continue;
        const info = await ingestFile(file);
        const buf = await getAudioBuffer(info.id);
        state.bgm.tracks.push({
          audioId: info.id,
          name: stripExt(info.name),
          duration: buf ? buf.duration : 0
        });
      }
      saveState();
      renderBgmDeck();
    }

    el.bgmFileInput.addEventListener('change', async (e) => {
      if (e.target.files?.length) {
        await addBgmFiles(Array.from(e.target.files));
      }
      e.target.value = '';
    });

    el.bgmDropZone.addEventListener('dragover', (e) => {
      e.preventDefault();
      el.bgmDropZone.classList.add('drag-over');
    });
    el.bgmDropZone.addEventListener('dragleave', () => el.bgmDropZone.classList.remove('drag-over'));
    el.bgmDropZone.addEventListener('drop', async (e) => {
      e.preventDefault();
      el.bgmDropZone.classList.remove('drag-over');
      if (e.dataTransfer?.files?.length) {
        await addBgmFiles(Array.from(e.dataTransfer.files));
      }
    });

    el.bgmPlayBtn.addEventListener('click', playBgm);
    el.bgmNextBtn.addEventListener('click', nextBgmTrack);
    el.bgmStopBtn.addEventListener('click', () => stopBgm(0.8));
    el.bgmDuckBtn.addEventListener('click', () => {
      bgmManualDuck = !bgmManualDuck;
      updateBgmGain(0.5);
    });
    el.bgmPlaylistToggleBtn.addEventListener('click', () => {
      el.bgmPlaylistDrawer.classList.toggle('hidden');
    });
    el.bgmClearListBtn.addEventListener('click', () => {
      if (state.showLocked) return;
      stopBgm(0.2);
      state.bgm.tracks = [];
      state.bgm.currentIndex = 0;
      saveState();
      renderBgmDeck();
    });
    el.bgmAutoDuck.addEventListener('change', () => {
      state.bgm.autoDuck = el.bgmAutoDuck.checked;
      updateBgmGain(0.5);
      saveState();
    });
    el.bgmShuffle.addEventListener('change', () => {
      state.bgm.shuffle = el.bgmShuffle.checked;
      saveState();
    });
    el.bgmLoop.addEventListener('change', () => {
      state.bgm.loop = el.bgmLoop.checked;
      if (bgmInstance) bgmInstance.source.loop = state.bgm.loop && state.bgm.tracks.length === 1;
      saveState();
    });
    el.bgmVolSlider.addEventListener('input', () => {
      state.bgm.volume = Number(el.bgmVolSlider.value);
      el.bgmVolText.textContent = `${state.bgm.volume}%`;
      updateBgmGain(0.05);
      saveState();
    });

    // Cue Add / Drag & Drop
    el.addAudioInput.addEventListener('change', async (e) => {
      if (e.target.files?.length) {
        await addFilesAsCues(Array.from(e.target.files));
      }
      e.target.value = '';
    });

    el.cueDropZone.addEventListener('dragover', (e) => {
      e.preventDefault();
      el.cueDropZone.classList.add('drag-over');
    });
    el.cueDropZone.addEventListener('dragleave', () => el.cueDropZone.classList.remove('drag-over'));
    el.cueDropZone.addEventListener('drop', async (e) => {
      e.preventDefault();
      el.cueDropZone.classList.remove('drag-over');
      if (state.showLocked) return;
      if (e.dataTransfer?.files?.length) {
        await addFilesAsCues(Array.from(e.dataTransfer.files));
      }
    });

    el.clearAllBtn.addEventListener('click', async () => {
      if (state.showLocked) return;
      if (!confirm('ต้องการล้างคิวเสียงทั้งหมดใช่หรือไม่?')) return;
      panicStopAll();
      state.cues = [];
      state.standbyIndex = 0;
      state.selectedCueId = null;
      saveState();
      renderCueList();
      renderInspector();
    });

    el.padFileInput.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file || pendingPadSlot == null) return;
      const info = await ingestFile(file);
      const pad = state.soundboard.find(p => p.slot === pendingPadSlot);
      if (pad) {
        pad.audioId = info.id;
        pad.name = stripExt(info.name);
        saveState();
        renderSoundboard();
      }
      pendingPadSlot = null;
      e.target.value = '';
    });

    bindInspectorInputs();

    // Sidebar Tabs (Inspector | Soundboard | Stage Scenes)
    const switchSideTab = (tab) => {
      el.tabInspectorBtn.classList.toggle('active', tab === 'inspector');
      el.tabSoundboardBtn.classList.toggle('active', tab === 'soundboard');
      if (el.tabScenesBtn) el.tabScenesBtn.classList.toggle('active', tab === 'scenes');

      el.tabInspectorBtn.setAttribute('aria-selected', String(tab === 'inspector'));
      el.tabSoundboardBtn.setAttribute('aria-selected', String(tab === 'soundboard'));
      if (el.tabScenesBtn) el.tabScenesBtn.setAttribute('aria-selected', String(tab === 'scenes'));

      el.inspectorCard.classList.toggle('hidden', tab !== 'inspector');
      el.soundboardCard.classList.toggle('hidden', tab !== 'soundboard');
      if (el.scenesCard) el.scenesCard.classList.toggle('hidden', tab !== 'scenes');
    };
    el.tabInspectorBtn.addEventListener('click', () => switchSideTab('inspector'));
    el.tabSoundboardBtn.addEventListener('click', () => switchSideTab('soundboard'));
    if (el.tabScenesBtn) el.tabScenesBtn.addEventListener('click', () => switchSideTab('scenes'));

    // Dedicated Stage Scene List Events
    if (el.addSceneInput) {
      el.addSceneInput.addEventListener('change', async (e) => {
        if (e.target.files?.length && !state.showLocked) {
          await addSceneFiles(Array.from(e.target.files));
        }
        e.target.value = '';
      });
    }
    if (el.sceneDropZone) {
      el.sceneDropZone.addEventListener('dragover', (e) => {
        if (state.showLocked) return;
        e.preventDefault();
        el.sceneDropZone.classList.add('drag-over');
      });
      el.sceneDropZone.addEventListener('dragleave', () => el.sceneDropZone.classList.remove('drag-over'));
      el.sceneDropZone.addEventListener('drop', async (e) => {
        el.sceneDropZone.classList.remove('drag-over');
        if (state.showLocked) return;
        if (e.dataTransfer?.files?.length) {
          e.preventDefault();
          await addSceneFiles(Array.from(e.dataTransfer.files));
        }
      });
    }
    if (el.sceneGlobalFadeEnable) {
      el.sceneGlobalFadeEnable.addEventListener('change', () => {
        state.sceneFadeEnable = el.sceneGlobalFadeEnable.checked;
        saveState();
        renderScenes();
      });
    }
    if (el.sceneGlobalFade) {
      el.sceneGlobalFade.addEventListener('change', () => {
        state.sceneFade = Math.max(0, Number(el.sceneGlobalFade.value) || 0);
        saveState();
      });
    }
    if (el.sceneGlobalLoop) {
      el.sceneGlobalLoop.addEventListener('change', () => {
        state.sceneLoop = el.sceneGlobalLoop.checked;
        saveState();
      });
    }
    if (el.bgmOpeningSceneSelect) {
      el.bgmOpeningSceneSelect.addEventListener('change', () => {
        if (state.showLocked) return;
        state.bgm.openingSceneId = el.bgmOpeningSceneSelect.value || '';
        saveState();
      });
    }
    if (el.bgmReturnSceneCheck) {
      el.bgmReturnSceneCheck.addEventListener('change', () => {
        if (state.showLocked) {
          el.bgmReturnSceneCheck.checked = Boolean(state.bgm.returnSceneOnCueEnd);
          return;
        }
        state.bgm.returnSceneOnCueEnd = el.bgmReturnSceneCheck.checked;
        saveState();
      });
    }

    // Global Keyboard Shortcuts
    window.addEventListener('keydown', (e) => {
      const tag = document.activeElement?.tagName;
      const isTyping = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
      if (isTyping && e.key !== 'Escape') return;

      if (e.code === 'Space') {
        e.preventDefault();
        triggerGo();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        panicStopAll();
      } else if (e.key.toLowerCase() === 'p') {
        e.preventDefault();
        togglePauseAll();
      } else if (e.key.toLowerCase() === 'f') {
        e.preventDefault();
        fadeAllCues();
      } else if (e.key.toLowerCase() === 'd') {
        e.preventDefault();
        if (state.bgm.tracks?.length) {
          bgmManualDuck = !bgmManualDuck;
          updateBgmGain(0.5);
        }
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (state.cues.length === 0) return;
        state.standbyIndex = Math.min(state.cues.length - 1, state.standbyIndex + 1);
        state.selectedCueId = state.cues[state.standbyIndex].id;
        renderCueList();
        renderInspector();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (state.cues.length === 0) return;
        state.standbyIndex = Math.max(0, state.standbyIndex - 1);
        state.selectedCueId = state.cues[state.standbyIndex].id;
        renderCueList();
        renderInspector();
      } else if (/^[1-9]$/.test(e.key)) {
        e.preventDefault();
        triggerPad(Number(e.key));
      }
    });
  }

  // =========================================================================
  // Init
  // =========================================================================
  function init() {
    try {
      const saved = localStorage.getItem(STATE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        Object.assign(state, parsed);
        // Migrate legacy single-track BGM if present
        if (state.bgm && !Array.isArray(state.bgm.tracks)) {
          state.bgm.tracks = state.bgm.audioId
            ? [{ audioId: state.bgm.audioId, name: state.bgm.name || 'BGM', duration: state.bgm.duration || 0 }]
            : [];
          state.bgm.currentIndex = 0;
          state.bgm.shuffle = false;
        }
      }
    } catch (e) {
      console.warn('Could not load saved state:', e);
    }

    // Theme Switcher
    const THEME_KEY = 'stagecue_theme_v1';
    const applyTheme = (theme) => {
      document.documentElement.dataset.theme = theme;
      if (el.themeSelect) el.themeSelect.value = theme;
      try { localStorage.setItem(THEME_KEY, theme); } catch (_) {}
    };
    if (el.themeSelect) {
      el.themeSelect.addEventListener('change', () => applyTheme(el.themeSelect.value));
    }
    try {
      const savedTheme = localStorage.getItem(THEME_KEY) || 'glass';
      applyTheme(savedTheme);
    } catch (_) {
      applyTheme('glass');
    }

    bindEvents();
    syncAllUI();
    requestAnimationFrame(tickUI);

    // Sync shared state with LAN server
    syncWithServer();
  }

  async function loadStaticDefaultShow(force = false) {
    const hasLocalData = state.cues.length > 0 || (state.bgm?.tracks?.length > 0) || (state.scenes?.length > 0) || (state.soundboard?.some((p) => p.audioId));
    const missingScenes = !state.scenes || state.scenes.length === 0;
    const missingCueVisuals = !state.cues.some(c => c.visualId || c.visualBlackout);
    if (hasLocalData && !force && !missingScenes && !missingCueVisuals) return;
    try {
      const res = await fetch('show_data/state.json', { cache: 'no-store' });
      const ct = res.headers.get('Content-Type') || '';
      if (res.ok && ct.includes('application/json')) {
        const defaultState = await res.json();
        if (defaultState && Array.isArray(defaultState.cues)) {
          const serverHasVisuals = defaultState.cues.some(c => c.visualId || c.visualBlackout);
          const serverHasScenes = Array.isArray(defaultState.scenes) && defaultState.scenes.length > 0;
          if (force || !hasLocalData || (missingCueVisuals && serverHasVisuals)) {
            Object.assign(state, defaultState);
          } else if (missingScenes && serverHasScenes) {
            state.scenes = defaultState.scenes;
            if (defaultState.bgm?.openingSceneId && !state.bgm.openingSceneId) {
              state.bgm.openingSceneId = defaultState.bgm.openingSceneId;
            }
          }
          try { localStorage.setItem(STATE_KEY, JSON.stringify(state)); } catch (_) {}
          syncAllUI();
          if (el.saveStatusText) el.saveStatusText.textContent = 'โหลดคิวเริ่มต้นอัตโนมัติแล้ว';
        }
      }
    } catch (e) {
      console.warn('Static default show not loaded:', e);
    }
  }

  async function syncWithServer(forceStatic = false) {
    try {
      const res = await fetch('/api/state', { cache: 'no-store' });
      const ct = res.headers.get('Content-Type') || '';
      if (res.ok && ct.includes('application/json')) {
        const serverState = await res.json();
        if (serverState && Array.isArray(serverState.cues)) {
          Object.assign(state, serverState);
          try { localStorage.setItem(STATE_KEY, JSON.stringify(state)); } catch (_) {}
          syncAllUI();
          if (el.saveStatusText) el.saveStatusText.textContent = 'ซิงค์ข้อมูลจาก Server แล้ว';
        }
      } else if (res.status === 404 && ct.includes('application/json')) {
        // First run on host PC with server.py: auto-upload existing local cues & audio to server
        if (state.cues.length > 0 || (state.bgm && state.bgm.tracks && state.bgm.tracks.length > 0) || (state.scenes && state.scenes.length > 0) || (state.soundboard && state.soundboard.some((p) => p.audioId))) {
          pushStateToServer();
          const allLocal = await dbGetAllAudioLocal();
          for (const rec of allLocal) {
            if (rec && rec.id && rec.arrayBuffer) {
              await uploadAudioToServer(rec);
            }
          }
          if (el.saveStatusText) el.saveStatusText.textContent = 'อัปโหลดเสียงขึ้น Server สำเร็จ';
        }
      } else {
        // Static host (Netlify / GitHub Pages / Cloudflare Pages)
        await loadStaticDefaultShow(forceStatic);
      }
    } catch (e) {
      await loadStaticDefaultShow(forceStatic);
    }
  }

  init();
})();
