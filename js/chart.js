/* Minimal two-series time chart on a canvas (no external libraries). */
(function (root) {
  'use strict';

  function niceMax(v) {
    if (!(v > 0)) return 1;
    const p = Math.pow(10, Math.floor(Math.log10(v)));
    for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
    return 10 * p;
  }

  /**
   * series: [{ label, color, unit, points: [[t, v], ...] }] (max 2; each gets its own axis)
   * windowSeconds: how much history to show.
   */
  function drawChart(canvas, series, windowSeconds) {
    const ctx = canvas.getContext('2d');
    const dpr = window.devicePixelRatio || 1;
    const cssW = canvas.clientWidth || canvas.width;
    const cssH = Math.round(cssW * 0.3);
    if (canvas.width !== Math.round(cssW * dpr)) {
      canvas.width = Math.round(cssW * dpr);
      canvas.height = Math.round(cssH * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const W = canvas.width / dpr, H = canvas.height / dpr;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, W, H);

    const padL = 52, padR = 52, padT = 22, padB = 22;
    const plotW = W - padL - padR, plotH = H - padT - padB;

    let tMax = -Infinity;
    for (const s of series) if (s.points.length) tMax = Math.max(tMax, s.points[s.points.length - 1][0]);
    if (!isFinite(tMax)) {
      ctx.fillStyle = '#5f6b73';
      ctx.font = '13px system-ui, sans-serif';
      ctx.fillText('History appears here once readings start', padL, H / 2);
      return;
    }
    const tMin = tMax - windowSeconds;
    const x = (t) => padL + ((t - tMin) / windowSeconds) * plotW;

    // grid
    ctx.strokeStyle = '#e8ecee';
    ctx.lineWidth = 1;
    for (let i = 0; i <= 4; i++) {
      const y = padT + (plotH * i) / 4;
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(W - padR, y); ctx.stroke();
    }
    ctx.fillStyle = '#5f6b73';
    ctx.font = '11px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(`last ${Math.round(windowSeconds / 60)} min`, padL + plotW / 2, H - 6);

    series.slice(0, 2).forEach((s, idx) => {
      const pts = s.points.filter((p) => p[0] >= tMin && p[1] !== null && isFinite(p[1]));
      const vMax = niceMax(Math.max(0, ...pts.map((p) => p[1])));
      const y = (v) => padT + plotH - (v / vMax) * plotH;

      // axis labels
      ctx.fillStyle = s.color;
      ctx.textAlign = idx === 0 ? 'right' : 'left';
      const ax = idx === 0 ? padL - 6 : W - padR + 6;
      for (let i = 0; i <= 4; i++) {
        const v = (vMax * (4 - i)) / 4;
        ctx.fillText(formatTick(v), ax, padT + (plotH * i) / 4 + 4);
      }
      ctx.textAlign = idx === 0 ? 'left' : 'right';
      ctx.font = '12px system-ui, sans-serif';
      ctx.fillText(`${s.label} (${s.unit})`, idx === 0 ? padL : W - padR, 14);
      ctx.font = '11px system-ui, sans-serif';

      ctx.strokeStyle = s.color;
      ctx.lineWidth = 2;
      ctx.beginPath();
      let started = false;
      let lastT = null;
      for (const p of pts) {
        const gap = lastT !== null && p[0] - lastT > 5;
        if (!started || gap) { ctx.moveTo(x(p[0]), y(p[1])); started = true; }
        else ctx.lineTo(x(p[0]), y(p[1]));
        lastT = p[0];
      }
      ctx.stroke();
    });
  }

  function formatTick(v) {
    if (v === 0) return '0';
    if (v >= 100) return v.toFixed(0);
    if (v >= 1) return v.toFixed(1);
    return v.toFixed(2);
  }

  root.SDTChart = { drawChart };
})(this);
