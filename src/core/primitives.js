// Primitive detection: replace a traced component with a native SVG
// rect / rounded-rect / circle / ellipse when the fit is near-perfect.
// This is what makes logos, buttons and HUD panels come out as clean,
// tiny elements instead of wiggly paths.

/**
 * @param {number[]} pixels component pixel indices
 * @param {{x,y,w,h}} bbox
 * @returns {object|null} primitive descriptor
 */
export function detectPrimitive(pixels, bbox, W, H) {
  const area = pixels.length;
  const bw = bbox.w, bh = bbox.h;
  if (area < 24 || bw < 4 || bh < 4) return null;
  if (bw * bh > 400000) return null; // IoU scan too expensive / not a primitive
  const fillRatio = area / (bw * bh);
  const set = new Set(pixels);

  // Axis-aligned rectangle.
  if (fillRatio >= 0.975) {
    return { type: 'rect', x: bbox.x, y: bbox.y, w: bw, h: bh, rx: 0 };
  }

  // Rounded rectangle: estimate radius from the missing corner area,
  // then verify by IoU against a few candidate radii.
  if (fillRatio >= 0.78 && fillRatio < 0.975 && bw >= 10 && bh >= 10) {
    const missing = bw * bh - area;
    const rEst = Math.sqrt(missing / Math.max(0.05, 4 - Math.PI));
    const candidates = new Set();
    for (const f of [0.7, 0.85, 1, 1.15, 1.3]) candidates.add(Math.round(rEst * f * 2) / 2);
    for (const r of [2, 3, 4, 6, 8, 12, 16, 24]) candidates.add(r);
    let best = null, bestIou = 0;
    for (const rxRaw of candidates) {
      const rx = Math.min(Math.max(rxRaw, 1), Math.min(bw, bh) * 0.49);
      // Near-square shapes with a huge radius are circles, not rounded
      // rects — let the ellipse check below claim them instead.
      const aspect = bw / bh;
      if (rx > Math.min(bw, bh) * 0.35 && aspect > 0.8 && aspect < 1.25) continue;
      const r2 = rx * rx;
      let inter = 0;
      for (let y = bbox.y; y < bbox.y + bh; y++) {
        for (let x = bbox.x; x < bbox.x + bw; x++) {
          const px = x + 0.5, py = y + 0.5;
          const dx = Math.max(bbox.x + rx - px, 0, px - (bbox.x + bw - rx));
          const dy = Math.max(bbox.y + rx - py, 0, py - (bbox.y + bh - rx));
          const inside = dx * dx + dy * dy <= r2;
          if (inside && set.has(y * W + x)) inter++;
        }
      }
      const primArea = bw * bh - (4 - Math.PI) * r2;
      const union = area + primArea - inter;
      const iou = inter / Math.max(1, union);
      if (iou > bestIou) { bestIou = iou; best = rx; }
    }
    if (best !== null && bestIou >= 0.98) {
      return { type: 'rect', x: bbox.x, y: bbox.y, w: bw, h: bh, rx: Math.round(best * 10) / 10 };
    }
  }

  // Circle / axis-aligned ellipse via central moments + IoU verification.
  if (fillRatio >= 0.70 && fillRatio <= 0.88 && bw >= 10 && bh >= 10) {
    let sx = 0, sy = 0;
    for (const idx of pixels) { sx += (idx % W) + 0.5; sy += ((idx / W) | 0) + 0.5; }
    const cx = sx / area, cy = sy / area;
    let u20 = 0, u02 = 0, u11 = 0;
    for (const idx of pixels) {
      const dx = (idx % W) + 0.5 - cx, dy = ((idx / W) | 0) + 0.5 - cy;
      u20 += dx * dx; u02 += dy * dy; u11 += dx * dy;
    }
    u20 /= area; u02 /= area; u11 /= area;
    if (Math.abs(u11) <= 0.12 * (u20 + u02)) {
      const rx = 2 * Math.sqrt(u20), ry = 2 * Math.sqrt(u02);
      if (rx >= 4 && ry >= 4) {
        let inter = 0;
        for (let y = bbox.y; y < bbox.y + bh; y++) {
          for (let x = bbox.x; x < bbox.x + bw; x++) {
            const nx = (x + 0.5 - cx) / rx, ny = (y + 0.5 - cy) / ry;
            if (nx * nx + ny * ny <= 1 && set.has(y * W + x)) inter++;
          }
        }
        const primArea = Math.PI * rx * ry;
        const iou = inter / Math.max(1, area + primArea - inter);
        if (iou >= 0.98) {
          if (Math.abs(rx - ry) <= 1.2) return { type: 'circle', cx, cy, r: (rx + ry) / 2 };
          return { type: 'ellipse', cx, cy, rx, ry };
        }
      }
    }
  }
  return null;
}
