'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { CHUNK_SIZE, RELEASE_ENDPOINT, inspectInstaller, githubIdentity, publishInstaller, downloadPrevious } = require('../scripts/publish-private-release.cjs');

const identity = 'short-lived-workflow-identity.'.repeat(6);
const env = { GITHUB_ACTIONS: 'true', ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.githubusercontent.com/request?api-version=2', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'runner-identity-request-token' };
const commit = 'a'.repeat(40);

async function withInstaller(callback, size = CHUNK_SIZE + 7) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'virtuous-private-release-'));
  const filename = path.join(directory, 'installer.exe');
  const bytes = Buffer.alloc(size, 17);
  bytes.write('MZ');
  await fs.writeFile(filename, bytes);
  try { await callback(filename, bytes); } finally { await fs.rm(directory, { recursive: true, force: true }); }
}

test('private publisher computes complete SHA512 and bounded SHA256 chunks', async () => withInstaller(async (filename, bytes) => {
  const manifest = await inspectInstaller(filename, '0.8.5', commit);
  assert.equal(manifest.size, bytes.length);
  assert.equal(manifest.sha512, createHash('sha512').update(bytes).digest('base64'));
  assert.deepEqual(manifest.chunks.map(chunk => chunk.size), [CHUNK_SIZE, 7]);
  assert.equal(manifest.chunks[1].sha256, createHash('sha256').update(bytes.subarray(CHUNK_SIZE)).digest('hex'));
}));

test('private publishing sends authenticated chunks before publishing their manifest', async () => withInstaller(async (filename, bytes) => {
  const actions = [];
  const uploaded = [];
  const fetcher = async (input, options) => {
    const url = new URL(input);
    if (url.hostname === 'token.actions.githubusercontent.com') {
      assert.equal(url.searchParams.get('audience'), RELEASE_ENDPOINT);
      assert.equal(options.headers.Authorization, `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}`);
      return Response.json({ value: identity });
    }
    assert.equal(`${url.origin}${url.pathname}`, RELEASE_ENDPOINT);
    assert.equal(options.headers.Authorization, `Bearer ${identity}`);
    actions.push(url.searchParams.get('action'));
    if (actions.at(-1) === 'chunk') {
      uploaded.push(options.body);
      assert.equal(url.searchParams.get('index'), String(uploaded.length - 1));
      assert.equal(url.searchParams.get('sha256'), createHash('sha256').update(options.body).digest('hex'));
      return Response.json({ ok: true });
    }
    const manifest = JSON.parse(options.body);
    assert.equal(manifest.version, '0.8.5');
    assert.equal(manifest.commit, commit);
    assert.equal(manifest.sha512, createHash('sha512').update(Buffer.concat(uploaded)).digest('base64'));
    return Response.json({ ok: true, version: manifest.version });
  };
  await publishInstaller(filename, '0.8.5', commit, { fetcher, env });
  assert.deepEqual(actions, ['chunk', 'chunk', 'publish']);
  assert.deepEqual(Buffer.concat(uploaded), bytes);
}));

test('unauthorized upload never publishes a release or retries the rejected identity', async () => withInstaller(async filename => {
  let uploadCount = 0;
  const fetcher = async input => {
    if (new URL(input).hostname === 'token.actions.githubusercontent.com') return Response.json({ value: identity });
    uploadCount++;
    return new Response('', { status: 403 });
  };
  await assert.rejects(() => publishInstaller(filename, '0.8.5', commit, { fetcher, env }), /HTTP 403/);
  assert.equal(uploadCount, 1);
}, 16));

test('publisher rejects missing CI permission and non-installer files', async () => {
  await assert.rejects(() => githubIdentity({ env: {} }), /id-token: write/);
  await withInstaller(async filename => {
    await fs.writeFile(filename, 'not executable');
    await assert.rejects(() => inspectInstaller(filename, '0.8.5', commit), /Windows executable/);
  }, 16);
});

test('first private release handles an absent previous installer without creating a file', async () => {
  const fetcher = async input => new URL(input).hostname === 'token.actions.githubusercontent.com' ? Response.json({ value: identity }) : new Response('', { status: 404 });
  assert.equal(await downloadPrevious('never-created.exe', { fetcher, env }), null);
});

test('reruns and older queued builds do not attempt an impossible same-version or downgrade smoke test', async () => {
  for (const currentVersion of ['0.8.5', '0.8.10']) {
    const fetcher = async input => new URL(input).hostname === 'token.actions.githubusercontent.com' ? Response.json({ value: identity }) : new Response('private-installer', { headers: { 'x-companion-version': currentVersion, 'x-companion-commit': commit } });
    assert.equal(await downloadPrevious('never-created.exe', { fetcher, env, candidateVersion: '0.8.5', candidateCommit: commit }), currentVersion);
  }
});

test('a published version from another commit is never silently reused', async () => {
  const fetcher = async input => new URL(input).hostname === 'token.actions.githubusercontent.com' ? Response.json({ value: identity }) : new Response('private-installer', { headers: { 'x-companion-version': '0.8.5', 'x-companion-commit': 'b'.repeat(40) } });
  await assert.rejects(() => downloadPrevious('never-created.exe', { fetcher, env, candidateVersion: '0.8.5', candidateCommit: commit }), /different commit/);
});

