// Browser UI wiring for png2svg. All tracing runs in the shared core
// (src/core) — identical results to the CLI.
import { traceImage, PRESETS } from '../core/trace.js';
import { buildSvg } from '../core/svg.js';
import { renderShapes, computeMetrics, shapePolygons } from '../core/raster.js';
import { rgbToHex } from '../core/color.js';
import { SAMPLES } from './samples.js';

const $ = (id) => document.getElementById(id);
const els = {
  dropzone: $('dropzone'), fileInput: $('fileInput'), imgInfo: $('imgInfo'),
  presetGrid: $('presetGrid'), optSimplify: $('optSimplify'), valSimplify: $('valSimplify'),
  optColors: $('optColors'), valColors: $('valColors'), optColorsAuto: $('optColorsAuto'),
  optMinArea: $('optMinArea'), valMinArea: $('valMinArea'), optMinAreaAuto: $('optMinAreaAuto'),
  optMaxDim: $('optMaxDim'), optTransparent: $('optTransparent'), optGradients: $('optGradients'),
  optPosterize: $('optPosterize'), optSubpixel: $('optSubpixel'),
  optTime: $('optTime'), optSegmentation: $('optSegmentation'), optTargetSize: $('optTargetSize'),
  btnConvert: $('btnConvert'), btnCopy: $('btnCopy'), btnDownload: $('btnDownload'),
  viewTabs: $('viewTabs'), stage: $('stage'), stageInner: $('stageInner'), frame: $('frame'),
  resultImg: $('resultImg'), origCanvas: $('origCanvas'), errorCanvas: $('errorCanvas'),
  compareBox: $('compareBox'), compareOrig: $('compareOrig'), compareImg: $('compareImg'),
  compareTop: $('compareTop'), compareDivider: $('compareDivider'), compareSlider: $('compareSlider'),
  zoomReadout: $('zoomReadout'), statusDot: $('statusDot'), statusLabel: $('statusLabel'),
  timerLabel: $('timerLabel'), statPsnr: $('statPsnr'), statMode: $('statMode'),
  statBytes: $('statBytes'), statSaved: $('statSaved'), statShapes: $('statShapes'),
  statSegs: $('statSegs'), statColors: $('statColors'), statRegions: $('statRegions'),
  swatches: $('swatches'), logBox: $('logBox'), svgCode: $('svgCode'),
  landing: $('landing'), workspace: $('workspace'), btnNew: $('btnNew'),
  wireCanvas: $('wireCanvas'), editCanvas: $('editCanvas'), btnEdit: $('btnEdit'),
  btnPng: $('btnPng'), btnSvgz: $('btnSvgz'), pngSize: $('pngSize'),
  btnFlatten: $('btnFlatten'), btnBW: $('btnBW'),
  btnCutBg: $('btnCutBg'), btnRestoreColors: $('btnRestoreColors'),
  btnUndo: $('btnUndo'), btnRedo: $('btnRedo'), filmstrip: $('filmstrip'), btnZip: $('btnZip'), btnCancelQueue: $('btnCancelQueue'),
  btnFlipH: $('btnFlipH'), btnFlipV: $('btnFlipV'), btnRotate: $('btnRotate'), btnForward: $('btnForward'), btnBackward: $('btnBackward'),
  btnDelete: $('btnDelete'), btnDuplicate: $('btnDuplicate'), editColor: $('editColor'),
  landError: $('landError'), traceOverlay: $('traceOverlay'), traceHint: $('traceHint'),
};

const state = {
  rgba: null, rgbaOrig: null, transformed: false, w: 0, h: 0, name: '',
  result: null, blobUrl: null,
  view: 'result', zoom: 1, panX: 0, panY: 0,
  preset: 'balanced', comparePos: 50,
  editMode: false, editSel: -1, editPaths: [], editDrag: null, editBlobUrl: null,
  hist: [], future: [], lastNudge: null, nudgeActive: false,
  items: [], activeId: null, queueRunId: 0, editSelSet: new Set(),
  worker: null, workerBusy: false, workerReject: null,
};

function log(msg, cls = '') {
  const div = document.createElement('div');
  div.className = 'll ' + cls;
  const t = new Date();
  const stamp = [t.getHours(), t.getMinutes(), t.getSeconds()].map(v => String(v).padStart(2, '0')).join(':');
  div.textContent = `[${stamp}] ${msg}`;
  els.logBox.prepend(div);
  while (els.logBox.children.length > 80) els.logBox.lastChild.remove();
}

function setStatus(text, running = false) {
  els.statusLabel.textContent = text;
  els.statusDot.className = 'dot' + (running ? ' run' : '');
}

function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function currentPreset() {
  return els.presetGrid.querySelector('.preset.active')?.dataset.preset || 'balanced';
}

function readOptions() {
  const preset = currentPreset();
  const opts = { preset };
  if (state.name) opts.title = state.name;
  opts.simplifyEps = parseFloat(els.optSimplify.value);
  if (!els.optColorsAuto.checked) opts.maxColors = parseInt(els.optColors.value, 10);
  if (!els.optMinAreaAuto.checked) opts.minArea = parseInt(els.optMinArea.value, 10);
  opts.maxDimension = parseInt(els.optMaxDim.value, 10);
  opts.transparentBackground = els.optTransparent.value;
  opts.gradients = els.optGradients.checked;
  opts.optimizeTimeMs = parseInt(els.optTime.value, 10);
  opts.segmentation = els.optSegmentation.value;
  if (els.optSubpixel) opts.subpixel = els.optSubpixel.checked;
  if (els.optPosterize?.checked) {
    opts.posterize = true;
    opts.segmentation = 'palette';
    if (els.optColorsAuto.checked) opts.maxColors = 256;
    if (els.optMinAreaAuto.checked) opts.minArea = 3;
  }
  return opts;
}

// --- Image loading ----------------------------------------------------------
function extractRgba(canvas) {
  const maxSide = 2400;
  let w = canvas.width, h = canvas.height;
  let src = canvas;
  if (Math.max(w, h) > maxSide) {
    const s = maxSide / Math.max(w, h);
    const small = document.createElement('canvas');
    small.width = Math.round(w * s); small.height = Math.round(h * s);
    small.getContext('2d').drawImage(canvas, 0, 0, small.width, small.height);
    src = small; w = small.width; h = small.height;
  }
  const data = src.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h).data;
  return { rgba: new Uint8ClampedArray(data), w, h };
}

function loadCanvas(canvas, name) {
  const { rgba, w, h } = extractRgba(canvas);
  state.rgba = rgba;
  state.rgbaOrig = new Uint8ClampedArray(rgba);
  state.transformed = false;
  els.btnRestoreColors.hidden = true;
  state.w = w; state.h = h; state.name = name;
  els.imgInfo.textContent = `${name} · ${w}×${h}`;
  els.landing.hidden = true;
  els.workspace.hidden = false;
  els.landError.hidden = true;
  drawOriginal();
  resetZoom();
  setView(state.view);
  log(`Loaded ${name} (${w}×${h})`, 'ac');
}

function drawOriginal() {
  if (!state.result) return;
  paintCanvas(els.origCanvas, state.result.workRgba, state.result.width, state.result.height);
  paintCanvas(els.compareOrig, state.result.workRgba, state.result.width, state.result.height);
}

function paintCanvas(canvas, rgba, w, h) {
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(w, h);
  img.data.set(rgba);
  ctx.putImageData(img, 0, 0);
}

