'use strict';

// GitHub-hosted CI exchanges its short-lived identity for private release access.
// No GitHub, Supabase, or publisher credentials are embedded in the desktop app.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const RELEASE_ENDPOINT = 'https://virtuous.dk/api/companion/releases';
const CHUNK_SIZE = 8 * 1024 * 1024;
const FILENAME = 'Virtuous-Companion-Setup.exe';
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function responseFailureDetails(response) {
  let code = '';
  if (response.body && /^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') || '')) {
    const reader = response.body.getReader();
    const parts = [];
    let size = 0;
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        size += next.value.byteLength;
        if (size > 1024) { await reader.cancel(); return `HTTP ${response.status}`; }
        parts.push(next.value);
      }
      const value = JSON.parse(Buffer.concat(parts, size).toString('utf8'))?.error;
      if (typeof value === 'string' && /^[a-z_]{1,80}$/.test(value)) code = value;
    } catch { /* Never include untrusted response text or a parsing exception. */ }
    finally { reader.releaseLock(); }
  } else await response.body?.cancel();
  return `HTTP ${response.status}${code ? `; ${code}` : ''}`;
}

async function readPart(handle, position, length) {
  const buffer = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await handle.read(buffer, offset, length - offset, position + offset);
    if (!bytesRead) throw new Error('Installer changed while reading.');
    offset += bytesRead;
  }
  return buffer;
}

async function inspectInstaller(filename, version, commit) {
  if (!/^\d+\.\d+\.[1-9]\d*$/.test(version) || !/^[a-f0-9]{40}$/.test(commit)) throw new Error('Invalid release identity.');
  const handle = await fsp.open(filename, 'r');
  try {
    const { size } = await handle.stat();
    if (size < 2 || size > 64 * CHUNK_SIZE) throw new Error('Installer size is outside the supported range.');
    const chunks = [];
    const fullHash = createHash('sha512');
    for (let position = 0; position < size; position += CHUNK_SIZE) {
      const part = await readPart(handle, position, Math.min(CHUNK_SIZE, size - position));
      if (!position && part.toString('ascii', 0, 2) !== 'MZ') throw new Error('Installer is not a Windows executable.');
      fullHash.update(part);
      chunks.push({ size: part.length, sha256: createHash('sha256').update(part).digest('hex') });
    }
    return { version, filename: FILENAME, size, sha512: fullHash.digest('base64'), commit, chunks };
  } finally { await handle.close(); }
}

