// Connected components, speckle cleanup and region merging (RAG).
//
// "Garbage" in the old output came from hundreds of 1-10px regions around
// anti-aliased edges. Here tiny components (speckles, pinholes, JPEG
// ringing islands) are absorbed into their dominant neighbour before any
// contour is traced, and genuine regions can be merged greedily using the
// region adjacency graph. Merging is guarded: two regions only merge when
// their union is still well explained by one solid color OR by one
// directional gradient (computed from sufficient statistics), which stops
// the classic failure where a smooth gradient chains into one blob.
import { rgbToOklab, distSqLab, buildOklabBuffer } from './color.js';
import { fitRegionFill } from './fill.js';

/** 8-connected components per label (foreground convention: glyph corners
 *  that only touch diagonally still belong to the same letter). */
export function connectedComponents(labels, W, H) {
  const N = W * H;
  const compOf = new Int32Array(N).fill(-1);
  const comps = [];
  const stack = [];
  for (let start = 0; start < N; start++) {
    if (labels[start] < 0 || compOf[start] !== -1) continue;
    const lab = labels[start];
    const id = comps.length;
    const pixels = [];
    let x0 = W, y0 = H, x1 = -1, y1 = -1;
    stack.length = 0;
    stack.push(start);
    compOf[start] = id;
    while (stack.length) {
      const idx = stack.pop();
      pixels.push(idx);
      const x = idx % W, y = (idx / W) | 0;
      if (x < x0) x0 = x; if (x > x1) x1 = x;
      if (y < y0) y0 = y; if (y > y1) y1 = y;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy; if (yy < 0 || yy >= H) continue;
        for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dy) continue;
          const xx = x + dx; if (xx < 0 || xx >= W) continue;
          const nb = yy * W + xx;
          if (compOf[nb] === -1 && labels[nb] === lab) { compOf[nb] = id; stack.push(nb); }
        }
      }
    }
    comps.push({ id, label: lab, pixels, area: pixels.length, bbox: { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 } });
  }
  return { compOf, comps };
}

const NEIGHBORS8 = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];

/**
 * Absorb every component smaller than minArea into its dominant neighbour.
 * Runs a few passes because absorbing can only grow neighbours. Operates
 * on a copy and returns new labels.
 */
export function cleanupLabels(labelsIn, W, H, minArea) {
  const labels = Int32Array.from(labelsIn);
  if (minArea <= 1) return labels;
  for (let pass = 0; pass < 3; pass++) {
    const { compOf, comps } = connectedComponents(labels, W, H);
    const tiny = comps.filter(c => c.area < minArea).sort((a, b) => a.area - b.area);
    if (!tiny.length) break;
    let changed = false;
    for (const comp of tiny) {
      if (labels[comp.pixels[0]] !== comp.label) continue; // already absorbed
      const contact = new Map();
      const nbComps = new Set();
      for (const idx of comp.pixels) {
        const x = idx % W, y = (idx / W) | 0;
        for (const [dx, dy] of NEIGHBORS8) {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
          const nIdx = ny * W + nx;
          const nl = labels[nIdx];
          if (nl !== comp.label) {
            contact.set(nl, (contact.get(nl) || 0) + 1);
            if (compOf[nIdx] >= 0) nbComps.add(compOf[nIdx]);
          }
        }
      }
      // Enclosed counter (hole inside a glyph-like component, e.g. the
      // bowl of a B): absorbing it fills the hole and destroys the
      // letterform. Preserve when the single enclosing component is
      // comparably small; specks inside vast regions still absorb.
      if (contact.size === 1 && nbComps.size === 1) {
        const ncid = [...nbComps][0];
        const nArea = comps[ncid] ? comps[ncid].area : Infinity;
        if (nArea <= comp.area * 24) continue;
      }
      let bestLab = comp.label, bestN = -1;
      for (const [lab, n] of contact) { if (n > bestN) { bestN = n; bestLab = lab; } }
      if (bestLab === comp.label) continue;
      for (const idx of comp.pixels) labels[idx] = bestLab;
      changed = true;
    }
    if (!changed) break;
  }
  return labels;
}

