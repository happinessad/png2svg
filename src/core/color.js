// Color utilities: sRGB <-> Oklab (perceptual), hex formatting, rounding.
export const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
export const lerp = (a, b, t) => a + (b - a) * t;

export function roundDec(v, d) {
  if (d === 0) return Math.round(v);
  const f = d === 1 ? 10 : d === 2 ? 100 : 1000;
  return Math.round(v * f) / f;
}
export function fmtNum(v, d) {
  const r = roundDec(v, d);
  return Object.is(r, -0) ? '0' : String(r);
}

const SRGB_LIN = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  SRGB_LIN[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}
const LIN_SRGB = new Float32Array(4096);
for (let i = 0; i < 4096; i++) {
  const c = i / 4095;
  LIN_SRGB[i] = c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
}
function linToSrgb(v) {
  v = clamp(v, 0, 1);
  return LIN_SRGB[Math.round(v * 4095)] * 255;
}

/** sRGB bytes -> Oklab scaled by 100 (L in 0..100). Writes into out[0..2]. */
export function rgbToOklab(r, g, b, out = [0, 0, 0]) {
  const lr = SRGB_LIN[r | 0], lg = SRGB_LIN[g | 0], lb = SRGB_LIN[b | 0];
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  out[0] = (0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s) * 100;
  out[1] = (1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s) * 100;
  out[2] = (0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s) * 100;
  return out;
}

/** Oklab scaled by 100 -> [r,g,b] bytes. */
export function oklabToRgb(L, a, b, out = [0, 0, 0]) {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) / 100;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) / 100;
  const s = (L - 0.0894841775 * a - 1.2914855480 * b) / 100;
  const l3 = l * l * l, m3 = m * m * m, s3 = s * s * s;
  out[0] = linToSrgb(4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3);
  out[1] = linToSrgb(-1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3);
  out[2] = linToSrgb(-0.0041960863 * l3 - 0.7034186147 * m3 + 1.7076147010 * s3);
  return out;
}

export function labOf(rgb, out) { return rgbToOklab(rgb[0], rgb[1], rgb[2], out); }

export function distSqLab(a, b) {
  const dL = a[0] - b[0], da = a[1] - b[1], db = a[2] - b[2];
  return dL * dL + da * da + db * db;
}
export function deltaE(a, b) { return Math.sqrt(distSqLab(a, b)); }

export function distSqRgb(a, b) {
  const dr = a[0] - b[0], dg = a[1] - b[1], db = a[2] - b[2];
  return dr * dr + dg * dg + db * db;
}

const HEX2 = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));
/** [r,g,b] -> shortest hex (#f00 when possible). */
export function rgbToHex(c) {
  const r = clamp(Math.round(c[0]), 0, 255), g = clamp(Math.round(c[1]), 0, 255), b = clamp(Math.round(c[2]), 0, 255);
  const rh = HEX2[r], gh = HEX2[g], bh = HEX2[b];
  if (rh[0] === rh[1] && gh[0] === gh[1] && bh[0] === bh[1]) return `#${rh[0]}${gh[0]}${bh[0]}`;
  return `#${rh}${gh}${bh}`;
}

export function buildOklabBuffer(rgba, n) {
  const lab = new Float32Array(n * 3);
  const tmp = [0, 0, 0];
  for (let i = 0, p = 0, o = 0; i < n; i++, p += 4, o += 3) {
    rgbToOklab(rgba[p], rgba[p + 1], rgba[p + 2], tmp);
    lab[o] = tmp[0]; lab[o + 1] = tmp[1]; lab[o + 2] = tmp[2];
  }
  return lab;
}

export function luminance(r, g, b) { return 0.2126 * r + 0.7152 * g + 0.0722 * b; }
