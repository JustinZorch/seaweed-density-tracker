const test = require('node:test');
const assert = require('node:assert/strict');
const SDT = require('../js/core.js');

const close = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg || ''} expected ${b}, got ${a}`);

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/** Uniform planes of size w x h. */
function planes(w, h, rgb) {
  const p = SDT.makePlanes(w * h);
  p.r.fill(rgb[0]); p.g.fill(rgb[1]); p.b.fill(rgb[2]);
  return p;
}
function paint(p, w, box, rgb) {
  for (let y = box.y0; y < box.y1; y++) for (let x = box.x0; x < box.x1; x++) {
    const i = y * w + x;
    p.r[i] = rgb[0]; p.g[i] = rgb[1]; p.b[i] = rgb[2];
  }
}
const LINER = [200, 200, 200];
// red seaweed: absorbs green strongly (green transmits 10% -> OD 1), red weakly
const WEED_G_OD1 = [100, 20, 40];

// ---------------------------------------------------------------------------
// geometry
// ---------------------------------------------------------------------------

test('homography maps the four corners exactly', () => {
  const from = [[0, 0], [99, 0], [99, 49], [0, 49]];
  const to = [[10, 20], [200, 30], [180, 150], [5, 140]];
  const H = SDT.homography(from, to);
  for (let i = 0; i < 4; i++) {
    const [x, y] = SDT.applyH(H, from[i][0], from[i][1]);
    close(x, to[i][0], 1e-6);
    close(y, to[i][1], 1e-6);
  }
});

test('warp map of an axis-aligned rectangle is a crop', () => {
  const map = SDT.buildWarpMap([[10, 5], [19, 5], [19, 9], [10, 9]], 40, 20, 10, 5);
  assert.equal(map[0], 5 * 40 + 10);
  assert.equal(map[map.length - 1], 9 * 40 + 19);
});

test('warpRGB samples channels and marks outside pixels', () => {
  const rgba = new Uint8ClampedArray([1, 2, 3, 255, 4, 5, 6, 255]);
  const p = SDT.warpRGB(rgba, Int32Array.from([1, -1]), SDT.makePlanes(2));
  assert.deepEqual([p.r[0], p.g[0], p.b[0]], [4, 5, 6]);
  assert.equal(p.r[1], -1);
});

// ---------------------------------------------------------------------------
// measurement
// ---------------------------------------------------------------------------

test('coverage and optical density of a known scene (green channel)', () => {
  const w = 100, h = 20;
  const img = planes(w, h, LINER);
  paint(img, w, { x0: 0, x1: 25, y0: 0, y1: 20 }, WEED_G_OD1);
  const m = SDT.measureFrame(img, planes(w, h, LINER), { width: w, height: h, channel: 'green', glareGrow: 0 });
  close(m.coverage, 0.25, 1e-9, 'coverage');
  close(m.meanOD, 0.25, 1e-6, 'mean OD');
  close(m.profiles[0][0], 1, 1e-6);
  close(m.profiles[0][99], 0, 1e-6);
  assert.ok(m.channelOD.green > m.channelOD.red, 'red seaweed shows most in green');
  assert.ok(m.channelOD.green > m.channelOD.luminance);
});

test('green channel gives more signal than luminance for red seaweed', () => {
  const w = 10, h = 10;
  const img = planes(w, h, [190, 140, 170]); // faint red frond everywhere
  const bg = planes(w, h, LINER);
  const g = SDT.measureFrame(img, bg, { width: w, height: h, channel: 'green' });
  const l = SDT.measureFrame(img, bg, { width: w, height: h, channel: 'luminance' });
  assert.equal(g.coverage, 1, 'detected in green');
  assert.equal(l.coverage, 0, 'too faint in luminance');
});

test('glare pixels are ignored and the glare mask grows by one pixel', () => {
  const w = 20, h = 20;
  const img = planes(w, h, LINER);
  paint(img, w, { x0: 8, x1: 12, y0: 8, y1: 12 }, [252, 252, 252]); // saturated 4x4 glint
  const bg = planes(w, h, LINER);
  const m0 = SDT.measureFrame(img, bg, { width: w, height: h, glareGrow: 0 });
  close(m0.ignoredFraction, 16 / 400, 1e-9);
  const m1 = SDT.measureFrame(img, bg, { width: w, height: h, glareGrow: 1 });
  close(m1.ignoredFraction, 36 / 400, 1e-9, 'grown to 6x6');
});

test('pixels brighter than the liner count as glare even below saturation', () => {
  const img = planes(4, 1, LINER);
  paint(img, 4, { x0: 1, x1: 2, y0: 0, y1: 1 }, [235, 235, 235]);
  const m = SDT.measureFrame(img, planes(4, 1, LINER), { width: 4, height: 1, glareGrow: 0 });
  assert.equal(m.classes[1], 2);
  close(m.ignoredFraction, 0.25, 1e-9);
});

test('stacked layers raise OD after coverage saturates', () => {
  const w = 10, h = 10, bg = planes(w, h, LINER);
  const one = SDT.measureFrame(planes(w, h, [150, 100, 120]), bg, { width: w, height: h });
  const two = SDT.measureFrame(planes(w, h, [112.5, 50, 72]), bg, { width: w, height: h });
  assert.equal(one.coverage, 1);
  assert.equal(two.coverage, 1);
  close(two.meanOD / one.meanOD, 2, 1e-6, 'two layers = twice the OD');
});

test('lighting gain corrects a darker scene after background capture', () => {
  const w = 40, h = 10;
  const bg = planes(w, h, LINER);
  // light dropped by 20%: liner now 160, seaweed (OD 0.5 in green) also 20% darker
  const img = planes(w, h, [160, 160, 160]);
  const weedG = 200 * Math.pow(10, -0.5) * 0.8;
  paint(img, w, { x0: 0, x1: 20, y0: 0, y1: 10 }, [150, weedG, 100]);

  const raw = SDT.measureFrame(img, bg, { width: w, height: h, odThreshold: 0.05, glareGrow: 0 });
  assert.ok(raw.coverage > 0.99, 'without correction the darker liner reads as seaweed');
  const probe = SDT.measureFrame(img, bg, { width: w, height: h, odThreshold: 0.12, glareGrow: 0 });
  close(probe.waterRatio, 0.8, 1e-6, 'clear water reveals the light change');

  const gt = new SDT.GainTracker({ timeConstant: 1 });
  for (let k = 0; k < 50; k++) gt.update(probe.waterRatio, probe.waterFraction, 0.5);
  close(gt.gain, 0.8, 1e-3);
  const fixed = SDT.measureFrame(img, bg, { width: w, height: h, gain: gt.gain, odThreshold: 0.05, glareGrow: 0 });
  close(fixed.coverage, 0.5, 1e-9, 'coverage correct after gain');
  close(fixed.meanOD, 0.25, 1e-3, 'OD correct after gain');
});

test('gain holds when there is too little clear water to judge', () => {
  const gt = new SDT.GainTracker();
  gt.update(0.5, 0.01, 1);
  assert.equal(gt.gain, 1);
});

test('lanes split the view across the trough', () => {
  const w = 10, h = 8;
  const img = planes(w, h, LINER);
  paint(img, w, { x0: 0, x1: 10, y0: 0, y1: 2 }, WEED_G_OD1); // only the first lane
  const m = SDT.measureFrame(img, planes(w, h, LINER), { width: w, height: h, lanes: 4, glareGrow: 0 });
  assert.equal(m.profiles.length, 4);
  close(m.profiles[0][5], 1, 1e-6);
  close(m.profiles[3][5], 0, 1e-6);
});

// ---------------------------------------------------------------------------
// speed
// ---------------------------------------------------------------------------

test('profileShift finds a known sub-pixel shift', () => {
  const n = 200;
  const f = (x) => Math.sin(x / 7) + 0.5 * Math.sin(x / 3.1) + (x % 37 < 5 ? 1 : 0);
  const a = new Float32Array(n), b = new Float32Array(n);
  for (let x = 0; x < n; x++) { a[x] = f(x); b[x] = f(x - 12); }
  const r = SDT.profileShift(a, b, 40);
  close(r.shift, 12, 0.3);
  assert.ok(r.score > 0.95);
  close(SDT.profileShift(b, a, 40).shift, -12, 0.3);
});

test('profileShift returns null for a flat profile', () => {
  assert.equal(SDT.profileShift(new Float32Array(100), new Float32Array(100), 20), null);
});

/** Runs a SpeedTracker over 4 lanes of moving profiles. */
function runTracker(opts, speed, frames, dtFrame, laneFn) {
  const w = 240, metresPerPixel = 1 / w;
  const tracker = new SDT.SpeedTracker(Object.assign({ metresPerPixel }, opts));
  let est = null;
  for (let k = 0; k < frames; k++) {
    const t = k * dtFrame;
    const off = (speed * t) / metresPerPixel;
    const lanes = [];
    for (let l = 0; l < 4; l++) {
      const p = new Float32Array(w);
      for (let x = 0; x < w; x++) p[x] = laneFn(x - off, t, l, x);
      lanes.push(p);
    }
    est = tracker.push(t, lanes);
  }
  return { est, tracker };
}
const texture = (u, l) => Math.max(0, Math.sin(u / 9 + l)) + (((u % 53) + 53) % 53 < 8 ? 0.7 : 0) + 0.4 * Math.max(0, Math.sin(u / 23.7 + 2 * l));

test('SpeedTracker recovers speed of moving texture', () => {
  const { est, tracker } = runTracker({}, 0.05, 80, 0.1, (u, t, l) => texture(u, l));
  close(est, 0.05, 0.002, 'speed m/s');
  assert.ok(tracker.quality() > 0.9, 'quality ' + tracker.quality());
  assert.equal(tracker.laneSpeeds().length, 4);
});

test('speed tracking copes with clumps that change shape as they move', () => {
  let rnd = 1;
  const noise = () => ((rnd = (rnd * 16807) % 2147483647) / 2147483647 - 0.5) * 0.1;
  const { est } = runTracker({}, 0.03, 160, 0.125, (u, t, l) => {
    const grow = 1 + 0.25 * Math.sin(t * 0.8 + u / 40);
    return Math.max(0, Math.sin(u / 11 + l) * grow) + 0.6 * Math.max(0, Math.cos(u / 27)) + noise();
  });
  close(est, 0.03, 0.002, 'speed m/s');
});

test('adaptive lag grows for slow flow', () => {
  const { tracker, est } = runTracker({ targetShiftPx: 15, lagSeconds: 0.3 }, 0.02, 150, 0.1, (u, t, l) => texture(u, l));
  close(est, 0.02, 0.002, 'speed m/s');
  // 0.02 m/s = 4.8 px/s, so 15 px needs ~3 s (capped at maxLag 3)
  assert.ok(tracker.lag > 1.5, 'lag ' + tracker.lag);
});

test('a lane fooled by a fixed pattern is outvoted', () => {
  // lane 3 sees a static pattern (e.g. a reflection on the wall)
  const { est } = runTracker({}, 0.05, 80, 0.1, (u, t, l, x) => (l === 3 ? texture(x, 0) : texture(u, l)));
  close(est, 0.05, 0.003, 'overall speed unaffected');
});

test('speeds above the maximum are rejected', () => {
  const { est } = runTracker({ maxSpeed: 0.01 }, 0.05, 40, 0.1, (u, t, l) => texture(u, l));
  assert.equal(est, null);
});

// ---------------------------------------------------------------------------
// calibration, background, derived values
// ---------------------------------------------------------------------------

test('calibration fits and leave-one-out error', () => {
  const lin = SDT.fitCalibration([{ od: 0.1, densityKgM3: 5 }, { od: 0.2, densityKgM3: 10 }], 'linear');
  close(lin.a, 50, 1e-9);
  close(lin.r2, 1, 1e-9);
  close(lin.looRmse, 0, 1e-9);
  close(SDT.applyCalibration(lin, 0.3), 15, 1e-9);

  const pts = [0.05, 0.1, 0.2, 0.4].map((od) => ({ od, densityKgM3: 30 * Math.pow(od, 1.5) }));
  const pw = SDT.fitCalibration(pts, 'power');
  close(pw.a, 30, 1e-6);
  close(pw.b, 1.5, 1e-6);

  const off = SDT.fitCalibration([{ od: 0.1, densityKgM3: 7 }, { od: 0.3, densityKgM3: 11 }], 'linear-offset');
  close(off.a, 20, 1e-9);
  close(off.b, 5, 1e-9);
  assert.equal(off.looRmse, null, 'needs 3+ samples for leave-one-out');

  const noisy = SDT.fitCalibration([{ od: 0.1, densityKgM3: 6 }, { od: 0.2, densityKgM3: 9 }, { od: 0.3, densityKgM3: 16 }], 'linear');
  assert.ok(noisy.looRmse >= noisy.rmse, 'leave-one-out error is the honest (larger) one');

  assert.equal(SDT.fitCalibration([], 'power'), null);
  assert.equal(SDT.applyCalibration(null, 0.2), null);
});

test('background capture averages frames per channel and survives JSON', () => {
  const bg = new SDT.Background(2);
  bg.startCapture(2);
  bg.update({ r: Float32Array.from([200, 100]), g: Float32Array.from([190, 90]), b: Float32Array.from([180, 80]) }, 250, 0.1, 0.005);
  bg.update({ r: Float32Array.from([210, 100]), g: Float32Array.from([190, 90]), b: Float32Array.from([180, 80]) }, 250, 0.1, 0.005);
  assert.equal(bg.mode, 'captured');
  close(bg.planes.r[0], 205, 1e-6);
  close(bg.planes.g[1], 90, 1e-6);
  const copy = SDT.Background.fromJSON(JSON.parse(JSON.stringify(bg.toJSON())));
  close(copy.planes.r[0], 205, 1e-6);
  assert.equal(copy.mode, 'captured');
});

test('automatic background learns the liner but not glints', () => {
  const p = (a) => ({ r: Float32Array.from(a), g: Float32Array.from(a), b: Float32Array.from(a) });
  const auto = new SDT.Background(3);
  auto.update(p([200, 50, 252]), 250, 0.1, 0.005);
  const seed = auto.planes.g[0];
  for (let k = 0; k < 60; k++) auto.update(p([200, 200, 252]), 250, 0.1, 0.005);
  assert.ok(auto.planes.g[1] >= 190, 'liner learnt once seaweed has passed');
  assert.ok(auto.planes.g[2] <= seed, 'saturated glare never raises the background');

  const g = new SDT.Background(1);
  g.update(p([180]), 250, 0.1, 0.005);
  g.update(p([245]), 250, 0.1, 0.005);
  g.update(p([245]), 250, 0.1, 0.005);
  assert.ok(g.planes.g[0] < 190, 'short glint ignored: ' + g.planes.g[0]);
});

test('derived flow, throughput and system biomass with velocity factor', () => {
  const d = SDT.derive({ speedMs: -0.02, densityKgM3: 10, avgDensityKgM3: 8 }, { crossSectionM2: 0.1, tankVolumeM3: 5 });
  close(d.flowM3s, 0.002, 1e-12);
  close(d.flowLmin, 120, 1e-9);
  close(d.throughputKgMin, 1.2, 1e-9);
  close(d.systemBiomassKg, 40, 1e-9);
  const k = SDT.derive({ speedMs: 0.02, densityKgM3: null, avgDensityKgM3: null }, { crossSectionM2: 0.1, tankVolumeM3: 5, velocityFactor: 0.85 });
  close(k.flowLmin, 102, 1e-9);
  assert.equal(k.throughputKgMin, null);
  assert.equal(k.systemBiomassKg, null);
});

test('rolling mean drops old values', () => {
  const r = new SDT.RollingMean(10);
  r.push(0, 10);
  r.push(5, 20);
  close(r.value(), 15, 1e-9);
  r.push(12, 30);
  close(r.value(), 25, 1e-9);
});
