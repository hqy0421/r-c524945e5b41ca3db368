import { DrawingDesk } from '../artwork/editor.js';
import { loadSample } from '../artwork/samples.js';
import { planRun, cancelled, checkSignal } from '../execution/plan.js';
import { executePlan } from '../execution/runner.js';
import { StationPool } from '../execution/pool.js';
import { RushTrack } from '../execution/rush.js';
import { ProofAssembly, currentProof } from '../proof/assembly.js';
import { pickProof } from '../proof/picking.js';
import { CutQueue } from '../press/transport.js';
import { prepareProgram, releaseDecision } from '../press/program.js';
import { MACHINES, sameMachine, validateMachine } from '../press/machine.js';
import { PageClock, settleFrame } from '../timing/window.js';
import { RunLedger } from '../timing/ledger.js';

export class StudioSession extends EventTarget {
  constructor(options = {}) {
    super();
    this.desk = new DrawingDesk(loadSample('wrapping'));
    this.pool = options.pool ?? new StationPool();
    this.rushTrack = new RushTrack(this.pool);
    this.clock = new PageClock();
    this.ledger = new RunLedger();
    this.queue = new CutQueue();
    this.machine = MACHINES.paper;
    this.estimate = null;
    this.quality = 'press';
    this.mode = 'worker';
    this.proof = null;
    this.pick = null;
    this.active = null;
    this.lastMessage = 'Ready to trace';
    this.serial = 0;
    this.desk.subscribe(event => {
      if (event.type === 'revision') {
        this.cancel(event.detail);
        this.rushTrack.invalidate(event.detail);
        this.proof = null;
        this.pick = null;
        this.lastMessage = event.detail;
      }
      this.emit(event.type);
    });
  }

  get rush() {
    return this.rushTrack.current;
  }

  emit(topic) {
    this.dispatchEvent(new CustomEvent('change', { detail: topic }));
  }

  sample(key) {
    this.desk.replace(loadSample(key));
  }

  setQuality(value) {
    if (value === this.quality) return;
    if (!['draft', 'press', 'loupe'].includes(value)) throw new Error('Unknown grade');
    this.cancel('Changed grade');
    this.quality = value;
    this.proof = null;
    this.pick = null;
    this.lastMessage = 'Trace the new sampling grade';
    this.emit('grade');
  }

  setMode(value) {
    if (!['auto', 'worker', 'main'].includes(value)) throw new Error('Unknown lane');
    this.mode = value;
    this.emit('mode');
  }

  cancel(reason = 'Stopped at the bench') {
    if (!this.active) return false;
    const { controller, windowStart } = this.active;
    this.active = null;
    controller.abort(reason);
    this.clock.discard(windowStart);
    this.lastMessage = reason;
    this.emit('cancel');
    return true;
  }

  async run(requested = this.mode) {
    this.cancel('Superseded by a new tracing');
    const { desk, quality } = this;
    const document = desk.document;
    const plan = planRun(document, desk.revision, quality, ++this.serial);
    const choice = this.ledger.choose(plan);
    const mode = requested === 'auto' ? choice.mode : requested;
    const assembly = new ProofAssembly(plan);
    const controller = new AbortController();
    const { signal } = controller;
    const state = {
      controller,
      plan,
      mode,
      progress: new Map(plan.jobs.map(job => [job.id, { done: 0, total: job.paths }])),
      windowStart: this.clock.open(),
    };
    this.active = state;
    this.proof = null;
    this.pick = null;
    this.lastMessage = requested === 'auto' ? choice.reason : 'Tracing on ' + mode;
    this.emit('start');
    const onProgress = (job, done, total) => {
      if (this.active !== state) return;
      state.progress.set(job.id, { done, total });
      this.emit('progress');
    };
    try {
      await executePlan({
        document, plan, pool: this.pool, mode, signal,
        onProgress,
        onReceipt(job, receipt) {
          assembly.accept(job, receipt);
          onProgress(job, job.paths, job.paths);
        },
      });
      await settleFrame();
      checkSignal(signal);
      if (this.active !== state) throw cancelled();
      const proof = assembly.finish();
      if (!currentProof(proof, desk, this.quality)) throw cancelled('Drawing changed');
      const measurement = this.clock.close(state.windowStart);
      this.ledger.append(plan, mode, proof, measurement);
      this.proof = proof;
      this.lastMessage = 'Tracing complete';
      return proof;
    } catch (error) {
      controller.abort(error.message);
      this.clock.discard(state.windowStart);
      if (this.active === state) this.lastMessage = error.message;
      throw error;
    } finally {
      if (this.active === state) {
        this.active = null;
        this.emit('finish');
      }
    }
  }

  probe(x, y, tolerance) {
    if (!currentProof(this.proof, this.desk, this.quality)) {
      throw new Error('Trace this revision before using the probe');
    }
    this.pick = pickProof(this.proof, x, y, tolerance);
    if (this.pick) this.desk.select(this.pick.layerId);
    this.emit('probe');
    return this.pick;
  }