/**
 * Absorb tiny components into an adjacent label only when that label's
 * color actually explains the component's pixels (resulting RMSE below
 * maxRmse). Contact-majority absorption (cleanupLabels) erases exactly
 * the pixels dense-edge art cannot spare: anti-alias fringe strips and
 * 1-3px ink detail sit in components <10px covering ~30% of pixels on
 * busy illustrations (measured: 35.8dB -> 16.4dB label-map PSNR), while
 * colour-gated absorption keeps them (35.0dB) and still removes the
 * near-duplicate-colour noise flips that dominate flat areas.
 * `palette` maps label -> [r,g,b]. Returns new labels.
 */
export function absorbTinyByColor(labelsIn, rgba, W, H, palette, { minArea = 12, maxRmse = 9, speckArea = 0, speckRmse = 0 } = {}) {
  const labels = Int32Array.from(labelsIn);
  if (minArea <= 1) return labels;
  for (let pass = 0; pass < 4; pass++) {
    const { comps } = connectedComponents(labels, W, H);
    const tiny = comps.filter(c => c.area < minArea);
    if (!tiny.length) break;
    let changed = false;
    for (const comp of tiny) {
      if (labels[comp.pixels[0]] !== comp.label) continue; // already absorbed
      const adj = new Set();
      for (const idx of comp.pixels) {
        const x = idx % W, y = (idx / W) | 0;
        for (const [dx, dy] of NEIGHBORS8) {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
          const nl = labels[ny * W + nx];
          if (nl !== comp.label && nl >= 0) adj.add(nl);
        }
      }
      if (!adj.size) continue;
      let bestLab = -1, bestSse = Infinity;
      for (const lab of adj) {
        const c = palette[lab];
        if (!c) continue;
        let s = 0;
        for (const idx of comp.pixels) {
          const p = idx * 4;
          const dr = rgba[p] - c[0], dg = rgba[p + 1] - c[1], db = rgba[p + 2] - c[2];
          s += dr * dr + dg * dg + db * db;
        }
        if (s < bestSse) { bestSse = s; bestLab = lab; }
      }
      if (bestLab < 0) continue;
      // Second tier: 1-3px specks are never load-bearing detail, so they
      // may absorb at a looser RMSE (removes JPEG noise dots in flat
      // areas and edge micro-dots whose removal costs <1px of boundary).
      const thr = (speckArea > 0 && comp.area <= speckArea) ? speckRmse : maxRmse;
      if (Math.sqrt(bestSse / (comp.area * 3)) > thr) continue; // real detail/fringe: keep
      for (const idx of comp.pixels) labels[idx] = bestLab;
      changed = true;
    }
    if (!changed) break;
  }
  return labels;
}

/**
 * Remove isolated single-pixel label spikes using a 3x3 majority vote.
 * Conservative: a pixel only flips when at least 6 of 9 neighbours agree
 * on another label, so 1px strokes survive.
 */
export function majoritySmooth(labelsIn, W, H) {
  const labels = Int32Array.from(labelsIn);
  const out = Int32Array.from(labelsIn);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const idx = y * W + x;
      const counts = new Map();
      let own = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy; if (yy < 0 || yy >= H) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx; if (xx < 0 || xx >= W) continue;
          const l = labels[yy * W + xx];
          counts.set(l, (counts.get(l) || 0) + 1);
          if (l === labels[idx]) own++;
        }
      }
      let bestLab = labels[idx], bestN = own;
      for (const [lab, n] of counts) { if (n > bestN) { bestN = n; bestLab = lab; } }
      if (bestLab !== labels[idx] && bestN >= 6 && own <= 2) out[idx] = bestLab;
    }
  }
  return out;
}

// --- Sufficient statistics for merge guards ---------------------------------
const STAT_KEYS = ['sx', 'sy', 'sxx', 'sxy', 'syy', 'sxR', 'syR', 'sxG', 'syG', 'sxB', 'syB', 'sumR', 'sumG', 'sumB', 'sqR', 'sqG', 'sqB'];

function computeStats(pixels, rgba, W) {
  const s = { n: pixels.length };
  for (const k of STAT_KEYS) s[k] = 0;
  for (const idx of pixels) {
    const x = idx % W, y = (idx / W) | 0, p = idx * 4;
    const r = rgba[p], g = rgba[p + 1], b = rgba[p + 2];
    s.sx += x; s.sy += y; s.sxx += x * x; s.sxy += x * y; s.syy += y * y;
    s.sxR += x * r; s.syR += y * r; s.sxG += x * g; s.syG += y * g; s.sxB += x * b; s.syB += y * b;
    s.sumR += r; s.sumG += g; s.sumB += b;
    s.sqR += r * r; s.sqG += g * g; s.sqB += b * b;
  }
  return s;
}

