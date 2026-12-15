/* Seaweed Density Tracker - browser app wiring (UI, sources, processing loop). */
(function () {
  'use strict';

  const SDT = window.SDT;
  const $ = (id) => document.getElementById(id);
  const STORE_KEY = 'sdt-settings-v1';

  // ---------------------------------------------------------------------
  // Settings and persistence
  // ---------------------------------------------------------------------
  const DEFAULTS = {
    roiLengthM: 1.0,      // real length of the measuring area along the trough
    roiWidthM: 0.6,       // real width across the trough
    channelWidthM: 0.6,   // water width (cross-section)
    waterDepthM: 0.2,     // water depth (cross-section)
    tankVolumeM3: 1.0,
    avgWindowS: 300,
    odThreshold: 0.12,
    glareLum: 250,
    lagSeconds: 0.5,
    fps: 8,
    corners: null,        // [[x,y] x4] normalised 0-1 in source frame
    samples: [],          // calibration samples
    calibration: null,
    model: 'linear',
  };

  const NUMERIC = ['roiLengthM', 'roiWidthM', 'channelWidthM', 'waterDepthM', 'tankVolumeM3', 'avgWindowS', 'odThreshold', 'glareLum', 'lagSeconds', 'fps'];

  function loadSettings() {
    try {
      return Object.assign({}, DEFAULTS, JSON.parse(localStorage.getItem(STORE_KEY) || '{}'));
    } catch (e) {
      return Object.assign({}, DEFAULTS);
    }
  }
  function saveSettings() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(settings)); } catch (e) { /* storage may be blocked on file:// */ }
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

  let source = null;        // { kind: 'file'|'camera'|'demo', el, demo, label }
  let paused = false;
  let pickingCorners = null; // array while user is clicking corners
  let pipeline = null;       // rebuilt when geometry changes
  let lastProcess = 0;
  let lastLogT = 0;
  let lastMediaT = null;
  let latest = null;
  const odHistory = [];      // [t, meanOD] for sampling
  const log = [];            // rows for CSV / chart
  let densityAvg = new SDT.RollingMean(settings.avgWindowS);
  let odAvg = new SDT.RollingMean(settings.avgWindowS);
  let speedTracker = null;
  let background = null;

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
  }

  function setSource(s) {
    source = s;
    paused = false;
    $('pauseBtn').disabled = false;
    $('pauseBtn').textContent = 'Pause';
    $('sourceLabel').textContent = s.label;
    resetMeasurements(true);
  }

  $('fileInput').addEventListener('change', (e) => {
    const f = e.target.files[0];
    if (!f) return;
    stopSource();
    video.srcObject = null;
    video.src = URL.createObjectURL(f);
    video.loop = true;
    video.play();
    setSource({ kind: 'file', el: video, label: f.name });
    e.target.value = '';
  });

  $('cameraBtn').addEventListener('click', async () => {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      alert('Camera access needs the page to be opened over HTTPS (for example the GitHub Pages link) or from this computer.');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      });
      stopSource();
      video.srcObject = stream;
      video.loop = false;
      await video.play();
      lockCameraSettings(stream);
      setSource({ kind: 'camera', el: video, stream, label: 'Camera' });
    } catch (err) {
      alert('Could not open the camera: ' + err.message);
    }
  });

  // Ask the phone to stop auto-adjusting exposure/white balance/focus where supported,
  // so brightness does not drift between frames.
  function lockCameraSettings(stream) {
    const track = stream.getVideoTracks()[0];
    if (!track || !track.getCapabilities) return;
    setTimeout(async () => {
      const caps = track.getCapabilities();
      const adv = {};
      if (caps.exposureMode && caps.exposureMode.includes('manual')) adv.exposureMode = 'manual';
      if (caps.whiteBalanceMode && caps.whiteBalanceMode.includes('manual')) adv.whiteBalanceMode = 'manual';
      if (caps.focusMode && caps.focusMode.includes('manual')) adv.focusMode = 'manual';
      if (Object.keys(adv).length) {
        try { await track.applyConstraints({ advanced: [adv] }); } catch (e) { /* not supported */ }
      }
    }, 2500); // let auto exposure settle first
  }

  $('demoBtn').addEventListener('click', () => {
    stopSource();
    const demo = new window.SDTDemo.DemoSource({ speedMs: 0.04 });
    // Demo view is exactly 1 m x 0.42 m
    settings.roiLengthM = 1.0;
    settings.roiWidthM = +(demo.height * demo.metresPerPixel).toFixed(2);
    settings.corners = null;
    saveSettings();
    fillForm();
    setSource({ kind: 'demo', demo, el: demo.canvas, label: 'Demo (true seaweed speed 0.040 m/s)' });
  });

  $('pauseBtn').addEventListener('click', () => {
    paused = !paused;
    $('pauseBtn').textContent = paused ? 'Resume' : 'Pause';
    if (source && source.kind === 'file') paused ? video.pause() : video.play();
  });

  function sourceSize() {
    if (!source) return null;
    if (source.kind === 'demo') return [source.demo.width, source.demo.height];
    if (!video.videoWidth) return null;
    return [video.videoWidth, video.videoHeight];
  }

  function sourceTime() {
    if (source.kind === 'file') return video.currentTime;
    if (source.kind === 'demo') return source.demo.time;
    return performance.now() / 1000;
  }

  // ---------------------------------------------------------------------
  // Geometry / pipeline
  // ---------------------------------------------------------------------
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
    background = new SDT.Background(n);
    speedTracker = new SDT.SpeedTracker({ metresPerPixel: settings.roiLengthM / outW, lagSeconds: settings.lagSeconds });
    return {
      key: [ww, wh, JSON.stringify(settings.corners), settings.roiLengthM, settings.roiWidthM, settings.lagSeconds].join('|'),
      ww, wh, outW, outH, map,
      lum: new Float32Array(n),
      classes: new Uint8Array(n),
      od: new Float32Array(n),
      overlay: troughCtx.createImageData(outW, outH),
    };
  }

  function pipelineKey() {
    const size = sourceSize();
    if (!size) return null;
    const scale = Math.min(1, MAX_WORK / Math.max(size[0], size[1]));
    return [Math.round(size[0] * scale), Math.round(size[1] * scale), JSON.stringify(settings.corners), settings.roiLengthM, settings.roiWidthM, settings.lagSeconds].join('|');
  }

  function resetMeasurements(keepLog) {
    pipeline = null;
    densityAvg = new SDT.RollingMean(settings.avgWindowS);
    odAvg = new SDT.RollingMean(settings.avgWindowS);
    odHistory.length = 0;
    lastMediaT = null;
    latest = null;
    if (!keepLog) log.length = 0;
  }

  // ---------------------------------------------------------------------
  // Main loop
  // ---------------------------------------------------------------------
  function frame() {
    requestAnimationFrame(frame);
    if (!source) { drawIdle(); return; }
    const el = source.kind === 'demo' ? source.demo.render() : video;
    if (source.kind !== 'demo' && video.readyState < 2) return;
    const size = sourceSize();
    if (!size) return;

    drawView(el, size);

    if (paused) return;
    const now = performance.now();
    if (now - lastProcess < 1000 / settings.fps) return;
    lastProcess = now;

    if (!pipeline || pipeline.key !== pipelineKey()) pipeline = buildPipeline();
    if (!pipeline) return;

    const t = sourceTime();
    if (lastMediaT !== null && t < lastMediaT) {
      // video looped or jumped back: restart speed tracking (history stays)
      speedTracker.reset();
    }
    const dt = lastMediaT === null ? 0 : Math.max(0, t - lastMediaT);
    lastMediaT = t;

    process(el, t, dt);
  }

  function process(el, t, dt) {
    const p = pipeline;
    workCtx.drawImage(el, 0, 0, p.ww, p.wh);
    const rgba = workCtx.getImageData(0, 0, p.ww, p.wh).data;
    SDT.warpLuminance(rgba, p.map, p.lum);

    background.update(p.lum, settings.glareLum, dt, 0.005);
    if (background.capturing || !background.values) { drawTrough(p, null); updateBackgroundLabel(); return; }

    const m = SDT.measureFrame(p.lum, background.values, {
      width: p.outW, height: p.outH,
      glareLum: settings.glareLum, odThreshold: settings.odThreshold,
      classOut: p.classes, odOut: p.od,
    });
    const speed = speedTracker.push(t, m.profile);

    const wall = Date.now() / 1000;
    odHistory.push([wall, m.meanOD]);
    while (odHistory.length && wall - odHistory[0][0] > 30) odHistory.shift();

    const density = SDT.applyCalibration(settings.calibration, m.meanOD);
    const avgDensity = densityAvg.push(wall, density);
    const avgOD = odAvg.push(wall, m.meanOD);
    const d = SDT.derive({ speedMs: speed, densityKgM3: density, avgDensityKgM3: avgDensity }, {
      crossSectionM2: settings.channelWidthM * settings.waterDepthM,
      tankVolumeM3: settings.tankVolumeM3,
    });

    latest = { wall, coverage: m.coverage, meanOD: m.meanOD, ignored: m.ignoredFraction, speed, density, avgDensity, avgOD, ...d };
    if (wall - lastLogT >= 1) { log.push(latest); lastLogT = wall; if (log.length > 86400) log.shift(); }

    drawTrough(p, m);
    showReadings(latest);
    updateBackgroundLabel();
  }

  // ---------------------------------------------------------------------
  // Drawing
  // ---------------------------------------------------------------------
  function drawIdle() {
    viewCtx.fillStyle = '#20262a';
    viewCtx.fillRect(0, 0, viewCanvas.width, viewCanvas.height);
    viewCtx.fillStyle = '#c9cfd3';
    viewCtx.font = '16px system-ui, sans-serif';
    viewCtx.fillText('Open a video, use the camera, or try the demo', 20, 40);
  }

  function drawView(el, size) {
    // fit inside the panel width and at most 60% of the window height (portrait phone video)
    const maxW = viewCanvas.parentElement.clientWidth || 640;
    const maxH = Math.max(240, Math.round(window.innerHeight * 0.6));
    const w = Math.round(Math.min(maxW, (maxH * size[0]) / size[1]));
    const h = Math.round((w * size[1]) / size[0]);
    viewCanvas.style.width = w + 'px';
    if (viewCanvas.width !== w || viewCanvas.height !== h) { viewCanvas.width = w; viewCanvas.height = h; }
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
    for (let i = 0; i < p.lum.length; i++) {
      const j = i * 4;
      const l = Math.max(0, p.lum[i]);
      if (!m) { img[j] = img[j + 1] = img[j + 2] = l; img[j + 3] = 255; continue; }
      const c = p.classes[i];
      if (c === 2) { img[j] = 224; img[j + 1] = 64; img[j + 2] = 192; }
      else if (c === 1) {
        const a = Math.min(1, p.od[i] / 1.2); // stronger green = more layers
        img[j] = Math.round(201 * (1 - a) + 10 * a);
        img[j + 1] = Math.round(207 * (1 - a) + 150 * a);
        img[j + 2] = Math.round(211 * (1 - a) + 70 * a);
      } else { img[j] = 201; img[j + 1] = 207; img[j + 2] = 211; }
      img[j + 3] = 255;
    }
    troughCtx.putImageData(p.overlay, 0, 0);
  }

  const fmt = (v, digits, unit) => (v === null || v === undefined || !isFinite(v) ? '–' : v.toFixed(digits) + (unit ? ' ' + unit : ''));

  function showReadings(r) {
    const cal = settings.calibration;
    if (cal) {
      $('vDensity').textContent = fmt(r.density, 1, 'kg/m³');
      $('vDensitySub').textContent = `calibrated (${cal.model}, ${cal.n} samples)`;
    } else {
      $('vDensity').textContent = fmt(r.meanOD * 100, 1, 'index');
      $('vDensitySub').textContent = 'not calibrated yet: relative index (OD × 100)';
    }
    $('vFlow').textContent = fmt(r.flowLmin, 1, 'L/min');
    $('vFlowSub').textContent = r.flowM3s === null ? 'waiting for speed' : `${fmt(r.flowM3s * 3600, 2, 'm³/h')} · cross-section ${fmt(settings.channelWidthM * settings.waterDepthM, 3, 'm²')}`;
    if (cal) {
      $('vSystem').textContent = fmt(r.avgDensity, 1, 'kg/m³');
      $('vSystemSub').textContent = `≈ ${fmt(r.systemBiomassKg, 0, 'kg')} in ${settings.tankVolumeM3} m³ · ${Math.round(settings.avgWindowS / 60)} min average`;
    } else {
      $('vSystem').textContent = fmt(r.avgOD * 100, 1, 'index');
      $('vSystemSub').textContent = `${Math.round(settings.avgWindowS / 60)} min average · calibrate for kg`;
    }
    $('vCoverage').textContent = fmt(r.coverage * 100, 0, '%');
    $('vOD').textContent = fmt(r.meanOD, 3);
    $('vSpeed').textContent = r.speed === null ? '–' : `${fmt(Math.abs(r.speed) * 100, 1, 'cm/s')}${r.speed < 0 ? ' ←' : ''}`;
    $('vThroughput').textContent = cal ? fmt(r.throughputKgMin, 2, 'kg/min') : '–';
    $('vIgnored').textContent = fmt(r.ignored * 100, 0, '%');
  }

  function updateBackgroundLabel() {
    if (!background) return;
    $('vBackground').textContent = background.capturing ? 'capturing…' : background.mode === 'captured' ? 'captured empty trough' : 'automatic';
  }

  // chart refresh (1 Hz)
  setInterval(() => {
    const cal = settings.calibration;
    const densitySeries = log.map((r) => [r.wall, cal ? r.density : r.meanOD * 100]);
    const flowSeries = log.map((r) => [r.wall, r.flowLmin]);
    window.SDTChart.drawChart($('chartCanvas'), [
      { label: cal ? 'Density' : 'Density index', unit: cal ? 'kg/m³' : 'OD×100', color: '#0b6e6e', points: densitySeries },
      { label: 'Flow', unit: 'L/min', color: '#c0602a', points: flowSeries },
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
    resetMeasurements(true);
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
      resetMeasurements(true);
    }
  });

  // ---------------------------------------------------------------------
  // Background buttons
  // ---------------------------------------------------------------------
  $('bgCaptureBtn').addEventListener('click', () => {
    if (!background) { alert('Start a video or the camera first.'); return; }
    background.startCapture(Math.max(5, Math.round(settings.fps * 3)));
    updateBackgroundLabel();
  });
  $('bgAutoBtn').addEventListener('click', () => { if (background) background.reset(); updateBackgroundLabel(); });

  // ---------------------------------------------------------------------
  // Settings form
  // ---------------------------------------------------------------------
  const form = $('settingsForm');
  function fillForm() {
    for (const k of NUMERIC) if (form.elements[k]) form.elements[k].value = settings[k];
    $('crossSectionLabel').textContent = `Water cross-section = ${(settings.channelWidthM * settings.waterDepthM).toFixed(3)} m². Flow rate = seaweed speed × cross-section.`;
    $('modelSelect').value = settings.model;
  }
  form.addEventListener('change', () => {
    for (const k of NUMERIC) {
      const v = parseFloat(form.elements[k].value);
      if (isFinite(v) && v > 0) settings[k] = v;
    }
    densityAvg.windowSeconds = settings.avgWindowS;
    odAvg.windowSeconds = settings.avgWindowS;
    saveSettings();
    fillForm();
  });
  form.addEventListener('submit', (e) => e.preventDefault());

  // ---------------------------------------------------------------------
  // Calibration
  // ---------------------------------------------------------------------
  function renderSamples() {
    const body = $('samplesBody');
    body.innerHTML = '';
    settings.samples.forEach((s, i) => {
      const tr = document.createElement('tr');
      const dens = sampleDensity(s);
      tr.innerHTML = `<td>${new Date(s.time).toLocaleTimeString()}</td><td>${s.od.toFixed(3)}</td>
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
      ? `Calibrated: ${describeCal(cal)} · R² ${cal.r2 === null ? 'n/a' : cal.r2.toFixed(3)} from ${cal.n} samples.`
      : 'Not calibrated: readings are a relative index until you fit samples.';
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
    // average OD over the last 5 seconds, matching the moment of scooping
    const now = Date.now() / 1000;
    const recent = odHistory.filter(([t]) => now - t <= 5).map(([, v]) => v);
    if (!recent.length) { alert('No readings yet. Start a video or the camera first.'); return; }
    const od = recent.reduce((a, b) => a + b, 0) / recent.length;
    settings.samples.push({ time: Date.now(), od, weightKg: null, volumeL: null });
    saveSettings();
    renderSamples();
  });

  $('modelSelect').addEventListener('change', (e) => { settings.model = e.target.value; saveSettings(); });

  $('fitBtn').addEventListener('click', () => {
    const pts = settings.samples.map((s) => ({ od: s.od, densityKgM3: sampleDensity(s) })).filter((p) => p.densityKgM3 !== null);
    const cal = SDT.fitCalibration(pts, settings.model);
    if (!cal) { alert('Not enough complete samples for this model. Enter wet weight and volume for at least 2 samples.'); return; }
    settings.calibration = cal;
    saveSettings();
    densityAvg.reset();
    renderSamples();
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
    const cols = ['time', 'coverage_pct', 'optical_density', 'density_kg_m3', 'speed_m_s', 'flow_l_min', 'throughput_kg_min', 'avg_density_kg_m3', 'avg_optical_density', 'system_biomass_kg', 'ignored_pct'];
    const val = (v, d) => (v === null || v === undefined || !isFinite(v) ? '' : v.toFixed(d));
    const lines = [cols.join(',')].concat(log.map((r) => [
      new Date(r.wall * 1000).toISOString(), val(r.coverage * 100, 2), val(r.meanOD, 4), val(r.density, 3), val(r.speed, 4),
      val(r.flowLmin, 2), val(r.throughputKgMin, 3), val(r.avgDensity, 3), val(r.avgOD, 4), val(r.systemBiomassKg, 1), val(r.ignored * 100, 1),
    ].join(',')));
    const blob = new Blob([lines.join('\n')], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `seaweed-log-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });
  $('clearLogBtn').addEventListener('click', () => { log.length = 0; });

  // ---------------------------------------------------------------------
  fillForm();
  renderSamples();
  requestAnimationFrame(frame);

  // expose for debugging / automated smoke tests
  window.SDTApp = { get latest() { return latest; }, get log() { return log; }, get settings() { return settings; } };
})();
