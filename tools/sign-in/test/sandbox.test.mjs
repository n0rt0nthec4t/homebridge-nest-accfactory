// Sandbox contract tests: the challenge worker's Permission Model flags must
// block host file, network and child-process access outside the module runtime.
import assert from 'node:assert/strict';
import test from 'node:test';
import os from 'node:os';
import { Worker } from 'node:worker_threads';

import { workerExecArgv } from '../engine.mjs';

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
  assert.equal(argv.includes('--experimental-permission'), true);
  assert.equal(argv.some((flag) => flag.startsWith('--allow-net')), false);
  assert.equal(argv.some((flag) => flag.startsWith('--allow-child-process')), false);
  assert.equal(argv.some((flag) => flag.startsWith('--allow-worker')), false);
  assert.equal(argv.some((flag) => flag.startsWith('--allow-fs-write')), false);
});
