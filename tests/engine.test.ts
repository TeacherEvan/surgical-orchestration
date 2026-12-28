import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  OrchestrationEngine,
  SubagentManager,
  serializeJobCard,
  type BuildPlan,
  type JobCard,
  type SubagentDispatcher,
} from '../references/orchestrator.js';
import {
  dryRunDispatcher,
  hermesDispatcher,
  parseSubagentResult,
} from '../references/surgical-orchestration.js';

const ROOT_DIR = dirname(dirname(fileURLToPath(import.meta.url)));

function makeEmptyCard(): JobCard {
  return {
    planId: 'TEST-CARD',
    jobs: new Map(),
    completedHashes: new Set(),
    overallStatus: 'IN_PROGRESS',
  };
}

async function testSlotCleanupOnInvalidScopeAndErrors(): Promise<void> {
  const card = makeEmptyCard();
  const mgr = new SubagentManager(card, dryRunDispatcher);

  for (const badScope of ['', '   ', 'src/\0evil']) {
    await assert.rejects(
      () =>
        mgr.spawnSubagent({
          missionId: 'M-BAD-SCOPE',
          role: 'WORKER',
          allowedFolderScope: badScope,
          instructions: 'noop',
          contextSummary: '{}',
        }),
      /\[SCOPE_INVALID\]/,
    );
    assert.equal(mgr.getActiveCount(), 0, 'invalid scope must not leak concurrency slot');
    assert.equal(mgr.canSpawn(), true, 'canSpawn remains true after [SCOPE_INVALID]');
  }

  // Error inside dispatcher must also release slot via try/finally
  const throwingMgr = new SubagentManager(card, async () => {
    throw new Error('boom');
  });
  await assert.rejects(
    () =>
      throwingMgr.spawnSubagent({
        missionId: 'M-BOOM',
        role: 'WORKER',
        allowedFolderScope: '.',
        instructions: 'noop',
        contextSummary: '{}',
      }),
    /boom/,
  );
  assert.equal(throwingMgr.getActiveCount(), 0, 'throwing dispatcher must release slot');

  // Live symlink and dangling symlink scopes must be rejected before acquiring a slot
  const tmp = fs.mkdtempSync(join(os.tmpdir(), 'agent-surgery-mgr-'));
  try {
    const targetDir = join(tmp, 'target');
    const liveLink = join(tmp, 'live-link');
    const danglingLink = join(tmp, 'dangling-link');
    fs.mkdirSync(targetDir);
    fs.symlinkSync(targetDir, liveLink, 'dir');
    fs.symlinkSync(join(tmp, 'missing'), danglingLink, 'dir');

    for (const badLink of [liveLink, danglingLink]) {
      await assert.rejects(
        () =>
          mgr.spawnSubagent({
            missionId: 'M-LINK-SCOPE',
            role: 'WORKER',
            allowedFolderScope: badLink,
            instructions: 'noop',
            contextSummary: '{}',
          }),
        /\[SCOPE_INVALID\]/,
      );
      assert.equal(mgr.getActiveCount(), 0, 'symlink scope must not leak concurrency slot');
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log('  ok - slot cleanup on [SCOPE_INVALID] and dispatcher throws');
}

async function testAbortSignalAndTimeout(): Promise<void> {
  const card = makeEmptyCard();
  let observedSignal: AbortSignal | undefined;

  const slowDispatch: SubagentDispatcher = async (_id, _payload, signal) => {
    observedSignal = signal;
    await new Promise((resolve) => setTimeout(resolve, 200));
    return { status: 'COMPLETED', filesModified: [], debrief: 'late', selfAudit: 'ok' };
  };

  const mgr = new SubagentManager(card, slowDispatch, { timeoutMs: 25 });
  await assert.rejects(
    () =>
      mgr.spawnSubagent({
        missionId: 'M-TIMEOUT',
        role: 'WORKER',
        allowedFolderScope: '.',
        instructions: 'wait',
        contextSummary: '{}',
      }),
    /\[TIMEOUT\]/,
  );
  assert.equal(observedSignal?.aborted, true, 'AbortSignal aborted on timeout');
  assert.equal(mgr.getActiveCount(), 0, 'slot released after timeout');

  // External AbortSignal cancellation
  const externalController = new AbortController();
  setTimeout(() => externalController.abort(), 15);
  await assert.rejects(
    () =>
      mgr.spawnSubagent(
        {
          missionId: 'M-ABORT',
          role: 'WORKER',
          allowedFolderScope: '.',
          instructions: 'wait',
          contextSummary: '{}',
        },
        externalController.signal,
      ),
    /\[ABORTED\]/,
  );
  assert.equal(mgr.getActiveCount(), 0, 'slot released after external abort');
  console.log('  ok - AbortSignal threading, timeout, and external abort');
}

async function testFailedWorkerShortCircuitsVerifier(): Promise<void> {
  const plan: BuildPlan = {
    description: 'short-circuit test',
    changes: [{ filePath: 'src/api/handler.ts', description: 'api', type: 'modify' }],
  };

  let workerCalls = 0;
  let verifierCalls = 0;
  let sawRetryFeedback = false;

  const dispatch: SubagentDispatcher = async (_id, payload) => {
    if (payload.role === 'VERIFIER') {
      verifierCalls++;
      return { status: 'COMPLETED', filesModified: [], debrief: 'verified', selfAudit: 'ok' };
    }
    workerCalls++;
    if (workerCalls === 2 && payload.instructions.includes('compile failure 1')) {
      sawRetryFeedback = true;
    }
    return {
      status: 'FAILED',
      filesModified: [],
      debrief: `compile failure ${workerCalls}`,
      selfAudit: `err-${workerCalls}`,
    };
  };

  const engine = new OrchestrationEngine(plan, dispatch, {
    skipTests: true,
    maxRevisionCycles: 3,
  });
  const result = await engine.run();

  assert.equal(verifierCalls, 0, 'FAILED worker must NEVER route to VERIFIER');
  assert.equal(workerCalls, 3, 'worker retried up to maxRevisionCycles=3');
  assert.equal(sawRetryFeedback, true, 'worker failure debrief fed into retry instructions');
  assert.equal(result.success, false, 'escalated job makes engine.run() report success=false');
  assert.equal(result.jobCard.overallStatus, 'ESCALATED');
  const job = result.jobCard.jobs.get('JOB-001');
  assert.equal(job?.status, 'ESCALATED');
  assert.equal(job?.attempts, 3);
  console.log('  ok - FAILED worker short-circuits VERIFIER and consumes retry budget');
}

async function testBoundedConcurrencyWorkerPool(): Promise<void> {
  const plan: BuildPlan = {
    description: 'concurrent jobs',
    changes: [
      { filePath: 'src/alpha/a.ts', description: 'a', type: 'add' },
      { filePath: 'src/beta/b.ts', description: 'b', type: 'add' },
      { filePath: 'src/gamma/c.ts', description: 'c', type: 'add' },
      { filePath: 'src/delta/d.ts', description: 'd', type: 'add' },
    ],
  };

  let active = 0;
  let maxObserved = 0;
  const dispatch: SubagentDispatcher = async (_id, payload) => {
    active++;
    if (active > maxObserved) maxObserved = active;
    await new Promise((resolve) => setTimeout(resolve, 35));
    active--;
    return {
      status: 'COMPLETED',
      filesModified: [],
      debrief: `done ${payload.missionId}`,
      selfAudit: 'ok',
    };
  };

  const engine = new OrchestrationEngine(plan, dispatch, { skipTests: true });
  const result = await engine.run();

  assert.equal(result.success, true);
  assert.equal(maxObserved, 4, `engine must run all 4 jobs concurrently under MAX_CONCURRENCY=10 (saw ${maxObserved})`);

  const serialized = serializeJobCard(result.jobCard);
  assert.equal(Object.keys(serialized.jobs).length, 4);
  assert.equal(Array.isArray(serialized.completedHashes), true);
  assert.equal(serialized.completedHashes.length, 4);

  // Verify explicit maxConcurrency=2 actually caps concurrency below 4
  let cappedActive = 0;
  let cappedMaxObserved = 0;
  const cappedDispatch: SubagentDispatcher = async (_id, payload) => {
    cappedActive++;
    if (cappedActive > cappedMaxObserved) cappedMaxObserved = cappedActive;
    await new Promise((resolve) => setTimeout(resolve, 35));
    cappedActive--;
    return {
      status: 'COMPLETED',
      filesModified: [],
      debrief: `done capped ${payload.missionId}`,
      selfAudit: 'ok',
    };
  };
  const cappedResult = await new OrchestrationEngine(plan, cappedDispatch, {
    skipTests: true,
    maxConcurrency: 2,
  }).run();
  assert.equal(cappedResult.success, true);
  assert.equal(cappedMaxObserved, 2, `engine must cap active workers at maxConcurrency=2 (saw ${cappedMaxObserved})`);
  console.log('  ok - bounded concurrency MAX_CONCURRENCY=10 and serializeJobCard()');
}

async function testSpawnTestFixerAndCliImportGuard(): Promise<void> {
  const plan: BuildPlan = {
    description: 'test-fixer path',
    changes: [{ filePath: 'src/ui/App.tsx', description: 'render', type: 'modify' }],
  };

  let testRuns = 0;
  let fixerCalls = 0;
  let requestedEvents = 0;

  const dispatch: SubagentDispatcher = async (_id, payload) => {
    if (payload.role === 'TEST_FIXER') {
      fixerCalls++;
      return {
        status: 'COMPLETED',
        filesModified: ['tests/app.spec.ts'],
        debrief: 'updated selector in failing spec',
        selfAudit: 're-ran playwright check',
      };
    }
    return {
      status: 'COMPLETED',
      filesModified: [],
      debrief: `ok ${payload.missionId}`,
      selfAudit: 'ok',
    };
  };

  const engine = new OrchestrationEngine(plan, dispatch, {
    testRunner: async () => {
      testRuns++;
      return testRuns === 1
        ? { passed: false, trace: 'Error in tests/app.spec.ts:14', failingSpecs: ['tests/app.spec.ts'] }
        : { passed: true };
    },
  });
  engine.on('test_fixer_requested', () => {
    requestedEvents++;
  });

  const result = await engine.run();
  assert.equal(requestedEvents, 1, 'test_fixer_requested emitted');
  assert.equal(fixerCalls, 1, 'spawnTestFixer dispatched real TEST_FIXER subagent');
  assert.equal(testRuns, 2, 'Playwright re-ran once after TEST_FIXER COMPLETED');
  assert.equal(result.success, true, 'passing re-test completes orchestration');
  assert.equal(result.fixResult?.status, 'COMPLETED');

  // Verify parseSubagentResult malformed edge cases
  const bad = parseSubagentResult('not json at all');
  assert.equal(bad.status, 'FAILED');
  const arr = parseSubagentResult('[1, 2, 3]');
  assert.equal(arr.status, 'FAILED');

  // Verify importing surgical-orchestration.ts emits zero CLI stdout
  const stdout = execFileSync(
    process.execPath,
    ['--import', 'tsx', '-e', "import('./references/surgical-orchestration.js').then(() => console.log('IMPORT_OK'))"],
    { cwd: ROOT_DIR, encoding: 'utf-8' },
  ).trim();
  assert.equal(stdout, 'IMPORT_OK', `importing CLI module must not run main(); got ${JSON.stringify(stdout)}`);
  console.log('  ok - spawnTestFixer bounded pass, parseSubagentResult, and import guard');
}

async function testLoopGuardTestFixerFailuresAndHermesAdapter(): Promise<void> {
  // 1. Duplicate worker debrief hash escalates immediately
  const loopPlan: BuildPlan = {
    description: 'duplicate hash loop guard',
    changes: [{ filePath: 'src/loop/item.ts', description: 'loop', type: 'modify' }],
  };
  const dupDispatch: SubagentDispatcher = async (_id, payload) => ({
    status: payload.role === 'VERIFIER' ? 'FAILED' : 'COMPLETED',
    filesModified: [],
    debrief: payload.role === 'VERIFIER' ? 'reject' : 'same-worker-debrief',
    selfAudit: 'repeat',
  });
  const dupResult = await new OrchestrationEngine(loopPlan, dupDispatch, {
    skipTests: true,
    maxRevisionCycles: 3,
  }).run();
  assert.equal(dupResult.success, false);
  assert.equal(dupResult.jobCard.overallStatus, 'ESCALATED');
  assert.equal(dupResult.jobCard.jobs.get('JOB-001')?.status, 'ESCALATED');

  // 2. TEST_FIXER failure escalates
  const fixerPlan: BuildPlan = {
    description: 'fixer failure path',
    changes: [{ filePath: 'src/ui/View.tsx', description: 'view', type: 'modify' }],
  };
  const failFixerResult = await new OrchestrationEngine(
    fixerPlan,
    async (_id, payload) =>
      payload.role === 'TEST_FIXER'
        ? { status: 'FAILED', filesModified: [], debrief: 'cannot fix', selfAudit: 'blocked' }
        : { status: 'COMPLETED', filesModified: [], debrief: `ok ${payload.missionId}`, selfAudit: 'ok' },
    {
      testRunner: async () => ({ passed: false, trace: 'fail', failingSpecs: ['tests/view.spec.ts'] }),
    },
  ).run();
  assert.equal(failFixerResult.success, false);
  assert.equal(failFixerResult.jobCard.overallStatus, 'ESCALATED');

  // 3. Re-test still failing after TEST_FIXER COMPLETED escalates
  let retestRuns = 0;
  const persistentFailResult = await new OrchestrationEngine(
    fixerPlan,
    async (_id, payload) => ({
      status: 'COMPLETED',
      filesModified: payload.role === 'TEST_FIXER' ? ['tests/view.spec.ts'] : [],
      debrief: `ok ${payload.missionId}`,
      selfAudit: 'ok',
    }),
    {
      testRunner: async () => {
        retestRuns++;
        return { passed: false, trace: `fail #${retestRuns}`, failingSpecs: ['tests/view.spec.ts'] };
      },
    },
  ).run();
  assert.equal(retestRuns, 2);
  assert.equal(persistentFailResult.success, false);
  assert.equal(persistentFailResult.jobCard.overallStatus, 'ESCALATED');

  // 4. hermesDispatcher guards missing runtime and pre-aborted AbortSignal
  const samplePayload = {
    missionId: 'M-HERMES',
    role: 'WORKER' as const,
    allowedFolderScope: '.',
    instructions: 'noop',
    contextSummary: '{}',
  };
  await assert.rejects(() => hermesDispatcher('a1', samplePayload), /\[NO_HERMES_RUNTIME\]/);

  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(
    () => hermesDispatcher('a2', samplePayload, aborted.signal),
    /\[ABORTED\]/,
  );
  console.log('  ok - loop guard escalation, TEST_FIXER failures, and hermesDispatcher guards');
}

async function main(): Promise<void> {
  await testSlotCleanupOnInvalidScopeAndErrors();
  await testAbortSignalAndTimeout();
  await testFailedWorkerShortCircuitsVerifier();
  await testBoundedConcurrencyWorkerPool();
  await testSpawnTestFixerAndCliImportGuard();
  await testLoopGuardTestFixerFailuresAndHermesAdapter();
  console.log('\nALL ENGINE INVARIANT ASSERTIONS PASSED');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
