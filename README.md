# png2svg

Smart raster-to-SVG vectorizer: clean text/flat-art tracing, photo and
game-image tracing, a deterministic artist optimizer, CLI and browser UI.
Zero dependencies — pure ES modules for Node ≥ 18 and modern browsers.

**▶ [Live web version](https://happinessad.github.io/png2svg/)** — no install, runs 100% locally in your browser.

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Live demo](https://img.shields.io/badge/Live%20demo-happinessad.github.io%2Fpng2svg-blue)](https://happinessad.github.io/png2svg/)
![GitHub stars](https://img.shields.io/github/stars/happinessad/png2svg)
[![npm](https://img.shields.io/npm/v/@happinessad%2Fpng2svg)](https://www.npmjs.com/package/@happinessad/png2svg)

<p align="center">
  <img src="docs/images/hero-ironman.gif" alt="Iron Man poster: original raster, then its wireframe outlines, then the filled fidelity-preset vector trace" width="640">
</p>

## Examples

Each row: the original, then the balanced, fidelity and posterize
traces with SVG size and similarity (rendered externally):

![Examples: cartoon, pop-art poster, photo portrait and game key art — original plus balanced, fidelity and posterize traces](docs/images/examples.png)

Similarity = share of pixels within Δ20 of the source. Demo images
belong to their respective owners and are shown only to illustrate
tracing quality.

## Highlights

- **Clean flat art**: true solid colors recovered first (AA blends rejected, with a diversity reserve for saturated minority hues), blend-aware snapping, counter-preserving despeckle, corner-aware fitting — letters stay letters.
- **No holes**: photo tracing can share each boundary between neighbours (exact tiling); inside the optimizer, geometry edits are charged per newly uncovered pixel, so simplification cannot trade holes for bytes.
- **Artist stage**: iterative loss-gated refinement — exact color refits, tile detail, residual injections, micro-features, texture stippling, strand strokes, catchlight repair, optional annealing burst.
- **Posterize mode**: dense 256-tone trace with shared boundaries, near-lossless on dense art (big files).
- **Browser UI**: landing page → focused workspace; wireframe view, drag-to-move shape editing, Flatten / B&W / Cut-background quick actions, PNG export.

## Quick start

```bash
npm run dev        # browser UI at http://localhost:5173/
node src/cli/convert.js input.png output.svg --preset balanced
npm test           # 37 tests
npm run bench      # all scenes × presets, writes bench-output/
```

Browser UI: starts with a minimal landing page — drop an image (or
paste with Ctrl+V, or pick a built-in sample) and tracing starts
automatically. The workspace keeps only preset choice and the
Vectorize button in view; everything else lives under the collapsed
"Advanced settings" expander. Similarity is shown as a percentage
(PSNR in the sub-line). Views: result, compare slider, original,
error map, wireframe. Edit-shapes mode drags individual shapes with
live similarity/size updates.

<p align="center">
  <img src="docs/images/ui-landing.png" alt="Landing page: drop zone and samples" width="760"><br>
  <img src="docs/images/ui-advanced.png" alt="Workspace with advanced settings expanded" width="760">
</p>

## CLI

```bash
npx @happinessad/png2svg input.png output.svg --preset balanced
npm install -g @happinessad/png2svg   # provides the png2svg command
png2svg photo.png out.svg --preset fidelity --json
node src/cli/convert.js input.png output.svg --preset balanced   # from a checkout
```

Inputs: PNG and PPM/PGM in the CLI decoder (the browser UI accepts
everything Canvas does, including JPG/WebP). Key options:

| Option | Meaning |
|---|---|
| `--preset` | `balanced` (default), `compact`, `fidelity`, `exact` |
| `--posterize` / `--posterize-compact` | dense 256-tone mode / smaller variant |
| `--shared-boundary` / `--no-shared-boundary` | one simplified boundary per region pair (default: posterize + fidelity/exact) |
| `--fill-snap <rmse>` | snap solid fills to palette for grouping (smaller files) |
| `--max-colors <n>`, `--max-regions <n>` | palette / region caps |
| `--simplify <px>`, `--min-area <px>` | contour tolerance, speckle absorption |
| `--max-dimension <px>` | downscale longest side (`0` = original) |
| `--penalty <n>` | bytes penalty in the optimizer loss |
| `--no-gradients`, `--transparent` / `--no-transparent` | fills / background handling |
| `--optimize-time <sec>`, `--no-optimize`, `--anneal` | artist budget / off / annealing burst |
| `--json` | print stats as JSON |

## Presets

| Preset | Palette (flat/photo) | Simplification ε | Bytes penalty | Best for |
|---|---|---|---|---|
| compact | 16 / 28 | 1.6 px | 450 | smallest files |
| balanced | 24 / 48 | 0.9 px | 120 | default: clean + compact |
| fidelity | 48 / 96 | 0.8 px | 20 | detail (shared boundaries) |
| exact | 64 / 128 | 0.35 px | 5 | maximum detail |

## Benchmarks

| Scene | Preset | Mode | PSNR dB | SVG bytes | Paths | Segments | Time ms |
|---|---|---|---:|---:|---:|---:|---:|
| text | compact | flat | 28.12 | 1022 | 3 | 218 | 1124 |
| text | balanced | flat | 28.23 | 1058 | 3 | 222 | 1163 |
| text | fidelity | flat | 27.90 | 1008 | 3 | 244 | 369 |
| rotated-text | compact | flat | 27.46 | 1994 | 5 | 413 | 1014 |
| rotated-text | balanced | flat | 27.50 | 1994 | 4 | 399 | 2055 |
| rotated-text | fidelity | flat | 27.65 | 2012 | 4 | 404 | 1643 |
| logo | compact | flat | 29.33 | 1331 | 10 | 189 | 877 |
| logo | balanced | flat | 33.83 | 1485 | 10 | 226 | 1300 |
| logo | fidelity | flat | 33.83 | 1485 | 10 | 226 | 1547 |
| transparent-logo | compact | flat | 38.13 | 424 | 5 | 44 | 370 |
| transparent-logo | balanced | flat | 38.13 | 424 | 5 | 44 | 152 |
| transparent-logo | fidelity | flat | 38.13 | 424 | 5 | 44 | 190 |
| sunset | compact | photo | 33.42 | 5941 | 82 | 304 | 2840 |
| sunset | balanced | photo | 39.22 | 5830 | 75 | 391 | 3184 |
| sunset | fidelity | photo | 49.78 | 6880 | 7 | 2408 | 2414 |
| noisy-photo | compact | photo | 26.88 | 27611 | 102 | 2724 | 4300 |
| noisy-photo | balanced | photo | 27.96 | 38515 | 151 | 3271 | 2988 |
| noisy-photo | fidelity | photo | 28.81 | 96655 | 179 | 25309 | 4081 |
| stress | compact | photo | 26.94 | 39673 | 329 | 3677 | 4618 |
| stress | balanced | photo | 29.02 | 59448 | 612 | 5440 | 6161 |
| stress | fidelity | photo | 31.55 | 104729 | 710 | 28131 | 13864 |
| game | compact | photo | 27.52 | 38693 | 319 | 3532 | 3616 |
| game | balanced | photo | 30.58 | 72005 | 729 | 6061 | 5273 |
| game | fidelity | photo | 33.49 | 111204 | 778 | 24187 | 5793 |
| user-game | compact | photo | 24.03 | 42892 | 365 | 4071 | 4175 |
| user-game | balanced | photo | 25.51 | 102339 | 943 | 9910 | 6307 |
| user-game | fidelity | photo | 28.58 | 205995 | 1754 | 44007 | 6193 |
| large-text | compact | flat | 32.49 | 2112 | 4 | 523 | 1859 |
| large-text | balanced | flat | 32.69 | 2280 | 4 | 524 | 1442 |
| large-text | fidelity | flat | 32.41 | 2147 | 4 | 584 | 1721 |

## How it works

1. **Analyze** the scene (flat / mixed / photo; smoothness ramps stay photo).
2. **Recover colors**: flat art snaps to a true-color palette (blends rejected, blend-aware assignment); photos segment via Felzenszwalb graph cuts or palette regions.
3. **Trace** contours (pixel loops, subpixel marching squares, or shared boundaries simplified once per region pair), simplify with corner-aware Douglas–Peucker/cubics, straight-run snapping.
4. **Fit fills** (solid or gradient), group same-color paths, detect primitives (rects, circles, ellipses) and true vector strokes.
5. **Artist refinement**: candidate levels and iterative edits are accepted only when the rendered loss (`SSE + penaltyPerByte × bytes`, measured with an anti-aliased software rasterizer) actually improves — deterministic, no randomness (annealing is opt-in).

Posterize keeps a dense 256-tone partition unmerged with shared
boundaries and color-gated cleanup: near-lossless (99%+ similar on
dense posters/photos) at multi-MB sizes. `--posterize-compact`
trades a little fidelity for ~0.7× bytes.

## Limitations

- Photo mode approximates fine photographic texture with regions (polka-dot fabric, gravel); switch to `fidelity`/`exact` — or `--posterize` — for more.
- CLI decoder: PNG (no Adam7 interlace) and PPM/PGM only; JPEG/WebP work in the browser UI.
- Tracing is synchronous; very large images are downscaled to the configured max dimension first (default 1600 px).
- Similarity percentages here use Δ20 per channel; heavy texture will always score lower than flat art at the same byte budget.

## License

MIT — see [LICENSE](LICENSE).
