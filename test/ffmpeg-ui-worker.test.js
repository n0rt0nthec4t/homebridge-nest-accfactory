// Validate the self-contained server worker with the real FFmpeg capability parser.
import assert from 'node:assert/strict';
import test from 'node:test';
import { Worker } from 'node:worker_threads';

for (let [pathCase, pathStyle, executable] of [
  ['native', 'native', '/fixture; literal path/ffmpeg'],
  ['Windows root-relative', 'win32', '/fixture; literal path/ffmpeg'],
  ['Windows drive-qualified', 'win32', 'D:\\fixture; literal path\\ffmpeg'],
]) {
  for (let [scenario, expectedStatus] of [
    ['ready', 'ready'],
    ['hardware-failure', 'ready'],
    ['missing', 'unsupported'],
    ['old', 'unsupported'],
    ['unavailable', 'unavailable'],
    ['exception', 'failed'],
  ]) {
    test('FFmpeg UI worker returns bounded, runtime-compatible results: ' + pathCase + '/' + scenario, async (context) => {
      let worker = new Worker(new URL('./helpers/ffmpeg-ui-worker.js', import.meta.url), {
        workerData: { ffmpegCheck: true, scenario, pathStyle, path: executable },
      });
      context.after(() => worker.terminate());
      let result = await new Promise((resolve, reject) => {
        worker.once('message', resolve);
        worker.once('error', reject);
        worker.once('exit', (code) => reject(new Error('No worker reply, exit=' + code)));
      });
      assert.equal(result.status, expectedStatus);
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
}
