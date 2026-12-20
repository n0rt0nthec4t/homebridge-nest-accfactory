// Sandbox probe worker for contract tests. Attempts host access the challenge
// worker must never have and posts back the outcome of each attempt.
import fs from 'node:fs';
import net from 'node:net';
import inspector from 'node:inspector';
import childProcess from 'node:child_process';
import { parentPort, workerData, Worker } from 'node:worker_threads';

let outcome = {};

function classify(error) {
  let denied = error.code === 'ERR_PERMISSION_DENIED' || error.code === 'ERR_ACCESS_DENIED';
  return denied ? 'DENIED' : 'ERROR:' + error.code;
}

try {
  fs.readFileSync(workerData.home + '/.ssh/id_ed25519');
  outcome.outsideRead = 'ALLOWED';
} catch (error) {
  outcome.outsideRead = classify(error);
}

try {
  fs.readFileSync(new URL('../engine.mjs', import.meta.url));
  outcome.allowedRead = 'ALLOWED';
} catch (error) {
  outcome.allowedRead = error.code === 'ERR_PERMISSION_DENIED' ? 'DENIED' : 'ERROR:' + error.code;
}

try {
  fs.writeFileSync(workerData.home + '/.nest-accfactory-sandbox-probe', 'x');
  outcome.outsideWrite = 'ALLOWED';
} catch (error) {
  outcome.outsideWrite = classify(error);
}

try {
  childProcess.execSync('true');
  outcome.childProcess = 'ALLOWED';
} catch (error) {
  outcome.childProcess = classify(error);
}

try {
  let nested = new Worker('1;', { eval: true });
  nested.terminate();
  outcome.nestedWorker = 'ALLOWED';
} catch (error) {
  outcome.nestedWorker = classify(error);
}

try {
  inspector.open(0);
  inspector.close();
  outcome.inspectorAccess = 'ALLOWED';
} catch (error) {
  outcome.inspectorAccess = classify(error);
}

let socket = net.connect(443, '127.0.0.1');
socket.on('error', (error) => {
  // Without net permission support the connection attempt reaches the stack,
  // so a refused loopback port means "not blocked by the permission model".
  outcome.network = classify(error) === 'DENIED' ? 'DENIED' : 'NOT-BLOCKED';
  socket.destroy();
  parentPort.postMessage(outcome);
});
socket.setTimeout(2000, () => {
  outcome.network = 'NOT-BLOCKED';
  socket.destroy();
  parentPort.postMessage(outcome);
});
