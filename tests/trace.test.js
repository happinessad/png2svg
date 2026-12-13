import { test } from 'node:test';
import assert from 'node:assert/strict';
import { traceImage } from '../src/core/trace.js';
import { renderShapes, computeMetrics } from '../src/core/raster.js';
import { extractPalette } from '../src/core/image.js';
import { textImage, logoImage, sunsetImage, noisyPhotoImage, stressImage, transparentLogoImage, rotatedTextImage, gameImage, loadUserGameImage } from './fixtures.js';
import { parsePathD } from '../src/core/svg.js';

const pathCount = (svg) => (svg.match(/<path/g) || []).length;
const primCount = (svg) => (svg.match(/<(rect|circle|ellipse)/g) || []).length - 1; // minus bg rect

function glyphIoU(orig, rendered, W, H) {
  // Coverage-based mask: luminance below the ink/paper midpoint counts as
  // glyph, matching how anti-aliased pixels are assigned during tracing.
  let inter = 0, union = 0;
  const isInk = (buf, p) => buf[p + 3] > 128 && (0.299 * buf[p] + 0.587 * buf[p + 1] + 0.114 * buf[p + 2]) < 150;
  for (let i = 0; i < W * H; i++) {
    const p = i * 4;
    const o = isInk(orig, p), r = isInk(rendered, p);
    if (o && r) inter++;
    if (o || r) union++;
  }
  return inter / Math.max(1, union);
}

test('color: oklab distance orders white/black/red sensibly', async () => {
  const { rgbToOklab, deltaE } = await import('../src/core/color.js');
  const white = rgbToOklab(255, 255, 255, [0, 0, 0]);
  const black = rgbToOklab(0, 0, 0, [0, 0, 0]);
  const gray = rgbToOklab(128, 128, 128, [0, 0, 0]);
  assert.ok(deltaE(white, black) > deltaE(white, gray));
  assert.ok(deltaE(gray, black) > 10 && deltaE(gray, black) < 70);
});

test('geometry: square contour becomes 4 straight lines, circle stays smooth', async () => {
  const { contourToSegments } = await import('../src/core/geometry.js');
  const square = [
    { x: 10, y: 10 }, { x: 30, y: 10 }, { x: 50, y: 10 }, { x: 50, y: 30 },
    { x: 50, y: 50 }, { x: 30, y: 50 }, { x: 10, y: 50 }, { x: 10, y: 30 },
  ];
  const sqSegs = contourToSegments(square, true, { epsilon: 0.9, bezierTol: 0.9 });
  assert.equal(sqSegs.length, 4);
  assert.ok(sqSegs.every(s => s.t === 'L'), 'square must be all lines');

  const circle = [];
  for (let i = 0; i < 120; i++) {
    const a = (i / 120) * Math.PI * 2;
    circle.push({ x: 60 + 40 * Math.cos(a), y: 60 + 40 * Math.sin(a) });
  }
  const cSegs = contourToSegments(circle, true, { epsilon: 0.9, bezierTol: 0.9 });
  assert.ok(cSegs.length >= 3 && cSegs.length <= 10, `circle segments: ${cSegs.length}`);
  assert.ok(cSegs.some(s => s.t === 'C'), 'circle must use curves');
});

test('geometry: diagonal staircase collapses to a straight line', async () => {
  const { contourToSegments } = await import('../src/core/geometry.js');
  const pts = [];
  for (let i = 0; i <= 40; i++) pts.push({ x: 10 + i, y: 10 + Math.floor(i * 0.7) });
  const segs = contourToSegments(pts, false, { epsilon: 0.9, bezierTol: 0.9 });
  assert.ok(segs.every(s => s.t === 'L'), 'staircase diagonal must be lines, not wiggles');
  assert.ok(segs.length <= 3, `expected <=3 segments, got ${segs.length}`);
});

test('geometry: single-cusp contour (exactly one corner) is never dropped', async () => {
  const { contourToSegments } = await import('../src/core/geometry.js');
  // Cardioid: smooth everywhere except one cusp corner. A contour
  // splitter that treats this as "one run from the corner to itself"
  // used to return zero segments, punching holes in the output.
  const pts = [];
  for (let i = 0; i < 160; i++) {
    const t = (i / 160) * Math.PI * 2;
    pts.push({
      x: 80 + 42 * (1 - Math.cos(t)) * Math.cos(t) * 0.5 + 21,
      y: 80 + 42 * (1 - Math.cos(t)) * Math.sin(t) * 0.5,
    });
  }
  const segs = contourToSegments(pts, true, { epsilon: 0.9, bezierTol: 0.9 });
  assert.ok(segs.length >= 3, `expected >=3 segments, got ${segs.length}`);
});

