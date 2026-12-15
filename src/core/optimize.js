// Iterative refinement ("artist" stage).
//
// The initial segmentation is only a draft. This stage repeatedly
// proposes local edits — exact color refits from visible pixels,
// vertex/handle/primitive coordinate moves, segment simplification,
// shape pruning/merging, gradient tuning, z-order swaps, and new
// shapes injected where the residual error is large — accepting an
// edit only when the *rendered* loss (SSE + penaltyPerByte × bytes)
// actually improves. It runs until a full cycle makes no progress or
// the time budget expires. An opt-in stochastic annealing burst
// (UCB1 bandit over mutation operators, cooling acceptance, ported
// from the original single-file optimizer) can follow the
// deterministic passes; it keeps the best-seen state by loss, so it
// can never regress the deterministic result within its split.
import { clamp, rgbToHex, rgbToOklab } from './color.js';
import { shapePolygons, fillColorAt, renderShapes } from './raster.js';
import { serializeContours, serializePrimitive } from './svg.js';
import { traceComponentLoops } from './contour.js';
import { contourToSegments, distToSegment } from './geometry.js';
import { fitRegionFill } from './fill.js';
import { detectPrimitive } from './primitives.js';
import { connectedComponents } from './segmentation.js';

function cloneFill(fill) {
  if (fill.kind === 'solid') return { kind: 'solid', color: [...fill.color] };
  return { ...fill, stops: fill.stops.map(s => ({ o: s.o, c: [...s.c] })) };
}
function cloneShape(s) {
  return {
    prim: s.prim ? { ...s.prim } : null,
    fill: cloneFill(s.fill),
    contours: (s.contours || []).map(c => c.map(g => ({ ...g }))),
    opacity: s.opacity ?? 1,
    strokeWidth: s.strokeWidth || 0,
  };
}
/** Full-canvas background rect (painted first; excluded from coverage). */
function isCanvasBgShape(s, W, H) {
  return !!(s.prim && s.prim.type === 'rect' && s.prim.w >= W && s.prim.h >= H);
}
function shapeBytes(s, dec) {
  if (s.prim) {
    const paint = s.fill.kind === 'solid' ? rgbToHex(s.fill.color) : 'url(#g0)';
    return serializePrimitive(s.prim, paint, dec, s.opacity ?? 1).length + (s.fill.kind === 'solid' ? 0 : 90);
  }
  if (s.strokeWidth > 0) {
    return 40 + serializeContours(s.contours, dec, true).length + (s.fill.kind === 'solid' ? 20 : 110);
  }
  let len = 24 + serializeContours(s.contours, dec).length;
  if (s.fill.kind === 'linear') len += 100 + s.fill.stops.length * 38;
  else if (s.fill.kind === 'radial') len += 90 + s.fill.stops.length * 38;
  else len += 13;
  if (s.contours && s.contours.length > 1) len += 21;
  return len;
}

function buildEntry(shape) {
  const polys = shapePolygons(shape);
  const edges = [];
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const poly of polys) {
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i], b = poly[(i + 1) % poly.length];
      edges.push([a.x, a.y, b.x, b.y]);
      if (a.x < x0) x0 = a.x; if (a.y < y0) y0 = a.y;
      if (a.x > x1) x1 = a.x; if (a.y > y1) y1 = a.y;
    }
  }
  if (!polys.length) { x0 = y0 = x1 = y1 = 0; }
  return { shape, edges, bbox: { x0, y0, x1, y1 } };
}

const bboxIntersects = (a, b) => {
  const bx0 = b.x0 !== undefined ? b.x0 : b.x, by0 = b.y0 !== undefined ? b.y0 : b.y;
  const bx1 = b.x1 !== undefined ? b.x1 : b.x + b.w, by1 = b.y1 !== undefined ? b.y1 : b.y + b.h;
  return a.x0 < bx1 && a.x1 > bx0 && a.y0 < by1 && a.y1 > by0;
};

function renderCrop(entries, clip) {
  const out = new Uint8ClampedArray(clip.w * clip.h * 4);
  const col = [0, 0, 0];
  const intersections = [];
  for (const e of entries) {
    const bb = e.bbox;
    if (bb.x1 < clip.x || bb.x0 > clip.x + clip.w || bb.y1 < clip.y || bb.y0 > clip.y + clip.h) continue;
    const yStart = Math.max(clip.y, Math.floor(bb.y0));
    const yEnd = Math.min(clip.y + clip.h, Math.ceil(bb.y1));
    const opacity = e.shape.opacity ?? 1;
    for (let y = yStart; y < yEnd; y++) {
      const yc = y + 0.5;
      intersections.length = 0;
      for (const ed of e.edges) {
        const [x1, y1, x2, y2] = ed;
        if ((y1 <= yc && y2 > yc) || (y2 <= yc && y1 > yc)) {
          intersections.push(x1 + ((yc - y1) * (x2 - x1)) / (y2 - y1));
        }
      }
      if (intersections.length < 2) continue;
      intersections.sort((a, b) => a - b);
      const rowOff = (y - clip.y) * clip.w * 4;
      for (let i = 0; i + 1 < intersections.length; i += 2) {
        const xa = intersections[i], xb = intersections[i + 1];
        // Analytic-coverage AA span fill, mirroring raster.js exactly
        // (trial crops must score what the draft renders showed).
        let xs = Math.max(clip.x, Math.floor(xa));
        let xe = Math.min(clip.x + clip.w - 1, Math.ceil(xb) - 1);
        if (xe < xs) continue;
        fillColorAt(e.shape.fill, xs + 0.5, yc, col);
        for (let x = xs; x <= xe; x++) {
          const cov = Math.min(xb, x + 1) - Math.max(xa, x);
          if (cov <= 0) continue;
          const ea = cov * opacity;
          const p = rowOff + (x - clip.x) * 4;
          if (ea >= 0.999) {
            out[p] = col[0]; out[p + 1] = col[1]; out[p + 2] = col[2]; out[p + 3] = 255;
          } else {
            const outA = out[p + 3] / 255;
            const newA = ea + outA * (1 - ea);
            if (newA <= 0) continue;
            const wOld = outA * (1 - ea) / newA;
            out[p] = col[0] * ea / newA + out[p] * wOld;
            out[p + 1] = col[1] * ea / newA + out[p + 1] * wOld;
            out[p + 2] = col[2] * ea / newA + out[p + 2] * wOld;
            out[p + 3] = newA * 255;
          }
        }
      }
    }
  }
  return out;
}

/** SSE between a full buffer (orig or rendered) and a crop, white-composited. */
function cropSSE(full, fullW, crop, clip) {
  let sse = 0;
  for (let row = 0; row < clip.h; row++) {
    const y = clip.y + row;
    const fRow = (y * fullW + clip.x) * 4;
    const cRow = row * clip.w * 4;
    for (let x = 0; x < clip.w; x++) {
      const fp = fRow + x * 4, cp = cRow + x * 4;
      const fa = full[fp + 3] / 255, ca = crop[cp + 3] / 255;
      const fr = fa >= 0.999 ? full[fp] : full[fp] * fa + 255 * (1 - fa);
      const fg = fa >= 0.999 ? full[fp + 1] : full[fp + 1] * fa + 255 * (1 - fa);
      const fb = fa >= 0.999 ? full[fp + 2] : full[fp + 2] * fa + 255 * (1 - fa);
      const cr = ca >= 0.999 ? crop[cp] : crop[cp] * ca + 255 * (1 - ca);
      const cg = ca >= 0.999 ? crop[cp + 1] : crop[cp + 1] * ca + 255 * (1 - ca);
      const cb = ca >= 0.999 ? crop[cp + 2] : crop[cp + 2] * ca + 255 * (1 - ca);
      const dr = fr - cr, dg = fg - cg, db = fb - cb;
      sse += dr * dr + dg * dg + db * db;
    }
  }
  return sse;
}

function fullSSE(orig, rendered, N) {
  let sse = 0;
  for (let i = 0; i < N; i++) {
    const p = i * 4;
    const oa = orig[p + 3] / 255, ra = rendered[p + 3] / 255;
    if (oa < 0.04 && ra < 0.04) continue;
    const dr = (oa >= 0.999 ? orig[p] : orig[p] * oa + 255 * (1 - oa)) - (ra >= 0.999 ? rendered[p] : rendered[p] * ra + 255 * (1 - ra));
    const dg = (oa >= 0.999 ? orig[p + 1] : orig[p + 1] * oa + 255 * (1 - oa)) - (ra >= 0.999 ? rendered[p + 1] : rendered[p + 1] * ra + 255 * (1 - ra));
    const db = (oa >= 0.999 ? orig[p + 2] : orig[p + 2] * oa + 255 * (1 - oa)) - (ra >= 0.999 ? rendered[p + 2] : rendered[p + 2] * ra + 255 * (1 - ra));
    sse += dr * dr + dg * dg + db * db;
  }
  return sse;
}

/**
 * Iteratively refine shapes against the original pixels.
 * @param {{shapes, rendered, origRgba, W, H, cfg, budgetMs}} args
 * @returns {{shapes, rendered, stats}}
 */
/**
 * If a blob is elongated (aspect ≥ 3, length ≥ 14px), build a true vector
 * stroke candidate along its principal axis: bin centroids along the axis
 * give a smooth polyline, thickness from area/length. Stroke shapes are
 * how vector formats natively express lines (barrel separations, hair,
 * pin handles) — far cheaper and crisper than a filled ribbon.
 */
function blobStrokeCandidate(blob, rgba, W) {
  const n = blob.length;
  if (n < 14) return null;
  let mx = 0, my = 0;
  for (const px of blob) { mx += (px % W) + 0.5; my += ((px / W) | 0) + 0.5; }
  mx /= n; my /= n;
  let cxx = 0, cxy = 0, cyy = 0;
  for (const px of blob) {
    const dx = (px % W) + 0.5 - mx, dy = ((px / W) | 0) + 0.5 - my;
    cxx += dx * dx; cxy += dx * dy; cyy += dy * dy;
  }
  const theta = 0.5 * Math.atan2(2 * cxy, cxx - cyy);
  const ax = Math.cos(theta), ay = Math.sin(theta);
  let tMin = Infinity, tMax = -Infinity;
  const projs = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const px = blob[i];
    const t = ((px % W) + 0.5 - mx) * ax + (((px / W) | 0) + 0.5 - my) * ay;
    projs[i] = t;
    if (t < tMin) tMin = t;
    if (t > tMax) tMax = t;
  }
  const len = tMax - tMin;
  const thickness = n / Math.max(1, len);
  if (len < 14 || thickness < 1.2 || thickness > 10 || len < thickness * 3) return null;
  const binW = 2;
  const nbins = Math.max(2, Math.ceil(len / binW));
  const bx = new Float64Array(nbins), by = new Float64Array(nbins), bc = new Int32Array(nbins);
  for (let i = 0; i < n; i++) {
    const px = blob[i];
    const b = Math.min(nbins - 1, Math.floor((projs[i] - tMin) / binW));
    bx[b] += (px % W) + 0.5; by[b] += ((px / W) | 0) + 0.5; bc[b]++;
  }
  const pts = [];
  for (let b = 0; b < nbins; b++) if (bc[b]) pts.push({ x: bx[b] / bc[b], y: by[b] / bc[b] });
  if (pts.length < 2) return null;
  // One light smoothing pass over interior bin centers.
  const sm = pts.map(p => ({ ...p }));
  for (let i = 1; i < pts.length - 1; i++) {
    sm[i] = {
      x: 0.25 * pts[i - 1].x + 0.5 * pts[i].x + 0.25 * pts[i + 1].x,
      y: 0.25 * pts[i - 1].y + 0.5 * pts[i].y + 0.25 * pts[i + 1].y,
    };
  }
  const segs = [];
  for (let i = 1; i < sm.length; i++) {
    if (Math.hypot(sm[i].x - sm[i - 1].x, sm[i].y - sm[i - 1].y) < 0.6) continue;
    segs.push({ t: 'L', x0: sm[i - 1].x, y0: sm[i - 1].y, x: sm[i].x, y: sm[i].y });
  }
  if (!segs.length) return null;
  let sr = 0, sg = 0, sb = 0;
  for (const px of blob) { const p = px * 4; sr += rgba[p]; sg += rgba[p + 1]; sb += rgba[p + 2]; }
  return {
    segs,
    width: Math.min(9, Math.max(1.2, thickness)),
    color: [Math.round(sr / n), Math.round(sg / n), Math.round(sb / n)],
  };
}

/**
 * Coverage-gap patches: pixels no region shape covers (only the
 * full-canvas background rect shows through) are hard holes — visible
 * as dark dots/specks on faces wherever independently simplified
 * neighbour contours diverge by a sub-pixel sliver. Unlike residual
 * blobs these need no feature judgement: a hole is a hole, and a
 * patch in the original colour is always closer than the dark
 * background gradient underneath. Clusters are 4-connected runs of
 * uncovered, high-error pixels; each becomes one small filled shape.
 */
