'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { professionSkillObservations, syncProfessions } = require('../src/professions.cjs');
const { syncFile } = require('../src/bridge.cjs');
const { syncChangedFiles } = require('../src/file-sync.cjs');
const { serializeLua, parseSavedVariables } = require('../src/lua.cjs');
const { syncOutcome } = require('../renderer/sync-status.js');

const id = '123e4567-e89b-42d3-a456-426614174001';
const guid = 'Player-6941-0064F93B';
const character = { guid, name: 'Warriorcatz', realm: 'server:6941' };
const characters = [{ id, name: 'Warriorcatz Moonstalker', firstName: 'Warriorcatz' }];
const settings = { apiUrl: 'https://virtuous.dk', token: 'a'.repeat(43), installationId: '123e4567-e89b-42d3-a456-426614174000' };
const base = { protocol: 1, guild_id: '991209303082012702', env: 'live' };
const timestamp = value => Date.parse(value) / 1000;
const oldAt = timestamp('2026-12-02T18:00:00Z');
const freshAt = timestamp('2026-12-14T20:00:00Z');
const profession = (rank = 268, maxRank = 300) => ({ id: 186, name: 'Mining', rank, maxRank });
const nativeScan = () => ({ character, profession: profession(59, 150), scannedAt: oldAt,
  scanId: 'recipe:old', complete: true, recipes: [{ id: 2657, name: 'Smelt Copper' }] });
const peerScan = () => ({ character, profession: profession(), scannedAt: freshAt, scanId: 'positive:fresh',
  complete: false, positiveOnly: true, catalogueVersion: 'peer-positive:current', recipes: [{ id: 3307, name: 'Smelt Iron' }] });
const addon = () => ({ professionScans: { [guid]: { 186: nativeScan() } }, professionPeerScans: { [guid]: { 186: peerScan() } },
  professionProfiles: { [guid]: { character, professions: [{ ...profession(299), observedAt: undefined, observationId: undefined }] } } });
const reply = value => ({ ok: true, status: 200, json: async () => ({ ...base, ...value }) });
const directoryReply = () => reply({ professionDirectory: [], hasMore: false, nextOffset: null });
function acknowledge(body) {
  return reply({ acks: (body.snapshots || []).map(scan => ({ characterId: scan.characterId, professionId: scan.profession.id, scanId: scan.scanId, status: 'accepted' })),
    skillAcks: (body.skillObservations || []).map(observation => ({ characterId: observation.characterId, professionId: observation.profession.id,
      observationId: observation.observationId, status: 'accepted' })) });
}
async function fixture(t, value) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'virtuous-profession-skills-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, '_forever_', 'WTF', 'Account', 'TEST', 'SavedVariables', 'VirtuousCompanion.lua');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `VirtuousAddonDB = ${serializeLua(value)}\n`);
  return file;
}

test('new native skill metadata supersedes old recipe ranks without promoting peer recipe knowledge', () => {
  const value = addon(), before = JSON.stringify(value);
  const result = professionSkillObservations(value, characters);
  assert.equal(result.skipped, 0);
  assert.equal(result.skillObservations.length, 1);
  assert.deepEqual(result.skillObservations[0], { characterId: id, character, profession: profession(),
    observedAt: '2026-12-14T20:00:00.000Z', observationId: 'positive:fresh' });
  assert.equal(JSON.stringify(value), before, 'Extraction never rewrites the saved old recipe scan');
  assert.equal(value.professionScans[guid][186].profession.rank, 59);
  assert.equal(value.professionScans[guid][186].scannedAt, oldAt);
  assert.equal('recipes' in result.skillObservations[0], false);
  assert.equal('complete' in result.skillObservations[0], false);
  assert.equal('catalogueVersion' in result.skillObservations[0], false);
});

test('timestamped native profiles and explicit unlearn observations win while undated and shared data are ignored', () => {
  const value = addon();
  const observed = { ...profession(0, 0), removed: true, observedAt: freshAt + 1, observationId: 'skill:unlearned' };
  value.professionProfiles[guid].professions = [observed];
  value.professionSharedScans = { [guid]: { 186: { ...peerScan(), scannedAt: freshAt + 20, profession: profession(300) } } };
  assert.equal(professionSkillObservations(value, characters).skillObservations[0].profession.rank, 0);
  value.professionProfiles[guid].professions = [profession(300)];
  delete value.professionPeerScans;
  delete value.professionScans;
  assert.deepEqual(professionSkillObservations(value, characters), { skillObservations: [], skipped: 0 });
  value.professionPeerScans = { 'FOREIGN-GUID': { 186: peerScan() } };
  assert.deepEqual(professionSkillObservations(value, characters).skillObservations, [], 'A copied foreign GUID container is not a self observation');
});

test('skills use only one authenticated owned UUID and never accept copied IDs or guessed observation dates', () => {
  const value = addon();
  value.professionPeerScans[guid][186].characterId = '123e4567-e89b-42d3-a456-426614174999';
  assert.equal(professionSkillObservations(value, characters).skillObservations[0].characterId, id);
  const unlinked = professionSkillObservations(value, []);
  assert.equal(unlinked.skillObservations.length, 0);
  assert.ok(unlinked.skipped > 0);
  const ambiguous = professionSkillObservations(value, [...characters, { ...characters[0], id: '123e4567-e89b-42d3-a456-426614174002' }]);
  assert.equal(ambiguous.skillObservations.length, 0);
  assert.ok(ambiguous.skipped > 0);
  value.professionPeerScans[guid][186].scannedAt = timestamp('2099-01-01T00:00:00Z');
  delete value.professionScans;
  assert.equal(professionSkillObservations(value, characters).skillObservations.length, 0);
});

