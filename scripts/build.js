// Copy the distributable, including account, API and camera modules, preserving resource paths
// and flattening the shared HomeKit modules.
import { copyFileSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ACCOUNT_TYPE,
  DEVICE_TYPE,
  FAN_DURATION_TIMES,
  HOTWATER_BOOST_TIMES,
  HOTWATER_MIN_TEMPERATURE,
  HOTWATER_MAX_TEMPERATURE,
} from '../src/consts.js';
import { parseDurationToSeconds } from '../src/utils.js';

let root = fileURLToPath(new URL('../', import.meta.url));
for (let [source, target, extensions, recursive] of [
  ['src', 'dist', ['.js'], false],
  ['src/res', 'dist/res', ['.h264', '.h265', '.jpg'], false],
  ['src/protobuf', 'dist/protobuf', ['.proto'], true],
  ['src/accounts', 'dist/accounts', ['.js'], false],
  ['src/api', 'dist/api', ['.js'], true],
  ['src/camera', 'dist/camera', ['.js'], false],
  ['src/plugins', 'dist/plugins', ['.js', '.mjs'], true],
]) {
  for (let name of readdirSync(join(root, source), { recursive })) {
    let sourceFile = join(root, source, name);
    if (extensions.includes(extname(name)) === false || statSync(sourceFile).isFile() === false) {
      continue;
    }
    let targetFile = join(root, target, name);
    mkdirSync(dirname(targetFile), { recursive: true });
    copyFileSync(sourceFile, targetFile);
  }
}

// Shared modules are published alongside the platform entry point, without their tests or changelogs.
for (let name of ['HomeKitDevice', 'HomeKitHistory', 'fetchWrapper']) {
  copyFileSync(join(root, 'src', name, name + '.js'), join(root, 'dist', name + '.js'));
}

// Keep browser account and device types generated from the runtime source of truth.
writeFileSync(
  join(root, 'homebridge-ui/public/constants.js'),
  '// Generated from src/consts.js by scripts/build.js. Do not edit directly.\n' +
    [
      ['ACCOUNT_TYPE', ACCOUNT_TYPE],
      ['DEVICE_TYPE', DEVICE_TYPE],
    ]
      .map(
        ([name, values]) =>
          'const ' +
          name +
          ' = {\n' +
          Object.entries(values)
            .map(([key, value]) => '  ' + key + ': \'' + value + '\',')
            .join('\n') +
          '\n};\n',
      )
      .join('\n') +
    '\nconst FAN_DURATION_TIMES = ' +
    '[' +
    FAN_DURATION_TIMES.join(', ') +
    ']' +
    ';\n' +
    '\nconst HOTWATER_BOOST_TIMES = [' +
    HOTWATER_BOOST_TIMES.join(', ') +
    '];\n' +
    'const HOTWATER_MIN_TEMPERATURE = ' +
    HOTWATER_MIN_TEMPERATURE +
    ';\n' +
    'const HOTWATER_MAX_TEMPERATURE = ' +
    HOTWATER_MAX_TEMPERATURE +
    ';\n' +
    '\nexport {\n  ACCOUNT_TYPE,\n  DEVICE_TYPE,\n  FAN_DURATION_TIMES,\n  HOTWATER_BOOST_TIMES,\n' +
    '  HOTWATER_MIN_TEMPERATURE,\n  HOTWATER_MAX_TEMPERATURE,\n};\n',
);

// Publish one validator implementation to both environments. Only its account-type
// import changes: the browser receives the generated constants, never Node modules.
writeFileSync(
  join(root, 'homebridge-ui/public/credentials.js'),
  '// Generated from src/accounts/credentials.js by scripts/build.js. Do not edit directly.\n' +
    readFileSync(join(root, 'src/accounts/credentials.js'), 'utf8').replace('from \'../consts.js\'', 'from \'./constants.js\''),
);

// Reuse the runtime parser for duration controls without importing Node modules
// into the browser or maintaining a second set of accepted duration formats.
writeFileSync(
  join(root, 'homebridge-ui/public/duration.js'),
  '// Generated from src/utils.js by scripts/build.js. Do not edit directly.\nexport ' + parseDurationToSeconds.toString() + '\n',
);
