// Subpixel region contours via marching squares on a color-distance field.
//
// Classic tracing walks pixel corners, so boundaries staircase at 1px.
// Here each pair of neighboring pixels with different labels gets a
// crossing point INTERPOLATED by color: along segment p->q with colors
// a->b and region mean colors A/B, the crossing is where the interpolated
// color is equidistant from A and B (closed form, linear in t). Cells
// (2x2 pixel centers) connect crossings into segments; segments assemble
// into loops per region. Result: boundaries at subpixel positions that
// follow the true color edge (JPEG-blended pixels pull the boundary
// through themselves proportionally) instead of the pixel grid.

// Crossing parameter t along p->q where |color(t)-A| == |color(t)-B|.
function crossingT(a, b, A, B) {
  const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2];
  const ex = B[0] - A[0], ey = B[1] - A[1], ez = B[2] - A[2];
  const denom = 2 * (dx * ex + dy * ey + dz * ez);
  if (Math.abs(denom) < 1e-9) return 0.5;
  const dA2 = (a[0] - A[0]) ** 2 + (a[1] - A[1]) ** 2 + (a[2] - A[2]) ** 2;
  const dB2 = (a[0] - B[0]) ** 2 + (a[1] - B[1]) ** 2 + (a[2] - B[2]) ** 2;
  const t = (dB2 - dA2) / denom;
  return t < 0.05 ? 0.05 : t > 0.95 ? 0.95 : t;
}

/**
 * Subpixel loops per region id.
 * @param {Int32Array} regionOf label per pixel (region id, -1 = none)
 * @param {Map<number,[number,number,number]>} means region id -> mean RGB
 * @param {Uint8ClampedArray} rgba work image colors
 * @returns {Map<number, Array<Array<{x:number,y:number}>>>} id -> loops
 */
/**
 * Crossing-point factory shared by subpixelLoops and the shared-
 * boundary tracer: for a primal edge between pixels of regions A/B,
 * returns the interpolated boundary point (pairwise consistent —
 * both neighbours compute the same point). kind 'h': edge
 * (x,y)-(x+1,y); kind 'v': edge (x,y)-(x,y+1), in pixel indices.
 */
export function makeCrossingFn(regionOf, means, rgba, W, H) {
  const keyOf = (kind, x, y) => (kind === 'h'
    ? (y + 1) * (W + 2) + (x + 1)
    : (H + 2) * (W + 2) + (y + 1) * (W + 2) + (x + 1));
  const crossings = new Map(); // key -> {x, y, a, b}
  const lab = (x, y) => (x < 0 || y < 0 || x >= W || y >= H) ? -1 : regionOf[y * W + x];
  const col = (x, y) => {
    const xx = x < 0 ? 0 : x >= W ? W - 1 : x;
    const yy = y < 0 ? 0 : y >= H ? H - 1 : y;
    const p = (yy * W + xx) * 4;
    return [rgba[p], rgba[p + 1], rgba[p + 2]];
  };
  return (kind, x, y) => {
    const key = keyOf(kind, x, y);
    let cr = crossings.get(key);
    if (cr) return cr;
    let A, B, p, q, cx, cy;
    if (kind === 'h') { // edge (x,y)-(x+1,y), centers (x+.5,y+.5)->(x+1.5,y+.5); x in -1..W-1
      A = lab(x, y); B = lab(x + 1, y);
      p = col(x, y); q = col(x + 1, y); cx = x + 0.5; cy = y + 0.5;
    } else { // edge (x,y)-(x,y+1); y in -1..H-1
      A = lab(x, y); B = lab(x, y + 1);
      p = col(x, y); q = col(x, y + 1); cx = x + 0.5; cy = y + 0.5;
    }
    let t = 0.5;
    if (A >= 0 && B >= 0 && means.has(A) && means.has(B)) {
      t = crossingT(p, q, means.get(A), means.get(B));
    }
    cr = kind === 'h'
      ? { x: cx + t, y: cy, a: A, b: B, key }
      : { x: cx, y: cy + t, a: A, b: B, key };
    crossings.set(key, cr);
    return cr;
  };
}

