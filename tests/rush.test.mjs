import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DrawingDesk } from '../artwork/editor.js';
import { registerSheet } from '../artwork/samples.js';
import { planRun, planPlateRun } from '../execution/plan.js';
import { StationPool } from '../execution/pool.js';
import { RushTrack } from '../execution/rush.js';
import { encodePlate } from '../geometry/packet.js';
import { tracePlate } from '../geometry/kernel.js';
import { releaseDecision } from '../press/program.js';
import { CutQueue } from '../press/transport.js';
import { contourFile } from '../press/traveller.js';
import { ProofAssembly } from '../proof/assembly.js';
import { StudioSession } from '../studio/session.js';
import { ticketTitle } from '../studio/press-panel.js';

// StudioSession owns a PageClock whose constructor asks for animation frames;
// the rush flow never uses the clock, so a no-op frame scheduler is enough.
let rafId = 0;
globalThis.requestAnimationFrame = () => ++rafId;
globalThis.cancelAnimationFrame = () => {};

class FakeStation {
  constructor(name = 'station') {
    this.name = name;
    this.messages = [];
    this.onmessage = null;
    this.onerror = null;
    this.onmessageerror = null;
    this.closed = false;
  }
  postMessage(message, transfers = []) {
    this.messages.push(structuredClone(message, { transfer: transfers }));
  }
  deliver(message) {
    this.onmessage({ data: message });
  }
  terminate() {
    this.closed = true;
  }
}

function receiptFor(desk, job) {
  const layer = desk.document.layers.find(item => item.id === job.layerId);
  return {
    id: job.id,
    runId: job.runId,
    layerId: job.layerId,
    kind: 'done',
    result: tracePlate(encodePlate(layer), job.quality),
    trace: {},
  };
}

function registerDesk() {
  return new DrawingDesk(registerSheet());
}

function plateProof(desk, layerId, quality = 'press', serial = 1) {
  const plan = planPlateRun(desk.document, desk.revision, quality, serial, layerId);
  const assembly = new ProofAssembly(plan);
  assembly.accept(plan.jobs[0], receiptFor(desk, plan.jobs[0]));
  return { plan, proof: assembly.finish() };
}

function sessionWithStation(station = new FakeStation()) {
  const pool = new StationPool(1, () => station);
  const session = new StudioSession({ pool });
  session.sample('register');
  return { session, pool, station };
}

test('priority rush is queued ahead of the whole-proof backlog and starts on the next free slot', async () => {
  const desk = registerDesk();
  const plan = planRun(desk.document, desk.revision, 'press', 1);
  const [ochre, lake] = plan.jobs;
  const rush = planPlateRun(desk.document, desk.revision, 'press', 7, 'lake').jobs[0];
  const extra = (base, order) => ({ ...base, id: base.runId + '/' + order, order });
  const waitingA = extra(ochre, 2);
  const waitingB = extra(lake, 3);

  const first = new FakeStation('slot-1');
  const second = new FakeStation('slot-2');
  const stations = [first, second];
  let factoryCalls = 0;
  const pool = new StationPool(2, () => stations[factoryCalls++]);
  const signal = new AbortController().signal;

  const ochreDone = pool.submit(ochre, () => encodePlate(desk.document.layers[0]), signal, () => {});
  const lakeDone = pool.submit(lake, () => encodePlate(desk.document.layers[1]), signal, () => {});
  assert.deepEqual(pool.status().slots.map(slot => slot.occupied), [ochre.id, lake.id]);

  const queuedA = pool.submit(waitingA, () => encodePlate(desk.document.layers[0]), signal, () => {});
  const queuedB = pool.submit(waitingB, () => encodePlate(desk.document.layers[1]), signal, () => {});
  const rushDone = pool.submitPriority(rush, () => encodePlate(desk.document.layers[1]), signal, () => {});

  // The priority entry is stored ahead of every normal backlog job.
  assert.deepEqual(pool.status().queued, [rush.id, waitingA.id, waitingB.id]);
  assert.deepEqual(pool.status().priorityQueued, [rush.id]);
  // Running plates keep their stations and are not preempted.
  assert.deepEqual(first.messages.map(m => m.job?.id ?? m.kind), [ochre.id]);
  assert.deepEqual(second.messages.map(m => m.job?.id ?? m.kind), [lake.id]);

  // Slot 1 frees first: the rush (not the oldest backlog job) takes it.
  first.deliver(receiptFor(desk, ochre));
  await ochreDone;
  assert.deepEqual(first.messages.filter(m => m.kind === 'work').map(m => m.job.id),
    [ochre.id, rush.id]);
  assert.equal(pool.status().slots[0].occupied, rush.id);
  assert.equal(pool.status().slots[0].occupiedPriority, true);
  assert.equal(pool.status().slots[1].occupied, lake.id);
  assert.deepEqual(pool.status().queued, [waitingA.id, waitingB.id]);

  // Rush delivery settles its promise with the station trace attached.
  first.deliver(receiptFor(desk, rush));
  const rushReceipt = await rushDone;
  assert.equal(rushReceipt.trace.slot, 1);

  // The freed slot then drains the normal FIFO backlog in original order;
  // waitingA and waitingB both land on slot 1 as it keeps freeing first.
  assert.deepEqual(first.messages.filter(m => m.kind === 'work').map(m => m.job.id),
    [ochre.id, rush.id, waitingA.id]);
  first.deliver(receiptFor(desk, waitingA));
  await queuedA;
  assert.deepEqual(first.messages.filter(m => m.kind === 'work').map(m => m.job.id),
    [ochre.id, rush.id, waitingA.id, waitingB.id]);
  first.deliver(receiptFor(desk, waitingB));
  await queuedB;

  // Slot 2 was never preempted: it still only ran its original plate.
  second.deliver(receiptFor(desk, lake));
  await lakeDone;
  assert.deepEqual(second.messages.filter(m => m.kind === 'work').map(m => m.job.id),
    [lake.id]);

  pool.close();
  assert.equal(first.closed, true);
  assert.equal(second.closed, true);
});

