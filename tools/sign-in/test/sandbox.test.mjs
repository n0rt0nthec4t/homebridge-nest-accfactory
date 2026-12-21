// Sandbox contract tests: the challenge worker's Permission Model flags must
// enforce Node ^24.12.0 || ^26.0.0 restrictions (reads, writes, child_process,
// nested workers, inspector, plus network on Node 26 where --allow-net exists)
// and fail closed before spawning a worker on unsupported runtimes.
import assert from 'node:assert/strict';
import test from 'node:test';
import os from 'node:os';
import { Worker } from 'node:worker_threads';

import {
  workerExecArgv,
  verifyWorkerRuntime,
  createChallengeRuntime,
  RuntimeDatabase,
  ChallengeProcessingError,
} from '../engine.mjs';

const NODE24_FLAGS = new Set([
  '--permission',
  '--allow-fs-read',
  '--allow-fs-write',
  '--allow-child-process',
  '--allow-worker',
  '--allow-addons',
  '--allow-wasi',
  '--allow-inspector',
]);
const NODE26_FLAGS = new Set([...NODE24_FLAGS, '--allow-net']);

function makeRuntime(timeoutMs = 2000, overrides = {}) {
  let database = new RuntimeDatabase({
    images: ['/System/Library/Frameworks/Foundation.framework/Foundation'],
    classes: [['NSObject', null, 0, []]],
  });
  return createChallengeRuntime({
    database,
    appInfo: {},
    receipt: Buffer.alloc(0),
    jsValueOffsets: [0, 0],
    deviceId: '00000000-0000-0000-0000-000000000000',
    bundleInstanceId: '00000000-0000-0000-0000-000000000001',
    timeoutMs,
    ...overrides,
  });
}

function runProbe() {
  return new Promise((resolve, reject) => {
    let worker = new Worker(new URL('./sandbox-worker.mjs', import.meta.url), {
      execArgv: workerExecArgv(),
      env: {},
      resourceLimits: { maxOldGenerationSizeMb: 64 },
      workerData: { home: os.homedir() },
    });
    let timer = setTimeout(() => {
      worker.terminate();
      reject(new Error('sandbox probe timed out'));
    }, 8000);
    worker.once('error', reject);
    worker.once('exit', (code) => {
      if (code !== 0) {
        clearTimeout(timer);
        reject(new Error('sandbox probe exited ' + code));
      }
    });
    worker.once('message', (message) => {
      clearTimeout(timer);
      resolve(message);
    });
  });
}

test('worker flags deny host reads outside the module runtime', async () => {
  let outcome = await runProbe();
  assert.equal(outcome.outsideRead, 'DENIED');
});

test('worker flags allow reads the engine itself needs', async () => {
  let outcome = await runProbe();
  assert.equal(outcome.allowedRead, 'ALLOWED');
});

test('worker network permission matches runtime --allow-net support', async () => {
  let outcome = await runProbe();
  let expected = process.allowedNodeEnvironmentFlags.has('--allow-net') === true ? 'DENIED' : 'NOT-BLOCKED';
  assert.equal(outcome.network, expected);
});

test('worker flags deny writes, child processes, nested workers and inspector access', async () => {
  let outcome = await runProbe();
  assert.equal(outcome.outsideWrite, 'DENIED');
  assert.equal(outcome.childProcess, 'DENIED');
  assert.equal(outcome.nestedWorker, 'DENIED');
  assert.equal(outcome.inspectorAccess, 'DENIED');
});

test('flag set enables the permission model without broad grants', () => {
  let argv = workerExecArgv();
  assert.equal(argv.includes('--permission'), true);
  assert.equal(argv.includes('--experimental-permission'), false);
  assert.equal(argv.some((flag) => flag.startsWith('--allow-net')), false);
  assert.equal(argv.some((flag) => flag.startsWith('--allow-child-process')), false);
  assert.equal(argv.some((flag) => flag.startsWith('--allow-worker')), false);
  assert.equal(argv.some((flag) => flag.startsWith('--allow-fs-write')), false);
  assert.equal(argv.some((flag) => flag.startsWith('--allow-inspector')), false);
  assert.equal(argv.some((flag) => flag.startsWith('--allow-addons')), false);
  assert.equal(argv.some((flag) => flag.startsWith('--allow-wasi')), false);
});

