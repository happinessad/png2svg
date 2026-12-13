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
  btnPng: $('btnPng'), btnFlatten: $('btnFlatten'), btnBW: $('btnBW'),
  btnCutBg: $('btnCutBg'), btnRestoreColors: $('btnRestoreColors'),
  btnUndo: $('btnUndo'), btnRedo: $('btnRedo'),
  btnDelete: $('btnDelete'), btnDuplicate: $('btnDuplicate'), editColor: $('editColor'),
  landError: $('landError'), traceOverlay: $('traceOverlay'), traceHint: $('traceHint'),
};

const state = {
  rgba: null, rgbaOrig: null, transformed: false, w: 0, h: 0, name: '',
  result: null, blobUrl: null,
  view: 'result', zoom: 1, panX: 0, panY: 0,
  preset: 'balanced', comparePos: 50,
  editMode: false, editSel: -1, editPaths: [], editDrag: null, editBlobUrl: null,
  hist: [], future: [], lastNudge: null, nudgeActive: false, editSelSet: new Set(),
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
function loadCanvas(canvas, name) {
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
  const ctx = src.getContext('2d', { willReadFrequently: true });
  const data = ctx.getImageData(0, 0, w, h).data;
  state.rgba = new Uint8ClampedArray(data);
  state.rgbaOrig = new Uint8ClampedArray(data);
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
    const svg = buildSvg(res.shapes, res.width, res.height, { width: state.w, height: state.h, decimals: res.stats.decimals ?? 1 });
    if (state.editBlobUrl) URL.revokeObjectURL(state.editBlobUrl);
    state.editBlobUrl = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
    els.resultImg.src = state.editBlobUrl;
    els.compareImg.src = state.editBlobUrl;
  });
}

function refreshResultFromShapes(label) {
  const res = state.result;
  if (!res) return;
  const svg = buildSvg(res.shapes, res.width, res.height, { width: state.w, height: state.h, decimals: res.stats.decimals ?? 1 });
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
  else state.editSel = op.idx;
  updateUndoButtons();
  refreshResultFromShapes(`Redo: ${op.label}`);
}

