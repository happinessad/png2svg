// Image analysis, palette extraction snapping, denoising and downscaling.
//
// Key idea for text/flat art: anti-aliased edge pixels are *blends* of two
// solid colors. The old engine segmented every blend level into its own
// noisy region ("garbage" rings around letters). Here we first recover the
// small set of true solid colors (rejecting blend colors), then assign every
// pixel to its nearest solid color. Fringe pixels become part of the glyph
// or the background instead of separate shapes.
import { clamp, rgbToOklab, deltaE, distSqLab } from './color.js';

/** Sample-based scene statistics used to pick flat vs photo strategy. */
export function analyzeImage(rgba, W, H) {
  const N = W * H;
  // 4-bit/channel histogram -> how much of the image a few colors cover.
  const hist = new Int32Array(4096);
  for (let i = 0; i < N; i++) {
    const p = i * 4;
    if (rgba[p + 3] < 128) continue;
    hist[((rgba[p] >> 4) << 8) | ((rgba[p + 1] >> 4) << 4) | (rgba[p + 2] >> 4)]++;
  }
  const counts = Array.from(hist).sort((a, b) => b - a);
  let approxColors = 0;
  for (let i = 0; i < counts.length; i++) if (counts[i] > 0) approxColors++;
  // Exact-color coverage (sampled): flat art is dominated by a handful of
  // exact colors, while a smooth gradient spreads over hundreds of exact
  // colors even when its 4-bit buckets look few. This separates the two.
  const exactStep = Math.max(1, Math.floor(N / 200000));
  const exactHist = new Map();
  let exactOpaque = 0;
  for (let i = 0; i < N; i += exactStep) {
    const p = i * 4;
    if (rgba[p + 3] < 128) continue;
    exactOpaque++;
    const key = (rgba[p] << 16) | (rgba[p + 1] << 8) | rgba[p + 2];
    exactHist.set(key, (exactHist.get(key) || 0) + 1);
  }
  const exactCounts = Array.from(exactHist.values()).sort((a, b) => b - a);
  let top8 = 0, top32 = 0;
  for (let i = 0; i < exactCounts.length; i++) {
    if (i < 8) top8 += exactCounts[i];
    if (i < 32) top32 += exactCounts[i];
  }
  const coverage8 = exactOpaque ? top8 / exactOpaque : 1;
  const coverage32 = exactOpaque ? top32 / exactOpaque : 1;

  // Local statistics: fraction of "flat" neighbours + noise level.
  const step = Math.max(1, Math.floor(N / 120000));
  let flat = 0, sampled = 0, lapSum = 0, lapN = 0, strong = 0, ramp = 0;
  const lumaAt = (i2) => { const q = i2 * 4; return 0.299 * rgba[q] + 0.587 * rgba[q + 1] + 0.114 * rgba[q + 2]; };
  for (let y = 1; y < H - 1; y++) {
    for (let x = 1; x < W - 1; x += 2) {
      const i = y * W + x;
      if (((x + y * W) % step) !== 0) continue;
      const p = i * 4;
      if (rgba[p + 3] < 128) continue;
      const rp = p + 4;
      const dr = rgba[rp] - rgba[p], dg = rgba[rp + 1] - rgba[p + 1], db = rgba[rp + 2] - rgba[p + 2];
      if (dr * dr + dg * dg + db * db < 36) flat++;
      if (dr * dr + dg * dg + db * db > 900) strong++;
      sampled++;
      // Smooth-ramp fraction: 3x3 luma range in [6,48] — neither flat
      // fill nor hard edge, but a gentle gradient (metallic product
      // shots). Jet-noise flat art stays below ~7% here.
      {
        let mn = 255, mx = 0;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const l = lumaAt(i + dy * W + dx);
          if (l < mn) mn = l;
          if (l > mx) mx = l;
        }
        const range = mx - mn;
        if (range >= 6 && range <= 48) ramp++;
      }
      // Laplacian on luma only where the neighbourhood is locally flat.
      if (dr * dr + dg * dg + db * db < 400) {
        const l = (px, py) => { const q = (py * W + px) * 4; return 0.299 * rgba[q] + 0.587 * rgba[q + 1] + 0.114 * rgba[q + 2]; };
        lapSum += Math.abs(4 * l(x, y) - l(x - 1, y) - l(x + 1, y) - l(x, y - 1) - l(x, y + 1));
        lapN++;
      }
    }
  }
  const flatFraction = sampled ? flat / sampled : 1;
  const noise = lapN ? lapSum / lapN : 0;
  const strongEdgeFraction = sampled ? strong / sampled : 0;
  const rampFraction = sampled ? ramp / sampled : 0;

  let mode = 'photo';
  if (coverage32 >= 0.97) mode = 'flat';
  // JPEG-noised flat art: top exact colors cover <97% (fringe/noise
  // variants split the vote) but most pixels are locally flat and the
  // color count is small — still flat line art, treat it as such.
  // The ramp veto keeps smooth-gradient product shots (metallic cans)
  // in the photo path: their large gentle ramps starve a flat palette.
  else if (flatFraction >= 0.82 && approxColors <= 260 && coverage32 >= 0.65 && rampFraction < 0.12) mode = 'flat';
  else if (coverage32 >= 0.90) mode = 'mixed';
  return { mode, coverage8, coverage32, approxColors, flatFraction, noise, strongEdgeFraction, rampFraction };
}

