// Synthetic test fixtures: images generated pixel-by-pixel (no external
// assets). Text is rendered with a tiny 5x7 bitmap font at 3x supersampling
// and box-downscaled, which produces realistic anti-aliased glyph edges —
// exactly the input class the old engine handled badly.
import { downscaleRgba } from '../src/core/image.js';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { decodeImage } from '../src/node/imageDecode.js';

/** Real game screenshot (500×375 JPEG, stored losslessly as PPM).
 *  Regression fixture for the painterly-photo tracing path. */
export function loadUserGameImage() {
  const path = fileURLToPath(new URL('./data/user-game.ppm', import.meta.url));
  return decodeImage(readFileSync(path), 'user-game.ppm');
}

const FONT = {
  A: ['01110', '11011', '10001', '11111', '10001', '10001', '10001'],
  B: ['11110', '10011', '10001', '11110', '10001', '10011', '11110'],
  C: ['01110', '11000', '10000', '10000', '10000', '11000', '01110'],
  D: ['11100', '11010', '10011', '10011', '10011', '11010', '11100'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  F: ['11111', '10000', '10000', '11110', '10000', '10000', '10000'],
  G: ['01110', '11000', '10000', '10111', '10001', '11001', '01111'],
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
  I: ['01110', '00100', '00100', '00100', '00100', '00100', '01110'],
  J: ['00111', '00010', '00010', '00010', '00010', '10010', '01100'],
  K: ['10001', '10010', '10100', '11000', '10100', '10010', '10001'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  M: ['10001', '11011', '10101', '10101', '10001', '10001', '10001'],
  N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
  O: ['01110', '11011', '10001', '10001', '10001', '11011', '01110'],
  P: ['11110', '10011', '10001', '11110', '10000', '10000', '10000'],
  Q: ['01110', '10001', '10001', '10001', '10101', '10010', '01101'],
  R: ['11110', '10011', '10001', '11110', '10110', '10011', '10001'],
  S: ['01111', '11000', '10000', '11110', '00011', '00011', '11110'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  U: ['10001', '10001', '10001', '10001', '10001', '10001', '01110'],
  V: ['10001', '10001', '10001', '10001', '10001', '01010', '00100'],
  W: ['10001', '10001', '10001', '10101', '10101', '10101', '01010'],
  X: ['10001', '01010', '00100', '00100', '00100', '01010', '10001'],
  Y: ['10001', '10001', '01010', '00100', '00100', '00100', '00100'],
  Z: ['11111', '00001', '00010', '00100', '01000', '10000', '11111'],
  '0': ['01110', '11011', '10001', '10101', '11001', '11011', '01110'],
  '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  '2': ['01110', '10011', '00011', '00110', '01100', '11000', '11111'],
  '3': ['11110', '00011', '00011', '01110', '00011', '00011', '11110'],
  '4': ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  '5': ['11111', '10000', '11110', '00001', '00001', '10011', '01110'],
  '6': ['01110', '11000', '10000', '11110', '10011', '10011', '01110'],
  '7': ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  '8': ['01110', '11011', '10001', '11111', '10001', '11011', '01110'],
  '9': ['01110', '10011', '10011', '01111', '00001', '00011', '01110'],
  ' ': ['00000', '00000', '00000', '00000', '00000', '00000', '00000'],
  '.': ['00000', '00000', '00000', '00000', '00000', '00110', '00110'],
  ',': ['00000', '00000', '00000', '00000', '00110', '00010', '00100'],
  '!': ['00100', '00100', '00100', '00100', '00100', '00000', '00100'],
  '-': ['00000', '00000', '00000', '01110', '00000', '00000', '00000'],
  '+': ['00000', '00100', '00100', '01110', '00100', '00100', '00000'],
  ':': ['00000', '00110', '00110', '00000', '00110', '00110', '00000'],
};

/** Create an RGBA buffer filled by a per-pixel function (x,y)->[r,g,b,a]. */
export function makeImage(W, H, fn) {
  const buf = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const c = fn(x, y);
      const p = (y * W + x) * 4;
      buf[p] = c[0]; buf[p + 1] = c[1]; buf[p + 2] = c[2]; buf[p + 3] = c.length > 3 ? c[3] : 255;
    }
  }
  return buf;
}

export function fillRect(buf, W, x0, y0, x1, y1, color) {
  for (let y = Math.max(0, y0); y < Math.min(buf.length / 4 / W, y1); y++) {
    for (let x = Math.max(0, x0); x < Math.min(W, x1); x++) {
      const p = (y * W + x) * 4;
      buf[p] = color[0]; buf[p + 1] = color[1]; buf[p + 2] = color[2];
      buf[p + 3] = color.length > 3 ? color[3] : 255;
    }
  }
}

/** Draw bitmap text into a hi-res buffer (font pixel = `scale` px). */
export function drawText(buf, W, H, text, x0, y0, scale, color) {
  let cx = x0;
  for (const chRaw of text) {
    const ch = chRaw.toUpperCase();
    const glyph = FONT[ch] || FONT[' '];
    for (let gy = 0; gy < 7; gy++) {
      for (let gx = 0; gx < 5; gx++) {
        if (glyph[gy][gx] !== '1') continue;
        fillRect(buf, W, cx + gx * scale, y0 + gy * scale, cx + (gx + 1) * scale, y0 + (gy + 1) * scale, color);
      }
    }
    cx += 6 * scale;
  }
  return cx - x0;
}

/** Deterministic PRNG (mulberry32). */
export function seededRandom(seed = 12345) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Black text on white, anti-aliased via 3x supersampling. */
export function textImage(W = 480, H = 240, opts = {}) {
  const SS = 3;
  const big = makeImage(W * SS, H * SS, () => opts.bg || [255, 255, 255, 255]);
  // +1/+2 hi-res px offsets put glyph edges at 1/3-pixel positions so the
  // downscale produces true anti-aliased fringe pixels (like real text).
  drawText(big, W * SS, H * SS, opts.line1 || 'HELLO', 30 * SS + 1, 36 * SS + 1, 9 * SS, opts.ink || [20, 20, 24, 255]);
  drawText(big, W * SS, H * SS, opts.line2 || 'VECTOR', 30 * SS + 2, 130 * SS + 1, 6 * SS, opts.ink2 || [200, 40, 40, 255]);
  return downscaleRgba(big, W * SS, H * SS, W, H);
}

/** Flat logo scene: rounded panel, circle, bars, sharp rects, text. */
export function logoImage(W = 480, H = 320) {
  const SS = 3;
  const big = makeImage(W * SS, H * SS, () => [240, 242, 245, 255]);
  // Rounded-ish panel (drawn as rect + circles approximating AA edges is
  // unnecessary: supersampling the pixel tests below gives AA directly).
  const S = (x, y) => {
    const px = x / SS, py = y / SS;
    const dc = Math.hypot(px - 110, py - 110);
    if (dc <= 30) return [167, 139, 250, 255];
    if (dc <= 52) return [56, 189, 248, 255];
    if (px >= 210 && px < 430 && py >= 70 && py < 92) return [52, 211, 153, 255];
    if (px >= 210 && px < 360 && py >= 108 && py < 126) return [251, 191, 36, 255];
    if (px >= 210 && px < 400 && py >= 142 && py < 160) return [248, 113, 113, 255];
    if (px >= 30 && px < W - 30 && py >= 30 && py < H - 30) {
      // rounded corners radius 24
      const dx = Math.max(30 + 24 - px, 0, px - (W - 30 - 24));
      const dy = Math.max(30 + 24 - py, 0, py - (H - 30 - 24));
      if (dx * dx + dy * dy <= 24 * 24) return [30, 41, 59, 255];
    }
    return [240, 242, 245, 255];
  };
  const img = makeImage(W * SS, H * SS, S);
  drawText(img, W * SS, H * SS, 'LOGO', 60 * SS, 220 * SS, 7 * SS, [241, 245, 249, 255]);
  drawText(img, W * SS, H * SS, 'SVG-OK', 250 * SS, 228 * SS, 5 * SS, [56, 189, 248, 255]);
  return downscaleRgba(img, W * SS, H * SS, W, H);
}

/** Gradient landscape: sky gradient, sun, mountain silhouettes. */
export function sunsetImage(W = 480, H = 320) {
  const mountains = [
    { base: 236, amp: 60, phase: 0.0, color: [64, 48, 92] },
    { base: 262, amp: 44, phase: 2.1, color: [38, 28, 66] },
    { base: 292, amp: 30, phase: 4.0, color: [18, 16, 38] },
  ];
  return makeImage(W, H, (x, y) => {
    const t = y / H;
    // Sky: deep blue -> orange -> pale yellow at horizon.
    let c;
    if (t < 0.55) {
      const q = t / 0.55;
      c = [30 + (232 - 30) * q, 41 + (126 - 41) * q, 92 + (60 - 92) * q];
    } else {
      const q = (t - 0.55) / 0.45;
      c = [232 + (247 - 232) * q, 126 + (197 - 126) * q, 60 + (110 - 60) * q];
    }
    const sunD = Math.hypot(x - W * 0.68, y - H * 0.52);
    if (sunD < 34) c = [253, 224, 130];
    else if (sunD < 44) c = [250, 190, 90];
    for (const m of mountains) {
      const ridge = m.base + Math.sin(x * 0.018 + m.phase) * m.amp + Math.sin(x * 0.005 + m.phase * 2) * m.amp * 0.6;
      if (y > ridge) c = m.color.slice();
    }
    return c;
  });
}

/** Photo-like noisy gradient + shapes (median denoise territory). */
export function noisyPhotoImage(W = 400, H = 280, seed = 7, noiseAmp = 14) {
  const rnd = seededRandom(seed);
  const base = makeImage(W, H, (x, y) => {
    const r = 60 + 140 * (x / W) + 30 * Math.sin(y * 0.05);
    const g = 90 + 80 * (y / H) + 25 * Math.cos(x * 0.03);
    const b = 150 - 70 * (x / W) + 20 * Math.sin((x + y) * 0.02);
    return [r, g, b];
  });
  for (let i = 0; i < W * H; i++) {
    const p = i * 4, n = (rnd() - 0.5) * 2 * noiseAmp;
    base[p] = Math.max(0, Math.min(255, base[p] + n));
    base[p + 1] = Math.max(0, Math.min(255, base[p + 1] + n));
    base[p + 2] = Math.max(0, Math.min(255, base[p + 2] + n));
  }
  return base;
}

/** Heavy stress scene: many shapes, checkerboard, stars, speckles, text. */
export function stressImage(W = 640, H = 480, seed = 99) {
  const rnd = seededRandom(seed);
  const circles = [];
  for (let i = 0; i < 60; i++) {
    circles.push({
      x: rnd() * W, y: rnd() * H, r: 6 + rnd() * 30,
      c: [Math.floor(rnd() * 255), Math.floor(rnd() * 255), Math.floor(rnd() * 255)],
    });
  }
  const SS = 2;
  const big = makeImage(W * SS, H * SS, (x, y) => {
    const px = x / SS, py = y / SS;
    const checker = ((Math.floor(px / 32) + Math.floor(py / 32)) % 2 === 0);
    let c = checker ? [226, 232, 240] : [203, 213, 225];
    if (py > H * 0.62) {
      const g = (py - H * 0.62) / (H * 0.38);
      c = [40 + 120 * g, 90 + 60 * (1 - g), 180 - 60 * g];
    }
    for (const ci of circles) {
      if (Math.hypot(px - ci.x, py - ci.y) <= ci.r) c = ci.c;
    }
    return [...c, 255];
  });
  drawText(big, W * SS, H * SS, 'STRESS 123', 24 * SS, 24 * SS, 6 * SS, [15, 23, 42, 255]);
  // Salt noise speckles on the hi-res buffer.
  for (let i = 0; i < 2500; i++) {
    const x = Math.floor(rnd() * W * SS), y = Math.floor(rnd() * H * SS);
    const p = (y * W * SS + x) * 4;
    big[p] = 10; big[p + 1] = 10; big[p + 2] = 10;
  }
  return downscaleRgba(big, W * SS, H * SS, W, H);
}

/** Game-screenshot-like scene: gradient sky, textured terrain, a
 *  character with sword/shield, trees, HUD panels, inventory, particles
 *  and a vignette. This is the class of image the palette pipeline
 *  handled badly (torn posterized islands, holes). */
export function gameImage(W = 640, H = 400) {
  const SS = 2;
  const lerp3 = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
  const mix3 = (a, b, t) => lerp3(a, b, t);
  const hash2 = (a, b) => { const n = Math.sin(a * 127.1 + b * 311.7) * 43758.5453; return n - Math.floor(n); };
  const inRR = (x, y, rx, ry, w, h, r) => {
    if (x < rx || x >= rx + w || y < ry || y >= ry + h) return false;
    const dx = Math.max(rx + r - x, 0, x - (rx + w - r));
    const dy = Math.max(ry + r - y, 0, y - (ry + h - r));
    return dx * dx + dy * dy <= r * r;
  };
  const inEllipse = (x, y, cx, cy, rx, ry) => ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 <= 1;
  const inTri = (x, y, ax, ay, bx, by, cx, cy) => {
    const s = (p, q, r2) => (p[0] - r2[0]) * (q[1] - r2[1]) - (q[0] - r2[0]) * (p[1] - r2[1]);
    const d1 = s([ax, ay], [bx, by], [x, y]), d2 = s([bx, by], [cx, cy], [x, y]), d3 = s([cx, cy], [ax, ay], [x, y]);
    const neg = d1 < 0 || d2 < 0 || d3 < 0, pos = d1 > 0 || d2 > 0 || d3 > 0;
    return !(neg && pos);
  };
  const distSeg = (x, y, ax, ay, bx, by) => {
    const dx = bx - ax, dy = by - ay;
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)));
    return Math.hypot(x - (ax + dx * t), y - (ay + dy * t));
  };

  const painter = (hx, hy) => {
    const x = (hx + 0.5) / SS, y = (hy + 0.5) / SS;
    const sx = x / W, sy = y / H;
    // Sky gradient (two-stop bend).
    let c;
    const skyT = Math.min(1, y / 248);
    c = skyT < 0.55
      ? lerp3([35, 48, 96], [224, 132, 152], skyT / 0.55)
      : lerp3([224, 132, 152], [255, 214, 158], (skyT - 0.55) / 0.45);
    // Sun + halo.
    const sd = Math.hypot(x - 485, y - 112);
    if (sd < 62) c = mix3(c, [255, 214, 150], (1 - sd / 62) * 0.75);
    if (sd < 34) c = [255, 226, 160];
    // Mountain ridges.
    const ridge1 = 182 + Math.sin(x * 0.011) * 26 + Math.sin(x * 0.0037 + 2) * 16;
    if (y > ridge1) c = [92, 72, 122];
    const ridge2 = 214 + Math.sin(x * 0.014 + 1.3) * 19 + Math.sin(x * 0.005) * 11;
    if (y > ridge2) c = [56, 50, 92];
    // Ground with path + texture.
    if (y >= 248) {
      const t = (y - 248) / (H - 248);
      c = lerp3([78, 126, 60], [32, 66, 38], t);
      const pathC = 335 + (y - 248) * 0.5;
      const pathW = 26 + t * 62;
      const cell = hash2(Math.floor(x / 6), Math.floor(y / 6));
      if (Math.abs(x - pathC) < pathW) {
        c = lerp3([158, 146, 126], [120, 110, 96], cell);
      } else if (cell > 0.84) {
        c = c.map(v => Math.min(255, v * 1.22));
      } else if (cell < 0.14) {
        c = c.map(v => v * 0.78);
      }
    }
    // Trees.
    for (const tx of [64, 148, 524, 590]) {
      if (Math.abs(x - tx) < 5 && y >= 212 && y < 264) c = [104, 72, 44];
      for (const [ox, oy, rr] of [[0, -18, 27], [-21, 2, 19], [21, 2, 19], [0, -30, 17]]) {
        if (Math.hypot(x - (tx + ox), y - (204 + oy)) <= rr) c = rr > 25 ? [36, 92, 48] : [48, 118, 60];
      }
    }
    // Rocks.
    if (inEllipse(x, y, 428, 356, 32, 15)) c = [128, 132, 140];
    if (inEllipse(x, y, 96, 366, 24, 12)) c = [110, 114, 124];
    // Character: legs, boots, tunic, belt, head, helmet, sword, shield.
    if (x >= 190 && x < 203 && y >= 298 && y < 332) c = [44, 52, 84];
    if (x >= 217 && x < 230 && y >= 298 && y < 332) c = [44, 52, 84];
    if (x >= 188 && x < 205 && y >= 328 && y < 340) c = [58, 40, 28];
    if (x >= 215 && x < 232 && y >= 328 && y < 340) c = [58, 40, 28];
    if (inRR(x, y, 182, 248, 56, 54, 12)) c = x > 210 ? [168, 54, 46] : [202, 68, 56];
    if (x >= 182 && x < 238 && y >= 290 && y < 302) c = [104, 68, 38];
    if (Math.hypot(x - 210, y - 228) <= 22) c = [242, 198, 162];
    if (Math.hypot(x - 210, y - 228) <= 24 && y < 230) c = [152, 162, 178];
    if (Math.hypot(x - 210, y - 228) <= 25 && y < 216) c = [176, 186, 202];
    if (Math.hypot(x - 203, y - 234) <= 2) c = [30, 30, 36];
    if (Math.hypot(x - 217, y - 234) <= 2) c = [30, 30, 36];
    if (distSeg(x, y, 240, 276, 322, 192) <= 5) c = [212, 220, 232];
    if (Math.hypot(x - 246, y - 270) <= 8) c = [232, 182, 62];
    if (inEllipse(x, y, 170, 276, 17, 25)) c = x < 170 ? [138, 96, 56] : [112, 76, 44];
    if (inEllipse(x, y, 170, 276, 10, 17)) c = [196, 158, 96];
    // Flowers / particles.
    const pcell = hash2(Math.floor(x / 19), Math.floor(y / 19));
    if (pcell > 0.93) {
      const ccx = Math.floor(x / 19) * 19 + 9, ccy = Math.floor(y / 19) * 19 + 9;
      if (Math.hypot(x - ccx, y - ccy) <= 2.2) c = pcell > 0.97 ? [255, 238, 170] : [255, 255, 255];
    }
    // HUD: status panel with hearts + bars.
    if (inRR(x, y, 18, 16, 282, 88, 14)) c = mix3(c, [12, 16, 28], 0.84);
    if (inRR(x, y, 18, 16, 282, 88, 14) && !inRR(x, y, 21, 19, 276, 82, 11)) c = mix3(c, [56, 189, 248], 0.95);
    for (const hx2 of [48, 88, 128]) {
      const cy2 = 42;
      if (Math.hypot(x - (hx2 - 7), y - (cy2 - 4)) <= 8 || Math.hypot(x - (hx2 + 7), y - (cy2 - 4)) <= 8 ||
          inTri(x, y, hx2 - 13, cy2 - 1, hx2 + 13, cy2 - 1, hx2, cy2 + 17)) c = [224, 62, 72];
    }
    const barDraw = (by, w2, frac, col) => {
      if (inRR(x, y, 158, by, w2, 14, 7)) c = [28, 34, 48];
      if (inRR(x, y, 160, by + 2, (w2 - 4) * frac, 10, 5)) c = col;
    };
    barDraw(30, 128, 0.72, [74, 222, 128]);
    barDraw(52, 104, 0.45, [80, 170, 255]);
    if (inRR(x, y, 158, 74, 84, 14, 7)) c = [28, 34, 48];
    if (inRR(x, y, 160, 76, 80 * 0.9, 10, 5)) c = [250, 204, 21];
    // Minimap.
    if (inRR(x, y, 508, 16, 116, 102, 10)) c = mix3(c, [14, 20, 32], 0.88);
    if (inRR(x, y, 508, 16, 116, 102, 10) && !inRR(x, y, 511, 19, 110, 96, 8)) c = mix3(c, [148, 163, 184], 0.9);
    for (const [mx, my, mr, mc] of [[540, 48, 5, [74, 222, 128]], [575, 72, 5, [250, 204, 21]], [555, 92, 6, [248, 113, 113]], [600, 40, 4, [255, 255, 255]]]) {
      if (Math.hypot(x - mx, y - my) <= mr) c = mc;
    }
    // Inventory bar.
    if (inRR(x, y, 172, 350, 296, 42, 10)) c = mix3(c, [12, 16, 28], 0.86);
    for (let i = 0; i < 6; i++) {
      const ix = 184 + i * 47;
      if (inRR(x, y, ix, 357, 36, 28, 6)) c = [38, 46, 64];
      if (inRR(x, y, ix, 357, 36, 28, 6) && !inRR(x, y, ix + 2, 359, 32, 24, 5)) c = [120, 132, 152];
      const ccx2 = ix + 18, ccy2 = 371;
      if (i % 3 === 0 && Math.hypot(x - ccx2, y - ccy2) <= 9) c = [96, 200, 255];
      else if (i % 3 === 1 && Math.abs(x - ccx2) + Math.abs(y - ccy2) <= 11) c = [250, 204, 21];
      else if (i % 3 === 2 && inTri(x, y, ccx2 - 10, ccy2 + 8, ccx2 + 10, ccy2 + 8, ccx2, ccy2 - 11)) c = [248, 113, 113];
    }
    // Vignette.
    const vd = Math.hypot(sx - 0.5, (sy - 0.5) * 1.25) * 2;
    const vf = 1 - 0.30 * Math.max(0, Math.min(1, (vd - 0.55) / 0.45));
    c = c.map(v => v * vf);
    return [c[0], c[1], c[2], 255];
  };
  const big = makeImage(W * SS, H * SS, painter);
  return downscaleRgba(big, W * SS, H * SS, W, H);
}

