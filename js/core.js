/*
 * Seaweed Density Tracker - core image processing (no DOM access).
 *
 * Works in the browser (exposed as window.SDT) and in Node (module.exports),
 * so the same code is unit-tested and used live.
 *
 * Per frame, on a small perspective-corrected "trough view":
 *   1. red, green, blue and luminance for every pixel
 *   2. glare / bubble mask: saturated pixels or pixels brighter than the clean
 *      liner, grown by one pixel so glint edges are dropped too
 *   3. lighting gain: if the light changed since the background was captured,
 *      the clear-water pixels reveal by how much and the background is scaled
 *   4. optical density OD = log10(background / pixel) per channel. Seaweed
 *      blocks light and overlapping layers block more, so OD grows with the
 *      amount of stacked seaweed. Red seaweed (phycoerythrin) absorbs green
 *      light most, so the green channel gives the strongest signal for it.
 *   5. coverage, mean OD, and OD profiles along the trough in several lanes,
 *      used for speed tracking (a space-time correlation like river STIV).
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.SDT = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const CHANNELS = ['green', 'red', 'blue', 'luminance'];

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

  /** Homography H (row-major array of 9) mapping 4 points `from` -> `to`. */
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
   * For every pixel of the outW x outH trough view, the index of the source
   * pixel in a srcW x srcH frame. corners = [TL, TR, BR, BL] in source pixels,
   * where TL -> TR runs along the trough in the direction of flow.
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

  /** Allocate RGB planes for an n-pixel trough view. */
  function makePlanes(n) {
    return { r: new Float32Array(n), g: new Float32Array(n), b: new Float32Array(n) };
  }

  /** Sample R, G, B planes of the trough view from RGBA source data (-1 = outside). */
  function warpRGB(rgba, map, planes) {
    const n = map.length;
    const { r, g, b } = planes;
    for (let i = 0; i < n; i++) {
      const s = map[i];
      if (s < 0) { r[i] = g[i] = b[i] = -1; continue; }
      const j = s * 4;
      r[i] = rgba[j]; g[i] = rgba[j + 1]; b[i] = rgba[j + 2];
    }
    return planes;
  }

  const lumOf = (r, g, b) => 0.299 * r + 0.587 * g + 0.114 * b;

  // ---------------------------------------------------------------------
  // Background (clean white liner) model, per colour channel
  // ---------------------------------------------------------------------

  /**
   * Background brightness per pixel and channel.
   *  - 'captured': averaged frames of the empty trough (best).
   *  - 'auto': each pixel remembers the brightest non-glare value it has seen.
   *    It rises at a limited rate (so a passing glint cannot lift it) and fades
   *    slowly (so it follows light changes).
   */
  class Background {
    constructor(n) {
      this.n = n;
      this.planes = null;      // { r, g, b } background brightness
      this.mode = 'auto';
      this._capture = null;
      this.riseRate = 40;      // max increase, brightness units per second
    }

    startCapture(frames) {
      this._capture = { r: new Float64Array(this.n), g: new Float64Array(this.n), b: new Float64Array(this.n), count: 0, target: frames };
    }

    get capturing() { return !!this._capture; }
    get ready() { return !!this.planes && !this._capture; }

    /** Feed one frame. glareLum = brightness treated as glare. */
    update(planes, glareLum, dtSeconds, decayPerSecond) {
      const n = this.n;
      if (this._capture) {
        const c = this._capture;
        for (let i = 0; i < n; i++) {
          c.r[i] += Math.max(planes.r[i], 0);
          c.g[i] += Math.max(planes.g[i], 0);
          c.b[i] += Math.max(planes.b[i], 0);
        }
        c.count++;
        if (c.count >= c.target) {
          const out = makePlanes(n);
          for (const k of ['r', 'g', 'b']) for (let i = 0; i < n; i++) out[k][i] = Math.min(c[k][i] / c.count, glareLum);
          this.planes = out;
          this.mode = 'captured';
          this._capture = null;
        }
        return;
      }
      if (this.mode === 'captured') return;

      if (!this.planes) {
        // seed with a high percentile of the first frame (the liner is the bright part)
        this.planes = makePlanes(n);
        for (const k of ['r', 'g', 'b']) this.planes[k].fill(percentile(planes[k], 0.95, glareLum));
      }
      const dt = Math.max(dtSeconds, 0);
      const decay = Math.pow(1 - decayPerSecond, dt);
      const maxRise = this.riseRate * dt;
      for (const k of ['r', 'g', 'b']) {
        const v = this.planes[k];
        const src = planes[k];
        for (let i = 0; i < n; i++) {
          const l = src[i];
          v[i] *= decay;
          if (l >= 0 && l < glareLum && l > v[i]) v[i] = Math.min(l, v[i] + maxRise);
        }
      }
    }

    reset() {
      this.planes = null;
      this.mode = 'auto';
      this._capture = null;
    }

    /** Serialisable copy (for saving a captured background). */
    toJSON() {
      if (!this.planes) return null;
      return { n: this.n, mode: this.mode, r: Array.from(this.planes.r), g: Array.from(this.planes.g), b: Array.from(this.planes.b) };
    }

    static fromJSON(obj) {
      const bg = new Background(obj.n);
      bg.planes = { r: Float32Array.from(obj.r), g: Float32Array.from(obj.g), b: Float32Array.from(obj.b) };
      bg.mode = obj.mode;
      return bg;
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
   * planes: { r, g, b } trough view (-1 = outside frame)
   * bg:     { r, g, b } background
   * opts:
   *   width, height     trough view size
   *   channel           'green' | 'red' | 'blue' | 'luminance' (used for classes, profiles, meanOD)
   *   gain              lighting gain applied to the background (1 = unchanged)
   *   glareLum          brightness counted as glare (saturated)
   *   glareRatio        pixels this much brighter than the liner are glare
   *   glareGrow         pixels to grow the glare mask by (0-2)
   *   odThreshold       OD below this is clear water (removes noise and ripples)
   *   maxOD             cap on OD per pixel
   *   lanes             number of lanes across the trough for speed profiles
   *   scratch           reusable buffers from makeScratch()
   * Returns metrics, per-pixel classes (0 water, 1 seaweed, 2 ignored),
   * per-pixel OD, lane profiles and the clear-water brightness ratio used to
   * estimate lighting changes.
   */
  function measureFrame(planes, bg, opts) {
    const {
      width, height, channel = 'green', gain = 1,
      glareLum = 250, glareRatio = 1.12, glareGrow = 1,
      odThreshold = 0.12, maxOD = 2.0, lanes = 4,
    } = opts;
    const n = width * height;
    const s = opts.scratch || makeScratch(n);
    const { glare, grown, cls, od } = s;
    const { r, g, b } = planes;
    const br = bg.r, bgg = bg.g, bb = bg.b;

    // pass 1: glare (saturated, or brighter than the liner) and outside-frame pixels
    for (let i = 0; i < n; i++) {
      if (r[i] < 0) { glare[i] = 2; continue; }
      const l = lumOf(r[i], g[i], b[i]);
      const lb = lumOf(br[i], bgg[i], bb[i]) * gain;
      glare[i] = l >= glareLum || l > lb * glareRatio || lb <= 1 ? 1 : 0;
    }
    // pass 2: grow glare by glareGrow pixels (glint edges are bright but under the threshold)
    growMask(glare, grown, width, height, glareGrow);

    // pass 3: optical density per channel
    const sums = { red: 0, green: 0, blue: 0, luminance: 0 };
    const laneCount = Math.max(1, Math.min(lanes, height));
    const profSum = new Float64Array(laneCount * width);
    const profCnt = new Uint32Array(laneCount * width);
    let valid = 0, seaweed = 0, ignored = 0, selSum = 0;
    let ratioCnt = 0;
    const ratios = s.ratios;

    for (let y = 0; y < height; y++) {
      const lane = Math.min(laneCount - 1, Math.floor((y * laneCount) / height));
      for (let x = 0; x < width; x++) {
        const i = y * width + x;
        if (grown[i]) { cls[i] = 2; od[i] = 0; ignored++; continue; }
        const odR = odOf(br[i] * gain, r[i], maxOD);
        const odG = odOf(bgg[i] * gain, g[i], maxOD);
        const odB = odOf(bb[i] * gain, b[i], maxOD);
        const odL = odOf(lumOf(br[i], bgg[i], bb[i]) * gain, lumOf(r[i], g[i], b[i]), maxOD);
        let d = channel === 'red' ? odR : channel === 'blue' ? odB : channel === 'luminance' ? odL : odG;
        if (d < odThreshold) {
          d = 0;
          // clear water: remember how bright the liner is relative to the background
          if (ratioCnt < ratios.length) ratios[ratioCnt++] = lumOf(r[i], g[i], b[i]) / Math.max(1, lumOf(br[i], bgg[i], bb[i]));
        }
        od[i] = d;
        cls[i] = d > 0 ? 1 : 0;
        valid++;
        if (d > 0) seaweed++;
        selSum += d;
        sums.red += clip0(odR, odThreshold);
        sums.green += clip0(odG, odThreshold);
        sums.blue += clip0(odB, odThreshold);
        sums.luminance += clip0(odL, odThreshold);
        const k = lane * width + x;
        profSum[k] += d;
        profCnt[k]++;
      }
    }

    const profiles = [];
    for (let l = 0; l < laneCount; l++) {
      const p = new Float32Array(width);
      for (let x = 0; x < width; x++) {
        const k = l * width + x;
        p[x] = profCnt[k] ? profSum[k] / profCnt[k] : NaN;
      }
      profiles.push(p);
    }

    const channelOD = {};
    for (const c of CHANNELS) channelOD[c] = valid ? sums[c] / valid : 0;

    return {
      validFraction: n ? valid / n : 0,
      ignoredFraction: n ? ignored / n : 0,
      waterFraction: n ? ratioCnt / n : 0,
      coverage: valid ? seaweed / valid : 0,
      meanOD: valid ? selSum / valid : 0,
      channelOD,
      // brightness of clear water relative to the raw background (1 = unchanged light)
      waterRatio: ratioCnt ? medianOf(ratios, ratioCnt) : null,
      classes: cls,
      od,
      profiles,
    };
  }

  function odOf(bgv, v, maxOD) {
    let d = Math.log10(Math.max(bgv, 1) / Math.max(v, 1));
    if (d < 0) d = 0;
    return d > maxOD ? maxOD : d;
  }
  const clip0 = (d, thr) => (d < thr ? 0 : d);

  function makeScratch(n) {
    return {
      glare: new Uint8Array(n),
      grown: new Uint8Array(n),
      cls: new Uint8Array(n),
      od: new Float32Array(n),
      ratios: new Float32Array(Math.min(n, 20000)),
    };
  }

  /**
   * Square dilation of a glare mask. src: 0 clear, 1 glare, 2 outside frame.
   * dst: 1 where ignored (glare grown by `radius`, or outside), else 0.
   */
  function growMask(src, dst, w, h, radius) {
    if (!radius) { for (let i = 0; i < src.length; i++) dst[i] = src[i] ? 1 : 0; return dst; }
    const tmp = new Uint8Array(src.length);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let m = 0;
        for (let dx = -radius; dx <= radius && !m; dx++) {
          const xx = x + dx;
          if (xx >= 0 && xx < w && src[y * w + xx] === 1) m = 1;
        }
        tmp[y * w + x] = m;
      }
    }
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let m = src[y * w + x] === 2 ? 1 : 0;
        for (let dy = -radius; dy <= radius && !m; dy++) {
          const yy = y + dy;
          if (yy >= 0 && yy < h && tmp[yy * w + x]) m = 1;
        }
        dst[y * w + x] = m;
      }
    }
    return dst;
  }

  function medianOf(arr, count) {
    const a = Array.prototype.slice.call(arr, 0, count).sort((p, q) => p - q);
    const m = a.length >> 1;
    return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
  }

  // ---------------------------------------------------------------------
  // Lighting drift: follow exposure / daylight changes after background capture
  // ---------------------------------------------------------------------

  /**
   * Smooths the brightness ratio of clear-water pixels into a gain applied to
   * the captured background. Needs a minimum share of clear water to update;
   * otherwise holds the last value (a fully covered view cannot tell).
   */
  class GainTracker {
    constructor(opts) {
      opts = opts || {};
      this.timeConstant = opts.timeConstant || 10; // seconds
      this.minWater = opts.minWater || 0.05;
      this.min = 0.5; this.max = 2.0;
      this.gain = 1;
    }
    update(waterRatio, waterFraction, dt) {
      if (waterRatio === null || !(waterFraction >= this.minWater)) return this.gain;
      const target = Math.min(this.max, Math.max(this.min, waterRatio));
      const a = 1 - Math.exp(-Math.max(dt, 0) / this.timeConstant);
      this.gain += (target - this.gain) * a;
      return this.gain;
    }
    reset() { this.gain = 1; }
  }

  // ---------------------------------------------------------------------
  // Speed: shift of OD profiles along the trough between two frames
  // ---------------------------------------------------------------------

  /**
   * Best shift s (pixels, positive = moved towards +x) such that b[x] ~ a[x - s],
   * with sub-pixel refinement. Returns { shift, score, peakRatio } where score
   * is the normalised correlation (-1..1) and peakRatio compares the best peak
   * with the best other peak at least 3 px away (ambiguity check), or null if
   * the profiles carry too little structure to track.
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
    let second = -Infinity;
    for (let k = 0; k < scores.length; k++) {
      if (Math.abs(k - maxShift - bestS) < 3 || !isFinite(scores[k])) continue;
      const v = scores[k];
      const isPeak = (k === 0 || v >= scores[k - 1]) && (k === scores.length - 1 || v >= scores[k + 1]);
      if (isPeak && v > second) second = v;
    }
    let shift = bestS;
    const k = bestS + maxShift;
    if (k > 0 && k < scores.length - 1 && isFinite(scores[k - 1]) && isFinite(scores[k + 1])) {
      const l = scores[k - 1], c = scores[k], r = scores[k + 1];
      const den = l - 2 * c + r;
      if (den < 0) shift += (0.5 * (l - r)) / den;
    }
    return { shift, score: best, peakRatio: second > 0 ? best / second : Infinity };
  }

  /**
   * Multi-lane speed tracker.
   *
   * Each frame gives one OD profile per lane across the trough. For each lane
   * the newest profile is correlated with the one from `lag` seconds earlier.
   * Following river image-velocimetry practice (WMO guide, LSPIV/STIV):
   *  - the lag adapts so seaweed moves about `targetShiftPx` pixels between
   *    the compared frames (15-25 px is recommended)
   *  - matches are rejected below a correlation threshold, when ambiguous,
   *    or above a maximum speed
   *  - lane results at one moment are checked against each other with the
   *    normalised median test (Westerweel & Scarano 2005)
   *  - the reported speed is the median of all accepted estimates within an
   *    averaging window (20-30 s recommended)
   */
  class SpeedTracker {
    constructor(opts) {
      this.metresPerPixel = opts.metresPerPixel;
      this.minScore = opts.minScore || 0.5;
      this.minPeakRatio = opts.minPeakRatio || 1.05;
      this.maxShiftFraction = opts.maxShiftFraction || 0.3;
      this.maxSpeed = opts.maxSpeed || Infinity;             // m/s
      this.windowSeconds = opts.windowSeconds || 20;
      this.targetShiftPx = opts.targetShiftPx || 15;
      this.minLag = opts.minLag || 0.2;
      this.maxLag = opts.maxLag || 3;
      this.lag = opts.lagSeconds || 0.5;
      this.adaptive = opts.adaptive !== false;
      this.medianThreshold = opts.medianThreshold || 2;
      this.history = [];   // { t, profiles }
      this.estimates = []; // { t, lane, speed, score }
      this.attempts = [];  // { t, accepted }
      this.laneCount = 0;
    }

    /** Feed a frame. Returns the current speed (m/s, signed, + = along 1->2) or null. */
    push(t, profiles) {
      this.laneCount = profiles.length;
      this.history.push({ t, profiles });
      while (this.history.length && t - this.history[0].t > this.maxLag * 1.5) this.history.shift();

      let ref = null;
      let bestErr = Infinity;
      for (const h of this.history) {
        if (h.t >= t) continue;
        const err = Math.abs(t - h.t - this.lag);
        if (err < bestErr) { bestErr = err; ref = h; }
      }
      if (ref && t - ref.t >= this.lag * 0.7) this._compare(ref, { t, profiles });

      const cutoff = t - this.windowSeconds;
      while (this.estimates.length && this.estimates[0].t < cutoff) this.estimates.shift();
      while (this.attempts.length && this.attempts[0].t < cutoff) this.attempts.shift();
      return this.speed();
    }

    _compare(ref, cur) {
      const dt = cur.t - ref.t;
      const n = cur.profiles[0].length;
      const maxShift = Math.max(2, Math.floor(n * this.maxShiftFraction));
      const lanes = [];
      for (let l = 0; l < cur.profiles.length; l++) {
        const res = profileShift(ref.profiles[l], cur.profiles[l], maxShift);
        const ok = res && res.score >= this.minScore && res.peakRatio >= this.minPeakRatio;
        const speed = ok ? (res.shift * this.metresPerPixel) / dt : null;
        lanes.push(ok && Math.abs(speed) <= this.maxSpeed ? { speed, score: res.score } : null);
      }
      // normalised median test across lanes at this moment
      const valid = lanes.filter(Boolean);
      const eps = (0.1 * this.metresPerPixel) / dt; // 0.1 px expressed in m/s
      for (const v of valid) {
        const others = valid.filter((o) => o !== v).map((o) => o.speed);
        if (others.length < 2) continue;
        const med = median(others);
        const resid = median(others.map((o) => Math.abs(o - med)));
        if (Math.abs(v.speed - med) / (resid + eps) > this.medianThreshold) v.rejected = true;
      }
      for (let l = 0; l < lanes.length; l++) {
        const v = lanes[l];
        const accepted = !!(v && !v.rejected);
        this.attempts.push({ t: cur.t, accepted });
        if (accepted) this.estimates.push({ t: cur.t, lane: l, speed: v.speed, score: v.score });
      }
      if (this.adaptive && valid.length) {
        const s = this.speed();
        if (s) {
          const want = (this.targetShiftPx * this.metresPerPixel) / Math.abs(s);
          this.lag = Math.min(this.maxLag, Math.max(this.minLag, 0.8 * this.lag + 0.2 * want));
        }
      }
    }

    speed() {
      if (!this.estimates.length) return null;
      return median(this.estimates.map((e) => e.speed));
    }

    /** Median speed per lane over the window (null where none accepted). */
    laneSpeeds() {
      const out = [];
      for (let l = 0; l < this.laneCount; l++) out.push(median(this.estimates.filter((e) => e.lane === l).map((e) => e.speed)));
      return out;
    }

    /** Share of lane comparisons accepted in the window (0-1), or null. */
    quality() {
      if (!this.attempts.length) return null;
      return this.attempts.filter((a) => a.accepted).length / this.attempts.length;
    }

    reset() { this.history = []; this.estimates = []; this.attempts = []; }
  }

  function median(values) {
    const v = values.filter((x) => x !== null && x === x).sort((p, q) => p - q);
    if (!v.length) return null;
    const m = v.length >> 1;
    return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
  }

  // ---------------------------------------------------------------------
  // Calibration: optical density -> kg wet weight per m3
  // ---------------------------------------------------------------------

  /**
   * samples: [{ od, densityKgM3 }]
   * model: 'linear' (density = a * OD), 'linear-offset' (a * OD + b) or
   * 'power' (a * OD^b). Returns { model, a, b, r2, rmse, looRmse, n } or null.
   * looRmse = leave-one-out error: how well the curve predicts a sample it
   * was not fitted to (an honest accuracy estimate for small sample counts).
   */
  function fitCalibration(samples, model) {
    const cal = fitOnly(samples, model);
    if (!cal) return null;
    const pts = usable(samples, model);
    let se = 0, cnt = 0;
    if (pts.length >= minSamples(model) + 1) {
      for (let i = 0; i < pts.length; i++) {
        const c = fitOnly(pts.filter((_, j) => j !== i), model);
        if (!c) continue;
        se += (applyCalibration(c, pts[i].od) - pts[i].densityKgM3) ** 2;
        cnt++;
      }
    }
    cal.looRmse = cnt ? Math.sqrt(se / cnt) : null;
    return cal;
  }

  const minSamples = (model) => (model === 'linear' ? 1 : 2);

  function usable(samples, model) {
    return samples.filter((s) => isFinite(s.od) && isFinite(s.densityKgM3) && s.od > 0 && (model === 'power' ? s.densityKgM3 > 0 : s.densityKgM3 >= 0));
  }

  function fitOnly(samples, model) {
    const pts = usable(samples, model);
    const n = pts.length;
    if (n < minSamples(model)) return null;
    let cal;
    if (model === 'linear') {
      let sxy = 0, sxx = 0;
      for (const p of pts) { sxy += p.od * p.densityKgM3; sxx += p.od * p.od; }
      cal = { model, a: sxy / sxx, b: 0, n };
    } else if (model === 'linear-offset') {
      const { slope, intercept } = linReg(pts.map((p) => p.od), pts.map((p) => p.densityKgM3));
      cal = { model, a: slope, b: intercept, n };
    } else if (model === 'power') {
      const { slope, intercept } = linReg(pts.map((p) => Math.log(p.od)), pts.map((p) => Math.log(p.densityKgM3)));
      cal = { model, a: Math.exp(intercept), b: slope, n };
    } else {
      throw new Error('Unknown model ' + model);
    }
    const ys = pts.map((p) => p.densityKgM3);
    const mean = ys.reduce((s, y) => s + y, 0) / n;
    let ssTot = 0, ssRes = 0;
    for (const p of pts) {
      ssRes += (p.densityKgM3 - applyCalibration(cal, p.od)) ** 2;
      ssTot += (p.densityKgM3 - mean) ** 2;
    }
    cal.r2 = ssTot > 0 ? 1 - ssRes / ssTot : null;
    cal.rmse = Math.sqrt(ssRes / n);
    return cal;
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
    if (!cal || od === null || !isFinite(od)) return null;
    if (od <= 0) return cal.model === 'linear-offset' ? Math.max(0, cal.b) : 0;
    const v = cal.model === 'power' ? cal.a * Math.pow(od, cal.b) : cal.a * od + (cal.b || 0);
    return Math.max(0, v);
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
   * settings: { crossSectionM2, tankVolumeM3, velocityFactor }
   * velocityFactor converts the seaweed (surface) speed to the mean water speed
   * over the cross-section. 1 = use the seaweed speed as is; open channels are
   * typically 0.8-0.9 (WMO image velocimetry guide default 0.857).
   */
  function derive({ speedMs, densityKgM3, avgDensityKgM3 }, settings) {
    const k = settings.velocityFactor === undefined ? 1 : settings.velocityFactor;
    const flowM3s = speedMs === null || speedMs === undefined ? null : Math.abs(speedMs) * k * settings.crossSectionM2;
    return {
      flowM3s,
      flowLmin: flowM3s === null ? null : flowM3s * 60000,
      throughputKgMin: flowM3s === null || densityKgM3 === null || densityKgM3 === undefined ? null : densityKgM3 * flowM3s * 60,
      systemBiomassKg: avgDensityKgM3 === null || avgDensityKgM3 === undefined ? null : avgDensityKgM3 * settings.tankVolumeM3,
    };
  }

  return {
    CHANNELS,
    solveLinear,
    homography,
    applyH,
    buildWarpMap,
    makePlanes,
    warpRGB,
    lumOf,
    Background,
    percentile,
    measureFrame,
    makeScratch,
    growMask,
    GainTracker,
    profileShift,
    SpeedTracker,
    median,
    fitCalibration,
    applyCalibration,
    RollingMean,
    derive,
  };
});