function drawErrorMap() {
  const res = state.result;
  if (!res) return;
  const { width: W, height: H, rendered, workRgba } = res;
  const canvas = els.errorCanvas;
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(W, H);
  const d = img.data;
  for (let i = 0; i < W * H; i++) {
    const p = i * 4;
    const oa = workRgba[p + 3] / 255, ra = rendered[p + 3] / 255;
    const cr = workRgba[p] * oa + 255 * (1 - oa), cg = workRgba[p + 1] * oa + 255 * (1 - oa), cb = workRgba[p + 2] * oa + 255 * (1 - oa);
    const rr = rendered[p] * ra + 255 * (1 - ra), rg = rendered[p + 1] * ra + 255 * (1 - ra), rb = rendered[p + 2] * ra + 255 * (1 - ra);
    const e = (Math.abs(cr - rr) + Math.abs(cg - rg) + Math.abs(cb - rb)) / 3;
    if (e < 4) { d[p] = 18; d[p + 1] = 22; d[p + 2] = 30; }
    else { d[p] = Math.min(255, e * 4); d[p + 1] = Math.min(255, e * 1.6); d[p + 2] = 40; }
    d[p + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
}

// --- Shape editing ----------------------------------------------------------
function cloneShape(s) { return JSON.parse(JSON.stringify(s)); }

function offsetShapeInPlace(shape, dx, dy) {
  if (shape.prim) {
    const p = shape.prim;
    if (p.type === 'rect') { p.x += dx; p.y += dy; }
    else { p.cx += dx; p.cy += dy; }
  }
  for (const c of shape.contours || []) {
    for (const s of c) {
      s.x0 += dx; s.y0 += dy; s.x += dx; s.y += dy;
      if (s.cx1 !== undefined) { s.cx1 += dx; s.cy1 += dy; s.cx2 += dx; s.cy2 += dy; }
    }
  }
}

function buildEditPaths() {
  state.editPaths = (state.result?.shapes || []).map(s => shapePath2D(s));
  drawEditOverlay();
}

function drawEditOverlay() {
  const c = els.editCanvas, res = state.result;
  if (!c || !res) return;
  c.width = res.width; c.height = res.height;
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, c.width, c.height);
  if (!state.editMode) return;
  ctx.lineWidth = Math.max(1, res.width / 900);
  state.editPaths.forEach((path, i) => {
    const inDrag = state.editDrag && state.editDrag.items.some(it => it.idx === i);
    const pth = inDrag ? shapePath2D(res.shapes[i]) : path;
    const selected = state.editSelSet.has(i) || i === state.editSel;
    ctx.strokeStyle = selected ? 'rgba(250,204,21,0.95)' : 'rgba(56,189,248,0.28)';
    ctx.stroke(pth);
  });
  updateUndoButtons();
}

function framePoint(e) {
  const rect = els.frame.getBoundingClientRect();
  const res = state.result;
  return {
    x: (e.clientX - rect.left) / rect.width * res.width,
    y: (e.clientY - rect.top) / rect.height * res.height,
  };
}

let editRaf = 0;
function scheduleEditRefresh() {
  if (editRaf) return;
  editRaf = requestAnimationFrame(() => {
    editRaf = 0;
    const res = state.result;
    if (!res) return;
    const svg = buildSvg(res.shapes, res.width, res.height, { width: state.w, height: state.h, decimals: res.stats.decimals ?? 1, title: state.name });
    if (state.editBlobUrl) URL.revokeObjectURL(state.editBlobUrl);
    state.editBlobUrl = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
    els.resultImg.src = state.editBlobUrl;
    els.compareImg.src = state.editBlobUrl;
  });
}

function refreshResultFromShapes(label) {
  const res = state.result;
  if (!res) return;
  const svg = buildSvg(res.shapes, res.width, res.height, { width: state.w, height: state.h, decimals: res.stats.decimals ?? 1, title: state.name });
  res.svg = svg;
  res.stats.svgBytes = svg.length;
  const rendered = renderShapes(res.shapes, res.width, res.height);
  res.rendered = rendered;
  const m = computeMetrics(res.workRgba, rendered, res.width, res.height);
  res.stats.psnr = m.psnr;
  res.stats.close20 = m.close20;
  res.stats.shapeCount = res.shapes.length;
  res.stats.segmentCount = res.shapes.reduce((a, s) => a + (s.contours ? s.contours.reduce((x, c) => x + c.length, 0) : 0), 0);
  if (state.blobUrl) URL.revokeObjectURL(state.blobUrl);
  state.blobUrl = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
  els.resultImg.src = state.blobUrl;
  els.compareImg.src = state.blobUrl;
  drawErrorMap();
  updateStatsUI(res, null);
  if (state.editMode) buildEditPaths();
  if (label) log(`${label} — similarity ${m.close20.toFixed(1)}%`, 'ac');
}

function updateUndoButtons() {
  els.btnUndo.disabled = !state.hist.length;
  els.btnRedo.disabled = !state.future.length;
  const hasSel = (state.editSelSet.size > 0 || state.editSel >= 0) && !!state.result;
  els.btnDelete.disabled = !hasSel;
  els.btnDuplicate.disabled = !hasSel;
  els.btnFlipH.disabled = !hasSel;
  els.btnFlipV.disabled = !hasSel;
  els.btnRotate.disabled = !hasSel;
  const single = hasSel && selectedIdxs().length === 1;
  els.btnForward.disabled = !single || state.editSel >= state.result.shapes.length - 1;
  els.btnBackward.disabled = !single || state.editSel <= 0;
}

function pushOp(op) {
  state.hist.push(op);
  if (state.hist.length > 50) state.hist.shift();
  state.future = [];
  state.lastNudge = null;
  updateUndoButtons();
}

function applyOp(op, forward) {
  const shapes = state.result.shapes;
  if (op.kind === 'set') {
    shapes[op.idx] = cloneShape(forward ? op.after : op.before);
  } else if (op.kind === 'multi') {
    for (const it of op.items) shapes[it.idx] = cloneShape(forward ? it.after : it.before);
  } else if (op.kind === 'remove') {
    if (forward) shapes.splice(op.idx, 1);
    else shapes.splice(op.idx, 0, cloneShape(op.shape));
  } else if (op.kind === 'removeMulti') {
    if (forward) {
      for (let i = op.items.length - 1; i >= 0; i--) shapes.splice(op.items[i].idx, 1);
    } else {
      for (const it of op.items) shapes.splice(it.idx, 0, cloneShape(it.shape));
    }
  } else if (op.kind === 'insert') {
    if (forward) shapes.splice(op.idx, 0, cloneShape(op.shape));
    else shapes.splice(op.idx, 1);
  } else if (op.kind === 'reorder') {
    const from = forward ? op.from : op.to;
    const to = forward ? op.to : op.from;
    const [moved] = shapes.splice(from, 1);
    shapes.splice(to, 0, moved);
  }
}

function finalizeEdit(d) {
  // Per-shape history entries keep snapshots cheap even on
  // posterize-sized shape lists.
  if (d.items.length === 1) {
    const it = d.items[0];
    pushOp({ kind: 'set', idx: it.idx, before: cloneShape(it.orig), after: cloneShape(state.result.shapes[it.idx]), label: `Move shape #${it.idx + 1}` });
  } else {
    pushOp({
      kind: 'multi',
      items: d.items.map(it => ({ idx: it.idx, before: cloneShape(it.orig), after: cloneShape(state.result.shapes[it.idx]) })),
      label: `Move ${d.items.length} shapes`,
    });
  }
  refreshResultFromShapes(`Moved shape${d.items.length > 1 ? 's' : ''} #${d.items.map(i => i.idx + 1).join(', ')} by (${Math.round(d.dx)}, ${Math.round(d.dy)}) px`);
}

function undoShape() {
  const op = state.hist.pop();
  if (!op || !state.result) return;
  applyOp(op, false);
  state.future.push(op);
  if (op.kind === 'remove') state.editSel = -1;
  else if (op.kind === 'removeMulti') { state.editSel = op.items[0].idx; state.editSelSet = new Set(op.items.map(i => i.idx)); }
  else if (op.kind === 'insert') state.editSel = -1;
  else if (op.kind === 'reorder') state.editSel = op.from;
  else if (op.kind === 'multi') { state.editSel = op.items[0].idx; state.editSelSet = new Set(op.items.map(i => i.idx)); }
  else state.editSel = op.idx;
  updateUndoButtons();
  refreshResultFromShapes(`Undo: ${op.label}`);
}

function redoShape() {
  const op = state.future.pop();
  if (!op || !state.result) return;
  applyOp(op, true);
  state.hist.push(op);
  if (op.kind === 'remove' || op.kind === 'removeMulti') { state.editSel = -1; state.editSelSet = new Set(); }
  else if (op.kind === 'multi') { state.editSel = op.items[0].idx; state.editSelSet = new Set(op.items.map(i => i.idx)); }
  else if (op.kind === 'reorder') state.editSel = op.to;
  else state.editSel = op.idx;
  updateUndoButtons();
  refreshResultFromShapes(`Redo: ${op.label}`);
}

function selectedIdxs() {
  if (state.editSelSet.size) return [...state.editSelSet].sort((a, b) => a - b);
  return state.editSel >= 0 ? [state.editSel] : [];
}

function shapeBBox(shape) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const poly of shapePolygons(shape)) {
    for (const p of poly) {
      if (p.x < x0) x0 = p.x;
      if (p.y < y0) y0 = p.y;
      if (p.x > x1) x1 = p.x;
      if (p.y > y1) y1 = p.y;
    }
  }
  return { x0, y0, x1, y1, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2 };
}