export function subpixelLoops(regionOf, means, rgba, W, H) {
  const getCrossing = makeCrossingFn(regionOf, means, rgba, W, H);
  const lab = (x, y) => (x < 0 || y < 0 || x >= W || y >= H) ? -1 : regionOf[y * W + x];

  // Segments per region label: {k1,k2 (crossing keys), x1,y1,x2,y2, other}
  const segsByLabel = new Map();
  const addSeg = (label, c1, c2) => {
    if (!segsByLabel.has(label)) segsByLabel.set(label, []);
    segsByLabel.get(label).push({ k1: c1.key, k2: c2.key, x1: c1.x, y1: c1.y, x2: c2.x, y2: c2.y });
  };
  for (let y = -1; y < H; y++) {
    for (let x = -1; x < W; x++) {
      // cell corners: (x,y) (x+1,y) (x,y+1) (x+1,y+1)
      const corners = [lab(x, y), lab(x + 1, y), lab(x, y + 1), lab(x + 1, y + 1)];
      if (corners[0] === corners[1] && corners[0] === corners[2] && corners[0] === corners[3]) continue;
      const edges = [
        { kind: 'h', x, y },     // top: (x,y)-(x+1,y)
        { kind: 'v', x: x + 1, y }, // right: (x+1,y)-(x+1,y+1)
        { kind: 'h', x, y: y + 1 }, // bottom: (x,y+1)-(x+1,y+1)
        { kind: 'v', x, y },     // left: (x,y)-(x,y+1)
      ];
      const distinct = [...new Set(corners)];
      for (const L of distinct) {
        // crossings on edges separating L from non-L, in perimeter order
        const pts = [];
        for (let e = 0; e < 4; e++) {
          const ed = edges[e];
          const cA = e === 0 ? corners[0] : e === 1 ? corners[1] : e === 2 ? corners[2] : corners[0];
          const cB = e === 0 ? corners[1] : e === 1 ? corners[3] : e === 2 ? corners[3] : corners[2];
          if ((cA === L) !== (cB === L)) pts.push(getCrossing(ed.kind, ed.x, ed.y));
        }
        if (pts.length === 2) {
          addSeg(L, pts[0], pts[1]);
        } else if (pts.length === 4) {
          addSeg(L, pts[0], pts[1]);
          addSeg(L, pts[2], pts[3]);
        }
      }
    }
  }

  // Assemble loops per label by walking segments through shared crossings.
  const result = new Map();
  for (const [label, segs] of segsByLabel) {
    const byKey = new Map();
    segs.forEach((s, i) => {
      for (const k of [s.k1, s.k2]) {
        if (!byKey.has(k)) byKey.set(k, []);
        byKey.get(k).push(i);
      }
    });
    const used = new Uint8Array(segs.length);
    const loops = [];
    for (let si = 0; si < segs.length; si++) {
      if (used[si]) continue;
      used[si] = 1;
      const s0 = segs[si];
      const loop = [{ x: s0.x1, y: s0.y1 }, { x: s0.x2, y: s0.y2 }];
      let curKey = s0.k2;
      let guard = segs.length + 2;
      while (curKey !== s0.k1 && guard-- > 0) {
        const cands = (byKey.get(curKey) || []).filter(i => !used[i]);
        if (!cands.length) break;
        // Prefer the continuation closest to straight-ahead.
        const px = loop[loop.length - 1].x, py = loop[loop.length - 1].y;
        const ppx = loop[loop.length - 2].x, ppy = loop[loop.length - 2].y;
        let best = cands[0], bestScore = -Infinity;
        for (const ci of cands) {
          const cs = segs[ci];
          const ex = cs.k1 === curKey ? cs.x2 : cs.x1;
          const ey = cs.k1 === curKey ? cs.y2 : cs.y1;
          const vx = px - ppx, vy = py - ppy;
          const wx = ex - px, wy = ey - py;
          const score = vx * wx + vy * wy;
          if (score > bestScore) { bestScore = score; best = ci; }
        }
        used[best] = 1;
        const bs = segs[best];
        if (bs.k1 === curKey) { loop.push({ x: bs.x2, y: bs.y2 }); curKey = bs.k2; }
        else { loop.push({ x: bs.x1, y: bs.y1 }); curKey = bs.k1; }
      }
      if (loop.length >= 3) {
        // Match traceComponentLoops orientation (positive shoelace area):
        // contourToSegments' dilation assumes interior-on-right travel.
        let signed = 0;
        for (let i = 0; i < loop.length; i++) {
          const p = loop[i], q = loop[(i + 1) % loop.length];
          signed += p.x * q.y - q.x * p.y;
        }
        if (signed < 0) loop.reverse();
        loops.push(loop);
      }
    }
    if (loops.length) result.set(label, loops);
  }
  return result;
}
