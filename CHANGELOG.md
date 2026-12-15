# Changelog

## 2.1.1

- Fix: hair-strand dot chains — removed the fixed seed-color stamp
  variant in featurePass that stamped isolated dark dots along hair
  strands (eyes/catchlights still covered by core-fitted ellipses
  and glintPass; selfie fidelity face similarity 94.6%)
- Stamp gates: dark stipple/feature stamps now require a uniform
  surround ring and a tight interior, so texture fragments in hair
  no longer stamp as dirt specks (bright texture dots unaffected)
- Photo minArea floor now scales with canvas size (cap 40px):
  small photos lose hair dot-fields without flattening small scenes
- Fidelity preset: RAG merge thresholds restored to 80/18 (the
  looser values cost ~2pt of face similarity on portraits)
- Benchmark table and examples grid refreshed

## 2.1.0

- Web UI: tracing in a Web Worker with live stage progress
  (Segmenting → Tracing → Artist refinement passes)
- Batch conversion: queue with filmstrip thumbnails, per-item status,
  stop button, and Download-all as ZIP (deflate)
- Target file size option: penalty auto-escalates across retraces
  until the SVG fits the chosen budget
- Shape editor: flip/rotate/z-order, recolor all shapes of a color,
  delete/duplicate/nudge — all undoable, touch-friendly on mobile
- SVGZ export (gzip), PNG export at chosen width, shareable URL
  parameters (preset/simplify/target…), PWA install + offline shell
- Exported SVGs carry a `<title>` from the source filename
- CLI: stdin/stdout piping (`-`), same `<title>` in output
- Mobile fixes: label-based file picker, visible load errors,
  responsive workspace layout

## 2.0.1

- npm metadata: repository/homepage/bugs links and keywords
  (code unchanged from 2.0.0).

## 2.0.0 — first public release

- Clean flat/text tracing: palette recovery with blend rejection and a
  diversity reserve for saturated minority hues, blend-aware assignment,
  counter-preserving despeckle, corner-aware fitting.
- Photo/game tracing: Felzenszwalb graph segmentation or palette regions,
  subpixel or shared-boundary contours (exact tiling, no coverage holes),
  coverage growth for subpixel outlines.
- Deterministic artist optimizer: rendered-loss acceptance
  (SSE + penaltyPerByte × bytes) over color refits, tile detail, residual
  injections, micro-features, texture stippling, strand strokes,
  catchlight repair, hole-penalized simplification/pruning, and an
  opt-in annealing burst.
- Posterize mode (dense 256 tones, shared boundaries) and a compact variant.
- Browser UI: landing page → focused workspace, wireframe view,
  drag-to-move shape editing with undo/redo, Flatten/B&W/Cut-background
  quick actions, PNG export; tracing runs in a Web Worker.
- CLI with presets (compact/balanced/fidelity/exact), JSON stats
  including similarity %, zero dependencies (Node ≥ 18).

Live demo: https://happinessad.github.io/png2svg/
npm: https://www.npmjs.com/package/@happinessad/png2svg
