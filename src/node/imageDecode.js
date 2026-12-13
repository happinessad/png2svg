// Dependency-free image decoding for the CLI: PNG (via node:zlib) and
// PPM/PGM (P6/P3/P5/P2). The browser UI uses Canvas instead.
import { inflateSync } from 'node:zlib';

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export function decodePng(buf) {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) if (buf[i] !== sig[i]) throw new Error('Not a PNG file');
  let off = 8;
  let W = 0, H = 0, bitDepth = 8, colorType = 6, interlace = 0;
  let palette = null, trns = null;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      W = data.readUInt32BE(0); H = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9]; interlace = data[12];
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    off += 12 + len;
  }
  if (!W || !H) throw new Error('Invalid PNG: missing IHDR');
  if (interlace !== 0) throw new Error('Interlaced (Adam7) PNGs are not supported by the CLI decoder; convert it first or use the browser UI');
  if (bitDepth !== 8 && bitDepth !== 16) throw new Error(`Unsupported PNG bit depth ${bitDepth} (only 8/16-bit supported)`);
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (!channels) throw new Error(`Unsupported PNG color type ${colorType}`);

  const raw = inflateSync(Buffer.concat(idat));
  const bytesPerChannel = bitDepth === 16 ? 2 : 1;
  const bpp = channels * bytesPerChannel;      // bytes per pixel (for filtering)
  const rowBytes = W * bpp;
  const recon = new Uint8Array(H * rowBytes);
  let pos = 0;
  for (let y = 0; y < H; y++) {
    const filter = raw[pos++];
    const rowStart = y * rowBytes;
    const prevStart = (y - 1) * rowBytes;
    for (let i = 0; i < rowBytes; i++) {
      const val = raw[pos++];
      const a = i >= bpp ? recon[rowStart + i - bpp] : 0;
      const b = y > 0 ? recon[prevStart + i] : 0;
      const c = i >= bpp && y > 0 ? recon[prevStart + i - bpp] : 0;
      let out;
      switch (filter) {
        case 0: out = val; break;
        case 1: out = val + a; break;
        case 2: out = val + b; break;
        case 3: out = val + ((a + b) >> 1); break;
        case 4: out = val + paeth(a, b, c); break;
        default: throw new Error(`Unsupported PNG filter ${filter}`);
      }
      recon[rowStart + i] = out & 0xff;
    }
  }

  const rgba = new Uint8ClampedArray(W * H * 4);
  const sample = (pIdx) => bitDepth === 16 ? recon[pIdx * 2] : recon[pIdx];
  for (let i = 0; i < W * H; i++) {
    const base = i * channels;
    const o = i * 4;
    if (colorType === 6) {
      rgba[o] = sample(base); rgba[o + 1] = sample(base + 1); rgba[o + 2] = sample(base + 2); rgba[o + 3] = sample(base + 3);
    } else if (colorType === 2) {
      rgba[o] = sample(base); rgba[o + 1] = sample(base + 1); rgba[o + 2] = sample(base + 2); rgba[o + 3] = 255;
    } else if (colorType === 0) {
      const gval = sample(base);
      rgba[o] = gval; rgba[o + 1] = gval; rgba[o + 2] = gval; rgba[o + 3] = 255;
    } else if (colorType === 4) {
      const gval = sample(base);
      rgba[o] = gval; rgba[o + 1] = gval; rgba[o + 2] = gval; rgba[o + 3] = sample(base + 1);
    } else if (colorType === 3) {
      const idx = sample(base);
      if (!palette || idx * 3 + 2 >= palette.length) throw new Error('Invalid PNG palette');
      rgba[o] = palette[idx * 3]; rgba[o + 1] = palette[idx * 3 + 1]; rgba[o + 2] = palette[idx * 3 + 2];
      rgba[o + 3] = trns && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { width: W, height: H, rgba };
}

function nextToken(text, state) {
  const s = text;
  let i = state.i;
  for (;;) {
    while (i < s.length && /\s/.test(s[i])) i++;
    if (s[i] === '#') { while (i < s.length && s[i] !== '\n') i++; continue; }
    break;
  }
  let j = i;
  while (j < s.length && !/\s/.test(s[j])) j++;
  state.i = j;
  return s.slice(i, j);
}

export function decodePnm(buf) {
  const magic = buf.toString('ascii', 0, 2);
  const binary = magic === 'P6' || magic === 'P5';
  const channels = (magic === 'P6' || magic === 'P3') ? 3 : 1;
  if (!['P6', 'P3', 'P5', 'P2'].includes(magic)) throw new Error('Unsupported PNM format (expected P6/P3/P5/P2)');
  const headerText = buf.toString('latin1');
  const state = { i: 2 };
  const W = parseInt(nextToken(headerText, state), 10);
  const H = parseInt(nextToken(headerText, state), 10);
  const maxval = parseInt(nextToken(headerText, state), 10);
  if (!W || !H || !maxval) throw new Error('Invalid PNM header');
  const rgba = new Uint8ClampedArray(W * H * 4);
  const scale = (v) => Math.round((v * 255) / maxval);
  if (binary) {
    // Single whitespace byte after maxval separates header from raster.
    let i = state.i + 1;
    const bytesPerSample = maxval > 255 ? 2 : 1;
    for (let px = 0; px < W * H; px++) {
      const o = px * 4;
      for (let c = 0; c < channels; c++) {
        let v;
        if (bytesPerSample === 2) { v = (buf[i] << 8) | buf[i + 1]; i += 2; }
        else { v = buf[i++]; }
        const s = scale(v);
        if (channels === 1) { rgba[o] = s; rgba[o + 1] = s; rgba[o + 2] = s; }
        else rgba[o + c] = s;
      }
      rgba[o + 3] = 255;
    }
  } else {
    const rest = headerText.slice(state.i).split(/\s+/).filter(Boolean);
    let k = 0;
    for (let px = 0; px < W * H; px++) {
      const o = px * 4;
      for (let c = 0; c < channels; c++) {
        const s = scale(parseInt(rest[k++], 10) || 0);
        if (channels === 1) { rgba[o] = s; rgba[o + 1] = s; rgba[o + 2] = s; }
        else rgba[o + c] = s;
      }
      rgba[o + 3] = 255;
    }
  }
  return { width: W, height: H, rgba };
}

export function decodeImage(buf, filename = '') {
  if (buf.length >= 8 && buf[0] === 137 && buf[1] === 80) return decodePng(buf);
  if (buf.length >= 2 && buf[0] === 80 && buf[1] >= 50 && buf[1] <= 54) return decodePnm(buf);
  throw new Error(`Unsupported image format for "${filename}" (CLI supports PNG and PPM/PGM; other formats via the browser UI)`);
}