function countTransparent(rgba, N) {
  let c = 0;
  for (let i = 0; i < N; i++) if (rgba[i * 4 + 3] < 128) c++;
  return c;
}
export function transparentFraction(rgba, W, H) {
  return countTransparent(rgba, W * H) / Math.max(1, W * H);
}

/** Is `c` (RGB) well explained as a blend of two palette colors? */
function isBlendOf(c, colors, tol) {
  for (let i = 0; i < colors.length; i++) {
    for (let j = i + 1; j < colors.length; j++) {
      const a = colors[i], b = colors[j];
      const abx = b[0] - a[0], aby = b[1] - a[1], abz = b[2] - a[2];
      const l2 = abx * abx + aby * aby + abz * abz;
      if (l2 < 1e-6) continue;
      let t = ((c[0] - a[0]) * abx + (c[1] - a[1]) * aby + (c[2] - a[2]) * abz) / l2;
      if (t < 0.06 || t > 0.94) continue;
      t = clamp(t, 0, 1);
      const dx = c[0] - (a[0] + abx * t), dy = c[1] - (a[1] + aby * t), dz = c[2] - (a[2] + abz * t);
      if (dx * dx + dy * dy + dz * dz <= tol * tol) return true;
    }
  }
  return false;
}

/**
 * Recover the true solid palette.
 * Dominant color buckets seed palette entries; buckets close to an existing
 * color, or explainable as an anti-aliasing blend of two palette colors,
 * never become entries of their own.
 */
