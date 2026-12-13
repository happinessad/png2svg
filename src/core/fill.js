// Fill fitting: solid color vs linear/radial gradient per region.
// A gradient is only used when it explains the region far better than a
// solid (strict thresholds) — this keeps flat art flat while still
// capturing skies, spheres and glossy panels in photo mode.
import { clamp } from './color.js';

function solve3(A, b) {
  const M = [
    [A[0][0], A[0][1], A[0][2], b[0]],
    [A[1][0], A[1][1], A[1][2], b[1]],
    [A[2][0], A[2][1], A[2][2], b[2]],
  ];
  for (let i = 0; i < 3; i++) {
    let piv = i;
    for (let r = i + 1; r < 3; r++) if (Math.abs(M[r][i]) > Math.abs(M[piv][i])) piv = r;
    if (Math.abs(M[piv][i]) < 1e-9) return null;
    [M[i], M[piv]] = [M[piv], M[i]];
    const d = M[i][i];
    for (let c = i; c < 4; c++) M[i][c] /= d;
    for (let r = 0; r < 3; r++) {
      if (r === i) continue;
      const f = M[r][i];
      for (let c = i; c < 4; c++) M[r][c] -= f * M[i][c];
    }
  }
  return [M[0][3], M[1][3], M[2][3]];
}

const samplePixels = (pixels, max = 5000) => {
  const step = Math.max(1, Math.floor(pixels.length / max));
  const out = [];
  for (let i = 0; i < pixels.length; i += step) out.push(pixels[i]);
  return out;
};