function transformSelected(mapMaker, primFn, label) {
  const idxs = selectedIdxs();
  if (!idxs.length || !state.result) return;
  const items = idxs.map(idx => {
    const shape = state.result.shapes[idx];
    const before = cloneShape(shape);
    const mapPt = mapMaker(shape);
    if (primFn) primFn(shape.prim, mapPt);
    for (const c of shape.contours || []) {
      for (const sg of c) {
        let p = mapPt(sg.x0, sg.y0); sg.x0 = p[0]; sg.y0 = p[1];
        p = mapPt(sg.x, sg.y); sg.x = p[0]; sg.y = p[1];
        if (sg.cx1 !== undefined) {
          p = mapPt(sg.cx1, sg.cy1); sg.cx1 = p[0]; sg.cy1 = p[1];
          p = mapPt(sg.cx2, sg.cy2); sg.cx2 = p[0]; sg.cy2 = p[1];
        }
      }
    }
    return { idx, before, after: cloneShape(shape) };
  });
  pushOp(items.length === 1
    ? { kind: 'set', idx: items[0].idx, before: items[0].before, after: items[0].after, label }
    : { kind: 'multi', items, label });
  refreshResultFromShapes(label);
}

function flipSelected(axis) {
  const primFlip = (p, mapPt) => {
    if (!p) return;
    if (p.type === 'rect') { const c = mapPt(p.x + p.w / 2, p.y + p.h / 2); p.x = c[0] - p.w / 2; p.y = c[1] - p.h / 2; }
    else { const c = mapPt(p.cx, p.cy); p.cx = c[0]; p.cy = c[1]; }
  };
  transformSelected(
    (shape) => {
      const bb = shapeBBox(shape);
      return axis === 'h' ? (x, y) => [2 * bb.cx - x, y] : (x, y) => [x, 2 * bb.cy - y];
    },
    primFlip,
    axis === 'h' ? 'Flip horizontally' : 'Flip vertically');
}

function rotateSelected() {
  transformSelected(
    (shape) => {
      const bb = shapeBBox(shape);
      return (x, y) => [bb.cx - (y - bb.cy), bb.cy + (x - bb.cx)];
    },
    (p, mapPt) => {
      if (!p) return;
      if (p.type === 'rect') {
        const c = mapPt(p.x + p.w / 2, p.y + p.h / 2);
        const w = p.w; p.w = p.h; p.h = w;
        p.x = c[0] - p.w / 2; p.y = c[1] - p.h / 2;
      } else {
        const c = mapPt(p.cx, p.cy);
        p.cx = c[0]; p.cy = c[1];
        if (p.type === 'ellipse') { const t = p.rx; p.rx = p.ry; p.ry = t; }
      }
    },
    'Rotate 90°');
}

function moveSelectedZ(dir) {
  const idxs = selectedIdxs();
  if (idxs.length !== 1 || !state.result) return;
  const idx = idxs[0];
  const to = idx + dir;
  if (to < 0 || to >= state.result.shapes.length) return;
  pushOp({ kind: 'reorder', from: idx, to, label: dir > 0 ? `Bring shape #${idx + 1} forward` : `Send shape #${idx + 1} backward` });
  const [moved] = state.result.shapes.splice(idx, 1);
  state.result.shapes.splice(to, 0, moved);
  state.editSel = to;
  refreshResultFromShapes(dir > 0 ? `Shape #${idx + 1} brought forward` : `Shape #${idx + 1} sent backward`);
}

function recolorAll(sourceRgb, targetRgb, sourceHex, targetHex) {
  // Match by colour distance, not exact hex: the optimizer's exact
  // colour refit shifts fills off palette values.
  const items = [];
  state.result.shapes.forEach((s, i) => {
    if (s.fill.kind !== 'solid') return;
    const d2 = (s.fill.color[0] - sourceRgb[0]) ** 2 + (s.fill.color[1] - sourceRgb[1]) ** 2 + (s.fill.color[2] - sourceRgb[2]) ** 2;
    if (d2 <= 900) items.push(i);
  });
  if (!items.length) { log(`No shapes near ${sourceHex}`, 'wn'); return; }
  const opItems = items.map(idx => ({ idx, before: cloneShape(state.result.shapes[idx]) }));
  for (const idx of items) state.result.shapes[idx].fill = { kind: 'solid', color: targetRgb.slice() };
  for (const it of opItems) it.after = cloneShape(state.result.shapes[it.idx]);
  pushOp({ kind: 'multi', items: opItems, label: `Recolor ${items.length} shapes ${sourceHex} → ${targetHex}` });
  refreshResultFromShapes(`Recolored ${items.length} shapes ${sourceHex} → ${targetHex}`);
}

function deleteSelected() {
  const idxs = selectedIdxs();
  if (!idxs.length || !state.result) return;
  if (idxs.length === 1) {
    const idx = idxs[0];
    pushOp({ kind: 'remove', idx, shape: cloneShape(state.result.shapes[idx]), label: `Delete shape #${idx + 1}` });
    state.result.shapes.splice(idx, 1);
    state.editSel = -1;
    state.editSelSet = new Set();
    refreshResultFromShapes(`Deleted shape #${idx + 1}`);
  } else {
    const items = idxs.map(idx => ({ idx, shape: cloneShape(state.result.shapes[idx]) }));
    pushOp({ kind: 'removeMulti', items, label: `Delete ${idxs.length} shapes` });
    for (let i = idxs.length - 1; i >= 0; i--) state.result.shapes.splice(idxs[i], 1);
    state.editSel = -1;
    state.editSelSet = new Set();
    refreshResultFromShapes(`Deleted ${idxs.length} shapes`);
  }
}

function duplicateSelected() {
  const idx = state.editSel;
  if (idx < 0 || !state.result) return;
  const copy = cloneShape(state.result.shapes[idx]);
  offsetShapeInPlace(copy, 12, 12);
  pushOp({ kind: 'insert', idx: idx + 1, shape: cloneShape(copy), label: `Duplicate shape #${idx + 1}` });
  state.result.shapes.splice(idx + 1, 0, copy);
  state.editSel = idx + 1;
  state.editSelSet = new Set([idx + 1]);
  refreshResultFromShapes(`Duplicated shape #${idx + 1}`);
}

function recolorSelected(color, label, beforeShape) {
  const idxs = selectedIdxs();
  if (!idxs.length || !state.result) return;
  const items = idxs.map(idx => {
    const before = (idxs.length === 1 && beforeShape) ? beforeShape : cloneShape(state.result.shapes[idx]);
    state.result.shapes[idx].fill = { kind: 'solid', color: color.slice() };
    return { idx, before, after: cloneShape(state.result.shapes[idx]) };
  });
  if (items.length === 1) {
    pushOp({ kind: 'set', idx: items[0].idx, before: items[0].before, after: items[0].after, label });
  } else {
    pushOp({ kind: 'multi', items, label });
  }
  refreshResultFromShapes(label);
}

function nudgeSelected(dx, dy) {
  const idxs = selectedIdxs();
  if (!idxs.length || !state.result) return;
  const now = performance.now();
  const ln = state.lastNudge;
  const sameSet = ln && ln.key === idxs.join(',');
  if (!sameSet || now - ln.time > 900) {
    const items = idxs.map(idx => ({ idx, before: cloneShape(state.result.shapes[idx]), after: null }));
    const op = items.length > 1
      ? { kind: 'multi', items, label: `Nudge ${items.length} shapes` }
      : { kind: 'set', idx: items[0].idx, before: items[0].before, after: null, label: `Nudge shape #${items[0].idx + 1}` };
    state.hist.push(op);
    if (state.hist.length > 50) state.hist.shift();
    state.future = [];
    state.lastNudge = { key: idxs.join(','), time: now, op, items };
  }
  state.lastNudge.time = now;
  state.nudgeActive = true;
  for (const idx of idxs) offsetShapeInPlace(state.result.shapes[idx], dx, dy);
  for (const it of state.lastNudge.items) it.after = cloneShape(state.result.shapes[it.idx]);
  if (state.lastNudge.op.kind === 'set') state.lastNudge.op.after = state.lastNudge.items[0].after;
  updateUndoButtons();
  scheduleEditRefresh();
}

function shapePath2D(shape) {
  const path = new Path2D();
  for (const poly of shapePolygons(shape)) {
    if (poly.length < 2) continue;
    path.moveTo(poly[0].x, poly[0].y);
    for (let i = 1; i < poly.length; i++) path.lineTo(poly[i].x, poly[i].y);
    path.closePath();
  }
  return path;
}