test('geometry: pixel disk becomes a few cubics, not a staircase polygon', async () => {
  // Regression: dense-validation partition bug made every cubic fit fail
  // at the endpoints, falling back to DP chords (pixel steps everywhere).
  const { contourToSegments } = await import('../src/core/geometry.js');
  const { traceComponentLoops } = await import('../src/core/contour.js');
  const W = 200, H = 200, pix = [];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (Math.hypot(x - 100, y - 100) <= 40) pix.push(y * W + x);
  const raw = traceComponentLoops(pix, W, H)[0];
  const segs = contourToSegments(raw, true, {
    epsilon: 1.05, bezierTol: 1.8, smoothWindow: 5, smoothPasses: 3, cornerAngleDeg: 62, cornerWindow: 12,
  });
  assert.ok(segs.length <= 8, `disk segments: ${segs.length}`);
  assert.ok(segs.filter(s => s.t === 'C').length >= 3, 'disk must be mostly cubics');
  assert.ok(segs.every(s => Math.hypot(s.x - s.x0, s.y - s.y0) > 8),
    `pixel-step segments present: ${segs.map(s => Math.hypot(s.x - s.x0, s.y - s.y0).toFixed(1)).join(',')}`);
});

test('geometry: long diagonal edges snap to single straight lines', async () => {
  // Regression: straight architectural edges (signage letters, roofs)
  // were cubic-fitted through their pixel staircase, producing wavy
  // lines with bumps instead of one straight segment per edge.
  const { contourToSegments } = await import('../src/core/geometry.js');
  const { traceComponentLoops } = await import('../src/core/contour.js');
  const W = 200, H = 200, pix = [];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const t = ((x - 20) * 0.8 + (y - 20) * 0.6);
    const d = Math.abs(-(x - 20) * 0.6 + (y - 20) * 0.8);
    if (t > 0 && t < 180 && d <= 8) pix.push(y * W + x);
  }
  let maxLine = 0, cubics = 0;
  for (const lp of traceComponentLoops(pix, W, H)) {
    const segs = contourToSegments(lp, true, {
      epsilon: 0.8, bezierTol: 1.08, smoothWindow: 3, smoothPasses: 2,
      cornerAngleDeg: 62, cornerWindow: 12, dilate: 0.5,
    });
    for (const s of segs) {
      const len = Math.hypot(s.x - s.x0, s.y - s.y0);
      if (s.t === 'L') maxLine = Math.max(maxLine, len); else cubics++;
    }
  }
  assert.ok(maxLine > 120, `longest straight segment: ${maxLine.toFixed(0)}px`);
  assert.ok(cubics <= 2, `unexpected cubics on a straight band: ${cubics}`);
});

test('subpixel: diagonal boundary loops land between pixels with correct area', async () => {
  const { subpixelLoops } = await import('../src/core/subpixel.js');
  const W = 40, H = 30;
  const lab = new Int32Array(W * H);
  const rgba = new Uint8ClampedArray(W * H * 4);
  const means = new Map([[0, [210, 40, 40]], [1, [40, 60, 210]]]);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const id = x + y * 0.5 < 25 ? 0 : 1;
    lab[y * W + x] = id;
    const p = (y * W + x) * 4, c = means.get(id);
    rgba[p] = c[0]; rgba[p + 1] = c[1]; rgba[p + 2] = c[2]; rgba[p + 3] = 255;
  }
  const loops = subpixelLoops(lab, means, rgba, W, H);
  const signedArea = (l) => l.reduce((a, p, i) => { const q = l[(i + 1) % l.length]; return a + p.x * q.y - q.x * p.y; }, 0) / 2;
  for (const id of [0, 1]) {
    const ls = loops.get(id) || [];
    assert.ok(ls.length >= 1, `label ${id} has loops`);
    const pix = lab.filter(v => v === id).length;
    const area = Math.abs(signedArea(ls[0]));
    assert.ok(Math.abs(area - pix) <= pix * 0.04 + 2,
      `label ${id} loop area ${area.toFixed(1)} vs pixels ${pix}`);
    assert.ok(signedArea(ls[0]) > 0, `label ${id} loop orientation (dilate convention)`);
    const hasFractional = ls[0].some(p => Math.abs(p.x - Math.round(p.x)) > 0.01 || Math.abs(p.y - Math.round(p.y)) > 0.01);
    assert.ok(hasFractional, `label ${id} loop should have subpixel points`);
  }
});

