// SVG serialization: shortest-form path commands with zero drift
// (relative commands are only used when strictly shorter, and the
// tracked cursor always matches what a parser would compute).
import { clamp, fmtNum, roundDec, rgbToHex } from './color.js';

function joinNums(nums) {
  let out = '';
  let prev = '';
  for (const s of nums) {
    if (out) {
      const needsSep = !(s[0] === '-') && !(s[0] === '.' && prev.includes('.'));
      if (needsSep) out += ' ';
    }
    out += s;
    prev = s;
  }
  return out;
}

const f = (v, dec) => fmtNum(v, dec);

/** Serialize one shape's contours (array of segment lists) to path data.
 *  With `open`, subpaths are left open (Z omitted) for stroke rendering. */
export function serializeContours(contours, dec, open = false) {
  let d = '';
  let cx = 0, cy = 0;   // parser cursor (rounded values we emitted)
  let lastCmd = '';
  for (const segs of contours) {
    if (!segs.length) continue;
    const sx = roundDec(segs[0].x0, dec), sy = roundDec(segs[0].y0, dec);
    const absM = 'M' + joinNums([f(sx, dec), f(sy, dec)]);
    const rdx = roundDec(sx - cx, dec), rdy = roundDec(sy - cy, dec);
    const relM = 'm' + joinNums([f(rdx, dec), f(rdy, dec)]);
    if (!d || absM.length <= relM.length) { d += absM; cx = sx; cy = sy; }
    else { d += relM; cx = roundDec(cx + rdx, dec); cy = roundDec(cy + rdy, dec); }
    lastCmd = 'M';

    for (const s of segs) {
      const nx = roundDec(s.x, dec), ny = roundDec(s.y, dec);
      if (s.t === 'L') {
        const dx = roundDec(nx - cx, dec), dy = roundDec(ny - cy, dec);
        if (dx === 0 && dy === 0) continue;
        let best = null, bestCmd = '';
        const consider = (str, cmd, isAbs) => {
          if (!best || str.length < best.length) { best = str; bestCmd = cmd; bestIsAbs = isAbs; }
        };
        let bestIsAbs = true;
        if (dy === 0) {
          // Repeating H/V omits the letter — a separator is then mandatory
          // unless the number starts with '-' (otherwise "86"+"84" would
          // tokenize as the single number 8684).
          consider((lastCmd === 'H' ? (f(nx, dec)[0] === '-' ? '' : ' ') : 'H') + f(nx, dec), 'H', true);
          consider((lastCmd === 'h' ? (dx < 0 ? '' : ' ') : 'h') + f(dx, dec), 'h', false);
        } else if (dx === 0) {
          consider((lastCmd === 'V' ? (f(ny, dec)[0] === '-' ? '' : ' ') : 'V') + f(ny, dec), 'V', true);
          consider((lastCmd === 'v' ? (dy < 0 ? '' : ' ') : 'v') + f(dy, dec), 'v', false);
        } else {
          consider((lastCmd === 'L' ? (f(nx, dec)[0] === '-' ? '' : ' ') : 'L') + joinNums([f(nx, dec), f(ny, dec)]), 'L', true);
          consider((lastCmd === 'l' ? (f(dx, dec)[0] === '-' ? '' : ' ') : 'l') + joinNums([f(dx, dec), f(dy, dec)]), 'l', false);
        }
        d += best;
        if (bestIsAbs) { cx = nx; cy = ny; } else { cx = roundDec(cx + dx, dec); cy = roundDec(cy + dy, dec); }
        lastCmd = bestCmd;
      } else {
        const c1x = roundDec(s.cx1, dec), c1y = roundDec(s.cy1, dec);
        const c2x = roundDec(s.cx2, dec), c2y = roundDec(s.cy2, dec);
        const dx = roundDec(nx - cx, dec), dy = roundDec(ny - cy, dec);
        const d1x = roundDec(c1x - cx, dec), d1y = roundDec(c1y - cy, dec);
        const d2x = roundDec(c2x - cx, dec), d2y = roundDec(c2y - cy, dec);
        const a = (lastCmd === 'C' ? (f(c1x, dec)[0] === '-' ? '' : ' ') : 'C') +
          joinNums([f(c1x, dec), f(c1y, dec), f(c2x, dec), f(c2y, dec), f(nx, dec), f(ny, dec)]);
        const r = (lastCmd === 'c' ? (f(d1x, dec)[0] === '-' ? '' : ' ') : 'c') +
          joinNums([f(d1x, dec), f(d1y, dec), f(d2x, dec), f(d2y, dec), f(dx, dec), f(dy, dec)]);
        if (a.length <= r.length) {
          d += a; cx = nx; cy = ny; lastCmd = 'C';
        } else {
          d += r; cx = roundDec(cx + dx, dec); cy = roundDec(cy + dy, dec); lastCmd = 'c';
        }
      }
    }
    if (!open) {
      d += 'Z';
      lastCmd = 'Z';
      // After Z the parser cursor returns to the subpath start — track that
      // so a following relative 'm' is computed from the right origin.
      cx = sx; cy = sy;
    }
  }
  return d;
}