function addStats(dst, src, sign = 1) {
  dst.n += sign * src.n;
  for (const k of STAT_KEYS) dst[k] += sign * src[k];
  return dst;
}

function combinedStats(a, b) {
  const s = { n: a.n + b.n };
  for (const k of STAT_KEYS) s[k] = a[k] + b[k];
  return s;
}

/** Solid-color MSE (summed over channels) implied by sufficient stats. */
function solidMSE(s) {
  if (s.n <= 0) return Infinity;
  const e = (sum, sq) => Math.max(0, sq - (sum * sum) / s.n);
  return (e(s.sumR, s.sqR) + e(s.sumG, s.sqG) + e(s.sumB, s.sqB)) / s.n;
}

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

/** Residual MSE if the stats' colors are fit by a 1-D linear gradient. */
function directionalMSE(s) {
  const A = [[s.sxx, s.sxy, s.sx], [s.sxy, s.syy, s.sy], [s.sx, s.sy, s.n]];
  const fR = solve3(A, [s.sxR, s.syR, s.sumR]);
  const fG = solve3(A, [s.sxG, s.syG, s.sumG]);
  const fB = solve3(A, [s.sxB, s.syB, s.sumB]);
  if (!fR || !fG || !fB) return Infinity;
  const Jxx = fR[0] ** 2 + fG[0] ** 2 + fB[0] ** 2;
  const Jyy = fR[1] ** 2 + fG[1] ** 2 + fB[1] ** 2;
  const Jxy = fR[0] * fR[1] + fG[0] * fG[1] + fB[0] * fB[1];
  const th = 0.5 * Math.atan2(2 * Jxy, Jxx - Jyy);
  const ux = Math.cos(th), uy = Math.sin(th);
  const st = ux * s.sx + uy * s.sy;
  const stt = ux * ux * s.sxx + 2 * ux * uy * s.sxy + uy * uy * s.syy;
  const sttC = stt - (st * st) / s.n;
  if (sttC <= 1e-9) return Infinity;
  let total = 0;
  const channels = [
    [s.sumR, s.sqR, ux * s.sxR + uy * s.syR],
    [s.sumG, s.sqG, ux * s.sxG + uy * s.syG],
    [s.sumB, s.sqB, ux * s.sxB + uy * s.syB],
  ];
  for (const [sum, sq, stc] of channels) {
    const sccC = sq - (sum * sum) / s.n;
    const stcC = stc - (st * sum) / s.n;
    total += Math.max(0, sccC - (stcC * stcC) / sttC);
  }
  return total / s.n;
}

function regionMeanColor(region) {
  const n = region.pixels.length;
  return [region.sumR / n, region.sumG / n, region.sumB / n];
}

/**
 * Greedy RAG merging core (operates on pre-built regions).
 * Each round builds adjacency, ranks pairs by perceptual distance, and
 * merges disjoint pairs whose union stays explainable (solid or 1-D
 * gradient). While the region count is above maxRegions, additional
 * closest disjoint pairs are merged regardless of guards, so progress
 * toward the cap is guaranteed every round.
 */
