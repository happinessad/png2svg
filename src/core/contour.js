// Boundary tracing for one connected component.
//
// Builds directed crack edges (keeping the component on the right of the
// travel direction) and walks them into loops. Outer loops and holes come
// out as separate loops; at pinch vertices the sharpest right turn is
// preferred so diagonally touching lobes stay separate loops.
import { removeCollinear, douglasPeucker } from './geometry.js';

export function traceComponentLoops(pixels, W, H) {
  if (!pixels.length) return [];
  const VS = W + 1;
  const inside = new Set(pixels);
  const has = (x, y) => x >= 0 && y >= 0 && x < W && y < H && inside.has(y * W + x);

  // vertex id -> outgoing edges
  const outgoing = new Map();
  const addEdge = (x1, y1, x2, y2) => {
    const from = y1 * VS + x1, to = y2 * VS + x2;
    let arr = outgoing.get(from);
    if (!arr) { arr = []; outgoing.set(from, arr); }
    arr.push({ from, to, x1, y1, x2, y2, dx: x2 - x1, dy: y2 - y1, used: false });
  };
  for (const idx of pixels) {
    const x = idx % W, y = (idx / W) | 0;
    if (!has(x, y - 1)) addEdge(x, y, x + 1, y);         // top, east
    if (!has(x + 1, y)) addEdge(x + 1, y, x + 1, y + 1); // right, south
    if (!has(x, y + 1)) addEdge(x + 1, y + 1, x, y + 1); // bottom, west
    if (!has(x - 1, y)) addEdge(x, y + 1, x, y);         // left, north
  }

  const loops = [];
  for (const edges of outgoing.values()) {
    for (const start of edges) {
      if (start.used) continue;
      const pts = [];
      let cur = start;
      let guard = 0;
      const maxSteps = pixels.length * 4 + 16;
      while (cur && !cur.used && guard++ < maxSteps) {
        cur.used = true;
        pts.push({ x: cur.x1, y: cur.y1 });
        if (cur.to === start.from) break;
        const cands = outgoing.get(cur.to) || [];
        let next = null;
        if (cands.length === 1) {
          next = cands[0].used ? null : cands[0];
        } else if (cands.length > 1) {
          // Prefer right turn, then straight, then left, then back.
          let bestScore = -Infinity;
          for (const c of cands) {
            if (c.used) continue;
            const cross = cur.dx * c.dy - cur.dy * c.dx; // >0: right turn (y-down)
            const dot = cur.dx * c.dx + cur.dy * c.dy;
            let score;
            if (cross > 0) score = 3;
            else if (dot > 0) score = 2;
            else if (cross < 0) score = 1;
            else score = 0;
            if (score > bestScore) { bestScore = score; next = c; }
          }
        }
        cur = next;
      }
      if (pts.length >= 3) {
        const clean = removeCollinear(pts, true);
        loops.push(clean.length >= 3 ? clean : pts);
      }
    }
  }
  return loops;
}

/**
 * Shared-boundary loops for a full region partition.
 *
 * Tracing and simplifying every region independently lets neighbours'
 * shared boundaries diverge by ±eps: hairline gaps show the background
 * colour, overlaps fight in painter order, and diagonal edges stay
 * pixel staircases whose rasterization disagrees with the source's
 * anti-aliased edge everywhere. Here the boundary between two regions
 * is extracted ONCE as chains of pixel edges between junction
 * vertices, simplified once (Douglas-Peucker, junction endpoints
 * pinned exact), and reused in opposite directions by both loops.
 * The loops tile the plane exactly — no gaps, no overlaps — and
 * diagonal chains become chords that an AA rasterizer blends the way
 * the source edge was blended.
 *
 * @param {Int32Array} regionOf region id per pixel (-1 = none)
 * @param {number} epsilon DP tolerance in px
 * @returns {Map<number, Array<Array<{x:number,y:number}>>>} id -> loops
 */
