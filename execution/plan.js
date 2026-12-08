import { countDrawing, findLayer } from '../artwork/document.js';
import { resolution } from '../geometry/packet.js';

function plateJob(document, layer, order, runId, quality) {
  const steps = resolution(quality);
  const knots = layer.strokes.reduce((n, p) => n + p.knots.length, 0);
  const open = layer.strokes.filter(p => !p.closed).length;
  return Object.freeze({
    id: runId + '/' + order,
    runId,
    layerId: layer.id,
    order,
    quality,
    paths: layer.strokes.length,
    samples: (knots - open) * steps + layer.strokes.length,
    inputBytes: knots * 7 * 8 + (layer.strokes.length + 1) * 4,
  });
}

// A rush insertion (插单) traces exactly one selected plate. Its run id carries
// the rush marker and a fresh serial, so a stale rush receipt can never be
// confused with the whole-proof run or a later insertion.
export function planPlateRun(document, revision, quality, serial, layerId) {
  const layer = findLayer(document, layerId);
  const runId = [document.id, revision, 'rush', serial].join('/');
  const job = plateJob(document, layer, 0, runId, quality);
  return Object.freeze({
    runId,
    drawingId: document.id,
    title: document.title,
    revision,
    quality,
    counts: countDrawing(document),
    width: document.width,
    height: document.height,
    margin: document.margin,
    rush: true,
    layerId: layer.id,
    jobs: Object.freeze([job]),
  });
}

export function planRun(document, revision, quality, serial) {
  const steps = resolution(quality);
  const runId = [document.id, revision, serial].join('/');
  const layers = document.layers.filter(layer => layer.visible);
  const jobs = layers.map((layer, order) => {
    const knots = layer.strokes.reduce((n, p) => n + p.knots.length, 0);
    const open = layer.strokes.filter(p => !p.closed).length;
    return Object.freeze({
      id: runId + '/' + order,
      runId,
      layerId: layer.id,
      order,
      quality,
      paths: layer.strokes.length,
      samples: (knots - open) * steps + layer.strokes.length,
      inputBytes: knots * 7 * 8 + (layer.strokes.length + 1) * 4,
    });
  });
  if (!jobs.length) throw new Error('Show at least one plate before tracing');
  return Object.freeze({
    runId,
    drawingId: document.id,
    title: document.title,
    revision,
    quality,
    counts: countDrawing(document),
    width: document.width,
    height: document.height,
    margin: document.margin,
    jobs: Object.freeze(jobs),
  });
}

export function assertReceipt(job, message) {
  if (!message || message.id !== job.id || message.runId !== job.runId ||
      message.layerId !== job.layerId) {
    throw new Error('Reply belongs to a different drawing operation');
  }
}

export function cancelled(reason = 'Drawing job cancelled') {
  return new DOMException(String(reason), 'AbortError');
}

export function checkSignal(signal) {
  if (signal.aborted) throw cancelled(signal.reason);
}

export function identity(job) {
  return { id: job.id, runId: job.runId, layerId: job.layerId };
}