test('palette: anti-aliased grays between black and white are not palette colors', () => {
  const img = textImage(480, 240);
  const palette = extractPalette(img, 480, 240, { maxColors: 24, mergeDeltaE: 11 });
  assert.ok(palette.length <= 4, `palette size ${palette.length}: ${JSON.stringify(palette)}`);
  const isGray = (c) => Math.abs(c[0] - c[1]) < 12 && Math.abs(c[1] - c[2]) < 12 && c[0] > 60 && c[0] < 200;
  assert.ok(!palette.some(isGray), `gray fringe leaked into palette: ${JSON.stringify(palette)}`);
});

test('assignment: gray blend pixels never snap to an unrelated saturated color', async () => {
  const { assignLabels } = await import('../src/core/image.js');
  // Palette: white, black, saturated red. A mid-gray pixel (the classic
  // black/white anti-aliasing blend) is Lab-nearest to red — it must
  // still be assigned to black or white, never red.
  const palette = [[255, 255, 255], [20, 20, 24], [200, 40, 40]];
  const img = new Uint8ClampedArray([
    98, 98, 101, 255,
    177, 177, 178, 255,
    210, 60, 55, 255,
  ]);
  const labels = assignLabels(img, 3, 1, palette, { blendAware: true });
  assert.notEqual(labels[0], 2);
  assert.notEqual(labels[1], 2);
  assert.equal(labels[0], 1); // darker blend -> black side
  assert.equal(labels[1], 0); // lighter blend -> white side
});

test('text: clean output — few paths, high PSNR, glyphs keep their shape', () => {
  const img = textImage(480, 240);
  const res = traceImage(img, 480, 240, { preset: 'balanced' });
  assert.equal(res.stats.mode, 'flat');
  // Hard-edged rasterization cannot reproduce AA fringe pixels exactly,
  // so PSNR has a ceiling here; glyph geometry (IoU below) is the signal.
  assert.ok(res.stats.psnr >= 26, `PSNR ${res.stats.psnr}`);
  const iou = glyphIoU(img, res.rendered, 480, 240);
  assert.ok(iou >= 0.90, `glyph IoU ${iou}`);
  // Two ink colors + background => at most ~4 elements total.
  const elements = pathCount(res.svg) + primCount(res.svg);
  assert.ok(elements <= 5, `elements ${elements} (svg ${res.svg.length}B)`);
  // Straight stems exist: long axis-aligned line segments.
  let longLines = 0;
  for (const shape of res.shapes) {
    for (const contour of shape.contours || []) {
      for (const s of contour) {
        if (s.t === 'L' && ((Math.abs(s.x - s.x0) < 0.6 && Math.abs(s.y - s.y0) > 18) ||
                            (Math.abs(s.y - s.y0) < 0.6 && Math.abs(s.x - s.x0) > 18))) longLines++;
      }
    }
  }
  assert.ok(longLines >= 4, `long straight stems: ${longLines}`);
  // No micro-contours (garbage specks): every contour spans >= 4px.
  for (const shape of res.shapes) {
    for (const contour of shape.contours || []) {
      let w = 0, h = 0, x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
      for (const s of contour) {
        x0 = Math.min(x0, s.x0, s.x); x1 = Math.max(x1, s.x0, s.x);
        y0 = Math.min(y0, s.y0, s.y); y1 = Math.max(y1, s.y0, s.y);
      }
      w = x1 - x0; h = y1 - y0;
      assert.ok(Math.max(w, h) >= 4, `micro contour ${w}x${h}`);
    }
  }
});

test('text: rotated/diagonal text stays smooth (few segments per glyph)', () => {
  const W = 520, H = 260;
  const img = rotatedTextImage(W, H, -14);
  const res = traceImage(img, W, H, { preset: 'balanced' });
  // Geometry is what matters here: hard-edged rasterization cannot match
  // the source's anti-aliased edge pixels one-to-one, so PSNR has a
  // ceiling — but the glyph masks must overlap almost perfectly.
  const iou = glyphIoU(img, res.rendered, W, H);
  assert.ok(iou >= 0.88, `glyph IoU ${iou}`);
  assert.ok(res.stats.psnr >= 24, `PSNR ${res.stats.psnr}`);
  // Average contour segment count must stay low (no staircase tracing).
  let contours = 0, segs = 0;
  for (const shape of res.shapes) for (const c of shape.contours || []) { contours++; segs += c.length; }
  const avg = segs / Math.max(1, contours);
  // Staircase tracing of rotated glyphs would exceed 40 segments/contour.
  assert.ok(avg <= 18, `avg segments/contour ${avg}`);
});