function drawWireframe() {
  const res = state.result;
  if (!res) return;
  const c = els.wireCanvas;
  c.width = res.width; c.height = res.height;
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, c.width, c.height);
  ctx.fillStyle = '#0a0f1a';
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.lineWidth = Math.max(1, res.width / 1100);
  for (const shape of res.shapes) {
    if (shape.prim && shape.prim.type === 'rect' && shape.prim.w >= res.width && shape.prim.h >= res.height) continue;
    ctx.strokeStyle = shape.strokeWidth > 0 ? 'rgba(250,204,21,0.85)' : 'rgba(56,189,248,0.75)';
    ctx.stroke(shapePath2D(shape));
  }
}
function setView(view) {
  state.view = view;
  els.viewTabs.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.dataset.view === view));
  const hasResult = !!state.result;
  els.resultImg.hidden = !(view === 'result' && hasResult);
  els.origCanvas.hidden = !(view === 'original');
  els.errorCanvas.hidden = !(view === 'error' && hasResult);
  els.wireCanvas.hidden = !(view === 'wireframe' && hasResult);
  els.editCanvas.hidden = !(state.editMode && view === 'result' && hasResult);
  els.compareBox.hidden = view !== 'compare';
  els.compareSlider.hidden = view !== 'compare';
  if (view === 'original') drawOriginal();
  if (view === 'error') drawErrorMap();
  if (view === 'wireframe') drawWireframe();
  if (state.editMode && view === 'result') drawEditOverlay();
  applyFrameSize();
}

function applyFrameSize() {
  const res = state.result;
  const w = res ? res.width : state.w;
  const h = res ? res.height : state.h;
  if (!w || !h) return;
  els.frame.style.aspectRatio = `${w} / ${h}`;
  els.frame.style.width = '';
  // Fit inside the stage while preserving aspect ratio.
  requestAnimationFrame(() => {
    const stage = els.stage.getBoundingClientRect();
    const availW = Math.max(120, stage.width - 48);
    const availH = Math.max(120, stage.height - 48);
    const scale = Math.min(availW / w, availH / h, 1.6);
    els.frame.style.width = `${Math.round(w * scale)}px`;
  });
}

function applyZoom() {
  els.stageInner.style.transform = `translate(${state.panX}px, ${state.panY}px) scale(${state.zoom})`;
  els.zoomReadout.textContent = state.zoom === 1 ? 'fit' : `${Math.round(state.zoom * 100)}%`;
}
function resetZoom() { state.zoom = 1; state.panX = 0; state.panY = 0; applyZoom(); }

function setCompare(pos) {
  state.comparePos = Math.max(0, Math.min(100, pos));
  els.compareSlider.value = String(Math.round(state.comparePos));
  els.compareTop.style.clipPath = `inset(0 ${100 - state.comparePos}% 0 0)`;
  els.compareDivider.style.left = `${state.comparePos}%`;
}

// Pan with drag when zoomed (pointer events on the stage).
let panStart = null;
els.stage.addEventListener('pointerdown', (e) => {
  if (state.zoom <= 1 || state.editMode) return;
  panStart = { x: e.clientX - state.panX, y: e.clientY - state.panY };
  els.stage.classList.add('pan');
  els.stage.setPointerCapture(e.pointerId);
});
els.stage.addEventListener('pointermove', (e) => {
  if (!panStart) return;
  state.panX = e.clientX - panStart.x;
  state.panY = e.clientY - panStart.y;
  applyZoom();
});
els.stage.addEventListener('pointerup', () => { panStart = null; els.stage.classList.remove('pan'); });
els.stage.addEventListener('dblclick', resetZoom);

// Shape dragging (edit mode): click a shape to select, drag to move it.
els.stage.addEventListener('pointerdown', (e) => {
  if (!state.editMode || !state.result) return;
  const pt = framePoint(e);
  const ctx = els.editCanvas.getContext('2d');
  let hit = -1;
  for (let i = state.editPaths.length - 1; i >= 0; i--) {
    if (ctx.isPointInPath(state.editPaths[i], pt.x, pt.y, 'evenodd')) { hit = i; break; }
  }
  if (e.shiftKey) {
    if (hit < 0) return;
    if (state.editSelSet.has(hit)) state.editSelSet.delete(hit);
    else state.editSelSet.add(hit);
    state.editSel = hit;
    drawEditOverlay();
    return;
  }
  if (hit < 0) {
    state.editSel = -1;
    state.editSelSet = new Set();
    drawEditOverlay();
    return;
  }
  state.editSel = hit;
  if (!state.editSelSet.has(hit)) state.editSelSet = new Set([hit]);
  const items = [...state.editSelSet].map(idx => ({ idx, orig: cloneShape(state.result.shapes[idx]) }));
  state.editDrag = { items, start: pt, dx: 0, dy: 0, moved: false };
  els.stage.setPointerCapture(e.pointerId);
  drawEditOverlay();
  e.preventDefault();
});
els.stage.addEventListener('pointermove', (e) => {
  if (!state.editDrag) return;
  const pt = framePoint(e);
  const d = state.editDrag;
  d.dx = pt.x - d.start.x;
  d.dy = pt.y - d.start.y;
  if (!d.moved && Math.hypot(d.dx, d.dy) < 1) return;
  d.moved = true;
  for (const it of d.items) {
    const fresh = cloneShape(it.orig);
    offsetShapeInPlace(fresh, d.dx, d.dy);
    state.result.shapes[it.idx] = fresh;
  }
  drawEditOverlay();
  scheduleEditRefresh();
});
els.stage.addEventListener('pointerup', () => {
  const d = state.editDrag;
  state.editDrag = null;
  if (d && d.moved) finalizeEdit(d);
  else drawEditOverlay();
});
els.btnUndo.onclick = undoShape;
els.btnRedo.onclick = redoShape;
window.addEventListener('keydown', (e) => {
  const tag = e.target?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target?.isContentEditable) return;
  if (state.editMode && state.editSel >= 0 && e.altKey && !e.ctrlKey && !e.metaKey) {
    const ak = e.key.toLowerCase();
    if (ak === 'h') { e.preventDefault(); flipSelected('h'); return; }
    if (ak === 'v') { e.preventDefault(); flipSelected('v'); return; }
    if (ak === 'r') { e.preventDefault(); rotateSelected(); return; }
  }
  if (state.editMode && state.editSel >= 0 && !(e.ctrlKey || e.metaKey)) {
    if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); deleteSelected(); return; }
    const step = e.shiftKey ? 10 : 1;
    const d = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
    if (d) { e.preventDefault(); nudgeSelected(d[0], d[1]); return; }
  }
  if (!(e.ctrlKey || e.metaKey)) return;
  const k = e.key.toLowerCase();
  if (k === 'd') { e.preventDefault(); duplicateSelected(); }
  else if (k === 'z' && !e.shiftKey) { e.preventDefault(); undoShape(); }
  else if ((k === 'z' && e.shiftKey) || k === 'y') { e.preventDefault(); redoShape(); }
});
window.addEventListener('keyup', (e) => {
  if (e.key.startsWith('Arrow') && state.nudgeActive) {
    state.nudgeActive = false;
    refreshResultFromShapes(null);
  }
});
els.btnEdit.onclick = () => {
  state.editMode = !state.editMode;
  els.btnEdit.setAttribute('aria-pressed', String(state.editMode));
  els.btnEdit.classList.toggle('active', state.editMode);
  if (state.view !== 'result') setView('result');
  els.editCanvas.hidden = !state.editMode;
  els.stage.classList.toggle('editing', state.editMode);
  document.body.classList.toggle('editing', state.editMode);
  updateUndoButtons();
  if (state.editMode && state.result) buildEditPaths();
  drawEditOverlay();
  log(state.editMode ? 'Shape edit on: click a shape and drag to move it.' : 'Shape edit off.', 'ac');
};

$('btnZoomIn').onclick = () => { state.zoom = Math.min(8, state.zoom * 1.3); applyZoom(); };
$('btnZoomOut').onclick = () => { state.zoom = Math.max(1, state.zoom / 1.3); if (state.zoom === 1) { state.panX = 0; state.panY = 0; } applyZoom(); };
$('btnZoomFit').onclick = resetZoom;
$('btnZoom100').onclick = () => {
  const res = state.result;
  const w = res ? res.width : state.w;
  // 1:1 = one image pixel per screen pixel: scale relative to fit width.
  const fitW = Math.max(1, els.frame.clientWidth);
  state.zoom = Math.min(8, Math.max(1, w / fitW));
  applyZoom();
};

els.compareBox.addEventListener('pointerdown', (e) => {
  const move = (ev) => {
    const rect = els.compareBox.getBoundingClientRect();
    setCompare(((ev.clientX - rect.left) / rect.width) * 100);
  };
  move(e);
  const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
});
els.compareSlider.addEventListener('input', () => setCompare(parseFloat(els.compareSlider.value)));

