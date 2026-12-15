// Tracing pipeline (deterministic — no random perturbation anywhere):
//
//  1. Downscale very large inputs (area-averaged).
//  2. Analyze the scene: flat / mixed / photo.
//  3. Median-denoise only when the image is genuinely noisy (never flat art).
//  4. Extract the true solid palette, rejecting anti-aliasing blends.
//  5. Snap every pixel to its nearest palette color.
//  6. Remove speckles/pinholes (tiny components -> dominant neighbour).
//  7. Refit palette colors from interior pixels (pure color, no fringe).
//  8. Flat art: regions = color components. Photos: greedy RAG merging.
//  9. Trace contours, simplify with corner-aware fitting (straight runs
//     become lines), detect rect/circle/ellipse primitives.
// 10. Fit fills (solid interior color, or gradient when it clearly wins).
// 11. Group disjoint same-color components into single compound paths.
// 12. Try a few simplification tolerances, render each with the software
//     rasterizer and keep the best by  loss = SSE + penaltyPerByte * bytes.
import { analyzeImage, extractPalette, assignLabels, refitPaletteColors, median3, boxBlur3, downscaleRgba, transparentFraction } from './image.js';
import { cleanupLabels, majoritySmooth, mergeRegions, splitPoorlyFitRegions, segmentFelzenszwalb, absorbSmallRegions, componentsToRegions, absorbTinyByColor } from './segmentation.js';
import { traceComponentLoops, sharedBoundaryLoops } from './contour.js';
import { contourToSegments, bboxOf } from './geometry.js';
import { subpixelLoops, makeCrossingFn } from './subpixel.js';
import { detectPrimitive } from './primitives.js';
import { fitRegionFill } from './fill.js';
import { buildSvg } from './svg.js';
import { renderShapes, computeMetrics } from './raster.js';
import { optimizeShapes } from './optimize.js';
import { rgbToHex, deltaE } from './color.js';

export const PRESETS = {
  balanced: {
    maxColorsFlat: 24, maxColorsPhoto: 48, maxRegions: 650,
    simplifyEps: 0.9, mergeDeltaE: 11, mergeDeltaEPhoto: 4, ragDeltaE: 6,
    minAreaScale: 1, gradients: true, decimals: 1,
    penaltyPerByte: 120, maxDimension: 1600, optimizeMs: 6000, maxShapes: 700, ragSolidMSE: 180, ragGradientMSE: 28, felzK: 190, splitMSE: 850, splitMinArea: 1200, simplifyEpsPhoto: 1.3,
  },
  compact: {
    maxColorsFlat: 16, maxColorsPhoto: 28, maxRegions: 280,
    simplifyEps: 1.6, mergeDeltaE: 12, mergeDeltaEPhoto: 6, ragDeltaE: 9,
    minAreaScale: 2.2, gradients: true, decimals: 1,
    penaltyPerByte: 450, maxDimension: 1200, optimizeMs: 1000, maxShapes: 350, ragSolidMSE: 220, ragGradientMSE: 35, felzK: 260, splitMSE: 1100, splitMinArea: 1500, simplifyEpsPhoto: 1.5,
  },
  fidelity: {
    maxColorsFlat: 48, maxColorsPhoto: 96, maxRegions: 1800,
    simplifyEps: 0.8, mergeDeltaE: 8, mergeDeltaEPhoto: 3, ragDeltaE: 3,
    minAreaScale: 0.6, gradients: true, decimals: 1,
    penaltyPerByte: 20, maxDimension: 2000, optimizeMs: 12000, maxShapes: 2200, ragSolidMSE: 80, ragGradientMSE: 18, felzK: 90, splitMSE: 400, splitMinArea: 400, simplifyEpsPhoto: 0.8, sharedBoundary: true,
  },
  exact: {
    maxColorsFlat: 64, maxColorsPhoto: 128, maxRegions: 1400,
    simplifyEps: 0.35, mergeDeltaE: 6, mergeDeltaEPhoto: 2.2, ragDeltaE: 4,
    minAreaScale: 0.35, gradients: true, decimals: 2,
    penaltyPerByte: 5, maxDimension: 0, optimizeMs: 15000, maxShapes: 1800, ragSolidMSE: 80, ragGradientMSE: 20, felzK: 70, splitMSE: 380, splitMinArea: 350, simplifyEpsPhoto: 0.8, sharedBoundary: true,
  },
};

