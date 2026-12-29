/* Seaweed Density Tracker - browser app wiring (UI, sources, processing loop). */
(function () {
  'use strict';

  const SDT = window.SDT;
  const Store = window.SDTStore;
  const $ = (id) => document.getElementById(id);
  const STORE_KEY = 'sdt-settings-v1';

  // ---------------------------------------------------------------------
  // Settings and persistence
  // ---------------------------------------------------------------------
  const DEFAULTS = {
    roiLengthM: 1.0,        // real length of the measuring area along the trough
    roiWidthM: 0.6,         // real width across the trough
    channelWidthM: 0.6,     // water width (cross-section)
    waterDepthM: 0.2,       // water depth (cross-section)
    tankVolumeM3: 1.0,
    avgWindowS: 300,
    channel: 'green',       // red seaweed absorbs green light most
    odThreshold: 0.12,
    glareLum: 250,
    glareGrow: 1,
    lightingCorrection: true,
    fps: 8,
    velocityFactor: 1.0,
    lanes: 4,
    speedWindowS: 20,
    maxSpeedMs: 0.5,
    adaptiveLag: true,
    lagSeconds: 0.5,
    sampleWindowS: 5,
    corners: null,          // [[x,y] x4] normalised 0-1 in source frame
    samples: [],            // calibration samples
    calibration: null,
    model: 'linear',
  };

  const NUMERIC = ['roiLengthM', 'roiWidthM', 'channelWidthM', 'waterDepthM', 'tankVolumeM3', 'avgWindowS', 'odThreshold', 'glareLum', 'glareGrow', 'fps', 'velocityFactor', 'lanes', 'speedWindowS', 'maxSpeedMs', 'lagSeconds'];
  const BOOLS = ['lightingCorrection', 'adaptiveLag'];
  const SELECTS = ['channel'];
  const ZERO_OK = ['glareGrow'];

  function loadSettings() {
    try {
      return Object.assign({}, DEFAULTS, JSON.parse(localStorage.getItem(STORE_KEY) || '{}'));
    } catch (e) {
      return Object.assign({}, DEFAULTS);
    }
  }
  function saveSettings() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(settings)); } catch (e) { /* storage may be blocked */ }
  }

  let settings = loadSettings();

  // ---------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------
  const video = $('video');
  const viewCanvas = $('viewCanvas');
  const viewCtx = viewCanvas.getContext('2d');
  const troughCanvas = $('troughCanvas');
  const troughCtx = troughCanvas.getContext('2d');
  const work = document.createElement('canvas');
  const workCtx = work.getContext('2d', { willReadFrequently: true });

  const MAX_WORK = 640;     // downscale frames to this many px on the long side
  const VIEW_W = 400;       // straightened measuring-area width in px (along trough)
  const LOG_MAX_AGE = 7 * 86400;

  let source = null;        // { kind: 'file'|'camera'|'demo', ... }
  let paused = false;
  let pickingCorners = null;
  let pipeline = null;      // geometry + buffers + background, rebuilt when geometry changes
  let tracker = null;       // speed tracker, rebuilt when speed settings change
  let trackerKey = null;
  let lastProcessWall = 0;
  let lastLogT = 0;
  let lastMediaT = null;
  let latest = null;
  let lastMeasure = null;
  const odHistory = [];     // [wall, meanOD, coverage] for calibration samples
  let log = [];             // rows for CSV / chart
  let pendingLog = [];      // rows not yet saved to IndexedDB
  let densityAvg = new SDT.RollingMean(settings.avgWindowS);
  let odAvg = new SDT.RollingMean(settings.avgWindowS);
  let wakeLock = null;

  // ---------------------------------------------------------------------
  // Sources
  // ---------------------------------------------------------------------
  function stopSource() {
    if (!source) return;
    if (source.kind === 'camera' && source.stream) source.stream.getTracks().forEach((t) => t.stop());
    if (source.kind === 'file') { video.pause(); URL.revokeObjectURL(video.src); }
    video.removeAttribute('src');
    video.srcObject = null;
    source = null;
    $('cameraPanel').hidden = true;
    $('rateWrap').hidden = true;
    releaseWakeLock();
  }

  function setSource(s) {
    source = s;
    paused = false;
    $('pauseBtn').disabled = false;
    $('pauseBtn').textContent = 'Pause';
    $('sourceLabel').textContent = s.label;
    $('rateWrap').hidden = s.kind !== 'file';
    $('cameraPanel').hidden = s.kind !== 'camera';
    resetMeasurements();
    requestWakeLock();
    if (s.kind !== 'demo' && 'requestVideoFrameCallback' in HTMLVideoElement.prototype) {
      const token = (s.token = {});
      const onFrame = (now, meta) => {
        if (source !== s || s.token !== token) return;
        const t = s.kind === 'file' ? meta.mediaTime : (meta.captureTime || now) / 1000;
        handleFrame(video, t);
        video.requestVideoFrameCallback(onFrame);
      };
      video.requestVideoFrameCallback(onFrame);
    }
  }

  $('fileInput').addEventListener('change', (e) => {
    const f = e.target.files[0];
    if (!f) return;
    stopSource();
    video.srcObject = null;
    video.src = URL.createObjectURL(f);
    video.loop = true;
    video.playbackRate = parseFloat($('rateSelect').value);
    video.play();
    setSource({ kind: 'file', label: f.name });
    e.target.value = '';
  });

  $('rateSelect').addEventListener('change', () => { video.playbackRate = parseFloat($('rateSelect').value); });

  async function startCamera(deviceId) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      alert('Camera access needs the page to be opened over HTTPS (for example the GitHub Pages link) or from this computer.');
      return;
    }
    const res = parseInt($('resSelect').value, 10);
    const constraints = {
      video: {
        width: { ideal: res === 1080 ? 1920 : 1280 },
        height: { ideal: res === 1080 ? 1080 : 720 },
        frameRate: { ideal: 30 },
      },
      audio: false,
    };
    if (deviceId) constraints.video.deviceId = { exact: deviceId };
    else constraints.video.facingMode = { ideal: 'environment' };
    try {
      const stream = await navigator.mediaDevices.getUserMedia(constraints);
      stopSource();
      video.srcObject = stream;
      video.loop = false;
      await video.play();
      setSource({ kind: 'camera', stream, label: 'Camera' });
      await setupCameraControls(stream);
    } catch (err) {
      alert('Could not open the camera: ' + err.message);
    }
  }

  $('cameraBtn').addEventListener('click', () => startCamera(null));
  $('cameraSelect').addEventListener('change', (e) => startCamera(e.target.value));
  $('resSelect').addEventListener('change', () => { if (source && source.kind === 'camera') startCamera($('cameraSelect').value || null); });

  $('demoBtn').addEventListener('click', () => {
    stopSource();
    const demo = new window.SDTDemo.DemoSource({ speedMs: 0.04 });
    // the demo view is exactly 1 m long
    settings.roiLengthM = 1.0;
    settings.roiWidthM = +(demo.height * demo.metresPerPixel).toFixed(2);
    settings.corners = null;
    saveSettings();
    fillForm();
    setSource({ kind: 'demo', demo, label: 'Demo (true seaweed speed 4.0 cm/s)' });
  });

  $('pauseBtn').addEventListener('click', () => {
    paused = !paused;
    $('pauseBtn').textContent = paused ? 'Resume' : 'Pause';
    if (source && source.kind === 'file') (paused ? video.pause() : video.play());
  });

  function sourceElement() {
    if (!source) return null;
    return source.kind === 'demo' ? source.demo.canvas : video;
  }

  function sourceSize() {
    if (!source) return null;
    if (source.kind === 'demo') return [source.demo.width, source.demo.height];
    if (!video.videoWidth) return null;
    return [video.videoWidth, video.videoHeight];
  }

  // ---------------------------------------------------------------------
  // Phone camera controls (Image Capture constraints, Chrome on Android)
  // ---------------------------------------------------------------------
  async function setupCameraControls(stream) {
    const track = stream.getVideoTracks()[0];
    source.track = track;
    source.locked = false;
    // list cameras (labels are available once permission is granted)
    try {
      const devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
      const sel = $('cameraSelect');
      const current = track.getSettings ? track.getSettings().deviceId : null;
      sel.innerHTML = devices.map((d, i) => `<option value="${d.deviceId}">${escapeHtml(d.label || 'Camera ' + (i + 1))}</option>`).join('');
      if (current) sel.value = current;
    } catch (e) { /* ignore */ }

    const caps = track.getCapabilities ? track.getCapabilities() : {};
    source.caps = caps;
    $('torchBtn').hidden = !caps.torch;
    if (caps.exposureCompensation) {
      const r = $('evRange');
      r.min = caps.exposureCompensation.min;
      r.max = caps.exposureCompensation.max;
      r.step = caps.exposureCompensation.step || 0.1;
      r.value = (track.getSettings().exposureCompensation) || 0;
      $('evWrap').hidden = false;
    } else {
      $('evWrap').hidden = true;
    }
    const supported = ['exposureMode', 'focusMode', 'whiteBalanceMode'].filter((k) => caps[k] && caps[k].includes('manual'));
    $('lockBtn').disabled = !supported.length;
    $('lockBtn').textContent = 'Lock exposure, focus and white balance';
    $('cameraStatus').textContent = supported.length
      ? `This camera can lock: ${supported.map((k) => k.replace('Mode', '').replace('whiteBalance', 'white balance')).join(', ')}.`
      : 'This browser or camera does not allow locking exposure. Shade the measuring area so the light stays steady; the app also corrects slow light changes.';
  }

  $('lockBtn').addEventListener('click', async () => {
    if (!source || !source.track) return;
    const caps = source.caps || {};
    const mode = source.locked ? 'continuous' : 'manual';
    const adv = {};
    for (const k of ['exposureMode', 'focusMode', 'whiteBalanceMode']) if (caps[k] && caps[k].includes(mode)) adv[k] = mode;
    try {
      await source.track.applyConstraints({ advanced: [adv] });
      source.locked = !source.locked;
      $('lockBtn').textContent = source.locked ? 'Unlock (back to automatic)' : 'Lock exposure, focus and white balance';
      $('lockBtn').classList.toggle('active', source.locked);
      if (source.locked && pipeline && pipeline.gainTracker) pipeline.gainTracker.reset();
    } catch (e) {
      $('cameraStatus').textContent = 'Could not change camera settings: ' + e.message;
    }
  });

  $('torchBtn').addEventListener('click', async () => {
    if (!source || !source.track) return;
    source.torch = !source.torch;
    try { await source.track.applyConstraints({ advanced: [{ torch: source.torch }] }); } catch (e) { /* ignore */ }
    $('torchBtn').classList.toggle('active', source.torch);
  });

  $('evRange').addEventListener('change', async (e) => {
    if (!source || !source.track) return;
    try { await source.track.applyConstraints({ advanced: [{ exposureCompensation: parseFloat(e.target.value) }] }); } catch (err) { /* ignore */ }
  });

  // keep the phone screen on while measuring
  async function requestWakeLock() {
    if (!('wakeLock' in navigator) || wakeLock) return;
    try {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } catch (e) { wakeLock = null; }
  }
  function releaseWakeLock() {
    if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && source) requestWakeLock();
  });

  // ---------------------------------------------------------------------
  // Geometry / pipeline
  // ---------------------------------------------------------------------
  function geometryKey() {
    const size = sourceSize();
    if (!size) return null;
    const scale = Math.min(1, MAX_WORK / Math.max(size[0], size[1]));
    return [Math.round(size[0] * scale), Math.round(size[1] * scale), JSON.stringify(settings.corners), settings.roiLengthM, settings.roiWidthM].join('|');
  }

  function buildPipeline() {
    const size = sourceSize();
    if (!size) return null;
    const scale = Math.min(1, MAX_WORK / Math.max(size[0], size[1]));
    const ww = Math.round(size[0] * scale), wh = Math.round(size[1] * scale);
    work.width = ww; work.height = wh;

    const corners = (settings.corners || [[0, 0], [1, 0], [1, 1], [0, 1]]).map(([x, y]) => [x * (ww - 1), y * (wh - 1)]);
    const outW = VIEW_W;
    const outH = Math.max(20, Math.min(400, Math.round((VIEW_W * settings.roiWidthM) / settings.roiLengthM)));
    let map;
    try {
      map = SDT.buildWarpMap(corners, ww, wh, outW, outH);
    } catch (e) {
      settings.corners = null;
      return buildPipeline();
    }
    troughCanvas.width = outW;
    troughCanvas.height = outH;
    const n = outW * outH;
    const p = {
      key: geometryKey(),
      ww, wh, outW, outH, map,
      planes: SDT.makePlanes(n),
      scratch: SDT.makeScratch(n),
      background: new SDT.Background(n),
      gainTracker: new SDT.GainTracker({ timeConstant: 10 }),
      overlay: troughCtx.createImageData(outW, outH),
      wasCapturing: false,
    };
    // restore a background captured earlier for this exact measuring area
    Store.get('bg:' + p.key).then((saved) => {
      if (saved && saved.n === n && pipeline === p && !p.background.capturing) {
        p.background = SDT.Background.fromJSON(saved);
        p.restored = true;
      }
    });
    tracker = null;
    return p;
  }

  function ensureTracker() {
    const key = [pipeline.key, settings.lagSeconds, settings.adaptiveLag, settings.speedWindowS, settings.maxSpeedMs, settings.lanes].join('|');
    if (tracker && trackerKey === key) return tracker;
    trackerKey = key;
    tracker = new SDT.SpeedTracker({
      metresPerPixel: settings.roiLengthM / pipeline.outW,
      lagSeconds: settings.lagSeconds,
      adaptive: settings.adaptiveLag,
      windowSeconds: settings.speedWindowS,
      maxSpeed: settings.maxSpeedMs,
      targetShiftPx: 15,
    });
    return tracker;
  }

  function resetMeasurements() {
    pipeline = null;
    tracker = null;
    densityAvg = new SDT.RollingMean(settings.avgWindowS);
    odAvg = new SDT.RollingMean(settings.avgWindowS);
    odHistory.length = 0;
    lastMediaT = null;
    latest = null;
    lastMeasure = null;
  }

  // ---------------------------------------------------------------------
  // Main loop
  // ---------------------------------------------------------------------

  // Drawing loop (also drives the demo, and video when requestVideoFrameCallback is missing)
  function animate() {
    requestAnimationFrame(animate);
    if (!source) { drawIdle(); return; }
    if (source.kind === 'demo') {
      if (!paused) source.demo.render();
      handleFrame(source.demo.canvas, source.demo.time);
      return;
    }
    if (video.readyState < 2) return;
    if (!('requestVideoFrameCallback' in HTMLVideoElement.prototype)) {
      handleFrame(video, source.kind === 'file' ? video.currentTime : performance.now() / 1000);
    } else if (paused || pickingCorners) {
      drawView(video, sourceSize()); // keep the view (and corner picking) responsive while paused
    }
  }

  function handleFrame(el, t) {
    const size = sourceSize();
    if (!size) return;
    drawView(el, size);
    if (paused) return;
    const now = performance.now();
    if (now - lastProcessWall < 1000 / settings.fps - 2) return;
    lastProcessWall = now;

    if (!pipeline || pipeline.key !== geometryKey()) pipeline = buildPipeline();
    if (!pipeline) return;
    ensureTracker();

    if (lastMediaT !== null && t < lastMediaT) tracker.reset(); // video looped or jumped back
    const dt = lastMediaT === null ? 0 : Math.max(0, Math.min(5, t - lastMediaT));
    lastMediaT = t;
    process(el, t, dt);
  }

  function process(el, t, dt) {
    const p = pipeline;
    workCtx.drawImage(el, 0, 0, p.ww, p.wh);
    const rgba = workCtx.getImageData(0, 0, p.ww, p.wh).data;
    SDT.warpRGB(rgba, p.map, p.planes);

    const bg = p.background;
    bg.update(p.planes, settings.glareLum, dt, 0.005);
    if (p.wasCapturing && !bg.capturing && bg.mode === 'captured') {
      Store.put('bg:' + p.key, bg.toJSON());
      p.gainTracker.reset();
    }
    p.wasCapturing = bg.capturing;
    if (!bg.ready) { drawTrough(p, null); updateBackgroundLabel(); return; }

    const useGain = settings.lightingCorrection && bg.mode === 'captured';
    const gain = useGain ? p.gainTracker.gain : 1;
    const m = SDT.measureFrame(p.planes, bg.planes, {
      width: p.outW, height: p.outH,
      channel: settings.channel, gain,
      glareLum: settings.glareLum, glareGrow: Math.round(settings.glareGrow),
      odThreshold: settings.odThreshold, lanes: Math.round(settings.lanes),
      scratch: p.scratch,
    });
    if (useGain) p.gainTracker.update(m.waterRatio, m.waterFraction, dt);
    const speed = tracker.push(t, m.profiles);

    const wall = Date.now() / 1000;
    odHistory.push([wall, m.meanOD, m.coverage]);
    while (odHistory.length && wall - odHistory[0][0] > 60) odHistory.shift();

    const density = SDT.applyCalibration(settings.calibration, m.meanOD);
    const avgDensity = densityAvg.push(wall, density);
    const avgOD = odAvg.push(wall, m.meanOD);
    const d = SDT.derive({ speedMs: speed, densityKgM3: density, avgDensityKgM3: avgDensity }, {
      crossSectionM2: settings.channelWidthM * settings.waterDepthM,
      tankVolumeM3: settings.tankVolumeM3,
      velocityFactor: settings.velocityFactor,
    });

    lastMeasure = m;
    latest = {
      wall, coverage: m.coverage, meanOD: m.meanOD, ignored: m.ignoredFraction, water: m.waterFraction,
      speed, laneSpeeds: tracker.laneSpeeds(), speedQuality: tracker.quality(), lag: tracker.lag,
      gain, channelOD: m.channelOD,
      density, avgDensity, avgOD, ...d,
    };
    if (wall - lastLogT >= 1) {
      const row = {
        wall, coverage: m.coverage, meanOD: m.meanOD, ignored: m.ignoredFraction, speed, density, avgDensity, avgOD,
        flowLmin: d.flowLmin, throughputKgMin: d.throughputKgMin, systemBiomassKg: d.systemBiomassKg, gain, speedQuality: latest.speedQuality,
      };
      log.push(row);
      pendingLog.push(row);
      lastLogT = wall;
      if (log.length > 86400) log.shift();
    }

    drawTrough(p, m);
    showReadings(latest);
    updateBackgroundLabel();
  }

  // save the log every 10 s so a reload or a sleeping phone does not lose it
  function flushLog() {
    if (!pendingLog.length) return;
    const rows = pendingLog;
    pendingLog = [];
    Store.appendLog(rows);
  }
  setInterval(flushLog, 10000);
  window.addEventListener('pagehide', flushLog);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushLog(); });

  // ---------------------------------------------------------------------
  // Drawing
  // ---------------------------------------------------------------------
  function drawIdle() {
    if (viewCanvas.dataset.idle) return;
    viewCanvas.dataset.idle = '1';
    viewCanvas.style.width = '';
    viewCtx.fillStyle = '#20262a';
    viewCtx.fillRect(0, 0, viewCanvas.width, viewCanvas.height);
    viewCtx.fillStyle = '#c9cfd3';
    viewCtx.font = '16px system-ui, sans-serif';
    viewCtx.fillText('Open a video, use the camera, or try the demo', 20, 40);
  }

  function drawView(el, size) {
    delete viewCanvas.dataset.idle;
    // fit inside the panel width and at most 60% of the window height (portrait phone video)
    const maxW = viewCanvas.parentElement.clientWidth || 640;
    const maxH = Math.max(240, Math.round(window.innerHeight * 0.6));
    const w = Math.round(Math.min(maxW, (maxH * size[0]) / size[1]));
    const h = Math.round((w * size[1]) / size[0]);
    if (viewCanvas.width !== w || viewCanvas.height !== h) { viewCanvas.width = w; viewCanvas.height = h; }
    viewCanvas.style.width = w + 'px';
    viewCtx.drawImage(el, 0, 0, w, h);

    const pts = pickingCorners || settings.corners;
    if (pts && pts.length) {
      viewCtx.strokeStyle = '#f0a020';
      viewCtx.fillStyle = '#f0a020';
      viewCtx.lineWidth = 2;
      viewCtx.beginPath();
      pts.forEach(([x, y], i) => (i ? viewCtx.lineTo(x * w, y * h) : viewCtx.moveTo(x * w, y * h)));
      if (pts.length === 4) viewCtx.closePath();
      viewCtx.stroke();
      viewCtx.font = 'bold 14px system-ui, sans-serif';
      pts.forEach(([x, y], i) => {
        viewCtx.beginPath(); viewCtx.arc(x * w, y * h, 5, 0, 6.283); viewCtx.fill();
        viewCtx.fillText(String(i + 1), x * w + 7, y * h - 7);
      });
      if (pts.length >= 2) {
        // flow-direction arrow along edge 1 -> 2
        const [x1, y1] = pts[0], [x2, y2] = pts[1];
        const mx = ((x1 + x2) / 2) * w, my = ((y1 + y2) / 2) * h;
        const ang = Math.atan2((y2 - y1) * h, (x2 - x1) * w);
        viewCtx.save(); viewCtx.translate(mx, my); viewCtx.rotate(ang);
        viewCtx.beginPath(); viewCtx.moveTo(-18, 0); viewCtx.lineTo(18, 0); viewCtx.lineTo(10, -6); viewCtx.moveTo(18, 0); viewCtx.lineTo(10, 6); viewCtx.stroke();
        viewCtx.restore();
      }
    }
  }

  function drawTrough(p, m) {
    const img = p.overlay.data;
    const { r, g, b } = p.planes;
    for (let i = 0; i < r.length; i++) {
      const j = i * 4;
      if (!m) { img[j] = Math.max(0, r[i]); img[j + 1] = Math.max(0, g[i]); img[j + 2] = Math.max(0, b[i]); img[j + 3] = 255; continue; }
      const c = m.classes[i];
      if (c === 2) { img[j] = 224; img[j + 1] = 64; img[j + 2] = 192; }
      else if (c === 1) {
        const a = Math.min(1, m.od[i] / 1.2); // stronger green = more layers
        img[j] = Math.round(201 * (1 - a) + 10 * a);
        img[j + 1] = Math.round(207 * (1 - a) + 150 * a);
        img[j + 2] = Math.round(211 * (1 - a) + 70 * a);
      } else { img[j] = 201; img[j + 1] = 207; img[j + 2] = 211; }
      img[j + 3] = 255;
    }
    troughCtx.putImageData(p.overlay, 0, 0);
    // lane separators
    const lanes = Math.round(settings.lanes);
    if (m && lanes > 1) {
      troughCtx.strokeStyle = 'rgba(255,255,255,0.7)';
      troughCtx.setLineDash([4, 4]);
      for (let l = 1; l < lanes; l++) {
        const y = Math.round((l * p.outH) / lanes) + 0.5;
        troughCtx.beginPath(); troughCtx.moveTo(0, y); troughCtx.lineTo(p.outW, y); troughCtx.stroke();
      }
      troughCtx.setLineDash([]);
    }
  }

  const fmt = (v, digits, unit) => (v === null || v === undefined || !isFinite(v) ? '–' : v.toFixed(digits) + (unit ? ' ' + unit : ''));

  function showReadings(r) {
    const cal = settings.calibration;
    if (cal) {
      $('vDensity').textContent = fmt(r.density, 1, 'kg/m³');
      const err = cal.looRmse !== null && cal.looRmse !== undefined ? ` · ±${cal.looRmse.toFixed(1)} kg/m³ typical error` : '';
      $('vDensitySub').textContent = `calibrated (${cal.n} samples)${err}`;
    } else {
      $('vDensity').textContent = fmt(r.meanOD * 100, 1, 'index');
      $('vDensitySub').textContent = 'not calibrated yet: relative index (OD × 100)';
    }
    $('vFlow').textContent = fmt(r.flowLmin, 1, 'L/min');
    $('vFlowSub').textContent = r.flowM3s === null
      ? 'waiting for speed'
      : `${fmt(r.flowM3s * 3600, 2, 'm³/h')} · cross-section ${fmt(settings.channelWidthM * settings.waterDepthM, 3, 'm²')}${settings.velocityFactor !== 1 ? ` · factor ${settings.velocityFactor}` : ''}`;
    const mins = Math.round(settings.avgWindowS / 60);
    if (cal) {
      $('vSystem').textContent = fmt(r.avgDensity, 1, 'kg/m³');
      $('vSystemSub').textContent = `≈ ${fmt(r.systemBiomassKg, 0, 'kg')} in ${settings.tankVolumeM3} m³ · ${mins} min average`;
    } else {
      $('vSystem').textContent = fmt(r.avgOD * 100, 1, 'index');
      $('vSystemSub').textContent = `${mins} min average · calibrate for kg`;
    }
    $('vCoverage').textContent = fmt(r.coverage * 100, 0, '%');
    $('vOD').textContent = fmt(r.meanOD, 3);
    $('vSpeed').textContent = r.speed === null ? '–' : `${fmt(Math.abs(r.speed) * 100, 1, 'cm/s')}${r.speed < 0 ? ' ←' : ''}`;
    $('vLanes').textContent = r.laneSpeeds && r.laneSpeeds.some((v) => v !== null)
      ? 'by lane: ' + r.laneSpeeds.map((v) => (v === null ? '–' : (Math.abs(v) * 100).toFixed(1))).join(' · ') + ' cm/s'
      : '';
    $('vThroughput').textContent = cal ? fmt(r.throughputKgMin, 2, 'kg/min') : '–';
    $('vIgnored').textContent = fmt(r.ignored * 100, 0, '%');
    $('vGain').textContent = r.gain !== 1 ? `light ${r.gain > 1 ? '+' : ''}${((r.gain - 1) * 100).toFixed(0)}% vs capture` : '';

    $('qSpeed').textContent = r.speedQuality === null ? '–' : fmt(r.speedQuality * 100, 0, '%');
    $('qLag').textContent = fmt(r.lag, 2, 's');
    $('qWater').textContent = fmt(r.water * 100, 0, '%');
    const co = r.channelOD;
    $('qChannels').textContent = `G ${co.green.toFixed(2)} · R ${co.red.toFixed(2)} · B ${co.blue.toFixed(2)} · all ${co.luminance.toFixed(2)}`;
    showWarnings(r);
  }

  function showWarnings(r) {
    const w = [];
    if (r.ignored > 0.2) w.push(`${Math.round(r.ignored * 100)}% of the area is glare. Shade the measuring area, tilt the camera slightly, or add a polarising filter.`);
    if (pipeline && pipeline.background.mode !== 'captured') w.push('Background is automatic. Capture the empty trough for more accurate density.');
    if (r.gain && Math.abs(r.gain - 1) > 0.25) w.push(`Light has changed ${Math.round(Math.abs(r.gain - 1) * 100)}% since the background was captured. Recapture it when the area is clear.`);
    if (settings.lightingCorrection && pipeline && pipeline.background.mode === 'captured' && r.water < 0.05) w.push('Almost no clear liner visible, so light changes cannot be corrected right now.');
    if (r.speedQuality !== null && r.speedQuality < 0.3) w.push('Few speed matches. The seaweed may be too uniform, too fast for the time gap, or glare is moving. Try fewer lanes, a fixed time gap, or shading.');
    if (r.speed === null && tracker && tracker.attempts.length > 20) w.push('No reliable speed yet. Check the measuring-area direction (corner 1 to 2 along the flow) and the maximum believable speed.');
    const co = r.channelOD;
    const best = Object.keys(co).reduce((a, b) => (co[b] > co[a] ? b : a), 'green');
    if (co[best] > 0.05 && co[settings.channel] < 0.7 * co[best]) w.push(`The ${best} channel shows the seaweed more strongly than ${settings.channel}. Consider switching the colour channel (then recalibrate).`);
    const cal = settings.calibration;
    if (cal && cal.channel && cal.channel !== settings.channel) w.push(`Calibration was made with the ${cal.channel} channel but ${settings.channel} is selected. Switch back or recalibrate.`);
    $('warnings').innerHTML = w.map((s) => `<li>${escapeHtml(s)}</li>`).join('');
  }

  function updateBackgroundLabel() {
    if (!pipeline) return;
    const bg = pipeline.background;
    $('vBackground').textContent = bg.capturing ? 'capturing…' : bg.mode === 'captured' ? (pipeline.restored ? 'captured (saved)' : 'captured empty trough') : 'automatic';
  }

  // chart refresh (1 Hz)
  setInterval(() => {
    const cal = settings.calibration;
    window.SDTChart.drawChart($('chartCanvas'), [
      { label: cal ? 'Density' : 'Density index', unit: cal ? 'kg/m³' : 'OD×100', color: '#0b6e6e', points: log.map((r) => [r.wall, cal ? r.density : r.meanOD * 100]) },
      { label: 'Flow', unit: 'L/min', color: '#c0602a', points: log.map((r) => [r.wall, r.flowLmin]) },
    ], 600);
    $('logCount').textContent = `${log.length} rows`;
  }, 1000);

  // ---------------------------------------------------------------------
  // Measuring area (4 corners)
  // ---------------------------------------------------------------------
  $('roiBtn').addEventListener('click', () => {
    if (!source) { alert('Open a video or the camera first.'); return; }
    pickingCorners = [];
    $('roiHint').hidden = false;
    $('roiBtn').classList.add('active');
  });

  $('roiResetBtn').addEventListener('click', () => {
    settings.corners = null;
    pickingCorners = null;
    $('roiHint').hidden = true;
    $('roiBtn').classList.remove('active');
    saveSettings();
    resetMeasurements();
  });

  viewCanvas.addEventListener('click', (e) => {
    if (!pickingCorners) return;
    const r = viewCanvas.getBoundingClientRect();
    pickingCorners.push([(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height]);
    if (pickingCorners.length === 4) {
      settings.corners = pickingCorners;
      pickingCorners = null;
      $('roiHint').hidden = true;
      $('roiBtn').classList.remove('active');
      saveSettings();
      resetMeasurements();
    }
  });

  // ---------------------------------------------------------------------
  // Background buttons
  // ---------------------------------------------------------------------
  $('bgCaptureBtn').addEventListener('click', () => {
    if (!pipeline) { alert('Start a video or the camera first.'); return; }
    pipeline.background.startCapture(Math.max(5, Math.round(settings.fps * 3)));
    pipeline.restored = false;
    updateBackgroundLabel();
  });
  $('bgAutoBtn').addEventListener('click', () => {
    if (!pipeline) return;
    pipeline.background.reset();
    pipeline.restored = false;
    pipeline.gainTracker.reset();
    Store.del('bg:' + pipeline.key);
    updateBackgroundLabel();
  });

  // ---------------------------------------------------------------------
  // Settings form
  // ---------------------------------------------------------------------
  const form = $('settingsForm');
  function fillForm() {
    for (const k of NUMERIC) if (form.elements[k]) form.elements[k].value = settings[k];
    for (const k of BOOLS) if (form.elements[k]) form.elements[k].checked = !!settings[k];
    for (const k of SELECTS) if (form.elements[k]) form.elements[k].value = settings[k];
    form.elements.lagSeconds.disabled = !!settings.adaptiveLag;
    $('crossSectionLabel').textContent = `Water cross-section = ${(settings.channelWidthM * settings.waterDepthM).toFixed(3)} m². Flow rate = seaweed speed × velocity factor × cross-section.`;
    $('modelSelect').value = settings.model;
  }
  form.addEventListener('change', () => {
    for (const k of NUMERIC) {
      const v = parseFloat(form.elements[k].value);
      if (isFinite(v) && (v > 0 || (ZERO_OK.includes(k) && v === 0))) settings[k] = v;
    }
    for (const k of BOOLS) settings[k] = form.elements[k].checked;
    for (const k of SELECTS) settings[k] = form.elements[k].value;
    densityAvg.windowSeconds = settings.avgWindowS;
    odAvg.windowSeconds = settings.avgWindowS;
    saveSettings();
    fillForm();
  });
  form.addEventListener('submit', (e) => e.preventDefault());

  $('exportBtn').addEventListener('click', () => {
    download(new Blob([JSON.stringify(settings, null, 2)], { type: 'application/json' }), 'seaweed-tracker-settings.json');
  });
  $('importInput').addEventListener('change', async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    try {
      const obj = JSON.parse(await f.text());
      settings = Object.assign({}, DEFAULTS, obj);
      saveSettings();
      fillForm();
      renderSamples();
      resetMeasurements();
    } catch (err) {
      alert('That file is not a settings export: ' + err.message);
    }
    e.target.value = '';
  });
  $('resetSettingsBtn').addEventListener('click', () => {
    if (!confirm('Reset all settings to defaults? Calibration samples and the fitted curve are kept.')) return;
    settings = Object.assign({}, DEFAULTS, { samples: settings.samples, calibration: settings.calibration, model: settings.model });
    saveSettings();
    fillForm();
    resetMeasurements();
  });

  // ---------------------------------------------------------------------
  // Calibration
  // ---------------------------------------------------------------------
  function renderSamples() {
    const body = $('samplesBody');
    body.innerHTML = '';
    settings.samples.forEach((s, i) => {
      const tr = document.createElement('tr');
      const dens = sampleDensity(s);
      tr.innerHTML = `<td>${new Date(s.time).toLocaleString()}</td><td>${s.od.toFixed(3)}${s.channel && s.channel !== 'green' ? ' (' + s.channel + ')' : ''}</td>
        <td><input type="number" step="0.001" min="0" data-k="weightKg" value="${s.weightKg ?? ''}"></td>
        <td><input type="number" step="0.1" min="0" data-k="volumeL" value="${s.volumeL ?? ''}"></td>
        <td>${dens === null ? '–' : dens.toFixed(1)}</td>
        <td><button class="btn small secondary" data-del>Delete</button></td>`;
      tr.querySelectorAll('input').forEach((inp) => inp.addEventListener('change', () => {
        const v = parseFloat(inp.value);
        s[inp.dataset.k] = isFinite(v) ? v : null;
        saveSettings();
        renderSamples();
      }));
      tr.querySelector('[data-del]').addEventListener('click', () => {
        settings.samples.splice(i, 1);
        saveSettings();
        renderSamples();
      });
      body.appendChild(tr);
    });
    const cal = settings.calibration;
    $('calStatus').textContent = cal
      ? `Calibrated: ${describeCal(cal)} · R² ${cal.r2 === null || cal.r2 === undefined ? 'n/a' : cal.r2.toFixed(3)} · fit error ±${fmt(cal.rmse, 1)} kg/m³ · leave-one-out error ±${fmt(cal.looRmse, 1)} kg/m³ · ${cal.n} samples (${cal.channel || 'green'} channel).`
      : 'Not calibrated: readings are a relative index until you fit samples.';
    window.SDTChart.drawCalibration($('calCanvas'), calPoints(), cal, (od) => SDT.applyCalibration(cal, od));
  }

  function calPoints() {
    return settings.samples.map((s) => ({ od: s.od, densityKgM3: sampleDensity(s) })).filter((p) => p.densityKgM3 !== null);
  }

  function sampleDensity(s) {
    if (!(s.weightKg >= 0) || !(s.volumeL > 0)) return null;
    return s.weightKg / (s.volumeL / 1000);
  }

  function describeCal(c) {
    if (c.model === 'power') return `density = ${c.a.toFixed(2)} × OD^${c.b.toFixed(2)}`;
    if (c.model === 'linear-offset') return `density = ${c.a.toFixed(2)} × OD + ${c.b.toFixed(2)}`;
    return `density = ${c.a.toFixed(2)} × OD`;
  }

  $('sampleBtn').addEventListener('click', () => {
    // average OD over the last few seconds, matching the moment of scooping
    const now = Date.now() / 1000;
    const recent = odHistory.filter(([t]) => now - t <= settings.sampleWindowS);
    if (!recent.length) { alert('No readings yet. Start a video or the camera first.'); return; }
    const od = recent.reduce((a, r) => a + r[1], 0) / recent.length;
    const coverage = recent.reduce((a, r) => a + r[2], 0) / recent.length;
    settings.samples.push({ time: Date.now(), od, coverage, channel: settings.channel, weightKg: null, volumeL: null });
    saveSettings();
    renderSamples();
  });

  $('modelSelect').addEventListener('change', (e) => { settings.model = e.target.value; saveSettings(); });

  $('fitBtn').addEventListener('click', () => {
    const others = settings.samples.filter((s) => (s.channel || 'green') !== settings.channel).length;
    const pts = settings.samples.filter((s) => (s.channel || 'green') === settings.channel)
      .map((s) => ({ od: s.od, densityKgM3: sampleDensity(s) })).filter((p) => p.densityKgM3 !== null);
    const cal = SDT.fitCalibration(pts, settings.model);
    if (!cal) { alert('Not enough complete samples for this model. Enter wet weight and volume for at least 2 samples taken with the current colour channel.'); return; }
    cal.channel = settings.channel;
    settings.calibration = cal;
    saveSettings();
    densityAvg.reset();
    renderSamples();
    if (others) alert(`${others} sample(s) taken with a different colour channel were left out of the fit.`);
  });

  $('uncalBtn').addEventListener('click', () => {
    settings.calibration = null;
    saveSettings();
    densityAvg.reset();
    renderSamples();
  });

  // ---------------------------------------------------------------------
  // Log export
  // ---------------------------------------------------------------------
  $('csvBtn').addEventListener('click', () => {
    const cols = ['time', 'coverage_pct', 'optical_density', 'density_kg_m3', 'speed_m_s', 'flow_l_min', 'throughput_kg_min', 'avg_density_kg_m3', 'avg_optical_density', 'system_biomass_kg', 'ignored_pct', 'light_gain', 'speed_quality_pct'];
    const val = (v, d) => (v === null || v === undefined || !isFinite(v) ? '' : v.toFixed(d));
    const lines = [cols.join(',')].concat(log.map((r) => [
      new Date(r.wall * 1000).toISOString(), val(r.coverage * 100, 2), val(r.meanOD, 4), val(r.density, 3), val(r.speed, 4),
      val(r.flowLmin, 2), val(r.throughputKgMin, 3), val(r.avgDensity, 3), val(r.avgOD, 4), val(r.systemBiomassKg, 1),
      val(r.ignored * 100, 1), val(r.gain, 3), val(r.speedQuality === null || r.speedQuality === undefined ? null : r.speedQuality * 100, 0),
    ].join(',')));
    download(new Blob([lines.join('\n')], { type: 'text/csv' }), `seaweed-log-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.csv`);
  });
  $('clearLogBtn').addEventListener('click', () => {
    if (!confirm('Delete all logged readings on this device?')) return;
    log = [];
    pendingLog = [];
    Store.clearLog();
  });

  function download(blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  // ---------------------------------------------------------------------
  // Start-up
  // ---------------------------------------------------------------------
  fillForm();
  renderSamples();
  requestAnimationFrame(animate);

  // restore the saved log (last 7 days)
  Store.trimLog(LOG_MAX_AGE).then(() => Store.readLog()).then((rows) => {
    if (rows && rows.length) {
      log = rows.concat(log).slice(-86400);
      lastLogT = log[log.length - 1].wall;
    }
  });

  // offline support / install as an app (only over http(s))
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }

  // expose for debugging / automated smoke tests
  window.SDTApp = {
    get latest() { return latest; },
    get log() { return log; },
    get settings() { return settings; },
    get pipeline() { return pipeline; },
  };
})();
