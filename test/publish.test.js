// Verify publish routing, concurrency ownership and release-note extraction from the actual workflow.
// No publishing, repository mutations or network requests are performed.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const workflow = readFileSync(new URL('../.github/workflows/npm-publish.yml', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

// Release-note extraction, including simulated Windows checkouts.
function extract(context, content, version, prerelease = true, workflowText = workflow) {
  // Git checkouts can use CRLF on Windows; normalise before locating the workflow heredoc.
  const normalised = workflowText.replace(/\r\n/g, '\n');
  const extraction = normalised.slice(normalised.indexOf('      - name: Extract release notes'));
  const script = /          node <<'NODE'\n([\s\S]*?)\n          NODE/.exec(extraction)?.[1].replace(/^ {10}/gm, '');
  assert.equal(typeof script, 'string');
  const directory = mkdtempSync(path.join(os.tmpdir(), 'nest-release-notes-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(path.join(directory, prerelease === true ? 'PRERELEASE_NOTES.md' : 'CHANGELOG.md'), content);
  const result = spawnSync(process.execPath, ['-e', script], {
    cwd: directory,
    env: { ...process.env, VERSION: version, IS_PRERELEASE: String(prerelease) },
    encoding: 'utf8',
    timeout: 5000,
  });
  return { ...result, read: () => readFileSync(path.join(directory, 'RELEASE_NOTES.md'), 'utf8') };
}
for (const [label, newline] of [
  ['LF', '\n'],
  ['CRLF', '\r\n'],
]) {
  test('release extraction handles ' + label + ' workflow and changelog line endings', (context) => {
    const content = ['## [1.2.3-beta.1] - 2026-11-23', '', '### Fixed', '', '- Intended change', ''].join(newline);
    const result = extract(context, content, '1.2.3-beta.1', true, workflow.replace(/\r?\n/g, newline));
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.read(), '### Fixed\n\n- Intended change\n');
  });
}

for (const heading of [
  '## [1.2.3-beta.1] - 2026-11-23',
  '## v1.2.3-beta.1 (2026/11/23)',
  '## [1.2.3-beta.1]',
  '## [1.2.3-beta.1] - 2026-11-23 [YANKED]',
]) {
  test('release extraction accepts ' + heading, (context) => {
    const result = extract(
      context,
      '## [Unreleased]\n\n### Added\n\n- Future change\n\n' +
        heading +
        '\n\n### Fixed\n\n- Intended change\n\n## [1.2.3-beta.0] - 2026-11-22\n\n- Older change\n',
      '1.2.3-beta.1',
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.read(), '### Fixed\n\n- Intended change\n');
  });
}
for (const heading of ['## v1.2.3 (2026/11/23)', '## [1.2.3] - 2026-11-23']) {
  test('stable release extraction retains only global known issues: ' + heading, (context) => {
    const result = extract(
      context,
      '# Changelog\n\n### Known Issues\n\n- Current limitation\n\n' +
        heading +
        '\n\n### Fixed\n\n- Stable fix\n\n## v1.2.2 (2026/11/22)\n\n### Known Issues\n\n- Historical limitation\n',
      '1.2.3',
      false,
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.read(), '### Fixed\n\n- Stable fix\n\n### Known Issues\n\n- Current limitation\n');
  });
}
test('version references at the end of the last release are excluded from generated notes', (context) => {
  const result = extract(
    context,
    '## [1.2.3-beta.1] - 2026-11-23\n\n### Changed\n\n- Last release\n\n' +
      '[Unreleased]: https://example.invalid/compare\n[1.2.3-beta.1]: https://example.invalid/tag\n',
    '1.2.3-beta.1',
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.read(), '### Changed\n\n- Last release\n');
});
for (const content of ['## [1.2.3-beta.10] - 2026-11-23\n\n- Different version\n', '## [1.2.3-beta.1] - 2026-11-23\n']) {
  test('release extraction rejects missing or empty exact-version notes: ' + content.trim(), (context) => {
    const result = extract(context, content, '1.2.3-beta.1');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Missing release notes section|Empty release notes section/);
  });
}
const notes = readFileSync(new URL('../PRERELEASE_NOTES.md', import.meta.url), 'utf8');
for (const match of notes.matchAll(/^## \[([^\]]+)\]/gm)) {
  const version = match[1];
  if (version === 'Unreleased') {
    continue;
  }
  test('publish workflow extracts the recorded pre-release ' + version, (context) => {
    const result = extract(context, notes, version);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.read(), /^## |^\[(?:Unreleased|\d)/m);
  });
}

// Plugin release routing and concurrency guards. GitHub startsWith is case-insensitive.
const jobs = [...workflow.matchAll(/^  ([\w-]+):\n/gm)].filter((entry) => entry.index > workflow.indexOf('\njobs:\n'));
const startsWith = (value, prefix) =>
  String(value ?? '')
    .toLowerCase()
    .startsWith(prefix.toLowerCase());

for (const [label, event, expected] of [
  ['plugin prerelease push', { event_name: 'push' }, true],
  ['stable plugin release', { event_name: 'release', event: { release: { tag_name: 'v1.2.3', prerelease: false } } }, true],
  ['plugin prerelease event', { event_name: 'release', event: { release: { tag_name: 'v1.2.3-beta.1', prerelease: true } } }, false],
  ['stable helper release', { event_name: 'release', event: { release: { tag_name: 'mac-sign-in-v0.1.0', prerelease: false } } }, false],
  ['helper prerelease', { event_name: 'release', event: { release: { tag_name: 'mac-sign-in-v0.1.0-beta.1', prerelease: true } } }, false],
  ['another tool release', { event_name: 'release', event: { release: { tag_name: 'other-tool-v2.0.0', prerelease: false } } }, false],
  ['unrelated event', { event_name: 'workflow_dispatch' }, false],
]) {
  test('npm jobs route ' + label, () => {
    assert.equal(jobs.length, 3);
    for (const [index, job] of jobs.entries()) {
      const section = workflow.slice(job.index, jobs[index + 1]?.index ?? workflow.length);
      const condition = /^    if: (.+)$/m.exec(section)?.[1];
      assert.equal(typeof condition, 'string', job[1] + ' must guard release ownership');
      assert.equal(vm.runInNewContext(condition, { github: event, startsWith }, { timeout: 1000 }), expected, job[1]);
    }
  });
}

test('helper releases cannot enter the plugin publishing concurrency queue', () => {
  const group = /^  group: (.+)$/m.exec(workflow)?.[1];
  assert.equal(typeof group, 'string');
  const key = (event_name, tag_name) =>
    group.replace(/\$\{\{ (.*?) \}\}/g, (_match, expression) =>
      vm.runInNewContext(
        expression,
        {
          github: { repository: 'fixture/plugin', event_name, event: { release: { tag_name } } },
          startsWith,
        },
        { timeout: 1000 },
      ),
    );
  assert.equal(key('push'), 'npm-publish-fixture/plugin');
  assert.equal(key('release', 'v1.2.3'), key('push'));
  assert.notEqual(key('release', 'mac-sign-in-v0.1.0'), key('push'));
});

test('npm push publishing watches plugin release files rather than helper files', () => {
  const paths = workflow.split('    paths:\n')[1]?.split('  release:')[0];
  assert.equal(typeof paths, 'string');
  assert.deepEqual(
    [...paths.matchAll(/^      - (.+)$/gm)].map((entry) => entry[1]),
    ['package.json', 'package-lock.json', 'CHANGELOG.md', 'PRERELEASE_NOTES.md'],
  );
});