export function resolveOptions(opts = {}) {
  const preset = PRESETS[opts.preset] ? opts.preset : 'balanced';
  const base = { ...PRESETS[preset], preset };
  const posterize = opts.posterize ?? false;
  // Dense posterize traces a 256-colour partition; shared boundaries are
  // what make it near-lossless (independently simplified neighbours
  // leave background hairlines along every edge). Both default together.
  // Quality presets (fidelity/exact) also default to shared boundaries
  // for photo tracing: boundaries are then simplified ONCE per region
  // pair, so the tiling is exact and coverage holes (dark dots on
  // faces) cannot be created by divergent neighbour simplification.
  // Measured cost on a 882×1568 selfie (fidelity): draft Cairo face
  // similarity equal to the fully optimized independent-contour result
  // at ~+45% final bytes; balanced/compact keep subpixel contours
  // (there the lattice chains lose more AA fidelity than they save).
  const sharedBoundary = opts.sharedBoundary ?? base.sharedBoundary ?? posterize;
  // Compact posterize trades a little fidelity for smaller files:
  // looser fill snapping (same-fill grouping collapses the path count
  // from ~10k to ~1-3k). Measured frontier (Cairo close20): ~98% at
  // ~0.7x bytes vs defaults; the remaining bytes are segment
  // coordinates, which only yield to stronger cleanup at a steep
  // fidelity cost (boundary eps trades ~1pt per -5% bytes here).
  const posterizeCompact = posterize && (opts.posterizeCompact ?? false);
  let optimizeTimeMs = opts.optimizeTimeMs ?? (opts.optimize === false ? 0 : base.optimizeMs ?? 2000);
  if (posterize && sharedBoundary && opts.optimizeTimeMs == null && opts.optimize !== false) {
    // The artist's trials cannot improve an already near-lossless dense
    // trace (measured: 90s, zero accepted edits on 27k shapes), so cap
    // the default budget instead of burning it.
    optimizeTimeMs = Math.min(optimizeTimeMs, 4000);
  }
  return {
    ...base,
    maxColors: opts.maxColors ?? (posterize ? 256 : null),
    // Posterize merges near-duplicate palette entries (deltaE 4.5):
    // the fringe spectrum consolidates into longer comps instead of
    // thousands of 1-6px fragments along edges.
    mergeDeltaEPhoto: opts.mergeDeltaEPhoto ?? (posterize ? 4.5 : base.mergeDeltaEPhoto),
    maxRegions: opts.maxRegions ?? base.maxRegions,
    simplifyEps: opts.simplifyEps ?? base.simplifyEps,
    minArea: opts.minArea ?? null,
    gradients: opts.gradients ?? base.gradients,
    decimals: opts.decimals ?? base.decimals,
    penaltyPerByte: opts.penaltyPerByte ?? base.penaltyPerByte,
    felzK: opts.felzK ?? base.felzK ?? 220,
    simplifyEpsPhoto: opts.simplifyEpsPhoto ?? opts.simplifyEps ?? base.simplifyEpsPhoto ?? 1.35,
    ragSolidMSE: opts.ragSolidMSE ?? base.ragSolidMSE,
    ragGradientMSE: opts.ragGradientMSE ?? base.ragGradientMSE,
    ragDeltaE: opts.ragDeltaE ?? base.ragDeltaE,
    splitMSE: opts.splitMSE ?? base.splitMSE ?? 500,
    splitMinArea: opts.splitMinArea ?? base.splitMinArea ?? 600,
    segmentation: opts.segmentation ?? 'auto',
    optimizeTimeMs,
    maxShapes: opts.maxShapes ?? base.maxShapes ?? Infinity,
    maxDimension: opts.maxDimension ?? base.maxDimension,
    transparentBackground: opts.transparentBackground ?? 'auto', // 'auto'|'always'|'never'
    posterize,
    // Posterize cleanup defaults tuned for clean wireframes (few
    // 1-6px fringe fragments) while staying >=99% close20 on dense
    // art; stricter fidelity is available via the opts below.
    posterizeCleanMinArea: opts.posterizeCleanMinArea ?? 20,
    posterizeCleanRmse: opts.posterizeCleanRmse ?? 10,
    posterizeCleanSpeckArea: opts.posterizeCleanSpeckArea ?? 2,
    posterizeCleanSpeckRmse: opts.posterizeCleanSpeckRmse ?? 16,
    paletteFills: opts.paletteFills ?? (posterize && sharedBoundary),
    paletteFillSnapRmse: opts.paletteFillSnapRmse ?? (posterizeCompact ? 12 : 5),
    fillSnapRmse: opts.fillSnapRmse ?? null, // felz solid-fill snap for grouping (null = off)
    posterizeCompact,
    dilate: opts.dilate ?? null,
    dilateFlat: opts.dilateFlat ?? false,
    dilateScale: opts.dilateScale ?? null,
    dilateMin: opts.dilateMin ?? null,
    sharedBoundary,
    sharedEps: opts.sharedEps ?? 0.35,
    sharedSmoothPasses: opts.sharedSmoothPasses ?? 0,
    sharedSubpixel: opts.sharedSubpixel ?? null, // subpixel shared chains (null = preset auto)
    sharedAdaptiveEps: opts.sharedAdaptiveEps ?? false,
    anneal: opts.anneal ?? null, // stochastic UCB1 annealing burst (opt-in, see optimize.js)
    smoothPasses: opts.smoothPasses ?? null,
    subpixel: opts.subpixel ?? null,
    layered: opts.layered ?? null,
    candidates: opts.candidates ?? true,
  };
}

function autoMinArea(N, mode, cfg) {
  const perMode = mode === 'flat' ? 0.000025 : mode === 'mixed' ? 0.00005 : 0.00009;
  const v = Math.round(N * perMode * cfg.minAreaScale);
  // Photo floor: on small photos the proportional threshold drops to
  // ~18px and hair/shading fragments survive as visible dot fields;
  // a size-scaled floor (capped at 40px) absorbs them without
  // flattening small synthetic scenes (larger canvases already
  // exceed it via the proportional term).
  const floor = mode === 'flat' ? 4 : Math.min(40, Math.max(4, Math.round(N * 0.00018)));
  return Math.min(240, Math.max(floor, v));
}

/** Majority label along the image border (the background color/region). */
function borderModeOf(map, W, H, count) {
  const counts = new Map();
  const bump = (v) => { if (v >= 0) counts.set(v, (counts.get(v) || 0) + 1); };
  for (let x = 0; x < W; x++) { bump(map[x]); bump(map[(H - 1) * W + x]); }
  for (let y = 0; y < H; y++) { bump(map[y * W]); bump(map[y * W + W - 1]); }
  let best = -1, bestN = -1;
  for (const [v, n] of counts) { if (n > bestN) { bestN = n; best = v; } }
  return best;
}

/**
 * Trace an RGBA image to SVG.
 * @returns {{svg, shapes, rendered, workRgba, width, height,
 *            originalWidth, originalHeight, palette, stats}}
 */
