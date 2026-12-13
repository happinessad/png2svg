// Software rasterizer for internal shapes (no DOM/Canvas needed).
// Used to score candidates by *actual rendered* error in pure JS — this
// runs identically in Node (tests/CLI) and in the browser.
import { clamp } from './color.js';
import { flattenSegments } from './geometry.js';

function primToPolygon(prim) {
  const pts = [];
  if (prim.type === 'rect') {
    const { x, y, w, h, rx } = prim;
    const r = Math.min(rx || 0, w / 2, h / 2);
    if (r <= 0.5) return [{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }];
    const corners = [
      [x + w - r, y + r, -Math.PI / 2],
      [x + w - r, y + h - r, 0],
      [x + r, y + h - r, Math.PI / 2],
      [x + r, y + r, Math.PI],
    ];
    for (const [cx, cy, a0] of corners) {
      for (let i = 0; i <= 4; i++) {
        const a = a0 + (i / 4) * (Math.PI / 2);
        pts.push({ x: cx + r * Math.cos(a), y: cy + r * Math.sin(a) });
      }
    }
    return pts;
  }
  const rx = prim.type === 'circle' ? prim.r : prim.rx;
  const ry = prim.type === 'circle' ? prim.r : prim.ry;
  const steps = 56;
  for (let i = 0; i < steps; i++) {
    const a = (i / steps) * Math.PI * 2;
    pts.push({ x: prim.cx + rx * Math.cos(a), y: prim.cy + ry * Math.sin(a) });
  }
  return pts;
}

/** Offset polygon for an open stroke polyline (used to rasterize strokes
 *  as filled outlines; the SVG output keeps true stroke rendering). */
function strokeOutlinePolygon(pts, width) {
  const h = width / 2;
  const n = pts.length;
  if (n < 2) return [];
  const left = [], right = [];
  for (let i = 0; i < n; i++) {
    const pPrev = pts[Math.max(0, i - 1)], pNext = pts[Math.min(n - 1, i + 1)], p = pts[i];
    let dx = pNext.x - pPrev.x, dy = pNext.y - pPrev.y;
    const l = Math.hypot(dx, dy);
    if (l < 1e-9) { dx = 1; dy = 0; } else { dx /= l; dy /= l; }
    // Left normal in y-down coordinates.
    left.push({ x: p.x + dy * h, y: p.y - dx * h });
    right.push({ x: p.x - dy * h, y: p.y + dx * h });
  }
  // Round caps (matching SVG stroke-linecap="round"): semicircle arcs
  // around both endpoints between the left and right offset points.
  const arcPts = (center, fromN, throughDir) => {
    const pts = [];
    for (let k = 1; k <= 3; k++) {
      const f = k / 4;
      let x = fromN.x * (1 - f) + throughDir.x * f;
      let y = fromN.y * (1 - f) + throughDir.y * f;
      const l = Math.hypot(x, y) || 1;
      pts.push({ x: center.x + (x / l) * h, y: center.y + (y / l) * h });
    }
    return pts;
  };
  const dirAt = (i0, i1) => {
    const dx = pts[i1].x - pts[i0].x, dy = pts[i1].y - pts[i0].y;
    const l = Math.hypot(dx, dy) || 1;
    return { x: dx / l, y: dy / l };
  };
  const dStart = dirAt(0, 1), dEnd = dirAt(n - 2, n - 1);
  const leftN = (d) => ({ x: d.y, y: -d.x });
  const startN = leftN(dStart), endN = leftN(dEnd);
  const startArc = arcPts(pts[0], startN, { x: -dStart.x, y: -dStart.y });
  const endArc = arcPts(pts[n - 1], { x: -endN.x, y: -endN.y }, dEnd);
  return [...startArc, ...right, ...endArc, ...left.reverse()];
}

export function shapePolygons(shape) {
  if (shape.prim) return [primToPolygon(shape.prim)];
  if (shape.strokeWidth > 0) {
    return (shape.contours || [])
      .map(c => strokeOutlinePolygon(flattenSegments(c), shape.strokeWidth))
      .filter(p => p.length >= 3);
  }
  return (shape.contours || []).map(c => flattenSegments(c)).filter(p => p.length >= 3);
}

function interpStops(stops, t) {
  if (t <= stops[0].o) return stops[0].c;
  const last = stops[stops.length - 1];
  if (t >= last.o) return last.c;
  for (let i = 1; i < stops.length; i++) {
    if (t <= stops[i].o) {
      const a = stops[i - 1], b = stops[i];
      const span = b.o - a.o || 1e-9;
      const q = (t - a.o) / span;
      return [a.c[0] + (b.c[0] - a.c[0]) * q, a.c[1] + (b.c[1] - a.c[1]) * q, a.c[2] + (b.c[2] - a.c[2]) * q];
    }
  }
  return last.c;
}

