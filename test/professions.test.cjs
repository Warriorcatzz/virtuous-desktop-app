'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { professionSnapshots, professionDirectory, professionCatalogue, syncProfessions } = require('../src/professions.cjs');
const { syncFile } = require('../src/bridge.cjs');
const { syncChangedFiles } = require('../src/file-sync.cjs');
const { serializeLua, parseSavedVariables } = require('../src/lua.cjs');

const characterId = '123e4567-e89b-42d3-a456-426614174001';
const otherId = '123e4567-e89b-42d3-a456-426614174002';
const settings = { apiUrl: 'https://virtuous.dk', token: 'a'.repeat(43), installationId: '123e4567-e89b-42d3-a456-426614174000' };
const characters = [{ id: characterId, name: 'Morality Finvarra', wowName: 'Morality' }];
const base = { protocol: 1, guild_id: '991209303082012702', env: 'live' };
const catalogue = { version: 'client-16001-v1', build: '16001', sourceUrl: 'https://example.com/client-records.json', recipeCount: 1234,
  coverage: 'client-records', updatedAt: '2026-12-01T10:00:00.000Z' };
const recipe = id => ({ id, name: `Recipe ${id}`, itemId: id + 100, itemName: `Item ${id}`, profession: { id: 164, name: 'Blacksmithing' },
  crafters: [{ characterName: 'Morality Finvarra', discordName: 'Warriorcatz', realm: 'Moonstalker', rank: 100, maxRank: 150, scannedAt: '2026-12-01T10:00:00.000Z' }] });
const scan = (id = 164) => ({ scanId: `prof:Player-6941-0064F93B:${id}:abc`, scannedAt: Date.parse('2026-12-01T10:00:00Z') / 1000, complete: true,
  character: { guid: 'Player-6941-0064F93B', name: 'Morality', realm: 'Moonstalker' },
  profession: { id, name: 'Blacksmithing', rank: 100, maxRank: 150 }, recipes: [{ id: 100, name: 'Copper Sword', itemId: 200, itemName: 'Copper Sword' }] });
const reply = value => ({ ok: true, status: 200, json: async () => ({ ...base, ...value }) });
const directoryReply = entries => reply({ professionDirectory: entries, hasMore: false, nextOffset: null });
function acknowledge(options) {
  const body = JSON.parse(options.body);
  return reply({ acks: (body.snapshots || []).map(s => ({ characterId: s.characterId, professionId: s.profession.id, scanId: s.scanId, status: 'accepted' })),
    skillAcks: (body.skillObservations || []).map(s => ({ characterId: s.characterId, professionId: s.profession.id, observationId: s.observationId, status: 'accepted' })) });
}
async function fixture(t, addon) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'virtuous-professions-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, '_forever_', 'WTF', 'Account', 'TEST', 'SavedVariables', 'VirtuousCompanion.lua');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `VirtuousAddonDB = ${serializeLua(addon)}\n`);
  return file;
}
async function inbox(result) {
  return parseSavedVariables((await fs.readFile(result.dataFile, 'utf8')).split('\n').slice(1).join('\n')).VirtuousDesktopInbox;
}

test('profession uploads resolve only a unique exact owned alias without trusting copied IDs', () => {
  const first = scan(), ambiguous = { ...scan(171), characterId, character: { ...scan().character, name: 'Shared' } };
  first.character.name = '  MORALITY   FINVARRA ';
  first.characterId = otherId;
  const result = professionSnapshots({ one: { 164: first, 171: ambiguous } }, [...characters,
    { id: characterId, name: 'Shared One', wowName: 'Shared' }, { id: otherId, name: 'Shared Two', wowName: 'shared' }]);
  assert.equal(result.snapshots.length, 1);
  assert.equal(result.snapshots[0].characterId, characterId);
  assert.equal(result.snapshots[0].scannedAt, '2026-12-01T10:00:00.000Z');
  assert.equal(result.skipped, 1);
  assert.deepEqual(professionSnapshots({ one: { 164: scan() } }, []).snapshots, []);
});