function selectedIdxs() {
  if (state.editSelSet.size) return [...state.editSelSet].sort((a, b) => a - b);
  return state.editSel >= 0 ? [state.editSel] : [];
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
    state.worker = new Worker(new URL('./worker.js?v=9', import.meta.url), { type: 'module' });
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

async function convert() {
  if (!state.rgba) return;
  const opts = readOptions();
  els.btnConvert.disabled = true;
  setStatus(`Tracing (${opts.preset})…`, true);
  els.traceOverlay.hidden = false;
  log(`Trace started: preset=${opts.preset}, simplify=${opts.simplifyEps}px`, 'ac');
  // Let the UI paint before the synchronous trace blocks.
  await new Promise(r => setTimeout(r, 30));
  const t0 = performance.now();
  let stageLabel = 'Tracing';
  const timer = setInterval(() => {
    const s = Math.round((performance.now() - t0) / 1000);
    if (els.traceHint) els.traceHint.textContent = `${stageLabel} · ${s}s`;
  }, 250);
  const onProgress = (stage) => { stageLabel = stage; };
  let result;
  let aborted = false;
  const traceAttempt = async () => {
    try {
      const data = await traceViaWorker(state.rgba, state.w, state.h, opts, onProgress);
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
      return traceImage(state.rgba, state.w, state.h, { ...opts, onProgress });
    }
  };
  try {
    result = await traceAttempt();
    if (aborted) { clearInterval(timer); return; }
    const target = parseInt(els.optTargetSize?.value || '0', 10) || 0;
    if (target > 0) {
      const baseLambda = { compact: 450, balanced: 120, fidelity: 20, exact: 5 }[opts.preset] ?? 120;
      let lambda = opts.penaltyPerByte ?? baseLambda;
      let rounds = 0;
      while (!aborted && result && result.svg.length > target && rounds < 4) {
        const factor = Math.min(8, Math.max(2, Math.pow(result.svg.length / target, 2.2)));
        lambda = Math.ceil(lambda * factor);
        opts.penaltyPerByte = lambda;
        log(`Over target (${fmtBytes(result.svg.length)} > ${fmtBytes(target)}) — retracing with penalty ${lambda}…`, 'ac');
        result = await traceAttempt();
        rounds++;
      }
      if (!aborted && result && rounds === 0 && result.svg.length < target * 0.55) {
        const l2 = Math.max(8, Math.floor(lambda / 2.2));
        if (l2 < lambda) {
          opts.penaltyPerByte = l2;
          log(`Well under target — retracing with penalty ${l2} for more detail…`, 'ac');
          result = await traceAttempt();
        }
      }
    }
  } catch (err) {
    clearInterval(timer);
    els.traceOverlay.hidden = true;
    log(`Trace failed: ${err.message}`, 'wn');
    setStatus('Failed — see log');
    els.btnConvert.disabled = false;
    return;
  }
  clearInterval(timer);
  if (aborted) return; // a newer convert() owns the UI now
  const wall = Math.round(performance.now() - t0);
  state.result = result;
  state.editSel = -1;
  state.editSelSet = new Set();
  state.hist = [];
  state.future = [];
  updateUndoButtons();
  if (state.editMode) buildEditPaths();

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

  const s = result.stats;
  state.lastMode = s.mode;
  els.traceOverlay.hidden = true;
  updateStatsUI(result, wall);
  log(`Done in ${wall} ms: mode=${s.mode}, palette=${s.paletteSize}, regions=${s.regionCount}, paths=${s.shapeCount}, segments=${s.segmentCount}, PSNR=${s.psnr.toFixed(2)} dB, ${s.svgBytes} B`, 'ok');
  log(`Stages(ms): ${Object.entries(s.stageMs).map(([k, v]) => `${k}=${v}`).join(' ')}`, '');
  if (s.optimize) {
    const o = s.optimize;
    log(`Artist: ${o.accepted} accepted edits (refit ${o.colorRefits}, simplify ${o.simplified}, prune ${o.pruned}, merge ${o.merged}, inject ${o.injected}, coord ${o.coordMoves}, gradient ${o.gradientMoves}, z-order ${o.zSwaps}) in ${o.timeMs} ms — loss ${o.initialLoss.toLocaleString()} → ${o.finalLoss.toLocaleString()}`, 'ok');
  }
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
  c.width = state.w; c.height = state.h;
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
els.swatches.addEventListener('click', (e) => {
  const sp = e.target.closest('span');
  if (!sp || !state.editMode || state.editSel < 0) return;
  const m = /^#([0-9a-f]{6})$/i.exec(sp.title || '');
  if (!m) return;
  const n = parseInt(m[1], 16);
  recolorSelected([(n >> 16) & 255, (n >> 8) & 255, n & 255], `Recolor shape #${state.editSel + 1} ${sp.title}`);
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
  if (els.fileInput.files[0]) loadFile(els.fileInput.files[0]);
});
['dragenter', 'dragover'].forEach(ev => els.dropzone.addEventListener(ev, (e) => { e.preventDefault(); els.dropzone.classList.add('drag'); }));
['dragleave', 'drop'].forEach(ev => els.dropzone.addEventListener(ev, (e) => { e.preventDefault(); els.dropzone.classList.remove('drag'); }));
els.dropzone.addEventListener('drop', (e) => {
  const f = e.dataTransfer.files[0];
  if (f) loadFile(f);
});
// Drop an image anywhere (landing or workspace), not just on the zone.
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  if (e.defaultPrevented) return; // dropzone handler already took it
  const f = e.dataTransfer?.files?.[0];
  if (f && f.type.startsWith('image/')) { e.preventDefault(); loadFile(f); }
});
window.addEventListener('paste', (e) => {
  const item = [...(e.clipboardData?.items || [])].find(i => i.type.startsWith('image/'));
  if (item) loadFile(item.getAsFile());
});

async function loadFile(file) {
  if (!file) return;
  try {
    // Decode via <img> (universal incl. HEIC on iOS Safari, where
    // createImageBitmap is unreliable), downscaling during the blit
    // instead of materializing a full-resolution bitmap first.
    // Fall back to createImageBitmap if <img> decoding fails/times out.
    const maxSide = 2400;
    const c = document.createElement('canvas');
    let decoded = false;
    try {
      const url = URL.createObjectURL(file);
      const img = new Image();
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('decode timed out')), 20000);
        img.onload = () => { clearTimeout(timer); resolve(); };
        img.onerror = () => { clearTimeout(timer); reject(new Error('img decode failed')); };
        img.src = url;
      });
      const s = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
      c.width = Math.max(1, Math.round(img.naturalWidth * s));
      c.height = Math.max(1, Math.round(img.naturalHeight * s));
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      decoded = true;
    } catch (e1) {
      try {
        const bmp = await createImageBitmap(file);
        const s = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
        c.width = Math.max(1, Math.round(bmp.width * s));
        c.height = Math.max(1, Math.round(bmp.height * s));
        c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
        bmp.close?.();
        decoded = true;
      } catch (e2) {
        throw new Error('this browser could not decode the file (unsupported format?)');
      }
    }
    if (!decoded) throw new Error('decode failed');
    document.querySelectorAll('.sample').forEach(b => b.classList.remove('active'));
    els.landError.hidden = true;
    loadCanvas(c, file.name || 'pasted image');
    convert();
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

document.querySelectorAll('.sample').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.sample').forEach(b => b.classList.toggle('active', b === btn));
    const canvas = SAMPLES[btn.dataset.sample]();
    loadCanvas(canvas, `${btn.dataset.sample} sample`);
    convert();
  });
});

window.addEventListener('resize', applyFrameSize);

// --- Init: landing first; workspace appears on first image load ------------
log('png2svg ready. Drop an image, pick a sample, or paste (Ctrl+V).', 'ac');
