// Geometry: simplification, corner-aware smoothing and Bezier fitting.
//
// This module is the heart of the "clean letters" fix:
//  - collinear points are removed (stems become real straight lines),
//  - Douglas-Peucker flattens pixel staircases,
//  - sharp corners are detected and preserved (never smoothed across),
//  - runs between corners that are nearly straight are snapped to a
//    single line segment instead of a wiggly curve,
//  - remaining curved runs get a light smoothing pass + cubic fit.
import { clamp } from './color.js';

export const pt = (x, y) => ({ x, y });
export const dist = (a, b) => Math.hypot(b.x - a.x, b.y - a.y);
export const distSq = (a, b) => { const dx = b.x - a.x, dy = b.y - a.y; return dx * dx + dy * dy; };

export function distToSegment(p, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  if (l2 < 1e-12) return Math.hypot(p.x - a.x, p.y - a.y);
  let t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2;
  t = clamp(t, 0, 1);
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

export function polygonArea(pts) {
  let a = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i], q = pts[(i + 1) % pts.length];
    a += p.x * q.y - q.x * p.y;
  }
  return a / 2;
}

export function bboxOf(pts) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of pts) {
    if (p.x < x0) x0 = p.x; if (p.y < y0) y0 = p.y;
    if (p.x > x1) x1 = p.x; if (p.y > y1) y1 = p.y;
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** Remove points that lie exactly on the segment between neighbours. */
export function removeCollinear(pts, closed) {
  if (pts.length < 3) return pts.slice();
  const out = [];
  const n = pts.length;
  const count = closed ? n : n;
  for (let i = 0; i < count; i++) {
    if (!closed && (i === 0 || i === n - 1)) { out.push(pts[i]); continue; }
    const p0 = pts[(i - 1 + n) % n], p1 = pts[i], p2 = pts[(i + 1) % n];
    const cross = (p1.x - p0.x) * (p2.y - p1.y) - (p1.y - p0.y) * (p2.x - p1.x);
    if (cross !== 0) out.push(p1);
  }
  return out.length >= 2 ? out : pts.slice();
}

function dpOpen(pts, eps) {
  const n = pts.length;
  if (n <= 2) return pts.slice();
  const keep = new Uint8Array(n);
  keep[0] = keep[n - 1] = 1;
  const stack = [[0, n - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    let maxD = eps, maxI = -1;
    for (let i = a + 1; i < b; i++) {
      const d = distToSegment(pts[i], pts[a], pts[b]);
      if (d > maxD) { maxD = d; maxI = i; }
    }
    if (maxI > 0) {
      keep[maxI] = 1;
      stack.push([a, maxI], [maxI, b]);
    }
  }
  const out = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(pts[i]);
  return out;
}

/** Douglas-Peucker for a closed loop (splits at the point farthest from p0). */
export function douglasPeucker(pts, eps, closed) {
  if (pts.length <= 3) return pts.slice();
  if (!closed) return dpOpen(pts, eps);
  let far = 0, fd = -1;
  for (let i = 1; i < pts.length; i++) {
    const d = distSq(pts[0], pts[i]);
    if (d > fd) { fd = d; far = i; }
  }
  const chainA = pts.slice(0, far + 1);
  const chainB = pts.slice(far).concat([pts[0]]);
  const a = dpOpen(chainA, eps);
  const b = dpOpen(chainB, eps);
  const out = a.slice(0, -1).concat(b.slice(0, -1));
  return out.length >= 3 ? out : pts.slice();
}

/** Detect sharp corners: turn angle measured over a small look-ahead window. */
export function detectCorners(pts, closed, { window = 3.5, angleDeg = 52 } = {}) {
  const n = pts.length;
  const isC = new Uint8Array(n);
  // Cap the look-ahead by loop size: on a tiny loop (perimeter < window)
  // the look wraps the whole contour and every point reads as a corner.
  let totalLen = 0;
  for (let i = 1; i < n; i++) totalLen += dist(pts[i], pts[i - 1]);
  if (closed && n > 2) totalLen += dist(pts[0], pts[n - 1]);
  if (totalLen > 0) window = Math.min(window, Math.max(1.2, totalLen * 0.22));
  const thresh = Math.cos((angleDeg * Math.PI) / 180); // corner when turn angle exceeds angleDeg
  const look = (start, dir) => {
    let acc = 0, idx = start;
    for (let s = 0; s < n; s++) {
      const nxt = (idx + dir + n) % n;
      acc += dist(pts[idx], pts[nxt]);
      idx = nxt;
      if (acc >= window) break;
      if (!closed && (idx <= 0 || idx >= n - 1)) break;
    }
    return pts[idx];
  };
  for (let i = 0; i < n; i++) {
    if (!closed && (i === 0 || i === n - 1)) { isC[i] = 1; continue; }
    const pb = look(i, -1), pf = look(i, 1), p = pts[i];
    const v1x = p.x - pb.x, v1y = p.y - pb.y;
    const v2x = pf.x - p.x, v2y = pf.y - p.y;
    const l1 = Math.hypot(v1x, v1y), l2 = Math.hypot(v2x, v2y);
    if (l1 < 0.5 || l2 < 0.5) continue;
    const cos = (v1x * v2x + v1y * v2y) / (l1 * l2);
    if (cos < thresh) isC[i] = 1;
  }
  return isC;
}



function maxDevToChord(pts) {
  const a = pts[0], b = pts[pts.length - 1];
  let m = 0;
  for (let i = 1; i < pts.length - 1; i++) {
    const d = distToSegment(pts[i], a, b);
    if (d > m) m = d;
  }
  return m;
}

const evalCubic = (p0, p1, p2, p3, t) => {
  const u = 1 - t;
  return {
    x: u * u * u * p0.x + 3 * u * u * t * p1.x + 3 * u * t * t * p2.x + t * t * t * p3.x,
    y: u * u * u * p0.y + 3 * u * u * t * p1.y + 3 * u * t * t * p2.y + t * t * t * p3.y,
  };
};

/**
 * Unconstrained least-squares cubic fit for one run.
 * Endpoint-tangent (Schneider) fitting is unreliable on sparse DP points:
 * the tangent estimate from the nearest retained point can be tens of
 * degrees off, which bows the curve. Free control points (bounded to a
 * slightly expanded chord box so they can never explode) fit arcs and
 * S-curves far more robustly; recursion splits whatever still errs.
 */
function fitCubic(ch, dense) {
  const m = ch.length;
  const p0 = ch[0], p3 = ch[m - 1];
  // Fit samples: when dense points are available, subdivide every dense
  // segment to <=6px. Sparse DP points alone cluster at corners and leave
  // long straight stretches unconstrained (wild controls that sag between
  // samples); dense subdivided samples condition the fit everywhere.
  const samples = [];
  if (dense && dense.pts.length > 2) {
    const dp = dense.pts;
    let totalLen = 0;
    const segLen = new Float64Array(dp.length);
    for (let i = 1; i < dp.length; i++) { segLen[i] = dist(dp[i], dp[i - 1]); totalLen += segLen[i]; }
    if (totalLen > 1e-9) {
      let acc = 0;
      for (let i = 0; i < dp.length - 1; i++) {
        const steps = Math.max(1, Math.ceil(segLen[i + 1] / 6));
        for (let sIdx = 0; sIdx < steps; sIdx++) {
          const f = sIdx / steps;
          samples.push({
            x: dp[i].x + (dp[i + 1].x - dp[i].x) * f,
            y: dp[i].y + (dp[i + 1].y - dp[i].y) * f,
            t: (acc + segLen[i + 1] * f) / totalLen,
            idx: dense.idx[i],
            isDense: true,
          });
        }
        acc += segLen[i + 1];
      }
      samples.push({ x: dp[dp.length - 1].x, y: dp[dp.length - 1].y, t: 1, idx: dense.idx[dense.idx.length - 1], isDense: true });
    }
  }
  if (!samples.length) {
    const u = new Float64Array(m);
    for (let i = 1; i < m; i++) u[i] = u[i - 1] + dist(ch[i], ch[i - 1]);
    const total = u[m - 1] || 1e-9;
    for (let i = 0; i < m; i++) samples.push({ x: ch[i].x, y: ch[i].y, t: u[i] / total, idx: i, isDense: false });
  }
  const chord = dist(p0, p3);
  let p1 = { x: p0.x + (p3.x - p0.x) / 3, y: p0.y + (p3.y - p0.y) / 3 };
  let p2 = { x: p0.x + 2 * (p3.x - p0.x) / 3, y: p0.y + 2 * (p3.y - p0.y) / 3 };
  {
    let C00 = 0, C01 = 0, C11 = 0;
    let X0x = 0, X0y = 0, X1x = 0, X1y = 0;
    for (const smp of samples) {
      const t = smp.t, it = 1 - t;
      const b0 = it * it * it, b1 = 3 * it * it * t, b2 = 3 * it * t * t, b3 = t * t * t;
      C00 += b1 * b1; C01 += b1 * b2; C11 += b2 * b2;
      const rx = smp.x - (b0 * p0.x + b3 * p3.x);
      const ry = smp.y - (b0 * p0.y + b3 * p3.y);
      X0x += b1 * rx; X0y += b1 * ry;
      X1x += b2 * rx; X1y += b2 * ry;
    }
    const det = C00 * C11 - C01 * C01;
    if (Math.abs(det) > 1e-9 * (C00 * C11 + 1e-12)) {
      p1 = { x: (X0x * C11 - X1x * C01) / det, y: (X0y * C11 - X1y * C01) / det };
      p2 = { x: (C00 * X1x - C01 * X0x) / det, y: (C00 * X1y - C01 * X0y) / det };
    }
    // Bound controls to the chord box expanded by 0.4*chord: prevents any
    // runaway control from bowing the curve far outside the run's extent.
    const pad = chord * 0.4 + 1;
    const bx0 = Math.min(p0.x, p3.x) - pad, bx1 = Math.max(p0.x, p3.x) + pad;
    const by0 = Math.min(p0.y, p3.y) - pad, by1 = Math.max(p0.y, p3.y) + pad;
    p1 = { x: clamp(p1.x, bx0, bx1), y: clamp(p1.y, by0, by1) };
    p2 = { x: clamp(p2.x, bx0, bx1), y: clamp(p2.y, by0, by1) };
  }
  let maxErr = 0, maxI = (m / 2) | 0;
  for (const smp of samples) {
    if (smp.t <= 0 || smp.t >= 1) continue;
    const q = evalCubic(p0, p1, p2, p3, smp.t);
    const dx = smp.x - q.x, dy = smp.y - q.y;
    let e;
    if (smp.isDense) {
      // Perpendicular distance only: dense samples are parameterized by
      // their own arc length, so a tangential offset is not an error.
      const t = smp.t, it = 1 - t;
      const tx = 3 * it * it * (p1.x - p0.x) + 6 * it * t * (p2.x - p1.x) + 3 * t * t * (p3.x - p2.x);
      const ty = 3 * it * it * (p1.y - p0.y) + 6 * it * t * (p2.y - p1.y) + 3 * t * t * (p3.y - p2.y);
      const tl = Math.hypot(tx, ty);
      e = tl > 1e-9 ? Math.abs((dx * ty - dy * tx) / tl) : Math.hypot(dx, dy);
    } else {
      e = Math.hypot(dx, dy);
    }
    if (e > maxErr) { maxErr = e; maxI = smp.idx; }
  }
  return { p1, p2, maxErr, maxI };
}

function fitRunRecursive(pts, tol, depth, out, dense, fitOpts) {
  const a = pts[0], b = pts[pts.length - 1];
  // Photo mode (fitOpts set): line only when truly straight (dev <=
  // 0.45px) — a gentle arc with 0.8px sagitta snapped to a chord here,
  // faceting every curve; staircase diagonals still become lines via
  // the ctrlDev check after the cubic fit. Flat mode (no fitOpts) keeps
  // the strict within-tolerance-is-a-line rule glyphs rely on.
  if (pts.length <= 2 || maxDevToChord(pts) <= (fitOpts?.lineTol ?? tol)) {
    out.push({ t: 'L', x0: a.x, y0: a.y, x: b.x, y: b.y });
    return;
  }
  const { p1, p2, maxErr, maxI } = fitCubic(pts, dense);
  const ctrlDev = Math.max(distToSegment(p1, a, b), distToSegment(p2, a, b));
  // Soft tolerance: dense samples are a 1px pixel staircase whose own
  // deviation from the true curve is ~0.5-1px, so a cubic missing tol by
  // a hair is still the right smooth curve. Insisting on tol exactly
  // splits at the run ends (max error sits at the first/last sample) and
  // leaves faceted chords — the staircase look this fitting exists to
  // remove. Straight runs are still lines (ctrlDev check below).
  const badFit = maxErr > tol * (fitOpts?.soft ?? 1);
  if (!badFit) {
    if (ctrlDev <= tol * 0.35) out.push({ t: 'L', x0: a.x, y0: a.y, x: b.x, y: b.y });
    else out.push({ t: 'C', x0: a.x, y0: a.y, cx1: p1.x, cy1: p1.y, cx2: p2.x, cy2: p2.y, x: b.x, y: b.y });
    return;
  }
  if (pts.length <= 4 || depth >= 12) {
    // Short bad runs (photo): smooth Catmull-Rom cubics through the
    // points instead of faceted chords. Through-points + neighbour
    // tangents cannot explode the way a free LS cubic can on 3-4
    // samples. Flat mode keeps the exact polyline fallback.
    if (fitOpts?.cr && pts.length >= 3) {
      const P = (i) => pts[clamp(i, 0, pts.length - 1)];
      for (let i = 0; i < pts.length - 1; i++) {
        const p0 = P(i - 1), p1p = P(i), p2p = P(i + 1), p3 = P(i + 2);
        out.push({
          t: 'C', x0: p1p.x, y0: p1p.y,
          cx1: p1p.x + (p2p.x - p0.x) / 6, cy1: p1p.y + (p2p.y - p0.y) / 6,
          cx2: p2p.x - (p3.x - p1p.x) / 6, cy2: p2p.y - (p3.y - p1p.y) / 6,
          x: p2p.x, y: p2p.y,
        });
      }
    } else {
      for (let i = 1; i < pts.length; i++) {
        out.push({ t: 'L', x0: pts[i - 1].x, y0: pts[i - 1].y, x: pts[i].x, y: pts[i].y });
      }
    }
    return;
  }
  const si = clamp(maxI, 1, pts.length - 2);
  let leftDense = null, rightDense = null;
  if (dense) {
    // Partition dense points at the split point itself (object identity).
    // Filtering by idx <= si is wrong: every dense point between run[si]
    // and run[si+1] carries idx == si, so the left subrun would inherit a
    // tail past its endpoint. Validating sub-cubics against those points
    // made endpoint errors huge, splits degenerated to the polyline ends,
    // and curved runs fell back to faceted DP chords (pixel staircases).
    let sj = -1;
    for (let j = 0; j < dense.pts.length; j++) {
      if (dense.pts[j] === pts[si]) { sj = j; break; }
    }
    if (sj > 0 && sj < dense.pts.length - 1) {
      leftDense = { pts: dense.pts.slice(0, sj + 1), idx: dense.idx.slice(0, sj + 1) };
      rightDense = {
        pts: dense.pts.slice(sj),
        idx: dense.idx.slice(sj).map(v => Math.max(0, v - si)),
      };
    } else {
      const lp = [], li = [], rp = [], ri = [];
      for (let j = 0; j < dense.pts.length; j++) {
        if (dense.idx[j] < si || dense.pts[j] === pts[si]) { lp.push(dense.pts[j]); li.push(dense.idx[j]); if (dense.pts[j] === pts[si]) break; }
      }
      for (let j = 0; j < dense.pts.length; j++) {
        if (dense.idx[j] >= si) { rp.push(dense.pts[j]); ri.push(dense.idx[j] - si); }
      }
      leftDense = { pts: lp, idx: li };
      rightDense = { pts: rp, idx: ri };
    }
  }
  fitRunRecursive(pts.slice(0, si + 1), tol, depth + 1, out, leftDense, fitOpts);
  fitRunRecursive(pts.slice(si), tol, depth + 1, out, rightDense, fitOpts);
}

/** Fit an open polyline run with lines/cubics within tolerance.
 *  `dense` optionally carries the pre-simplification points of this run
 *  ({pts, idx} with idx = index into pts) for sag validation. */
export function fitRun(pts, tol, dense = null, fitOpts = undefined) {
  if (pts.length < 2) return [];
  const out = [];
  fitRunRecursive(pts, tol, 0, out, dense, fitOpts);
  return out;
}

function lineSeg(a, b) { return { t: 'L', x0: a.x, y0: a.y, x: b.x, y: b.y }; }

/**
 * Convert a raw traced loop into clean segments.
 * opts: { epsilon, bezierTol, cornerAngleDeg, smoothing }
 */
export function contourToSegments(rawPts, closed, opts = {}) {
  const epsilon = opts.epsilon ?? 0.9;
  const bezierTol = opts.bezierTol ?? epsilon;
  const smoothing = opts.smoothing !== false;
  let pts = removeCollinear(rawPts, closed);
  // Pre-smooth the dense raw loop (never across corners) BEFORE DP.
  // Smoothing after DP would drag sparse curve samples inward and bow
  // straight edges; smoothing the 1px staircase first just removes steps.
  let denseCorners = null;
  if (smoothing && pts.length >= 5) {
    // With strong photo smoothing, pin only corners that stay sharp over
    // a long baseline (true edges); wiggle peaks turn hard over 3-5px
    // but average out over 12px, and pinning them preserved the teeth.
    const rawCorners = opts.smoothWindow > 0
      ? detectCorners(pts, closed, { angleDeg: opts.smoothCornerAngleDeg ?? 70, window: opts.smoothCornerWindow ?? 12 })
      : detectCorners(pts, closed, { angleDeg: opts.cornerAngleDeg ?? 52, window: opts.cornerWindow ?? 3.5 });
    denseCorners = rawCorners;
    const n = pts.length;
    if (opts.smoothWindow > 0) {
      // Photo mode: Gaussian smoothing along the loop arc (index window,
      // truncated at corners and at >4px gaps). Segmentation boundaries
      // wiggle ±2px at 4-8px wavelength around the true edge — much more
      // than the 1px staircase — and a tol-1px cubic cannot iron those
      // out; it fragments into chords following every wiggle. Smoothing
      // the dense loop first (corners pinned) leaves a boundary that is
      // one smooth curve, which DP + one cubic per arc can represent.
      const W = Math.max(1, Math.min(Math.round(opts.smoothWindow), Math.floor(n / 5) || 1));
      const sigma = Math.max(0.8, W * 0.55);
      const passes = Math.max(1, Math.round(opts.smoothPasses ?? 2));
      for (let pass = 0; pass < passes; pass++) {
        const src = pts;
        const dst = src.map(p => ({ x: p.x, y: p.y }));
        for (let i = 0; i < n; i++) {
          if (rawCorners[i]) continue;
          if (!closed && (i === 0 || i === n - 1)) continue;
          let wx = 0, wy = 0, ws = 0;
          for (let dir = -1; dir <= 1; dir += 2) {
            let last = i;
            for (let k = 1; k <= W; k++) {
              let j = i + dir * k;
              if (closed) j = ((j % n) + n) % n;
              else if (j < 0 || j >= n) break;
              if (Math.hypot(src[j].x - src[last].x, src[j].y - src[last].y) > 4) break;
              const w = Math.exp(-(k * k) / (2 * sigma * sigma));
              wx += w * src[j].x; wy += w * src[j].y; ws += w;
              if (rawCorners[j]) break;
              last = j;
            }
          }
          if (ws > 0) {
            const selfW = 1;
            dst[i] = {
              x: (wx + selfW * src[i].x) / (ws + selfW),
              y: (wy + selfW * src[i].y) / (ws + selfW),
            };
          }
        }
        pts = dst;
      }
    } else {
      const sm = pts.map(p => ({ x: p.x, y: p.y }));
      for (let i = 0; i < n; i++) {
        if (rawCorners[i]) continue;
        if (!closed && (i === 0 || i === n - 1)) continue;
        const p0 = pts[(i - 1 + n) % n], p1 = pts[i], p2 = pts[(i + 1) % n];
        // Only smooth dense staircase points. After collinear removal the
        // neighbours of an arc junction can be hundreds of px away along a
        // straight edge, and averaging with them would drag the junction.
        const d0 = Math.hypot(p1.x - p0.x, p1.y - p0.y);
        const d1 = Math.hypot(p2.x - p1.x, p2.y - p1.y);
        if (d0 > 3.5 || d1 > 3.5 || d0 < 0.3 || d1 < 0.3) continue;
        sm[i] = {
          x: 0.25 * p0.x + 0.5 * p1.x + 0.25 * p2.x,
          y: 0.25 * p0.y + 0.5 * p1.y + 0.25 * p2.y,
        };
      }
      pts = sm;
    }
  }
  // Optional outward dilation (photo mode): independently simplified
  // contours of adjacent regions can leave hairline gaps along shared
  // boundaries, which show the background color as bright seams.
  // Displacing every point ~0.7px outward (region interior is on the
  // right of travel in traced loops) turns gaps into harmless overlaps
  // that painter's order resolves.
  if (opts.dilate && closed && pts.length >= 3) {
    // Scale dilation by loop size: a fixed 0.5-0.7px expansion triples
    // the area of a 5px feature dot (injected details then lose their
    // trial), while large regions need the full amount to close gaps.
    let perim = 0;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i], b = pts[(i + 1) % pts.length];
      perim += Math.hypot(b.x - a.x, b.y - a.y);
    }
    // dilateFlat: constant amount for every loop (dense posterize, where
    // tens of thousands of tiny components each need gap-covering
    // dilation along shared boundaries, not a perimeter-scaled one).
    const dAmt = opts.dilateFlat ? opts.dilate : opts.dilate * Math.min(1, Math.max(opts.dilateMin ?? 0.15, perim / (opts.dilateScale ?? 220)));
    const nPts = pts.length;
    pts = pts.map((p, i) => {
      const prev = pts[(i - 1 + nPts) % nPts], next = pts[(i + 1) % nPts];
      let d1x = p.x - prev.x, d1y = p.y - prev.y;
      let d2x = next.x - p.x, d2y = next.y - p.y;
      const l1 = Math.hypot(d1x, d1y), l2 = Math.hypot(d2x, d2y);
      if (l1 < 1e-6 || l2 < 1e-6) return p;
      d1x /= l1; d1y /= l1; d2x /= l2; d2y /= l2;
      // Left normals (outward, since interior is on the right of travel):
      const mx = d1y + d2y, my = -d1x - d2x;
      const ml = Math.hypot(mx, my);
      if (ml < 1e-6) return p;
      const ux = mx / ml, uy = my / ml;
      const denom = Math.max(0.35, ux * d1y - uy * d1x);
      const scale = Math.min(dAmt / denom, dAmt * 1.8);
      return { x: p.x + ux * scale, y: p.y + uy * scale };
    });
  }
  // Remember the dense (pre-DP) polyline: DP points are references into
  // it, and cubic fits are validated against it so a curve cannot sag
  // invisibly between two sparse retained points.
  const densePts = pts;
  const denseIndex = new Map(densePts.map((p, i) => [p, i]));
  if (closed && pts.length >= 3) {
    // Split at detected sharp corners before DP: simplifying across a
    // corner cuts it off (chord jumps the corner), leaving a wedge gap
    // at acute glyph corners (letter feet/notches) that neighbours do
    // not cover. DP per corner-chain keeps every corner point exact.
    const cornerIdxDense = [];
    if (denseCorners) for (let i = 0; i < denseCorners.length && i < pts.length; i++) if (denseCorners[i]) cornerIdxDense.push(i);
    // Flat only: photo contours have too many texture corners for forced
    // splits to pay off (segment explosion measured on game screenshots).
    // Split corners use the FINAL corner-detection parameters (glyph
    // scale), not the smoothing-pinning set (photo scale 70deg/12px
    // misreads small glyphs and mangles them).
    const flatFit = opts.fitMode ? opts.fitMode === 'flat' : !(opts.smoothWindow > 0);
    if (flatFit) {
      const sc = detectCorners(pts, closed, { angleDeg: opts.cornerAngleDeg ?? 52, window: opts.cornerWindow ?? 3.5 });
      cornerIdxDense.length = 0;
      for (let i = 0; i < sc.length && i < pts.length; i++) if (sc[i]) cornerIdxDense.push(i);
    }
    if (flatFit && cornerIdxDense.length >= 2 && cornerIdxDense.length <= pts.length / 8) {
      const out = [];
      for (let ci = 0; ci < cornerIdxDense.length; ci++) {
        const s = cornerIdxDense[ci], e = cornerIdxDense[(ci + 1) % cornerIdxDense.length];
        const chain = [];
        for (let i = s; ; i = (i + 1) % pts.length) { chain.push(pts[i]); if (i === e) break; }
        const dpChain = chain.length > 2 ? douglasPeucker(chain, epsilon, false) : chain;
        for (let i = 0; i < dpChain.length - 1; i++) out.push(dpChain[i]);
      }
      if (out.length >= 3) pts = out;
      else { const dp = douglasPeucker(pts, epsilon, true); if (dp.length >= 3) pts = dp; }
    } else {
      const dp = douglasPeucker(pts, epsilon, true);
      if (dp.length >= 3) pts = dp;
    }
  } else if (!closed && pts.length > 2) {
    pts = douglasPeucker(pts, epsilon, false);
  }
  if (pts.length < 3 && closed) {
    // Degenerate: fall back to the collinear-removed loop as lines.
    const src = removeCollinear(rawPts, true);
    const segs = [];
    for (let i = 0; i < src.length; i++) segs.push(lineSeg(src[i], src[(i + 1) % src.length]));
    return segs.filter(s => distSq({ x: s.x0, y: s.y0 }, s) > 1e-9);
  }

  const corners = detectCorners(pts, closed, { angleDeg: opts.cornerAngleDeg ?? 52, window: opts.cornerWindow ?? 3.5 });
  const cornerIdx = [];
  for (let i = 0; i < pts.length; i++) if (corners[i]) cornerIdx.push(i);

  const segs = [];
  // Photo mode (strong smoothing): straight snap only for truly straight
  // runs — the old ~0.9px bound snapped every gentle arc to a chord,
  // faceting curves into polylines. Flat mode keeps the classic bound:
  // glyph diagonals are staircases deviating <=0.75px from the true line.
  const photoFit = opts.fitMode ? opts.fitMode === 'photo' : (opts.smoothWindow || 0) > 0;
  const straightTol = photoFit ? Math.max(0.4, epsilon * 0.45) : Math.max(0.9, epsilon * 1.05);
  const denseForRun = (run) => {
    const sIdx = denseIndex.get(run[0]);
    const eIdx = denseIndex.get(run[run.length - 1]);
    if (sIdx == null || eIdx == null) return null;
    const n = densePts.length;
    const count = closed ? ((eIdx - sIdx + n) % n) + 1 : (eIdx - sIdx + 1);
    if (count <= 0 || count > n) return null;
    const ptsD = [], idxD = [];
    let k = 0;
    for (let t = 0; t < count; t++) {
      const p = densePts[(sIdx + t) % n];
      while (k < run.length - 1 && p === run[k + 1]) k++;
      ptsD.push(p);
      idxD.push(Math.min(k, run.length - 1));
    }
    return { pts: ptsD, idx: idxD };
  };
  const addRun = (run) => {
    if (run.length < 2) return;
    const a = run[0], b = run[run.length - 1];
    if (run.length === 2 || maxDevToChord(run) <= straightTol) {
      segs.push(lineSeg(a, b));
      return;
    }
    const dense = denseForRun(run);
    // Staircase test: a straight edge rasterized on the pixel grid makes
    // dense points OSCILLATE around the chord (signed deviations cancel,
    // mean |dev| small), while a true curve deviates one-sidedly. Cubic
    // fitting the staircase produced wavy straight edges (letters,
    // roofs, walls looked bumpy). Snap oscillating runs to one line.
    if (dense && dense.pts.length > 4) {
      const dx = b.x - a.x, dy = b.y - a.y;
      const len = Math.hypot(dx, dy);
      if (len > 1e-6) {
        let maxAbs = 0, sumAbs = 0, sumSigned = 0, cnt = 0;
        for (const p of dense.pts) {
          const dev = ((p.x - a.x) * dy - (p.y - a.y) * dx) / len;
          const ad = Math.abs(dev);
          if (ad > maxAbs) maxAbs = ad;
          sumAbs += ad; sumSigned += dev; cnt++;
        }
        if (cnt > 4 && maxAbs <= 2.0 && sumAbs / cnt <= 0.85 && Math.abs(sumSigned / cnt) <= maxAbs * 0.5) {
          segs.push(lineSeg(a, b));
          return;
        }
      }
    }
    const tolRun = Math.max(0.3, bezierTol);
    segs.push(...fitRun(run, tolRun, dense,
      photoFit ? { soft: 1.45, lineTol: Math.min(tolRun, 0.45), cr: true } : undefined));
  };

  if (!closed) {
    addRun(pts);
  } else if (cornerIdx.length < 2) {
    // 0 corners: smooth loop. Exactly 1 corner is a spurious detection on
    // a smooth loop (e.g. a bump on a circle) — splitting there would
    // produce a single empty run and drop the whole contour, so treat
    // it like the no-corner case.
    let mid = 0, fd = -1;
    for (let i = 1; i < pts.length; i++) { const d = distSq(pts[0], pts[i]); if (d > fd) { fd = d; mid = i; } }
    addRun(pts.slice(0, mid + 1));
    addRun(pts.slice(mid).concat([pts[0]]));
  } else {
    for (let k = 0; k < cornerIdx.length; k++) {
      const s = cornerIdx[k], e = cornerIdx[(k + 1) % cornerIdx.length];
      const run = [];
      for (let i = s; ; i = (i + 1) % pts.length) {
        run.push(pts[i]);
        if (i === e) break;
      }
      addRun(run);
    }
  }

  // Merge consecutive collinear lines (keeps stems single segments).
  const merged = [];
  for (const s of segs) {
    const prev = merged[merged.length - 1];
    if (prev && prev.t === 'L' && s.t === 'L') {
      const cross = (prev.x - prev.x0) * (s.y - s.y0) - (prev.y - prev.y0) * (s.x - s.x0);
      const dot = (prev.x - prev.x0) * (s.x - s.x0) + (prev.y - prev.y0) * (s.y - s.y0);
      if (Math.abs(cross) < 1e-6 && dot > 0) {
        prev.x = s.x; prev.y = s.y;
        continue;
      }
    }
    merged.push({ ...s });
  }
  // Fix continuity: each segment starts where the previous ended.
  for (let i = 1; i < merged.length; i++) {
    merged[i].x0 = merged[i - 1].x;
    merged[i].y0 = merged[i - 1].y;
  }
  if (closed && merged.length > 2) {
    const last = merged[merged.length - 1], first = merged[0];
    last.x = first.x0; last.y = first.y0;
  }
  const out = merged.filter(s => distSq({ x: s.x0, y: s.y0 }, s) > 1e-9 || s.t === 'C');
  if (!out.length && closed && pts.length >= 3) {
    // Safety net: never return an empty contour for a real loop — fall
    // back to the simplified polygon as plain lines.
    const fb = [];
    for (let i = 0; i < pts.length; i++) fb.push(lineSeg(pts[i], pts[(i + 1) % pts.length]));
    return fb.filter(s => distSq({ x: s.x0, y: s.y0 }, s) > 1e-9);
  }
  return out;
}

/** Adaptively flatten segments to a polygon (used by the software rasterizer). */
export function flattenSegments(segments, maxStep = 6) {
  const pts = [];
  if (!segments.length) return pts;
  pts.push({ x: segments[0].x0, y: segments[0].y0 });
  for (const s of segments) {
    if (s.t === 'L') {
      pts.push({ x: s.x, y: s.y });
    } else {
      const est = Math.max(
        Math.hypot(s.cx1 - s.x0, s.cy1 - s.y0),
        Math.hypot(s.cx2 - s.cx1, s.cy2 - s.cy1),
        Math.hypot(s.x - s.cx2, s.y - s.cy2));
      const steps = clamp(Math.ceil(est / maxStep), 4, 32);
      for (let i = 1; i <= steps; i++) {
        const t = i / steps;
        pts.push(evalCubic({ x: s.x0, y: s.y0 }, { x: s.cx1, y: s.cy1 }, { x: s.cx2, y: s.cy2 }, { x: s.x, y: s.y }, t));
      }
    }
  }
  return pts;
}