export function mergeRegions(regionOf, regions, rgba, W, H, opts = {}) {
  const maxRegions = opts.maxRegions ?? Infinity;
  const mergeDeltaE = opts.mergeDeltaE ?? 10;
  const maxSolidMSE = opts.maxSolidMSE ?? 300;
  const maxGradientMSE = opts.maxGradientMSE ?? 80;
  let aliveCount = regions.length;

  for (let round = 0; round < 80 && aliveCount > 0; round++) {
    const adj = new Map();
    const keyOf = (a, b) => (a < b ? a * 1000003 + b : b * 1000003 + a);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const idx = y * W + x, a = regionOf[idx];
        if (a < 0) continue;
        if (x + 1 < W) {
          const b = regionOf[idx + 1];
          if (b >= 0 && b !== a) {
            const k = keyOf(a, b);
            const e = adj.get(k);
            if (e) e.contact++; else adj.set(k, { a: Math.min(a, b), b: Math.max(a, b), contact: 1 });
          }
        }
        if (y + 1 < H) {
          const b = regionOf[idx + W];
          if (b >= 0 && b !== a) {
            const k = keyOf(a, b);
            const e = adj.get(k);
            if (e) e.contact++; else adj.set(k, { a: Math.min(a, b), b: Math.max(a, b), contact: 1 });
          }
        }
      }
    }
    if (!adj.size) break;
    const labCache = new Map();
    const labOfRegion = (id) => {
      let l = labCache.get(id);
      if (!l) { const c = regionMeanColor(regions[id]); l = rgbToOklab(c[0], c[1], c[2], [0, 0, 0]); labCache.set(id, l); }
      return l;
    };
    const sseOf = (r) => {
      const e = (sum, sq) => Math.max(0, sq - (sum * sum) / Math.max(1, r.n));
      return e(r.sumR, r.sqR) + e(r.sumG, r.sqG) + e(r.sumB, r.sqB);
    };
    const pairs = Array.from(adj.values())
      .map(e => {
        const A = regions[e.a], B = regions[e.b];
        // Ward merge cost: extra SSE if A and B become one solid region.
        const ward = solidMSE(combinedStats(A, B)) * (A.n + B.n) - sseOf(A) - sseOf(B);
        return { ...e, d: Math.sqrt(distSqLab(labOfRegion(e.a), labOfRegion(e.b))), ward };
      })
      .sort((p, q) => p.d - q.d);
    if (!pairs.length) break;

    const eligible = [];
    for (const pr of pairs) {
      const A = regions[pr.a], B = regions[pr.b];
      if (!A.alive || !B.alive) continue;
      let ok = false;
      if (pr.d <= mergeDeltaE) {
        const s = combinedStats(A, B);
        ok = solidMSE(s) <= maxSolidMSE || directionalMSE(s) <= maxGradientMSE;
      } else if (pr.d <= 45) {
        const s = combinedStats(A, B);
        ok = directionalMSE(s) <= maxGradientMSE;
      }
      if (ok) eligible.push(pr);
    }

    const mergedThisRound = new Set();
    let merges = 0;
    const doMerge = (pr) => {
      const A = regions[pr.a], B = regions[pr.b];
      if (!A.alive || !B.alive) return false;
      if (mergedThisRound.has(pr.a) || mergedThisRound.has(pr.b)) return false;
      const [src, dst] = A.pixels.length >= B.pixels.length ? [B, A] : [A, B];
      for (const px of src.pixels) regionOf[px] = dst.id;
      // Loop, not spread: src can be a 300k-pixel background region and
      // push(...src.pixels) overflows the argument stack.
      for (const px of src.pixels) dst.pixels.push(px);
      dst.area += src.area;
      addStats(dst, src);
      dst.bbox = {
        x: Math.min(dst.bbox.x, src.bbox.x), y: Math.min(dst.bbox.y, src.bbox.y),
        w: Math.max(dst.bbox.x + dst.bbox.w, src.bbox.x + src.bbox.w) - Math.min(dst.bbox.x, src.bbox.x),
        h: Math.max(dst.bbox.y + dst.bbox.h, src.bbox.y + src.bbox.h) - Math.min(dst.bbox.y, src.bbox.y),
      };
      src.alive = false; src.pixels = [];
      aliveCount--;
      merges++;
      mergedThisRound.add(pr.a); mergedThisRound.add(pr.b);
      return true;
    };
    for (const pr of eligible) doMerge(pr);
    if (aliveCount > maxRegions) {
      // Forced merges (only to reach the cap) go by Ward cost, not color
      // distance: merging two near-identical fragments is cheap, merging
      // two genuinely different neighbors (e.g. checkerboard squares with
      // similar means) is expensive and happens last, if at all.
      const byWard = pairs.slice().sort((a, b) => a.ward - b.ward);
      for (const pr of byWard) {
        if (aliveCount <= maxRegions) break;
        // Protect tiny regions (eyes, mouth, barrel lines, screws):
        // Ward cost makes them the cheapest merges, so an unguarded
        // forced pass absorbs exactly the features that matter most
        // visually. They may still merge via the guarded eligible pass.
        const ra = regions[pr.a], rb = regions[pr.b];
        if (ra.pixels.length < 80 || rb.pixels.length < 80) continue;
        // Hard cost cap: never force-merge genuinely different large
        // regions just to hit the count cap (that percolates the whole
        // image into one blob via bridge fragments). The cap is soft.
        if (pr.ward > (opts.maxForcedWard ?? 132000)) break;
        doMerge(pr);
      }
    }
    if (!merges) break;
  }

  const alive = regions.filter(r => r.alive && r.pixels.length);
  const remap = new Int32Array(regions.length).fill(-1);
  alive.forEach((r, idx) => { remap[r.id] = idx; r.id = idx; });
  const N = W * H;
  for (let i = 0; i < N; i++) if (regionOf[i] >= 0) regionOf[i] = remap[regionOf[i]];
  return { regionOf, regions: alive };
}

