import { test } from 'node:test';
import assert from 'node:assert/strict';
import { traceImage } from '../src/core/trace.js';
import { optimizeShapes } from '../src/core/optimize.js';
import { renderShapes, computeMetrics } from '../src/core/raster.js';
import { buildSvg } from '../src/core/svg.js';
import { loadUserGameImage, textImage, denseArtImage, seededRandom } from './fixtures.js';
import { sharedBoundaryLoops } from '../src/core/contour.js';
import { mergeRegions, componentsToRegions } from '../src/core/segmentation.js';

test('artist: improves the real game screenshot draft within budget', () => {
  const { rgba, width, height } = loadUserGameImage();
  const draft = traceImage(rgba, width, height, { preset: 'balanced', optimize: false });
  // 6s (was 4s): AA trial renders + coverage maintenance cost more per
  // trial than the binary era; the intent (all operator classes fire
  // and PSNR improves within budget) is unchanged.
  const refined = traceImage(rgba, width, height, { preset: 'balanced', optimizeTimeMs: 6000 });
  const opt = refined.stats.optimize;
  assert.ok(opt, 'optimize stats present');
  assert.ok(opt.accepted > 100, `accepted edits ${opt.accepted}`);
  assert.ok(opt.finalLoss < opt.initialLoss, 'loss must improve');
  assert.ok(opt.colorRefits > 0, 'color refits must fire');
  assert.ok(opt.simplified > 0, 'simplification must fire');
  // Fidelity must genuinely improve; bytes may grow (vector detail is
  // cheap — injected features cost bytes but win back more SSE).
  assert.ok(refined.stats.psnr >= draft.stats.psnr + 0.3,
    `psnr ${refined.stats.psnr} vs draft ${draft.stats.psnr}`);
  // Micro-feature ellipses + tile-detail shapes (eyes/dots/tone patches)
  // are deliberate byte spend: ~1.8x bytes buys ~+3.5dB and visible detail.
  assert.ok(refined.svg.length <= draft.svg.length * 1.9,
    `bytes ${refined.svg.length} vs draft ${draft.svg.length}`);
});

test('artist: does not crook clean text', () => {
  const img = textImage(480, 240);
  const res = traceImage(img, 480, 240, { preset: 'balanced', optimizeTimeMs: 1200 });
  assert.equal(res.stats.mode, 'flat');
  assert.ok(res.stats.psnr >= 26, `PSNR ${res.stats.psnr}`);
  assert.ok(res.stats.shapeCount <= 6, `shapes ${res.stats.shapeCount}`);
});

test('artist unit: fixes a wrongly colored shape (refit or residual repaint)', () => {
  const W = 120, H = 80;
  const orig = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < W * H; i++) {
    const x = i % W, y = (i / W) | 0;
    const p = i * 4;
    const inside = x >= 20 && x < 80 && y >= 20 && y < 60;
    orig[p] = inside ? 220 : 255;
    orig[p + 1] = inside ? 40 : 255;
    orig[p + 2] = inside ? 40 : 255;
    orig[p + 3] = 255;
  }
  const shapes = [
    { prim: { type: 'rect', x: 0, y: 0, w: W, h: H, rx: 0 }, fill: { kind: 'solid', color: [255, 255, 255] }, contours: [], opacity: 1 },
    { prim: { type: 'rect', x: 20, y: 20, w: 60, h: 40, rx: 0 }, fill: { kind: 'solid', color: [220, 40, 40] }, contours: [], opacity: 1 },
    // Wrong color: covers the right half of the red rect.
    { prim: { type: 'rect', x: 50, y: 20, w: 30, h: 40, rx: 0 }, fill: { kind: 'solid', color: [40, 40, 220] }, contours: [], opacity: 1 },
  ];
  const rendered = renderShapes(shapes, W, H);
  const before = computeMetrics(orig, rendered, W, H);
  assert.ok(before.psnr < 25, `setup psnr ${before.psnr}`);
  const opt = optimizeShapes({
    shapes, rendered, origRgba: orig, W, H,
    cfg: { optimizeTimeMs: 1800, penaltyPerByte: 220, decimals: 1, gradients: true, simplifyEps: 0.9, simplifyEpsPhoto: 1.35 },
  });
  assert.ok(opt.stats.accepted > 0, 'artist should fix the blue rect (refit or injection)');
  assert.ok(opt.stats.colorRefits + opt.stats.injected > 0, 'refit or injection must fire');
  const after = computeMetrics(orig, opt.rendered, W, H);
  assert.ok(after.psnr > 35, `psnr after artist ${after.psnr}`);
});