export function sharedBoundaryLoops(regionOf, W, H, epsilon = 0.35, means = null, smoothPasses = 0, crossFn = null) {
  const VW = W + 1;
  const NV = VW * (H + 1);
  const vid = (x, y) => y * VW + x;
  const lab = (x, y) => (x < 0 || y < 0 || x >= W || y >= H) ? -1 : regionOf[y * W + x];

  const adj = new Map(); // vid -> neighbor vids (deduped)
  const adjSeen = new Set();
  const owner = new Map(); // directed u*NV+v -> region on the right of u->v
  const addDir = (u, v, r) => {
    owner.set(u * NV + v, r);
    const ku = u < v ? u * NV + v : v * NV + u;
    if (adjSeen.has(ku)) return;
    adjSeen.add(ku);
    if (!adj.has(u)) adj.set(u, []);
    if (!adj.has(v)) adj.set(v, []);
    adj.get(u).push(v);
    adj.get(v).push(u);
  };
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const r = regionOf[y * W + x];
      if (lab(x, y - 1) !== r) addDir(vid(x, y), vid(x + 1, y), r);
      if (lab(x + 1, y) !== r) addDir(vid(x + 1, y), vid(x + 1, y + 1), r);
      if (lab(x, y + 1) !== r) addDir(vid(x + 1, y + 1), vid(x, y + 1), r);
      if (lab(x - 1, y) !== r) addDir(vid(x, y + 1), vid(x, y), r);
    }
  }
  const degree = (v) => (adj.get(v) || []).length;
  const ekey = (u, v) => (u < v ? u * NV + v : v * NV + u);

  // Extract chains between junction vertices (degree != 2); leftover
  // edges form pure cycles whose chain is the whole cycle.
  const chains = [];
  const usedEdge = new Set();
  const walkChain = (start, first) => {
    const pts = [start, first];
    usedEdge.add(ekey(start, first));
    let prev = start, cur = first;
    while (degree(cur) === 2 && cur !== start) {
      const nbs = adj.get(cur);
      const nxt = nbs[0] === prev ? nbs[1] : nbs[0];
      usedEdge.add(ekey(cur, nxt));
      pts.push(nxt);
      prev = cur; cur = nxt;
    }
    return pts;
  };
  for (const [v, nbs] of adj) {
    if (degree(v) === 2) continue;
    for (const nb of nbs) {
      if (usedEdge.has(ekey(v, nb))) continue;
      chains.push({ vids: walkChain(v, nb), closed: false });
    }
  }
  for (const [v, nbs] of adj) {
    for (const nb of nbs) {
      if (usedEdge.has(ekey(v, nb))) continue;
      const pts = walkChain(v, nb);
      if (pts.length > 1 && pts[pts.length - 1] === pts[0]) pts.pop();
      chains.push({ vids: pts, closed: true });
    }
  }

  // Optional Chaikin corner-cutting of a chain before DP: the raw
  // chain is a pixel staircase; cutting corners once or twice moves
  // it toward the smooth true boundary (diagonals become diagonals),
  // so a comparatively large DP epsilon then removes segments whose
  // deviation from the TRUE edge stays small — an AA rasterizer
  // blends those chords almost like the source edge. Endpoints are
  // pinned exact, so junctions still meet. applied once per chain
  // and shared reversed, tiling stays exact at any smoothing/eps.
  const chaikin = (pts, closed, passes) => {
    let cur = pts;
    for (let p = 0; p < passes; p++) {
      const out = [];
      if (closed) {
        const n = cur.length;
        for (let i = 0; i < n; i++) {
          const a = cur[i], b = cur[(i + 1) % n];
          out.push({ x: a.x * 0.75 + b.x * 0.25, y: a.y * 0.75 + b.y * 0.25 });
          out.push({ x: a.x * 0.25 + b.x * 0.75, y: a.y * 0.25 + b.y * 0.75 });
        }
      } else {
        if (cur.length < 3) break;
        out.push(cur[0]);
        for (let i = 0; i + 1 < cur.length; i++) {
          const a = cur[i], b = cur[i + 1];
          out.push({ x: a.x * 0.75 + b.x * 0.25, y: a.y * 0.75 + b.y * 0.25 });
          out.push({ x: a.x * 0.25 + b.x * 0.75, y: a.y * 0.25 + b.y * 0.75 });
        }
        out.push(cur[cur.length - 1]);
      }
      cur = out;
    }
    return cur;
  };

  // Side regions + one-time simplification per chain.
  const instancesByRegion = new Map(); // region -> [{pts, startV, endV, used, dx0,dy0,dx1,dy1}]
  const addInstance = (region, pts, startV, endV) => {
    if (region < 0) return;
    const inst = {
      pts, used: false,
      startV, endV,
      dx0: pts[1].x - pts[0].x, dy0: pts[1].y - pts[0].y,
      dx1: pts[pts.length - 1].x - pts[pts.length - 2].x,
      dy1: pts[pts.length - 1].y - pts[pts.length - 2].y,
    };
    if (!instancesByRegion.has(region)) instancesByRegion.set(region, []);
    instancesByRegion.get(region).push(inst);
  };
  for (const ch of chains) {
    const vids = ch.vids;
    if (vids.length < 2) continue;
    const rightRegion = owner.get(vids[0] * NV + vids[1]) ?? -1;
    const leftRegion = owner.get(vids[1] * NV + vids[0]) ?? -1;
    const rawPts = vids.map(v => ({ x: v % VW, y: (v / VW) | 0 }));
    // Contrast-adaptive tolerance: where the two side colours are
    // close (smooth gradient bands), a displaced boundary blends two
    // similar colours — error stays under the threshold even at eps
    // ~1px, while the segment saving is large. High-contrast edges
    // (ink outlines) keep the base epsilon.
    let eps = epsilon;
    if (means) {
      const A = means.get(rightRegion), B = means.get(leftRegion);
      if (A && B) {
        const D = Math.max(Math.abs(A[0] - B[0]), Math.abs(A[1] - B[1]), Math.abs(A[2] - B[2]));
        eps = D <= 10 ? Math.max(epsilon, 1.1) : D <= 20 ? Math.max(epsilon, 0.8) : D <= 40 ? Math.max(epsilon, 0.55) : epsilon;
      }
    }
    if (crossFn) {
      // Subpixel shared chains: one interpolated crossing per dual
      // edge (pairwise consistent between the two regions), DP-ed
      // once per chain and shared reversed — tiling exact at junctions
      // because loop assembly inserts the pinned junction vertex
      // between consecutive chain instances. Boundary placement is
      // subpixel (follows the colour edge), unlike lattice chains.
      const crossPts = [];
      const edgeCount = ch.closed ? vids.length : vids.length - 1;
      for (let ei = 0; ei < edgeCount; ei++) {
        const va = vids[ei], vb = vids[(ei + 1) % vids.length];
        const ax = va % VW, ay = (va / VW) | 0, bx = vb % VW, by = (vb / VW) | 0;
        if (ay === by) crossPts.push(crossFn('v', Math.min(ax, bx), ay - 1));
        else crossPts.push(crossFn('h', ax - 1, Math.min(ay, by)));
      }
      const simpC = (crossPts.length >= 3 && eps > 0)
        ? douglasPeucker(crossPts, eps, ch.closed)
        : crossPts;
      if (!simpC.length) continue;
      const jPt = (v) => ({ x: v % VW, y: (v / VW) | 0 });
      // Junction anchors pinned: loops reach the exact junction vertex
      // between chains, so the tiling is exact (zero holes) — at the
      // cost of small lattice spikes at triple junctions. Measured
      // alternative (direct crossing chords): holes return in junction
      // triangles. Anchored variant is the opt-in zero-hole mode.
      const rPts = ch.closed
        ? simpC.map(p => ({ x: p.x, y: p.y }))
        : [jPt(vids[0]), ...simpC.map(p => ({ x: p.x, y: p.y })), jPt(vids[vids.length - 1])];
      if (rPts.length < 2) continue;
      addInstance(rightRegion, rPts, vids[0], vids[vids.length - 1]);
      addInstance(leftRegion, [...rPts].reverse(), vids[vids.length - 1], vids[0]);
      continue;
    }
    const workPts = smoothPasses > 0 ? chaikin(rawPts, ch.closed, smoothPasses) : rawPts;
    const simp = (workPts.length >= 3 && eps > 0)
      ? douglasPeucker(workPts, eps, ch.closed)
      : workPts;
    if (simp.length < 2) continue;
    if (smoothPasses > 0) {
      // Smoothed points are new float objects; endpoints are pinned
      // to the junction vertices by construction (open chains keep
      // first/last exact; closed cycles start/end at the same vid).
      addInstance(rightRegion, simp.map(p => ({ x: p.x, y: p.y })), vids[0], vids[vids.length - 1]);
      addInstance(leftRegion, simp.map(p => ({ x: p.x, y: p.y })).reverse(), vids[vids.length - 1], vids[0]);
    } else {
      // Map simplified points back to vids: DP returns a subset of the
      // input point objects, so identity lookup works.
      const vidOf = new Map(rawPts.map((p, i) => [p, vids[i]]));
      // Closed cycles repeat the start implicitly; instances of a closed
      // chain start/end at the same vertex with distinct first/last pts.
      const simpVids = simp.map(p => vidOf.get(p));
      if (simpVids.length < 2) continue;
      const simpPts = simpVids.map(v => ({ x: v % VW, y: (v / VW) | 0 }));
      addInstance(rightRegion, simpPts, simpVids[0], simpVids[simpVids.length - 1]);
      addInstance(leftRegion, [...simpPts].reverse(), simpVids[simpVids.length - 1], simpVids[0]);
    }
  }

  // Assemble loops per region, preferring right turns at junctions
  // (same pinch behaviour as traceComponentLoops).
  const result = new Map();
  for (const [region, insts] of instancesByRegion) {
    const byStart = new Map();
    for (const inst of insts) {
      if (!byStart.has(inst.startV)) byStart.set(inst.startV, []);
      byStart.get(inst.startV).push(inst);
    }
    const loops = [];
    for (const s0 of insts) {
      if (s0.used) continue;
      s0.used = true;
      const pts = [...s0.pts];
      let curV = s0.endV;
      let guard = insts.length + 2;
      // A single closed-cycle instance already forms a loop.
      while (curV !== s0.startV && guard-- > 0) {
        const cands = (byStart.get(curV) || []).filter(i => !i.used);
        if (!cands.length) break;
        let best = cands[0];
        if (cands.length > 1) {
          const last = pts[pts.length - 1], prev = pts[pts.length - 2];
          const vx = last.x - prev.x, vy = last.y - prev.y;
          let bestScore = -Infinity;
          for (const ci of cands) {
            const cross = vx * ci.dy0 - vy * ci.dx0;
            const dot = vx * ci.dx0 + vy * ci.dy0;
            const score = cross > 0 ? 3 : dot > 0 ? 2 : cross < 0 ? 1 : 0;
            if (score > bestScore) { bestScore = score; best = ci; }
          }
        }
        best.used = true;
        for (let i = 1; i < best.pts.length; i++) pts.push(best.pts[i]);
        curV = best.endV;
      }
      if (pts.length >= 3) loops.push(...splitAtPinches(pts));
    }
    if (loops.length) result.set(region, loops);
  }
  return result;
}

/** Split a loop at repeated vertices (pinch points) into simple loops. */
function splitAtPinches(pts) {
  const out = [];
  let cur = [];
  const at = new Map();
  const rebuild = () => { at.clear(); cur.forEach((p, i) => at.set(p.x + ',' + p.y, i)); };
  for (const p of pts) {
    const k = p.x + ',' + p.y;
    if (at.has(k)) {
      const i = at.get(k);
      const sub = cur.slice(i);
      if (sub.length >= 3) out.push(sub);
      cur = cur.slice(0, i + 1);
      rebuild();
      continue;
    }
    at.set(k, cur.length);
    cur.push(p);
  }
  if (cur.length >= 3) out.push(cur);
  return out;
}
