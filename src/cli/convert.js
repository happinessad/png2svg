#!/usr/bin/env node
// CLI: node src/cli/convert.js <input.png|input.ppm> <output.svg> [options]
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, basename } from 'node:path';
import { decodeImage } from '../node/imageDecode.js';
import { traceImage } from '../core/trace.js';

function parseArgs(argv) {
  const positional = [];
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const eq = a.indexOf('=');
    const flag = eq > 0 ? a.slice(0, eq) : a;
    const inlineVal = eq > 0 ? a.slice(eq + 1) : null;
    const val = () => inlineVal ?? argv[++i];
    switch (flag) {
      case '--preset': opts.preset = val(); break;
      case '--max-colors': opts.maxColors = parseInt(val(), 10); break;
      case '--max-regions': opts.maxRegions = parseInt(val(), 10); break;
      case '--simplify': opts.simplifyEps = parseFloat(val()); break;
      case '--min-area': opts.minArea = parseInt(val(), 10); break;
      case '--max-dimension': opts.maxDimension = parseInt(val(), 10); break;
      case '--decimals': opts.decimals = parseInt(val(), 10); break;
      case '--penalty': opts.penaltyPerByte = parseFloat(val()); break;
      case '--segmentation': opts.segmentation = val(); break;
      case '--posterize': opts.posterize = true; break;
      case '--posterize-compact': opts.posterize = true; opts.posterizeCompact = true; break;
      case '--layered': opts.layered = true; break;
      case '--no-layered': opts.layered = false; break;
      case '--subpixel': opts.subpixel = true; break;
      case '--no-subpixel': opts.subpixel = false; break;
      case '--fill-snap': opts.fillSnapRmse = parseFloat(val()); break;
      case '--shared-subpixel': opts.sharedSubpixel = true; break;
      case '--shared-boundary': opts.sharedBoundary = true; break;
      case '--no-shared-boundary': opts.sharedBoundary = false; break;
      case '--clean-min-area': opts.posterizeCleanMinArea = parseInt(val(), 10); break;
      case '--clean-rmse': opts.posterizeCleanRmse = parseFloat(val()); break;
      case '--optimize-time': opts.optimizeTimeMs = Math.round(parseFloat(val()) * 1000); break;
      case '--no-optimize': opts.optimizeTimeMs = 0; break;
      case '--anneal': opts.anneal = true; break;
      case '--no-anneal': opts.anneal = false; break;
      case '--transparent': opts.transparentBackground = 'always'; break;
      case '--no-transparent': opts.transparentBackground = 'never'; break;
      case '--no-gradients': opts.gradients = false; break;
      case '--gradients': opts.gradients = true; break;
      case '--json': opts.json = true; break;
      case '--help': case '-h': opts.help = true; break;
      default:
        if (flag.startsWith('--')) throw new Error(`Unknown option ${flag}`);
        positional.push(a);
    }
  }
  return { positional, opts };
}

const HELP = `Usage: png2svg <input.png|input.ppm|-> [output.svg|-] [options]   ('-' = stdin/stdout)

Options:
  --preset <name>        balanced | compact | fidelity | exact (default balanced)
  --max-colors <n>       palette size cap
  --max-regions <n>      region cap for photo mode
  --simplify <px>        contour simplification tolerance in px
  --min-area <px>        speckle absorption area in px
  --max-dimension <px>   downscale so the longest side fits (0 = original)
  --decimals <n>         coordinate decimals in SVG output (0-2; presets <=1 use integers)
  --penalty <n>          loss penalty per SVG byte (candidate selection)
  --segmentation <name>  auto | felz | palette (photo/game mode)
  --posterize            dense 256-tone posterize, shared boundaries, no region merging (max fidelity, big files)
  --fill-snap <rmse>       snap solid fills to the palette within RMSE (grouping: -5..12% bytes, slight fill error)
  --shared-boundary / --no-shared-boundary  one simplified boundary per region pair (default on with --posterize and fidelity/exact presets)
  --shared-subpixel        shared boundaries on subpixel crossings (exact tiling; opt-in)
  --clean-min-area <px>  posterize: absorb tiny comps below this area when a neighbour explains them
  --clean-rmse <n>       posterize: max RMSE for absorbing a tiny comp into a neighbour (higher = cleaner, less faithful)
  --posterize-compact    posterize tuned for smaller files (~98% close20 at ~0.65x bytes)
  --layered / --no-layered  layered fills (default on for flat art)
  --subpixel / --no-subpixel  subpixel marching-squares contours (photo, default on)
  --optimize-time <sec>  artist refinement budget in seconds (0 = off)
  --no-optimize          disable artist refinement
  --anneal / --no-anneal stochastic UCB1 annealing burst after the greedy passes (opt-in)
  --transparent          force transparent background
  --no-transparent       force opaque background
  --no-gradients         disable gradient fills
  --json                 print machine-readable stats as JSON
  -h, --help             this help
`;

function main() {
  const { positional, opts } = parseArgs(process.argv.slice(2));
  if (opts.help || positional.length < 1) {
    process.stdout.write(HELP);
    process.exit(opts.help ? 0 : 1);
  }
  const [input, output] = positional;
  const toStdout = !output || output === '-';
  const buf = input === '-' ? readFileSync(0) : readFileSync(input);
  const { width, height, rgba } = decodeImage(buf, input === '-' ? 'stdin' : basename(input));
  if (input !== '-') opts.title = basename(input);
  const result = traceImage(rgba, width, height, opts);
  const s = result.stats;
  if (toStdout) {
    process.stdout.write(result.svg + '\n');
    if (opts.json) {
      process.stderr.write(JSON.stringify({ input, output: 'stdout', ...result.stats }, null, 2) + '\n');
    }
    return;
  }
  const dir = dirname(output);
  if (dir && dir !== '.') mkdirSync(dir, { recursive: true });
  writeFileSync(output, result.svg);
  if (opts.json) {
    process.stdout.write(JSON.stringify({ input, output, ...result.stats }, null, 2) + '\n');
  } else {
    process.stdout.write(
      `${basename(input)} (${width}x${height}) -> ${basename(output)}\n` +
      `  mode=${s.mode} palette=${s.paletteSize} regions=${s.regionCount} paths=${s.shapeCount} segments=${s.segmentCount}\n` +
      `  svg=${s.svgBytes} bytes  PSNR=${s.psnr.toFixed(2)} dB  time=${s.totalMs} ms` +
      (s.optimize ? `  artist=${s.optimize.accepted} edits in ${s.optimize.timeMs} ms` : '') + `\n`
    );
  }
}

try {
  main();
} catch (err) {
  process.stderr.write(`Error: ${err.message}\n`);
  process.exit(1);
}