export function serializePrimitive(prim, paint, dec, opacity) {
  const op = opacity < 0.99 ? ` opacity="${fmtNum(opacity, 2)}"` : '';
  if (prim.type === 'rect') {
    const rx = prim.rx > 0.2 ? ` rx="${f(prim.rx, 1)}"` : '';
    return `<rect x="${f(prim.x, dec)}" y="${f(prim.y, dec)}" width="${f(prim.w, dec)}" height="${f(prim.h, dec)}"${rx} fill="${paint}"${op}/>`;
  }
  if (prim.type === 'circle') {
    return `<circle cx="${f(prim.cx, dec)}" cy="${f(prim.cy, dec)}" r="${f(prim.r, dec)}" fill="${paint}"${op}/>`;
  }
  return `<ellipse cx="${f(prim.cx, dec)}" cy="${f(prim.cy, dec)}" rx="${f(prim.rx, dec)}" ry="${f(prim.ry, dec)}" fill="${paint}"${op}/>`;
}

/** Build the final SVG string from internal shapes. */
export function buildSvg(shapes, W, H, opts = {}) {
  const dec = opts.decimals ?? 1;
  const outW = opts.width ?? W;
  const outH = opts.height ?? H;
  const defs = [];
  const defCache = new Map();
  let gi = 0;
  const paintOf = (fill) => {
    if (fill.kind === 'linear') {
      const stops = fill.stops.map(s => `<stop offset="${f(s.o * 100, 1)}%" stop-color="${rgbToHex(s.c)}"/>`).join('');
      const attrs = `x1="${f(fill.x1, dec)}" y1="${f(fill.y1, dec)}" x2="${f(fill.x2, dec)}" y2="${f(fill.y2, dec)}"`;
      // Near-duplicate gradients (stop colours within a 4-unit grid)
      // share one def: the first exact version is emitted, later
      // shapes reuse it at <=2 units/channel colour error.
      const qStops = fill.stops.map(s => `<stop offset="${f(s.o * 100, 1)}%" stop-color="${rgbToHex(s.c.map(v => Math.min(255, Math.round(v / 4) * 4)))}"/>`).join('');
      const key = 'L|' + attrs + '|' + qStops;
      let id = defCache.get(key);
      if (!id) {
        id = `g${gi++}`;
        defCache.set(key, id);
        defs.push(`<linearGradient id="${id}" gradientUnits="userSpaceOnUse" ${attrs}>${stops}</linearGradient>`);
      }
      return `url(#${id})`;
    }
    if (fill.kind === 'radial') {
      const stops = fill.stops.map(s => `<stop offset="${f(s.o * 100, 1)}%" stop-color="${rgbToHex(s.c)}"/>`).join('');
      const attrs = `cx="${f(fill.cx, dec)}" cy="${f(fill.cy, dec)}" r="${f(Math.max(1, fill.r), dec)}"`;
      const qStops = fill.stops.map(s => `<stop offset="${f(s.o * 100, 1)}%" stop-color="${rgbToHex(s.c.map(v => Math.min(255, Math.round(v / 4) * 4)))}"/>`).join('');
      const key = 'R|' + attrs + '|' + qStops;
      let id = defCache.get(key);
      if (!id) {
        id = `g${gi++}`;
        defCache.set(key, id);
        defs.push(`<radialGradient id="${id}" gradientUnits="userSpaceOnUse" ${attrs}>${stops}</radialGradient>`);
      }
      return `url(#${id})`;
    }
    return rgbToHex(fill.color);
  };

  const body = [];
  for (const sh of shapes) {
    const paint = paintOf(sh.fill);
    const op = (sh.opacity ?? 1) < 0.99 ? ` opacity="${fmtNum(sh.opacity, 2)}"` : '';
    if (sh.prim) {
      body.push(serializePrimitive(sh.prim, paint, dec, sh.opacity ?? 1));
      continue;
    }
    if (sh.strokeWidth > 0) {
      const d = serializeContours(sh.contours, dec, true);
      if (!d) continue;
      body.push(`<path d="${d}" fill="none" stroke="${paint}" stroke-width="${fmtNum(sh.strokeWidth, 1)}" stroke-linecap="round" stroke-linejoin="round"${op}/>`);
      continue;
    }
    const d = serializeContours(sh.contours, dec);
    if (!d) continue;
    const holes = sh.contours.length > 1;
    body.push(`<path d="${d}" fill="${paint}"${holes ? ' fill-rule="evenodd"' : ''}${op}/>`);
  }
  const title = opts.title ? `<title>${String(opts.title).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</title>` : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${outW}" height="${outH}">${title}${defs.length ? `<defs>${defs.join('')}</defs>` : ''}${body.join('')}</svg>`;
}