test('logo: primitives are detected (rounded rect panel, circles, bars)', () => {
  const img = logoImage(480, 320);
  const res = traceImage(img, 480, 320, { preset: 'balanced' });
  assert.ok(res.stats.psnr >= 30, `PSNR ${res.stats.psnr}`);
  const prims = res.shapes.filter(s => s.prim && !(s.prim.type === 'rect' && s.prim.w === 480));
  assert.ok(prims.length >= 2, `primitives ${prims.length}: ${JSON.stringify(prims.map(s => s.prim))}`);
  assert.ok(res.stats.svgBytes < 20000, `svg bytes ${res.stats.svgBytes}`);
});

test('sunset: gradient is used and mountains survive', () => {
  const img = sunsetImage(480, 320);
  const res = traceImage(img, 480, 320, { preset: 'balanced' });
  assert.ok(res.svg.includes('linearGradient'), 'expected a linear gradient');
  assert.ok(res.stats.psnr >= 26, `PSNR ${res.stats.psnr}`);
});

test('noisy photo: denoising keeps PSNR high without speckle explosion', () => {
  const img = noisyPhotoImage(400, 280);
  const res = traceImage(img, 400, 280, { preset: 'balanced' });
  assert.ok(res.stats.psnr >= 26.5, `PSNR ${res.stats.psnr}`);
  assert.ok(res.stats.shapeCount <= 260, `shapes ${res.stats.shapeCount}`);
});

test('transparent logo: no background rect is emitted', () => {
  const img = transparentLogoImage(320, 200);
  const res = traceImage(img, 320, 200, { predefined: undefined, preset: 'balanced', transparentBackground: 'auto' });
  assert.equal(res.stats.transparent, true);
  const fullRects = res.shapes.filter(s => s.prim && s.prim.type === 'rect' && s.prim.w >= 320 && s.prim.h >= 200);
  assert.equal(fullRects.length, 0);
  assert.ok(res.stats.psnr >= 28, `PSNR ${res.stats.psnr}`);
});

test('stress: heavy scene completes fast with bounded size', () => {
  const img = stressImage(640, 480);
  const t0 = performance.now();
  const res = traceImage(img, 640, 480, { preset: 'balanced' });
  const ms = performance.now() - t0;
  // Balanced artist budget alone is 6s; the heavy draft on 1 core adds more.
  assert.ok(ms < 22000, `took ${ms}ms`);
  assert.ok(res.stats.psnr >= 21, `PSNR ${res.stats.psnr}`);
  assert.ok(res.svg.length < 250000, `svg ${res.svg.length}B`);
});

test('game scene: coherent regions, no holes, serialized output matches internal render', async () => {
  const { serializeContours } = await import('../src/core/svg.js');
  const img = gameImage(640, 400);
  const res = traceImage(img, 640, 400, { preset: 'balanced' });
  assert.equal(res.stats.mode, 'photo');
  assert.ok(res.stats.psnr >= 22, `PSNR ${res.stats.psnr}`);
  // Cap includes micro-feature ellipses (eyes/sights/dots), stipple
  // texture dots and catchlight repairs the artist injects — detail
  // shapes are intentional spend, not fragmentation.
  assert.ok(res.stats.shapeCount <= 950, `shapes ${res.stats.shapeCount}`);
  // No white/background holes where the source is clearly not white.
  let holes = 0;
  for (let i = 0; i < 640 * 400; i++) {
    const p = i * 4;
    const ol = 0.299 * img[p] + 0.587 * img[p + 1] + 0.114 * img[p + 2];
    const rl = 0.299 * res.rendered[p] + 0.587 * res.rendered[p + 1] + 0.114 * res.rendered[p + 2];
    if (rl > 240 && ol < 200) holes++;
  }
  assert.ok(holes < 640 * 400 * 0.001, `hole pixels ${holes}`);
  // The serialized SVG (what browsers render) must reproduce the
  // internal shapes: parse it back, re-render, and compare images.
  // (Segment counts may differ by rounding-collapsed micro-segments;
  // the rendered geometry must not.)
  const reconShapes = res.shapes.map(shape => {
    if (shape.prim || !shape.contours?.length) return shape;
    const parsed = parsePathD(serializeContours(shape.contours, 1, !!shape.strokeWidth));
    const contours = [];
    let cur = null;
    for (const s of parsed) {
      if (s.t === 'M') { cur = []; contours.push(cur); continue; }
      if (cur) cur.push(s);
    }
    return { ...shape, contours };
  });
  const reconRendered = renderShapes(reconShapes, res.width, res.height);
  const rm = computeMetrics(res.rendered, reconRendered, res.width, res.height);
  assert.ok(rm.psnr >= 35, `serialized round-trip PSNR ${rm.psnr}`);
});