// --- Convert ----------------------------------------------------------------
function updateStatsUI(result, wallMs) {
  const s = result.stats;
  state.lastMode = s.mode;
  els.statPsnr.textContent = `${s.close20.toFixed(1)}%`;
  els.statMode.textContent = `PSNR ${s.psnr.toFixed(1)} dB · ${s.mode}${s.downscaled ? ' · downscaled' : ''}`;
  els.statBytes.textContent = fmtBytes(s.svgBytes);
  els.statSaved.textContent = `input: ${fmtBytes(state.w * state.h * 4)} (raw)`;
  els.statShapes.textContent = `${s.shapeCount}`;
  els.statSegs.textContent = `${s.segmentCount} segments · ${s.primitiveCount} primitives`;
  els.statColors.textContent = `${s.paletteSize}`;
  els.statRegions.textContent = `${s.regionCount} regions · eps×${s.epsScale}`;
  if (wallMs != null) els.timerLabel.textContent = `${wallMs} ms`;
  els.swatches.innerHTML = '';
  result.palette.slice(0, 24).forEach(c => {
    const sp = document.createElement('span');
    sp.style.background = rgbToHex(c);
    sp.title = rgbToHex(c);
    els.swatches.appendChild(sp);
  });
  if (result.palette.length > 24) {
    const more = document.createElement('span');
    more.className = 'more';
    more.textContent = `+${result.palette.length - 24}`;
    els.swatches.appendChild(more);
  }
  els.svgCode.value = result.svg;
  els.btnCopy.disabled = false;
  els.btnDownload.disabled = false;
  els.btnPng.disabled = false;
  els.btnSvgz.disabled = false;
  els.btnConvert.disabled = false;
  setStatus(`Done — ${fmtBytes(s.svgBytes)}, similarity ${s.close20.toFixed(1)}%`);
}

let workerSeq = 0;
function resetWorker() {
  if (state.worker) {
    try { state.worker.terminate(); } catch { /* ignore */ }
    state.worker = null;
  }
  if (state.workerReject) {
    const r = state.workerReject;
    state.workerReject = null;
    r(new Error('superseded'));
  }
  state.workerBusy = false;
}

function traceViaWorker(rgba, w, h, opts, onProgress) {
  if (state.workerBusy) resetWorker();
  if (!state.worker) {
    state.worker = new Worker(new URL('./worker.js?v=10', import.meta.url), { type: 'module' });
  }
  const worker = state.worker;
  const seq = ++workerSeq;
  state.workerBusy = true;
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      worker.removeEventListener('message', onMsg);
      worker.removeEventListener('error', onErr);
      if (state.workerReject === wrappedReject) state.workerReject = null;
      state.workerBusy = false;
    };
    const onMsg = (e) => {
      if (seq !== workerSeq) return;
      if (e.data?.type === 'progress') { onProgress?.(e.data.stage); return; }
      cleanup(); resolve(e.data);
    };
    const onErr = (err) => {
      if (seq !== workerSeq) return;
      cleanup();
      reject(err.error || new Error('worker error'));
    };
    const wrappedReject = (e) => { cleanup(); reject(e); };
    state.workerReject = wrappedReject;
    worker.addEventListener('message', onMsg);
    worker.addEventListener('error', onErr);
    const buf = rgba.buffer.slice(rgba.byteOffset, rgba.byteOffset + rgba.byteLength);
    const { onProgress: _drop, ...wireOpts } = opts;
    worker.postMessage({ rgba: buf, w, h, opts: wireOpts }, [buf]);
  });
}

// --- Batch queue / filmstrip -----------------------------------------------
let itemSeq = 0;

function currentItem() {
  return state.items.find(i => i.id === state.activeId) || null;
}

function syncActiveToItem() {
  const it = currentItem();
  if (it) {
    it.rgba = state.rgba;
    it.rgbaOrig = state.rgbaOrig;
    it.transformed = state.transformed;
  }
}

function ensureActiveItem() {
  let item = currentItem();
  if (!item && state.rgba) {
    item = { id: ++itemSeq, name: state.name || 'image', rgba: state.rgba, rgbaOrig: state.rgbaOrig, w: state.w, h: state.h, thumbUrl: null, status: 'queued', result: null, error: '' };
    state.items.push(item);
    state.activeId = item.id;
    renderFilmstrip();
  }
  return item;
}

function clearResultUI() {
  els.resultImg.removeAttribute('src');
  els.compareImg.removeAttribute('src');
  els.statPsnr.textContent = '—';
  els.statMode.textContent = 'mode: —';
  els.statBytes.textContent = '—';
  els.statSaved.textContent = 'vs input: —';
  els.statShapes.textContent = '—';
  els.statSegs.textContent = '—';
  els.statColors.textContent = '—';
  els.statRegions.textContent = '—';
  els.swatches.innerHTML = '';
  els.svgCode.value = '';
  els.btnCopy.disabled = true;
  els.btnDownload.disabled = true;
  els.btnPng.disabled = true;
  els.btnSvgz.disabled = true;
}

function applyResultToUI(result, wallMs) {
  state.result = result;
  state.editSel = -1;
  state.editSelSet = new Set();
  state.hist = [];
  state.future = [];
  updateUndoButtons();
  if (state.blobUrl) URL.revokeObjectURL(state.blobUrl);
  const blob = new Blob([result.svg], { type: 'image/svg+xml' });
  state.blobUrl = URL.createObjectURL(blob);
  els.resultImg.src = state.blobUrl;
  els.compareImg.src = state.blobUrl;
  drawOriginal();
  drawErrorMap();
  setCompare(state.comparePos);
  setView(state.view === 'original' ? 'result' : state.view);
  applyFrameSize();
  els.traceOverlay.hidden = true;
  updateStatsUI(result, wallMs);
  if (state.editMode) buildEditPaths();
}

function setActiveFromItem(item) {
  state.activeId = item.id;
  state.rgba = item.rgba;
  state.rgbaOrig = item.rgbaOrig || item.rgba;
  state.transformed = !!item.transformed;
  state.w = item.w; state.h = item.h; state.name = item.name;
  els.btnRestoreColors.hidden = !state.transformed;
  els.imgInfo.textContent = `${item.name} · ${item.w}×${item.h}`;
  els.landing.hidden = true;
  els.workspace.hidden = false;
  els.landError.hidden = true;
  state.result = item.result || null;
  state.editSel = -1;
  state.editSelSet = new Set();
  state.hist = [];
  state.future = [];
  updateUndoButtons();
  resetZoom();
  if (item.result) applyResultToUI(item.result, null);
  else { clearResultUI(); setView(state.view); }
  renderFilmstrip();
  log(`Loaded ${item.name} (${item.w}×${item.h})`, 'ac');
}

function activateItem(id) {
  if (id === state.activeId) return;
  syncActiveToItem();
  const item = state.items.find(i => i.id === id);
  if (!item) return;
  setActiveFromItem(item);
  if (!item.result && item.status === 'queued') processQueue();
}

function removeItem(id) {
  const idx = state.items.findIndex(i => i.id === id);
  if (idx < 0) return;
  const [item] = state.items.splice(idx, 1);
  if (item.thumbUrl && item.thumbUrl.startsWith('blob:')) URL.revokeObjectURL(item.thumbUrl);
  if (id === state.activeId) {
    state.activeId = null;
    if (state.items.length) setActiveFromItem(state.items[0]);
    else {
      state.result = null;
      els.landing.hidden = false;
      els.workspace.hidden = true;
    }
  }
  renderFilmstrip();
}

function renderFilmstrip() {
  const done = state.items.filter(i => i.status === 'done').length;
  els.btnZip.hidden = done < 2;
  els.btnCancelQueue.hidden = !state.items.some(i => i.status === 'queued' || i.status === 'tracing');
  if (!state.items.length) {
    els.filmstrip.hidden = true;
    els.filmstrip.innerHTML = '';
    return;
  }
  els.filmstrip.hidden = false;
  els.filmstrip.innerHTML = '';
  for (const item of state.items) {
    const el = document.createElement('div');
    el.className = 'thumb' + (item.id === state.activeId ? ' active' : '') + (item.status === 'error' ? ' err' : '');
    el.title = item.name;
    if (item.thumbUrl) {
      const img = document.createElement('img');
      img.src = item.thumbUrl;
      img.alt = item.name;
      el.appendChild(img);
    } else {
      const ph = document.createElement('img');
      ph.alt = item.name;
      el.appendChild(ph);
    }
    const cap = document.createElement('div');
    cap.className = 'thumb-cap';
    cap.textContent = item.status === 'done' && item.result
      ? `${fmtBytes(item.result.svg.length)} · ${item.result.stats.close20.toFixed(0)}%`
      : item.status === 'tracing' ? 'tracing…'
      : item.status === 'error' ? (item.error || 'failed').slice(0, 42)
      : 'queued';
    const rm = document.createElement('button');
    rm.className = 'thumb-x';
    rm.textContent = '×';
    rm.title = 'Remove';
    rm.onclick = (e) => { e.stopPropagation(); removeItem(item.id); };
    el.append(cap, rm);
    el.onclick = () => activateItem(item.id);
    els.filmstrip.appendChild(el);
  }
  // Always-visible affordance to add more images without leaving the workspace.
  const add = document.createElement('label');
  add.className = 'thumb thumb-add';
  add.htmlFor = 'fileInput';
  add.title = 'Add images';
  add.innerHTML = '<span class="thumb-plus">+</span><span class="thumb-cap">Add images</span>';
  els.filmstrip.appendChild(add);
}