/** RAG merging starting from a label map (palette path). */
export function ragMerge(labels, rgba, W, H, opts = {}) {
  const { compOf, comps } = connectedComponents(labels, W, H);
  const regions = comps.map(c => ({
    id: c.id, label: c.label, pixels: c.pixels.slice(), area: c.area,
    bbox: { ...c.bbox },
    ...computeStats(c.pixels, rgba, W),
    alive: true,
  }));
  const regionOf = Int32Array.from(compOf);
  return mergeRegions(regionOf, regions, rgba, W, H, opts);
}

/**
 * Felzenszwalb graph segmentation on Oklab neighbor distances.
 * Regions grow along low-difference edges with an adaptive threshold
 * (internal difference + k/size), which keeps textured/photo areas in
 * coherent regions instead of shattering them into palette islands.
 * Bucket-sort (1024 buckets) keeps it O(N). Returns Int32 labels
 * (-1 = transparent/inactive).
 */
export function segmentFelzenszwalb(rgba, W, H, opts = {}) {
  const kParam = opts.k ?? 220;
  const alphaThr = opts.alphaThreshold ?? 128;
  const N = W * H;
  const lab = buildOklabBuffer(rgba, N);
  const active = new Uint8Array(N);
  for (let i = 0; i < N; i++) active[i] = rgba[i * 4 + 3] >= alphaThr ? 1 : 0;

  // Scharr gradient magnitude: boosts edge weights at sharp boundaries so
  // segmentation does not leak across strong edges (sprites, HUD, disc
  // boundaries) even where the step is only a few Lab units wide.
  const mag = new Float32Array(N);
  for (let y = 1; y < H - 1; y++) {
    for (let x = 1; x < W - 1; x++) {
      const i = y * W + x;
      if (!active[i]) continue;
      let gx2 = 0, gy2 = 0;
      for (let c = 0; c < 3; c++) {
        const tl = lab[(i - W - 1) * 3 + c], tc = lab[(i - W) * 3 + c], tr = lab[(i - W + 1) * 3 + c];
        const ml = lab[(i - 1) * 3 + c], mr = lab[(i + 1) * 3 + c];
        const bl = lab[(i + W - 1) * 3 + c], bc = lab[(i + W) * 3 + c], br = lab[(i + W + 1) * 3 + c];
        const gx = (3 * tr + 10 * mr + 3 * br - 3 * tl - 10 * ml - 3 * bl) / 16;
        const gy = (3 * bl + 10 * bc + 3 * br - 3 * tl - 10 * tc - 3 * tr) / 16;
        gx2 += gx * gx; gy2 += gy * gy;
      }
      mag[i] = Math.sqrt(gx2 + gy2);
    }
  }
  const BUCKETS = 1024, MAX_W = 160;
  const eU = new Int32Array(2 * N), eV = new Int32Array(2 * N), eW = new Float32Array(2 * N);
  const bCount = new Int32Array(BUCKETS);
  let ec = 0;
  const pushEdge = (u, v) => {
    const uo = u * 3, vo = v * 3;
    const dL = lab[uo] - lab[vo], da = lab[uo + 1] - lab[vo + 1], db = lab[uo + 2] - lab[vo + 2];
    const w = Math.sqrt(dL * dL + da * da + db * db) + 0.5 * Math.max(mag[u], mag[v]);
    eU[ec] = u; eV[ec] = v; eW[ec] = w;
    bCount[Math.min(BUCKETS - 1, ((w / MAX_W) * BUCKETS) | 0)]++;
    ec++;
  };
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      if (!active[i]) continue;
      if (x + 1 < W && active[i + 1]) pushEdge(i, i + 1);
      if (y + 1 < H && active[i + W]) pushEdge(i, i + W);
    }
  }
  const bOffset = new Int32Array(BUCKETS);
  for (let b = 1; b < BUCKETS; b++) bOffset[b] = bOffset[b - 1] + bCount[b - 1];
  const order = new Int32Array(ec);
  const cursor = bOffset.slice();
  for (let e = 0; e < ec; e++) {
    const b = Math.min(BUCKETS - 1, ((eW[e] / MAX_W) * BUCKETS) | 0);
    order[cursor[b]++] = e;
  }

  const parent = new Int32Array(N);
  const size = new Int32Array(N);
  const threshold = new Float32Array(N);
  for (let i = 0; i < N; i++) { parent[i] = i; size[i] = 1; threshold[i] = kParam; }
  const find = (x) => {
    let r = x;
    while (parent[r] !== r) r = parent[r];
    while (parent[x] !== r) { const nx = parent[x]; parent[x] = r; x = nx; }
    return r;
  };
  for (let oi = 0; oi < ec; oi++) {
    const e = order[oi];
    const u = find(eU[e]), v = find(eV[e]);
    if (u === v) continue;
    const w = eW[e];
    if (w <= threshold[u] && w <= threshold[v]) {
      if (size[u] < size[v]) {
        parent[u] = v; size[v] += size[u];
        threshold[v] = w + kParam / size[v];
      } else {
        parent[v] = u; size[u] += size[v];
        threshold[u] = w + kParam / size[u];
      }
    }
  }

  const labels = new Int32Array(N).fill(-1);
  const rootToId = new Int32Array(N).fill(-1);
  let nextId = 0;
  for (let i = 0; i < N; i++) {
    if (!active[i]) continue;
    const r = find(i);
    let id = rootToId[r];
    if (id === -1) { id = nextId++; rootToId[r] = id; }
    labels[i] = id;
  }
  return labels;
}

