// Run the real server worker branch and FFmpeg parser with fabricated executable output.
// No executable, account connection or protocol server is started by this fixture.
import assert from 'node:assert/strict';
import { workerData } from 'node:worker_threads';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { importSource } from './import-source.js';

const originalExists = fs.existsSync;
const originalStat = fs.statSync;
const executable = workerData.path ?? '/usr/local/bin/ffmpeg';
os.platform = () => 'darwin';
fs.existsSync = (file) => file === executable ? workerData.scenario !== 'unavailable' : originalExists(file);
fs.statSync = (file) => {
  if (file !== executable) {
    return originalStat(file);
  }
  if (workerData.scenario === 'exception') {
    throw new Error('private-filesystem-error');
  }
  return { isDirectory: () => false, size: 1, mtimeMs: 1, ino: 1 };
};
childProcess.spawnSync = (command, args, options) => {
  assert.equal(command, executable);
  assert.notEqual(options.shell, true);
  assert.ok(options.timeout > 0);
  if (args.includes('lavfi') === true) {
    return {
      status: workerData.scenario === 'hardware-failure' ? 1 : 0,
      stdout: workerData.scenario === 'hardware-failure' ? Buffer.alloc(0) : Buffer.from('encoded'),
    };
  }
  const outputs = {
    '-version': 'ffmpeg version ' + (workerData.scenario === 'old' ? '7.1' : '8.0') + ' fixture',
    '-encoders': ' V..... libx264\n A..... libopus\n' +
      (workerData.scenario === 'missing' ? '' : ' A..... libfdk_aac\n') + ' V..... h264_videotoolbox\n',
    '-decoders': ' A..... libspeex\n',
    '-muxers': ' E mp4\n',
    '-demuxers': ' D rtsp\n D sdp\n',
    '-protocols': 'Input:\n tcp\n pipe\n udp\n rtp\nOutput:\n pipe\n udp\n rtp\n srtp\n',
  };
  return { status: 0, stdout: Buffer.from(outputs[args[0]] ?? '') };
};
const location = new URL('../../homebridge-ui/server.js', import.meta.url);
const source = fs.readFileSync(location, 'utf8').replaceAll('from \'../dist/', 'from \'../src/');
await importSource(location, source);
