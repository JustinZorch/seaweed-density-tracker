/*
 * Synthetic demo source: a white trough liner with dark red seaweed clumps
 * drifting along at a known speed, changing shape slowly, with moving glare
 * spots and bubbles. Used to try the app without a camera and to check that
 * speed tracking recovers the true speed.
 */
(function (root) {
  'use strict';

  class DemoSource {
    constructor(opts) {
      opts = opts || {};
      this.width = opts.width || 960;
      this.height = opts.height || 400;
      this.metresPerPixel = opts.metresPerPixel || 1.0 / this.width; // view = 1 m long
      this.speedMs = opts.speedMs !== undefined ? opts.speedMs : 0.04;
      this.canvas = document.createElement('canvas');
      this.canvas.width = this.width;
      this.canvas.height = this.height;
      this.ctx = this.canvas.getContext('2d');
      this.t0 = performance.now() / 1000;
      this.rand = mulberry32(opts.seed || 7);
      // Clumps live on a long loop of "trough", longer than the view.
      this.loopLength = this.width * 3;
      this.clumps = [];
      for (let i = 0; i < 26; i++) this.clumps.push(this._makeClump(this.rand() * this.loopLength));
      this.glints = [];
      for (let i = 0; i < 6; i++) this.glints.push({ x: this.rand() * this.width, y: this.rand() * this.height, phase: this.rand() * 6 });
      this.liner = this._makeLiner();
    }

    _makeClump(x) {
      const r = this.rand;
      const lobes = [];
      const n = 6 + Math.floor(r() * 10);
      const size = 25 + r() * 70;
      for (let i = 0; i < n; i++) {
        lobes.push({ dx: (r() - 0.5) * size * 1.6, dy: (r() - 0.5) * size * 1.2, rad: size * (0.25 + r() * 0.45), w: r() * 6.28, alpha: 0.35 + r() * 0.4 });
      }
      return { x, y: 40 + r() * (this.height - 80), lobes };
    }

    _makeLiner() {
      const c = document.createElement('canvas');
      c.width = this.width; c.height = this.height;
      const g = c.getContext('2d');
      const grad = g.createLinearGradient(0, 0, 0, this.height);
      grad.addColorStop(0, '#d9dcd4');
      grad.addColorStop(0.5, '#eef0ea');
      grad.addColorStop(1, '#d4d8d0');
      g.fillStyle = grad;
      g.fillRect(0, 0, this.width, this.height);
      return c;
    }

    get time() { return performance.now() / 1000 - this.t0; }

    /** Draws the current frame and returns the canvas. */
    render() {
      const t = this.time;
      const g = this.ctx;
      g.globalCompositeOperation = 'source-over';
      g.globalAlpha = 1;
      g.drawImage(this.liner, 0, 0);
      const shift = (this.speedMs * t) / this.metresPerPixel;
      g.globalCompositeOperation = 'multiply';
      for (const c of this.clumps) {
        let x = (((c.x + shift) % this.loopLength) + this.loopLength) % this.loopLength - this.width;
        if (x < -200 || x > this.width + 200) continue;
        for (const l of c.lobes) {
          const wob = 1 + 0.15 * Math.sin(t * 0.7 + l.w); // clumps slowly change shape
          g.globalAlpha = l.alpha;
          g.fillStyle = '#5a1e24';
          g.beginPath();
          g.ellipse(x + l.dx * wob, c.y + l.dy, l.rad * wob, l.rad * 0.8, l.w, 0, 6.283);
          g.fill();
        }
      }
      g.globalCompositeOperation = 'source-over';
      // glare: bright moving blobs
      for (const s of this.glints) {
        g.globalAlpha = 0.95;
        g.fillStyle = '#ffffff';
        g.beginPath();
        g.ellipse(s.x + 25 * Math.sin(t * 0.9 + s.phase), s.y + 10 * Math.cos(t * 1.3 + s.phase), 18, 6, 0.3, 0, 6.283);
        g.fill();
      }
      // bubbles
      g.globalAlpha = 1;
      for (let i = 0; i < 25; i++) {
        const bx = (i * 137.5 + shift * 1.0) % this.width;
        const by = (i * 71.3) % this.height;
        g.fillStyle = '#ffffff';
        g.fillRect(bx, by, 2, 2);
      }
      return this.canvas;
    }
  }

  function mulberry32(a) {
    return function () {
      a |= 0; a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  root.SDTDemo = { DemoSource };
})(this);