/** Minimal path parser (M/L/H/V/C/Z, absolute + relative) for validation/tests. */
export function parsePathD(d) {
  const tokens = d.match(/[MLHVCZmlhvcz]|-?\d*\.?\d+(?:e[-+]?\d+)?/g) || [];
  const segs = [];
  let i = 0, cmd = '', cx = 0, cy = 0, sx = 0, sy = 0;
  const isCmd = (t) => /^[MLHVCZmlhvcz]$/.test(t);
  const num = () => parseFloat(tokens[i++]);
  while (i < tokens.length) {
    if (isCmd(tokens[i])) cmd = tokens[i++];
    if (!cmd) break;
    const rel = cmd === cmd.toLowerCase();
    const C = cmd.toUpperCase();
    if (C === 'Z') {
      if (cx !== sx || cy !== sy) segs.push({ t: 'L', x0: cx, y0: cy, x: sx, y: sy });
      cx = sx; cy = sy;
      cmd = '';
    } else if (C === 'M') {
      const x = num(), y = num();
      cx = rel ? cx + x : x; cy = rel ? cy + y : y;
      sx = cx; sy = cy;
      segs.push({ t: 'M', x0: cx, y0: cy, x: cx, y: cy });
      cmd = rel ? 'l' : 'L';
    } else if (C === 'L') {
      const x = num(), y = num();
      const nx = rel ? cx + x : x, ny = rel ? cy + y : y;
      segs.push({ t: 'L', x0: cx, y0: cy, x: nx, y: ny });
      cx = nx; cy = ny;
    } else if (C === 'H') {
      const x = num();
      const nx = rel ? cx + x : x;
      segs.push({ t: 'L', x0: cx, y0: cy, x: nx, y: cy });
      cx = nx;
    } else if (C === 'V') {
      const y = num();
      const ny = rel ? cy + y : y;
      segs.push({ t: 'L', x0: cx, y0: cy, x: cx, y: ny });
      cy = ny;
    } else if (C === 'C') {
      const x1 = num(), y1 = num(), x2 = num(), y2 = num(), x = num(), y = num();
      const seg = rel
        ? { t: 'C', x0: cx, y0: cy, cx1: cx + x1, cy1: cy + y1, cx2: cx + x2, cy2: cy + y2, x: cx + x, y: cy + y }
        : { t: 'C', x0: cx, y0: cy, cx1: x1, cy1: y1, cx2: x2, cy2: y2, x, y };
      segs.push(seg);
      cx = seg.x; cy = seg.y;
    }
  }
  return segs;
}

export { clamp };
