const test = require('node:test');
const assert = require('node:assert/strict');
const SDT = require('../js/core.js');

const close = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg || ''} expected ${b}, got ${a}`);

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

function scene(width, height, bgLum, blobs, glare) {
  const lum = new Float32Array(width * height).fill(bgLum);
  for (const b of blobs) {
    for (let y = b.y0; y < b.y1; y++) for (let x = b.x0; x < b.x1; x++) lum[y * width + x] = b.lum;
  }
  for (const g of glare || []) lum[g] = 252;
  return lum;
}

test('coverage and optical density of a known scene', () => {
  const w = 100, h = 20;
  // left quarter covered by seaweed transmitting 10% of light (OD = 1)
  const lum = scene(w, h, 200, [{ x0: 0, x1: 25, y0: 0, y1: 20, lum: 20 }]);
  const bg = new Float32Array(w * h).fill(200);
  const m = SDT.measureFrame(lum, bg, { width: w, height: h });
  close(m.coverage, 0.25, 1e-9, 'coverage');
  close(m.meanOD, 0.25, 1e-6, 'mean OD');
  close(m.profile[0], 1, 1e-6);
  close(m.profile[99], 0, 1e-6);
});

test('glare pixels are ignored rather than counted as water', () => {
  const w = 10, h = 10;
  const glare = [];
  for (let i = 0; i < 50; i++) glare.push(i);
  const lum = scene(w, h, 200, [{ x0: 0, x1: 10, y0: 5, y1: 10, lum: 20 }], glare);
  const bg = new Float32Array(w * h).fill(200);
  const m = SDT.measureFrame(lum, bg, { width: w, height: h, glareLum: 250 });
  close(m.ignoredFraction, 0.5, 1e-9);
  close(m.coverage, 1, 1e-9, 'all valid pixels are seaweed');
});

test('stacked layers raise OD after coverage saturates', () => {
  const w = 10, h = 10;
  const bg = new Float32Array(w * h).fill(200);
  const one = SDT.measureFrame(scene(w, h, 200, [{ x0: 0, x1: 10, y0: 0, y1: 10, lum: 100 }]), bg, { width: w, height: h });
  const two = SDT.measureFrame(scene(w, h, 200, [{ x0: 0, x1: 10, y0: 0, y1: 10, lum: 50 }]), bg, { width: w, height: h });
  assert.equal(one.coverage, 1);
  assert.equal(two.coverage, 1);
  close(two.meanOD / one.meanOD, 2, 1e-6, 'two layers = twice the OD');
});

test('profileShift finds a known sub-pixel shift', () => {
  const n = 200;
  const f = (x) => Math.sin(x / 7) + 0.5 * Math.sin(x / 3.1) + (x % 37 < 5 ? 1 : 0);
  const a = new Float32Array(n), b = new Float32Array(n);
  for (let x = 0; x < n; x++) { a[x] = f(x); b[x] = f(x - 12); }
  const r = SDT.profileShift(a, b, 40);
  close(r.shift, 12, 0.3);
  assert.ok(r.score > 0.95);
  const back = SDT.profileShift(b, a, 40);
  close(back.shift, -12, 0.3);
});

test('profileShift returns null for a flat profile', () => {
  const a = new Float32Array(100).fill(0);
  assert.equal(SDT.profileShift(a, a, 20), null);
});

test('SpeedTracker recovers speed of moving blobs', () => {
  const w = 200;
  const metresPerPixel = 0.005; // 1 m view
  const speed = 0.05; // m/s -> 10 px/s
  const tracker = new SDT.SpeedTracker({ metresPerPixel, lagSeconds: 0.5 });
  let est = null;
  for (let k = 0; k < 60; k++) {
    const t = k * 0.1;
    const off = (speed * t) / metresPerPixel;
    const p = new Float32Array(w);
    for (let x = 0; x < w; x++) {
      const u = x - off;
      p[x] = Math.max(0, Math.sin(u / 9)) + (((u % 53) + 53) % 53 < 8 ? 0.7 : 0);
    }
    est = tracker.push(t, p);
  }
  close(est, speed, 0.003, 'speed m/s');
});

test('calibration fits', () => {
  const lin = SDT.fitCalibration([{ od: 0.1, densityKgM3: 5 }, { od: 0.2, densityKgM3: 10 }], 'linear');
  close(lin.a, 50, 1e-9);
  close(lin.r2, 1, 1e-9);
  close(SDT.applyCalibration(lin, 0.3), 15, 1e-9);

  const pts = [0.05, 0.1, 0.2, 0.4].map((od) => ({ od, densityKgM3: 30 * Math.pow(od, 1.5) }));
  const pw = SDT.fitCalibration(pts, 'power');
  close(pw.a, 30, 1e-6);
  close(pw.b, 1.5, 1e-6);

  const off = SDT.fitCalibration([{ od: 0.1, densityKgM3: 7 }, { od: 0.3, densityKgM3: 11 }], 'linear-offset');
  close(off.a, 20, 1e-9);
  close(off.b, 5, 1e-9);

  assert.equal(SDT.fitCalibration([], 'power'), null);
  assert.equal(SDT.applyCalibration(null, 0.2), null);
});

test('background capture averages frames and auto mode tracks the liner', () => {
  const bg = new SDT.Background(4);
  bg.startCapture(2);
  bg.update(Float32Array.from([200, 200, 100, 190]), 235, 0.1, 0.01);
  bg.update(Float32Array.from([210, 200, 100, 190]), 235, 0.1, 0.01);
  assert.equal(bg.mode, 'captured');
  close(bg.values[0], 205, 1e-6);

  const auto = new SDT.Background(3);
  auto.update(Float32Array.from([200, 50, 250]), 250, 0.1, 0.005);
  // seed is the bright liner; pixel 1 starts under seaweed
  const seed = auto.values[0];
  for (let k = 0; k < 60; k++) auto.update(Float32Array.from([200, 200, 250]), 250, 0.1, 0.005);
  assert.ok(auto.values[1] >= 190, 'liner learnt once seaweed has passed');
  assert.ok(auto.values[2] <= seed, 'saturated glare never raises the background');

  // a short glint (0.2 s) barely lifts the background
  const g = new SDT.Background(1);
  g.update(Float32Array.from([180]), 250, 0.1, 0.005);
  g.update(Float32Array.from([245]), 250, 0.1, 0.005);
  g.update(Float32Array.from([245]), 250, 0.1, 0.005);
  assert.ok(g.values[0] < 190, 'glint ignored: ' + g.values[0]);
});

test('derived flow, throughput and system biomass', () => {
  const d = SDT.derive({ speedMs: -0.02, densityKgM3: 10, avgDensityKgM3: 8 }, { crossSectionM2: 0.1, tankVolumeM3: 5 });
  close(d.flowM3s, 0.002, 1e-12);
  close(d.flowLmin, 120, 1e-9);
  close(d.throughputKgMin, 1.2, 1e-9);
  close(d.systemBiomassKg, 40, 1e-9);
  const u = SDT.derive({ speedMs: null, densityKgM3: null, avgDensityKgM3: null }, { crossSectionM2: 0.1, tankVolumeM3: 5 });
  assert.equal(u.flowM3s, null);
  assert.equal(u.systemBiomassKg, null);
});

test('rolling mean drops old values', () => {
  const r = new SDT.RollingMean(10);
  r.push(0, 10);
  r.push(5, 20);
  close(r.value(), 15, 1e-9);
  r.push(12, 30);
  close(r.value(), 25, 1e-9);
});

test('pixels brighter than the liner count as glare even below saturation', () => {
  const lum = Float32Array.from([200, 235, 100, 200]);
  const bg = new Float32Array(4).fill(200);
  const m = SDT.measureFrame(lum, bg, { width: 4, height: 1 });
  assert.equal(m.classes[1], 2);
  close(m.ignoredFraction, 0.25, 1e-9);
});

test('speed tracking copes with clumps that change shape as they move', () => {
  const w = 240, metresPerPixel = 1 / w, speed = 0.03;
  const tracker = new SDT.SpeedTracker({ metresPerPixel, lagSeconds: 0.5 });
  let rnd = 1;
  const noise = () => ((rnd = (rnd * 16807) % 2147483647) / 2147483647 - 0.5) * 0.1;
  let est = null;
  for (let k = 0; k < 120; k++) {
    const t = k * 0.125;
    const off = (speed * t) / metresPerPixel;
    const p = new Float32Array(w);
    for (let x = 0; x < w; x++) {
      const u = x - off;
      // clump sizes breathe over time and noise is added each frame
      const grow = 1 + 0.25 * Math.sin(t * 0.8 + u / 40);
      p[x] = Math.max(0, Math.sin(u / 11) * grow) + 0.6 * Math.max(0, Math.cos(u / 27)) + noise();
    }
    est = tracker.push(t, p);
  }
  close(est, speed, 0.003, 'speed m/s');
});