/** Fit a fill for one region's pixels. Returns a fill descriptor. */
export function fitRegionFill(pixels, rgba, W, H, opts = {}) {
  const allowGradients = opts.gradients !== false;
  const n = pixels.length;
  if (!n) return { kind: 'solid', color: [0, 0, 0] };
  const sample = samplePixels(pixels);
  let sr = 0, sg = 0, sb = 0;
  for (const idx of sample) { const p = idx * 4; sr += rgba[p]; sg += rgba[p + 1]; sb += rgba[p + 2]; }
  const m = sample.length;
  const mean = [sr / m, sg / m, sb / m];
  let sse = 0;
  for (const idx of sample) {
    const p = idx * 4;
    sse += (rgba[p] - mean[0]) ** 2 + (rgba[p + 1] - mean[1]) ** 2 + (rgba[p + 2] - mean[2]) ** 2;
  }
  const solidMSE = sse / m;
  const solid = { kind: 'solid', color: mean.map(Math.round), mse: solidMSE };
  if (!allowGradients || n < 120 || solidMSE < 20) return solid;

  // Plane regression per channel -> gradient direction.
  let sx = 0, sy = 0, sxx = 0, sxy = 0, syy = 0;
  let sxR = 0, syR = 0, sxG = 0, syG = 0, sxB = 0, syB = 0, cR = 0, cG = 0, cB = 0;
  for (const idx of sample) {
    const x = idx % W, y = (idx / W) | 0, p = idx * 4;
    sx += x; sy += y; sxx += x * x; sxy += x * y; syy += y * y;
    sxR += x * rgba[p]; syR += y * rgba[p];
    sxG += x * rgba[p + 1]; syG += y * rgba[p + 1];
    sxB += x * rgba[p + 2]; syB += y * rgba[p + 2];
    cR += rgba[p]; cG += rgba[p + 1]; cB += rgba[p + 2];
  }
  const A = [[sxx, sxy, sx], [sxy, syy, sy], [sx, sy, m]];
  const fR = solve3(A, [sxR, syR, cR]), fG = solve3(A, [sxG, syG, cG]), fB = solve3(A, [sxB, syB, cB]);

  let best = solid;
  let bestMSE = solidMSE;

  if (fR && fG && fB) {
    const Jxx = fR[0] ** 2 + fG[0] ** 2 + fB[0] ** 2;
    const Jyy = fR[1] ** 2 + fG[1] ** 2 + fB[1] ** 2;
    const Jxy = fR[0] * fR[1] + fG[0] * fG[1] + fB[0] * fB[1];
    const th = 0.5 * Math.atan2(2 * Jxy, Jxx - Jyy);
    const ux = Math.cos(th), uy = Math.sin(th);
    let t0 = Infinity, t1 = -Infinity;
    for (const idx of sample) {
      const t = (idx % W) * ux + ((idx / W) | 0) * uy;
      if (t < t0) t0 = t; if (t > t1) t1 = t;
    }
    const span = t1 - t0;
    if (span > 10) {
      let st = 0, stt = 0, stR = 0, stG = 0, stB = 0;
      for (const idx of sample) {
        const t = (((idx % W) * ux + ((idx / W) | 0) * uy) - t0) / span;
        const p = idx * 4;
        st += t; stt += t * t;
        stR += t * rgba[p]; stG += t * rgba[p + 1]; stB += t * rgba[p + 2];
      }
      const den = m * stt - st * st;
      if (Math.abs(den) > 1e-9) {
        const lin = (s1, s0) => {
          const slope = (m * s1 - st * s0) / den;
          return { slope, intercept: (s0 - slope * st) / m };
        };
        const lR = lin(stR, cR), lG = lin(stG, cG), lB = lin(stB, cB);
        const evalAt = (l, t) => l.intercept + l.slope * t;
        let gSSE = 0;
        for (const idx of sample) {
          const t = (((idx % W) * ux + ((idx / W) | 0) * uy) - t0) / span;
          const p = idx * 4;
          gSSE += (rgba[p] - evalAt(lR, t)) ** 2 + (rgba[p + 1] - evalAt(lG, t)) ** 2 + (rgba[p + 2] - evalAt(lB, t)) ** 2;
        }
        const gMSE = gSSE / m;
        const c0 = [0, 1, 2].map(i => clamp(Math.round(evalAt([lR, lG, lB][i], 0)), 0, 255));
        const c1 = [0, 1, 2].map(i => clamp(Math.round(evalAt([lR, lG, lB][i], 1)), 0, 255));
        let stops = [{ o: 0, c: c0 }, { o: 1, c: c1 }];
        let finalMSE = gMSE;

        // Optional middle stop for non-linear gradients (sunsets, glows).
        let mr = 0, mg = 0, mb = 0, mc = 0;
        for (const idx of sample) {
          const t = (((idx % W) * ux + ((idx / W) | 0) * uy) - t0) / span;
          if (t > 0.4 && t < 0.6) { const p = idx * 4; mr += rgba[p]; mg += rgba[p + 1]; mb += rgba[p + 2]; mc++; }
        }
        if (mc >= 10 && gMSE > 80) {
          const cm = [mr / mc, mg / mc, mb / mc].map(v => clamp(Math.round(v), 0, 255));
          let s3 = 0;
          for (const idx of sample) {
            const t = clamp((((idx % W) * ux + ((idx / W) | 0) * uy) - t0) / span, 0, 1);
            const p = idx * 4;
            const a = t < 0.5 ? c0 : cm, b = t < 0.5 ? cm : c1, q = t < 0.5 ? t * 2 : (t - 0.5) * 2;
            s3 += (rgba[p] - (a[0] + (b[0] - a[0]) * q)) ** 2 + (rgba[p + 1] - (a[1] + (b[1] - a[1]) * q)) ** 2 + (rgba[p + 2] - (a[2] + (b[2] - a[2]) * q)) ** 2;
          }
          const m3 = s3 / m;
          if (m3 < gMSE * 0.62) {
            stops = [{ o: 0, c: c0 }, { o: 0.5, c: cm }, { o: 1, c: c1 }];
            finalMSE = m3;
          }
        }
        if (1 - finalMSE / (solidMSE + 1e-5) >= 0.38 && solidMSE - finalMSE >= 22) {
          const cx = sx / m, cy = sy / m, tc = cx * ux + cy * uy;
          best = {
            kind: 'linear', stops, mse: finalMSE,
            x1: cx + ux * (t0 - tc), y1: cy + uy * (t0 - tc),
            x2: cx + ux * (t1 - tc), y2: cy + uy * (t1 - tc),
          };
          bestMSE = finalMSE;
        }
      }
    }
  }

  // Radial candidate (spheres / highlights): centroid and a center pulled
  // toward the brightest sampled pixel.
  if (n >= 220) {
    const cx = sx / m, cy = sy / m;
    let maxL = -1, hx = cx, hy = cy;
    for (const idx of sample) {
      const p = idx * 4;
      const lum = 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2];
      if (lum > maxL) { maxL = lum; hx = idx % W; hy = (idx / W) | 0; }
    }
    const candidates = [[cx, cy], [cx * 0.45 + hx * 0.55, cy * 0.45 + hy * 0.55]];
    for (const [rcx, rcy] of candidates) {
      let maxR = 1;
      for (const idx of sample) {
        const d = Math.hypot((idx % W) - rcx, ((idx / W) | 0) - rcy);
        if (d > maxR) maxR = d;
      }
      let sr2 = 0, srr = 0, srR = 0, srG = 0, srB = 0;
      for (const idx of sample) {
        const r = Math.hypot((idx % W) - rcx, ((idx / W) | 0) - rcy) / maxR;
        const p = idx * 4;
        sr2 += r; srr += r * r;
        srR += r * rgba[p]; srG += r * rgba[p + 1]; srB += r * rgba[p + 2];
      }
      const den = m * srr - sr2 * sr2;
      if (Math.abs(den) < 1e-9) continue;
      const fit1 = (s1, s0) => { const slope = (m * s1 - sr2 * s0) / den; return { slope, intercept: (s0 - slope * sr2) / m }; };
      const lR = fit1(srR, cR), lG = fit1(srG, cG), lB = fit1(srB, cB);
      let rSSE = 0;
      for (const idx of sample) {
        const r = Math.hypot((idx % W) - rcx, ((idx / W) | 0) - rcy) / maxR;
        const p = idx * 4;
        rSSE += (rgba[p] - (lR.intercept + lR.slope * r)) ** 2 + (rgba[p + 1] - (lG.intercept + lG.slope * r)) ** 2 + (rgba[p + 2] - (lB.intercept + lB.slope * r)) ** 2;
      }
      const radialMSE = rSSE / m;
      if (1 - radialMSE / (solidMSE + 1e-5) >= 0.45 && radialMSE < bestMSE * 0.75 && solidMSE - radialMSE >= 28) {
        const stop = (l, t) => clamp(Math.round(l.intercept + l.slope * t), 0, 255);
        best = {
          kind: 'radial', cx: rcx, cy: rcy, r: maxR, mse: radialMSE,
          stops: [
            { o: 0, c: [stop(lR, 0), stop(lG, 0), stop(lB, 0)] },
            { o: 1, c: [stop(lR, 1), stop(lG, 1), stop(lB, 1)] },
          ],
        };
        bestMSE = radialMSE;
      }
    }
  }
  return best;
}