export function coverageGapPatches(shapes, origRgba, W, H, rendered, opts = {}) {
  const errThreshold = opts.errThreshold ?? 85;
  const maxClusterPx = opts.maxClusterPx ?? 2048;
  const eps = opts.eps ?? 1.35;
  const cov = renderShapes(shapes.filter(s => !isCanvasBgShape(s, W, H)), W, H);
  const N = W * H;
  const isGap = new Uint8Array(N);
  const errOf = new Float32Array(N);
  let anyGap = false;
  for (let i = 0; i < N; i++) {
    const p = i * 4;
    if (cov[p + 3] >= 128 || origRgba[p + 3] < 128) continue;
    const a = rendered[p + 3] / 255;
    const er = a >= 0.999 ? rendered[p] : rendered[p] * a + 255 * (1 - a);
    const eg = a >= 0.999 ? rendered[p + 1] : rendered[p + 1] * a + 255 * (1 - a);
    const eb = a >= 0.999 ? rendered[p + 2] : rendered[p + 2] * a + 255 * (1 - a);
    const d = Math.abs(origRgba[p] - er) + Math.abs(origRgba[p + 1] - eg) + Math.abs(origRgba[p + 2] - eb);
    if (d > errThreshold) { isGap[i] = 1; errOf[i] = d; anyGap = true; }
  }
  if (!anyGap) return [];
  const seen = new Uint8Array(N);
  const clusters = [];
  for (let i = 0; i < N; i++) {
    if (!isGap[i] || seen[i]) continue;
    const pixels = [];
    const queue = [i];
    seen[i] = 1;
    let sumErr = 0;
    while (queue.length) {
      const cur = queue.pop();
      pixels.push(cur);
      sumErr += errOf[cur];
      const cx = cur % W, cy = (cur / W) | 0;
      const nb = (n) => { if (isGap[n] && !seen[n]) { seen[n] = 1; queue.push(n); } };
      if (cx > 0) nb(cur - 1);
      if (cx < W - 1) nb(cur + 1);
      if (cy > 0) nb(cur - W);
      if (cy < H - 1) nb(cur + W);
    }
    if (pixels.length <= maxClusterPx) clusters.push({ pixels, sumErr });
  }
  clusters.sort((a, b) => b.sumErr - a.sumErr);
  const patches = [];
  for (const { pixels } of clusters) {
    const loops = traceComponentLoops(pixels, W, H);
    if (!loops.length) continue;
    const contours = [];
    for (const lp of loops) {
      const segs = contourToSegments(lp, true, { epsilon: eps, bezierTol: eps * 1.7, dilate: 0.7, smoothWindow: 5, smoothPasses: 3, cornerAngleDeg: 62, cornerWindow: 12 });
      if (segs.length >= 2) contours.push(segs);
    }
    if (!contours.length) continue;
    let fill;
    if (pixels.length <= 4) {
      let sr = 0, sg = 0, sb = 0;
      for (const px of pixels) { const p = px * 4; sr += origRgba[p]; sg += origRgba[p + 1]; sb += origRgba[p + 2]; }
      const n = pixels.length;
      fill = { kind: 'solid', color: [Math.round(sr / n), Math.round(sg / n), Math.round(sb / n)] };
    } else {
      fill = fitRegionFill(pixels, origRgba, W, H, { gradients: opts.gradients !== false });
    }
    let prim = null;
    if (loops.length === 1) {
      let x0 = W, y0 = H, x1 = -1, y1 = -1;
      for (const px of pixels) { const x = px % W, y = (px / W) | 0; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
      const detected = detectPrimitive(pixels, { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 }, W, H);
      const bwB = x1 - x0 + 1, bhB = y1 - y0 + 1;
      prim = detected && (detected.type === 'rect'
        || ((detected.type === 'ellipse' || detected.type === 'circle') && bwB <= 9 && bhB <= 9))
        ? detected : null;
    }
    patches.push({ shape: { prim, fill: cloneFill(fill), contours: prim ? [] : contours, opacity: 1 }, size: pixels.length });
  }
  return patches;
}

export function optimizeShapes({ shapes: shapesIn, rendered: renderedIn, origRgba, W, H, cfg }) {
  const budgetMs = cfg.optimizeTimeMs ?? 0;
  const lambda = cfg.penaltyPerByte ?? 220;
  const dec = cfg.decimals ?? 1;
  const N = W * H;
  const t0ms = performance.now();
  let deadline = t0ms + budgetMs;
  const realDeadline = deadline;
  const over = () => performance.now() > deadline;

  let shapes = shapesIn.slice();
  let rendered = new Uint8ClampedArray(renderedIn);
  let entries = shapes.map(buildEntry);
  let bytesArr = shapes.map(s => shapeBytes(s, dec));
  let totalBytes = bytesArr.reduce((a, b) => a + b, 0);
  let totalSSE = fullSSE(origRgba, rendered, N);
  const initialLoss = totalSSE + lambda * totalBytes;

  const stats = {
    passes: 0, accepted: 0, colorRefits: 0, simplified: 0, pruned: 0, economy: 0,
    merged: 0, injected: 0, features: 0, tiled: 0, strokes: 0, coordMoves: 0, gradientMoves: 0, zSwaps: 0,
    annealEvals: 0, annealAccepted: 0, gaps: 0, holeBlocked: 0, stipples: 0, strands: 0, glints: 0,
    initialLoss: Math.round(initialLoss), finalLoss: 0, timeMs: 0,
  };
  if (budgetMs <= 0 || shapes.length === 0) {
    stats.finalLoss = Math.round(initialLoss);
    return { shapes, rendered, stats };
  }

  // Coverage buffer (alpha of everything except the full-canvas
  // background rect), maintained alongside `rendered`. Geometry edits
  // are charged HOLE_PENALTY per pixel they newly uncover: a hole is
  // an artifact only this pipeline can create (the source has no hole
  // there — the pixel belongs to some region), so it must not be
  // traded against a few saved bytes the way plain SSE allows. See
  // trialEdit's checkHoles path.
  const HOLE_PENALTY = 20000;
  let coverage = new Uint8Array(N);
  {
    // From prebuilt entries (edges already flattened) — much cheaper
    // than a fresh renderShapes polygon flattening at this size.
    const cov0 = renderCrop(entries.filter(e => !isCanvasBgShape(e.shape, W, H)), { x: 0, y: 0, w: W, h: H });
    for (let i = 0; i < N; i++) coverage[i] = cov0[i * 4 + 3];
  }
  const writeCoverageCrop = (covCrop, dirty) => {
    for (let row = 0; row < dirty.h; row++) {
      const dst = (dirty.y + row) * W + dirty.x;
      const src = row * dirty.w * 4 + 3;
      for (let col = 0; col < dirty.w; col++) coverage[dst + col] = covCrop[src + col * 4];
    }
  };
  const refreshCoverage = (dirty) => {
    const list = entries.filter(e => !isCanvasBgShape(e.shape, W, H) && bboxIntersects(e.bbox, dirty));
    writeCoverageCrop(renderCrop(list, dirty), dirty);
  };

  const asBox = (o) => (o.x0 !== undefined ? o : { x0: o.x, y0: o.y, x1: o.x + o.w, y1: o.y + o.h });
  const makeClip = (aIn, bIn) => {
    const a = asBox(aIn), b = bIn ? asBox(bIn) : a;
    let x0 = Math.floor(Math.min(a.x0, b.x0)) - 2;
    let y0 = Math.floor(Math.min(a.y0, b.y0)) - 2;
    let x1 = Math.ceil(Math.max(a.x1, b.x1)) + 2;
    let y1 = Math.ceil(Math.max(a.y1, b.y1)) + 2;
    x0 = clamp(x0, 0, W); y0 = clamp(y0, 0, H);
    x1 = clamp(x1, 0, W); y1 = clamp(y1, 0, H);
    return { x: x0, y: y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) };
  };

  // Generic trial: remove `removeIdxs`, insert candidate (or null) at
  // `insertAt` in the resulting order. Returns eval or null if no area.
  function trialEdit(removeIdxs, candidate, insertAt, dirtyHint = null, checkHoles = false) {
    const removeSet = new Set(removeIdxs);
    let dirty = null;
    for (const i of removeIdxs) {
      const bb = entries[i].bbox;
      dirty = dirty ? makeClip(dirty, bb) : makeClip(bb, null);
    }
    let candEntry = null;
    if (candidate) {
      candEntry = buildEntry(candidate);
      dirty = dirty ? makeClip(dirty, candEntry.bbox) : makeClip(candEntry.bbox, null);
    }
    // Local edits pass a hint box covering the affected geometry
    // (segment bbox incl. controls, expanded): evaluating only there is
    // exact for the delta and far cheaper for grouped shapes whose
    // overall bbox spans the whole image.
    if (dirtyHint) dirty = makeClip(dirtyHint, null);
    if (!dirty || dirty.w === 0 || dirty.h === 0) return null;
    const list = [];
    let inserted = false;
    for (let i = 0; i <= shapes.length; i++) {
      if (candEntry && !inserted && i === insertAt) { list.push(candEntry); inserted = true; }
      if (i >= shapes.length) break;
      if (removeSet.has(i)) continue;
      if (bboxIntersects(entries[i].bbox, dirty)) list.push(entries[i]);
    }
    if (candEntry && !inserted) list.push(candEntry);
    const crop = renderCrop(list, dirty);
    const sseNew = cropSSE(origRgba, W, crop, dirty);
    // Current crop SSE straight from the maintained rendered buffer:
    const curCrop = cropFromRendered(dirty);
    const sseOld = cropSSE(origRgba, W, curCrop, dirty);
    let deltaBytes = 0;
    for (const i of removeIdxs) deltaBytes -= bytesArr[i];
    if (candidate) deltaBytes += shapeBytes(candidate, dec);
    const deltaSSE = sseNew - sseOld;
    let covCrop = null, holePenalty = 0;
    if (checkHoles) {
      // Charge for pixels this edit would newly uncover (covered ->
      // uncovered over opaque source); filling existing holes earns
      // the symmetric bonus. Pure injections skip this (coverage is
      // monotone there and plain SSE already rewards filling).
      const covList = list.filter(e => !isCanvasBgShape(e.shape, W, H));
      covCrop = renderCrop(covList, dirty);
      let created = 0, filled = 0;
      for (let row = 0; row < dirty.h; row++) {
        const base = (dirty.y + row) * W + dirty.x;
        const covRow = row * dirty.w * 4 + 3;
        for (let col = 0; col < dirty.w; col++) {
          const idx = base + col;
          if (origRgba[idx * 4 + 3] < 128) continue;
          const oldA = coverage[idx], newA = covCrop[covRow + col * 4];
          if (oldA >= 128 && newA < 128) created++;
          else if (oldA < 128 && newA >= 128) filled++;
        }
      }
      if (created > 0) stats.holeBlocked++;
      holePenalty = HOLE_PENALTY * (created - filled);
    }
    return {
      deltaLoss: deltaSSE + lambda * deltaBytes + holePenalty,
      deltaSSE, deltaBytes, crop, dirty, candEntry, covCrop,
    };
  }

  function cropFromRendered(clip) {
    const out = new Uint8ClampedArray(clip.w * clip.h * 4);
    for (let row = 0; row < clip.h; row++) {
      const src = ((clip.y + row) * W + clip.x) * 4;
      out.set(rendered.subarray(src, src + clip.w * 4), row * clip.w * 4);
    }
    return out;
  }

  function commit(ev, applyFn) {
    const { dirty, crop } = ev;
    for (let row = 0; row < dirty.h; row++) {
      const dst = ((dirty.y + row) * W + dirty.x) * 4;
      rendered.set(crop.subarray(row * dirty.w * 4, (row + 1) * dirty.w * 4), dst);
    }
    applyFn();
    // Keep the coverage buffer exact after every accepted edit:
    // checked trials carry their post-edit crop; all other commits
    // refresh the dirty box from the mutated entries.
    if (ev.covCrop) writeCoverageCrop(ev.covCrop, dirty);
    else refreshCoverage(dirty);
    totalSSE += ev.deltaSSE;
    totalBytes += ev.deltaBytes;
    stats.accepted++;
  }

  function replaceShape(idx, candidate, dirtyHint = null, checkHoles = false) {
    const ev = trialEdit([idx], candidate, idx, dirtyHint, checkHoles);
    if (!ev || ev.deltaLoss >= -0.5) return false;
    const bytes = shapeBytes(candidate, dec);
    commit(ev, () => { shapes[idx] = candidate; entries[idx] = ev.candEntry; bytesArr[idx] = bytes; });
    return true;
  }

  function removeShape(idx, checkHoles = false) {
    if (shapes.length <= 2) return false;
    const ev = trialEdit([idx], null, -1, null, checkHoles);
    if (!ev || ev.deltaLoss >= -0.5) return false;
    commit(ev, () => { shapes.splice(idx, 1); entries.splice(idx, 1); bytesArr.splice(idx, 1); });
    return true;
  }

  // --- Operator: exact color refit from visible pixels -------------------
  function colorRefitPass() {
    let accepted = 0;
    const maxAccepts = 250;
    for (let idx = 0; idx < shapes.length; idx++) {
      if (over()) break;
      const shape = shapes[idx];
      if (shape.fill.kind !== 'solid') continue;
      const bb = entries[idx].bbox;
      const area = (bb.x1 - bb.x0) * (bb.y1 - bb.y0);
      if (area > N * 0.2) continue;
      const clip = makeClip(bb, null);
      if (clip.w === 0 || clip.h === 0) continue;
      const cov = renderCrop([entries[idx]], clip);
      const after = renderCrop(entries.slice(idx + 1).filter(e => bboxIntersects(e.bbox, clip)), clip);
      let sr = 0, sg = 0, sb = 0, cnt = 0;
      for (let row = 0; row < clip.h; row++) {
        const y = clip.y + row;
        for (let x = 0; x < clip.w; x++) {
          const ci = (row * clip.w + x) * 4;
          if (cov[ci + 3] < 128 || after[ci + 3] >= 128) continue;
          const p = (y * W + (clip.x + x)) * 4;
          if (origRgba[p + 3] < 128) continue;
          sr += origRgba[p]; sg += origRgba[p + 1]; sb += origRgba[p + 2]; cnt++;
        }
      }
      if (cnt < 3) continue;
      const nc = [Math.round(sr / cnt), Math.round(sg / cnt), Math.round(sb / cnt)];
      const oc = shape.fill.color;
      if (nc[0] === oc[0] && nc[1] === oc[1] && nc[2] === oc[2]) continue;
      const cand = cloneShape(shape);
      cand.fill = { kind: 'solid', color: nc };
      if (replaceShape(idx, cand)) { accepted++; stats.colorRefits++; if (accepted >= maxAccepts) break; }
    }
    return accepted;
  }

  // --- Operator: forced economy under the shape-count budget --------------
  // The draft segmentation wastes most of its shapes on wall/ceiling
  // texture fragments. Removing the least valuable ones (smallest loss
  // increase) frees the shape budget for high-value details (faces,
  // gun parts) that the residual pass then buys. A single removal may
  // worsen the loss slightly — that is the point of reallocation; the
  // injections that follow more than repay it. Huge background
  // regions are excluded; tiny shapes compete on measured loss like
  // everything else (the maxLoss cap protects real features).
  function economyPass() {
    const maxShapes = cfg.maxShapes ?? Infinity;
    if (!isFinite(maxShapes) || shapes.length <= maxShapes) return 0;
    let accepted = 0;
    const cand = [];
    for (let i = 0; i < shapes.length; i++) {
      const s = shapes[i];
      if (s.prim && s.prim.type === 'rect' && s.prim.w >= W && s.prim.h >= H) continue;
      const bb = entries[i].bbox;
      const area = (bb.x1 - bb.x0) * (bb.y1 - bb.y0);
      if (area > N * 0.25) continue;
      cand.push({ ref: s, area });
    }
    cand.sort((a, b) => a.area - b.area);
    const scored = [];
    for (const c of cand.slice(0, 140)) {
      if (over()) break;
      const idx = shapes.indexOf(c.ref);
      if (idx < 0) continue;
      const ev = trialEdit([idx], null, -1, null, true);
      if (ev) scored.push({ ref: c.ref, deltaLoss: ev.deltaLoss });
    }
    scored.sort((a, b) => a.deltaLoss - b.deltaLoss);
    const maxLoss = (cfg.penaltyPerByte ?? 220) * 900;
    for (const sc of scored) {
      if (over() || shapes.length <= maxShapes) break;
      if (sc.deltaLoss > maxLoss) break;
      const idx = shapes.indexOf(sc.ref);
      if (idx < 0) continue;
      const ev = trialEdit([idx], null, -1, null, true);
      if (!ev || ev.deltaLoss > maxLoss) continue;
      commit(ev, () => { shapes.splice(idx, 1); entries.splice(idx, 1); bytesArr.splice(idx, 1); });
      accepted++; stats.pruned++; stats.economy++;
    }
    return accepted;
  }

  // --- Operator: prune least valuable shapes ------------------------------
  function prunePass() {
    let accepted = 0;
    const order = shapes.map((s, i) => i)
      .filter(i => !(shapes[i].prim && shapes[i].prim.type === 'rect' && shapes[i].prim.w >= W && shapes[i].prim.h >= H))
      .sort((a, b) => {
        const dens = (i) => {
          const bb = entries[i].bbox;
          return bytesArr[i] / Math.max(1, (bb.x1 - bb.x0) * (bb.y1 - bb.y0));
        };
        return dens(b) - dens(a);
      });
    const refs = order.map(i => shapes[i]);
    for (const ref of refs) {
      if (over()) break;
      // No blanket protection for tiny shapes: the loss gate itself
      // protects real features (removing an eye/glint costs far more
      // SSE than its bytes save at any preset penalty), while true
      // garbage — occluded duplicates, fringe fragments covered by
      // neighbours — is exactly what a leave-one-out sweep must try.
      const idx = shapes.indexOf(ref);
      if (idx < 0) continue;
      if (removeShape(idx, true)) { accepted++; stats.pruned++; }
    }
    return accepted;
  }

  const segBox = (s) => ({
    x0: Math.min(s.x0, s.x, s.cx1 ?? s.x, s.cx2 ?? s.x) - 4,
    y0: Math.min(s.y0, s.y, s.cy1 ?? s.y, s.cy2 ?? s.y) - 4,
    x1: Math.max(s.x0, s.x, s.cx1 ?? s.x, s.cx2 ?? s.x) + 4,
    y1: Math.max(s.y0, s.y, s.cy1 ?? s.y, s.cy2 ?? s.y) + 4,
  });
  const unionBoxOf = (a, b) => ({
    x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0),
    x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1),
  });

  // --- Operator: simplify segments ----------------------------------------
  function simplifyPass() {
    let accepted = 0;
    let trials = 0;
    const simplEnd = performance.now() + Math.max(80, budgetMs * 0.18);
    const overTrials = () => trials > 3500 || accepted > 300 || performance.now() > simplEnd;
    for (let idx = 0; idx < shapes.length; idx++) {
      if (over() || overTrials()) break;
      let shape = shapes[idx];
      if (shape.prim || !shape.contours) continue;
      for (let ci = 0; ci < shape.contours.length; ci++) {
        // Protect tiny feature contours (eyes, mouth, gun details):
        // merging their segments turns them into blobs.
        {
          let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
          for (const sg of shape.contours[ci]) {
            x0 = Math.min(x0, sg.x0, sg.x); x1 = Math.max(x1, sg.x0, sg.x);
            y0 = Math.min(y0, sg.y0, sg.y); y1 = Math.max(y1, sg.y0, sg.y);
          }
          if (Math.max(x1 - x0, y1 - y0) < 28) continue;
        }
        let guard = 0;
        while (shape.contours[ci].length > 3 && guard++ < 40 && !over() && !overTrials()) {
          const segs = shape.contours[ci];
          let did = false;
          // Try merging each consecutive pair.
          for (let si = 0; si < segs.length - 1 && !did; si++) {
            const s1 = segs[si], s2 = segs[si + 1];
            // Never merge across a sharp corner: a merged cubic cuts the
            // corner off (visible wedge gaps at glyph feet/notches).
            {
              const v1x = s1.x - s1.x0, v1y = s1.y - s1.y0;
              const v2x = s2.x - s2.x0, v2y = s2.y - s2.y0;
              const l1 = Math.hypot(v1x, v1y), l2 = Math.hypot(v2x, v2y);
              if (l1 > 1e-6 && l2 > 1e-6 && (v1x * v2x + v1y * v2y) / (l1 * l2) < 0.5) continue;
            }
            const cand = cloneShape(shape);
            const cs = cand.contours[ci];
            let merged;
            if (s1.t === 'L' && s2.t === 'L') {
              // Merge into a Catmull-Rom cubic through the joint (tangent
              // from neighbours), not a straight chord: two short lines on
              // a curve become one smooth curve — the vector-native form.
              // The straight-line merge remains available to the C->L pass
              // below for genuinely straight runs.
              const pNext = segs[si + 2] ? { x: segs[si + 2].x, y: segs[si + 2].y } : { x: s2.x + (s2.x - s2.x0), y: s2.y + (s2.y - s2.y0) };
              merged = {
                t: 'C', x0: s1.x0, y0: s1.y0,
                cx1: s1.x + (s2.x - s1.x0) / 6, cy1: s1.y + (s2.y - s1.y0) / 6,
                cx2: s2.x - (pNext.x - s1.x) / 6, cy2: s2.y - (pNext.y - s1.y) / 6,
                x: s2.x, y: s2.y,
              };
            } else {
              merged = {
                t: 'C', x0: s1.x0, y0: s1.y0,
                cx1: s1.t === 'C' ? s1.cx1 : s1.x0 + (s2.x - s1.x0) * 0.33,
                cy1: s1.t === 'C' ? s1.cy1 : s1.y0 + (s2.y - s1.y0) * 0.33,
                cx2: s2.t === 'C' ? s2.cx2 : s1.x0 + (s2.x - s1.x0) * 0.67,
                cy2: s2.t === 'C' ? s2.cy2 : s1.y0 + (s2.y - s1.y0) * 0.67,
                x: s2.x, y: s2.y,
              };
            }
            cs.splice(si, 2, merged);
            // Fix continuity of the following segment start.
            if (si + 1 < cs.length) { cs[si + 1].x0 = cs[si].x; cs[si + 1].y0 = cs[si].y; }
            trials++;
            if (replaceShape(idx, cand, unionBoxOf(segBox(s1), segBox(s2)), true)) { accepted++; stats.simplified++; shape = cand; did = true; }
          }
          if (did) continue;
          // Try C -> L conversions.
          for (let si = 0; si < segs.length && !did; si++) {
            if (segs[si].t !== 'C') continue;
            // Only flatten near-straight cubics: a real curve flattened to
            // a chord saves bytes but facets the boundary (pixel look).
            {
              const s = segs[si];
              const dev = Math.max(
                distToSegment({ x: s.cx1, y: s.cy1 }, { x: s.x0, y: s.y0 }, { x: s.x, y: s.y }),
                distToSegment({ x: s.cx2, y: s.cy2 }, { x: s.x0, y: s.y0 }, { x: s.x, y: s.y }),
              );
              if (dev > 0.9) continue;
            }
            const cand = cloneShape(shape);
            const s = cand.contours[ci][si];
            cand.contours[ci][si] = { t: 'L', x0: s.x0, y0: s.y0, x: s.x, y: s.y };
            trials++;
            if (replaceShape(idx, cand, segBox(s), true)) { accepted++; stats.simplified++; shape = cand; did = true; }
          }
          if (!did) break;
        }
      }
    }
    return accepted;
  }

  // --- Operator: merge adjacent similar-color shapes ----------------------
  function mergePass() {
    let accepted = 0;
    const pairs = [];
    for (let i = 0; i < shapes.length; i++) {
      if (shapes[i].prim || shapes[i].strokeWidth > 0 || shapes[i].fill.kind !== 'solid') continue;
      for (let j = i + 1; j < shapes.length; j++) {
        if (shapes[j].prim || shapes[j].strokeWidth > 0 || shapes[j].fill.kind !== 'solid') continue;
        const a = entries[i].bbox, b = entries[j].bbox;
        if (a.x1 < b.x0 - 3 || a.x0 > b.x1 + 3 || a.y1 < b.y0 - 3 || a.y0 > b.y1 + 3) continue;
        // Nested shapes (eye inside head bbox, highlight inside a body)
        // are layering, not merge candidates.
        const centerIn = (bb, x, y) => x >= bb.x0 && x <= bb.x1 && y >= bb.y0 && y <= bb.y1;
        const acx = (a.x0 + a.x1) / 2, acy = (a.y0 + a.y1) / 2;
        const bcx = (b.x0 + b.x1) / 2, bcy = (b.y0 + b.y1) / 2;
        if (centerIn(a, bcx, bcy) !== centerIn(b, acx, acy)) continue;
        const ca = shapes[i].fill.color, cb = shapes[j].fill.color;
        const d = (ca[0] - cb[0]) ** 2 + (ca[1] - cb[1]) ** 2 + (ca[2] - cb[2]) ** 2;
        if (d < 2500) pairs.push({ a: shapes[i], b: shapes[j], d });
      }
    }
    pairs.sort((a, b) => a.d - b.d);
    const used = new Set();
    for (const pr of pairs.slice(0, 120)) {
      if (over()) break;
      // Resolve by identity: earlier merges splice the array, so the
      // indices collected above may be stale.
      let i = shapes.indexOf(pr.a), j = shapes.indexOf(pr.b);
      if (i < 0 || j < 0) continue;
      if (used.has(pr.a) || used.has(pr.b)) continue;
      if (i > j) { const t = i; i = j; j = t; }
      const A = shapes[i], B = shapes[j];
      if (!A || !B || A.fill.kind !== 'solid' || B.fill.kind !== 'solid') continue;
      used.add(A); used.add(B);
      const areaA = Math.max(1, (entries[i].bbox.x1 - entries[i].bbox.x0) * (entries[i].bbox.y1 - entries[i].bbox.y0));
      const areaB = Math.max(1, (entries[j].bbox.x1 - entries[j].bbox.x0) * (entries[j].bbox.y1 - entries[j].bbox.y0));
      const cand = {
        prim: null,
        fill: { kind: 'solid', color: [0, 1, 2].map(c => Math.round((A.fill.color[c] * areaA + B.fill.color[c] * areaB) / (areaA + areaB))) },
        contours: [...A.contours.map(cn => cn.map(g => ({ ...g }))), ...B.contours.map(cn => cn.map(g => ({ ...g })))],
        opacity: 1,
      };
      const ev = trialEdit([i, j], cand, i, null, true);
      if (ev && ev.deltaLoss < -0.5) {
        const bytes = shapeBytes(cand, dec);
        commit(ev, () => {
          shapes.splice(j, 1); entries.splice(j, 1); bytesArr.splice(j, 1);
          shapes[i] = cand; entries[i] = ev.candEntry; bytesArr[i] = bytes;
        });
        accepted++; stats.merged++;
      }
    }
    return accepted;
  }

  // --- Operator: coordinate descent on points / primitive params ----------
  function shapePriority() {
    const scored = [];
    for (let i = 0; i < shapes.length; i++) {
      const bb = entries[i].bbox;
      const x0 = clamp(Math.floor(bb.x0), 0, W), x1 = clamp(Math.ceil(bb.x1), 0, W);
      const y0 = clamp(Math.floor(bb.y0), 0, H), y1 = clamp(Math.ceil(bb.y1), 0, H);
      let sse = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const p = (y * W + x) * 4;
          const dr = origRgba[p] - rendered[p], dg = origRgba[p + 1] - rendered[p + 1], db = origRgba[p + 2] - rendered[p + 2];
          sse += dr * dr + dg * dg + db * db;
        }
      }
      const area = Math.max(1, (x1 - x0) * (y1 - y0));
      scored.push({ i, density: sse / area });
    }
    scored.sort((a, b) => b.density - a.density);
    return scored.filter(s => s.density > 30).slice(0, 25).map(s => s.i);
  }

  function coordinatePass(step, detailed) {
    // Flat art geometry comes from exact pixel-lattice tracing; vertex
    // polish only overfits the internal AA model on hard pixel edges
    // (measured: tetris glyphs -2.2pt Cairo while internal loss fell).
    if (cfg.flatMode) return 0;
    let accepted = 0;
    let trials = 0;
    const trialCap = detailed ? 1500 : 700;
    const dirs = [[step, 0], [-step, 0], [0, step], [0, -step]];
    for (const idx of shapePriority()) {
      if (over()) break;
      let shape = shapes[idx];
      if (!shape) continue;
      if (shape.prim) {
        const pr = shape.prim;
        const params = pr.type === 'rect'
          ? [['x', 0, W], ['y', 0, H], ['w', 1, W], ['h', 1, H], ['rx', 0, Math.min(pr.w, pr.h) * 0.49]]
          : pr.type === 'circle' ? [['cx', 0, W], ['cy', 0, H], ['r', 1, Math.max(W, H)]]
          : [['cx', 0, W], ['cy', 0, H], ['rx', 1, W], ['ry', 1, H]];
        for (const [key, lo, hi] of params) {
          for (const [dx, dy] of dirs) {
            if (over()) break;
            const delta = dx !== 0 && key === 'x' ? dx : dy !== 0 && key === 'y' ? dy : dx !== 0 ? dx : dy;
            if ((key === 'w' || key === 'h' || key === 'r' || key === 'rx' || key === 'ry' || key === 'cx') && dy !== 0) continue;
            if ((key === 'y' || key === 'cy') && dx !== 0) continue;
            const cand = cloneShape(shape);
            cand.prim[key] = clamp((cand.prim[key] ?? 0) + delta, lo, hi);
            const bb0 = entries[idx].bbox;
            const hint = { x0: bb0.x0 - 4, y0: bb0.y0 - 4, x1: bb0.x1 + 4, y1: bb0.y1 + 4 };
            if (++trials > trialCap) return accepted;
            if (replaceShape(idx, cand, hint, true)) { accepted++; stats.coordMoves++; shape = cand; }
          }
        }
        continue;
      }
      if (!shape.contours) continue;
      // Point descriptors are structural (indices stable within this pass).
      const points = [];
      shape.contours.forEach((contour, ci) => {
        contour.forEach((s, si) => {
          points.push({ ci, si, field: 'end' });
          if (detailed && s.t === 'C') { points.push({ ci, si, field: 'cx1' }); points.push({ ci, si, field: 'cx2' }); }
        });
      });
      for (const pt of points) {
        for (const [dx, dy] of dirs) {
          if (over()) break;
          const cand = cloneShape(shape);
          const segs = cand.contours[pt.ci];
          const seg = segs[pt.si];
          if (!seg) continue;
          if (pt.field === 'end') {
            seg.x = clamp(seg.x + dx, 0, W); seg.y = clamp(seg.y + dy, 0, H);
            if (cand.strokeWidth > 0) {
              const next = segs[pt.si + 1];
              if (next) { next.x0 = seg.x; next.y0 = seg.y; }
            } else if (segs.length > 1) {
              const next = segs[(pt.si + 1) % segs.length];
              next.x0 = seg.x; next.y0 = seg.y;
            }
          } else if (pt.field === 'cx1') {
            seg.cx1 = clamp(seg.cx1 + dx, 0, W); seg.cy1 = clamp(seg.cy1 + dy, 0, H);
          } else {
            seg.cx2 = clamp(seg.cx2 + dx, 0, W); seg.cy2 = clamp(seg.cy2 + dy, 0, H);
          }
          const segNow = shape.contours[pt.ci][pt.si];
          const nextSeg = shape.contours[pt.ci][(pt.si + 1) % shape.contours[pt.ci].length];
          const hint = pt.field === 'end' && nextSeg !== segNow ? unionBoxOf(segBox(segNow), segBox(nextSeg)) : segBox(segNow);
          if (++trials > trialCap) return accepted;
          if (replaceShape(idx, cand, hint, true)) { accepted++; stats.coordMoves++; shape = cand; }
        }
      }
    }
    return accepted;
  }

  // --- Operator: gradient tuning ------------------------------------------
  function gradientPass() {
    let accepted = 0;
    for (let idx = 0; idx < shapes.length; idx++) {
      if (over()) break;
      let shape = shapes[idx];
      if (shape.fill.kind === 'solid') continue;
      const trials = [];
      if (shape.fill.kind === 'linear') {
        trials.push((c) => { const g = c.fill; const dx = g.x2 - g.x1, dy = g.y2 - g.y1; const l = Math.hypot(dx, dy) || 1; g.x1 -= dx / l * 3; g.y1 -= dy / l * 3; g.x2 += dx / l * 3; g.y2 += dy / l * 3; });
        trials.push((c) => { const g = c.fill; const dx = g.x2 - g.x1, dy = g.y2 - g.y1; const l = Math.hypot(dx, dy) || 1; g.x1 += dx / l * 3; g.y1 += dy / l * 3; g.x2 -= dx / l * 3; g.y2 -= dy / l * 3; });
      } else if (shape.fill.kind === 'radial') {
        trials.push((c) => { c.fill.r *= 1.06; });
        trials.push((c) => { c.fill.r *= 0.94; });
        trials.push((c) => { c.fill.cx += 3; });
        trials.push((c) => { c.fill.cx -= 3; });
        trials.push((c) => { c.fill.cy += 3; });
        trials.push((c) => { c.fill.cy -= 3; });
      }
      for (const factor of [1.09, 0.92]) {
        trials.push((c) => { for (const st of c.fill.stops) st.c = st.c.map(v => clamp(Math.round(v * factor), 0, 255)); });
      }
      for (const mutate of trials) {
        if (over()) break;
        const cand = cloneShape(shape);
        mutate(cand);
        if (replaceShape(idx, cand)) { accepted++; stats.gradientMoves++; shape = cand; }
      }
    }
    return accepted;
  }

  // --- Operator: z-order swaps for overlapping pairs ----------------------
  function zOrderPass() {
    let accepted = 0;
    const pairs = [];
    for (let i = 0; i < shapes.length; i++) {
      for (let j = i + 1; j < shapes.length; j++) {
        const a = entries[i].bbox, b = entries[j].bbox;
        const ox = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
        const oy = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
        if (ox > 0 && oy > 0) pairs.push({ i, j, area: ox * oy });
      }
    }
    pairs.sort((a, b) => b.area - a.area);
    const swapped = new Set();
    for (const pr of pairs.slice(0, 60)) {
      if (over()) break;
      if (swapped.has(pr.i) || swapped.has(pr.j)) continue;
      const dirty = makeClip(entries[pr.i].bbox, entries[pr.j].bbox);
      if (dirty.w === 0 || dirty.h === 0) continue;
      // Render with the two entries swapped in painter order.
      const list = [];
      for (let i = 0; i < shapes.length; i++) {
        const e = i === pr.i ? entries[pr.j] : i === pr.j ? entries[pr.i] : entries[i];
        if (bboxIntersects(e.bbox, dirty)) list.push(e);
      }
      const crop = renderCrop(list, dirty);
      const sseNew = cropSSE(origRgba, W, crop, dirty);
      const sseOld = cropSSE(origRgba, W, cropFromRendered(dirty), dirty);
      if (sseNew - sseOld < -0.5) {
        commit({ deltaSSE: sseNew - sseOld, deltaBytes: 0, crop, dirty }, () => {
          [shapes[pr.i], shapes[pr.j]] = [shapes[pr.j], shapes[pr.i]];
          [entries[pr.i], entries[pr.j]] = [entries[pr.j], entries[pr.i]];
          [bytesArr[pr.i], bytesArr[pr.j]] = [bytesArr[pr.j], bytesArr[pr.i]];
        });
        swapped.add(pr.i); swapped.add(pr.j);
        accepted++; stats.zSwaps++;
      }
    }
    return accepted;
  }

  // --- Operator: inject MICRO features (eyes, mouth, sights, rivets) -----
  // Small, high-contrast details that segmentation absorbs into their
  // surround (a 3px dark eye on lit skin, a gun sight) never survive as
  // regions, and the general residual pass seeds by absolute error — a
  // faint eye (err ~80) ranks below hundreds of texture pixels. This
  // pass instead: seeds from moderate error (>55), grows a compact blob
  // (radius <=8px, color near the seed's), fits a smooth ELLIPSE (the
  // vector-native way to draw a dot/feature — one rounded primitive,
  // no pixel staircase), scores the exact SSE gain of the ellipse
  // before trialling, and keeps the best candidates. Loss-gated by
  // trialEdit like everything else, so a wrong dot cannot stick.
  function featurePass() {
    if (cfg.flatMode) return 0;
    let accepted = 0;
    // Generous slices (feature 35% of budget, scan 55% of slice): normally
    // the count caps bind first (deterministic), slices only protect the
    // remaining passes from starvation on slow machines.
    const sliceStart = performance.now();
    const sliceEnd = Math.min(deadline, sliceStart + Math.max(120, budgetMs * 0.35));
    const scanEnd = sliceStart + (sliceEnd - sliceStart) * 0.55;
    const outOfTime = () => over() || performance.now() > sliceEnd;
    const scanOver = () => over() || performance.now() > scanEnd;
    const errOf = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      const p = i * 4;
      if (origRgba[p + 3] < 128) continue;
      errOf[i] = Math.abs(origRgba[p] - rendered[p]) + Math.abs(origRgba[p + 1] - rendered[p + 1]) + Math.abs(origRgba[p + 2] - rendered[p + 2]);
    }
    // Seeds = 3x3 local maxima of error: one per coherent patch (a faint
    // eye center is a local max even though texture elsewhere errs more).
    // Deterministic count cap below replaces time-based truncation.
    const seeds = [];
    for (let i = 0; i < N; i++) {
      const d = errOf[i];
      if (d <= 55) continue;
      const x = i % W, y = (i / W) | 0;
      let isMax = true;
      for (let dy = -1; dy <= 1 && isMax; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
          if (errOf[ny * W + nx] > d) { isMax = false; break; }
        }
      }
      if (isMax) seeds.push(i);
    }
    if (!seeds.length) return 0;
    seeds.sort((a, b) => errOf[b] - errOf[a]);
    const claimed = new Uint8Array(N);
    const suppressed = new Uint8Array(N);
    const tmpLab = [0, 0, 0];
    const candidates = [];
    let scanned = 0;
    for (const seed of seeds) {
      if (scanOver() || scanned >= 6000) break;
      if (claimed[seed] || suppressed[seed]) continue;
      scanned++;
      const sx = seed % W, sy = (seed / W) | 0;
      const sp = seed * 4;
      const seedLab = [0, 0, 0];
      rgbToOklab(origRgba[sp], origRgba[sp + 1], origRgba[sp + 2], seedLab);
      // Suppress re-seeding this patch's fringe: disk radius 3, but only
      // pixels of similar original color (a dark eye 2px from a bright
      // skin seed must not be suppressed).
      for (let yy = Math.max(0, sy - 3); yy <= Math.min(H - 1, sy + 3); yy++) {
        for (let xx = Math.max(0, sx - 3); xx <= Math.min(W - 1, sx + 3); xx++) {
          if ((xx - sx) ** 2 + (yy - sy) ** 2 > 9) continue;
          const pp = (yy * W + xx) * 4;
          if (origRgba[pp + 3] < 128) continue;
          rgbToOklab(origRgba[pp], origRgba[pp + 1], origRgba[pp + 2], tmpLab);
          const dL = tmpLab[0] - seedLab[0], dA = tmpLab[1] - seedLab[1], dB = tmpLab[2] - seedLab[2];
          if (dL * dL + dA * dA + dB * dB <= 225) suppressed[yy * W + xx] = 1;
        }
      }
      // Grow compact blob around the seed.
      const blob = [];
      const queue = [seed];
      claimed[seed] = 1;
      let qh = 0;
      while (qh < queue.length && blob.length < 170) {
        const cur = queue[qh++];
        blob.push(cur);
        const cx = cur % W, cy = (cur / W) | 0;
        const tryNb = (nx, ny) => {
          if (nx < 0 || ny < 0 || nx >= W || ny >= H) return;
          if (Math.abs(nx - sx) > 6 || Math.abs(ny - sy) > 6) return;
          const nb = ny * W + nx;
          if (claimed[nb] || errOf[nb] <= 25) return;
          const p = nb * 4;
          if (origRgba[p + 3] < 128) return;
          rgbToOklab(origRgba[p], origRgba[p + 1], origRgba[p + 2], tmpLab);
          const dL = tmpLab[0] - seedLab[0], dA = tmpLab[1] - seedLab[1], dB = tmpLab[2] - seedLab[2];
          if (dL * dL + dA * dA + dB * dB > 110) return;
          claimed[nb] = 1;
          queue.push(nb);
        };
        tryNb(cx + 1, cy); tryNb(cx - 1, cy); tryNb(cx, cy + 1); tryNb(cx, cy - 1);
      }
      if (blob.length < 3 || blob.length >= 170) continue;
      let x0 = W, y0 = H, x1 = -1, y1 = -1, sr = 0, sg = 0, sb = 0;
      for (const px of blob) {
        const x = px % W, y = (px / W) | 0;
        if (x < x0) x0 = x; if (x > x1) x1 = x;
        if (y < y0) y0 = y; if (y > y1) y1 = y;
        const p = px * 4;
        sr += origRgba[p]; sg += origRgba[p + 1]; sb += origRgba[p + 2];
      }
      const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
      if (bw > 30 || bh > 30) continue;
      if (Math.max(bw, bh) / Math.max(1, Math.min(bw, bh)) > 6) continue;
      // Core = the worst-error part of the blob (the feature itself);
      // the blob fringe is usually misrendered surround (hair boundary
      // offset etc.) and fitting the ellipse to it makes it too big.
      let coreN = 0, cx0 = W, cy0 = H, cx1 = -1, cy1 = -1, csr = 0, csg = 0, csb = 0;
      const coreThresh = Math.max(60, errOf[seed] * 0.5);
      for (const px of blob) {
        if (errOf[px] < coreThresh) continue;
        const x = px % W, y = (px / W) | 0;
        if (x < cx0) cx0 = x; if (x > cx1) cx1 = x;
        if (y < cy0) cy0 = y; if (y > cy1) cy1 = y;
        const p = px * 4;
        csr += origRgba[p]; csg += origRgba[p + 1]; csb += origRgba[p + 2];
        coreN++;
      }
      let meanColor, eCx, eCy, eBw, eBh;
      if (coreN >= 3) {
        meanColor = [Math.round(csr / coreN), Math.round(csg / coreN), Math.round(csb / coreN)];
        eCx = (cx0 + cx1 + 1) / 2; eCy = (cy0 + cy1 + 1) / 2;
        eBw = cx1 - cx0 + 1; eBh = cy1 - cy0 + 1;
      } else {
        meanColor = [Math.round(sr / blob.length), Math.round(sg / blob.length), Math.round(sb / blob.length)];
        eCx = (x0 + x1 + 1) / 2; eCy = (y0 + y1 + 1) / 2;
        eBw = bw; eBh = bh;
      }
      const gainFor = (cxE, cyE, rx, ry, col) => {
        let gain = 0;
        const gx0 = Math.max(0, Math.floor(cxE - rx)), gx1 = Math.min(W - 1, Math.ceil(cxE + rx));
        const gy0 = Math.max(0, Math.floor(cyE - ry)), gy1 = Math.min(H - 1, Math.ceil(cyE + ry));
        for (let y = gy0; y <= gy1; y++) {
          for (let x = gx0; x <= gx1; x++) {
            const dx = (x + 0.5 - cxE) / rx, dy = (y + 0.5 - cyE) / ry;
            if (dx * dx + dy * dy > 1) continue;
            const p = (y * W + x) * 4;
            if (origRgba[p + 3] < 128) continue;
            const eNow = (origRgba[p] - rendered[p]) ** 2 + (origRgba[p + 1] - rendered[p + 1]) ** 2 + (origRgba[p + 2] - rendered[p + 2]) ** 2;
            const eNew = (origRgba[p] - col[0]) ** 2 + (origRgba[p + 1] - col[1]) ** 2 + (origRgba[p + 2] - col[2]) ** 2;
            gain += eNow - eNew;
          }
        }
        return gain;
      };
      let best = null;
      // One variant only: scan speed decides how many faint seeds we
      // reach within the time slice (a dim eye ranks ~2000th by error).
      // (A fixed 2.3x1.9 seed-color stamp variant was removed: on hair
      // it stamps exact strand pixels as isolated dark dots along the
      // strands — visible dirt chains at zoom, measured on the selfie
      // corpus. Core-fitted ellipses + glintPass cover true features.)
      const variants = [
        { cx: eCx, cy: eCy, rx: Math.max(1.1, eBw / 2 + 0.3), ry: Math.max(1.1, eBh / 2 + 0.3), col: meanColor },
      ];
      for (const v of variants) {
        // Micro-features only (eyes/sights/rivets): bigger ellipses read
        // as spotty discs stamped over texture at zoom — organic patches
        // belong to residualPass's traced blobs, not geometric discs.
        if (v.rx > 2.8 || v.ry > 3.6 || Math.PI * v.rx * v.ry > 16) continue;
        const g = gainFor(v.cx, v.cy, v.rx, v.ry, v.col);
        // Tiny features get a byte discount in pre-filtering: a 4px eye
        // must not compete byte-for-byte with texture patches.
        const bytesEff = Math.PI * v.rx * v.ry <= 25 ? 18 : 52;
        const score = g - lambda * bytesEff;
        if (score > 0 && (!best || score > best.score)) best = { score, ...v };
      }
      if (best) {
        const areaE = Math.PI * best.rx * best.ry;
        // Feature, not correction disc: small, and contrasting with the
        // rendered surround. Skin-tone discs improve SSE but read as
        // spotlights on faces; region recoloring is refit's job.
        let ringOk = false;
        let insideRms = 999;
        let insideFlat = 0;
        if (areaE <= 70) {
          // Contrast vs replaced pixels (inside mean) OR vs surround ring:
          // an eye at the hairline has hair in its ring (ring understates
          // contrast), while a correction disc on flat skin contrasts
          // with neither strongly. Either signal clearing its bar passes.
          let rr = 0, rg = 0, rb = 0, rn = 0;
          const gx0 = Math.max(0, Math.floor(best.cx - best.rx)), gx1 = Math.min(W - 1, Math.ceil(best.cx + best.rx));
          const gy0 = Math.max(0, Math.floor(best.cy - best.ry)), gy1 = Math.min(H - 1, Math.ceil(best.cy + best.ry));
          for (let y = gy0; y <= gy1; y++) {
            for (let x = gx0; x <= gx1; x++) {
              const dx = (x + 0.5 - best.cx) / best.rx, dy = (y + 0.5 - best.cy) / best.ry;
              if (dx * dx + dy * dy > 1) continue;
              const p = (y * W + x) * 4;
              rr += rendered[p]; rg += rendered[p + 1]; rb += rendered[p + 2]; rn++;
            }
          }
          // Inside-mean contrast only: a ring test lets pale correction
          // discs through (their ring includes hair/shadow, inflating
          // apparent contrast) — visible as spotty discs on faces.
          // Polarity split: darker-than-replaced features (eyes, sights)
          // pass at dist>15; LIGHTER candidates must be tiny glints
          // (area<=14, dist>25) — big pale discs are region-recoloring
          // work for refitPass, and they read as spotlights on faces.
          if (rn) {
            const inLab = [0, 0, 0], colLab = [0, 0, 0];
            rgbToOklab(rr / rn, rg / rn, rb / rn, inLab);
            rgbToOklab(best.col[0], best.col[1], best.col[2], colLab);
            const dL = colLab[0] - inLab[0], dA = colLab[1] - inLab[1], dB = colLab[2] - inLab[2];
            const d2 = dL * dL + dA * dA + dB * dB;
            ringOk = colLab[0] <= inLab[0] ? d2 > 100 : (d2 > 625 && areaE <= 14);
            // Flatness gate measured on the ORIGINAL: share of inside
            // pixels matching the center color. An eye on skin (even at
            // a hairline) has a dominant surround in the original; an
            // edge-straddling speck is ~50/50 in the original too.
            // (Rendered-based variance rejected eyes whose hairline in
            // the current render cuts through the ellipse.)
            if (ringOk) {
              let varSum = 0, shareCount = 0, tightCount = 0;
              const mr = rr / rn, mg = rg / rn, mb = rb / rn;
              const cxi = clamp(Math.round(best.cx - 0.5), 0, W - 1);
              const cyi = clamp(Math.round(best.cy - 0.5), 0, H - 1);
              const cp = (cyi * W + cxi) * 4;
              const cr = origRgba[cp], cg = origRgba[cp + 1], cb = origRgba[cp + 2];
              for (let y = gy0; y <= gy1; y++) {
                for (let x = gx0; x <= gx1; x++) {
                  const dx = (x + 0.5 - best.cx) / best.rx, dy = (y + 0.5 - best.cy) / best.ry;
                  if (dx * dx + dy * dy > 1) continue;
                  const p = (y * W + x) * 4;
                  varSum += (rendered[p] - mr) ** 2 + (rendered[p + 1] - mg) ** 2 + (rendered[p + 2] - mb) ** 2;
                  const dr = origRgba[p] - cr, dg = origRgba[p + 1] - cg, db = origRgba[p + 2] - cb;
                  const dd2 = dr * dr + dg * dg + db * db;
                  if (dd2 <= 2025) shareCount++;
                  if (dd2 <= 400) tightCount++;
                }
              }
              insideRms = Math.sqrt(varSum / Math.max(1, rn));
              insideFlat = shareCount / Math.max(1, rn);
              // Dark candidates need a dominant-surround interior:
              // strand fragments inside hair have low flat share and
              // read as dirt specks when stamped. (Eyes at a hairline
              // sit ~0.45-0.5; glintPass backstops true catchlights.)
              if (colLab[0] <= inLab[0] && insideFlat < 0.4) ringOk = false;
              // Tight-flatness (share within dist<=20 of center color):
              // strand stamps pass the loose dist-45 test (neighbouring
              // strands are similar browns) yet read as isolated dots.
              // Measured on the selfie corpus: pupil stamps score
              // 0.64-0.82, hair-strand stamps 0.27-0.45.
              if (colLab[0] <= inLab[0] && tightCount / Math.max(1, rn) < 0.5) ringOk = false;
              // Surround-variance gate: candidates sitting in textured
              // surrounds (hair strands) stamp as dirt dots; real
              // features (eyes, sights) sit on comparatively uniform
              // surroundings (skin, metal, sky).
              if (ringOk) {
                let rs = 0, rsq = 0, rn2 = 0;
                for (let k = 0; k < 12; k++) {
                  const ang = (k / 12) * Math.PI * 2;
                  const nx = Math.round(best.cx + Math.cos(ang) * best.rx * 1.7);
                  const ny = Math.round(best.cy + Math.sin(ang) * best.ry * 1.7);
                  if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
                  const pp = (ny * W + nx) * 4;
                  if (origRgba[pp + 3] < 128) continue;
                  const lv = 0.299 * origRgba[pp] + 0.587 * origRgba[pp + 1] + 0.114 * origRgba[pp + 2];
                  rs += lv; rsq += lv * lv; rn2++;
                }
                if (rn2 >= 6) {
                  const rm2 = rs / rn2;
                  if (Math.sqrt(Math.max(0, rsq / rn2 - rm2 * rm2)) > 26) ringOk = false;
                }
              }
              // No hard flatness gate: an eye at a hairline is genuinely
              // ~50/50 inside its ellipse, indistinguishable from edge
              // specks by this metric. Flatness only ORDERS trials
              // (tier 1 below); caps bound the spam.
            }
          }
        }
        if (ringOk) {
          // Ellipse prims ONLY, capped tiny by the variant filter above.
          // (A traced-blob variant here bypassed the area cap — blobs up
          // to 170px were stamped over ceilings/walls as blotches.)
          candidates.push({
            score: best.score,
            area: areaE,
            cand: {
              prim: { type: 'ellipse', cx: best.cx, cy: best.cy, rx: best.rx, ry: best.ry },
              fill: { kind: 'solid', color: best.col.slice() },
              contours: [], opacity: 1,
            },
            fx: sx + 0.5, fy: sy + 0.5, rms: insideRms, flat: insideFlat,
          });
        }
      }
    }
    candidates.sort((a, b) => b.score - a.score);
    // Trial order: spatially fair round-robin over 40px tiles for small
    // candidates (each tile's best features first), then the rest by
    // score. Absolute-gain ranking alone crowds faint eyes (score ~3k)
    // out behind hundreds of high-gain texture dots image-wide; every
    // region deserves its top features trialled within the time slice.
    const ordered = [];
    const seenCand = new Set();
    {
      // Per-tile batches in SPATIAL order (top-to-bottom, left-to-right):
      // each tile's top-4 small candidates trialled consecutively when
      // their row is reached. Ordering tiles by top-candidate score
      // buried a dim eye's tile near the queue end (its top score is
      // faint), and round-robin by ones starved candidates ranking 3rd
      // in their tile — spatial order reaches every region's features.
      const buckets = new Map();
      for (const c of candidates) {
        if (c.area > 48) continue;
        const key = ((c.fx / 40) | 0) + ',' + ((c.fy / 40) | 0);
        if (!buckets.has(key)) buckets.set(key, []);
        buckets.get(key).push(c);
      }
      const bucketList = [...buckets.entries()].sort((a, b) => {
        const [ax, ay] = a[0].split(',').map(Number);
        const [bx, by] = b[0].split(',').map(Number);
        return ay - by || ax - bx;
      });
      // Two tiers: (1) dominant-surround candidates (inside flat share
      // >= 0.62 — an eye on mostly-uniform skin, even near a hairline),
      // up to 2 per tile in spatial order; (2) round-robin by ones across
      // tiles for the rest. Faint-but-real features survive tier 1; the
      // global accept cap below bounds total spam.
      for (const [, arr] of bucketList) {
        arr.sort((a, b) => (b.flat ?? 0) - (a.flat ?? 0) || b.score - a.score);
      }
      for (const [, arr] of bucketList) {
        let taken = 0;
        for (const c of arr) {
          if (taken >= 2) break;
          if ((c.flat ?? 0) >= 0.45 && !seenCand.has(c)) {
            ordered.push(c); seenCand.add(c); taken++;
          }
        }
      }
      const ptr = new Map(bucketList.map(([, arr]) => [arr, 0]));
      let progressed = true;
      while (progressed && ordered.length < 700) {
        progressed = false;
        for (const [, arr] of bucketList) {
          let i = ptr.get(arr) || 0;
          while (i < arr.length && seenCand.has(arr[i])) i++;
          if (i < arr.length) {
            const c = arr[i];
            ptr.set(arr, i + 1);
            ordered.push(c); seenCand.add(c); progressed = true;
            if (ordered.length >= 700) break;
          } else {
            ptr.set(arr, i);
          }
        }
      }
    }
    for (const c of candidates) {
      if (ordered.length >= 800) break;
      if (!seenCand.has(c)) { ordered.push(c); seenCand.add(c); }
    }
    let tried = 0;
    const tileAccepted = new Map();
    for (const c of ordered) {
      if (outOfTime() || tried >= 800) break;
      // At most 4 accepted micro-features per 40px tile per pass and 90
      // per pass total: eyes and sights pass, texture-speck spam (which
      // reads as dotted noise over walls/pants at full-frame scale) does not.
      const tKey = ((c.fx / 40) | 0) + ',' + ((c.fy / 40) | 0);
      if (accepted >= 90) break;
      if ((tileAccepted.get(tKey) || 0) >= 4) continue;
      tried++;
      const ev = trialEdit([], c.cand, shapes.length);
      // Tiny salient features (area <= 20px²: eyes, sights) are accepted
      // when they genuinely improve SSE, even if the byte penalty at
      // balanced λ would veto them — their perceptual value exceeds
      // their byte cost, which is the whole point of a feature pass.
      const tinyOk = c.area <= 32 && ev && ev.deltaSSE < -lambda * 12;
      if (ev && (ev.deltaLoss < -0.5 || tinyOk)) {
        const bytes = shapeBytes(c.cand, dec);
        commit(ev, () => { shapes.push(c.cand); entries.push(ev.candEntry); bytesArr.push(bytes); });
        accepted++; stats.features++; stats.injected++;
        tileAccepted.set(tKey, (tileAccepted.get(tKey) || 0) + 1);
      }
    }
    return accepted;
  }

  // --- Operator: stipple (texture dots) -----------------------------------
  // Periodic micro-dots (polka-dot fabric, halftone, gravel) are erased
  // by region segmentation and individually below residual/feature
  // seeding priority, so whole texture fields render as mottled patches.
  // This pass seeds signed luminance-error local maxima with prominence
  // against their original surround, enables only tiles with texture-
  // like seed density (>=5 dots per 40px tile — sparse dots stay with
  // featurePass), and stamps loss-gated micro-ellipses. Every accepted
  // dot must still earn its bytes under the rendered loss.
  function stipplePass() {
    // Texture enhancement is a large-budget luxury: below 6s the core
    // passes (tile/residual/simplify) keep the whole slice.
    if (cfg.flatMode || budgetMs < 6000) return 0;
    const sliceStart = performance.now();
    const sliceEnd = Math.min(deadline, sliceStart + Math.max(120, budgetMs * 0.15));
    const outOfTime = () => over() || performance.now() > sliceEnd;
    const lumErr = new Float32Array(N);
    const origLum = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      const p = i * 4;
      if (origRgba[p + 3] < 128) continue;
      const ol = 0.299 * origRgba[p] + 0.587 * origRgba[p + 1] + 0.114 * origRgba[p + 2];
      const rl = 0.299 * rendered[p] + 0.587 * rendered[p + 1] + 0.114 * rendered[p + 2];
      origLum[i] = ol;
      lumErr[i] = ol - rl;
    }
    const seeds = [];
    for (let y = 1; y < H - 1; y++) {
      for (let x = 1; x < W - 1; x++) {
        const i = y * W + x;
        const e = lumErr[i];
        const ae = Math.abs(e);
        if (ae < 45) continue;
        let isMax = true;
        for (let dy = -1; dy <= 1 && isMax; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if ((dx || dy) && Math.abs(lumErr[(y + dy) * W + x + dx]) > ae) { isMax = false; break; }
          }
        }
        if (!isMax) continue;
        // Prominence in the ORIGINAL: dot centre vs ring at radius 3.
        // Ring must also be UNIFORM: a real texture dot sits on flat
        // fabric/skin (low ring variance), while a hair strand's ring
        // mixes light/dark neighbouring strands (high variance) — those
        // are not dots, and stamping them reads as dirt specks in hair.
        let ringSum = 0, ringSq = 0, ringN = 0;
        for (const [dx, dy] of [[3, 0], [-3, 0], [0, 3], [0, -3], [2, 2], [2, -2], [-2, 2], [-2, -2]]) {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
          const lv = origLum[ny * W + nx];
          ringSum += lv; ringSq += lv * lv; ringN++;
        }
        if (!ringN) continue;
        const ringMean = ringSum / ringN;
        const prom = origLum[i] - ringMean;
        if (Math.sign(prom) !== Math.sign(e) || Math.abs(prom) < 22) continue;
        const ringStd = Math.sqrt(Math.max(0, ringSq / ringN - ringMean * ringMean));
        // Dark stamps only: bright texture dots (polka fabric) sit in
        // rings containing neighbouring dots (high variance) and are
        // legitimate pattern, while dark strand fragments are not.
        if (prom < 0 && ringStd > 20) continue;
        if (prom < 0) {
          // Tight interior: a real dark texture dot is uniform within
          // its own radius; a strand fragment is not (light strands
          // cross the disc) and stamping it reads as a dirt speck.
          const sp = i * 4;
          const cr0 = origRgba[sp], cg0 = origRgba[sp + 1], cb0 = origRgba[sp + 2];
          let tn = 0, ts = 0;
          for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
            if (dx * dx + dy * dy > 6) continue;
            const nx = x + dx, ny = y + dy;
            if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
            const pp = (ny * W + nx) * 4;
            if (origRgba[pp + 3] < 128) continue;
            tn++;
            const dr = origRgba[pp] - cr0, dg = origRgba[pp + 1] - cg0, db = origRgba[pp + 2] - cb0;
            if (dr * dr + dg * dg + db * db <= 400) ts++;
          }
          if (tn && ts / tn < 0.5) continue;
        }
        seeds.push({ i, x, y, e, ae });
      }
    }
    if (!seeds.length) return 0;
    // Tile density gate: only texture-like tiles (many dots) qualify.
    const tileCount = new Map();
    for (const s of seeds) {
      const k = ((s.x / 40) | 0) + ',' + ((s.y / 40) | 0);
      tileCount.set(k, (tileCount.get(k) || 0) + 1);
    }
    const cands = seeds.filter(s => (tileCount.get(((s.x / 40) | 0) + ',' + ((s.y / 40) | 0)) || 0) >= 5);
    if (!cands.length) return 0;
    cands.sort((a, b) => b.ae - a.ae);
    const gainFor = (cx, cy, r, col) => {
      let gain = 0;
      const gx0 = Math.max(0, Math.floor(cx - r)), gx1 = Math.min(W - 1, Math.ceil(cx + r));
      const gy0 = Math.max(0, Math.floor(cy - r)), gy1 = Math.min(H - 1, Math.ceil(cy + r));
      for (let y = gy0; y <= gy1; y++) {
        for (let x = gx0; x <= gx1; x++) {
          const dx = x + 0.5 - cx, dy = y + 0.5 - cy;
          if (dx * dx + dy * dy > r * r) continue;
          const p = (y * W + x) * 4;
          if (origRgba[p + 3] < 128) continue;
          const eNow = (origRgba[p] - rendered[p]) ** 2 + (origRgba[p + 1] - rendered[p + 1]) ** 2 + (origRgba[p + 2] - rendered[p + 2]) ** 2;
          const eNew = (origRgba[p] - col[0]) ** 2 + (origRgba[p + 1] - col[1]) ** 2 + (origRgba[p + 2] - col[2]) ** 2;
          gain += eNow - eNew;
        }
      }
      return gain;
    };
    let accepted = 0, tried = 0;
    const tileAccepted = new Map();
    for (const s of cands) {
      if (outOfTime() || tried >= 800 || accepted >= 450) break;
      const tKey = ((s.x / 40) | 0) + ',' + ((s.y / 40) | 0);
      if ((tileAccepted.get(tKey) || 0) >= 28) continue;
      const cx = s.x + 0.5, cy = s.y + 0.5;
      // Dot colour from the bright/dark core (3x3 around the seed).
      let sr = 0, sg = 0, sb = 0, sn = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const nx = s.x + dx, ny = s.y + dy;
          if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
          const p = (ny * W + nx) * 4;
          sr += origRgba[p]; sg += origRgba[p + 1]; sb += origRgba[p + 2]; sn++;
        }
      }
      if (!sn) continue;
      const col = [Math.round(sr / sn), Math.round(sg / sn), Math.round(sb / sn)];
      let bestR = 0, bestGain = 0;
      for (const r of [1.3, 1.9, 2.5]) {
        const g = gainFor(cx, cy, r, col);
        if (g - lambda * 42 > 0 && g > bestGain) { bestGain = g; bestR = r; }
      }
      if (!bestR) continue;
      tried++;
      const cand = {
        prim: { type: 'ellipse', cx, cy, rx: bestR, ry: bestR },
        fill: { kind: 'solid', color: col },
        contours: [], opacity: 1,
      };
      const ev = trialEdit([], cand, shapes.length);
      if (ev && ev.deltaLoss < -0.5) {
        const bytes = shapeBytes(cand, dec);
        commit(ev, () => { shapes.push(cand); entries.push(ev.candEntry); bytesArr.push(bytes); });
        accepted++; stats.stipples++; stats.injected++;
        tileAccepted.set(tKey, (tileAccepted.get(tKey) || 0) + 1);
      }
    }
    return accepted;
  }

  // --- Operator: strand hunt (hair strands, flyaways, whiskers) ----------
  // Thin elongated residual components (1-3px wide, long) are missed by
  // Lab-similarity blob growing when a strand crosses colour boundaries
  // (hair over skin/background). Component analysis on the raw error
  // mask finds them whole; blobStrokeCandidate skeletonizes each into a
  // true vector stroke, accepted only under the rendered-loss gate.
  function strandPass() {
    if (cfg.flatMode || budgetMs < 6000) return 0;
    const errOf = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      const p = i * 4;
      if (origRgba[p + 3] < 128) continue;
      errOf[i] = Math.abs(origRgba[p] - rendered[p]) + Math.abs(origRgba[p + 1] - rendered[p + 1]) + Math.abs(origRgba[p + 2] - rendered[p + 2]);
    }
    const seen = new Uint8Array(N);
    const comps = [];
    for (let i = 0; i < N; i++) {
      if (errOf[i] <= 30 || seen[i]) continue;
      const pixels = [];
      const queue = [i];
      seen[i] = 1;
      let x0 = W, y0 = H, x1 = -1, y1 = -1, sumErr = 0;
      while (queue.length && pixels.length < 4000) {
        const cur = queue.pop();
        pixels.push(cur);
        sumErr += errOf[cur];
        const cx = cur % W, cy = (cur / W) | 0;
        if (cx < x0) x0 = cx; if (cx > x1) x1 = cx;
        if (cy < y0) y0 = cy; if (cy > y1) y1 = cy;
        const nb = (n) => { if (n >= 0 && n < N && !seen[n] && errOf[n] > 30) { seen[n] = 1; queue.push(n); } };
        if (cx > 0) nb(cur - 1);
        if (cx < W - 1) nb(cur + 1);
        if (cy > 0) nb(cur - W);
        if (cy < H - 1) nb(cur + W);
      }
      const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
      if (pixels.length < 12) continue;
      const major = Math.max(bw, bh), minor = Math.min(bw, bh);
      if (major < 14 || minor > 5 || major / Math.max(1, minor) < 3) continue;
      if (pixels.length / (bw * bh) > 0.5) continue; // thick patch, not a strand
      comps.push({ pixels, sumErr });
    }
    comps.sort((a, b) => b.sumErr - a.sumErr);
    const sliceEnd = Math.min(deadline, performance.now() + Math.max(100, budgetMs * 0.08));
    let accepted = 0, tried = 0;
    for (const c of comps) {
      if (over() || performance.now() > sliceEnd || tried >= 140) break;
      tried++;
      const sc = blobStrokeCandidate(c.pixels, origRgba, W);
      if (!sc) continue;
      const cand = {
        prim: null,
        fill: { kind: 'solid', color: sc.color },
        contours: [sc.segs],
        strokeWidth: sc.width,
        opacity: 1,
      };
      const ev = trialEdit([], cand, shapes.length);
      if (ev && ev.deltaLoss < -0.5) {
        const bytes = shapeBytes(cand, dec);
        commit(ev, () => { shapes.push(cand); entries.push(ev.candEntry); bytesArr.push(bytes); });
        accepted++; stats.strands++; stats.injected++; stats.strokes++;
      }
    }
    return accepted;
  }

  // --- Operator: TILE detail pass -----------------------------------------
  // Split the canvas into small tiles and work out detail block by block:
  // each tile gets injections around its current worst pixel (a fair local
  // budget — a face tile competes on its own error, not against the whole
  // image's texture), ranked by per-tile error density each round. Shapes
  // are traced organic contours (or true strokes when elongated). The
  // global merge/simplify/coordinate passes later in the cycle then
  // reconcile neighbours and clean up seams across tile boundaries.
  function tileDetailPass() {
    if (cfg.flatMode) return 0;
    let accepted = 0;
    const outOfTime = () => over();
    const TS = 44;
    const tilesX = Math.ceil(W / TS), tilesY = Math.ceil(H / TS);
    const claimed = new Uint8Array(N);
    const tmpLab = [0, 0, 0];
    const eps = modeEps() * 1.35;
    const errAt = (i) => {
      const p = i * 4;
      if (origRgba[p + 3] < 128) return 0;
      return Math.abs(origRgba[p] - rendered[p]) + Math.abs(origRgba[p + 1] - rendered[p + 1]) + Math.abs(origRgba[p + 2] - rendered[p + 2]);
    };
    const rankTiles = () => {
      const sse = new Float64Array(tilesX * tilesY);
      for (let y = 0; y < H; y++) {
        const ty = (y / TS) | 0;
        for (let x = 0; x < W; x++) {
          const i = y * W + x, p = i * 4;
          if (origRgba[p + 3] < 128) continue;
          const dr = origRgba[p] - rendered[p], dg = origRgba[p + 1] - rendered[p + 1], db = origRgba[p + 2] - rendered[p + 2];
          sse[ty * tilesX + ((x / TS) | 0)] += dr * dr + dg * dg + db * db;
        }
      }
      const order = [];
      for (let t = 0; t < tilesX * tilesY; t++) {
        const tx = t % tilesX, ty = (t / tilesX) | 0;
        const area = Math.min(TS, W - tx * TS) * Math.min(TS, H - ty * TS);
        order.push({ t, density: sse[t] / Math.max(1, area) });
      }
      order.sort((a, b) => b.density - a.density);
      return order.map(o => o.t);
    };
    const tryInjectTile = (t) => {
      const tx = t % tilesX, ty = (t / tilesX) | 0;
      const x0t = tx * TS, y0t = ty * TS;
      const x1t = Math.min(W, x0t + TS), y1t = Math.min(H, y0t + TS);
      let worst = -1, worstErr = 70;
      for (let y = y0t; y < y1t; y++) {
        for (let x = x0t; x < x1t; x++) {
          const i = y * W + x;
          if (claimed[i]) continue;
          const d = errAt(i);
          if (d > worstErr) { worstErr = d; worst = i; }
        }
      }
      if (worst < 0) return false;
      const sx = worst % W, sy = (worst / W) | 0;
      const sp = worst * 4;
      const seedLab = [0, 0, 0];
      rgbToOklab(origRgba[sp], origRgba[sp + 1], origRgba[sp + 2], seedLab);
      const gx0 = Math.max(0, x0t - 8), gx1 = Math.min(W - 1, x1t + 7);
      const gy0 = Math.max(0, y0t - 8), gy1 = Math.min(H - 1, y1t + 7);
      const blob = [];
      const queue = [worst];
      claimed[worst] = 1;
      let qh = 0;
      while (qh < queue.length && blob.length < 700) {
        const cur = queue[qh++];
        blob.push(cur);
        const cx = cur % W, cy = (cur / W) | 0;
        const tryNb = (nx, ny) => {
          if (nx < gx0 || nx > gx1 || ny < gy0 || ny > gy1) return;
          const nb = ny * W + nx;
          if (claimed[nb] || errAt(nb) <= 30) return;
          const p = nb * 4;
          rgbToOklab(origRgba[p], origRgba[p + 1], origRgba[p + 2], tmpLab);
          const dL = tmpLab[0] - seedLab[0], dA = tmpLab[1] - seedLab[1], dB = tmpLab[2] - seedLab[2];
          if (dL * dL + dA * dA + dB * dB > 144) return;
          claimed[nb] = 1;
          queue.push(nb);
        };
        tryNb(cx + 1, cy); tryNb(cx - 1, cy); tryNb(cx, cy + 1); tryNb(cx, cy - 1);
      }
      if (blob.length < 4 || blob.length >= 700) return false;
      let mL = 0, mA = 0, mB = 0;
      for (const px of blob) { const p = px * 4; rgbToOklab(origRgba[p], origRgba[p + 1], origRgba[p + 2], tmpLab); mL += tmpLab[0]; mA += tmpLab[1]; mB += tmpLab[2]; }
      mL /= blob.length; mA /= blob.length; mB /= blob.length;
      let varSum = 0;
      for (const px of blob) { const p = px * 4; rgbToOklab(origRgba[p], origRgba[p + 1], origRgba[p + 2], tmpLab); varSum += Math.sqrt((tmpLab[0] - mL) ** 2 + (tmpLab[1] - mA) ** 2 + (tmpLab[2] - mB) ** 2); }
      if (varSum / blob.length > 13) return false;
      const strokeCand = blobStrokeCandidate(blob, origRgba, W);
      if (strokeCand) {
        const cand = { prim: null, fill: { kind: 'solid', color: strokeCand.color }, contours: [strokeCand.segs], strokeWidth: strokeCand.width, opacity: 1 };
        const ev = trialEdit([], cand, shapes.length);
        if (ev && ev.deltaLoss < -0.5) {
          const bytes = shapeBytes(cand, dec);
          commit(ev, () => { shapes.push(cand); entries.push(ev.candEntry); bytesArr.push(bytes); });
          accepted++; stats.tiled++; stats.injected++; stats.strokes++;
          return true;
        }
      }
      const loops = traceComponentLoops(blob, W, H);
      if (!loops.length) return false;
      const contours = [];
      for (const lp of loops) {
        const segs = contourToSegments(lp, true, { epsilon: eps, bezierTol: eps * 1.7, dilate: 0.7, smoothWindow: 5, smoothPasses: 3, cornerAngleDeg: 62, cornerWindow: 12 });
        if (segs.length >= 2) contours.push(segs);
      }
      if (!contours.length) return false;
      const fill = fitRegionFill(blob, origRgba, W, H, { gradients: cfg.gradients !== false });
      const cand = { prim: null, fill: cloneFill(fill), contours, opacity: 1 };
      const ev = trialEdit([], cand, shapes.length);
      if (ev && ev.deltaLoss < -0.5) {
        const bytes = shapeBytes(cand, dec);
        commit(ev, () => { shapes.push(cand); entries.push(ev.candEntry); bytesArr.push(bytes); });
        accepted++; stats.tiled++; stats.injected++;
        return true;
      }
      return false;
    };
    for (let round = 0; round < 3; round++) {
      if (outOfTime() || accepted >= 170) break;
      const order = rankTiles();
      for (const t of order) {
        if (outOfTime() || accepted >= 170) break;
        tryInjectTile(t);
      }
    }
    return accepted;
  }

  // --- Operator: inject shapes where residual error is large --------------
  // Seed-and-grow (in the spirit of the original ΔE hunter): pick the
  // worst error pixels as seeds, then grow a blob of pixels whose
  // original color stays close to the seed's running Lab mean. This
  // isolates *features* (lit face patch, eyes, mouth, barrel highlights)
  // instead of the giant connected network of generic edge error that a
  // plain threshold mask produces on painterly images.
  function residualPass() {
    if (cfg.flatMode) return 0;
    let accepted = 0;
    const errOf = new Float32Array(N);
    const seeds = [];
    for (let i = 0; i < N; i++) {
      const p = i * 4;
      if (origRgba[p + 3] < 128) continue;
      const d = Math.abs(origRgba[p] - rendered[p]) + Math.abs(origRgba[p + 1] - rendered[p + 1]) + Math.abs(origRgba[p + 2] - rendered[p + 2]);
      errOf[i] = d;
      if (d > 85) seeds.push(i);
    }
    if (!seeds.length) return 0;
    seeds.sort((a, b) => errOf[b] - errOf[a]);
    const claimed = new Uint8Array(N);
    const tmpLab = [0, 0, 0];
    const eps = modeEps();
    let tried = 0, triedTiny = 0;

    for (const seed of seeds) {
      if (over()) break;
      if (claimed[seed]) continue;
      // Grow blob around seed by Lab similarity to running mean.
      const blob = [];
      const queue = [seed];
      claimed[seed] = 1;
      let sumL = 0, sumA = 0, sumB = 0, cnt = 0;
      const sp = seed * 4;
      rgbToOklab(origRgba[sp], origRgba[sp + 1], origRgba[sp + 2], tmpLab);
      sumL = tmpLab[0]; sumA = tmpLab[1]; sumB = tmpLab[2]; cnt = 1;
      let qh = 0;
      while (qh < queue.length && blob.length < 4000) {
        const cur = queue[qh++];
        blob.push(cur);
        const cx = cur % W, cy = (cur / W) | 0;
        const mL = sumL / cnt, mA = sumA / cnt, mB = sumB / cnt;
        const tryNb = (nb) => {
          if (nb < 0 || claimed[nb] || errOf[nb] <= 30) return;
          const p = nb * 4;
          if (origRgba[p + 3] < 128) return;
          rgbToOklab(origRgba[p], origRgba[p + 1], origRgba[p + 2], tmpLab);
          const dL = tmpLab[0] - mL, dA = tmpLab[1] - mA, dB = tmpLab[2] - mB;
          if (dL * dL + dA * dA + dB * dB > 100) return;
          claimed[nb] = 1;
          queue.push(nb);
          sumL += tmpLab[0]; sumA += tmpLab[1]; sumB += tmpLab[2]; cnt++;
        };
        if (cx > 0) tryNb(cur - 1);
        if (cx < W - 1) tryNb(cur + 1);
        if (cy > 0) tryNb(cur - W);
        if (cy < H - 1) tryNb(cur + W);
      }
      // 1px blobs included: hairline gap specks between independently
      // simplified contours are 1-4px residual blobs (dark bg showing
      // through on light areas) — the loss gate decides profitability.
      if (blob.length < 1) continue;
      // Uniformity check: AA fringe along existing edges forms blobs of
      // blended colors with high Lab variance — those are not features.
      {
        const mL = sumL / Math.max(1, cnt), mA = sumA / Math.max(1, cnt), mB = sumB / Math.max(1, cnt);
        let varSum = 0;
        for (const px of blob) {
          const pp = px * 4;
          rgbToOklab(origRgba[pp], origRgba[pp + 1], origRgba[pp + 2], tmpLab);
          varSum += Math.sqrt((tmpLab[0] - mL) ** 2 + (tmpLab[1] - mA) ** 2 + (tmpLab[2] - mB) ** 2);
        }
        if (varSum / blob.length > 12) continue;
      }
      // Separate trial budgets: normal blobs are expensive trials,
      // 1-4px specks are cheap (tiny dirty boxes) and numerous —
      // hundreds of gap dots must not starve behind the blob cap.
      if (blob.length < 5) { if (triedTiny >= 400) continue; triedTiny++; }
      else { if (tried >= 70) continue; tried++; }
      if (blob.length < 5) {
        // Tiny patches in textured surrounds (hair strands) read as dirt
        // dots: require a uniform original ring around the blob (true
        // gap specks sit on uniform skin/wall and pass easily).
        let bcx = 0, bcy = 0;
        for (const px of blob) { bcx += px % W; bcy += (px / W) | 0; }
        bcx = Math.round(bcx / blob.length); bcy = Math.round(bcy / blob.length);
        let rSum = 0, rSq = 0, rN = 0;
        for (const [dx, dy] of [[3, 0], [-3, 0], [0, 3], [0, -3], [3, 3], [-3, 3], [3, -3], [-3, -3]]) {
          const nx = bcx + dx, ny = bcy + dy;
          if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
          const pp = (ny * W + nx) * 4;
          const lv = 0.299 * origRgba[pp] + 0.587 * origRgba[pp + 1] + 0.114 * origRgba[pp + 2];
          rSum += lv; rSq += lv * lv; rN++;
        }
        if (rN) {
          const rm = rSum / rN;
          if (Math.sqrt(Math.max(0, rSq / rN - rm * rm)) > 20) continue;
        }
      }
      // Tiny patches must earn their path: a true gap speck (dark bg
      // on light orig) gains ~50k+ SSE, JPEG-noise specks ~5k. Require
      // a decisive gain so texture noise does not explode shape count.
      const minGain = blob.length < 5 ? -30000 : -0.5;
      // Elongated blobs are tried as true vector strokes first
      // (barrel lines, hair strands, pin handles); fall back to a
      // filled shape if the stroke trial does not improve the loss.
      const strokeCand = blobStrokeCandidate(blob, origRgba, W);
      if (strokeCand) {
        const cand = {
          prim: null,
          fill: { kind: 'solid', color: strokeCand.color },
          contours: [strokeCand.segs],
          strokeWidth: strokeCand.width,
          opacity: 1,
        };
        const ev = trialEdit([], cand, shapes.length);
        if (ev && ev.deltaLoss < minGain) {
          const bytes = shapeBytes(cand, dec);
          commit(ev, () => { shapes.push(cand); entries.push(ev.candEntry); bytesArr.push(bytes); });
          accepted++; stats.injected++; stats.strokes++;
          continue;
        }
      }
      const loops = traceComponentLoops(blob, W, H);
      if (!loops.length) continue;
      const contours = [];
      for (const lp of loops) {
        const segs = contourToSegments(lp, true, { epsilon: eps, bezierTol: eps * 1.7, dilate: 0.7, smoothWindow: 5, smoothPasses: 3, cornerAngleDeg: 62, cornerWindow: 12 });
        if (segs.length >= 2) contours.push(segs);
      }
      if (!contours.length) continue;
      const fill = fitRegionFill(blob, origRgba, W, H, { gradients: cfg.gradients !== false });
      let prim = null;
      if (loops.length === 1) {
        let x0 = W, y0 = H, x1 = -1, y1 = -1;
        for (const px of blob) { const x = px % W, y = (px / W) | 0; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
        const detected = detectPrimitive(blob, { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 }, W, H);
        // Rects always; ellipse/circle prims only for TINY blobs (eye-
        // scale dots, where a prim is the vector-native form). Larger
        // organic blobs keep traced contours — perfect discs over
        // painterly patches read as spotty buttons at zoom.
        const bwB = x1 - x0 + 1, bhB = y1 - y0 + 1;
        prim = detected && (detected.type === 'rect'
          || ((detected.type === 'ellipse' || detected.type === 'circle') && bwB <= 9 && bhB <= 9))
          ? detected : null;
      }
      const cand = { prim, fill: cloneFill(fill), contours: prim ? [] : contours, opacity: 1 };
      const ev = trialEdit([], cand, shapes.length);
      if (ev && ev.deltaLoss < minGain) {
        const bytes = shapeBytes(cand, dec);
        commit(ev, () => { shapes.push(cand); entries.push(ev.candEntry); bytesArr.push(bytes); });
        accepted++; stats.injected++;
      }
    }
    return accepted;
  }

  // Coverage-gap sweep: patch pixels no region shape covers (dark
  // background showing through as dots on faces). Draft holes are
  // fixed properly at trace time by growing the owning shapes
  // (coverage growth in trace.js); this sweep is only the post-loop
  // safety net for slivers reopened by simplification/pruning, so it
  // runs once after all passes (after micro-features, whose dots it
  // must not pre-empt). No uniformity check and no decisive-gain
  // gate: the pixel is provably uncovered, so the ordinary loss gate
  // (SSE + bytes) alone decides — that gate is what rejects true
  // noise, and it cannot reject a hole whose patch earns its bytes.
  // Skipped for flat mode (exact tiling) and shared-boundary tracing
  // (neighbour contours coincide by construction).
  function gapPass(force = false) {
    if (cfg.flatMode || cfg.sharedBoundary) return 0;
    const patches = coverageGapPatches(shapes, origRgba, W, H, rendered, {
      errThreshold: 250,
      gradients: cfg.gradients !== false,
      eps: modeEps(),
    });
    let accepted = 0;
    const cap = force ? 6000 : 3000;
    let tried = 0;
    for (const { shape } of patches) {
      if (tried >= cap) break;
      if (!force && over()) break;
      tried++;
      const ev = trialEdit([], shape, shapes.length);
      if (ev && ev.deltaLoss < -0.5) {
        const bytes = shapeBytes(shape, dec);
        commit(ev, () => { shapes.push(shape); entries.push(ev.candEntry); bytesArr.push(bytes); });
        accepted++; stats.gaps++; stats.injected++;
      }
    }
    return accepted;
  }

  // --- Operator: glint repair (catchlights, specular micro-blobs) -------
  // A 2-4px catchlight in an eye (or a specular dot on lips/jewellery)
  // is absorbed by segmentation into the iris, and asymmetric loss of
  // ONE eye's glint reads as a defect to any viewer. featurePass owns
  // this job but is routinely starved by the time budget on large
  // images, so this compact sweep runs forced after the loop (like
  // gapPass): high-prominence compact blobs of either polarity,
  // ellipse prims on the very top layer, strict caps.
  function glintPass() {
    // Photo mode only: in flat mode the palette diversity reserve and
    // counter-preserving despeckle already keep saturated details at
    // draft level (measured: flat stamps only taxed clean logos).
    if (cfg.flatMode) return 0;
    const errOf = new Float32Array(N);
    const lumErr = new Float32Array(N);
    const origLum = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      const p = i * 4;
      if (origRgba[p + 3] < 128) continue;
      const ol = 0.299 * origRgba[p] + 0.587 * origRgba[p + 1] + 0.114 * origRgba[p + 2];
      const rl = 0.299 * rendered[p] + 0.587 * rendered[p + 1] + 0.114 * rendered[p + 2];
      origLum[i] = ol;
      lumErr[i] = ol - rl;
      errOf[i] = Math.abs(origRgba[p] - rendered[p]) + Math.abs(origRgba[p + 1] - rendered[p + 1]) + Math.abs(origRgba[p + 2] - rendered[p + 2]);
    }
    const errMin = 120;
    const accCap = 48;
    const seeds = [];
    for (let y = 1; y < H - 1; y++) {
      for (let x = 1; x < W - 1; x++) {
        const i = y * W + x;
        const ae = Math.abs(lumErr[i]);
        if (ae < 35 || errOf[i] < errMin) continue;
        let isMax = true;
        for (let dy = -1; dy <= 1 && isMax; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if ((dx || dy) && Math.abs(lumErr[(y + dy) * W + x + dx]) > ae) { isMax = false; break; }
          }
        }
        if (isMax) seeds.push(i);
      }
    }
    if (!seeds.length) return 0;
    // Tile round-robin ordering: texture fields (blouse dots) produce
    // thousands of high-|lumErr| seeds that would crowd out an eye
    // glint whose rendered iris is already light (smaller |lumErr|).
    // Every 40px tile's best seeds trial first, round by round.
    const buckets = new Map();
    for (const seed of seeds) {
      const key = (((seed % W) / 40) | 0) + ',' + (((seed / W) | 0) / 40 | 0);
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(seed);
    }
    for (const arr of buckets.values()) arr.sort((a, b) => Math.abs(lumErr[b]) - Math.abs(lumErr[a]));
    const orderedSeeds = [];
    const bucketList = [...buckets.values()];
    let progressed = true;
    while (progressed) {
      progressed = false;
      const round = [];
      for (const arr of bucketList) {
        if (arr.length) { round.push(arr.shift()); progressed = true; }
      }
      round.sort((a, b) => Math.abs(lumErr[b]) - Math.abs(lumErr[a]));
      orderedSeeds.push(...round);
    }
    const claimed = new Uint8Array(N);
    const tmpLab = [0, 0, 0];
    let accepted = 0, tried = 0;
    for (const seed of orderedSeeds) {
      if (tried >= 400 || accepted >= accCap) break;
      if (claimed[seed]) continue;
      const sx = seed % W, sy = (seed / W) | 0;
      const sp = seed * 4;
      const seedLab = [0, 0, 0];
      rgbToOklab(origRgba[sp], origRgba[sp + 1], origRgba[sp + 2], seedLab);
      // Grow the compact blob (Lab-similar, hard error, small box).
      const blob = [];
      const queue = [seed];
      claimed[seed] = 1;
      let qh = 0;
      while (qh < queue.length && blob.length < 80) {
        const cur = queue[qh++];
        blob.push(cur);
        const cx = cur % W, cy = (cur / W) | 0;
        const tryNb = (nx, ny) => {
          if (nx < 0 || ny < 0 || nx >= W || ny >= H) return;
          if (Math.abs(nx - sx) > 6 || Math.abs(ny - sy) > 6) return;
          const nb = ny * W + nx;
          if (claimed[nb] || errOf[nb] <= 25) return;
          const p = nb * 4;
          if (origRgba[p + 3] < 128) return;
          rgbToOklab(origRgba[p], origRgba[p + 1], origRgba[p + 2], tmpLab);
          const dL = tmpLab[0] - seedLab[0], dA = tmpLab[1] - seedLab[1], dB = tmpLab[2] - seedLab[2];
          if (dL * dL + dA * dA + dB * dB > 110) return;
          claimed[nb] = 1;
          queue.push(nb);
        };
        tryNb(cx + 1, cy); tryNb(cx - 1, cy); tryNb(cx, cy + 1); tryNb(cx, cy - 1);
      }
      if (blob.length < 2) continue;
      // Core = worst-error part (the glint itself, not its fringe).
      const coreThresh = Math.max(60, errOf[seed] * 0.5);
      let coreN = 0, cx0 = W, cy0 = H, cx1 = -1, cy1 = -1, csr = 0, csg = 0, csb = 0;
      for (const px of blob) {
        if (errOf[px] < coreThresh) continue;
        const x = px % W, y = (px / W) | 0;
        if (x < cx0) cx0 = x; if (x > cx1) cx1 = x;
        if (y < cy0) cy0 = y; if (y > cy1) cy1 = y;
        const p = px * 4;
        csr += origRgba[p]; csg += origRgba[p + 1]; csb += origRgba[p + 2];
        coreN++;
      }
      if (coreN < 1) continue;
      const bw = cx1 - cx0 + 1, bh = cy1 - cy0 + 1;
      if (bw > 8 || bh > 8) continue;
      const rx = Math.min(3.2, Math.max(1.0, bw / 2 + 0.4));
      const ry = Math.min(3.2, Math.max(1.0, bh / 2 + 0.4));
      if (Math.PI * rx * ry > 30) continue;
      // Prominence in the ORIGINAL vs ring at radius 3-4, same polarity
      // as the luminance error: a true glint stands out from its own
      // surround; a boundary offset does not.
      let ringSum = 0, ringSq = 0, ringN = 0;
      for (const [dx, dy] of [[3, 0], [-3, 0], [0, 3], [0, -3], [4, 0], [-4, 0], [0, 4], [0, -4], [3, 3], [-3, 3], [3, -3], [-3, -3]]) {
        const nx = sx + dx, ny = sy + dy;
        if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
        const lv = origLum[ny * W + nx];
        ringSum += lv; ringSq += lv * lv; ringN++;
      }
      if (!ringN) continue;
      const ringMean = ringSum / ringN;
      const prom = origLum[seed] - ringMean;
      if (Math.sign(prom) !== Math.sign(lumErr[seed]) || Math.abs(prom) < 30) continue;
      // Dark stamps additionally need a uniform ring and strong
      // prominence: dark strands in hair have mixed rings and read as
      // dirt specks when stamped. (Bright catchlights are exempt —
      // their ring legitimately mixes iris and sclera.)
      if (prom < 0) {
        if (prom > -55) continue;
        const ringStd = Math.sqrt(Math.max(0, ringSq / ringN - ringMean * ringMean));
        if (ringStd > 12) continue;
      }
      tried++;
      // Two variants: core-mean ellipse, and a tight seed-colour ellipse.
      // On a light rendered iris (washed-out eye), a core-mean disc
      // covering surrounding iris pixels can lose SSE overall and be
      // rejected — the tight seed-colour dot still wins.
      const coreCol = [Math.round(csr / coreN), Math.round(csg / coreN), Math.round(csb / coreN)];
      const seedCol = [origRgba[sp], origRgba[sp + 1], origRgba[sp + 2]];
      const variants = [
        { rx: Math.max(0.9, bw / 2), ry: Math.max(0.9, bh / 2), col: seedCol },
        { rx, ry, col: coreCol },
      ];
      for (const v of variants) {
        const cand = {
          prim: { type: 'ellipse', cx: (cx0 + cx1 + 1) / 2, cy: (cy0 + cy1 + 1) / 2, rx: v.rx, ry: v.ry },
          fill: { kind: 'solid', color: v.col.slice() },
          contours: [], opacity: 1,
        };
        const ev = trialEdit([], cand, shapes.length);
        const areaE = Math.PI * v.rx * v.ry;
        const tinyOk = areaE <= 30 && ev && ev.deltaSSE < -lambda * 12;
        // Catchlight salience: a compact blob with high prominence in
        // the ORIGINAL (bright dot on dark iris) is accepted even at
        // near-neutral SSE — e.g. a dim pinkish glint on a light
        // rendered iris, where stamp-vs-surround SSE cancels but the
        // human eye reads the asymmetry instantly.
        const glintOk = prom >= 55 && areaE <= 20 && ev && ev.deltaSSE < Math.min(20000, lambda * 30);
        if (ev && (ev.deltaLoss < -0.5 || tinyOk || glintOk)) {
          const bytes = shapeBytes(cand, dec);
          commit(ev, () => { shapes.push(cand); entries.push(ev.candEntry); bytesArr.push(bytes); });
          accepted++; stats.glints++; stats.injected++;
          break;
        }
      }
    }
    return accepted;
  }

  function modeEps() {
    return cfg.simplifyEpsPhoto ?? cfg.simplifyEps ?? 1.35;
  }

  // --- Stochastic annealing burst (UCB1 bandit over mutation operators) --
  // Ported from the original single-file optimizer: random perturbations
  // accepted with a cooling temperature schedule escape local minima
  // that greedy coordinate descent cannot (moving one vertex often must
  // worsen loss briefly before neighbours follow). A UCB1 bandit learns
  // which of the six operators gains per pull on THIS image and focuses
  // the budget there. The best-seen state by loss is snapshotted and
  // restored if annealing ends worse, so the burst can never regress
  // the deterministic result.
  function annealPass() {
    const bandit = { pulls: [0, 0, 0, 0, 0, 0], rewards: [0, 0, 0, 0, 0, 0] };
    const tStart = performance.now();
    const dur = Math.max(1, deadline - tStart);
    let temp = 95;
    let annealAccepted = 0;

    const snapshot = () => ({
      shapes: shapes.map(cloneShape),
      rendered: new Uint8ClampedArray(rendered),
      totalSSE, totalBytes,
      loss: totalSSE + lambda * totalBytes,
    });
    let best = snapshot();
    let lastSnapT = tStart;

    const clampH = (s) => {
      if (s.t !== 'C') return;
      const ch = Math.max(1, Math.hypot(s.x - s.x0, s.y - s.y0)), ml = ch * 0.72;
      const d1 = Math.hypot(s.cx1 - s.x0, s.cy1 - s.y0);
      if (d1 > ml) { const k = ml / d1; s.cx1 = s.x0 + (s.cx1 - s.x0) * k; s.cy1 = s.y0 + (s.cy1 - s.y0) * k; }
      const d2 = Math.hypot(s.cx2 - s.x, s.cy2 - s.y);
      if (d2 > ml) { const k = ml / d2; s.cx2 = s.x + (s.cx2 - s.x) * k; s.cy2 = s.y + (s.cy2 - s.y) * k; }
    };

    const annealAccept = (dLoss) =>
      dLoss < -0.5 || (temp > 0 && dLoss < 400 && Math.random() < Math.exp(-dLoss / temp));

    const tryEdit = (ev, applyFn) => {
      if (!ev) return 0;
      if (!annealAccept(ev.deltaLoss)) return 0;
      const gain = Math.max(0, -ev.deltaLoss);
      commit(ev, applyFn);
      annealAccepted++;
      return gain;
    };

    const replaceWith = (idx, cand) => {
      const ev = trialEdit([idx], cand, idx);
      return tryEdit(ev, () => {
        shapes[idx] = cand; entries[idx] = ev.candEntry; bytesArr[idx] = shapeBytes(cand, dec);
      });
    };

    const pickShapeIdx = () => {
      if (Math.random() < 0.65 && shapes.length > 4) {
        let bestI = (Math.random() * shapes.length) | 0, bestE = -1;
        for (let k = 0; k < 5; k++) {
          const idx = (Math.random() * shapes.length) | 0;
          const bb = entries[idx].bbox;
          if ((bb.x1 - bb.x0) * (bb.y1 - bb.y0) > N * 0.25) continue;
          const clip = makeClip(bb, null);
          if (!clip.w || !clip.h) continue;
          const e = cropSSE(origRgba, W, cropFromRendered(clip), clip) / Math.max(16, clip.w * clip.h);
          if (e > bestE) { bestE = e; bestI = idx; }
        }
        return bestI;
      }
      return (Math.random() * shapes.length) | 0;
    };

    const isBgRect = (s) => s.prim && s.prim.type === 'rect' && s.prim.w >= W && s.prim.h >= H;

    // Single-shape closed-form colour refit (visible-pixel mean).
    const refitCandidate = (idx) => {
      const shape = shapes[idx];
      if (shape.fill.kind !== 'solid') return null;
      const bb = entries[idx].bbox;
      if ((bb.x1 - bb.x0) * (bb.y1 - bb.y0) > N * 0.2) return null;
      const clip = makeClip(bb, null);
      if (!clip.w || !clip.h) return null;
      const cov = renderCrop([entries[idx]], clip);
      const after = renderCrop(entries.slice(idx + 1).filter(e => bboxIntersects(e.bbox, clip)), clip);
      let sr = 0, sg = 0, sb = 0, cnt = 0;
      for (let row = 0; row < clip.h; row++) {
        const y = clip.y + row;
        for (let x = 0; x < clip.w; x++) {
          const ci = (row * clip.w + x) * 4;
          if (cov[ci + 3] < 128 || after[ci + 3] >= 128) continue;
          const p = (y * W + (clip.x + x)) * 4;
          if (origRgba[p + 3] < 128) continue;
          sr += origRgba[p]; sg += origRgba[p + 1]; sb += origRgba[p + 2]; cnt++;
        }
      }
      if (cnt < 3) return null;
      const nc = [Math.round(sr / cnt), Math.round(sg / cnt), Math.round(sb / cnt)];
      const oc = shape.fill.color;
      if (nc[0] === oc[0] && nc[1] === oc[1] && nc[2] === oc[2]) return null;
      const cand = cloneShape(shape);
      cand.fill = { kind: 'solid', color: nc };
      return cand;
    };

    const labCache = new Map();
    const labAt = (i) => {
      let l = labCache.get(i);
      if (!l) { const p = i * 4; l = rgbToOklab(origRgba[p], origRgba[p + 1], origRgba[p + 2], [0, 0, 0]); labCache.set(i, l); }
      return l;
    };

    const selectOp = () => {
      const total = bandit.pulls.reduce((a, b) => a + b, 0) + 1;
      let bestOp = 0, bestScore = -Infinity;
      for (let op = 0; op < 6; op++) {
        const n = bandit.pulls[op];
        if (n === 0) return op;
        const ucb = bandit.rewards[op] / n + 1.15 * Math.sqrt(Math.log(total) / n);
        if (ucb > bestScore) { bestScore = ucb; bestOp = op; }
      }
      return bestOp;
    };

    const trySwap = (i) => {
      const j = i + 1;
      if (j >= shapes.length) return 0;
      const a = entries[i].bbox, b = entries[j].bbox;
      if (!bboxIntersects(a, b)) return 0;
      const dirty = makeClip(a, b);
      if (!dirty.w || !dirty.h) return 0;
      const list = [];
      for (let k = 0; k < shapes.length; k++) {
        const e = entries[k === i ? j : (k === j ? i : k)];
        if (bboxIntersects(e.bbox, dirty)) list.push(e);
      }
      const crop = renderCrop(list, dirty);
      const deltaSSE = cropSSE(origRgba, W, crop, dirty) - cropSSE(origRgba, W, cropFromRendered(dirty), dirty);
      if (!annealAccept(deltaSSE)) return 0;
      for (let row = 0; row < dirty.h; row++) {
        const dst = ((dirty.y + row) * W + dirty.x) * 4;
        rendered.set(crop.subarray(row * dirty.w * 4, (row + 1) * dirty.w * 4), dst);
      }
      [shapes[i], shapes[j]] = [shapes[j], shapes[i]];
      [entries[i], entries[j]] = [entries[j], entries[i]];
      [bytesArr[i], bytesArr[j]] = [bytesArr[j], bytesArr[i]];
      totalSSE += deltaSSE;
      stats.accepted++;
      annealAccepted++;
      return Math.max(0, -deltaSSE);
    };

    while (performance.now() < deadline && shapes.length > 0) {
      const frac = clamp((performance.now() - tStart) / dur, 0, 1);
      temp = Math.max(0.8, 95 * Math.pow(1 - frac, 1.8));
      const op = selectOp();
      bandit.pulls[op]++;
      stats.annealEvals++;
      let gain = 0;

      if (op === 0) {
        // Closed-form colour solver for one picked shape.
        const idx = pickShapeIdx();
        if (!isBgRect(shapes[idx])) {
          const cand = refitCandidate(idx);
          if (cand) { gain = replaceWith(idx, cand); if (gain > 0) stats.colorRefits++; }
        }
      } else if (op === 1) {
        // Random coordinate / handle / primitive perturbation.
        const idx = pickShapeIdx(), mut = cloneShape(shapes[idx]);
        const st = 0.25 + Math.random() * 1.4;
        if (mut.prim) {
          const pr = mut.prim, k = Math.random();
          if (pr.type === 'circle') { if (k < 0.5) { pr.cx += (Math.random() * 2 - 1) * st; pr.cy += (Math.random() * 2 - 1) * st; } else pr.r = Math.max(1.5, pr.r + (Math.random() * 2 - 1) * st); }
          else if (pr.type === 'ellipse') { if (k < 0.4) { pr.cx += (Math.random() * 2 - 1) * st; pr.cy += (Math.random() * 2 - 1) * st; } else if (k < 0.7) pr.rx = Math.max(1.5, pr.rx + (Math.random() * 2 - 1) * st); else pr.ry = Math.max(1.5, pr.ry + (Math.random() * 2 - 1) * st); }
          else { if (k < 0.22) pr.x += (Math.random() * 2 - 1) * st; else if (k < 0.44) pr.y += (Math.random() * 2 - 1) * st; else if (k < 0.66) pr.w = Math.max(1, pr.w + (Math.random() * 2 - 1) * st); else if (k < 0.88) pr.h = Math.max(1, pr.h + (Math.random() * 2 - 1) * st); else pr.rx = clamp((pr.rx || 0) + (Math.random() * 2 - 1) * st, 0, Math.min(pr.w, pr.h) * 0.48); }
          gain = replaceWith(idx, mut);
        } else if (mut.contours.length) {
          const segs = mut.contours[(Math.random() * mut.contours.length) | 0];
          if (segs && segs.length) {
            const closed = !(mut.strokeWidth > 0);
            const si = (Math.random() * segs.length) | 0, s = segs[si];
            const dx = (Math.random() * 2 - 1) * st, dy = (Math.random() * 2 - 1) * st;
            if (s.t === 'C' && Math.random() < 0.5) {
              if (Math.random() < 0.5) { s.cx1 = clamp(s.cx1 + dx, 0, W); s.cy1 = clamp(s.cy1 + dy, 0, H); }
              else { s.cx2 = clamp(s.cx2 + dx, 0, W); s.cy2 = clamp(s.cy2 + dy, 0, H); }
              clampH(s);
            } else {
              s.x = clamp(s.x + dx, 0, W); s.y = clamp(s.y + dy, 0, H);
              if (s.t === 'C') { s.cx2 += dx * 0.5; s.cy2 += dy * 0.5; clampH(s); }
              const nx = segs[(si + 1) % segs.length];
              if ((closed || si + 1 < segs.length) && nx.t === 'C') { nx.cx1 += dx * 0.5; nx.cy1 += dy * 0.5; clampH(nx); }
              for (let m = 0; m < segs.length; m++) { const n = segs[(m + 1) % segs.length]; if (closed || m < segs.length - 1) { n.x0 = segs[m].x; n.y0 = segs[m].y; } }
            }
            gain = replaceWith(idx, mut);
          }
        }
      } else if (op === 2) {
        // Curve simplification: merge a segment pair or flatten a cubic.
        const idx = (Math.random() * shapes.length) | 0, mut = cloneShape(shapes[idx]);
        if (!mut.prim && mut.contours.length) {
          const segs = mut.contours[(Math.random() * mut.contours.length) | 0], closed = !(mut.strokeWidth > 0);
          if (segs.length > (closed ? 3 : 2) && Math.random() < 0.72) {
            const si = (Math.random() * (closed ? segs.length : segs.length - 1)) | 0;
            const s1 = segs[si], s2 = segs[(si + 1) % segs.length];
            const mg = (s1.t === 'L' && s2.t === 'L')
              ? { t: 'L', x0: s1.x0, y0: s1.y0, x: s2.x, y: s2.y }
              : { t: 'C', x0: s1.x0, y0: s1.y0, cx1: s1.t === 'C' ? s1.cx1 : s1.x0 * 0.67 + s2.x * 0.33, cy1: s1.t === 'C' ? s1.cy1 : s1.y0 * 0.67 + s2.y * 0.33, cx2: s2.t === 'C' ? s2.cx2 : s1.x0 * 0.33 + s2.x * 0.67, cy2: s2.t === 'C' ? s2.cy2 : s1.y0 * 0.33 + s2.y * 0.67, x: s2.x, y: s2.y };
            clampH(mg);
            if (si + 1 < segs.length) segs.splice(si, 2, mg); else { segs[si] = mg; segs.shift(); }
            for (let m = 0; m < segs.length; m++) { const n = segs[(m + 1) % segs.length]; if (closed || m < segs.length - 1) { n.x0 = segs[m].x; n.y0 = segs[m].y; } }
            gain = replaceWith(idx, mut);
            if (gain > 0) stats.simplified++;
          } else {
            const ci = [];
            segs.forEach((s, k) => { if (s.t === 'C') ci.push(k); });
            if (ci.length) {
              const k = ci[(Math.random() * ci.length) | 0], s = segs[k];
              segs[k] = { t: 'L', x0: s.x0, y0: s.y0, x: s.x, y: s.y };
              gain = replaceWith(idx, mut);
              if (gain > 0) stats.simplified++;
            }
          }
        }
      } else if (op === 3 && shapes.length < (cfg.maxShapes ?? Infinity)) {
        // Residual patch injection: best-of-12 random blocks -> max
        // error pixel -> Lab-tolerant seed-grow -> trial insert.
        let bx = 0, by = 0, be = -1;
        for (let k = 0; k < 12; k++) {
          const rx = (Math.random() * Math.max(1, W - 16)) | 0, ry = (Math.random() * Math.max(1, H - 16)) | 0;
          let e = 0;
          for (let dy = 0; dy < 16; dy += 2) for (let dx = 0; dx < 16; dx += 2) {
            const p = ((ry + dy) * W + rx + dx) * 4;
            e += (origRgba[p] - rendered[p]) ** 2 + (origRgba[p + 1] - rendered[p + 1]) ** 2 + (origRgba[p + 2] - rendered[p + 2]) ** 2;
          }
          if (e > be) { be = e; bx = rx; by = ry; }
        }
        if (be > 3200) {
          let px = bx + 8, py = by + 8, pm = -1;
          for (let dy = 0; dy < 16; dy++) for (let dx = 0; dx < 16; dx++) {
            const p = ((by + dy) * W + bx + dx) * 4;
            const e = (origRgba[p] - rendered[p]) ** 2 + (origRgba[p + 1] - rendered[p + 1]) ** 2 + (origRgba[p + 2] - rendered[p + 2]) ** 2;
            if (e > pm) { pm = e; px = bx + dx; py = by + dy; }
          }
          const seed = py * W + px;
          if (origRgba[seed * 4 + 3] >= 96) {
            const tol = 14;
            const vis = new Set([seed]), pxs = [seed], q = [seed];
            let sL = 0, sA = 0, sB = 0;
            const sl0 = labAt(seed); sL = sl0[0]; sA = sl0[1]; sB = sl0[2];
            let qh = 0;
            while (qh < q.length && pxs.length < 2200) {
              const cur = q[qh++], cx = cur % W, cy = (cur / W) | 0, c = pxs.length;
              const mL = sL / c, mA = sA / c, mB = sB / c;
              const cl = labAt(cur);
              for (const nb of [cx > 0 ? cur - 1 : -1, cx < W - 1 ? cur + 1 : -1, cy > 0 ? cur - W : -1, cy < H - 1 ? cur + W : -1]) {
                if (nb < 0 || vis.has(nb)) continue;
                if (origRgba[nb * 4 + 3] < 96) continue;
                const nl = labAt(nb);
                const stepDE = Math.hypot(nl[0] - cl[0], nl[1] - cl[1], nl[2] - cl[2]);
                const meanDE = Math.hypot(nl[0] - mL, nl[1] - mA, nl[2] - mB);
                if (stepDE <= tol * 1.1 && meanDE <= tol) { vis.add(nb); pxs.push(nb); sL += nl[0]; sA += nl[1]; sB += nl[2]; q.push(nb); }
              }
            }
            if (pxs.length >= 1) {
              const fill = fitRegionFill(pxs, origRgba, W, { gradients: cfg.gradients });
              const eps = modeEps();
              const contours = [];
              for (const lp of traceComponentLoops(pxs, W, H)) {
                const segs = contourToSegments(lp, true, { epsilon: eps, bezierTol: eps * 1.7, dilate: 0.7, smoothWindow: 5, smoothPasses: 3, cornerAngleDeg: 62, cornerWindow: 12 });
                if (segs.length >= 2) contours.push(segs);
              }
              if (contours.length) {
                const cand = { prim: null, fill, contours, opacity: 1, strokeWidth: 0 };
                let ev = trialEdit([], cand, shapes.length);
                if (pxs.length < 5 && ev && ev.deltaLoss >= -30000) ev = null; // tiny patches must earn their path
                gain = tryEdit(ev, () => {
                  shapes.push(cand); entries.push(ev.candEntry); bytesArr.push(shapeBytes(cand, dec));
                });
                if (gain > 0) stats.injected++;
              }
            }
          }
        }
      } else if (op === 4 && shapes.length > 3) {
        // Prune a random shape, or merge two disjoint similar solids.
        if (Math.random() < 0.55) {
          const idx = (Math.random() * shapes.length) | 0;
          if (!isBgRect(shapes[idx])) {
            const ev = trialEdit([idx], null, -1);
            gain = tryEdit(ev, () => { shapes.splice(idx, 1); entries.splice(idx, 1); bytesArr.splice(idx, 1); });
            if (gain > 0) stats.pruned++;
          }
        } else {
          const i = (Math.random() * shapes.length) | 0, j = (Math.random() * shapes.length) | 0;
          if (i !== j) {
            const a = shapes[i], b = shapes[j];
            if (!a.prim && !b.prim && a.fill.kind === 'solid' && b.fill.kind === 'solid' && !bboxIntersects(entries[i].bbox, entries[j].bbox)) {
              const cd = (a.fill.color[0] - b.fill.color[0]) ** 2 + (a.fill.color[1] - b.fill.color[1]) ** 2 + (a.fill.color[2] - b.fill.color[2]) ** 2;
              if (cd < 550) {
                const lo = Math.min(i, j), hi = Math.max(i, j);
                const comp = {
                  prim: null,
                  fill: { kind: 'solid', color: a.fill.color.map((v, c) => Math.round((v + b.fill.color[c]) / 2)) },
                  contours: [...a.contours, ...b.contours], opacity: 1, strokeWidth: 0,
                };
                const ev = trialEdit([lo, hi], comp, lo);
                gain = tryEdit(ev, () => {
                  shapes.splice(hi, 1); shapes.splice(lo, 1, comp);
                  entries.splice(hi, 1); entries.splice(lo, 1, ev.candEntry);
                  bytesArr.splice(hi, 1); bytesArr.splice(lo, 1, shapeBytes(comp, dec));
                });
                if (gain > 0) stats.merged++;
              }
            }
          }
        }
      } else if (op === 5 && shapes.length > 2) {
        // Gradient tuning, or adjacent z-order swap.
        const idx = pickShapeIdx(), sh = shapes[idx];
        if (sh.fill.kind !== 'solid') {
          const mut = cloneShape(sh), g = mut.fill;
          if (g.kind === 'linear' && Math.random() < 0.45) {
            if (Math.random() < 0.5) { g.x1 += (Math.random() * 2 - 1) * 4; g.y1 += (Math.random() * 2 - 1) * 4; }
            else { g.x2 += (Math.random() * 2 - 1) * 4; g.y2 += (Math.random() * 2 - 1) * 4; }
          } else if (g.kind === 'radial' && Math.random() < 0.35) {
            if (Math.random() < 0.5) { g.cx += (Math.random() * 2 - 1) * 4; g.cy += (Math.random() * 2 - 1) * 4; }
            else g.r = Math.max(1, g.r + (Math.random() * 2 - 1) * 4);
          } else if (g.stops && g.stops.length) {
            const st = g.stops[(Math.random() * g.stops.length) | 0], ch = (Math.random() * 3) | 0;
            st.c[ch] = clamp(st.c[ch] + Math.round((Math.random() * 2 - 1) * 10), 0, 255);
          }
          gain = replaceWith(idx, mut);
          if (gain > 0) stats.gradientMoves++;
        } else {
          gain = trySwap(idx);
          if (gain > 0) stats.zSwaps++;
        }
      }

      if (gain > 0) bandit.rewards[op] += Math.log1p(gain);
      const loss = totalSSE + lambda * totalBytes;
      if (loss < best.loss) {
        const now = performance.now();
        if (now - lastSnapT > 250) { best = snapshot(); lastSnapT = now; }
      }
    }

    stats.annealAccepted = annealAccepted;
    const curLoss = totalSSE + lambda * totalBytes;
    if (curLoss > best.loss) {
      shapes = best.shapes;
      rendered = best.rendered;
      totalSSE = best.totalSSE;
      totalBytes = best.totalBytes;
      entries = shapes.map(buildEntry);
      bytesArr = shapes.map(s => shapeBytes(s, dec));
      // Restored state may differ from the coverage buffer's history.
      const cov = renderCrop(entries.filter(e => !isCanvasBgShape(e.shape, W, H)), { x: 0, y: 0, w: W, h: H });
      for (let i = 0; i < N; i++) coverage[i] = cov[i * 4 + 3];
    }
    return annealAccepted;
  }

  // --- Main loop ------------------------------------------------------------
  const steps = [1.5, 0.75, 0.375];
  let cycle = 0;
  let geomChanged = true;
  // Stochastic annealing is opt-in (cfg.anneal === true): with the
  // software rasterizer its trials are slower per second than the
  // deterministic passes, so measured end-to-end it only wins on some
  // scenes (TO +0.4dB, portraits slightly worse at equal budget). The
  // original tool's edge was Canvas2D trial speed + minutes of budget
  // + worker parallelism, which this engine does not reproduce.
  // When enabled, greedy passes take the first portion and the anneal
  // burst gets the rest; snapshot-restore guarantees no regression
  // vs the greedy-only result within that split.
  const useAnneal = cfg.anneal === true;
  if (useAnneal) deadline = t0ms + budgetMs * 0.55;
  while (!over()) {
    let accepted = 0;
    let geom = 0;
    try { cfg.onProgress?.(`Artist refinement · pass ${cycle + 1}`); } catch { /* cosmetic */ }
    // Reallocation first: free shape budget from low-value texture
    // fragments, then spend it on high-error details (faces, gun parts).
    if (!over()) geom += economyPass();
    // Tile detail first (block-by-block local refinement), then global
    // residual; micro features run mid-cycle (below strand hunt) so
    // their time slice cannot be truncated by passes ahead of them.
    if (!over()) geom += tileDetailPass();
    if (!over()) geom += residualPass();
    if (!over()) geom += stipplePass();
    if (!over()) geom += strandPass();
    if (!over()) geom += featurePass();
    if (!over() && (cycle === 0 || geomChanged)) accepted += colorRefitPass();
    let simplified = 0;
    if (!over()) simplified = simplifyPass();
    accepted += simplified;
    if (!over()) geom += prunePass();
    if (!over()) geom += mergePass();
    if (!over()) geom += residualPass();
    if (!over()) geom += tileDetailPass();
    // Gradient/z-order/coordinate only move things when the loss improves.
    if (!over()) geom += gradientPass();
    if (!over()) geom += zOrderPass();
    if (!over()) geom += coordinatePass(steps[Math.min(cycle, steps.length - 1)], cycle > 0);
    accepted += geom;
    geomChanged = geom > 0;
    stats.passes++;
    cycle++;
    if (accepted === 0) break;
  }
  if (useAnneal) {
    deadline = realDeadline;
    if (!over()) annealPass();
  }
  // Final hole sweep (forced, still loss-gated per patch): simplification
  // and pruning in the last cycle can reopen slivers, and shipping with
  // visible dark dots on a face is worse than a few seconds over budget.
  if (!cfg.flatMode && !cfg.sharedBoundary) gapPass(true);
  // Catchlight repair last (top layer): a missing glint in one eye is a
  // glaring asymmetry; forced like the hole sweep.
  glintPass();

  stats.finalLoss = Math.round(totalSSE + lambda * totalBytes);
  stats.timeMs = Math.round(budgetMs - Math.max(0, deadline - performance.now()));
  return { shapes, rendered, stats };
}
