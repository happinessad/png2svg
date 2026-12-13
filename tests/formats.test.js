import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { writeFileSync, readFileSync, existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { decodePng, decodePnm } from '../src/node/imageDecode.js';
import { textImage, logoImage } from './fixtures.js';

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function encodePng(rgba, W, H) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc(H * (1 + W * 4));
  for (let y = 0; y < H; y++) {
    raw[y * (1 + W * 4)] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset + y * W * 4, W * 4).copy(raw, y * (1 + W * 4) + 1);
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
function encodePpm(rgba, W, H) {
  const body = Buffer.alloc(W * H * 3);
  for (let i = 0, j = 0; i < W * H; i++, j += 3) {
    body[j] = rgba[i * 4]; body[j + 1] = rgba[i * 4 + 1]; body[j + 2] = rgba[i * 4 + 2];
  }
  return Buffer.concat([Buffer.from(`P6\n${W} ${H}\n255\n`, 'ascii'), body]);
}

test('png decoder round-trips pixels (incl. filters via zlib stream)', () => {
  const W = 37, H = 23;
  const img = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < W * H; i++) {
    img[i * 4] = (i * 37) % 256; img[i * 4 + 1] = (i * 91) % 256;
    img[i * 4 + 2] = (i * 53) % 256; img[i * 4 + 3] = 200;
  }
  const decoded = decodePng(encodePng(img, W, H));
  assert.equal(decoded.width, W);
  assert.equal(decoded.height, H);
  assert.deepEqual([...decoded.rgba.slice(0, 16)], [...img.slice(0, 16)]);
  assert.deepEqual([...decoded.rgba.slice(-16)], [...img.slice(-16)]);
});

test('ppm decoder round-trips pixels', () => {
  const img = textImage(120, 60);
  const decoded = decodePnm(encodePpm(img, 120, 60));
  assert.equal(decoded.width, 120);
  assert.equal(decoded.height, 60);
  assert.deepEqual([...decoded.rgba.slice(0, 12)], [...img.slice(0, 12)]);
});

test('cli converts png and ppm end-to-end', () => {
  const dir = mkdtempSync(join(tmpdir(), 'png2svg-test-'));
  const cli = new URL('../src/cli/convert.js', import.meta.url).pathname;

  const img = logoImage(320, 213);
  const pngPath = join(dir, 'in.png');
  const svgPath = join(dir, 'out.svg');
  writeFileSync(pngPath, encodePng(img, 320, 213));
  const out = execFileSync(process.execPath, [cli, pngPath, svgPath, '--preset', 'balanced', '--json'], { encoding: 'utf8' });
  const stats = JSON.parse(out);
  assert.ok(stats.svgBytes > 0);
  assert.ok(existsSync(svgPath));
  const svg = readFileSync(svgPath, 'utf8');
  assert.match(svg, /^<svg /);
  assert.match(svg, /viewBox="0 0 320 213"/);

  const ppmPath = join(dir, 'in.ppm');
  const svg2Path = join(dir, 'nested/out2.svg');
  writeFileSync(ppmPath, encodePpm(img, 320, 213));
  execFileSync(process.execPath, [cli, ppmPath, svg2Path], { encoding: 'utf8' });
  assert.ok(existsSync(svg2Path));
});

test('cli rejects unknown options with exit code 1', () => {
  const cli = new URL('../src/cli/convert.js', import.meta.url).pathname;
  assert.throws(
    () => execFileSync(process.execPath, [cli, 'a.png', 'b.svg', '--bogus'], { encoding: 'utf8', stdio: 'pipe' }),
    (err) => err.status === 1
  );
});