export function extractPalette(rgba, W, H, opts = {}) {
  const maxColors = opts.maxColors ?? 24;
  const mergeDeltaE = opts.mergeDeltaE ?? 11;
  const minCoverage = opts.minCoverage ?? 0.0004;
  const blendTol = opts.blendTolerance ?? 10;
  const N = W * H;
  const B = 32768;
  const cnt = new Int32Array(B);
  const sumR = new Float64Array(B), sumG = new Float64Array(B), sumB = new Float64Array(B);
  let opaque = 0;
  for (let i = 0; i < N; i++) {
    const p = i * 4;
    if (rgba[p + 3] < 128) continue;
    opaque++;
    const k = ((rgba[p] >> 3) << 10) | ((rgba[p + 1] >> 3) << 5) | (rgba[p + 2] >> 3);
    cnt[k]++;
    sumR[k] += rgba[p]; sumG[k] += rgba[p + 1]; sumB[k] += rgba[p + 2];
  }
  if (!opaque) return [[0, 0, 0]];
  const buckets = [];
  for (let k = 0; k < B; k++) {
    if (!cnt[k]) continue;
    const c = [sumR[k] / cnt[k], sumG[k] / cnt[k], sumB[k] / cnt[k]];
    buckets.push({ c, n: cnt[k], lab: rgbToOklab(c[0], c[1], c[2], [0, 0, 0]) });
  }
  buckets.sort((a, b) => b.n - a.n);
  const minCount = Math.max(10, opaque * minCoverage);
  const palette = [];
  const paletteLabs = [];
  const tmp = [0, 0, 0];
  for (const bk of buckets) {
    if (palette.length >= maxColors) break;
    if (bk.n < minCount && palette.length >= 2) break;
    let close = false;
    for (let i = 0; i < palette.length; i++) {
      if (distSqLab(bk.lab, paletteLabs[i]) <= mergeDeltaE * mergeDeltaE) { close = true; break; }
    }
    if (close) continue;
    // Blend rejection exists to keep AA fringe colours out of flat
    // palettes — but a bucket covering >=1% of the image is real
    // content, not fringe: a grayscale gradient (product photo)
    // would otherwise starve the palette at {white, black} because
    // every gray blends the two. AA fringe buckets stay well below
    // 1%, so text/logo palettes keep rejecting them.
    const blendReject = bk.n < opaque * 0.01;
    if (palette.length >= 2 && blendReject && isBlendOf(bk.c, palette, blendTol)) continue;
    palette.push([Math.round(bk.c[0]), Math.round(bk.c[1]), Math.round(bk.c[2])]);
    rgbToOklab(bk.c[0], bk.c[1], bk.c[2], tmp);
    paletteLabs.push([tmp[0], tmp[1], tmp[2]]);
  }
  // Diversity reserve: saturated minority hues (LEDs, buttons, warning
  // dots) lose the count race to dominant neutrals and fall under
  // minCount, vanishing from the palette entirely (their pixels then
  // snap to an unrelated neutral). If slots remain, admit saturated
  // buckets far from every palette colour that are not blends of
  // existing entries (AA fringe stays excluded by both tests).
  if (palette.length < maxColors) {
    const divMin = Math.max(16, opaque * 0.00002);
    let added = 0;
    for (const bk of buckets) {
      if (added >= 4 || palette.length >= maxColors) break;
      if (bk.n < divMin) break;
      const mx = Math.max(bk.c[0], bk.c[1], bk.c[2]);
      const mn = Math.min(bk.c[0], bk.c[1], bk.c[2]);
      if (mx - mn < 60) continue;
      let minD2 = Infinity;
      for (const pl of paletteLabs) {
        const d = distSqLab(bk.lab, pl);
        if (d < minD2) minD2 = d;
      }
      // 15 (not mergeDeltaE-large): saturated hues sit Lab-close to a
      // same-lightness neutral (pure red is only ~0.25 chroma from
      // gray in Oklab) while being visually unrelated — the blend
      // check below still excludes genuine AA fringe colours.
      if (minD2 <= 15 * 15) continue;
      if (palette.length >= 2 && isBlendOf(bk.c, palette, blendTol)) continue;
      palette.push([Math.round(bk.c[0]), Math.round(bk.c[1]), Math.round(bk.c[2])]);
      paletteLabs.push(bk.lab);
      added++;
    }
  }
  if (!palette.length) {
    const top = buckets[0];
    palette.push([Math.round(top.c[0]), Math.round(top.c[1]), Math.round(top.c[2])]);
  }
  return palette;
}

/**
 * Assign each pixel to the nearest palette color (Oklab). Semi-transparent
 * pixels (alpha < threshold) get label -1. Uses a 15-bit LUT cache when the
 * palette is large.
 */