  // Insert a rush order for the selected plate. The priority job is taken by
  // the next free station; stations already tracing other plates are untouched.
  // The returned promise resolves with the one-plate proof (or null when the
  // insertion was invalidated/cancelled before delivery).
  rushSelected(layerId) {
    const order = this.rushTrack.insert(this.desk, this.quality, {
      layerId,
      onProgress: () => this.emit('rush-progress'),
    });
    this.emit('rush');
    return order.promise.then(
      proof => {
        this.lastMessage = order.status === 'done'
          ? 'Rush plate ' + order.layerId + ' passed cut checks'
          : 'Rush order for ' + order.layerId + ' was invalidated';
        this.emit('rush');
        return proof;
      },
      error => {
        this.lastMessage = error.message;
        this.emit('rush');
        throw error;
      },
    );
  }

  // Compatibility aliases for the same insertion entry point.
  insertRush(layerId) {
    return this.rushSelected(layerId);
  }

  rushPlate(layerId) {
    return this.rushSelected(layerId);
  }

  cancelRush() {
    const order = this.rushTrack.cancelCurrent('Rush order cancelled');
    if (order) {
      this.lastMessage = 'Rush order cancelled';
      this.emit('rush');
    }
    return order;
  }

  // Resolve the rush candidate for the CURRENT selection. A delivered rush is
  // usable only when its document/revision/grade/plate identity all match the
  // live desk; otherwise it can never back the current selection's ticket.
  rushCandidate() {
    const order = this.rushTrack.current;
    if (!order) return null;
    const { desk, quality } = this;
    if (order.status !== 'done' || !order.proof || order.stale) {
      return { usable: false, gate: { ok: false, reason: this.rushStateReason(order) } };
    }
    if (order.drawingId !== desk.document.id || order.revision !== desk.revision ||
        order.quality !== quality) {
      return {
        usable: false,
        gate: { ok: false, reason: 'The rush result is for an older revision or grade — insert the selected plate again' },
      };
    }
    if (order.layerId !== desk.selected) {
      return {
        usable: false,
        gate: { ok: false, reason: 'The completed rush is for plate ' + order.layerId +
          '; select that plate or insert a rush for the current selection' },
      };
    }
    const gate = this.queue.decision(order.proof, desk, quality, { layerId: order.layerId });
    return { usable: gate.ok, gate, proof: order.proof, layerId: order.layerId };
  }

  rushStateReason(order) {
    switch (order.status) {
      case 'queued':
        return 'Rush plate ' + order.layerId + ' is queued; the next free station takes it first';
      case 'running':
        return 'Rush plate ' + order.layerId + ' is tracing on a station';
      case 'superseded':
      case 'stale':
        return 'The drawing changed while the rush was waiting — insert the selected plate again';
      case 'cancelled':
        return 'The rush order was cancelled — insert the selected plate again';
      case 'failed':
        return 'The rush plate failed tracing' + (order.error ? ': ' + order.error.message : '');
      default:
        return 'No usable rush result for the current selection';
    }
  }

  decision() {
    const rush = this.rushCandidate();
    if (rush?.usable) return rush.gate;
    const stackGate = this.queue.decision(this.proof, this.desk, this.quality);
    if (stackGate.ok) return stackGate;
    // When the whole-proof entry is unavailable, report the precise rush block
    // so the original Issue entry explains why it cannot invoice yet.
    return rush?.gate ?? stackGate;
  }

  configureMachine(settings) {
    const next = validateMachine(settings);
    if (sameMachine(this.machine, next)) return;
    this.machine = next;
    this.lastMessage = 'Applied machine settings for the next ticket';
    this.emit('machine');
  }

  getEstimate() {
    const { proof, desk, quality, machine } = this;
    if (!releaseDecision(proof, desk, quality).ok) {
      this.estimate = null;
      return null;
    }
    if (this.estimate?.proof !== proof || this.estimate.machine !== machine) {
      this.estimate = { proof, machine, program: prepareProgram(proof, machine) };
    }
    return this.estimate.program;
  }

  // The original ticket entry. When a current, cut-approved rush result matches
  // the selected plate it issues a plate-only ticket from that one proof;
  // otherwise it falls back to the complete whole-proof ticket. A stale or
  // re-selected-away rush result is never used as the current plate's invoice.
  release() {
    const rush = this.rushCandidate();
    if (rush?.usable) {
      const entry = this.queue.issue(
        rush.proof, this.desk, this.quality, this.machine, { layerId: rush.layerId },
      );
      this.lastMessage = 'Issued rush cutting ticket ' + entry.number + ' · ' + rush.layerId;
      this.emit('ticket');
      return entry;
    }
    const gate = this.decision();
    if (!gate.ok) throw new Error(gate.reason);
    const entry = this.queue.issue(this.proof, this.desk, this.quality, this.machine);
    this.lastMessage = 'Issued cutting ticket ' + entry.number;
    this.emit('ticket');
    return entry;
  }

  dispose() {
    this.cancel('Bench closed');
    this.rushTrack.cancelCurrent('Bench closed');
    this.pool.close();
    this.clock.dispose();
  }
}