async function traceWithTarget(rgba, w, h, baseOpts, onProgress) {
  const opts = { ...baseOpts };
  let aborted = false;
  const attempt = async () => {
    try {
      const data = await traceViaWorker(rgba, w, h, opts, onProgress);
      if (!data.ok) throw new Error(data.error || 'worker trace failed');
      return {
        svg: data.svg, stats: data.stats, palette: data.palette, shapes: data.shapes,
        width: data.width, height: data.height,
        rendered: new Uint8ClampedArray(data.rendered),
        workRgba: new Uint8ClampedArray(data.workRgba),
      };
    } catch (werr) {
      if (werr.message === 'superseded') { aborted = true; return null; }
      log(`Worker unavailable (${werr.message}) — tracing inline.`, 'wn');
      return traceImage(rgba, w, h, { ...opts, onProgress });
    }
  };
  let result = await attempt();
  if (aborted || !result) return { result: null, aborted };
  const target = parseInt(els.optTargetSize?.value || '0', 10) || 0;
  if (target > 0) {
    const baseLambda = { compact: 450, balanced: 120, fidelity: 20, exact: 5 }[opts.preset] ?? 120;
    let lambda = opts.penaltyPerByte ?? baseLambda;
    let rounds = 0;
    while (!aborted && result && result.svg.length > target && rounds < 4) {
      const factor = Math.min(8, Math.max(2, Math.pow(result.svg.length / target, 2.2)));
      lambda = Math.ceil(lambda * factor);
      opts.penaltyPerByte = lambda;
      if (onProgress) log(`Over target (${fmtBytes(result.svg.length)} > ${fmtBytes(target)}) — retracing with penalty ${lambda}…`, 'ac');
      result = await attempt();
      rounds++;
    }
    if (!aborted && result && rounds === 0 && result.svg.length < target * 0.55) {
      const l2 = Math.max(8, Math.floor(lambda / 2.2));
      if (l2 < lambda) {
        opts.penaltyPerByte = l2;
        if (onProgress) log(`Well under target — retracing with penalty ${l2} for more detail…`, 'ac');
        result = await attempt();
      }
    }
  }
  return { result, aborted };
}

async function processQueue() {
  const runId = ++state.queueRunId;
  for (;;) {
    if (runId !== state.queueRunId) return;
    const item = state.items.find(i => i.id === state.activeId && i.status === 'queued')
      || state.items.find(i => i.status === 'queued');
    if (!item) { renderFilmstrip(); return; }
    const isActive = item.id === state.activeId;
    item.status = 'tracing';
    renderFilmstrip();
    const opts = readOptions();
    updateUrlParams();
    let stageLabel = 'Tracing';
    let timer = null;
    const t0 = performance.now();
    if (isActive) {
      els.btnConvert.disabled = true;
      setStatus(`Tracing (${opts.preset})…`, true);
      els.traceOverlay.hidden = false;
      log(`Trace started: ${item.name} (preset=${opts.preset}, simplify=${opts.simplifyEps}px)`, 'ac');
      timer = setInterval(() => {
        const s = Math.round((performance.now() - t0) / 1000);
        if (els.traceHint) els.traceHint.textContent = `${stageLabel} · ${s}s`;
      }, 250);
    }
    try {
      const { result, aborted } = await traceWithTarget(item.rgba, item.w, item.h, opts, isActive ? (s) => { stageLabel = s; } : null);
      if (timer) clearInterval(timer);
      if (aborted || runId !== state.queueRunId) {
        if (result) { item.result = result; item.status = 'done'; }
        else item.status = 'queued';
        if (runId === state.queueRunId && isActive) els.traceOverlay.hidden = true;
        renderFilmstrip();
        return;
      }
      item.result = result;
      item.status = 'done';
      const wall = Math.round(performance.now() - t0);
      if (isActive) {
        els.traceOverlay.hidden = true;
        applyResultToUI(result, wall);
        const s = result.stats;
        log(`Done in ${wall} ms: mode=${s.mode}, palette=${s.paletteSize}, regions=${s.regionCount}, paths=${s.shapeCount}, segments=${s.segmentCount}, PSNR=${s.psnr.toFixed(2)} dB, ${s.svgBytes} B`, 'ok');
        log(`Stages(ms): ${Object.entries(s.stageMs).map(([k, v]) => `${k}=${v}`).join(' ')}`, '');
        if (s.optimize) {
          const o = s.optimize;
          log(`Artist: ${o.accepted} accepted edits (refit ${o.colorRefits}, simplify ${o.simplified}, prune ${o.pruned}, merge ${o.merged}, inject ${o.injected}, coord ${o.coordMoves}, gradient ${o.gradientMoves}, z-order ${o.zSwaps}) in ${o.timeMs} ms — loss ${o.initialLoss.toLocaleString()} → ${o.finalLoss.toLocaleString()}`, 'ok');
        }
        els.btnConvert.disabled = false;
      } else {
        log(`Traced ${item.name}: ${fmtBytes(result.svg.length)}, similarity ${result.stats.close20.toFixed(1)}%`, 'ok');
      }
    } catch (err) {
      if (timer) clearInterval(timer);
      item.status = 'error';
      item.error = err.message;
      if (isActive) {
        els.traceOverlay.hidden = true;
        setStatus('Failed — see log');
        els.btnConvert.disabled = false;
        const wrap = document.getElementById('logBoxWrap');
        if (wrap) wrap.open = true;
      }
      log(`Trace failed for ${item.name}: ${err.message}`, 'wn');
    }
    renderFilmstrip();
  }
}