test('unversioned partial, malformed and oversized recipe snapshots remain local; unlearning transports an empty complete snapshot', () => {
  const partial = { ...scan(1), complete: false };
  const duplicate = { ...scan(2), recipes: [scan().recipes[0], scan().recipes[0]] };
  const tooMany = { ...scan(3), recipes: Array.from({ length: 2001 }, (_, id) => ({ id: id + 1, name: 'Recipe' })) };
  const unlearned = { ...scan(4), removed: true, profession: { id: 4, name: 'Alchemy', rank: 0, maxRank: 0 }, recipes: {} };
  const result = professionSnapshots({ guid: { partial, duplicate, tooMany, unlearned } }, characters);
  assert.equal(result.skipped, 3);
  assert.equal(result.snapshots.length, 1);
  assert.deepEqual(result.snapshots[0].recipes, []);
  assert.equal(result.snapshots[0].profession.rank, 0);
  assert.equal('removed' in result.snapshots[0], false);
});

test('catalogue coverage survives the real bridge without becoming a complete scan; unknown versions retry without losing saved data', async t => {
  const partial = { ...scan(202), complete: false, catalogueVersion: catalogue.version,
    profession: { id: 202, name: 'Engineering', rank: 40, maxRank: 75 },
    recipes: [{ id: 3918, name: 'Rough Blasting Powder', itemId: 4357 }, { id: 3919, name: 'Rough Dynamite', itemId: 4358 }],
    checkedRecipeIds: [3918, 3919, 3920, 1230656] };
  const old = [recipe(77)];
  const file = await fixture(t, { outbox: [{ id: 'ticket-action', type: 'ticket.reply' }], professionDirectory: old,
    professionScans: { 'Player-6941-0064F93B': { 202: partial } } });
  const saved = await fs.readFile(file, 'utf8');
  let unknownVersion = true;
  const uploads = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (new URL(url).pathname.endsWith('/companion-roster')) return reply({ discordRoster: [] });
    if (new URL(url).origin === 'https://virtuous.dk') return reply({ tickets: [], acknowledgedEventIds: ['ticket-action'], characters, discordRoster: [] });
    if (options.method === 'POST') {
      if (JSON.parse(options.body).skillObservations) return acknowledge(options);
      uploads.push(JSON.parse(options.body));
      return unknownVersion ? { ok: false, status: 409 } : acknowledge(options);
    }
    return reply({ professionDirectory: [recipe(1)], catalogue, hasMore: false, nextOffset: null });
  });
  let result = await syncFile(file, settings), imported = await inbox(result);
  assert.equal(result.retryRequired, true);
  assert.deepEqual(imported.acknowledgedEventIds, ['ticket-action']);
  assert.deepEqual(imported.professionDirectory, old);
  assert.equal(await fs.readFile(file, 'utf8'), saved, 'A server rejection must preserve the local snapshot for retry');
  unknownVersion = false;
  result = await syncFile(file, settings);
  assert.equal(result.retryRequired, false);
  const sent = uploads[1].snapshots[0];
  assert.equal(sent.complete, false);
  assert.equal(sent.catalogueVersion, catalogue.version);
  assert.equal(sent.characterId, characterId);
  assert.deepEqual(sent.recipes, partial.recipes);
  assert.equal('checkedRecipeIds' in sent, false);
  assert.equal(sent.scannedAt, '2026-12-01T10:00:00.000Z');
  assert.equal((await inbox(result)).professionDirectory[0].id, 1);
  await syncFile(file, settings);
  assert.equal(uploads.length, 2, 'Only an acknowledged identical coverage snapshot is deduplicated');
});