export function fillColorAt(fill, x, y, out) {
  if (fill.kind === 'linear') {
    const dx = fill.x2 - fill.x1, dy = fill.y2 - fill.y1;
    const l2 = dx * dx + dy * dy || 1e-9;
    const t = clamp(((x - fill.x1) * dx + (y - fill.y1) * dy) / l2, 0, 1);
    const c = interpStops(fill.stops, t);
    out[0] = c[0]; out[1] = c[1]; out[2] = c[2];
  } else if (fill.kind === 'radial') {
    const t = clamp(Math.hypot(x - fill.cx, y - fill.cy) / Math.max(1, fill.r), 0, 1);
    const c = interpStops(fill.stops, t);
    out[0] = c[0]; out[1] = c[1]; out[2] = c[2];
  } else {
    out[0] = fill.color[0]; out[1] = fill.color[1]; out[2] = fill.color[2];
  }
}

/**
 * Render shapes (painter's order, even-odd fill) into an RGBA buffer.
 * opts.clip = {x,y,w,h} renders only that region (buffer sized to clip).
 */
export function renderShapes(shapes, W, H, opts = {}) {
  const clip = opts.clip
    ? {
        x: clamp(Math.floor(opts.clip.x), 0, W), y: clamp(Math.floor(opts.clip.y), 0, H),
        w: Math.max(0, Math.min(opts.clip.w, W - Math.floor(opts.clip.x))),
        h: Math.max(0, Math.min(opts.clip.h, H - Math.floor(opts.clip.y))),
      }
    : { x: 0, y: 0, w: W, h: H };
  const out = new Uint8ClampedArray(clip.w * clip.h * 4);
  const col = [0, 0, 0];

  for (const shape of shapes) {
    const polys = shapePolygons(shape);
    if (!polys.length) continue;
    // Flattened edge list + bbox.
    const edges = [];
    let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
    for (const poly of polys) {
      for (let i = 0; i < poly.length; i++) {
        const a = poly[i], b = poly[(i + 1) % poly.length];
        edges.push([a.x, a.y, b.x, b.y]);
        if (a.x < bx0) bx0 = a.x; if (a.y < by0) by0 = a.y;
        if (a.x > bx1) bx1 = a.x; if (a.y > by1) by1 = a.y;
      }
    }
    const yStart = Math.max(clip.y, Math.floor(by0));
    const yEnd = Math.min(clip.y + clip.h, Math.ceil(by1));
    const opacity = shape.opacity ?? 1;
    const intersections = [];
    for (let y = yStart; y < yEnd; y++) {
      const yc = y + 0.5;
      intersections.length = 0;
      for (const e of edges) {
        const [x1, ey1, x2, ey2] = e;
        if ((ey1 <= yc && ey2 > yc) || (ey2 <= yc && ey1 > yc)) {
          intersections.push(x1 + ((yc - ey1) * (x2 - x1)) / (ey2 - ey1));
        }
      }
      if (intersections.length < 2) continue;
      intersections.sort((a, b) => a - b);
      const rowOff = (y - clip.y) * clip.w * 4;
      for (let i = 0; i + 1 < intersections.length; i += 2) {
        const xa = intersections[i], xb = intersections[i + 1];
        // Anti-aliased span fill: a pixel's coverage is its horizontal
        // overlap with the span (analytic scanline coverage). Fully
        // covered pixels take the fast path; edge pixels blend with
        // the true coverage fraction, so internal metrics and optimizer
        // trials track how browsers actually render the SVG instead of
        // a binary in/out approximation (which systematically misjudged
        // diagonal/lattice boundaries vs Cairo AA).
        let xs = Math.max(clip.x, Math.floor(xa));
        let xe = Math.min(clip.x + clip.w - 1, Math.ceil(xb) - 1);
        if (xe < xs) continue;
        fillColorAt(shape.fill, xs + 0.5, yc, col);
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

/** Pixel metrics between original and rendered RGBA buffers.
 *  Semi-transparent pixels are composited over white on both sides, which
 *  matches how hard-edged vector shapes are actually viewed and avoids
 *  punishing straight-alpha edge pixels for their RGB storage. */
export function computeMetrics(orig, rend, W, H) {
  const N = W * H;
  let sse = 0, counted = 0, close = 0;
  const eff = (buf, p, c) => {
    const a = buf[p + 3] / 255;
    return a >= 0.999 ? buf[p + c] : buf[p + c] * a + 255 * (1 - a);
  };
  for (let i = 0; i < N; i++) {
    const p = i * 4;
    if (orig[p + 3] < 10 && rend[p + 3] < 10) continue;
    const dr = eff(orig, p, 0) - eff(rend, p, 0);
    const dg = eff(orig, p, 1) - eff(rend, p, 1);
    const db = eff(orig, p, 2) - eff(rend, p, 2);
    sse += dr * dr + dg * dg + db * db;
    counted++;
    if (Math.max(Math.abs(dr), Math.abs(dg), Math.abs(db)) <= 20) close++;
  }
  const denom = Math.max(1, counted * 3);
  const mse = sse / denom;
  const rmse = Math.sqrt(mse);
  const psnr = mse <= 0 ? 60 : clamp(20 * Math.log10(255 / rmse), 0, 60);
  const close20 = counted ? (100 * close) / counted : 100;
  return { sse, mse, rmse, psnr, close20 };
}