test('artist unit: thin line detail becomes a true vector stroke', () => {
  const W = 160, H = 100;
  const orig = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const p = (y * W + x) * 4;
      // Distance to the line from (20,80) to (140,20).
      const dx = 120, dy = -60;
      const t = Math.max(0, Math.min(1, ((x - 20) * dx + (y - 80) * dy) / (dx * dx + dy * dy)));
      const dist = Math.hypot(x - (20 + dx * t), y - (80 + dy * t));
      const onLine = dist <= 1.2;
      orig[p] = onLine ? 30 : 245;
      orig[p + 1] = onLine ? 30 : 245;
      orig[p + 2] = onLine ? 40 : 245;
      orig[p + 3] = 255;
    }
  }
  const shapes = [
    { prim: { type: 'rect', x: 0, y: 0, w: W, h: H, rx: 0 }, fill: { kind: 'solid', color: [245, 245, 245] }, contours: [], opacity: 1 },
  ];
  const rendered = renderShapes(shapes, W, H);
  const before = computeMetrics(orig, rendered, W, H);
  const opt = optimizeShapes({
    shapes, rendered, origRgba: orig, W, H,
    cfg: { optimizeTimeMs: 1500, penaltyPerByte: 60, decimals: 1, gradients: true, simplifyEps: 0.9, simplifyEpsPhoto: 1.0, maxShapes: 50 },
  });
  assert.ok(opt.stats.strokes > 0, 'thin line should become a stroke shape');
  const after = computeMetrics(orig, opt.rendered, W, H);
  assert.ok(after.psnr > before.psnr + 6, `psnr ${before.psnr.toFixed(1)} -> ${after.psnr.toFixed(1)}`);
  const svg = buildSvg(opt.shapes, W, H, {});
  assert.match(svg, /stroke-width=/, 'svg must contain a real stroke');
});

test('artist unit: tiny dark dots on a face become ellipse features', () => {
  // Regression: eyes (2-4px dark dots) used to vanish — segmentation
  // absorbs them into skin and absolute-error seeding ranks them below
  // texture. The micro-feature pass must inject ellipse dots at them.
  const W = 160, H = 120;
  const orig = new Uint8ClampedArray(W * H * 4);
  const skin = [205, 140, 108], dot = [35, 22, 16];
  const dots = [[55, 48], [95, 48], [75, 78]]; // two eyes + mouth-ish dot
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const p = (y * W + x) * 4;
      let c = skin;
      for (const [dx, dy] of dots) {
        if (Math.hypot(x - dx, y - dy) <= 2.2) c = dot;
      }
      orig[p] = c[0]; orig[p + 1] = c[1]; orig[p + 2] = c[2]; orig[p + 3] = 255;
    }
  }
  const shapes = [
    { prim: { type: 'rect', x: 0, y: 0, w: W, h: H, rx: 0 }, fill: { kind: 'solid', color: skin.slice() }, contours: [], opacity: 1 },
  ];
  const rendered = renderShapes(shapes, W, H);
  const opt = optimizeShapes({
    shapes, rendered, origRgba: orig, W, H,
    cfg: { optimizeTimeMs: 2000, penaltyPerByte: 120, decimals: 1, gradients: true, simplifyEps: 0.9, simplifyEpsPhoto: 1.3, maxShapes: 50 },
  });
  assert.ok(opt.stats.features + (opt.stats.tiled || 0) >= 2,
    `micro features injected: features=${opt.stats.features} tiled=${opt.stats.tiled}`);
  for (const [dx, dy] of dots.slice(0, 2)) {
    const rp = (dy * W + dx) * 4;
    const lum = 0.2126 * opt.rendered[rp] + 0.7152 * opt.rendered[rp + 1] + 0.0722 * opt.rendered[rp + 2];
    assert.ok(lum < 110, `dot at (${dx},${dy}) not rendered dark (lum ${lum.toFixed(0)})`);
  }
});