test('a rush inserted with an idle station starts immediately and keeps priority FIFO', async () => {
  const desk = registerDesk();
  const rushA = planPlateRun(desk.document, desk.revision, 'press', 1, 'ochre').jobs[0];
  const rushB = planPlateRun(desk.document, desk.revision, 'press', 2, 'lake').jobs[0];
  const station = new FakeStation();
  const pool = new StationPool(1, () => station);
  const signal = new AbortController().signal;

  const doneA = pool.submitPriority(rushA, () => encodePlate(desk.document.layers[0]), signal, () => {});
  assert.equal(station.messages.filter(m => m.kind === 'work').at(-1).job.id, rushA.id);
  const doneB = pool.submitPriority(rushB, () => encodePlate(desk.document.layers[1]), signal, () => {});
  assert.deepEqual(pool.status().queued, [rushB.id]);

  station.deliver(receiptFor(desk, rushA));
  await doneA;
  assert.equal(station.messages.filter(m => m.kind === 'work').at(-1).job.id, rushB.id);
  station.deliver(receiptFor(desk, rushB));
  await doneB;
  pool.close();
});

test('the plate-scoped release gate only accepts the matching single plate', () => {
  const desk = registerDesk();
  const { proof: lakeProof } = plateProof(desk, 'lake');

  assert.equal(releaseDecision(lakeProof, desk, 'press', { layerId: 'lake' }).ok, true);
  const wrongPlate = releaseDecision(lakeProof, desk, 'press', { layerId: 'ochre' });
  assert.equal(wrongPlate.ok, false);
  assert.match(wrongPlate.reason, /does not belong to the selected plate/);
  assert.equal(releaseDecision(lakeProof, desk, 'draft', { layerId: 'lake' }).ok, false);
  // The unchanged whole-stack gate still requires every visible plate.
  assert.equal(releaseDecision(lakeProof, desk, 'press').ok, false);
  assert.match(releaseDecision(lakeProof, desk, 'press').reason, /plate stack/);

  // A plate crossing the trim boundary fails the cut check for its own scope.
  desk.select('lake');
  desk.move(0, -45);
  const moved = plateProof(desk, 'lake', 'press', 2);
  const trimGate = releaseDecision(moved.proof, desk, 'press', { layerId: 'lake' });
  assert.equal(trimGate.ok, false);
  assert.match(trimGate.reason, /top trim boundary/);
});

test('CutQueue issues a plate-scoped ticket through the same entry and snapshots scope', () => {
  const desk = registerDesk();
  const { proof } = plateProof(desk, 'lake');
  const queue = new CutQueue(2);
  const entry = queue.issue(proof, desk, 'press', undefined, { layerId: 'lake' });
  assert.equal(entry.scope.kind, 'plate');
  assert.equal(entry.scope.layerId, 'lake');
  assert.equal(entry.program.byPlate.length, 1);
  assert.deepEqual(entry.program.byPlate.map(item => item.plate), ['lake']);
  assert.equal(queue.snapshot()[0].scope, 'plate');
  assert.equal(queue.snapshot()[0].plate, 'lake');
  assert.throws(() => queue.issue(proof, desk, 'press', undefined, { layerId: 'lake' }),
    /already has a cutting ticket/);
});

