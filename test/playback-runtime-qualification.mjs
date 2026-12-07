import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { cpus, loadavg, release } from 'node:os';
import { join } from 'node:path';
import { run } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

// These are the real-clock six-MiB cells in the existing committed-Core suite.
// Hosted CI can accept observed fallback in any of them. A reference-machine
// qualification requires strict assembly in the four cells without forced load.
const cases = [
  { knownFlow: true, worker: false, outcome: 'assembled-206' },
  { knownFlow: true, worker: true, outcome: 'assembled-206' },
  { knownFlow: false, worker: false, outcome: 'assembled-206' },
  { knownFlow: false, worker: true, outcome: 'assembled-206' },
  { knownFlow: false, worker: true, outcome: 'observed-timer-yield', suffix: ', held allocation' },
  { knownFlow: false, worker: false, outcome: 'proven-setup-scope', suffix: ', real callback pause' },
].map(item => ({
  ...item,
  name: `buffered mixed ${item.knownFlow ? '' : 'untrained '}six-MiB object retains exact206 assembly or proven bounded setup decline (${item.worker ? 'committed-WASM worker' : 'main-thread'}${item.suffix ?? ''})`,
}));
const windowMs = 25;
const objectBytes = 6 * 1024 * 1024;

function qualify(item, passed, rows) {
  const matches = rows.filter(row => row.knownFlow === item.knownFlow && row.worker === item.worker &&
    (item.suffix === ', real callback pause' ? Boolean(row.callbackPause) :
      item.suffix === ', held allocation' ? row.outcome === 'observed-timer-yield' &&
        row.setupRpc?.op === 'new' && row.heldAllocation === true : !row.callbackPause && !row.heldAllocation));
  const row = matches.length === 1 ? matches[0] : null;
  const setupMs = row ? row.sourceInvokedAtMs - (row.beforeDemandLoadAtMs ?? row.enteredAtMs) : null;
  let failure;
  if (!passed) failure = 'The selected fixture failed, skipped or did not run.';
  else if (!row) failure = `Expected one matching evidence row and received ${matches.length}.`;
  else if (row.outcome !== item.outcome) failure = `Expected ${item.outcome}, observed ${row.outcome}.`;
  else if (item.outcome === 'assembled-206') {
    if (row.clock !== 'real' || !Number.isFinite(setupMs) || setupMs < 0 || setupMs > windowMs)
      failure = 'The first range loader invocation must fit the real setup bound.';
    else if (row.objectBytes !== objectBytes || row.acceptedPeerBytes <= 0 || row.actualClient206BodyBytes <= 0 ||
      row.acceptedPeerBytes + row.actualClient206BodyBytes !== objectBytes || row.additionalWholeGets !== 0)
      failure = 'The accepted object must join complete 206 bodies and verified peer bytes.';
  } else {
    const proofMs = row.proofTimeMs - row.enteredAtMs;
    const elapsedMs = row.sourceCompletedAtMs - row.enteredAtMs;
    // The callback proves elapsed expiry. The held NEW proves the native timer
    // scheduled for the original window, which can wake just before its
    // fractional deadline. In both cases the original budgets own recovery.
    if (!Number.isFinite(proofMs) || proofMs < 0 || (row.callbackPause && proofMs < windowMs) ||
      row.setupBudgetMs !== windowMs || !(setupMs >= proofMs) ||
      !(row.remainingLoadMs > 0 && row.remainingLoadMs <= row.parentBudgetMs - proofMs) ||
      !(row.remainingTtfbMs > 0 && row.remainingTtfbMs <= row.firstByteBudgetMs - proofMs) ||
      !(elapsedMs >= setupMs && elapsedMs < row.parentBudgetMs) ||
      row.wholeDemandGets !== 1 || row.physicalRangeGets !== 0 || row.demandPeerRequests !== 0 || row.acceptedDemandPeerBytes !== 0)
      failure = 'The observed setup decline must complete one whole-source recovery within the original budgets.';
  }
  return { name: item.name, expected: item.outcome, setupMs, evidence: row, failure: failure ?? null };
}