async function githubIdentity({ fetcher = fetch, env = process.env } = {}) {
  if (env.GITHUB_ACTIONS !== 'true' || !env.ACTIONS_ID_TOKEN_REQUEST_URL || !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) throw new Error('Private publishing requires GitHub Actions with id-token: write.');
  const url = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  url.searchParams.set('audience', RELEASE_ENDPOINT);
  const response = await fetcher(url, {
    headers: { Authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` }, signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`GitHub identity request failed (${await responseFailureDetails(response)}).`);
  const result = await response.json();
  if (typeof result.value !== 'string' || result.value.length < 100) throw new Error('GitHub returned an invalid workflow identity.');
  return result.value;
}

async function releaseRequest(query, options = {}, dependencies = {}) {
  const fetcher = dependencies.fetcher || fetch;
  for (let attempt = 0; attempt < 3; attempt++) {
    const token = await githubIdentity({ ...dependencies, fetcher });
    const url = new URL(RELEASE_ENDPOINT);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value));
    const response = await fetcher(url, { ...options, headers: { ...options.headers, Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(120_000) });
    if ((response.status === 429 || response.status >= 500) && attempt < 2) {
      await response.body?.cancel();
      await (dependencies.pause || pause)(1000 * (attempt + 1));
      continue;
    }
    return response;
  }
}

async function publishInstaller(filename, version, commit, dependencies = {}) {
  const manifest = await inspectInstaller(filename, version, commit);
  const handle = await fsp.open(filename, 'r');
  try {
    let position = 0;
    for (let index = 0; index < manifest.chunks.length; index++) {
      const chunk = manifest.chunks[index];
      const body = await readPart(handle, position, chunk.size);
      if (createHash('sha256').update(body).digest('hex') !== chunk.sha256) throw new Error('Installer changed before upload.');
      const response = await releaseRequest({ action: 'chunk', version, index, sha256: chunk.sha256 }, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body }, dependencies);
      if (!response.ok) throw new Error(`Private release chunk upload failed (${await responseFailureDetails(response)}). Publish the website before rerunning this workflow.`);
      await response.body?.cancel();
      position += chunk.size;
    }
  } finally { await handle.close(); }
  const response = await releaseRequest({ action: 'publish' }, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(manifest) }, dependencies);
  if (!response.ok) throw new Error(`Private release publication failed (${await responseFailureDetails(response)}).`);
  const result = await response.json();
  if (result.ok !== true || result.version !== version) throw new Error('Private release publication was not confirmed.');
  console.log(`Published authenticated Windows release ${version}.`);
}

async function downloadPrevious(filename, dependencies = {}) {
  const response = await releaseRequest({ action: 'previous' }, {}, dependencies);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Previous private installer could not be downloaded (${await responseFailureDetails(response)}).`);
  const version = response.headers.get('x-companion-version');
  if (!/^\d+\.\d+\.\d+$/.test(version || '') || !response.body) throw new Error('Previous installer response is invalid.');
  if (version === dependencies.candidateVersion && dependencies.candidateCommit && response.headers.get('x-companion-commit') !== dependencies.candidateCommit) {
    await response.body.cancel();
    throw new Error('This immutable version belongs to a different commit.');
  }
  if (dependencies.candidateVersion && compareVersions(version, dependencies.candidateVersion) >= 0) {
    await response.body.cancel();
    return version;
  }
  await fsp.mkdir(path.dirname(filename), { recursive: true });
  await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(filename, { mode: 0o600 }));
  return version;
}

async function verifyPublishedInstaller(filename, version, commit, dependencies = {}) {
  const expected = await inspectInstaller(filename, version, commit);
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'virtuous-release-verification-'));
  const downloadedFilename = path.join(directory, FILENAME);
  try {
    // Always consume the complete response, including a same-version release.
    // The upgrade-smoke shortcut must not skip this production stream check.
    const downloadedVersion = await downloadPrevious(downloadedFilename, { ...dependencies, candidateVersion: undefined, candidateCommit: undefined });
    if (downloadedVersion !== version) throw new Error(`Private download returned ${downloadedVersion || 'no release'} instead of ${version}.`);
    const actual = await inspectInstaller(downloadedFilename, version, commit);
    if (actual.size !== expected.size) throw new Error(`Private installer download is incomplete: expected ${expected.size} bytes, received ${actual.size}.`);
    if (actual.sha512 !== expected.sha512) throw new Error('Private installer download failed SHA512 verification.');
    console.log(`Verified complete authenticated installer download for ${version} (${actual.size} bytes, SHA512 matches).`);
    return { version, size: actual.size, sha512: actual.sha512 };
  } finally {
    try { await fsp.unlink(downloadedFilename); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    await fsp.rmdir(directory);
  }
}

function compareVersions(left, right) {
  const a = left.split('.').map(Number), b = right.split('.').map(Number);
  for (let index = 0; index < 3; index++) if (a[index] !== b[index]) return a[index] > b[index] ? 1 : -1;
  return 0;
}

if (require.main === module) {
  (async () => {
    const [action = 'publish', filename] = process.argv.slice(2);
    if (action === 'publish') {
      const version = require('../package.json').version;
      if (version !== `0.8.${process.env.GITHUB_RUN_NUMBER}`) throw new Error('Release version does not match this workflow run.');
      const installer = filename || path.resolve(__dirname, '../release', FILENAME);
      await publishInstaller(installer, version, process.env.GITHUB_SHA);
      await verifyPublishedInstaller(installer, version, process.env.GITHUB_SHA);
    } else if (action === 'previous' && filename) {
      const candidateVersion = require('../package.json').version;
      const version = await downloadPrevious(filename, { candidateVersion, candidateCommit: process.env.GITHUB_SHA });
      const available = Boolean(version) && compareVersions(version, candidateVersion) < 0;
      if (process.env.GITHUB_OUTPUT) await fsp.appendFile(process.env.GITHUB_OUTPUT, `available=${available}\nversion=${version || ''}\nalready_published=${version === candidateVersion}\n`);
      console.log(available ? `Previous private release ${version} is ready for upgrade verification.` : version ? `Private release ${version} already exists; no older installation is needed for this run.` : 'No previous private release: skipping the first-release upgrade check.');
    } else throw new Error('Use publish [installer] or previous <destination>.');
  })().catch(error => { console.error(error.message); process.exitCode = 1; });
}

module.exports = { RELEASE_ENDPOINT, CHUNK_SIZE, inspectInstaller, githubIdentity, publishInstaller, downloadPrevious, verifyPublishedInstaller, compareVersions, responseFailureDetails };