test('rush completion goes through the original ticket entry as a plate-only ticket while batch plates stay out', async () => {
  const { session, pool, station } = sessionWithStation();
  const desk = session.desk;

  // One normal whole-proof job occupies the sole station (the rest of the
  // batch is represented by the session run state being absent here).
  const batchPlan = planRun(desk.document, desk.revision, 'press', 1);
  const [ochreJob] = batchPlan.jobs;
  const blocker = pool.submit(
    ochreJob, () => encodePlate(desk.document.layers[0]), new AbortController().signal, () => {},
  );
  assert.equal(station.messages.filter(m => m.kind === 'work').at(-1).job.id, ochreJob.id);

  desk.select('lake');
  const rushPromise = session.rushSelected('lake');
  const rushOrder = session.rush;
  assert.equal(rushOrder.layerId, 'lake');
  assert.deepEqual(pool.status().queued, [rushOrder.job.id]);
  assert.equal(station.messages.filter(m => m.kind === 'work').length, 1);

  // The running ochre plate completes; the next free station takes the rush.
  station.deliver(receiptFor(desk, ochreJob));
  await blocker;
  assert.deepEqual(station.messages.filter(m => m.kind === 'work').map(m => m.job.id),
    [ochreJob.id, rushOrder.job.id]);

  station.deliver(receiptFor(desk, rushOrder.job));
  const rushProof = await rushPromise;
  assert.deepEqual(rushProof.plates.map(plate => plate.layerId), ['lake']);
  assert.equal(session.proof, null);

  const gate = session.decision();
  assert.equal(gate.ok, true, gate.reason);
  const ticket = session.release();
  assert.equal(ticket.number, 1);
  assert.equal(ticket.scope.kind, 'plate');
  assert.equal(ticket.scope.layerId, 'lake');
  assert.deepEqual(ticket.program.byPlate.map(item => item.plate), ['lake']);
  assert.deepEqual(
    ticket.program.events.filter(event => event.kind === 'cut').map(event => event.plate),
    ['lake'],
  );
  assert.deepEqual(contourFile(ticket).cuts.map(cut => cut.plate), ['lake']);
  assert.deepEqual(contourFile(ticket).cuts.map(cut => cut.stroke), ['upright']);

  // The original entry now refuses a duplicate ticket for the same rush run.
  assert.equal(session.decision().ok, false);
  assert.throws(() => session.release(), /already has a cutting ticket/);
  assert.equal(session.queue.entries.length, 1);

  session.dispose();
});

test('changing the selected plate while waiting blocks the old rush from invoicing the new selection', async () => {
  const { session, station } = sessionWithStation();
  const desk = session.desk;
  desk.select('lake');
  const rushPromise = session.rushSelected('lake');

  // User re-selects another plate before the rush result arrives.
  desk.select('ochre');
  station.deliver(receiptFor(desk, session.rush.job));
  const proof = await rushPromise;
  assert.equal(proof.plates[0].layerId, 'lake');

  const gate = session.decision();
  assert.equal(gate.ok, false);
  assert.match(gate.reason, /for plate lake/);
  assert.throws(() => session.release(), /for plate lake/);
  assert.equal(session.queue.entries.length, 0);

  // Selecting the rushed plate again (no document edit) restores the binding.
  desk.select('lake');
  assert.equal(session.decision().ok, true);
  const ticket = session.release();
  assert.deepEqual(contourFile(ticket).cuts.map(cut => cut.plate), ['lake']);
  session.dispose();
});