export function assignLabels(rgba, W, H, palette, opts = {}) {
  const alphaThr = opts.alphaThreshold ?? 128;
  const N = W * H;
  const labels = new Int16Array(N).fill(-1);
  const labs = palette.map(c => rgbToOklab(c[0], c[1], c[2], [0, 0, 0]));
  const K = palette.length;
  const tmp = [0, 0, 0];
  const nearest = (r, g, b) => {
    rgbToOklab(r, g, b, tmp);
    let best = 0, bd = Infinity;
    for (let i = 0; i < K; i++) {
      const d = distSqLab(tmp, labs[i]);
      if (d < bd) { bd = d; best = i; }
    }
    return best;
  };

  // Blend-aware assignment (flat/mixed art): an anti-aliased pixel lies on
  // the RGB segment between its two parent colors, but Lab-nearest can
  // snap it to an unrelated palette color whose lightness happens to
  // match (e.g. mid-gray snapping to saturated red, drawing red outlines
  // around black letters). Pixels far from every palette color are first
  // checked against all palette-pair segments; if one explains the pixel,
  // it takes the nearer endpoint.
  if (opts.blendAware && K >= 2) {
    const blendTol = opts.blendTolerance ?? 12;
    const nearThrSq = (opts.blendNearThreshold ?? 14) ** 2;
    const tolSq = blendTol * blendTol;
    for (let idx = 0; idx < N; idx++) {
      const p = idx * 4;
      if (rgba[p + 3] < alphaThr) continue;
      const r = rgba[p], g = rgba[p + 1], b = rgba[p + 2];
      rgbToOklab(r, g, b, tmp);
      let best = 0, bd = Infinity;
      for (let i = 0; i < K; i++) {
        const d = distSqLab(tmp, labs[i]);
        if (d < bd) { bd = d; best = i; }
      }
      if (bd > nearThrSq) {
        let bestSeg = tolSq, segLabel = -1;
        for (let i = 0; i < K; i++) {
          const a = palette[i];
          const abx0 = a[0], aby0 = a[1], abz0 = a[2];
          for (let j = i + 1; j < K; j++) {
            const c = palette[j];
            const abx = c[0] - abx0, aby = c[1] - aby0, abz = c[2] - abz0;
            const l2 = abx * abx + aby * aby + abz * abz;
            if (l2 < 1e-6) continue;
            let t = ((r - abx0) * abx + (g - aby0) * aby + (b - abz0) * abz) / l2;
            t = t < 0 ? 0 : t > 1 ? 1 : t;
            const dx = r - (abx0 + abx * t), dy = g - (aby0 + aby * t), dz = b - (abz0 + abz * t);
            const d2 = dx * dx + dy * dy + dz * dz;
            if (d2 < bestSeg) { bestSeg = d2; segLabel = t < 0.5 ? i : j; }
          }
        }
        if (segLabel >= 0) best = segLabel;
      }
      labels[idx] = best;
    }
    return labels;
  }
  if (K > 20) {
    const lut = new Int16Array(32768);
    for (let i = 0; i < 32768; i++) {
      const r = (((i >> 10) & 31) << 3) + 4, g = (((i >> 5) & 31) << 3) + 4, b = ((i & 31) << 3) + 4;
      lut[i] = nearest(r, g, b);
    }
    for (let idx = 0; idx < N; idx++) {
      const p = idx * 4;
      if (rgba[p + 3] < alphaThr) continue;
      labels[idx] = lut[((rgba[p] >> 3) << 10) | ((rgba[p + 1] >> 3) << 5) | (rgba[p + 2] >> 3)];
    }
  } else {
    for (let idx = 0; idx < N; idx++) {
      const p = idx * 4;
      if (rgba[p + 3] < alphaThr) continue;
      labels[idx] = nearest(rgba[p], rgba[p + 1], rgba[p + 2]);
    }
  }
  return labels;
}

/**
 * Refit each palette color from *interior* pixels (all 4 neighbours share
 * the label). Edge pixels are anti-aliased blends and would pull the color
 * toward the background; interiors are pure. Labels with no interior
 * (1-2px strokes) fall back to their dominant color bucket.
 */
export function refitPaletteColors(labels, palette, rgba, W, H) {
  const K = palette.length;
  const intR = new Float64Array(K), intG = new Float64Array(K), intB = new Float64Array(K), intN = new Int32Array(K);
  const totR = new Float64Array(K), totG = new Float64Array(K), totB = new Float64Array(K), totN = new Int32Array(K);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const idx = y * W + x, lab = labels[idx];
      if (lab < 0) continue;
      const p = idx * 4;
      totR[lab] += rgba[p]; totG[lab] += rgba[p + 1]; totB[lab] += rgba[p + 2]; totN[lab]++;
      if (x > 0 && x < W - 1 && y > 0 && y < H - 1 &&
          labels[idx - 1] === lab && labels[idx + 1] === lab &&
          labels[idx - W] === lab && labels[idx + W] === lab) {
        intR[lab] += rgba[p]; intG[lab] += rgba[p + 1]; intB[lab] += rgba[p + 2]; intN[lab]++;
      }
    }
  }
  const out = palette.map(c => c.slice());
  for (let k = 0; k < K; k++) {
    if (intN[k] >= 8) {
      out[k] = [Math.round(intR[k] / intN[k]), Math.round(intG[k] / intN[k]), Math.round(intB[k] / intN[k])];
    } else if (totN[k] > 0) {
      out[k] = dominantBucketColor(labels, k, rgba, W, H, out[k]);
    }
  }
  return out;
}

