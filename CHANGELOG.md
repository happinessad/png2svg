# Changelog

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
