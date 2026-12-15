/*
 * Seaweed Density Tracker - core image processing (no DOM access).
 *
 * Works in the browser (exposed as window.SDT) and in Node (module.exports),
 * so the same code is unit-tested and used live.
 *
 * Pipeline per frame (all on a small, perspective-corrected "trough view"):
 *   1. luminance per pixel
 *   2. glare/bubble mask: very bright pixels are ignored (unknown, not water)
 *   3. optical density OD = log10(background / pixel); seaweed blocks light,
 *      overlapping layers block more, so OD grows with stacked seaweed
 *   4. coverage = share of valid pixels whose OD is above a threshold
 *   5. a profile of OD along the trough, used for speed tracking
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.SDT = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ---------------------------------------------------------------------
  // Geometry: homography from the 4 clicked trough corners to a rectangle
  // ---------------------------------------------------------------------

  // Solve an n x n linear system with Gaussian elimination (partial pivot).
  function solveLinear(A, b) {
    const n = b.length;
    const M = A.map((row, i) => row.concat([b[i]]));
    for (let c = 0; c < n; c++) {
      let p = c;
      for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
      if (Math.abs(M[p][c]) < 1e-12) throw new Error('Singular matrix (corner points in a line?)');
      [M[c], M[p]] = [M[p], M[c]];
      for (let r = 0; r < n; r++) {
        if (r === c) continue;
        const f = M[r][c] / M[c][c];
        for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
      }
    }
    return M.map((row, i) => row[n] / row[i]);
  }

  /**
   * Homography H (3x3, row-major array of 9) mapping points `from` -> `to`.
   * Each is an array of 4 [x, y] pairs.
   */
  function homography(from, to) {
    const A = [];
    const b = [];
    for (let i = 0; i < 4; i++) {
      const [x, y] = from[i];
      const [u, v] = to[i];
      A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]);
      b.push(u);
      A.push([0, 0, 0, x, y, 1, -v * x, -v * y]);
      b.push(v);
    }
    const h = solveLinear(A, b);
    return [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1];
  }

  function applyH(H, x, y) {
    const w = H[6] * x + H[7] * y + H[8];
    return [(H[0] * x + H[1] * y + H[2]) / w, (H[3] * x + H[4] * y + H[5]) / w];
  }

  /**
   * Precompute, for every pixel of the outW x outH trough view, the index of
   * the source pixel in a srcW x srcH frame. corners = [TL, TR, BR, BL] in
   * source pixel coordinates, where TL->TR runs along the trough (flow axis).
   * Returns an Int32Array (-1 where the source falls outside the frame).
   */
  function buildWarpMap(corners, srcW, srcH, outW, outH) {
    const rect = [[0, 0], [outW - 1, 0], [outW - 1, outH - 1], [0, outH - 1]];
    const H = homography(rect, corners); // output pixel -> source pixel
    const map = new Int32Array(outW * outH);
    for (let y = 0; y < outH; y++) {
      for (let x = 0; x < outW; x++) {
        const [sx, sy] = applyH(H, x, y);
        const ix = Math.round(sx);
        const iy = Math.round(sy);
        map[y * outW + x] = ix >= 0 && iy >= 0 && ix < srcW && iy < srcH ? iy * srcW + ix : -1;
      }
    }
    return map;
  }

  /** Luminance (0-255) of the trough view, sampled from RGBA source data. */
  function warpLuminance(rgba, map, out) {
    const n = map.length;
    const lum = out || new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const s = map[i];
      if (s < 0) { lum[i] = -1; continue; }
      const j = s * 4;
      lum[i] = 0.299 * rgba[j] + 0.587 * rgba[j + 1] + 0.114 * rgba[j + 2];
    }
    return lum;
  }

  // ---------------------------------------------------------------------
  // Background (clean white liner) model
  // ---------------------------------------------------------------------

  /**
   * Background brightness per pixel.
   *  - 'captured': averaged frames of the empty trough (best).
   *  - 'auto': each pixel remembers the brightest non-glare value it has seen,
   *    slowly decaying, so as seaweed drifts past the liner shows through.
   */
  class Background {
    constructor(n) {
      this.n = n;
      this.values = null;      // Float32Array of background luminance
      this.mode = 'auto';
      this._capture = null;    // accumulation while capturing
      this.riseRate = 40;      // max background increase, luminance units per second
    }

    startCapture(frames) {
      this._capture = { sum: new Float64Array(this.n), count: 0, target: frames };
    }

    get capturing() { return !!this._capture; }

    /** Feed one frame's luminance. glareLum = brightness treated as glare. */
    update(lum, glareLum, dtSeconds, decayPerSecond) {
      if (this._capture) {
        const c = this._capture;
        for (let i = 0; i < this.n; i++) c.sum[i] += Math.max(lum[i], 0);
        c.count++;
        if (c.count >= c.target) {
          const v = new Float32Array(this.n);
          for (let i = 0; i < this.n; i++) v[i] = Math.min(c.sum[i] / c.count, glareLum);
          this.values = v;
          this.mode = 'captured';
          this._capture = null;
        }
        return;
      }
      if (this.mode === 'captured') return;

      // auto mode
      if (!this.values) {
        // seed with a high percentile of the first frame (liner is the bright part)
        const seed = percentile(lum, 0.95, glareLum);
        this.values = new Float32Array(this.n).fill(seed);
      }
      const dt = Math.max(dtSeconds, 0);
      const decay = Math.pow(1 - decayPerSecond, dt);
      // Rise is rate-limited so short glints of glare cannot lift the background,
      // while liner showing between seaweed for a second or more is picked up.
      const maxRise = this.riseRate * dt;
      const v = this.values;
      for (let i = 0; i < this.n; i++) {
        const l = lum[i];
        v[i] *= decay;
        if (l >= 0 && l < glareLum && l > v[i]) v[i] = Math.min(l, v[i] + maxRise);
      }
    }

    reset() {
      this.values = null;
      this.mode = 'auto';
      this._capture = null;
    }
  }

  /** p-th percentile (0-1) of values in [0, maxExclusive). */
  function percentile(arr, p, maxExclusive) {
    const hist = new Uint32Array(256);
    let n = 0;
    for (let i = 0; i < arr.length; i++) {
      const x = arr[i];
      if (x < 0 || x >= maxExclusive) continue;
      hist[Math.min(255, x | 0)]++;
      n++;
    }
    if (!n) return 200;
    const target = p * n;
    let acc = 0;
    for (let b = 0; b < 256; b++) {
      acc += hist[b];
      if (acc >= target) return b + 0.5;
    }
    return 255;
  }

  // ---------------------------------------------------------------------
  // Per-frame measurement
  // ---------------------------------------------------------------------

  /**
   * lum: Float32Array trough-view luminance (-1 = outside frame)
   * bg:  Float32Array background luminance
   * opts: { glareLum, glareRatio, odThreshold, maxOD, width, height }
   * Returns metrics plus per-pixel class (0 water, 1 seaweed, 2 ignored)
   * and the OD profile along the trough (length = width).
   */
  function measureFrame(lum, bg, opts) {
    const { glareLum = 250, glareRatio = 1.12, odThreshold = 0.12, maxOD = 2.0, width, height } = opts;
    const n = width * height;
    const cls = opts.classOut || new Uint8Array(n);
    const od = opts.odOut || new Float32Array(n);
    const profileSum = new Float64Array(width);
    const profileCount = new Uint32Array(width);

    let valid = 0;
    let seaweed = 0;
    let odSum = 0;
    let ignored = 0;

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = y * width + x;
        const l = lum[i];
        const b = bg[i];
        // glare: saturated, or clearly brighter than the clean liner itself
        if (l < 0 || l >= glareLum || l > b * glareRatio || b <= 1) {
          cls[i] = 2; od[i] = 0; ignored++;
          continue;
        }
        let d = Math.log10(b / Math.max(l, 1));
        if (d < odThreshold) d = 0; // treat as clear water: removes noise and ripples
        if (d > maxOD) d = maxOD;
        od[i] = d;
        cls[i] = d > 0 ? 1 : 0;
        valid++;
        if (d > 0) seaweed++;
        odSum += d;
        profileSum[x] += d;
        profileCount[x]++;
      }
    }

    const profile = new Float32Array(width);
    for (let x = 0; x < width; x++) profile[x] = profileCount[x] ? profileSum[x] / profileCount[x] : NaN;

    return {
      validFraction: n ? valid / n : 0,
      ignoredFraction: n ? ignored / n : 0,
      coverage: valid ? seaweed / valid : 0,
      meanOD: valid ? odSum / valid : 0,
      classes: cls,
      od,
      profile,
    };
  }

  // ---------------------------------------------------------------------
  // Speed: shift of the OD profile along the trough between two frames
  // ---------------------------------------------------------------------

  /**
   * Best shift s (pixels, positive = moved towards +x) such that
   * b[x] ~ a[x - s], with sub-pixel refinement. Returns { shift, score }
   * where score is the normalised correlation (-1..1), or null if the
   * profiles carry too little structure to track.
   */
  function profileShift(a, b, maxShift, minOverlap) {
    const n = a.length;
    minOverlap = minOverlap || Math.floor(n / 2);
    maxShift = Math.min(maxShift, n - minOverlap);
    const scores = new Float64Array(2 * maxShift + 1).fill(-Infinity);
    let best = -Infinity;
    let bestS = 0;
    for (let s = -maxShift; s <= maxShift; s++) {
      let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0, m = 0;
      const x0 = Math.max(0, s);
      const x1 = Math.min(n, n + s);
      for (let x = x0; x < x1; x++) {
        const va = a[x - s];
        const vb = b[x];
        if (!(va === va) || !(vb === vb)) continue; // NaN check
        sa += va; sb += vb; saa += va * va; sbb += vb * vb; sab += va * vb; m++;
      }
      if (m < minOverlap) continue;
      const cov = sab - (sa * sb) / m;
      const va = saa - (sa * sa) / m;
      const vb = sbb - (sb * sb) / m;
      if (va <= 1e-9 * m || vb <= 1e-9 * m) continue;
      const r = cov / Math.sqrt(va * vb);
      scores[s + maxShift] = r;
      if (r > best) { best = r; bestS = s; }
    }
    if (best === -Infinity) return null;
    // parabolic sub-pixel refinement
    let shift = bestS;
    const k = bestS + maxShift;
    if (k > 0 && k < scores.length - 1 && isFinite(scores[k - 1]) && isFinite(scores[k + 1])) {
      const l = scores[k - 1], c = scores[k], r = scores[k + 1];
      const den = l - 2 * c + r;
      if (den < 0) shift += (0.5 * (l - r)) / den;
    }
    return { shift, score: best };
  }

  /**
   * Tracks seaweed speed along the trough from successive OD profiles.
   * Compares the newest profile with the one ~lagSeconds older.
   */
  class SpeedTracker {
    constructor(opts) {
      this.lagSeconds = opts.lagSeconds || 0.5;
      this.metresPerPixel = opts.metresPerPixel;
      this.minScore = opts.minScore || 0.6;
      this.maxShiftFraction = opts.maxShiftFraction || 0.3;
      this.history = [];   // { t, profile }
      this.estimates = []; // { t, speed }
      this.window = opts.medianWindow || 15;
    }

    /** Returns latest smoothed speed in m/s (signed, + = along TL->TR) or null. */
    push(t, profile) {
      this.history.push({ t, profile });
      while (this.history.length > 2 && t - this.history[1].t >= this.lagSeconds) this.history.shift();
      const old = this.history[0];
      const dt = t - old.t;
      if (dt >= this.lagSeconds * 0.8 && old !== this.history[this.history.length - 1]) {
        const maxShift = Math.max(2, Math.floor(profile.length * this.maxShiftFraction));
        const res = profileShift(old.profile, profile, maxShift);
        if (res && res.score >= this.minScore) {
          const speed = (res.shift * this.metresPerPixel) / dt;
          this.estimates.push({ t, speed, score: res.score });
          if (this.estimates.length > this.window) this.estimates.shift();
        }
      }
      return this.speed();
    }

    speed() {
      if (!this.estimates.length) return null;
      return median(this.estimates.map((e) => e.speed));
    }

    reset() { this.history = []; this.estimates = []; }
  }

  function median(values) {
    const v = values.filter((x) => x === x).sort((p, q) => p - q);
    if (!v.length) return null;
    const m = v.length >> 1;
    return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
  }

  // ---------------------------------------------------------------------
  // Calibration: optical density -> kg wet weight per m3
  // ---------------------------------------------------------------------

  /**
   * samples: [{ od, densityKgM3 }]
   * model: 'linear' (density = a * OD, through zero), 'linear-offset'
   * (density = a * OD + b) or 'power' (density = a * OD^b).
   * Returns { model, a, b, r2, n } or null if not enough samples.
   */
  function fitCalibration(samples, model) {
    const pts = samples.filter((s) => isFinite(s.od) && isFinite(s.densityKgM3) && s.od > 0 && s.densityKgM3 >= 0);
    const n = pts.length;
    if (model === 'linear') {
      if (n < 1) return null;
      let sxy = 0, sxx = 0;
      for (const p of pts) { sxy += p.od * p.densityKgM3; sxx += p.od * p.od; }
      const a = sxy / sxx;
      return withR2({ model, a, b: 0, n }, pts);
    }
    if (model === 'linear-offset') {
      if (n < 2) return null;
      const { slope, intercept } = linReg(pts.map((p) => p.od), pts.map((p) => p.densityKgM3));
      return withR2({ model, a: slope, b: intercept, n }, pts);
    }
    if (model === 'power') {
      const pp = pts.filter((p) => p.densityKgM3 > 0);
      if (pp.length < 2) return null;
      const { slope, intercept } = linReg(pp.map((p) => Math.log(p.od)), pp.map((p) => Math.log(p.densityKgM3)));
      return withR2({ model, a: Math.exp(intercept), b: slope, n: pp.length }, pp);
    }
    throw new Error('Unknown model ' + model);
  }

  function linReg(xs, ys) {
    const n = xs.length;
    let sx = 0, sy = 0, sxx = 0, sxy = 0;
    for (let i = 0; i < n; i++) { sx += xs[i]; sy += ys[i]; sxx += xs[i] * xs[i]; sxy += xs[i] * ys[i]; }
    const den = n * sxx - sx * sx;
    const slope = den ? (n * sxy - sx * sy) / den : 0;
    return { slope, intercept: (sy - slope * sx) / n };
  }

  function applyCalibration(cal, od) {
    if (!cal || !isFinite(od)) return null;
    if (od <= 0) return cal.model === 'linear-offset' ? Math.max(0, cal.b) : 0;
    let v;
    if (cal.model === 'power') v = cal.a * Math.pow(od, cal.b);
    else v = cal.a * od + (cal.b || 0);
    return Math.max(0, v);
  }

  function withR2(cal, pts) {
    const ys = pts.map((p) => p.densityKgM3);
    const mean = ys.reduce((s, y) => s + y, 0) / ys.length;
    let ssTot = 0, ssRes = 0;
    for (const p of pts) {
      const f = applyCalibration(cal, p.od);
      ssRes += (p.densityKgM3 - f) ** 2;
      ssTot += (p.densityKgM3 - mean) ** 2;
    }
    cal.r2 = ssTot > 0 ? 1 - ssRes / ssTot : null;
    return cal;
  }

  // ---------------------------------------------------------------------
  // Rolling time-window average
  // ---------------------------------------------------------------------

  class RollingMean {
    constructor(windowSeconds) { this.windowSeconds = windowSeconds; this.items = []; this.sum = 0; }
    push(t, v) {
      if (v === null || !isFinite(v)) return this.value();
      this.items.push([t, v]);
      this.sum += v;
      while (this.items.length && t - this.items[0][0] > this.windowSeconds) this.sum -= this.items.shift()[1];
      return this.value();
    }
    value() { return this.items.length ? this.sum / this.items.length : null; }
    reset() { this.items = []; this.sum = 0; }
  }

  // ---------------------------------------------------------------------
  // Derived quantities
  // ---------------------------------------------------------------------

  /**
   * settings: { crossSectionM2, tankVolumeM3 }
   * densityKgM3 may be null (uncalibrated) - then only flow values are given.
   */
  function derive({ speedMs, densityKgM3, avgDensityKgM3 }, settings) {
    const flowM3s = speedMs === null || speedMs === undefined ? null : Math.abs(speedMs) * settings.crossSectionM2;
    return {
      flowM3s,
      flowLmin: flowM3s === null ? null : flowM3s * 60000,
      throughputKgMin: flowM3s === null || densityKgM3 === null ? null : densityKgM3 * flowM3s * 60,
      systemBiomassKg: avgDensityKgM3 === null ? null : avgDensityKgM3 * settings.tankVolumeM3,
    };
  }

  return {
    solveLinear,
    homography,
    applyH,
    buildWarpMap,
    warpLuminance,
    Background,
    percentile,
    measureFrame,
    profileShift,
    SpeedTracker,
    median,
    fitCalibration,
    applyCalibration,
    RollingMean,
    derive,
  };
});