/**
 * Split regions whose colors cannot be explained by one fill.
 * Graph segmentation can glue a smooth gradient to a bright object
 * (sun through its halo, highlights, reflections): every neighbor step
 * is tiny, yet the union fits neither a solid nor a 1-D gradient.
 * Such regions are re-clustered in Lab space (deterministic k-means,
 * farthest-point seeding) and each cluster's connected components
 * become new regions. Textured regions whose variance is modest stay
 * intact (threshold is on the *fit* MSE, not raw variance).
 */
export function splitPoorlyFitRegions(regionOf, regions, rgba, W, H, opts = {}) {
  const mseThreshold = opts.mseThreshold ?? 500;
  const minSplitArea = opts.minArea ?? 600;
  const maxClusters = opts.maxClusters ?? 5;
  const tmp = [0, 0, 0];
  let nextId = regions.length;
  const originals = regions.slice();

  for (const region of originals) {
    if (!region.alive || region.pixels.length < minSplitArea) continue;
    const fit = fitRegionFill(region.pixels, rgba, W, H, { gradients: true });
    if ((fit.mse ?? Infinity) <= mseThreshold) continue;

    const pixels = region.pixels;
    const n = pixels.length;
    // Sample for centroid fitting (deterministic stride).
    const stride = Math.max(1, Math.floor(n / 6000));
    const sampleLabs = [];
    for (let i = 0; i < n; i += stride) {
      const p = pixels[i] * 4;
      sampleLabs.push(rgbToOklab(rgba[p], rgba[p + 1], rgba[p + 2], [0, 0, 0]));
    }
    if (sampleLabs.length < 10) continue;
    // Farthest-point seeding starting from the sample closest to the mean.
    const mean = [0, 0, 0];
    for (const l of sampleLabs) { mean[0] += l[0]; mean[1] += l[1]; mean[2] += l[2]; }
    mean[0] /= sampleLabs.length; mean[1] /= sampleLabs.length; mean[2] /= sampleLabs.length;
    let first = 0, fd = Infinity;
    sampleLabs.forEach((l, i) => { const d = distSqLab(l, mean); if (d < fd) { fd = d; first = i; } });
    let centroids = [sampleLabs[first].slice()];
    while (centroids.length < maxClusters) {
      let bestI = -1, bestD = -1;
      sampleLabs.forEach((l, i) => {
        let md = Infinity;
        for (const c of centroids) md = Math.min(md, distSqLab(l, c));
        if (md > bestD) { bestD = md; bestI = i; }
      });
      if (bestI < 0 || bestD < 25) break;
      centroids.push(sampleLabs[bestI].slice());
    }
    if (centroids.length < 2) continue;
    // Lloyd iterations on samples.
    const assignOf = new Int32Array(sampleLabs.length);
    for (let iter = 0; iter < 15; iter++) {
      const sums = centroids.map(() => [0, 0, 0, 0]);
      sampleLabs.forEach((l, i) => {
        let bi = 0, bd = Infinity;
        centroids.forEach((c, ci) => { const d = distSqLab(l, c); if (d < bd) { bd = d; bi = ci; } });
        assignOf[i] = bi;
        sums[bi][0] += l[0]; sums[bi][1] += l[1]; sums[bi][2] += l[2]; sums[bi][3]++;
      });
      let moved = false;
      centroids = centroids.map((c, ci) => {
        if (!sums[ci][3]) return c;
        const nc = [sums[ci][0] / sums[ci][3], sums[ci][1] / sums[ci][3], sums[ci][2] / sums[ci][3]];
        if (distSqLab(nc, c) > 0.01) moved = true;
        return nc;
      });
      if (!moved) break;
    }
    // Assign every pixel of the region to its nearest centroid.
    const clusterOf = new Int8Array(n);
    for (let i = 0; i < n; i++) {
      const p = pixels[i] * 4;
      rgbToOklab(rgba[p], rgba[p + 1], rgba[p + 2], tmp);
      let bi = 0, bd = Infinity;
      for (let ci = 0; ci < centroids.length; ci++) {
        const d = distSqLab(tmp, centroids[ci]);
        if (d < bd) { bd = d; bi = ci; }
      }
      clusterOf[i] = bi;
    }
    // Connected components per cluster (8-connectivity within the region).
    const posOf = new Map();
    pixels.forEach((px, i) => posOf.set(px, i));
    const compOfLocal = new Int32Array(n).fill(-1);
    const comps = [];
    const stack = [];
    for (let start = 0; start < n; start++) {
      if (compOfLocal[start] !== -1) continue;
      const cl = clusterOf[start];
      const id = comps.length;
      const locals = [];
      stack.length = 0;
      stack.push(start);
      compOfLocal[start] = id;
      while (stack.length) {
        const li = stack.pop();
        locals.push(li);
        const px = pixels[li], x = px % W, y = (px / W) | 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            const nx = x + dx, ny = y + dy;
            if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
            const ni = posOf.get(ny * W + nx);
            if (ni === undefined || compOfLocal[ni] !== -1 || clusterOf[ni] !== cl) continue;
            compOfLocal[ni] = id;
            stack.push(ni);
          }
        }
      }
      comps.push({ id, locals, alive: true });
    }
    if (comps.length < 2) continue;
    // Absorb tiny fragments into their dominant neighboring component.
    const smallThr = Math.max(8, Math.round(n * 0.004));
    const sorted = comps.slice().sort((a, b) => a.locals.length - b.locals.length);
    for (const comp of sorted) {
      if (!comp.alive || comp.locals.length >= smallThr) continue;
      const contact = new Map();
      for (const li of comp.locals) {
        const px = pixels[li], x = px % W, y = (px / W) | 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            const nx = x + dx, ny = y + dy;
            if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
            const ni = posOf.get(ny * W + nx);
            if (ni === undefined) continue;
            const nc = compOfLocal[ni];
            if (nc !== comp.id && comps[nc].alive) contact.set(nc, (contact.get(nc) || 0) + 1);
          }
        }
      }
      let bestId = -1, bestN = -1;
      for (const [cid, cn] of contact) { if (cn > bestN) { bestN = cn; bestId = cid; } }
      if (bestId === -1) continue;
      for (const li of comp.locals) compOfLocal[li] = bestId;
      for (const li of comp.locals) comps[bestId].locals.push(li);
      comp.alive = false;
      comp.locals = [];
    }
    const aliveComps = comps.filter(c => c.alive && c.locals.length);
    if (aliveComps.length < 2) continue;

    // Replace the region with its subregions.
    region.alive = false;
    const oldPixels = region.pixels;
    region.pixels = [];
    for (const comp of aliveComps) {
      const subPixels = comp.locals.map(li => pixels[li]);
      let x0 = W, y0 = H, x1 = -1, y1 = -1;
      for (const px of subPixels) {
        const x = px % W, y = (px / W) | 0;
        if (x < x0) x0 = x; if (x > x1) x1 = x;
        if (y < y0) y0 = y; if (y > y1) y1 = y;
        regionOf[px] = nextId;
      }
      regions.push({
        id: nextId, label: region.label, pixels: subPixels, area: subPixels.length,
        bbox: { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 },
        ...computeStats(subPixels, rgba, W),
        alive: true,
      });
      nextId++;
    }
    void oldPixels;
  }

  const alive = regions.filter(r => r.alive && r.pixels.length);
  const remap = new Int32Array(regions.length).fill(-1);
  alive.forEach((r, idx) => { remap[r.id] = idx; r.id = idx; });
  const N = W * H;
  for (let i = 0; i < N; i++) if (regionOf[i] >= 0) regionOf[i] = remap[regionOf[i]];
  return { regionOf, regions: alive };
}