test('missing flags and invalid coverage versions never upload while normal actions continue', async t => {
  let posts = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (new URL(url).pathname.endsWith('/companion-roster')) return reply({ discordRoster: [] });
    if (new URL(url).origin === 'https://virtuous.dk') return reply({ tickets: [], acknowledgedEventIds: ['ticket-action'], characters, discordRoster: [] });
    if (options.method === 'POST') { posts++; throw new Error('Invalid coverage must stay local'); }
    return directoryReply([]);
  });
  const invalid = [
    { complete: undefined, catalogueVersion: catalogue.version },
    { complete: 'false', catalogueVersion: catalogue.version },
    { complete: false }, { complete: false, catalogueVersion: '' },
    { complete: false, catalogueVersion: 'invalid version' }, { complete: false, catalogueVersion: 'x'.repeat(101) },
    { complete: false, catalogueVersion: `${catalogue.version}\n` }, { complete: false, catalogueVersion: null },
    { complete: true, catalogueVersion: catalogue.version },
    { complete: false, catalogueVersion: catalogue.version, profession: { id: 164, name: 'Blacksmithing', rank: 0, maxRank: 0 }, recipes: [] },
  ];
  for (const fields of invalid) {
    const snapshot = { ...scan(), ...fields };
    assert.equal(professionSnapshots({ guid: { 164: snapshot } }, characters).snapshots.length, 0);
    const file = await fixture(t, { outbox: [{ id: 'ticket-action' }], professionScans: { guid: { 164: snapshot } } });
    const result = await syncFile(file, settings);
    assert.equal(result.retryRequired, true);
    assert.deepEqual((await inbox(result)).acknowledgedEventIds, ['ticket-action']);
  }
  assert.equal(posts, 0);
  const emptyCoverage = professionSnapshots({ guid: { 164: { ...scan(), complete: false, catalogueVersion: catalogue.version, recipes: {} } } }, characters);
  assert.equal(emptyCoverage.snapshots[0].complete, false);
  assert.deepEqual(emptyCoverage.snapshots[0].recipes, [], 'An explicit checked catalogue may legitimately find no known recipes');
});

test('upload acknowledgement fingerprints distinguish native scans from each catalogue coverage version', async t => {
  const file = await fixture(t, {}), partial = { ...scan(), complete: false, catalogueVersion: catalogue.version };
  const addon = { professionScans: { guid: { 164: partial } } };
  const uploads = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (options.method !== 'POST') return directoryReply([]);
    uploads.push(JSON.parse(options.body).snapshots[0]);
    return acknowledge(options);
  });
  const sync = () => syncProfessions({ file, addon, inbound: { characters }, settings });
  await sync();
  await sync();
  assert.equal(uploads.length, 1);
  partial.catalogueVersion = 'client-16001-v2';
  await sync();
  assert.equal(uploads.length, 2, 'A changed coverage version must be sent even if the scanner accidentally reused its scan ID');
  partial.complete = true;
  delete partial.catalogueVersion;
  await sync();
  assert.equal(uploads.length, 3, 'A native scan must not inherit an acknowledgement for catalogue coverage');
  assert.equal(uploads[2].complete, true);
  assert.equal('catalogueVersion' in uploads[2], false);
});

test('complete directory pages are fetched and whitelisted; acknowledged unchanged scans avoid repeat uploads', async t => {
  const file = await fixture(t, {}), addon = { professionScans: { guid: { 164: scan() } } };
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const parsed = new URL(url); calls.push({ url: String(url), options });
    assert.equal(options.headers.authorization, `Bearer ${settings.token}`);
    assert.equal(options.headers['x-virtuous-installation-id'], settings.installationId);
    if (options.method === 'POST') return acknowledge(options);
    const offset = Number(parsed.searchParams.get('offset'));
    assert.equal(parsed.searchParams.get('limit'), '500');
    return reply({ professionDirectory: [{ ...recipe(offset + 1), privateData: 'excluded', crafters: [{ ...recipe(1).crafters[0], discordId: 'never-export' }] }],
      hasMore: offset === 0, nextOffset: offset === 0 ? 1 : null });
  });
  let result = await syncProfessions({ file, addon, inbound: { characters }, settings });
  assert.equal(result.professionDirectory.length, 2);
  assert.equal(result.notices.length, 0);
  assert.equal('privateData' in result.professionDirectory[0], false);
  assert.equal('discordId' in result.professionDirectory[0].crafters[0], false);
  result = await syncProfessions({ file, addon, inbound: { characters }, settings });
  assert.equal(calls.filter(c => c.options.method === 'POST').length, 1);
  addon.professionScans.guid[164] = { ...scan(), scanId: `${scan().scanId}:new` };
  await syncProfessions({ file, addon, inbound: { characters }, settings });
  assert.equal(calls.filter(c => c.options.method === 'POST').length, 2);
});

