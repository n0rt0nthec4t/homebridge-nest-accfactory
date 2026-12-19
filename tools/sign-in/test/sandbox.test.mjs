// Sandbox contract tests: the challenge worker's Permission Model flags must
// block host file, network and child-process access outside the module runtime.
import assert from 'node:assert/strict';
import test from 'node:test';
import os from 'node:os';
import { Worker } from 'node:worker_threads';

import { workerExecArgv, createChallengeRuntime, RuntimeDatabase, ChallengeProcessingError } from '../engine.mjs';

function makeRuntime(timeoutMs = 2000) {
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

test('worker flags deny network access when the runtime supports net permissions', {
  skip: process.allowedNodeEnvironmentFlags.has('--allow-net') === false
    ? 'Node ' + process.versions.node + ' Permission Model does not cover network access'
    : false,
}, async () => {
  let outcome = await runProbe();
  assert.equal(outcome.network, 'DENIED');
});

test('worker flags deny child-process execution', async () => {
  let outcome = await runProbe();
  assert.equal(outcome.childProcess, 'DENIED');
});

test('flag set enables the permission model without broad grants', () => {
  let argv = workerExecArgv();
  let expectedFlag = process.allowedNodeEnvironmentFlags.has('--permission') === true ? '--permission' : '--experimental-permission';
  assert.equal(argv.includes(expectedFlag), true);
  assert.equal(argv.some((flag) => flag.startsWith('--allow-net')), false);
  assert.equal(argv.some((flag) => flag.startsWith('--allow-child-process')), false);
  assert.equal(argv.some((flag) => flag.startsWith('--allow-worker')), false);
  assert.equal(argv.some((flag) => flag.startsWith('--allow-fs-write')), false);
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