test('posterize: dense 64-tone posterize reproduces a gradient faithfully', () => {
  // Posterize mode keeps palette tone bands unmerged (no RAG merging):
  // on smooth gradients it should beat the merged-palette path clearly.
  const W = 240, H = 160;
  const img = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const p = (y * W + x) * 4;
      const t = (x / W) * 0.7 + (y / H) * 0.3;
      let r = Math.round(240 * t + 15), g = Math.round(190 * t + 30), b = Math.round(120 * (1 - t) + 40);
      const d = Math.hypot(x - 170, y - 55);
      if (d < 22) { r = 30; g = 25; b = 20; }
      img[p] = r; img[p + 1] = g; img[p + 2] = b; img[p + 3] = 255;
    }
  }
  const res = traceImage(img, W, H, {
    preset: 'fidelity', segmentation: 'palette', posterize: true,
    maxColors: 64, minArea: 3, simplifyEpsPhoto: 0.5, optimizeTimeMs: 0,
  });
  // Posterize defaults are tuned for clean outlines (mergeDeltaE 4.5,
  // colour-gated cleanup at rmse<=10): ~29dB here vs ~24dB merged.
  assert.ok(res.stats.psnr >= 28, `posterize PSNR ${res.stats.psnr.toFixed(2)}`);
  assert.ok(res.stats.shapeCount >= 12, `posterize shapes ${res.stats.shapeCount}`);
});

test('shared boundary: loops tile the partition exactly (no gaps/overlaps)', () => {
  const W = 10, H = 8;
  const regionOf = new Int32Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      let id = x < 4 ? 0 : (y < x - 2 ? 1 : 2);
      if (x >= 5 && x < 7 && y >= 5 && y < 7) id = -1; // transparent hole
      regionOf[y * W + x] = id;
    }
  }
  const colors = [[220, 30, 30], [30, 200, 60], [40, 80, 220]];
  // epsilon 0: no simplification, loops must reproduce the partition
  // pixel-perfectly under the rasterizer.
  const byId = sharedBoundaryLoops(regionOf, W, H, 0);
  const shapes = [];
  for (let id = 0; id < 3; id++) {
    const loops = byId.get(id);
    assert.ok(loops && loops.length >= 1, `region ${id} has loops`);
    const contours = loops.map(lp => {
      const segs = [];
      for (let i = 0; i < lp.length; i++) {
        const a = lp[i], b = lp[(i + 1) % lp.length];
        if (a.x === b.x && a.y === b.y) continue;
        segs.push({ t: 'L', x0: a.x, y0: a.y, x: b.x, y: b.y });
      }
      return segs;
    }).filter(c => c.length >= 2);
    shapes.push({ fill: { kind: 'solid', color: colors[id] }, contours, prim: null, opacity: 1 });
  }
  const rendered = renderShapes(shapes, W, H);
  for (let i = 0; i < W * H; i++) {
    const p = i * 4, id = regionOf[i];
    if (id < 0) {
      assert.equal(rendered[p + 3], 0, `hole pixel ${i} must stay transparent`);
    } else {
      assert.deepEqual([rendered[p], rendered[p + 1], rendered[p + 2]], colors[id],
        `pixel ${i} must be region ${id} colour`);
      assert.equal(rendered[p + 3], 255);
    }
  }
});

test('posterize: shared boundaries make dense art near-lossless', () => {
  // Dense ink/gradient art: independently simplified neighbours leave
  // background hairlines on every shared edge (measured ~25dB). With
  // shared boundaries (posterize default) the same trace is ~35dB.
  const W = 320, H = 240;
  const img = denseArtImage(W, H);
  const close20 = (rend) => {
    let c = 0;
    for (let i = 0; i < W * H; i++) {
      const p = i * 4;
      if (Math.max(Math.abs(img[p] - rend[p]), Math.abs(img[p + 1] - rend[p + 1]), Math.abs(img[p + 2] - rend[p + 2])) <= 20) c++;
    }
    return 100 * c / (W * H);
  };
  const shared = traceImage(img, W, H, { preset: 'exact', posterize: true, optimizeTimeMs: 0 });
  assert.ok(shared.stats.psnr >= 33, `shared posterize PSNR ${shared.stats.psnr.toFixed(2)}`);
  assert.ok(close20(shared.rendered) >= 99.5, `shared close20 ${close20(shared.rendered).toFixed(2)}%`);
  const unshared = traceImage(img, W, H, { preset: 'exact', posterize: true, sharedBoundary: false, optimizeTimeMs: 0 });
  assert.ok(shared.stats.psnr >= unshared.stats.psnr + 4,
    `shared ${shared.stats.psnr.toFixed(2)}dB must beat unshared ${unshared.stats.psnr.toFixed(2)}dB clearly`);
});

