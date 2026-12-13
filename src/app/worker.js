// Tracing worker: keeps the browser UI responsive during the
// (potentially multi-second) synchronous trace. Receives an
// RGBA ArrayBuffer + options, posts back the finished result with
// rendered/work buffers transferred (zero-copy).
import { traceImage } from '../core/trace.js';

self.onmessage = (e) => {
  const { rgba, w, h, opts } = e.data;
  try {
    const result = traceImage(new Uint8ClampedArray(rgba), w, h, opts);
    const renderedBuf = result.rendered.slice().buffer;
    const workBuf = result.workRgba.slice().buffer;
    self.postMessage({
      ok: true,
      svg: result.svg,
      stats: result.stats,
      palette: result.palette,
      shapes: result.shapes,
      width: result.width,
      height: result.height,
      rendered: renderedBuf,
      workRgba: workBuf,
    }, [renderedBuf, workBuf]);
  } catch (err) {
    self.postMessage({ ok: false, error: err.message || String(err) });
  }
};