/** Anti-aliased rotated text (3x3 supersampled rotation, like a real
 *  graphics pipeline rendering rotated text into a raster). */
export function rotatedTextImage(W = 520, H = 260, angleDeg = -14) {
  const src = textImage(W, H, { line1: 'VECTOR', line2: 'SVG-OK' });
  const img = new Uint8ClampedArray(W * H * 4);
  const ang = (angleDeg * Math.PI) / 180, cos = Math.cos(ang), sin = Math.sin(ang);
  const subs = [[-1/3,-1/3],[1/3,-1/3],[-1/3,1/3],[1/3,1/3],[0,0],[-1/3,0],[1/3,0],[0,-1/3],[0,1/3]];
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      let r = 0, g = 0, b = 0;
      for (const [ox, oy] of subs) {
        const dx = x + ox - W / 2, dy = y + oy - H / 2;
        const sx = Math.round(W / 2 + dx * cos - dy * sin);
        const sy = Math.round(H / 2 + dx * sin + dy * cos);
        if (sx >= 0 && sx < W && sy >= 0 && sy < H) { const q = (sy * W + sx) * 4; r += src[q]; g += src[q+1]; b += src[q+2]; }
        else { r += 255; g += 255; b += 255; }
      }
      const p = (y * W + x) * 4, n = subs.length;
      img[p] = r / n; img[p + 1] = g / n; img[p + 2] = b / n; img[p + 3] = 255;
    }
  }
  return img;
}