/**
 * Absorb regions smaller than minArea into their dominant neighbor.
 * Runs after merging/splitting, which can leave tiny fragments
 * (brushstroke flecks, JPEG ringing islands) that render as speckles.
 * Region ids must equal array indices (mergeRegions invariant).
 */
export function absorbSmallRegions(regionOfIn, regions, W, H, minArea) {
  if (!minArea || minArea <= 1) return { regionOf: regionOfIn, regions };
  const regionOf = Int32Array.from(regionOfIn);
  for (let pass = 0; pass < 3; pass++) {
    const small = regions
      .filter(r => r.alive && r.pixels.length < minArea)
      .sort((a, b) => a.pixels.length - b.pixels.length);
    if (!small.length) break;
    let changed = false;
    for (const r of small) {
      if (!r.alive) continue;
      const contact = new Map();
      for (const px of r.pixels) {
        const x = px % W, y = (px / W) | 0;
        const consider = (nb) => {
          if (nb < 0 || nb === r.id) return;
          const target = regions[nb];
          if (!target || !target.alive) return;
          contact.set(nb, (contact.get(nb) || 0) + 1);
        };
        if (x > 0) consider(regionOf[px - 1]);
        if (x < W - 1) consider(regionOf[px + 1]);
        if (y > 0) consider(regionOf[px - W]);
        if (y < H - 1) consider(regionOf[px + W]);
      }
      let bestId = -1, bestN = -1;
      for (const [cid, cn] of contact) { if (cn > bestN) { bestN = cn; bestId = cid; } }
      if (bestId === -1) continue;
      const dst = regions[bestId];
      for (const px of r.pixels) regionOf[px] = bestId;
      for (const px of r.pixels) dst.pixels.push(px);
      dst.area += r.pixels.length;
      addStats(dst, r);
      dst.bbox = {
        x: Math.min(dst.bbox.x, r.bbox.x), y: Math.min(dst.bbox.y, r.bbox.y),
        w: Math.max(dst.bbox.x + dst.bbox.w, r.bbox.x + r.bbox.w) - Math.min(dst.bbox.x, r.bbox.x),
        h: Math.max(dst.bbox.y + dst.bbox.h, r.bbox.y + r.bbox.h) - Math.min(dst.bbox.y, r.bbox.y),
      };
      r.alive = false;
      r.pixels = [];
      changed = true;
    }
    if (!changed) break;
  }
  const alive = regions.filter(r => r.alive && r.pixels.length);
  const remap = new Int32Array(regions.length).fill(-1);
  alive.forEach((r, idx) => { if (r.id < remap.length) remap[r.id] = idx; r.id = idx; });
  const N = W * H;
  for (let i = 0; i < N; i++) if (regionOf[i] >= 0) regionOf[i] = remap[regionOf[i]];
  return { regionOf, regions: alive };
}

/** Regions directly from palette components (flat mode: no RAG merging). */
export function componentsToRegions(labels, rgba, W, H) {
  const { compOf, comps } = connectedComponents(labels, W, H);
  const regions = comps.map(c => ({
    id: c.id, label: c.label, pixels: c.pixels, area: c.area, bbox: c.bbox,
    ...computeStats(c.pixels, rgba, W),
    alive: true,
  }));
  return { regionOf: compOf, regions };
}