test('uploads batch complete snapshots within eight-scan and 512 KiB limits without truncating recipes', async t => {
  const file = await fixture(t, {}), scans = {};
  for (let id = 1; id <= 9; id++) scans[id] = scan(id);
  scans[10] = { ...scan(10), recipes: Array.from({ length: 2000 }, (_, index) => ({ id: index + 1, name: 'x'.repeat(160), itemName: 'y'.repeat(160) })) };
  const batches = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (options.method !== 'POST') return directoryReply([]);
    assert.ok(Buffer.byteLength(options.body, 'utf8') <= 512 * 1024);
    const payload = JSON.parse(options.body); batches.push(payload.snapshots);
    assert.ok(payload.snapshots.length <= 8);
    return acknowledge(options);
  });
  const result = await syncProfessions({ file, addon: { professionScans: { guid: scans } }, inbound: { characters }, settings });
  assert.deepEqual(batches.map(batch => batch.length), [8, 1]);
  assert.equal(batches.flat().length, 9);
  assert.match(result.notices.join(' '), /exceeds the upload limit/);
});

test('missing endpoints and invalid professions never block normal action acknowledgements or erase previous directory', async t => {
  const old = [recipe(77)];
  const file = await fixture(t, { outbox: [{ id: 'ticket-action', type: 'ticket.reply' }], professionDirectory: old,
    professionScans: { guid: { 164: { ...scan(), complete: false } } } });
  let status = 404, calls = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (new URL(url).pathname.endsWith('/companion-roster')) return reply({ discordRoster: [] });
    if (new URL(url).origin === 'https://virtuous.dk') return reply({ tickets: [{ id: 'ticket-1' }], acknowledgedEventIds: ['ticket-action'], characters, discordRoster: [] });
    calls++;
    assert.notEqual(options.method, 'POST');
    return { ok: false, status };
  });
  let result = await syncFile(file, settings), imported = await inbox(result);
  assert.deepEqual(imported.acknowledgedEventIds, ['ticket-action']);
  assert.deepEqual(imported.professionDirectory, old);
  assert.equal(result.received, 1);
  status = 401;
  result = await syncFile(file, settings); imported = await inbox(result);
  assert.deepEqual(imported.acknowledgedEventIds, ['ticket-action']);
  assert.deepEqual(imported.professionDirectory, old);
  assert.match(imported.notices.join(' '), /Professions could not sync/);
  assert.equal(calls, 2);
});

test('wrong guild, incomplete pages and response failures preserve the old directory; an authoritative empty directory clears it', async t => {
  const file = await fixture(t, {}), old = [recipe(77)], addon = { professionDirectory: old };
  let mode = 'wrong-guild';
  t.mock.method(globalThis, 'fetch', async () => {
    if (mode === 'wrong-guild') return { ok: true, json: async () => ({ ...base, guild_id: 'other', professionDirectory: [], hasMore: false }) };
    if (mode === 'partial') return reply({ professionDirectory: [recipe(1)], hasMore: true, nextOffset: 0 });
    if (mode === 'failure') throw new Error('Offline');
    if (mode === 'oversized') return reply({ professionDirectory: [{ ...recipe(1), excessive: 'x'.repeat(8 * 1024 * 1024) }], hasMore: false });
    return directoryReply([]);
  });
  for (mode of ['wrong-guild', 'partial', 'failure', 'oversized']) {
    const result = await syncProfessions({ file, addon, inbound: {}, settings });
    assert.deepEqual(result.professionDirectory, old);
    assert.equal(result.notices.length, 1);
  }
  mode = 'empty';
  const result = await syncProfessions({ file, addon, inbound: {}, settings });
  assert.deepEqual(result.professionDirectory, []);
});