/**
 * Dense flat illustration with ink outlines, diagonal edges, gradient
 * sky and JPEG-like noise — the posterize/shared-boundary stress case:
 * most pixels sit within a couple of px of an edge, so boundary
 * quality (not palette size) decides fidelity.
 */
export function denseArtImage(W = 320, H = 240) {
  const rnd = seededRandom(4242);
  const clamp = (v) => Math.max(0, Math.min(255, Math.round(v)));
  return makeImage(W, H, (x, y) => {
    let r = 205 - (y / H) * 55, g = 215 - (y / H) * 35, b = 195 - (y / H) * 10;
    const d1 = Math.hypot(x - W * 0.3, y - H * 0.35);
    if (d1 < 46) { r = 238; g = 182; b = 62; }
    if (Math.abs(d1 - 46) < 2.5) { r = 25; g = 22; b = 20; }
    const mh = H * 0.6 + Math.sin(x * 0.045) * 13 + x * 0.07;
    if (y > mh) { r = 92; g = 112; b = 132; }
    if (Math.abs(y - mh) < 2) { r = 20; g = 20; b = 22; }
    if (x > W * 0.58 && x < W * 0.86 && y > H * 0.52 && y < H * 0.92) { r = 196; g = 96; b = 70; }
    if (y > H * 0.44 && y < H * 0.52 && x > W * 0.55 + (y - H * 0.44) * 0.8 && x < W * 0.89 - (y - H * 0.44) * 0.8) { r = 120; g = 60; b = 48; }
    if (Math.hypot(x - W * 0.68, y - H * 0.66) < 5 || Math.hypot(x - W * 0.79, y - H * 0.66) < 5) { r = 240; g = 220; b = 150; }
    const fx = W * 0.2, fy = H * 0.8;
    const d2 = Math.hypot(x - fx, y - fy);
    if (d2 < 36) { r = 216; g = 170; b = 130; }
    if (Math.abs(d2 - 36) < 2.5) { r = 28; g = 22; b = 18; }
    if (Math.hypot(x - fx + 11, y - fy - 7) < 3.2 || Math.hypot(x - fx - 11, y - fy - 7) < 3.2) { r = 14; g = 12; b = 10; }
    if (Math.abs(y - (fy + 13)) < 2 && Math.abs(x - fx) < 10) { r = 90; g = 40; b = 36; }
    if (Math.abs(y - (x * 0.35 + H * 0.78)) < 1.8) { r = 32; g = 30; b = 30; }
    if (Math.abs(y - (x * -0.3 + H * 1.02)) < 1.8) { r = 32; g = 30; b = 30; }
    const n = (rnd() - 0.5) * 11;
    return [clamp(r + n), clamp(g + n), clamp(b + n), 255];
  });
}

/** Logo on a transparent background. */
export function transparentLogoImage(W = 320, H = 200) {
  const SS = 3;
  const out = makeImage(W, H, () => [0, 0, 0, 0]);
  const big = makeImage(W * SS, H * SS, (x, y) => {
    const px = x / SS, py = y / SS;
    if (Math.hypot(px - 90, py - 100) <= 55) return [37, 99, 235, 255];
    if (px >= 170 && px < 270 && py >= 60 && py < 140) return [220, 38, 38, 255];
    return [0, 0, 0, 0];
  });
  drawText(big, W * SS, H * SS, 'GO', 180 * SS, 78 * SS, 6 * SS, [255, 255, 255, 255]);
  return downscaleRgba(big, W * SS, H * SS, W, H);
}