export function traceImage(rgbaIn, W, H, opts = {}) {
  const t0 = performance.now();
  const cfg = resolveOptions(opts);
  const prog = (s) => { try { opts.onProgress?.(s); } catch { /* progress is cosmetic */ } };
  const stageMs = {};
  const origW = W, origH = H;

  // 1. Downscale.
  let workW = W, workH = H, workOrig = rgbaIn;
  if (cfg.maxDimension > 0 && Math.max(W, H) > cfg.maxDimension) {
    const s = cfg.maxDimension / Math.max(W, H);
    workW = Math.max(1, Math.round(W * s));
    workH = Math.max(1, Math.round(H * s));
    workOrig = downscaleRgba(rgbaIn, W, H, workW, workH);
  }
  const N = workW * workH;

  // Adaptive coordinate precision: integer coordinates buy ~30% file
  // size for <0.4dB at any canvas size (measured: 1024px portrait,
  // balanced decimals 1->0 = -35% bytes at -0.3pt face similarity,
  // within run noise). Presets with <=1 decimal therefore always use
  // integers; finer presets (exact, 2 decimals) keep 2 below 1100px
  // and cap at 1 above it.
  {
    const maxSide = Math.max(workW, workH);
    if (cfg.decimals <= 1) cfg.decimals = 0;
    else if (maxSide >= 1100) cfg.decimals = 1;
  }

  // 2. Analyze.
  let t = performance.now();
  prog('Analyzing image');
  const analysis = analyzeImage(workOrig, workW, workH);
  stageMs.analyze = performance.now() - t;
  // Posterize is defined on the dense photo-palette branch (colour-
  // gated cleanup, shared boundaries); on flat-classified images
  // (e.g. product shots whose smooth gradients pass the flat test)
  // it must not silently fall through to the flat palette path.
  const mode = (cfg.posterize && analysis.mode === 'flat') ? 'photo' : analysis.mode;
  // Preset shared-boundary defaults apply to photo tracing only;
  // flat art keeps its exact pixel-lattice loops (glyph corners must
  // not go through chain DP) unless explicitly requested.
  if (mode === 'flat' && opts.sharedBoundary == null) cfg.sharedBoundary = false;
  // Layered fills default ON for flat art (clean logos/text: gap specks
  // on transparent grounds are the visible defect there); photo keeps
  // the partition (measured mixed there) unless explicitly requested.
  const layered = cfg.layered === null ? mode === 'flat' : cfg.layered;
  prog('Segmenting');

  // 3. Denoise only for noisy non-flat images.
  t = performance.now();
  let work = workOrig;
  // Denoise tiers: painterly texture (noise ~6) must NOT be medianed —
  // a 3x3 median erases 2-3px features (eyes, mouth, barrel lines).
  if (mode !== 'flat' && analysis.noise > 12) {
    work = median3(workOrig, workW, workH);
    if (analysis.noise > 20) work = boxBlur3(median3(work, workW, workH), workW, workH);
  }
  stageMs.denoise = performance.now() - t;

  const transFrac = transparentFraction(workOrig, workW, workH);
  const transparent = cfg.transparentBackground === 'always' ||
    (cfg.transparentBackground === 'auto' && transFrac > 0.01);

  let minArea = cfg.minArea ?? autoMinArea(N, mode, cfg);
  // Noisy photos: speckled islands need a larger absorption area.
  if (cfg.minArea == null && mode !== 'flat' && analysis.noise > 10) {
    minArea = Math.max(minArea, Math.round(N * 0.00035));
  }

  let labels = null;
  let palette = null;
  let regionOf, regions;
  // Photo/game path choice: images with many strong edges (objects,
  // sprites, textures, HUD) need coherent graph regions; smooth color
  // fields (photo gradients, noisy scans) are better posterized by the
  // palette path. Flat art always uses the palette path. Edge density is
  // measured on the denoised image — raw noise would look like edges.
  const strongEdges = (() => {
    if (mode === 'flat') return 0;
    const step = Math.max(1, Math.floor((workW * workH) / 120000));
    let strong = 0, sampled = 0;
    for (let i = 0; i < workW * workH; i += step) {
      const x = i % workW;
      if (x >= workW - 1) continue;
      const p = i * 4, q = p + 4;
      if (work[p + 3] < 128 || work[q + 3] < 128) continue;
      const dr = work[q] - work[p], dg = work[q + 1] - work[p + 1], db = work[q + 2] - work[p + 2];
      if (dr * dr + dg * dg + db * db > 900) strong++;
      sampled++;
    }
    return sampled ? strong / sampled : 0;
  })();
  const segStrategy = (cfg.segmentation && cfg.segmentation !== 'auto')
    ? cfg.segmentation
    // Posterize is defined on the palette partition; without this it
    // would silently fall through to Felzenszwalb on edge-rich images.
    : (cfg.posterize ? 'palette' : (mode !== 'flat' && strongEdges >= 0.012 ? 'felz' : 'palette'));

  if (mode === 'flat') {
    // 4-5. Palette + blend-aware pixel assignment.
    t = performance.now();
    const maxColors = cfg.maxColors ?? cfg.maxColorsFlat;
    const palette0 = extractPalette(work, workW, workH, {
      maxColors, mergeDeltaE: cfg.mergeDeltaE, minCoverage: 0.0004, blendTolerance: 22,
    });
    labels = assignLabels(work, workW, workH, palette0, { blendAware: palette0.length <= 40 });
    stageMs.palette = performance.now() - t;

    // Absorb near-background palette colors (JPEG smudge tints on flat
    // grounds) into the background label: a near-black reddish tint on a
    // black ground otherwise becomes hundreds of traced blob regions.
    if (!transparent && palette0.length > 1) {
      const bg0 = borderModeOf(labels, workW, workH, palette0.length);
      if (bg0 >= 0) {
        const bgCol = palette0[bg0];
        const remap = new Int32Array(palette0.length);
        let changed = false;
        for (let l = 0; l < palette0.length; l++) {
          remap[l] = (l !== bg0 && deltaE(palette0[l], bgCol) < 20) ? bg0 : l;
          if (remap[l] !== l) changed = true;
        }
        if (changed) {
          for (let i = 0; i < labels.length; i++) if (labels[i] >= 0) labels[i] = remap[labels[i]];
        }
      }
    }

    // 6. Despeckle + spike smoothing.
    t = performance.now();
    labels = cleanupLabels(labels, workW, workH, Math.round(minArea));
    labels = majoritySmooth(labels, workW, workH);
    stageMs.cleanup = performance.now() - t;

    // 7. Pure interior colors.
    palette = refitPaletteColors(labels, palette0, work, workW, workH);

    // 8. Regions = color components (no merging: the palette is exact).
    t = performance.now();
    ({ regionOf, regions } = componentsToRegions(labels, work, workW, workH));
    stageMs.segment = performance.now() - t;
  } else if (segStrategy === 'felz') {
    // Photo / game-art path: Felzenszwalb graph segmentation keeps
    // textured and gradient areas in coherent regions (palette
    // posterization shatters them into torn islands), then guarded
    // RAG merging consolidates regions that a solid or 1-D gradient
    // fill can explain well.
    t = performance.now();
    let segLabels = segmentFelzenszwalb(work, workW, workH, { k: cfg.felzK ?? 220 });
    stageMs.palette = performance.now() - t;

    t = performance.now();
    segLabels = cleanupLabels(segLabels, workW, workH,
      cfg.minArea != null ? cfg.minArea : Math.min(Math.round(minArea), 6));
    if (analysis.noise > 8) segLabels = majoritySmooth(segLabels, workW, workH);
    stageMs.cleanup = performance.now() - t;

    t = performance.now();
    const base = componentsToRegions(segLabels, work, workW, workH);
    // Split regions a single fill cannot explain (e.g. sky glued to the
    // sun through its halo) BEFORE merging, so the merge cap and guards
    // still apply to the pieces and region counts stay bounded.
    let split1 = splitPoorlyFitRegions(base.regionOf, base.regions, work, workW, workH, {
      mseThreshold: cfg.splitMSE ?? 500,
      minArea: cfg.splitMinArea ?? 600,
    });
    ({ regionOf, regions } = mergeRegions(split1.regionOf, split1.regions, work, workW, workH, {
      maxRegions: cfg.maxRegions,
      mergeDeltaE: cfg.ragDeltaE,
      maxSolidMSE: cfg.ragSolidMSE ?? 300,
      maxGradientMSE: cfg.ragGradientMSE ?? 80,
      maxForcedWard: cfg.penaltyPerByte * 600,
    }));
    ({ regionOf, regions } = absorbSmallRegions(regionOf, regions, workW, workH, cfg.minArea != null ? cfg.minArea : Math.max(5, Math.round(minArea * 0.35))));
    stageMs.segment = performance.now() - t;

    // Palette for stats/swatches: dominant region mean colors by area.
    const byArea = [...regions].sort((a, b) => b.area - a.area).slice(0, 24);
    palette = byArea.map(r => [
      Math.round(r.sumR / Math.max(1, r.area)),
      Math.round(r.sumG / Math.max(1, r.area)),
      Math.round(r.sumB / Math.max(1, r.area)),
    ]);
    labels = segLabels;
  } else if (segStrategy === 'palette') {
    // Smooth/photo path: palette posterization + guarded RAG merging.
    // Best for smooth color fields (photo gradients, noisy scans) where
    // graph segmentation would glue everything into a few huge regions.
    t = performance.now();
    const maxColors = cfg.maxColors ?? cfg.maxColorsPhoto;
    const palette0 = extractPalette(work, workW, workH, {
      maxColors, mergeDeltaE: cfg.mergeDeltaEPhoto ?? 4, minCoverage: 0.00005, blendTolerance: 0,
    });
    labels = assignLabels(work, workW, workH, palette0);
    stageMs.palette = performance.now() - t;

    t = performance.now();
    if (cfg.posterize) {
      // Dense posterize keeps tone bands and AA fringe exact: absorb
      // tiny components only into a neighbour whose colour explains
      // their actual pixels (contact-majority cleanup measured -19dB
      // on dense-edge art). Palette colours stay as extracted.
      labels = absorbTinyByColor(labels, work, workW, workH, palette0, {
        minArea: cfg.posterizeCleanMinArea, maxRmse: cfg.posterizeCleanRmse,
        speckArea: cfg.posterizeCleanSpeckArea, speckRmse: cfg.posterizeCleanSpeckRmse,
      });
      palette = palette0;
    } else {
      labels = cleanupLabels(labels, workW, workH, Math.round(minArea));
      labels = majoritySmooth(labels, workW, workH);
      if (analysis.noise > 8) labels = majoritySmooth(labels, workW, workH);
      palette = refitPaletteColors(labels, palette0, work, workW, workH);
    }
    stageMs.cleanup = performance.now() - t;

    t = performance.now();
    const baseP = componentsToRegions(labels, work, workW, workH);
    if (cfg.posterize) {
      // Dense posterize mode: keep palette components as-is (the colour-
      // gated cleanup above already removed explainable specks; what
      // remains <3px is fringe/detail pixels, not garbage). No RAG
      // merging / splitting — tone bands stay exact.
      ({ regionOf, regions } = absorbSmallRegions(baseP.regionOf, baseP.regions, workW, workH, 1));
    } else {
      let splitP = splitPoorlyFitRegions(baseP.regionOf, baseP.regions, work, workW, workH, {
        mseThreshold: cfg.splitMSE ?? 500,
        minArea: cfg.splitMinArea ?? 600,
      });
      ({ regionOf, regions } = mergeRegions(splitP.regionOf, splitP.regions, work, workW, workH, {
        maxRegions: cfg.maxRegions,
        mergeDeltaE: cfg.ragDeltaE,
        maxSolidMSE: cfg.ragSolidMSE ?? 300,
        maxGradientMSE: cfg.ragGradientMSE ?? 80,
        maxForcedWard: cfg.penaltyPerByte * 600,
      }));
      ({ regionOf, regions } = absorbSmallRegions(regionOf, regions, workW, workH, cfg.minArea != null ? cfg.minArea : Math.max(5, Math.round(minArea * 0.35))));
    }
    stageMs.segment = performance.now() - t;
  }

  // Background: palette label (flat) or region (photo) dominating the border.
  let bgLabel = -1, bgRegionId = -1;
  if (!transparent) {
    if (mode === 'flat') bgLabel = borderModeOf(labels, workW, workH);
    bgRegionId = borderModeOf(regionOf, workW, workH);
  }
  const isBgRegion = (r) => {
    if (transparent) return false;
    if (mode === 'flat') return r.label === bgLabel;
    return r.id === bgRegionId;
  };

  // Shared-boundary loops (optional): boundaries are extracted and
  // simplified once per region PAIR, so neighbours share the exact same
  // polyline — no hairline gaps or overlaps along shared edges.
  // Subpixel variant: chain vertices are colour-interpolated crossings
  // (pairwise consistent) instead of lattice corners — same exact
  // tiling with subpixel boundary placement at photo-scale eps.
  // Explicit opt-in only: measured against the defaults, shared
  // subpixel chains lose Cairo similarity (DP chords on raw crossings
  // vs smoothed+cubic independent contours) on every preset tested;
  // their value is the anchored exact-tiling guarantee.
  const useSharedSubpixel = cfg.sharedBoundary && !cfg.posterize && mode !== 'flat'
    && cfg.sharedSubpixel === true;
  let sharedById = null;
  if (cfg.sharedBoundary) {
    let sharedMeans = null;
    if (cfg.sharedAdaptiveEps || useSharedSubpixel) {
      sharedMeans = new Map();
      for (const r of regions) {
        if (r.area > 0 && Number.isFinite(r.sumR)) sharedMeans.set(r.id, [r.sumR / r.area, r.sumG / r.area, r.sumB / r.area]);
      }
    }
    const crossFn = useSharedSubpixel ? makeCrossingFn(regionOf, sharedMeans, work, workW, workH) : null;
    const sharedEpsEff = (useSharedSubpixel && opts.sharedEps == null)
      ? (cfg.simplifyEpsPhoto ?? cfg.sharedEps)
      : cfg.sharedEps;
    sharedById = sharedBoundaryLoops(regionOf, workW, workH, sharedEpsEff, sharedMeans, cfg.sharedSmoothPasses ?? 0, crossFn);
  }

  // Subpixel loops (optional): marching-squares contours interpolated by
  // color distance — boundaries land between pixels where colors mix,
  // instead of snapping to the pixel grid.
  let subpixelById = null;
  const useSubpixel = cfg.subpixel === null ? (mode !== 'flat' && N <= 2600000) : cfg.subpixel;
  if (useSubpixel && mode !== 'flat' && !sharedById) {
    const means = new Map();
    for (const r of regions) {
      if (r.area > 0 && Number.isFinite(r.sumR)) means.set(r.id, [r.sumR / r.area, r.sumG / r.area, r.sumB / r.area]);
    }
    subpixelById = subpixelLoops(regionOf, means, work, workW, workH);
  }

  // Layered fills (optional): a region's silhouette is filled where the
  // enclosed hole belongs to a SMALLER region (drawn later, on top).
  // Simplification gaps along shared boundaries then show the neighbor
  // color underneath instead of background/transparent specks, and a
  // shape passing under an occluder stays one figure.
  const areaById = layered ? new Map(regions.map(r => [r.id, r.area])) : null;
  const regionsById = layered ? new Map(regions.map(r => [r.id, r])) : null;
  const layeredFillPixels = (r) => {
    const bb = r.bbox;
    const x0 = Math.max(0, bb.x - 1), y0 = Math.max(0, bb.y - 1);
    const x1 = Math.min(workW - 1, bb.x + bb.w), y1 = Math.min(workH - 1, bb.y + bb.h);
    const gw = x1 - x0 + 1, gh = y1 - y0 + 1;
    const seen = new Uint8Array(gw * gh);
    const stack = [];
    const seed = (x, y) => {
      const li = (y - y0) * gw + (x - x0);
      if (seen[li] || regionOf[y * workW + x] === r.id) return;
      seen[li] = 1; stack.push(li);
    };
    for (let x = x0; x <= x1; x++) { seed(x, y0); seed(x, y1); }
    for (let y = y0; y <= y1; y++) { seed(x0, y); seed(x1, y); }
    while (stack.length) {
      const li = stack.pop();
      const lx = li % gw, ly = (li / gw) | 0;
      const x = lx + x0, y = ly + y0;
      const nb = [[x + 1, y], [x - 1, y], [x, y + 1], [x, y - 1]];
      for (const [nx, ny] of nb) {
        if (nx < x0 || ny < y0 || nx > x1 || ny > y1) continue;
        const nli = (ny - y0) * gw + (nx - x0);
        if (seen[nli] || regionOf[ny * workW + nx] === r.id) continue;
        seen[nli] = 1; stack.push(nli);
      }
    }
    const filled = [...r.pixels];
    const addedIds = new Set();
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const li = (y - y0) * gw + (x - x0);
        if (seen[li]) continue;
        const p = y * workW + x;
        const id = regionOf[p];
        if (id === r.id || id < 0 || id === bgRegionId) continue;
        // Background-colored enclosed components (letter counters are
        // their own white components) are TRUE holes — never fill them.
        const rr = regionsById.get(id);
        if (rr && bgLabel >= 0 && rr.label === bgLabel) continue;
        if ((areaById.get(id) ?? Infinity) < r.area) { filled.push(p); addedIds.add(id); }
      }
    }
    return { filled, addedIds: [...addedIds] };
  };

  // Pre-compute per-region loops / fill / primitive once (reused per variant).
  t = performance.now();
  const regionData = [];
  // Layered + subpixel: drop hole loops whose interior belongs only to
  // smaller regions (they'll be drawn on top later) — the filled
  // silhouette underneath then shows through simplification gaps.
  const pointInLoop = (px, py, loop) => {
    let inside = false;
    for (let i = 0, j = loop.length - 1; i < loop.length; j = i++) {
      const xi = loop[i].x, yi = loop[i].y, xj = loop[j].x, yj = loop[j].y;
      if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  };
  const filterLayeredLoops = (r, loops) => {
    if (!loops || loops.length < 2) return loops;
    const areas = loops.map(l => {
      let a = 0;
      for (let i = 0; i < l.length; i++) { const p = l[i], q = l[(i + 1) % l.length]; a += p.x * q.y - q.x * p.y; }
      return Math.abs(a / 2);
    });
    const outerIdx = areas.indexOf(Math.max(...areas));
    return loops.filter((l, i) => {
      if (i === outerIdx) return true;
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const p of l) { if (p.x < x0) x0 = p.x; if (p.y < y0) y0 = p.y; if (p.x > x1) x1 = p.x; if (p.y > y1) y1 = p.y; }
      let anyInside = false;
      for (let y = Math.floor(y0); y <= Math.floor(y1); y++) {
        for (let x = Math.floor(x0); x <= Math.floor(x1); x++) {
          if (x < 0 || y < 0 || x >= workW || y >= workH) continue;
          if (!pointInLoop(x + 0.5, y + 0.5, l)) continue;
          anyInside = true;
          const id = regionOf[y * workW + x];
          if (id < 0 || (areaById.get(id) ?? Infinity) >= r.area) return true;
        }
      }
      return !anyInside;
    });
  };

  for (const r of regions) {
    if (isBgRegion(r)) continue;
    const sharedLoops = sharedById ? sharedById.get(r.id) : null;
    const lf = layered && !sharedLoops ? layeredFillPixels(r) : null;
    const tracePixels = lf ? lf.filled : r.pixels;
    const addedIds = lf ? lf.addedIds : [];
    let loops = sharedLoops || null;
    if (!loops && subpixelById && subpixelById.get(r.id)) {
      loops = layered ? filterLayeredLoops(r, subpixelById.get(r.id)) : subpixelById.get(r.id);
    }
    if (!loops || !loops.length) loops = traceComponentLoops(tracePixels, workW, workH);
    if (!loops.length) continue;
    let fill;
    if (mode === 'flat' || (cfg.paletteFills && palette && r.label >= 0 && palette[r.label])) {
      const pc = palette[r.label];
      // Snap to the palette colour when the region mean is close to it:
      // most regions share one of few palette fills, so same-colour
      // grouping collapses thousands of paths into tens (measured
      // -35..-45% bytes) at a small fill-accuracy cost. Regions whose
      // mean is far from the palette entry keep their exact mean.
      let color = pc;
      if (mode !== 'flat' && cfg.paletteFillSnapRmse < 999 && r.area > 0 && Number.isFinite(r.sumR)) {
        const mr = r.sumR / r.area, mg = r.sumG / r.area, mb = r.sumB / r.area;
        const rmse = Math.sqrt(((mr - pc[0]) ** 2 + (mg - pc[1]) ** 2 + (mb - pc[2]) ** 2) / 3);
        if (rmse > cfg.paletteFillSnapRmse) color = [Math.round(mr), Math.round(mg), Math.round(mb)];
      }
      fill = { kind: 'solid', color };
    } else {
      fill = fitRegionFill(r.pixels, work, workW, workH, { gradients: cfg.gradients });
      // Optional felz fill snapping: snap a solid fill to the nearest
      // palette colour within RMSE so same-colour grouping can merge
      // paths (per-shape overhead saved; segment data unchanged).
      // The optimizer's exact colour refit re-expands fills that earn
      // it, so grouping survives while accuracy returns where it pays.
      if (fill.kind === 'solid' && cfg.fillSnapRmse != null && palette && palette.length) {
        let best = null, bestD = Infinity;
        for (const pc of palette) {
          if (!pc) continue;
          const d = (fill.color[0] - pc[0]) ** 2 + (fill.color[1] - pc[1]) ** 2 + (fill.color[2] - pc[2]) ** 2;
          if (d < bestD) { bestD = d; best = pc; }
        }
        if (best && Math.sqrt(bestD / 3) <= cfg.fillSnapRmse) fill = { kind: 'solid', color: [best[0], best[1], best[2]] };
      }
    }
    let prim = null;
    if (!sharedLoops && loops.length === 1) {
      prim = detectPrimitive(tracePixels, r.bbox, workW, workH);
    }
    // Shared-boundary loops are already simplified (once per boundary,
    // with junctions pinned); convert straight to line segments.
    let contoursDirect = null;
    if (sharedLoops) {
      contoursDirect = [];
      for (const lp of sharedLoops) {
        const pts2 = [];
        for (const p of lp) {
          const q = pts2[pts2.length - 1];
          if (!q || q.x !== p.x || q.y !== p.y) pts2.push(p);
        }
        if (pts2.length > 1 && pts2[0].x === pts2[pts2.length - 1].x && pts2[0].y === pts2[pts2.length - 1].y) pts2.pop();
        if (pts2.length < 2) continue;
        const segs = [];
        for (let i = 0; i < pts2.length; i++) {
          const a = pts2[i], b = pts2[(i + 1) % pts2.length];
          segs.push({ t: 'L', x0: a.x, y0: a.y, x: b.x, y: b.y });
        }
        if (segs.length >= 2) contoursDirect.push(segs);
      }
      if (!contoursDirect.length) contoursDirect = null;
    }
    regionData.push({ region: r, loops, fill, prim, addedIds, contoursDirect });
  }
  if (layered) regionData.sort((a, b) => b.region.area - a.region.area);
  stageMs.trace = performance.now() - t;

  // Background fill (full-canvas rect painted first; every other pixel is
  // covered by a real region on top, so this is exact for opaque images).
  let bgFill = null;
  if (!transparent) {
    if (mode === 'flat') {
      bgFill = { kind: 'solid', color: palette[bgLabel] || [0, 0, 0] };
    } else {
      const bgRegion = regions.find(r => r.id === bgRegionId);
      bgFill = bgRegion
        ? fitRegionFill(bgRegion.pixels, work, workW, workH, { gradients: cfg.gradients })
        : { kind: 'solid', color: palette[bgLabel] || [0, 0, 0] };
    }
  }

  const buildShapes = (epsScale) => {
    const baseDilate = cfg.dilate ?? (mode === 'flat' ? 0 : 0.5);
    const makeRegionContours = (rd, grow = null) => {
      const dilateBoost = grow?.boost ?? 0;
      // Tolerance adapts to glyph size: tiny marks keep their shape,
      // large shapes get the full simplification budget.
      const bb = bboxOf(rd.loops[0] || []);
      const minDim = Math.max(bb.w, bb.h) > 0 ? Math.min(bb.w, bb.h) : 10;
      const epsBase = mode === 'flat' ? cfg.simplifyEps : (cfg.simplifyEpsPhoto ?? cfg.simplifyEps);
      // Flat glyphs (arc text, small lettering) get a much tighter cap:
      // at eps 0.9 on a 35px glyph, DP deviation eats ~15% of stroke
      // width and fills counters (measured: BABA letterforms blobbed).
      const epsCap = mode === 'flat' ? Math.max(0.35, minDim * 0.02) : Math.max(0.65, minDim * 0.07);
      let eps = Math.min(epsBase * epsScale, epsCap);
      if (grow) eps *= grow.epsMul ?? 1;
      const contours = [];
      if (rd.contoursDirect) {
        contours.push(...rd.contoursDirect);
      } else for (const loop of rd.loops) {
        const segs = contourToSegments(loop, true, {
          // Photo: let cubics span several DP points (tolerance decoupled
          // from DP epsilon) — one smooth curve instead of chord facets.
          epsilon: eps, bezierTol: mode === 'flat' ? eps : eps * 1.35, dilate: baseDilate + dilateBoost, dilateFlat: cfg.dilateFlat,
          // Photo dilation floor: independently simplified neighbours
          // leave hairline gaps where small loops get almost no
          // dilation (perimeter-scaled), showing the background rect
          // through as dark specks on faces/hair. A 0.55 floor at
          // scale 60 closes most gaps at negligible byte cost.
          dilateScale: cfg.dilateScale ?? (mode === 'flat' ? undefined : 60), dilateMin: cfg.dilateMin ?? (mode === 'flat' ? undefined : (grow?.dilateMin ?? 0.55)),
          // Light Gaussian smoothing for both: photo boundaries wiggle
          // around the true edge (iron into single curves); flat glyph
          // curves get one gentle pass so DP does not chase every pixel
          // step (corners pinned either way).
          smoothWindow: mode === 'flat' ? 0 : 3, smoothPasses: grow?.smoothPasses ?? cfg.smoothPasses ?? (mode === 'flat' ? 1 : 2),
          fitMode: mode === 'flat' ? 'flat' : 'photo',
          // Curves rarely turn 60°+ within 8-12px except at real sharp
          // edges; tighter windows fragmented smooth boundaries into
          // chord facets at every false corner.
          cornerAngleDeg: mode === 'flat' ? 58 : 62, cornerWindow: mode === 'flat' ? 5 : 12,
        });
        if (segs.length >= 2) contours.push(segs);
      }
      if (!contours.length) {
        // Safety net: never drop a region silently (that is how holes
        // appear in the output) — fall back to the raw traced loops.
        for (const loop of rd.loops) {
          if (loop.length < 3) continue;
          const segs = [];
          for (let i = 0; i < loop.length; i++) {
            const a = loop[i], b = loop[(i + 1) % loop.length];
            if (a.x === b.x && a.y === b.y) continue;
            segs.push({ t: 'L', x0: a.x, y0: a.y, x: b.x, y: b.y });
          }
          if (segs.length >= 2) contours.push(segs);
        }
      }
      return contours;
    };
    // Per-region contours, aligned with regionData (null for prims and
    // shared-boundary regions, which tile exactly by construction).
    const contoursByRd = regionData.map(rd => (rd.prim || rd.contoursDirect) ? null : makeRegionContours(rd));

    // Coverage growth (photo, non-shared): simplification can cut a
    // region's contour inside its own pixels (concave corners, tight
    // wiggles), leaving slivers no shape covers — the background rect
    // (dark gradient) shows through as dots on faces. Fix the SHAPES:
    // find pixels covered by no region shape whose owner region's
    // shape should cover them, and rebuild exactly those regions with
    // progressively larger outward dilation until the holes close.
    // Same segment count, no extra shapes — the offending contours
    // themselves move outward into the hole. Flat mode tiles exactly
    // and shared boundaries coincide, so neither needs this.
    if (mode !== 'flat' && !sharedById && baseDilate > 0) {
      const rdIndexById = new Map(regionData.map((rd, i) => [rd.region.id, i]));
      const coverageShapes = () => {
        const list = [];
        regionData.forEach((rd, i) => {
          if (rd.prim) list.push({ prim: rd.prim, fill: rd.fill, contours: [], opacity: 1 });
          else if (contoursByRd[i] && contoursByRd[i].length) list.push({ fill: rd.fill, contours: contoursByRd[i], prim: null, opacity: 1 });
        });
        return list;
      };
      const bgShape = bgFill
        ? { prim: { type: 'rect', x: 0, y: 0, w: workW, h: workH, rx: 0 }, fill: bgFill, contours: [], opacity: 1 }
        : null;
      const findHoles = () => {
        const regionShapes = coverageShapes();
        const cov = renderShapes(regionShapes, workW, workH);
        const full = bgShape ? renderShapes([bgShape, ...regionShapes], workW, workH) : cov;
        const owners = new Set();
        let holes = 0;
        for (let i = 0; i < workW * workH; i++) {
          const p = i * 4;
          if (cov[p + 3] >= 128 || work[p + 3] < 128) continue;
          const rid = regionOf[i];
          if (rid === bgRegionId || rid < 0) continue;
          const a = full[p + 3] / 255;
          const er = a >= 0.999 ? full[p] : full[p] * a + 255 * (1 - a);
          const eg = a >= 0.999 ? full[p + 1] : full[p + 1] * a + 255 * (1 - a);
          const eb = a >= 0.999 ? full[p + 2] : full[p + 2] * a + 255 * (1 - a);
          const d = Math.abs(work[p] - er) + Math.abs(work[p + 1] - eg) + Math.abs(work[p + 2] - eb);
          if (d > 250) {
            holes++;
            const idx = rdIndexById.get(rid);
            if (idx !== undefined) owners.add(idx);
          }
        }
        return { holes, owners };
      };
      // Why epsMul (and no extra dilation): the hole depth is the
      // simplification overshoot (bezierTol ~1.35*eps cutting inside
      // the traced loop). Raising dilation instead was measured to
      // backfire — large offsets on wiggly dense loops self-intersect
      // and shift boundaries over neighbours on hard-edged art.
      // Rebuilding owners with tighter eps keeps their contours
      // closer to the traced loops without moving the boundary
      // outward. Only severe holes (err>250 — dark background on
      // light content, i.e. visible dots) trigger a rebuild.
      for (const grow of [{ epsMul: 0.7 }, { epsMul: 0.5, smoothPasses: 1 }, { epsMul: 0.35, smoothPasses: 0 }, { epsMul: 0.25, smoothPasses: 0 }]) {
        const { holes, owners } = findHoles();
        if (!holes || !owners.size) break;
        for (const idx of owners) {
          const rd = regionData[idx];
          // A primitive (rect/ellipse) that owns uncovered pixels
          // cannot grow — rebuild it as a traced contour instead.
          if (rd.prim) rd.prim = null;
          contoursByRd[idx] = makeRegionContours(rd, grow);
        }
      }
    }

    const shapes = [];
    if (bgFill) {
      shapes.push({
        prim: { type: 'rect', x: 0, y: 0, w: workW, h: workH, rx: 0 },
        fill: bgFill, contours: [], opacity: 1,
      });
    }
    // Solid-fill grouping: disjoint same-color components merge into one
    // compound path — but only while their contour boxes stay disjoint.
    // Simplified contours can bulge ~1 tolerance into each other; merging
    // overlapping contours into one evenodd path would cancel the overlap
    // and punch holes (white spots) into the artwork.
    const grouped = new Map(); // fillKey -> [{shape, boxes}]
    const contourBox = (segs) => {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const s of segs) {
        x0 = Math.min(x0, s.x0, s.x, s.cx1 ?? s.x, s.cx2 ?? s.x);
        x1 = Math.max(x1, s.x0, s.x, s.cx1 ?? s.x, s.cx2 ?? s.x);
        y0 = Math.min(y0, s.y0, s.y, s.cy1 ?? s.y, s.cy2 ?? s.y);
        y1 = Math.max(y1, s.y0, s.y, s.cy1 ?? s.y, s.cy2 ?? s.y);
      }
      return { x0: x0 - 1.6, y0: y0 - 1.6, x1: x1 + 1.6, y1: y1 + 1.6 };
    };
    const boxesOverlap = (a, b) => a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0;
    for (let rdIdx = 0; rdIdx < regionData.length; rdIdx++) {
      const rd = regionData[rdIdx];
      if (rd.prim) {
        shapes.push({ prim: rd.prim, fill: rd.fill, contours: [], opacity: 1 });
        continue;
      }
      let contours;
      if (rd.contoursDirect) contours = [...rd.contoursDirect];
      else contours = contoursByRd[rdIdx] ? contoursByRd[rdIdx].slice() : makeRegionContours(rd);
      if (!contours.length) continue;
      const shape = { fill: rd.fill, contours, prim: null, opacity: 1 };
      // Grouping by color merges disjoint same-color components into one
      // compound path. With layered fills this is only safe when neither
      // the candidate nor existing group members added pixels over other
      // regions (their silhouettes would cover intervening shapes).
      if (rd.fill.kind === 'solid') {
        const key = 's' + rgbToHex(rd.fill.color);
        const boxes = contours.map(contourBox);
        let bucket = grouped.get(key);
        if (!bucket) { bucket = []; grouped.set(key, bucket); }
        const candAdded = rd.addedIds && rd.addedIds.length ? rd.addedIds : null;
        // Shared-boundary loops tile the plane exactly (neighbours use
        // the identical simplified polyline), so same-fill contours can
        // always merge into one path regardless of box proximity —
        // this collapses tens of thousands of fringe-fragment paths
        // into one path per fill colour.
        const target = !candAdded && bucket.find(g => !g.addedIds.size && (rd.contoursDirect || !g.boxes.some(b => boxes.some(nb => boxesOverlap(b, nb)))));
        if (target) {
          target.shape.contours.push(...contours);
          target.boxes.push(...boxes);
          continue;
        }
        bucket.push({ shape, boxes, addedIds: new Set(rd.addedIds || []) });
      }
      shapes.push(shape);
    }
    return shapes;
  };

  // 12. Candidate selection by rendered loss.
  t = performance.now();
  const doCandidates = cfg.candidates && N <= 900000 && !sharedById;
  const variants = doCandidates
    ? (mode === 'flat' ? [0.85, 1.2, 1.6] : [0.8, 1.15, 1.45])
    : [1];
  let best = null;
  prog('Tracing contours');
  for (const epsScale of variants) {
    const shapes = buildShapes(epsScale);
    const svg = buildSvg(shapes, workW, workH, {
      width: origW, height: origH, decimals: cfg.decimals, title: opts.title,
    });
    const rendered = renderShapes(shapes, workW, workH);
    const metrics = computeMetrics(workOrig, rendered, workW, workH);
    const score = metrics.sse + cfg.penaltyPerByte * svg.length;
    if (!best || score < best.score) {
      best = { shapes, svg, rendered, metrics, score, epsScale };
    }
  }
  stageMs.optimize = performance.now() - t;

  // Artist stage: iterative refinement of the winning draft. Every
  // accepted edit strictly improves the rendered loss, so the result
  // can only get better (or stay equal) versus the draft.
  prog('Artist refinement');
  let optStats = null;
  if (cfg.optimizeTimeMs > 0) {
    t = performance.now();
    const opt = optimizeShapes({
      shapes: best.shapes, rendered: best.rendered,
      origRgba: workOrig, W: workW, H: workH,
      cfg: { ...cfg, flatMode: mode === 'flat' },
    });
    const svg2 = buildSvg(opt.shapes, workW, workH, {
      width: origW, height: origH, decimals: cfg.decimals, title: opts.title,
    });
    const metrics2 = computeMetrics(workOrig, opt.rendered, workW, workH);
    const lossOld = best.metrics.sse + cfg.penaltyPerByte * best.svg.length;
    const lossNew = metrics2.sse + cfg.penaltyPerByte * svg2.length;
    if (lossNew < lossOld) {
      best = { ...best, shapes: opt.shapes, svg: svg2, rendered: opt.rendered, metrics: metrics2, score: lossNew };
    }
    optStats = opt.stats;
    stageMs.artist = Math.round(performance.now() - t);
  }

  const segmentCount = best.shapes.reduce((acc, s) =>
    acc + (s.contours ? s.contours.reduce((a, c) => a + c.length, 0) : 0), 0);
  const primCount = best.shapes.filter(s => s.prim && !(s.prim.type === 'rect' && s.prim.w === workW)).length;

  const stats = {
    mode,
    segmentation: mode === 'flat' ? 'palette-flat' : segStrategy,
    strongEdgeFraction: strongEdges,
    coverage32: analysis.coverage32,
    noise: analysis.noise,
    paletteSize: palette.length,
    regionCount: regions.length,
    shapeCount: best.shapes.length,
    segmentCount,
    primitiveCount: primCount,
    svgBytes: best.svg.length,
    psnr: best.metrics.psnr,
    close20: best.metrics.close20,
    decimals: cfg.decimals,
    mse: best.metrics.mse,
    epsScale: best.epsScale,
    optimize: optStats,
    minArea: Math.round(minArea),
    downscaled: (workW !== origW || workH !== origH),
    transparent,
    stageMs: Object.fromEntries(Object.entries(stageMs).map(([k, v]) => [k, Math.round(v)])),
    totalMs: Math.round(performance.now() - t0),
  };

  return {
    svg: best.svg,
    shapes: best.shapes,
    rendered: best.rendered,
    workRgba: workOrig,
    width: workW,
    height: workH,
    originalWidth: origW,
    originalHeight: origH,
    palette: palette.map(c => c.slice()),
    stats,
  };
}
