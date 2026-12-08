// Focused end-to-end verification for the rush-insertion (插单) feature.
// Runs the production build, serves it on a loopback port and drives the real
// UI + real module workers in installed Chromium. The deterministic scheduling
// semantics are covered by tests/rush.test.mjs with fake stations; this script
// verifies the browser wiring, the original Issue entry and downloaded tickets.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, writeFile, mkdtemp, access } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { startServer } from '../scripts/serve.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const out = join(root, '.local');
const candidates = [
  process.env.WORKERCURVE_CHROMIUM,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium',
].filter(Boolean);
let executable;
for (const path of candidates) {
  if (await access(path).then(() => true, () => false)) {
    executable = path;
    break;
  }
}
if (!executable) throw new Error('Set WORKERCURVE_CHROMIUM to a local Chromium executable');

const build = spawnSync(process.execPath, ['scripts/build.mjs'], { cwd: root, stdio: 'inherit' });
if (build.status !== 0) throw new Error('Production build failed');

await mkdir(out, { recursive: true });
const profile = await mkdtemp(join(out, 'rush-browser-'));
const { server, url } = await startServer(0, []);
const evidence = { phases: [] };
let context;
try {
  context = await chromium.launchPersistentContext(profile, {
    executablePath: executable,
    headless: true,
    downloadsPath: out,
    acceptDownloads: true,
    viewport: { width: 1480, height: 1000 },
  });
  context.setDefaultTimeout(30000);
  const page = context.pages()[0] ?? await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: Number(process.env.WORKERCURVE_TEST_CPU_RATE ?? '1') });
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));

  const waitRushReady = plate => page.waitForFunction(expected => {
    const el = document.getElementById('rush-status');
    return el && el.textContent.includes('passed cut checks') &&
      el.textContent.includes('Rush ' + expected);
  }, plate);
  const waitGate = pattern => page.waitForFunction(source =>
    new RegExp(source).test(document.getElementById('cut-gate').textContent), pattern.source);
  const gateText = () => page.locator('#cut-gate').textContent();
  const issueEnabled = () => page.locator('#issue-ticket').isEnabled();
  const ticketRows = () => page.locator('.tickets button');
  const waitNotice = text => page.waitForFunction(value =>
    document.getElementById('studio-notice').textContent === value, text);
  const downloadContours = async name => {
    const pending = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download contours', exact: true }).click();
    const file = await pending;
    const path = join(profile, name + '.json');
    await file.saveAs(path);
    return JSON.parse(await readFile(path, 'utf8'));
  };
  const clickPlate = id => page.locator('[data-plate-id="' + id + '"]').click();

  await page.goto(url, { waitUntil: 'networkidle' });
  assert.deepEqual(pageErrors, []);
  assert.equal(await issueEnabled(), false);
  assert.ok(await page.locator('#rush-plate').count() === 1);

  // ---- Phase 1: rush the selected upper crossing plate on the register sheet
  await page.locator('#drawing-sample').selectOption('register');
  await clickPlate('lake');
  await page.locator('#rush-plate').click();
  await waitRushReady('lake');
  await waitGate(/Ready to cut/);
  assert.equal(await issueEnabled(), true);
  await page.locator('#issue-ticket').click();
  await waitNotice('Issued rush cutting ticket 1 · lake');
  await ticketRows().filter({ hasText: 'RUSH · lake' }).waitFor();
  const lakeTicket = await downloadContours('rush-lake');
  assert.deepEqual(lakeTicket.cuts.map(cut => cut.plate), ['lake']);
  assert.deepEqual(lakeTicket.cuts.map(cut => cut.stroke), ['upright']);
  assert.ok(Math.abs(lakeTicket.cuts[0].points[0][0] - 80) < 1e-9);
  evidence.phases.push({ phase: 'happy-rush-ticket', plates: lakeTicket.cuts.map(c => c.plate), revision: lakeTicket.revision });
  // Duplicate issue through the same entry is now gated.
  await waitGate(/already has a cutting ticket/);
  assert.equal(await issueEnabled(), false);

  // ---- Phase 2: re-select another plate while the old rush is the current one
  await clickPlate('ochre');
  await waitGate(/for plate lake/);
  assert.equal(await issueEnabled(), false);
  // The old lake result must not invoice the newly selected ochre, and no new
  // ticket was created by the selection change.
  assert.equal(await ticketRows().count(), 1);
  evidence.phases.push({ phase: 'reselect-blocks-old-rush', gate: await gateText() });

  // Rushing the current selection creates its own plate-only ticket.
  await page.locator('#rush-plate').click();
  await waitRushReady('ochre');
  await waitGate(/Ready to cut/);
  await page.locator('#issue-ticket').click();
  await waitNotice('Issued rush cutting ticket 2 · ochre');
  await ticketRows().filter({ hasText: 'RUSH · ochre' }).waitFor();
  const ochreTicket = await downloadContours('rush-ochre');
  assert.deepEqual(ochreTicket.cuts.map(cut => cut.plate), ['ochre']);
  assert.deepEqual(ochreTicket.cuts.map(cut => cut.stroke), ['horizontal']);
  assert.ok(Math.abs(ochreTicket.cuts[0].points[0][0] - 18) < 1e-9);
  evidence.phases.push({ phase: 'rush-new-selection', plates: ochreTicket.cuts.map(c => c.plate) });

  // ---- Phase 3: edit the manuscript after a rush is ready -> stale, re-rush
  await clickPlate('lake');
  await page.locator('#rush-plate').click();
  await waitRushReady('lake');
  await waitGate(/Ready to cut/);
  const step = page.getByLabel('Nudge step (mm)', { exact: true });
  await step.fill('2');
  await page.getByRole('button', { name: '→', exact: true }).click(); // lake +2 mm x
  await page.waitForFunction(() =>
    document.getElementById('rush-status').textContent.includes('insert the plate again'));
  await waitGate(/changed while the rush was waiting|older revision/);
  assert.equal(await issueEnabled(), false);
  evidence.phases.push({ phase: 'edit-invalidates-rush', gate: await gateText() });

  await page.locator('#rush-plate').click();
  await waitRushReady('lake');
  await waitGate(/Ready to cut/);
  assert.equal(await issueEnabled(), true);
  await page.locator('#issue-ticket').click();
  await waitNotice('Issued rush cutting ticket 3 · lake');
  const revisedLake = await downloadContours('rush-lake-revised');
  assert.deepEqual(revisedLake.cuts.map(cut => cut.plate), ['lake']);
  assert.ok(revisedLake.revision > lakeTicket.revision);
  assert.ok(Math.abs(revisedLake.cuts[0].points[0][0] - 82) < 1e-9,
    'expected revised first x near 82, got ' + revisedLake.cuts[0].points[0][0]);
  evidence.phases.push({
    phase: 're-rush-after-edit',
    revisions: [lakeTicket.revision, revisedLake.revision],
    firstX: [lakeTicket.cuts[0].points[0][0], revisedLake.cuts[0].points[0][0]],
  });

  // ---- Phase 4: heavy whole-proof run plus a rush for the last plate; the
  // rush ticket must contain only that plate even though the batch shares pool.
  await page.locator('#drawing-sample').selectOption('engraving');
  await page.locator('#grade').selectOption('loupe');
  await page.locator('#trace-drawing').click();
  // Select the last (carbon) plate and insert its rush while the batch runs.
  await clickPlate('carbon');
  await page.locator('#rush-plate').click();
  await waitRushReady('carbon');
  await waitGate(/Ready to cut/);
  await page.locator('#issue-ticket').click();
  const carbonRow = ticketRows().filter({ hasText: 'RUSH · carbon' });
  await carbonRow.waitFor({ timeout: 60000 });
  // Pin the downloaded ticket to the rush row; the whole-proof batch may still
  // be finishing in the background and must never replace this selection.
  await carbonRow.click();
  const carbonTicket = await downloadContours('rush-carbon');
  assert.deepEqual([...new Set(carbonTicket.cuts.map(cut => cut.plate))], ['carbon']);
  assert.ok(carbonTicket.cuts.length > 0);
  evidence.phases.push({
    phase: 'heavy-batch-with-rush',
    rushPlates: [...new Set(carbonTicket.cuts.map(c => c.plate))],
    cutStrokes: carbonTicket.cuts.length,
  });

  assert.deepEqual(pageErrors, []);
  const target = process.argv[2] ? resolve(process.argv[2]) : join(out, 'rush-browser-evidence.json');
  evidence.browser = await page.evaluate(() => navigator.userAgent);
  evidence.executable = executable;
  await writeFile(target, JSON.stringify(evidence, null, 2) + '\n');
  console.log('PASS Chromium rush insertion: priority UI, plate-only tickets, selection/edit invalidation');
  for (const phase of evidence.phases) console.log(' ', phase.phase, JSON.stringify(phase).slice(0, 180));
  console.log(target);
} finally {
  await context?.close();
  await new Promise(resolve => server.close(resolve));
}
