'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { CHUNK_SIZE, RELEASE_ENDPOINT, inspectInstaller, githubIdentity, publishInstaller, downloadPrevious, verifyPublishedInstaller, responseFailureDetails } = require('../scripts/publish-private-release.cjs');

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

function privateDownloadFetcher(bytes, version = '0.8.5') {
  return async (input, options) => {
    const url = new URL(input);
    if (url.hostname === 'token.actions.githubusercontent.com') return Response.json({ value: identity });
    assert.equal(url.searchParams.get('action'), 'previous');
    assert.equal(options.headers.Authorization, `Bearer ${identity}`);
    return new Response(bytes, { headers: { 'x-companion-version': version, 'x-companion-commit': commit } });
  };
}

test('post-publication verification consumes every private installer byte and compares full SHA512', async () => withInstaller(async (filename, bytes) => {
  let transmitted = 0;
  const fetcher = async (input, options) => {
    const response = await privateDownloadFetcher(bytes)(input, options);
    if (new URL(input).hostname === 'token.actions.githubusercontent.com') return response;
    return new Response(new ReadableStream({ pull(controller) {
      const end = Math.min(bytes.length, transmitted + 64 * 1024);
      controller.enqueue(bytes.subarray(transmitted, end));
      transmitted = end;
      if (transmitted === bytes.length) controller.close();
    } }), { headers: response.headers });
  };
  const result = await verifyPublishedInstaller(filename, '0.8.5', commit, { fetcher, env, candidateVersion: '0.8.5' });
  assert.equal(transmitted, bytes.length, 'same-version shortcut must not bypass the stream');
  assert.equal(result.size, bytes.length);
  assert.equal(result.sha512, createHash('sha512').update(bytes).digest('base64'));
}));

test('post-publication verification rejects same-size corrupted private downloads', async () => withInstaller(async (filename, bytes) => {
  const corrupted = Buffer.from(bytes);
  corrupted[corrupted.length - 1] ^= 1;
  await assert.rejects(() => verifyPublishedInstaller(filename, '0.8.5', commit, { fetcher: privateDownloadFetcher(corrupted), env }), /SHA512 verification/);
}, 32));

test('post-publication verification rejects truncated private downloads', async () => withInstaller(async (filename, bytes) => {
  await assert.rejects(() => verifyPublishedInstaller(filename, '0.8.5', commit, { fetcher: privateDownloadFetcher(bytes.subarray(0, bytes.length - 7)), env }), /incomplete/);
}, 32));

test('post-publication verification rejects the wrong published version', async () => withInstaller(async (filename, bytes) => {
  await assert.rejects(() => verifyPublishedInstaller(filename, '0.8.5', commit, { fetcher: privateDownloadFetcher(bytes, '0.8.6'), env }), /instead of 0\.8\.5/);
}, 32));

test('post-publication verification propagates a broken response stream and removes its temporary download', async () => withInstaller(async filename => {
  const before = (await fs.readdir(os.tmpdir())).filter(name => name.startsWith('virtuous-release-verification-')).sort();
  const fetcher = async input => new URL(input).hostname === 'token.actions.githubusercontent.com' ? Response.json({ value: identity }) : new Response(new ReadableStream({ start(controller) { controller.enqueue(Buffer.from('MZpartial')); controller.error(new Error('truncated response stream')); } }), { headers: { 'x-companion-version': '0.8.5' } });
  await assert.rejects(() => verifyPublishedInstaller(filename, '0.8.5', commit, { fetcher, env }), /truncated response stream/);
  const after = (await fs.readdir(os.tmpdir())).filter(name => name.startsWith('virtuous-release-verification-')).sort();
  assert.deepEqual(after, before, 'failed downloads must not leave files or a temporary directory behind');
}, 32));

test('private download failures expose only a bounded machine-readable server code', async () => {
  const fetcher = async input => new URL(input).hostname === 'token.actions.githubusercontent.com' ? Response.json({ value: identity }) : Response.json({ error: 'release_storage_unavailable', token: identity }, { status: 503 });
  await assert.rejects(() => downloadPrevious('never-created.exe', { fetcher, env, pause: async () => {} }), error => {
    assert.match(error.message, /HTTP 503; release_storage_unavailable/);
    assert.equal(error.message.includes(identity), false);
    return true;
  });
});

test('private publisher diagnostics omit raw HTML, credentials and oversized response bodies', async () => {
  for (const response of [
    new Response(`<html>Secret ${identity}</html>`, { status: 503, headers: { 'content-type': 'text/html' } }),
    Response.json({ error: identity }, { status: 503 }),
    Response.json({ error: 'release_storage_unavailable', extra: 's'.repeat(2048) }, { status: 503 }),
  ]) assert.equal(await responseFailureDetails(response), 'HTTP 503');
});

