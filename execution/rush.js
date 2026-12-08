import { findLayer } from '../artwork/document.js';
import { encodePlate } from '../geometry/packet.js';
import { ProofAssembly } from '../proof/assembly.js';
import { planPlateRun } from './plan.js';

// Lifecycle of one rush insertion for a single selected plate.
//   queued     -> waiting in the priority section of the station queue
//   running    -> a station has picked the job and is tracing it
//   done       -> the one-plate proof is assembled and identity-bound
//   superseded -> the drawing was revised while the job was in flight
//   stale      -> a completed result no longer matches the current document
//   cancelled  -> the insertion was cancelled before delivery
//   failed     -> tracing or validation rejected the result
export class RushTrack {
  constructor(pool) {
    this.pool = pool;
    this.current = null;
    this.serial = 0;
    this.orders = new Map();
  }

  get size() {
    return this.orders.size;
  }

  insert(desk, quality, options = {}) {
    const document = desk.document;
    const layerId = options.layerId ?? desk.selected;
    const layer = findLayer(document, layerId);
    const plan = planPlateRun(document, desk.revision, quality, ++this.serial, layer.id);
    const job = plan.jobs[0];
    const controller = new AbortController();
    const order = {
      token: job.runId,
      plan,
      job,
      layerId: layer.id,
      drawingId: document.id,
      revision: desk.revision,
      quality,
      controller,
      signal: controller.signal,
      status: 'queued',
      stale: false,
      proof: null,
      error: null,
      progress: { done: 0, total: job.paths },
    };
    this.current = order;
    this.orders.set(order.token, order);
    order.promise = this.run(order, layer, options.onProgress);
    return order;
  }

  async run(order, layer, onProgress) {
    const emitProgress = (done, total) => {
      order.progress = { done, total };
      if (order.status === 'queued') order.status = 'running';
      onProgress?.(order, done, total);
    };
    try {
      const receipt = await this.pool.submit(
        order.job,
        () => encodePlate(layer),
        order.signal,
        emitProgress,
        {
          priority: true,
          onDispatch: () => {
            if (order.status === 'queued') {
              order.status = 'running';
              onProgress?.(order, order.progress.done, order.progress.total);
            }
          },
        },
      );
      if (order.stale || order.signal.aborted) {
        order.status = order.status === 'done' ? 'stale' : 'superseded';
        return null;
      }
      const assembly = new ProofAssembly(order.plan);
      assembly.accept(order.job, receipt);
      order.proof = assembly.finish();
      order.status = 'done';
      emitProgress(order.job.paths, order.job.paths);
      return order.proof;
    } catch (error) {
      if (error?.name === 'AbortError') {
        order.status = order.stale ? 'superseded' : 'cancelled';
        return null;
      }
      order.status = 'failed';
      order.error = error;
      throw error;
    }
  }

  // A revision (edit, undo, sample swap, file open, grade-adjacent document
  // change) invalidates the tracked insertion. In-flight work is released from
  // the station; a delivered result is kept on record but marked uninvoiceable.
  invalidate(reason = 'Drawing changed') {
    const order = this.current;
    if (!order) return null;
    order.stale = true;
    if (order.status === 'queued' || order.status === 'running') {
      order.status = 'superseded';
      order.controller.abort(reason);
    } else if (order.status === 'done') {
      order.status = 'stale';
    }
    return order;
  }

  cancelCurrent(reason = 'Rush order cancelled') {
    const order = this.current;
    if (!order) return null;
    if (order.status === 'queued' || order.status === 'running') {
      order.status = 'cancelled';
      order.controller.abort(reason);
    }
    return order;
  }

  // True only when the delivered rush result is exactly the plate currently
  // selected in the current revision at the current grade.
  matchesSelection(order, desk, quality) {
    return Boolean(order && order.status === 'done' && !order.stale && order.proof &&
      order.drawingId === desk.document.id &&
      order.revision === desk.revision &&
      order.quality === quality &&
      order.layerId === desk.selected);
  }
}
