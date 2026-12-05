// Validate the self-contained server worker with the real FFmpeg capability parser.
import assert from 'node:assert/strict';
import test from 'node:test';
import { Worker } from 'node:worker_threads';

for (let scenario of ['ready', 'hardware-failure', 'missing', 'old', 'unavailable', 'exception']) {
  test('FFmpeg UI worker returns bounded, runtime-compatible results: ' + scenario, async (context) => {
    let worker = new Worker(new URL('./helpers/ffmpeg-ui-worker.js', import.meta.url), {
      workerData: { ffmpegCheck: true, scenario, path: '/fixture; literal path/ffmpeg' },
    });
    context.after(() => worker.terminate());
    let result = await new Promise((resolve, reject) => {
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.once('exit', (code) => reject(new Error('No worker reply, exit=' + code)));
    });
    assert.equal(result.status, ['ready', 'hardware-failure'].includes(scenario) === true ? 'ready'
      : ['missing', 'old'].includes(scenario) === true ? 'unsupported' : scenario === 'unavailable' ? 'unavailable' : 'failed');
    if (result.status === 'ready') {
      assert.equal(result.hardware, scenario === 'ready');
    } else {
      assert.equal(result.hardware, undefined);
    }
    if (scenario === 'missing') {
      assert.deepEqual(result.missing, ['libfdk_aac encoder']);
    }
    if (scenario === 'old') {
      assert.equal(result.version, '7.1');
      assert.equal(result.requiredVersion, '8.0');
    }
    assert.doesNotMatch(JSON.stringify(result), /private-|literal path/);
  });
}