test('skill uploads succeed before failing recipe coverage and remain independently deduplicated', async t => {
  const value = addon(), file = await fixture(t, value), calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (options.method !== 'POST') return directoryReply();
    const body = JSON.parse(options.body); calls.push(body);
    assert.equal(options.headers.authorization, `Bearer ${settings.token}`);
    assert.equal(options.headers['x-virtuous-installation-id'], settings.installationId);
    if (body.skillObservations) return acknowledge(body);
    return { ok: false, status: 409 };
  });
  const pass = () => syncProfessions({ file, addon: value, inbound: { characters }, settings });
  const result = await pass();
  assert.equal(calls[0].skillObservations[0].profession.rank, 268);
  assert.equal('snapshots' in calls[0], false);
  assert.equal(calls[1].snapshots[0].profession.rank, 59);
  assert.equal(calls[1].snapshots[0].scannedAt, '2026-12-02T18:00:00.000Z');
  assert.deepEqual(calls[1].snapshots[0].recipes, nativeScan().recipes);
  assert.equal(result.status.skills.state, 'synced');
  assert.equal(result.status.skills.uploaded, 1);
  assert.equal(result.status.recipes.state, 'failed');
  assert.equal(result.retryRequired, true);
  assert.equal(syncOutcome([result], new Date().toISOString()).error, true);
  await pass();
  assert.equal(calls.filter(body => body.skillObservations).length, 1, 'A recipe failure does not invalidate a successful independent skill acknowledgement');
  value.professionPeerScans[guid][186] = { ...peerScan(), profession: profession(269), scannedAt: freshAt + 1, scanId: 'positive:next' };
  await pass();
  assert.equal(calls.filter(body => body.skillObservations).length, 2);
  assert.deepEqual(value.professionScans[guid][186], nativeScan(), 'Skill retries never modify saved recipe knowledge or its date');
});

test('skill failure does not block recipes, and its visible warning survives the bridge', async t => {
  const value = addon(), file = await fixture(t, value), saved = await fs.readFile(file, 'utf8');
  let recipePosts = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (new URL(url).pathname.endsWith('/companion-roster')) return reply({ discordRoster: [] });
    if (new URL(url).origin === 'https://virtuous.dk') return reply({ tickets: [], acknowledgedEventIds: [], characters, discordRoster: [] });
    if (options.method !== 'POST') return directoryReply();
    const body = JSON.parse(options.body);
    if (body.skillObservations) return { ok: false, status: 503 };
    recipePosts++; return acknowledge(body);
  });
  const result = await syncFile(file, settings);
  assert.equal(recipePosts, 1);
  assert.equal(result.professionSync.skills.state, 'failed');
  assert.equal(result.professionSync.recipes.state, 'synced');
  assert.equal(result.retryRequired, true);
  assert.match(result.notices.join(' '), /skill upload failed \(503\).*retry/i);
  assert.equal(syncOutcome([result], new Date().toISOString(), true).state, 'Sync incomplete');
  assert.equal(await fs.readFile(file, 'utf8'), saved);
  const generated = parseSavedVariables((await fs.readFile(result.dataFile, 'utf8')).split('\n').slice(1).join('\n')).VirtuousDesktopInbox;
  assert.deepEqual(generated.notices, result.notices);
});

test('a saved skill remains eligible after an ownership link appears without another WoW save', async t => {
  const value = addon(), file = await fixture(t, value), observedFiles = new Map();
  let owned = false, uploads = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (new URL(url).pathname.endsWith('/companion-roster')) return reply({ discordRoster: [] });
    if (new URL(url).origin === 'https://virtuous.dk') return reply({ tickets: [], acknowledgedEventIds: [], characters: owned ? characters : [], discordRoster: [] });
    if (options.method !== 'POST') return directoryReply();
    const body = JSON.parse(options.body); if (body.skillObservations) uploads++;
    return acknowledge(body);
  });
  const pass = () => syncChangedFiles([file], settings, { automatic: true, observedFiles, fileFingerprint: async () => 'unchanged', syncFile });
  assert.equal((await pass())[0].retryRequired, true);
  assert.equal(observedFiles.has(file), false);
  owned = true;
  assert.equal((await pass())[0].retryRequired, false);
  assert.equal(uploads, 1);
  assert.deepEqual(await pass(), []);
});

test('skill-only requests stay within eight observations and reject acknowledgements for another observation', async t => {
  const value = { professionProfiles: { [guid]: { character, professions: Array.from({ length: 17 }, (_, index) => ({
    ...profession(), id: index + 1, observedAt: freshAt, observationId: `skill:${index + 1}`,
  })) } } };
  const file = await fixture(t, value), batches = [];
  let valid = false;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (options.method !== 'POST') return directoryReply();
    const body = JSON.parse(options.body); batches.push(body.skillObservations);
    assert.ok(body.skillObservations.length <= 8);
    assert.equal('snapshots' in body, false);
    if (valid) return acknowledge(body);
    return reply({ skillAcks: body.skillObservations.map(observation => ({ characterId: observation.characterId,
      professionId: observation.profession.id, observationId: 'wrong-observation', status: 'accepted' })) });
  });
  const pass = () => syncProfessions({ file, addon: value, inbound: { characters }, settings });
  assert.equal((await pass()).retryRequired, true);
  valid = true;
  const result = await pass();
  assert.equal(result.retryRequired, false);
  assert.equal(result.status.skills.uploaded, 17);
  assert.deepEqual(batches.map(batch => batch.length), [8, 8, 8, 1]);
  await pass();
  assert.equal(batches.length, 4, 'Only validated skill acknowledgements consume a fingerprint');
});
