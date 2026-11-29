// Mac sign-in release workflow checks
// Exercise draft selection, verified asset replacement and publication guards
// against an in-memory GitHub API. No signing keys or network requests are used.
/* global require, __dirname */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const test = require('node:test');

// Read the actual action script so checks cover the workflow that GitHub runs.
const workflow = path.join(__dirname, '../workflows/macos-sign-in.yml');
const script = JSON.parse(execFileSync('/usr/bin/ruby', ['-ryaml', '-rjson', '-e',
  'value = YAML.load_file(ARGV[0]); ' +
  'step = value.fetch("jobs").fetch("release").fetch("steps").find { |item| item["name"] == "Publish helper release" }; ' +
  'puts JSON.generate(step.fetch("with").fetch("script"))', workflow], { encoding: 'utf8' }));
const execute = new (Object.getPrototypeOf(async () => {}).constructor)('github', 'context', 'core', 'require', 'process', script);
const name = 'Nest-Accfactory-Sign-In-0.1.0-macOS-universal.dmg';
const data = Buffer.from('fabricated signed disk image');
const digest = 'sha256:' + crypto.createHash('sha256').update(data).digest('hex');
const tag = 'mac-sign-in-v0.1.0';
const title = 'Nest Accfactory Sign-in 0.1.0';

function draft(overrides = {}) {
  return { id: 1, tag_name: 'untagged-test', name: title, draft: true,
    assets: [{ id: 11, name: 'old.zip', digest: 'old' }], ...overrides };
}

function fixture(releases, options = {}) {
  const state = { releases: structuredClone(releases), calls: [], nextAsset: 100 };
  const repos = {};
  for (const method of ['createRelease', 'uploadReleaseAsset', 'getRelease', 'deleteReleaseAsset', 'updateReleaseAsset', 'updateRelease']) {
    repos[method] = async (input) => {
      state.calls.push({ method, input });
      let release = state.releases.find((item) => item.id === input.release_id);
      if (method === 'createRelease') {
        release = { ...input, id: 20, assets: [] };
        state.releases.push(release);
      } else if (method === 'uploadReleaseAsset') {
        const asset = { id: ++state.nextAsset, name: input.name, size: input.data.length,
          state: 'uploaded', digest: options.badDigest === true ? 'sha256:wrong' : digest };
        release.assets.push(asset);
        return { data: structuredClone(asset) };
      } else if (method === 'getRelease' && options.publishDuringUpload === true) {
        release.draft = false;
      } else if (method === 'deleteReleaseAsset') {
        for (const item of state.releases) {
          item.assets = item.assets.filter((asset) => asset.id !== input.asset_id);
        }
      } else if (method === 'updateReleaseAsset') {
        for (const item of state.releases) {
          const asset = item.assets.find((value) => value.id === input.asset_id);
          if (asset !== undefined) {
            asset.name = input.name;
          }
        }
      } else if (method === 'updateRelease') {
        Object.assign(release, input);
      }
      return { data: structuredClone(release) };
    };
  }
  const github = { rest: { repos, git: { getRef: async () => {
    if (options.missingTag === true) {
      throw new Error('Tag not found');
    }
    return { data: {} };
  } } }, paginate: async () => structuredClone(state.releases) };
  const load = (module) => module === 'node:fs' ? { readFileSync: (file) => file.endsWith('helper-release.json')
    ? JSON.stringify({ version: '0.1.0', prerelease: false, notes: 'Initial release.' }) : data } : require(module);
  state.run = () => execute(github, { repo: { owner: 'example', repo: 'fixture' }, sha: 'source-commit' },
    { notice: () => {} }, load, { env: { RUNNER_TEMP: '/tmp/fixture', RELEASE_TAG: options.tag || tag } });
  return state;
}

for (const releaseTag of ['untagged-test', tag]) {
  test('reuse matching draft: ' + releaseTag, async () => {
    const state = fixture([draft({ tag_name: releaseTag })]);
    await state.run();
    assert.equal(state.calls.some((call) => call.method === 'createRelease'), false);
    assert.equal(state.releases[0].draft, false);
    assert.equal(state.releases[0].tag_name, tag);
    assert.deepEqual(state.releases[0].assets.map((asset) => asset.name), [name]);
    assert.equal(state.releases[0].make_latest, 'false');
    const methods = state.calls.map((call) => call.method);
    assert.ok(methods.indexOf('uploadReleaseAsset') < methods.indexOf('deleteReleaseAsset'));
  });
}

test('create a draft when the version has no existing release', async () => {
  const state = fixture([]);
  await state.run();
  assert.equal(state.calls[0].method, 'createRelease');
  assert.equal(state.calls[0].input.draft, true);
  assert.deepEqual(state.releases[0].assets.map((asset) => asset.name), [name]);
});

for (const [label, releases] of [
  ['published version', [draft({ tag_name: tag, draft: false })]],
  ['ambiguous drafts', [draft(), draft({ id: 2, tag_name: tag })]],
]) {
  test('refuse ' + label + ' before modifying assets', async () => {
    const state = fixture(releases);
    await assert.rejects(state.run(), /published or multiple/);
    assert.equal(state.calls.length, 0);
  });
}

test('leave old assets intact when the uploaded digest is wrong', async () => {
  const state = fixture([draft()], { badDigest: true });
  await assert.rejects(state.run(), /does not match/);
  assert.equal(state.calls.some((call) => ['deleteReleaseAsset', 'updateRelease'].includes(call.method)), false);
  assert.equal(state.releases[0].draft, true);
});

test('stop replacement if the draft was published during upload', async () => {
  const state = fixture([draft()], { publishDuringUpload: true });
  await assert.rejects(state.run(), /published during upload/);
  assert.equal(state.calls.some((call) => ['deleteReleaseAsset', 'updateRelease'].includes(call.method)), false);
});

test('reuse an identical verified asset without uploading again', async () => {
  const state = fixture([draft({ assets: [{ id: 11, name, digest, size: data.length, state: 'uploaded' }] })]);
  await state.run();
  assert.equal(state.calls.some((call) => call.method === 'uploadReleaseAsset'), false);
  assert.equal(state.releases[0].assets.length, 1);
});

test('refuse mismatched metadata before touching GitHub', async () => {
  const state = fixture([draft()], { tag: 'mac-sign-in-v9.0.0' });
  await assert.rejects(state.run(), /metadata do not match/);
  assert.equal(state.calls.length, 0);
});

test('require an existing source tag before creating a release', async () => {
  const state = fixture([], { missingTag: true });
  await assert.rejects(state.run(), /Tag not found/);
  assert.equal(state.calls.length, 0);
});