test('editing the manuscript during the wait aborts the rush and a re-inserted rush invoices the new revision', async () => {
  const { session, station } = sessionWithStation();
  const desk = session.desk;
  desk.select('lake');
  const rushPromise = session.rushSelected('lake');
  const oldOrder = session.rush;

  // Original manuscript is changed: lake moves 2 mm in x (80 -> 82).
  desk.move(2, 0);
  assert.equal(desk.revision, 3);
  assert.equal(oldOrder.status, 'superseded');
  assert.deepEqual(station.messages.map(message => message.kind), ['work', 'stop']);

  // The station replies cancelled after the stop request, as the real worker does.
  station.deliver({ ...oldOrder.job, kind: 'cancelled' });
  assert.equal(await rushPromise, null);
  assert.equal(session.decision().ok, false);
  assert.match(session.decision().reason, /changed while the rush was waiting/);
  assert.throws(() => session.release(), /changed while the rush was waiting/);
  assert.equal(session.queue.entries.length, 0);

  // Insert again against the current revision.
  const newPromise = session.rushSelected('lake');
  const newOrder = session.rush;
  assert.notEqual(newOrder.token, oldOrder.token);
  assert.equal(newOrder.revision, 3);
  const secondWork = station.messages.filter(message => message.kind === 'work').at(-1);
  assert.equal(secondWork.job.runId, 'register/3/rush/2');

  station.deliver(receiptFor(desk, newOrder.job));
  const newProof = await newPromise;
  assert.equal(newProof.revision, 3);
  assert.equal(session.decision().ok, true);

  const ticket = session.release();
  const contours = contourFile(ticket);
  assert.deepEqual(contours.cuts.map(cut => cut.plate), ['lake']);
  assert.equal(ticket.program.revision, 3);
  assert.ok(Math.abs(contours.cuts[0].points[0][0] - 82) < 1e-9);
  session.dispose();
});

test('a completed rush result is refused after a later revision or grade change', async () => {
  const { session, station } = sessionWithStation();
  const desk = session.desk;
  desk.select('lake');
  const rushPromise = session.rushSelected('lake');
  station.deliver(receiptFor(desk, session.rush.job));
  await rushPromise;
  assert.equal(session.decision().ok, true);

  desk.move(0, 1);
  assert.equal(session.rush.status, 'stale');
  assert.equal(session.decision().ok, false);
  assert.match(session.decision().reason, /changed while the rush was waiting|older revision/);
  assert.throws(() => session.release(), /changed while the rush was waiting|older revision/);
  assert.equal(session.queue.entries.length, 0);
  session.dispose();

  // Grade changes also break the quality binding of the delivered rush.
  const second = sessionWithStation();
  second.session.desk.select('lake');
  const promise = second.session.rushSelected('lake');
  second.station.deliver(receiptFor(second.session.desk, second.session.rush.job));
  await promise;
  assert.equal(second.session.decision().ok, true);
  second.session.setQuality('loupe');
  assert.equal(second.session.decision().ok, false);
  assert.match(second.session.decision().reason, /older revision or grade/);
  assert.throws(() => second.session.release(), /older revision or grade/);
  second.session.dispose();
});

test('RushTrack keeps distinct orders and invalidates only the current insertion', () => {
  const pool = new StationPool(1, () => new FakeStation());
  const track = new RushTrack(pool);
  const desk = registerDesk();
  const first = track.insert(desk, 'press', { layerId: 'ochre' });
  const second = track.insert(desk, 'press', { layerId: 'lake' });
  assert.equal(track.current, second);
  assert.equal(track.size, 2);
  assert.notEqual(first.token, second.token);
  track.invalidate('Edit');
  assert.equal(second.status, 'superseded');
  assert.equal(first.status, 'running'); // the older order was already dispatched to the station
  pool.close();
});

test('ticket titles mark plate-scoped rush tickets for snapshot rows and raw entries', () => {
  // PressPanel paints CutQueue.snapshot() rows, whose scope is a string
  // discriminator plus a separate plate id; raw queue entries keep the object.
  const snapshotRow = {
    number: 1, title: 'Register / crossing strips', revision: 2,
    scope: 'plate', plate: 'lake',
  };
  assert.equal(
    ticketTitle(snapshotRow),
    '#1  /  Register / crossing strips  /  r2  /  RUSH · lake',
  );
  const rawRush = {
    number: 3, title: 'Rosette / engraving stock', revision: 4,
    scope: { kind: 'plate', layerId: 'carbon' },
  };
  assert.equal(
    ticketTitle(rawRush),
    '#3  /  Rosette / engraving stock  /  r4  /  RUSH · carbon',
  );
  assert.equal(
    ticketTitle({ number: 2, title: 'Rosette', revision: 1, scope: 'stack', plate: null }),
    '#2  /  Rosette  /  r1',
  );
  assert.equal(
    ticketTitle({ number: 4, title: 'Rosette', revision: 1, scope: { kind: 'stack' } }),
    '#4  /  Rosette  /  r1',
  );
});
