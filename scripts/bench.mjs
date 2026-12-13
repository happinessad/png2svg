// Benchmarks: trace every fixture scene with every preset, report
// PSNR / SVG size / segment count / wall time, and write sample outputs
// (SVG + rendered PPM previews) under bench-output/.
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as fx from '../tests/fixtures.js';
import { traceImage } from '../src/core/trace.js';

const outDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'bench-output');
mkdirSync(outDir, { recursive: true });

const scenes = [
  ['text', 480, 240, () => fx.textImage(480, 240), 25],
  ['rotated-text', 520, 260, () => fx.rotatedTextImage(520, 260, -14), 24],
  ['logo', 480, 320, () => fx.logoImage(480, 320), 28],
  ['transparent-logo', 320, 200, () => fx.transparentLogoImage(320, 200), 26],
  ['sunset', 480, 320, () => fx.sunsetImage(480, 320), 28],
  ['noisy-photo', 400, 280, () => fx.noisyPhotoImage(400, 280), 25],
  ['stress', 640, 480, () => fx.stressImage(640, 480), 18],
  ['game', 640, 400, () => fx.gameImage(640, 400), 20],
  ['user-game', 500, 375, () => { const u = fx.loadUserGameImage(); return u.rgba; }, 20],
  ['large-text', 1200, 600, () => fx.textImage(1200, 600, { line1: 'VECTORFORGE', line2: 'SVG-OK 2048' }), 26],
];

const presets = ['compact', 'balanced', 'fidelity'];

function writePpm(path, rgba, W, H) {
  const header = Buffer.from(`P6\n${W} ${H}\n255\n`, 'ascii');
  const body = Buffer.alloc(W * H * 3);
  for (let i = 0, j = 0; i < W * H; i++, j += 3) {
    body[j] = rgba[i * 4]; body[j + 1] = rgba[i * 4 + 1]; body[j + 2] = rgba[i * 4 + 2];
  }
  writeFileSync(path, Buffer.concat([header, body]));
}

const rows = [];
let failures = 0;
for (const [name, W, H, gen, psnrFloor] of scenes) {
  const img = gen();
  const benchOptimizeMs = { compact: 500, balanced: 1500, fidelity: 3000 };
  for (const preset of presets) {
    const t0 = performance.now();
    const res = traceImage(img, W, H, { preset, optimizeTimeMs: benchOptimizeMs[preset] });
    const wall = Math.round(performance.now() - t0);
    const ok = res.stats.psnr >= psnrFloor;
    if (!ok) failures++;
    rows.push({
      scene: name, preset, mode: res.stats.mode, psnr: res.stats.psnr.toFixed(2),
      bytes: res.stats.svgBytes, paths: res.stats.shapeCount, segments: res.stats.segmentCount,
      ms: wall, ok,
    });
    writeFileSync(join(outDir, `${name}-${preset}.svg`), res.svg);
    writePpm(join(outDir, `${name}-${preset}.ppm`), res.rendered, res.width, res.height);
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name}/${preset}: PSNR ${res.stats.psnr.toFixed(2)} dB, ${res.stats.svgBytes} B, ${res.stats.shapeCount} paths, ${res.stats.segmentCount} segs, ${wall} ms`);
  }
}

console.log('\n| Scene | Preset | Mode | PSNR dB | SVG bytes | Paths | Segments | Time ms |');
console.log('|---|---|---|---:|---:|---:|---:|---:|');
for (const r of rows) {
  console.log(`| ${r.scene} | ${r.preset} | ${r.mode} | ${r.psnr} | ${r.bytes} | ${r.paths} | ${r.segments} | ${r.ms} |`);
}
console.log(`\nOutputs written to bench-output/ (${rows.length} runs, ${failures} below PSNR floor)`);
process.exit(failures ? 1 : 0);