test('guest code has no host or network globals and cannot dynamically import node:net', async () => {
  let runtime = makeRuntime();
  let setup =
    'var importState = "UNRESOLVED"; ' +
    'import("node:net").then(function () { importState = "LOADED"; }, function () { importState = "BLOCKED"; });';
  let globalsGuest =
    '(function () { return function () { ' +
    'return [typeof process, typeof require, typeof fetch, typeof WebSocket, importState].join(":"); ' +
    '}; })';
  let observed = await runtime.execute(setup, globalsGuest);
  assert.match(observed, /^undefined:undefined:undefined:undefined:(?:BLOCKED|UNRESOLVED)$/);

  let importGuest = '(function () { return function () { return import("node:net"); }; })';
  await assert.rejects(
    runtime.execute(';', importGuest),
    (error) => error instanceof ChallengeProcessingError && error.code === 'CHALLENGE_CALL_FAILED',
  );
});

test('runtime preflight fails closed before spawning a worker on unsupported versions or flags', async () => {
  let missingInspector = new Set([...NODE24_FLAGS].filter((flag) => flag !== '--allow-inspector'));
  let missingPermission = new Set([...NODE24_FLAGS].filter((flag) => flag !== '--permission'));
  let cases = [
    { nodeVersion: '22.23.4', allowedFlags: NODE24_FLAGS },
    { nodeVersion: '24.11.9', allowedFlags: NODE24_FLAGS },
    { nodeVersion: '25.1.0', allowedFlags: NODE26_FLAGS },
    { nodeVersion: '24.24.0', allowedFlags: missingInspector },
    { nodeVersion: '26.15.1', allowedFlags: missingPermission },
  ];
  for (let runtimeEnv of cases) {
    let spawned = 0;
    let runtime = makeRuntime(2000, {
      runtimeEnv,
      workerFactory: () => {
        spawned += 1;
        throw new Error('worker should not spawn');
      },
    });
    await assert.rejects(
      runtime.execute(';', '(function () { return "ok"; })'),
      (error) => error instanceof ChallengeProcessingError && error.code === 'WORKER_UNSUPPORTED_RUNTIME',
    );
    assert.equal(spawned, 0);
  }
});

test('requireNetworkDenial fails closed without --allow-net and succeeds with it', async () => {
  let spawned = 0;
  let node24Runtime = makeRuntime(2000, {
    requireNetworkDenial: true,
    runtimeEnv: { nodeVersion: '24.24.0', allowedFlags: NODE24_FLAGS },
    workerFactory: () => {
      spawned += 1;
      throw new Error('worker should not spawn');
    },
  });
  await assert.rejects(
    node24Runtime.execute(';', '(function () { return "ok"; })'),
    (error) => error instanceof ChallengeProcessingError && error.code === 'WORKER_UNSUPPORTED_RUNTIME',
  );
  assert.equal(spawned, 0);
  assert.deepEqual(
    verifyWorkerRuntime({ nodeVersion: '24.24.0', allowedFlags: NODE24_FLAGS, requireNetworkDenial: false }),
    { networkDenied: false },
  );
  assert.deepEqual(
    verifyWorkerRuntime({ nodeVersion: '26.15.1', allowedFlags: NODE26_FLAGS, requireNetworkDenial: true }),
    { networkDenied: true },
  );
});

test('guest code cannot escape vm to reach process or require', async () => {
  let runtime = makeRuntime();
  let guest = '(function () { return typeof process === "undefined" && typeof require === "undefined" ? "" : "LEAKED"; })';
  await assert.rejects(
    runtime.execute(';', guest),
    (error) => error instanceof ChallengeProcessingError && error.message.includes('LEAKED') === false,
  );
});

test('guest code cannot compile WebAssembly', async () => {
  let runtime = makeRuntime();
  let guest = '(function () { new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])); return "LEAKED"; })';
  await assert.rejects(
    runtime.execute(';', guest),
    (error) => error instanceof ChallengeProcessingError && error.code === 'CHALLENGE_CALL_FAILED',
  );
});

test('guest infinite loop is terminated by worker timeout', async () => {
  let runtime = makeRuntime(150);
  await assert.rejects(
    runtime.execute(';', '(function () { while (true) {} return "never"; })'),
    (error) => error instanceof ChallengeProcessingError && error.code === 'WORKER_TIMEOUT',
  );
});

test('guest code exceeding host allocation limit fails cleanly', async () => {
  let runtime = makeRuntime();
  let guest = '(function () { let s = "A".repeat(200000); for (let i = 0; i < 90; i += 1) { b2a(s); } return "LEAKED"; })';
  await assert.rejects(
    runtime.execute(';', guest),
    (error) => error instanceof ChallengeProcessingError && error.code === 'CHALLENGE_CALL_FAILED',
  );
});