// --- ZIP export (store/deflate, no dependencies) ------------------------------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes) {
  let c = -1;
  for (let i = 0; i < bytes.length; i++) c = (c >>> 8) ^ CRC_TABLE[(c ^ bytes[i]) & 255];
  return (c ^ -1) >>> 0;
}
async function deflateRaw(bytes) {
  if (typeof CompressionStream === 'undefined') return null;
  try {
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch { return null; }
}
async function buildZipBlob() {
  const enc = new TextEncoder();
  const parts = [];
  const central = [];
  let offset = 0;
  const usedNames = new Set();
  const now = new Date();
  const dosTime = ((now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1)) & 0xffff;
  const dosDate = (((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()) & 0xffff;
  let fileCount = 0;
  for (const item of state.items) {
    if (item.status !== 'done' || !item.result) continue;
    fileCount++;
    let fname = (item.name || 'image').replace(/\.[^.]+$/, '').replace(/[^\w\- ]+/g, '_').trim() || 'image';
    let uniq = `${fname}.svg`;
    let k = 2;
    while (usedNames.has(uniq)) uniq = `${fname}-${k++}.svg`;
    usedNames.add(uniq);
    const nameBytes = enc.encode(uniq);
    const raw = enc.encode(item.result.svg);
    const deflated = await deflateRaw(raw);
    const data = deflated || raw;
    const method = deflated ? 8 : 0;
    const crc = crc32(raw);
    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x800, true);
    lh.setUint16(8, method, true); lh.setUint16(10, dosTime, true); lh.setUint16(12, dosDate, true);
    lh.setUint32(14, crc, true); lh.setUint32(18, data.length, true); lh.setUint32(22, raw.length, true);
    lh.setUint16(26, nameBytes.length, true); lh.setUint16(28, 0, true);
    parts.push(new Uint8Array(lh.buffer), nameBytes, data);
    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0x800, true);
    ch.setUint16(10, method, true); ch.setUint16(12, dosTime, true); ch.setUint16(14, dosDate, true);
    ch.setUint32(16, crc, true); ch.setUint32(20, data.length, true); ch.setUint32(24, raw.length, true);
    ch.setUint16(28, nameBytes.length, true);
    ch.setUint32(42, offset, true);
    central.push(new Uint8Array(ch.buffer), nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const centralStart = offset;
  let centralSize = 0;
  for (const c of central) centralSize += c.length;
  const eocd = new DataView(new ArrayBuffer(22));
  eocd.setUint32(0, 0x06054b50, true);
  eocd.setUint16(8, fileCount, true); eocd.setUint16(10, fileCount, true);
  eocd.setUint32(12, centralSize, true); eocd.setUint32(16, centralStart, true);
  return new Blob([...parts, ...central, new Uint8Array(eocd.buffer)], { type: 'application/zip' });
}
els.btnZip.onclick = async () => {
  const blob = await buildZipBlob();
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'png2svg-batch.zip';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  log(`Saved batch ZIP (${fmtBytes(blob.size)})`, 'ok');
};
els.btnCancelQueue.onclick = () => {
  state.queueRunId++;
  resetWorker();
  for (const it of state.items) if (it.status === 'tracing') it.status = 'queued';
  els.traceOverlay.hidden = true;
  els.btnConvert.disabled = false;
  log('Queue stopped.', 'wn');
  renderFilmstrip();
};

async function convert() {
  if (!state.rgba) return;
  const item = ensureActiveItem();
  if (!item) return;
  syncActiveToItem();
  item.status = 'queued';
  item.result = null;
  processQueue();
}

els.btnConvert.onclick = convert;
els.btnNew.onclick = () => {
  els.landing.hidden = false;
  els.workspace.hidden = true;
};
els.btnDownload.onclick = () => {
  if (!state.result) return;
  const a = document.createElement('a');
  a.href = state.blobUrl;
  const base = (state.name || 'image').replace(/\.[^.]+$/, '');
  a.download = `${base || 'image'}.svg`;
  a.click();
};
els.btnCopy.onclick = async () => {
  if (!state.result) return;
  try {
    await navigator.clipboard.writeText(state.result.svg);
    log('SVG copied to clipboard', 'ok');
  } catch {
    els.svgCode.select();
    document.execCommand('copy');
    log('SVG copied to clipboard', 'ok');
  }
};

// --- Quick actions ------------------------------------------------------------
function markTransformed() {
  state.transformed = true;
  els.btnRestoreColors.hidden = false;
}
els.btnFlatten.onclick = () => {
  els.optGradients.checked = false;
  els.optPosterize.checked = false;
  els.optColorsAuto.checked = false;
  els.optColors.disabled = false;
  els.optColors.value = '8';
  els.valColors.textContent = '8';
  log('Flatten: gradients off, palette capped at 8 colours.', 'ac');
  convert();
};
els.btnBW.onclick = () => {
  const src = state.rgbaOrig || state.rgba;
  if (!src) return;
  const out = new Uint8ClampedArray(src);
  for (let i = 0; i < out.length; i += 4) {
    const lum = Math.round(0.299 * src[i] + 0.587 * src[i + 1] + 0.114 * src[i + 2]);
    out[i] = lum; out[i + 1] = lum; out[i + 2] = lum;
  }
  state.rgba = out;
  markTransformed();
  log('Converted to grayscale, retracing…', 'ac');
  convert();
};
els.btnCutBg.onclick = () => {
  const src = state.rgbaOrig || state.rgba;
  if (!src) return;
  const out = new Uint8ClampedArray(src);
  const { w, h } = state;
  const counts = new Map();
  const borderIdx = [];
  for (let x = 0; x < w; x++) borderIdx.push(x, (h - 1) * w + x);
  for (let y = 0; y < h; y++) borderIdx.push(y * w, y * w + w - 1);
  for (const i of borderIdx) {
    const p = i * 4;
    if (src[p + 3] < 128) continue;
    const k = `${src[p] >> 4},${src[p + 1] >> 4},${src[p + 2] >> 4}`;
    const e = counts.get(k) || [0, 0, 0, 0];
    e[0] += src[p]; e[1] += src[p + 1]; e[2] += src[p + 2]; e[3]++;
    counts.set(k, e);
  }
  let best = null;
  for (const e of counts.values()) if (!best || e[3] > best[3]) best = e;
  if (!best) return;
  const br = best[0] / best[3], bgc = best[1] / best[3], bb = best[2] / best[3];
  for (let i = 0; i < w * h; i++) {
    const p = i * 4;
    const dr = src[p] - br, dg = src[p + 1] - bgc, db = src[p + 2] - bb;
    if (dr * dr + dg * dg + db * db < 900) out[p + 3] = 0;
  }
  state.rgba = out;
  markTransformed();
  els.optTransparent.value = 'always';
  log('Border colour cut to transparency, retracing…', 'ac');
  convert();
};
els.btnRestoreColors.onclick = () => {
  if (state.rgbaOrig) state.rgba = new Uint8ClampedArray(state.rgbaOrig);
  state.transformed = false;
  els.btnRestoreColors.hidden = true;
  els.optTransparent.value = 'auto';
  els.optGradients.checked = true;
  els.optColorsAuto.checked = true;
  els.optColors.disabled = true;
  els.valColors.textContent = 'auto';
  log('Original colours restored, retracing…', 'ac');
  convert();
};
els.btnPng.onclick = async () => {
  if (!state.result || !state.blobUrl) return;
  const img = new Image();
  await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject; img.src = state.blobUrl; });
  const c = document.createElement('canvas');
  const targetW = parseInt(els.pngSize?.value || '0', 10) || state.w;
  c.width = targetW;
  c.height = Math.max(1, Math.round(targetW * state.result.height / state.result.width));
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  c.toBlob((blob) => {
    if (!blob) return;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${(state.name || 'image').replace(/\.[^.]+$/, '') || 'image'}.png`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }, 'image/png');
};

// --- Shape edit actions -------------------------------------------------------
els.btnDelete.onclick = deleteSelected;
els.btnDuplicate.onclick = duplicateSelected;
els.btnFlipH.onclick = () => flipSelected('h');
els.btnFlipV.onclick = () => flipSelected('v');
els.btnRotate.onclick = rotateSelected;
els.btnForward.onclick = () => moveSelectedZ(1);
els.btnBackward.onclick = () => moveSelectedZ(-1);
els.swatches.addEventListener('click', (e) => {
  const sp = e.target.closest('span');
  if (!sp || !state.editMode) return;
  const m = /^#([0-9a-f]{6})$/i.exec(sp.title || '');
  if (!m) return;
  const n = parseInt(m[1], 16);
  const rgb = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  if (state.editSel >= 0) {
    recolorSelected(rgb, `Recolor shape #${state.editSel + 1} ${sp.title}`);
  } else {
    const tn = parseInt(els.editColor.value.slice(1), 16);
    const trgb = [(tn >> 16) & 255, (tn >> 8) & 255, tn & 255];
    recolorAll(rgb, trgb, sp.title.toLowerCase(), els.editColor.value.toLowerCase());
  }
});
let colorBefore = null;
els.editColor.addEventListener('focus', () => {
  colorBefore = state.editSel >= 0 && state.result ? cloneShape(state.result.shapes[state.editSel]) : null;
});
els.editColor.addEventListener('input', () => {
  if (state.editSel < 0 || !state.result) return;
  const n = parseInt(els.editColor.value.slice(1), 16);
  state.result.shapes[state.editSel].fill = { kind: 'solid', color: [(n >> 16) & 255, (n >> 8) & 255, n & 255] };
  scheduleEditRefresh();
});
els.editColor.addEventListener('change', () => {
  if (state.editSel < 0 || !state.result || !colorBefore) return;
  const idx = state.editSel;
  pushOp({ kind: 'set', idx, before: colorBefore, after: cloneShape(state.result.shapes[idx]), label: `Recolor shape #${idx + 1}` });
  colorBefore = null;
  refreshResultFromShapes(`Recolored shape #${idx + 1} ${els.editColor.value}`);
});

els.btnSvgz.onclick = async () => {
  if (!state.result) return;
  const base = (state.name || 'image').replace(/\.[^.]+$/, '') || 'image';
  try {
    if (typeof CompressionStream === 'undefined') throw new Error('CompressionStream unsupported in this browser');
    const stream = new Blob([state.result.svg]).stream().pipeThrough(new CompressionStream('gzip'));
    const blob = await new Response(stream).blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${base}.svgz`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    log(`Saved SVGZ (${fmtBytes(blob.size)})`, 'ok');
  } catch (err) {
    log(`SVGZ export failed: ${err.message}`, 'wn');
  }
};

// --- URL parameters (shareable configurations) --------------------------------
function applyUrlParams() {
  const q = new URLSearchParams(location.search);
  if (![...q.keys()].length) return;
  const preset = q.get('preset');
  if (preset && PRESETS[preset]) document.querySelector(`.preset[data-preset="${preset}"]`)?.click();
  if (q.get('posterize') === '1' && els.optPosterize) els.optPosterize.checked = true;
  if (q.get('simplify')) { els.optSimplify.value = q.get('simplify'); els.valSimplify.textContent = q.get('simplify'); }
  if (q.get('colors')) {
    els.optColorsAuto.checked = false; els.optColors.disabled = false;
    els.optColors.value = q.get('colors'); els.valColors.textContent = q.get('colors');
  }
  if (q.get('minarea')) {
    els.optMinAreaAuto.checked = false; els.optMinArea.disabled = false;
    els.optMinArea.value = q.get('minarea'); els.valMinArea.textContent = q.get('minarea');
  }
  if (q.get('maxdim')) els.optMaxDim.value = q.get('maxdim');
  if (q.get('time')) els.optTime.value = q.get('time');
  if (q.get('seg')) els.optSegmentation.value = q.get('seg');
  if (q.get('gradients') === '0') els.optGradients.checked = false;
  if (q.get('subpixel') === '0' && els.optSubpixel) els.optSubpixel.checked = false;
  if (q.get('transparent')) els.optTransparent.value = q.get('transparent');
  if (q.get('target')) els.optTargetSize.value = q.get('target');
  log('Applied configuration from URL parameters.', 'ac');
}

function updateUrlParams() {
  const q = new URLSearchParams();
  q.set('preset', currentPreset());
  q.set('simplify', els.optSimplify.value);
  if (!els.optColorsAuto.checked) q.set('colors', els.optColors.value);
  if (!els.optMinAreaAuto.checked) q.set('minarea', els.optMinArea.value);
  q.set('maxdim', els.optMaxDim.value);
  q.set('time', els.optTime.value);
  q.set('seg', els.optSegmentation.value);
  if (!els.optGradients.checked) q.set('gradients', '0');
  if (els.optSubpixel && !els.optSubpixel.checked) q.set('subpixel', '0');
  if (els.optPosterize?.checked) q.set('posterize', '1');
  if (els.optTransparent.value !== 'auto') q.set('transparent', els.optTransparent.value);
  if (els.optTargetSize?.value !== '0') q.set('target', els.optTargetSize.value);
  history.replaceState(null, '', `${location.pathname}?${q.toString()}`);
}

// --- Controls ---------------------------------------------------------------
els.presetGrid.addEventListener('click', (e) => {
  const btn = e.target.closest('.preset');
  if (!btn) return;
  els.presetGrid.querySelectorAll('.preset').forEach(b => b.classList.toggle('active', b === btn));
  state.preset = btn.dataset.preset;
  if (els.optPosterize) els.optPosterize.checked = state.preset === 'posterize';
  const p = PRESETS[state.preset] || PRESETS.balanced;
  const eps = (state.lastMode && state.lastMode !== 'flat' && p.simplifyEpsPhoto) ? p.simplifyEpsPhoto : p.simplifyEps;
  const timeMap = { compact: '1000', balanced: '4000', fidelity: '10000', exact: '20000', posterize: '4000' };
  if (els.optTime) els.optTime.value = timeMap[state.preset] || '4000';
  els.optSimplify.value = String(eps);
  els.valSimplify.textContent = String(eps);
  log(`Preset: ${state.preset}`);
});
els.optSimplify.addEventListener('input', () => { els.valSimplify.textContent = els.optSimplify.value; });
els.optColorsAuto.addEventListener('change', () => {
  els.optColors.disabled = els.optColorsAuto.checked;
  els.valColors.textContent = els.optColorsAuto.checked ? 'auto' : els.optColors.value;
});
els.optColors.addEventListener('input', () => { els.valColors.textContent = els.optColors.value; });
els.optMinAreaAuto.addEventListener('change', () => {
  els.optMinArea.disabled = els.optMinAreaAuto.checked;
  els.valMinArea.textContent = els.optMinAreaAuto.checked ? 'auto' : els.optMinArea.value;
});
els.optMinArea.addEventListener('input', () => { els.valMinArea.textContent = els.optMinArea.value; });
els.viewTabs.addEventListener('click', (e) => {
  const tab = e.target.closest('.tab');
  if (tab) setView(tab.dataset.view);
});

// --- Input sources ----------------------------------------------------------
// The dropzone is a <label for="fileInput">: native label activation opens
// the picker reliably on mobile (synthetic .click() on a hidden input does
// not). Keyboard users get Enter/Space via the handler below.
els.dropzone.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); els.fileInput.click(); } });
els.fileInput.addEventListener('change', () => {
  loadFiles(els.fileInput.files);
});
['dragenter', 'dragover'].forEach(ev => els.dropzone.addEventListener(ev, (e) => { e.preventDefault(); els.dropzone.classList.add('drag'); }));
['dragleave', 'drop'].forEach(ev => els.dropzone.addEventListener(ev, (e) => { e.preventDefault(); els.dropzone.classList.remove('drag'); }));
els.dropzone.addEventListener('drop', (e) => {
  if (e.dataTransfer.files.length) loadFiles(e.dataTransfer.files);
});
// Drop an image anywhere (landing or workspace), not just on the zone.
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  if (e.defaultPrevented) return; // dropzone handler already took it
  const f = e.dataTransfer?.files?.[0];
  if (f && f.type.startsWith('image/')) { e.preventDefault(); loadFiles(e.dataTransfer.files); }
});
window.addEventListener('paste', (e) => {
  const item = [...(e.clipboardData?.items || [])].find(i => i.type.startsWith('image/'));
  if (item) loadFile(item.getAsFile());
});

async function decodeFileToRgba(file) {
  const maxSide = 2400;
  const c = document.createElement('canvas');
  try {
    const url = URL.createObjectURL(file);
    const img = new Image();
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('decode timed out')), 20000);
      img.onload = () => { clearTimeout(timer); resolve(); };
      img.onerror = () => { clearTimeout(timer); reject(new Error('img decode failed')); };
      img.src = url;
    });
    const sc = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
    c.width = Math.max(1, Math.round(img.naturalWidth * sc));
    c.height = Math.max(1, Math.round(img.naturalHeight * sc));
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    URL.revokeObjectURL(url);
  } catch (e1) {
    let bmp;
    try {
      bmp = await createImageBitmap(file);
    } catch (e2) {
      throw new Error('this browser could not decode the file (unsupported format?)');
    }
    const sc = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
    c.width = Math.max(1, Math.round(bmp.width * sc));
    c.height = Math.max(1, Math.round(bmp.height * sc));
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    bmp.close?.();
  }
  const data = c.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, c.width, c.height).data;
  return { rgba: new Uint8ClampedArray(data), w: c.width, h: c.height };
}

async function loadFiles(fileList) {
  const files = [...fileList].filter(f => f && (f.type.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(f.name || '')));
  if (!files.length) return;
  document.querySelectorAll('.sample').forEach(b => b.classList.remove('active'));
  const newItems = [];
  for (const file of files) {
    try {
      const { rgba, w, h } = await decodeFileToRgba(file);
      const item = { id: ++itemSeq, name: file.name || 'pasted image', rgba, rgbaOrig: new Uint8ClampedArray(rgba), w, h, thumbUrl: URL.createObjectURL(file), status: 'queued', result: null, error: '' };
      state.items.push(item);
      newItems.push(item);
    } catch (err) {
      const msg = `Could not load "${file.name || 'image'}": ${err.message}`;
      log(msg, 'wn');
      els.landError.textContent = msg;
      els.landError.hidden = false;
      setStatus(msg);
      const wrap = document.getElementById('logBoxWrap');
      if (wrap) wrap.open = true;
    }
  }
  if (!newItems.length) return;
  els.landError.hidden = true;
  syncActiveToItem();
  setActiveFromItem(newItems[0]);
  processQueue();
}

function loadFile(file) {
  return loadFiles([file]);
}

document.querySelectorAll('.sample').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.sample').forEach(b => b.classList.toggle('active', b === btn));
    const canvas = SAMPLES[btn.dataset.sample]();
    const info = extractRgba(canvas);
    const thumbC = document.createElement('canvas');
    thumbC.width = 160;
    thumbC.height = Math.max(1, Math.round(160 * info.h / info.w));
    thumbC.getContext('2d').drawImage(canvas, 0, 0, thumbC.width, thumbC.height);
    syncActiveToItem();
    const item = { id: ++itemSeq, name: `${btn.dataset.sample} sample`, rgba: info.rgba, rgbaOrig: new Uint8ClampedArray(info.rgba), w: info.w, h: info.h, thumbUrl: thumbC.toDataURL(), status: 'queued', result: null, error: '' };
    state.items.push(item);
    setActiveFromItem(item);
    processQueue();
  });
});

window.addEventListener('resize', applyFrameSize);

// --- Init: landing first; workspace appears on first image load ------------
applyUrlParams();
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}
log('png2svg ready. Drop an image, pick a sample, or paste (Ctrl+V).', 'ac');