test('posterize compact: much smaller file at a small fidelity cost', () => {
  // Extra noise makes thousands of tiny regions with distinct mean
  // colours; compact fill snapping collapses their paths by colour.
  const W = 320, H = 240;
  const img = denseArtImage(W, H);
  const rnd = seededRandom(777);
  const noisy = new Uint8ClampedArray(img);
  for (let i = 0; i < W * H; i++) {
    const p = i * 4, n = (rnd() - 0.5) * 24;
    noisy[p] = Math.max(0, Math.min(255, noisy[p] + n));
    noisy[p + 1] = Math.max(0, Math.min(255, noisy[p + 1] + n));
    noisy[p + 2] = Math.max(0, Math.min(255, noisy[p + 2] + n));
  }
  const full = traceImage(noisy, W, H, { preset: 'exact', posterize: true, optimizeTimeMs: 0 });
  const compact = traceImage(noisy, W, H, { preset: 'exact', posterize: true, posterizeCompact: true, optimizeTimeMs: 0 });
  assert.ok(compact.svg.length <= full.svg.length * 0.88,
    `compact bytes ${compact.svg.length} vs full ${full.svg.length}`);
  assert.ok(compact.stats.psnr >= full.stats.psnr - 1,
    `compact PSNR ${compact.stats.psnr.toFixed(2)} vs full ${full.stats.psnr.toFixed(2)}`);
});

test('mergeRegions: merging giant regions does not overflow the stack', () => {
  // Regression: doMerge used dst.pixels.push(...src.pixels); with a
  // ~300k-pixel background region that spread overflows the argument
  // stack (RangeError) — a dark-photo test image hit exactly this.
  const W = 600, H = 600;
  const rgba = new Uint8ClampedArray(W * H * 4);
  const labels = new Int32Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const p = (y * W + x) * 4;
      const left = x < W / 2;
      labels[y * W + x] = left ? 0 : 1;
      rgba[p] = left ? 30 : 44; rgba[p + 1] = left ? 30 : 44; rgba[p + 2] = left ? 34 : 48; rgba[p + 3] = 255;
    }
  }
  const { regionOf, regions } = componentsToRegions(labels, rgba, W, H);
  assert.equal(regions.length, 2);
  const merged = mergeRegions(regionOf, regions, rgba, W, H, {
    maxRegions: 1, mergeDeltaE: 999, maxSolidMSE: 1e9, maxGradientMSE: 1e9,
  });
  const alive = merged.regions.filter(r => r.alive);
  assert.equal(alive.length, 1, 'the two giant halves merge into one region');
  assert.equal(alive[0].pixels.length, W * H);
});

test('artist anneal: opt-in UCB1 burst runs and does not regress loss', () => {
  const img = textImage(320, 200);
  const greedy = traceImage(img, 320, 200, { preset: 'balanced', optimizeTimeMs: 5000, anneal: false });
  const annealed = traceImage(img, 320, 200, { preset: 'balanced', optimizeTimeMs: 5000, anneal: true });
  assert.ok(annealed.stats.optimize.annealEvals > 0, 'anneal burst evaluated edits');
  assert.ok(annealed.stats.psnr >= greedy.stats.psnr - 0.5,
    `annealed ${annealed.stats.psnr.toFixed(2)}dB vs greedy ${greedy.stats.psnr.toFixed(2)}dB at equal budget`);
});

test('artist: zero budget returns shapes untouched', () => {
  const img = textImage(200, 120);
  const draft = traceImage(img, 200, 120, { preset: 'balanced', optimize: false });
  const res = traceImage(img, 200, 120, { preset: 'balanced', optimizeTimeMs: 0 });
  assert.equal(res.stats.optimize, null);
  assert.equal(res.svg.length, draft.svg.length);
});