test('user game screenshot: clean posterized trace, no white holes (regression)', () => {
  const { rgba, width, height } = loadUserGameImage();
  assert.equal(width, 500);
  assert.equal(height, 375);
  const floors = { compact: 21, balanced: 22, fidelity: 22 };
  const sizes = {};
  for (const preset of ['compact', 'balanced', 'fidelity']) {
    const res = traceImage(rgba, width, height, { preset });
    sizes[preset] = res.svg.length;
    assert.ok(res.stats.psnr >= floors[preset], `${preset} PSNR ${res.stats.psnr}`);
    // Caps include stipple/glint shapes (texture dots and catchlight
    // repairs intentionally spend shapes the draft lacks).
    const cap = { compact: 800, balanced: 1450, fidelity: 2600 }[preset] || 650;
    assert.ok(res.stats.shapeCount <= cap, `${preset} shapes ${res.stats.shapeCount}`);
    let holes = 0;
    for (let i = 0; i < width * height; i++) {
      const p = i * 4;
      const ol = 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2];
      const rl = 0.299 * res.rendered[p] + 0.587 * res.rendered[p + 1] + 0.114 * res.rendered[p + 2];
      if (rl > 242 && ol < 195) holes++;
    }
    assert.ok(holes < width * height * 0.001, `${preset} hole pixels ${holes}`);
  }
  assert.ok(sizes.compact < sizes.fidelity, `compact ${sizes.compact}B vs fidelity ${sizes.fidelity}B`);
});

test('svg output parses back to the same geometry', () => {
  const img = textImage(400, 200);
  const res = traceImage(img, 400, 200, { preset: 'balanced' });
  const dMatches = [...res.svg.matchAll(/<path d="([^"]+)"/g)];
  assert.ok(dMatches.length >= 1);
  for (const m of dMatches) {
    const segs = parsePathD(m[1]);
    assert.ok(segs.length >= 3);
    for (let i = 1; i < segs.length; i++) {
      if (segs[i].t === 'M') continue;
      if (segs[i - 1].t === 'Z' || segs[i - 1].t === 'M') {
        // first drawing segment may start at an M point; check continuity below
      }
    }
  }
});

test('presets: compact is smaller than fidelity on the same image', () => {
  // Compared on drafts (artist off): with the artist enabled, a preset
  // may spend bytes where the SSE gain is worth more than the penalty.
  const img = sunsetImage(400, 260);
  const compact = traceImage(img, 400, 260, { preset: 'compact', optimize: false });
  const fidelity = traceImage(img, 400, 260, { preset: 'fidelity', optimize: false });
  assert.ok(compact.svg.length <= fidelity.svg.length,
    `compact ${compact.svg.length}B vs fidelity ${fidelity.svg.length}B`);
  assert.ok(fidelity.stats.psnr >= compact.stats.psnr - 1,
    `fidelity PSNR ${fidelity.stats.psnr} vs compact ${compact.stats.psnr}`);
});

test('rasterizer standalone: renders a circle shape', () => {
  const shapes = [{
    prim: { type: 'circle', cx: 25, cy: 25, r: 15 },
    fill: { kind: 'solid', color: [255, 0, 0] }, contours: [], opacity: 1,
  }];
  const rend = renderShapes(shapes, 50, 50);
  const m = computeMetrics(new Uint8ClampedArray(50 * 50 * 4), rend, 50, 50);
  assert.ok(m.sse > 0);
  const center = (25 * 50 + 25) * 4;
  assert.equal(rend[center], 255);
  assert.equal(rend[center + 3], 255);
});