async function measure(root) {
  const passed = new Set(), rows = [], errors = [];
  const selected = new Set(cases.map(item => item.name));
  let stdout = '', complete = false;
  const events = run({
    cwd: root, files: [join(root, 'test/browser-hardening-core.mjs')], concurrency: 1,
    testNamePatterns: [/^buffered mixed (?:untrained )?six-MiB object retains exact206 assembly or proven bounded setup decline/u],
    signal: AbortSignal.timeout(130_000),
  });
  events.on('test:pass', ({ name, skip, todo }) => {
    if (selected.has(name) && !skip && !todo) passed.add(name);
  });
  for await (const event of events) {
    if (event.type === 'test:fail' && errors.length < cases.length + 1) {
      const { name, details } = event.data;
      errors.push({ name, message: String(details.error?.cause ?? details.error).slice(0, 8192) });
    }
    if (event.type === 'test:summary' && !event.data.file) complete = event.data.success === true;
    if (event.type !== 'test:stdout') continue;
    stdout += event.data.message;
    const lines = stdout.split('\n');
    stdout = lines.pop();
    for (const line of lines) {
      if (!line.startsWith('{')) continue;
      const row = JSON.parse(line);
      if (row.fixture === 'buffered-mixed-206') rows.push(row);
    }
  }
  const results = cases.map(item => qualify(item, passed.has(item.name), rows));
  return { complete, errors, results, ok: complete && results.every(result => !result.failure) };
}

const { values } = parseArgs({ options: {
  attempts: { type: 'string', default: '3' },
  resultsDir: { type: 'string', default: 'artifacts/playback-runtime-qualification' },
} });
const attempts = Number(values.attempts);
if (!Number.isSafeInteger(attempts) || attempts < 1 || attempts > 20) throw new Error('Use --attempts 1 through 20.');

// Run the checked-out adapter and execute optional wall-clock cases even when
// the shell inherited the ordinary CI partition settings.
delete process.env.RELAYSWARM_SKIP_OPTIONAL_REAL_CLOCK;
delete process.env.TEST_SWARM_MODULE;
const root = fileURLToPath(new URL('../', import.meta.url));
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const receipt = {
  kind: 'relayswarm-runtime-qualification',
  startedAt: new Date().toISOString(),
  scope: 'Node loader fixture with committed WASM, local HTTP, stub peer link and real worker thread. Timing ends at the source loader call.',
  revision: git('rev-parse', 'HEAD'),
  dirty: Boolean(git('status', '--porcelain')),
  wasmSha256: createHash('sha256').update(await readFile(join(root, 'src/browser/relayswarm-core.wasm'))).digest('hex'),
  runtime: { node: process.version, platform: process.platform, arch: process.arch, kernel: release(), cpu: cpus()[0]?.model },
  setupBudgetMs: windowMs,
  attemptsPlanned: attempts,
  attempts: [],
};
await mkdir(values.resultsDir, { recursive: true });
const receiptPath = join(values.resultsDir, `runtime-${receipt.startedAt.replace(/[:.]/gu, '-')}.json`);
for (let number = 1; number <= attempts; number++) {
  const loadBefore = loadavg();
  const result = await measure(root).catch(error => ({ complete: false, errors: [{ message: String(error) }], results: [], ok: false }));
  receipt.attempts.push({ number, loadBefore, loadAfter: loadavg(), ...result });
  for (const row of result.results) {
    const setup = Number.isFinite(row.setupMs) ? ` (${row.setupMs.toFixed(3)} ms)` : '';
    console.log(`Attempt ${number}: ${row.name}${setup}: ${row.failure ?? 'passed'}`);
  }
  for (const error of result.errors) console.error(error.message);
}
receipt.ok = receipt.attempts.every(attempt => attempt.ok);
await writeFile(receiptPath, JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx' });
console.log(`Runtime qualification ${receipt.ok ? 'passed' : 'failed'}. Receipt ${receiptPath}`);
process.exitCode = receipt.ok ? 0 : 1;