test('unpaired sessions and nonofficial API origins never send profession requests', async t => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Must not fetch'); });
  const args = { file: 'unpaired', addon: { professionScans: { guid: { 164: scan() } } }, inbound: { characters } };
  for (const invalid of [{ ...settings, token: '' }, { ...settings, installationId: 'invalid' }, { ...settings, apiUrl: 'https://guild.example' }]) {
    assert.deepEqual((await syncProfessions({ ...args, settings: invalid })).professionDirectory, []);
  }
});

test('a later failed sync keeps the latest generated directory before WoW has imported it', async t => {
  const old = [recipe(77)], current = [recipe(88)];
  const file = await fixture(t, { outbox: [{ id: 'one' }], professionDirectory: old });
  let online = true, eventId = 'one', directory = current;
  t.mock.method(globalThis, 'fetch', async url => {
    if (new URL(url).pathname.endsWith('/companion-roster')) return reply({ discordRoster: [] });
    if (new URL(url).origin === 'https://virtuous.dk') return reply({ tickets: [], acknowledgedEventIds: [eventId], characters, discordRoster: [] });
    if (!online) throw new Error('Offline');
    return directoryReply(directory);
  });
  assert.deepEqual((await inbox(await syncFile(file, settings))).professionDirectory, current);
  online = false; eventId = 'two';
  const imported = await inbox(await syncFile(file, settings));
  assert.deepEqual(imported.professionDirectory, current);
  assert.deepEqual(imported.acknowledgedEventIds, ['two']);
  online = true; directory = [];
  assert.deepEqual(Object.values((await inbox(await syncFile(file, settings))).professionDirectory), []);
  online = false;
  assert.deepEqual(Object.values((await inbox(await syncFile(file, settings))).professionDirectory), []);
});

test('uncrafted catalogue entries survive generated Lua and a subsequent offline sync', async t => {
  const catalogueEntry = { ...recipe(77), crafters: [] };
  assert.deepEqual(professionDirectory([catalogueEntry]), [catalogueEntry]);
  assert.throws(() => professionDirectory([{ ...catalogueEntry, crafters: {} }]), /Invalid profession directory/);
  const file = await fixture(t, { outbox: [] });
  let online = true;
  t.mock.method(globalThis, 'fetch', async url => {
    if (new URL(url).pathname.endsWith('/companion-roster')) return reply({ discordRoster: [] });
    if (new URL(url).origin === 'https://virtuous.dk') return reply({ tickets: [], acknowledgedEventIds: [], characters, discordRoster: [] });
    if (!online) throw new Error('Offline');
    return directoryReply([catalogueEntry]);
  });
  let imported = await inbox(await syncFile(file, settings));
  assert.equal(imported.professionDirectory[0].id, catalogueEntry.id);
  assert.deepEqual(Object.values(imported.professionDirectory[0].crafters), []);
  online = false;
  imported = await inbox(await syncFile(file, settings));
  assert.equal(imported.professionDirectory[0].id, catalogueEntry.id);
  assert.deepEqual(Object.values(imported.professionDirectory[0].crafters), []);
});

test('recipe filters preserve bounded metadata and keep legacy directory entries usable', () => {
  const entry = { ...recipe(77), crafters: [], category: 'armor', armorType: 'Plate', slot: 'Chest', itemClassId: 4, itemSubclassId: 4,
    inventoryType: 5, quality: 0, requiredSkill: 0, description: 'Forged from copper.', accountId: 'excluded' };
  const normalized = professionDirectory([entry])[0];
  assert.equal(normalized.category, 'armor');
  assert.equal(normalized.armorType, 'Plate');
  assert.equal(normalized.slot, 'Chest');
  assert.equal(normalized.quality, 0);
  assert.equal(normalized.requiredSkill, 0);
  assert.equal(normalized.description, entry.description);
  assert.equal('accountId' in normalized, false);
  assert.deepEqual(professionDirectory([recipe(1)]), [recipe(1)]);
  assert.equal(professionDirectory([{ ...entry, category: 'bags', armorType: null }])[0].category, 'bags');
  assert.equal('armorType' in professionDirectory([{ ...entry, armorType: null }])[0], false);
  for (const fields of [{ quality: 8 }, { category: 'invented' }, { itemClassId: -1 }, { requiredSkill: 10001 }, { slot: '\nChest' }, { description: 'x'.repeat(4001) }]) {
    assert.throws(() => professionDirectory([{ ...entry, ...fields }]), /Invalid profession/);
  }
});