function dominantBucketColor(labels, k, rgba, W, H, fallback) {
  const N = W * H;
  const cnt = new Int32Array(4096);
  const touched = [];
  for (let i = 0; i < N; i++) {
    if (labels[i] !== k) continue;
    const p = i * 4;
    const key = ((rgba[p] >> 4) << 8) | ((rgba[p + 1] >> 4) << 4) | (rgba[p + 2] >> 4);
    if (!cnt[key]) touched.push(key);
    cnt[key]++;
  }
  if (!touched.length) return fallback;
  let bestKey = touched[0];
  for (const key of touched) if (cnt[key] > cnt[bestKey]) bestKey = key;
  // Mean of the key's bucket.
  let sr = 0, sg = 0, sb = 0, n = 0;
  for (let i = 0; i < N; i++) {
    if (labels[i] !== k) continue;
    const p = i * 4;
    const key = ((rgba[p] >> 4) << 8) | ((rgba[p + 1] >> 4) << 4) | (rgba[p + 2] >> 4);
    if (key !== bestKey) continue;
    sr += rgba[p]; sg += rgba[p + 1]; sb += rgba[p + 2]; n++;
  }
  return n ? [Math.round(sr / n), Math.round(sg / n), Math.round(sb / n)] : fallback;
}

/** 3x3 median filter (per channel). Used only for genuinely noisy photos. */
export function median3(rgba, W, H) {
  const out = new Uint8ClampedArray(rgba.length);
  out.set(rgba);
  const vals = new Uint8Array(9);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const idx = y * W + x, p = idx * 4;
      if (rgba[p + 3] < 128) continue;
      for (let c = 0; c < 3; c++) {
        let n = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const yy = clamp(y + dy, 0, H - 1);
          for (let dx = -1; dx <= 1; dx++) {
            const xx = clamp(x + dx, 0, W - 1);
            vals[n++] = rgba[(yy * W + xx) * 4 + c];
          }
        }
        vals.sort();
        out[p + c] = vals[4];
      }
    }
  }
  return out;
}

/** 3x3 box blur (used after median denoising of very noisy photos so
 *  palette band boundaries come out smooth instead of ragged). */
export function boxBlur3(rgba, W, H) {
  const out = new Uint8ClampedArray(rgba.length);
  out.set(rgba);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const idx = y * W + x, p = idx * 4;
      if (rgba[p + 3] < 128) continue;
      let sr = 0, sg = 0, sb = 0, n = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = clamp(y + dy, 0, H - 1);
        for (let dx = -1; dx <= 1; dx++) {
          const xx = clamp(x + dx, 0, W - 1);
          const q = (yy * W + xx) * 4;
          sr += rgba[q]; sg += rgba[q + 1]; sb += rgba[q + 2]; n++;
        }
      }
      out[p] = sr / n; out[p + 1] = sg / n; out[p + 2] = sb / n;
    }
  }
  return out;
}

/** Area-average downscale (or nearest copy when not shrinking). */
export function downscaleRgba(rgba, W, H, newW, newH) {
  if (newW >= W && newH >= H) {
    const copy = new Uint8ClampedArray(rgba.length);
    copy.set(rgba);
    return copy;
  }
  const out = new Uint8ClampedArray(newW * newH * 4);
  const sx = W / newW, sy = H / newH;
  for (let oy = 0; oy < newH; oy++) {
    const y0 = Math.floor(oy * sy), y1 = Math.max(y0 + 1, Math.floor((oy + 1) * sy));
    for (let ox = 0; ox < newW; ox++) {
      const x0 = Math.floor(ox * sx), x1 = Math.max(x0 + 1, Math.floor((ox + 1) * sx));
      // Premultiplied averaging: transparent pixels must not drag the
      // color of semi-transparent edge pixels toward black.
      let sr = 0, sg = 0, sb = 0, sa = 0, n = 0;
      for (let y = y0; y < y1 && y < H; y++) {
        for (let x = x0; x < x1 && x < W; x++) {
          const p = (y * W + x) * 4;
          const a = rgba[p + 3];
          sr += rgba[p] * a; sg += rgba[p + 1] * a; sb += rgba[p + 2] * a; sa += a; n++;
        }
      }
      const q = (oy * newW + ox) * 4;
      if (sa > 0) { out[q] = sr / sa; out[q + 1] = sg / sa; out[q + 2] = sb / sa; }
      out[q + 3] = sa / n;
    }
  }
  return out;
}

export { deltaE };