test('catalogue source metadata is bounded, whitelisted, and never accepts executable or credential-bearing URLs', () => {
  assert.deepEqual(professionCatalogue({ ...catalogue, privateToken: 'excluded' }), catalogue);
  assert.equal(professionCatalogue({ ...catalogue, build: 16001 }).build, 16001);
  assert.equal(professionCatalogue(undefined), undefined);
  for (const fields of [{ sourceUrl: 'javascript:alert(1)' }, { sourceUrl: 'https://user:password@example.com/data' },
    { coverage: 'complete' }, { recipeCount: 20001 }, { updatedAt: 'invalid' }, { version: 'x'.repeat(101) }]) {
    assert.throws(() => professionCatalogue({ ...catalogue, ...fields }), /Invalid profession catalogue/);
  }
});

test('catalogue metadata and uncrafted recipes reach the inbox and remain together during an offline sync', async t => {
  const entry = { ...recipe(77), crafters: [], category: 'weapon', slot: 'Main Hand', armorType: 'Sword', requiredSkill: 100,
    description: 'A copper sword.', quality: 2, inventoryType: 13, itemClassId: 2, itemSubclassId: 7 };
  const file = await fixture(t, { outbox: [] });
  let online = true;
  t.mock.method(globalThis, 'fetch', async url => {
    if (new URL(url).pathname.endsWith('/companion-roster')) return reply({ discordRoster: [] });
    if (new URL(url).origin === 'https://virtuous.dk') return reply({ tickets: [], acknowledgedEventIds: [], characters, discordRoster: [] });
    if (!online) throw new Error('Offline');
    return reply({ professionDirectory: [entry], catalogue, hasMore: false, nextOffset: null });
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    const imported = await inbox(await syncFile(file, settings));
    assert.deepEqual(imported.professionCatalogue, catalogue);
    assert.equal(imported.professionDirectory[0].description, entry.description);
    assert.equal(imported.professionDirectory[0].category, 'weapon');
    assert.deepEqual(Object.values(imported.professionDirectory[0].crafters), []);
    online = false;
  }
});

test('a changing catalogue or malformed filter metadata never replaces the complete cached directory', async t => {
  const file = await fixture(t, {}), old = [recipe(77)], addon = { professionDirectory: old, professionCatalogue: catalogue };
  let mode = 'changed';
  t.mock.method(globalThis, 'fetch', async url => {
    const offset = Number(new URL(url).searchParams.get('offset'));
    if (mode === 'invalid') return reply({ professionDirectory: [{ ...recipe(1), quality: 8 }], catalogue, hasMore: false, nextOffset: null });
    return reply({ professionDirectory: [recipe(offset + 1)], catalogue: offset ? { ...catalogue, version: 'new-version' } : catalogue,
      hasMore: offset === 0, nextOffset: offset === 0 ? 1 : null });
  });
  for (mode of ['changed', 'invalid']) {
    const result = await syncProfessions({ file, addon, inbound: {}, settings });
    assert.deepEqual(result.professionDirectory, old);
    assert.deepEqual(result.professionCatalogue, catalogue);
    assert.equal(result.notices.length, 1);
  }
});

test('a legacy response clears catalogue metadata without reviving older addon metadata after a failure', async t => {
  const file = await fixture(t, { outbox: [], professionDirectory: [recipe(77)], professionCatalogue: catalogue });
  let online = true;
  t.mock.method(globalThis, 'fetch', async url => {
    if (new URL(url).pathname.endsWith('/companion-roster')) return reply({ discordRoster: [] });
    if (new URL(url).origin === 'https://virtuous.dk') return reply({ tickets: [], acknowledgedEventIds: [], characters, discordRoster: [] });
    if (!online) throw new Error('Offline');
    return directoryReply([recipe(1)]);
  });
  assert.equal((await inbox(await syncFile(file, settings))).professionCatalogue, undefined);
  online = false;
  const imported = await inbox(await syncFile(file, settings));
  assert.equal(imported.professionCatalogue, undefined);
  assert.equal(imported.professionDirectory[0].id, 1);
});

test('automatic sync retries an unchanged file after a profession failure, preserves action acknowledgements, then skips full successes', async t => {
  const file = await fixture(t, { outbox: [{ id: 'ticket-action', type: 'ticket.reply' }], professionScans: { guid: { 164: scan() } } });
  const observedFiles = new Map();
  const fileFingerprint = async file => { const stat = await fs.stat(file); return `${stat.size}:${stat.mtimeMs}`; };
  let posts = 0, normalRequests = 0, directoryHealthy = true, normalHealthy = true;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (new URL(url).pathname.endsWith('/companion-roster')) return reply({ discordRoster: [] });
    if (new URL(url).origin === 'https://virtuous.dk') {
      normalRequests++;
      if (!normalHealthy) return { ok: false, status: 503 };
      return reply({ tickets: [], acknowledgedEventIds: ['ticket-action'], characters, discordRoster: [] });
    }
    if (options.method === 'POST') {
      posts++;
      return posts === 1 ? { ok: false, status: 503 } : acknowledge(options);
    }
    return directoryHealthy ? directoryReply([recipe(1)]) : { ok: false, status: 503 };
  });
  const pass = automatic => syncChangedFiles([file], settings, { automatic, observedFiles, fileFingerprint, syncFile });
  let results = await pass(true);
  assert.equal(results[0].retryRequired, true);
  assert.equal(posts, 1, 'A failed tick must not immediately retry or start a new loop');
  assert.equal(observedFiles.has(file), false);
  assert.deepEqual((await inbox(results[0])).acknowledgedEventIds, ['ticket-action']);
  results = await pass(true);
  assert.equal(posts, 2, 'The next normal tick retries the unchanged saved scan');
  assert.equal(results[0].retryRequired, false);
  assert.equal(observedFiles.has(file), true);
  assert.equal((await inbox(results[0])).professionDirectory[0].id, 1);
  assert.deepEqual(await pass(true), []);
  assert.equal(normalRequests, 2, 'Fully successful unchanged files remain skipped');

  directoryHealthy = false;
  results = await pass(false);
  assert.equal(results[0].retryRequired, true);
  assert.equal(observedFiles.has(file), false, 'A manual partial failure clears an earlier success fingerprint');
  directoryHealthy = true;
  results = await pass(true);
  assert.equal(results[0].retryRequired, false);
  assert.equal(posts, 2, 'An already acknowledged upload is retained while its directory download retries');

  normalHealthy = false;
  await assert.rejects(pass(false), /Guild API sync failed/);
  assert.equal(observedFiles.has(file), false, 'Thrown failures also clear an earlier successful fingerprint');
  normalHealthy = true;
  assert.equal((await pass(true))[0].retryRequired, false);
});

test('an unchanged scan becomes eligible after its character is registered without another WoW save', async t => {
  const file = await fixture(t, { outbox: [], professionScans: { guid: { 164: scan() } } });
  const observedFiles = new Map();
  let registered = false, posts = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (new URL(url).pathname.endsWith('/companion-roster')) return reply({ discordRoster: [] });
    if (new URL(url).origin === 'https://virtuous.dk') return reply({ tickets: [], acknowledgedEventIds: [], characters: registered ? characters : [], discordRoster: [] });
    if (options.method === 'POST') { posts++; return acknowledge(options); }
    return directoryReply([]);
  });
  const pass = () => syncChangedFiles([file], settings, { automatic: true, observedFiles, fileFingerprint: async () => 'unchanged', syncFile });
  const pending = await pass();
  assert.equal(pending[0].retryRequired, true);
  assert.equal(posts, 0, 'Unlinked scans must remain local');
  registered = true;
  const linked = await pass();
  assert.equal(posts, 1);
  assert.equal(linked[0].retryRequired, false);
  assert.equal(observedFiles.get(file), 'unchanged');
});
