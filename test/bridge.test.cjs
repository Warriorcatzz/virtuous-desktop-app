'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { writeDataAddon, clientRootFromSavedVariables, syncFile } = require('../src/bridge.cjs');
const { parseSavedVariables } = require('../src/lua.cjs');

test('writes incoming sync data as a TSM-style generated addon', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'virtuous-data-addon-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const saved = path.join(root, 'World of Warcraft', '_forever_', 'WTF', 'Account', 'TEST', 'SavedVariables', 'VirtuousCompanion.lua');
  await fs.mkdir(path.dirname(saved), { recursive: true });
  await fs.writeFile(saved, 'VirtuousAddonDB = {}\n');
  assert.equal(clientRootFromSavedVariables(saved), path.join(root, 'World of Warcraft', '_forever_'));
  const inbox = { protocol: 1, tickets: [{ id: 'ticket-1', notes: 'safe " text' }], acknowledgedEventIds: ['evt-1'] };
  const dataFile = await writeDataAddon(saved, inbox);
  const generated = await fs.readFile(dataFile, 'utf8');
  const parsed = parseSavedVariables(generated.split('\n').slice(1).join('\n'));
  assert.deepEqual(parsed.VirtuousDesktopInbox, inbox);
  const toc = await fs.readFile(path.join(path.dirname(dataFile), 'VirtuousCompanion_Data.toc'), 'utf8');
  assert.match(toc, /Data\.lua/);
});

test('sync transports known Discord names and clears the snapshot for older API responses', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'virtuous-discord-roster-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const saved = path.join(root, '_forever_', 'WTF', 'Account', 'TEST', 'SavedVariables', 'VirtuousCompanion.lua');
  await fs.mkdir(path.dirname(saved), { recursive: true });
  await fs.writeFile(saved, 'VirtuousAddonDB = { outbox = {} }\n');
  let snapshot = { protocol: 1, tickets: [], acknowledgedEventIds: [], discordRoster: [{ wowName: 'Main', discordName: 'Discord Name' }] };
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(new URL(url).origin, 'https://guild.example', 'Custom API sessions never reach production services');
    return { ok: true, json: async () => snapshot };
  });
  const settings = { apiUrl: 'https://guild.example', token: 'test', installationId: 'test-install' };
  let result = await syncFile(saved, settings);
  let parsed = parseSavedVariables((await fs.readFile(result.dataFile, 'utf8')).split('\n').slice(1).join('\n'));
  assert.deepEqual(parsed.VirtuousDesktopInbox.discordRoster, snapshot.discordRoster);
  snapshot = { protocol: 1, tickets: [], acknowledgedEventIds: [], profile: { name: 'Warriorcatz' },
    characters: [{ name: 'Warriorcatz Moonstalker', wowName: 'Warriorcatz' }] };
  result = await syncFile(saved, settings);
  parsed = parseSavedVariables((await fs.readFile(result.dataFile, 'utf8')).split('\n').slice(1).join('\n'));
  assert.deepEqual(parsed.VirtuousDesktopInbox.discordRoster, [
    { wowName: 'Warriorcatz Moonstalker', discordName: 'Warriorcatz' },
    { wowName: 'Warriorcatz', discordName: 'Warriorcatz' },
  ]);
  // An authoritative new API can clear links without reviving the fallback.
  snapshot = { ...snapshot, discordRoster: [] };
  result = await syncFile(saved, settings);
  parsed = parseSavedVariables((await fs.readFile(result.dataFile, 'utf8')).split('\n').slice(1).join('\n'));
  assert.deepEqual(Object.values(parsed.VirtuousDesktopInbox.discordRoster), []);
  snapshot = { protocol: 1, tickets: [], acknowledgedEventIds: [] };
  result = await syncFile(saved, settings);
  parsed = parseSavedVariables((await fs.readFile(result.dataFile, 'utf8')).split('\n').slice(1).join('\n'));
  // An empty Lua table is represented as an object by the data-only parser.
  assert.deepEqual(Object.values(parsed.VirtuousDesktopInbox.discordRoster), []);
});

test('live sync prefers database ownership over inline website data and preserves good data on failure', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'virtuous-live-directory-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const saved = path.join(root, '_forever_', 'WTF', 'Account', 'TEST', 'SavedVariables', 'VirtuousCompanion.lua');
  await fs.mkdir(path.dirname(saved), { recursive: true });
  await fs.writeFile(saved, 'VirtuousAddonDB = { outbox = {} }\n');
  const settings = { apiUrl: 'https://virtuous.dk', token: 'test-session', installationId: 'test-install' };
  let roster = [
    { wowName: 'Another Guild Member', discordName: 'Other Discord Name', ownerCharacter: 'Another Guild Member' },
    { wowName: 'Registered Alt', discordName: 'Other Discord Name', ownerCharacter: 'Another Guild Member' },
  ];
  let rosterStatus = 200;
  let rosterFields = {};
  let inline = [{ wowName: 'Old Website Copy', discordName: 'Old Display Name' }];
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push(String(url));
    if (String(url).startsWith('https://virtuous.dk/')) {
      return { ok: true, json: async () => ({ protocol: 1, tickets: [], acknowledgedEventIds: [],
        profile: { name: 'My Discord Name' }, characters: [{ name: 'My Character', wowName: 'My' }],
        ...(inline === undefined ? {} : { discordRoster: inline }) }) };
    }
    assert.equal(String(url), 'https://data.virtuous.dk/api/v1/guilds/991209303082012702/companion-roster?env=live');
    assert.equal(options.headers.authorization, 'Bearer test-session');
    assert.equal(options.headers['x-virtuous-installation-id'], 'test-install');
    return { ok: rosterStatus === 200, status: rosterStatus, json: async () => ({ protocol: 1, guild_id: '991209303082012702', env: 'live', discordRoster: roster, ...rosterFields }) };
  });
  const result = await syncFile(saved, settings);
  const goodData = await fs.readFile(result.dataFile, 'utf8');
  const parsed = parseSavedVariables(goodData.split('\n').slice(1).join('\n'));
  assert.deepEqual(parsed.VirtuousDesktopInbox.discordRoster, roster);
  assert.equal(calls.length, 2);
  rosterStatus = 503;
  await assert.rejects(syncFile(saved, settings), /Discord roster sync failed \(503\)/);
  assert.equal(await fs.readFile(result.dataFile, 'utf8'), goodData);
  rosterStatus = 401;
  await assert.rejects(syncFile(saved, settings), /Discord roster sync failed \(401\)/);
  assert.equal(await fs.readFile(result.dataFile, 'utf8'), goodData);
  rosterStatus = 200;
  for (const fields of [{ protocol: 2 }, { guild_id: 'other' }, { env: 'test' }, { discordRoster: {} }, { discordRoster: undefined }]) {
    rosterFields = fields;
    await assert.rejects(syncFile(saved, settings), /invalid Discord roster/);
    assert.equal(await fs.readFile(result.dataFile, 'utf8'), goodData);
  }
  rosterFields = {};
  roster = [];
  await syncFile(saved, settings);
  let imported = parseSavedVariables((await fs.readFile(result.dataFile, 'utf8')).split('\n').slice(1).join('\n')).VirtuousDesktopInbox;
  assert.deepEqual(Object.values(imported.discordRoster), [], 'An empty database snapshot revokes old ownership even when inline website data remains');
  rosterStatus = 404;
  await syncFile(saved, settings);
  imported = parseSavedVariables((await fs.readFile(result.dataFile, 'utf8')).split('\n').slice(1).join('\n')).VirtuousDesktopInbox;
  assert.deepEqual(imported.discordRoster, inline, 'Only a missing endpoint permits the legacy website snapshot');
  inline = undefined;
  await syncFile(saved, settings);
  imported = parseSavedVariables((await fs.readFile(result.dataFile, 'utf8')).split('\n').slice(1).join('\n')).VirtuousDesktopInbox;
  assert.deepEqual(imported.discordRoster, [
    { wowName: 'My Character', discordName: 'My Discord Name' }, { wowName: 'My', discordName: 'My Discord Name' },
  ], 'The legacy own-character fallback never invents ownership anchors');
});

test('sync forwards public guild raids and original access revision separately from private raid data', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'virtuous-public-raids-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const saved = path.join(root, '_forever_', 'WTF', 'Account', 'TEST', 'SavedVariables', 'VirtuousCompanion.lua');
  await fs.mkdir(path.dirname(saved), { recursive: true });
  await fs.writeFile(saved, 'VirtuousAddonDB = { outbox = {} }\n');
  const privateRaids = [{ id: 'my-private-raid', mySignup: { characterId: 'private-character-id', status: 'signed' } }];
  const revision = '2026-12-01T10:00:00.123+01:00';
  const publicRaid = { id: 'guild-raid', title: 'Thursday raid', startsAt: '2026-12-10T19:00:00.000Z',
    endsAt: '2026-12-10T22:00:00.000Z', teamName: 'Blue',
    signups: [{ characterName: 'Another Main', discordId: 'never-forward-signup-id' }], privateNotes: 'never-forward-notes' };
  const snapshot = { protocol: 1, tickets: [], acknowledgedEventIds: [], discordRoster: [], raids: privateRaids,
    guildRaids: [publicRaid], raidAccess: { revision, rows: [{ wowName: 'Another Main', raidIds: ['guild-raid', 44], discordId: 'never-forward-member-id' }], token: 'never-forward-token' } };
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => snapshot }));
  const settings = { apiUrl: 'https://guild.example', token: 'test', installationId: 'test-install' };
  const result = await syncFile(saved, settings);
  const generated = await fs.readFile(result.dataFile, 'utf8');
  const imported = parseSavedVariables(generated.split('\n').slice(1).join('\n')).VirtuousDesktopInbox;
  assert.deepEqual(imported.raids, privateRaids, 'The existing private account-scoped raid payload remains unchanged');
  assert.deepEqual(imported.guildRaids, [{ id: publicRaid.id, title: publicRaid.title, startsAt: publicRaid.startsAt,
    endsAt: publicRaid.endsAt, teamName: publicRaid.teamName, signups: [{ characterName: 'Another Main' }] }]);
  assert.deepEqual(imported.raidAccess, { revision, rows: [{ wowName: 'Another Main', raidIds: ['guild-raid', 44] }] });
  assert.notEqual(imported.generatedAt, revision);
  assert.equal(imported.raidAccess.revision, revision, 'A relay preserves the origin revision rather than restamping it as current data');
  assert.equal(generated.includes('never-forward'), false, 'Only the public contract fields enter the generated public snapshots');
  assert.equal(snapshot.guildRaids[0].privateNotes, 'never-forward-notes', 'Whitelisting never mutates the API response');
});

test('new raid snapshots can revoke access and older or malformed APIs clear optional public fields safely', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'virtuous-raid-access-clear-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const saved = path.join(root, '_forever_', 'WTF', 'Account', 'TEST', 'SavedVariables', 'VirtuousCompanion.lua');
  await fs.mkdir(path.dirname(saved), { recursive: true });
  await fs.writeFile(saved, 'VirtuousAddonDB = { outbox = {} }\n');
  const revision = '2026-12-08T00:00:00.000Z';
  const base = { protocol: 1, tickets: [], acknowledgedEventIds: [], discordRoster: [], raids: [{ id: 'private-fallback' }] };
  let snapshot = { ...base, guildRaids: [{ id: 'raid-1', title: 'Guild raid', startsAt: '2026-12-10T20:00:00Z', signups: [] }],
    raidAccess: { revision, rows: [{ wowName: 'Main', raidIds: ['raid-1'] }] } };
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => snapshot }));
  const settings = { apiUrl: 'https://guild.example', token: 'test', installationId: 'test-install' };
  const sync = async () => {
    const result = await syncFile(saved, settings);
    return parseSavedVariables((await fs.readFile(result.dataFile, 'utf8')).split('\n').slice(1).join('\n')).VirtuousDesktopInbox;
  };
  assert.equal((await sync()).raidAccess.rows.length, 1);
  snapshot = { ...base, guildRaids: [], raidAccess: { revision, rows: [] } };
  let imported = await sync();
  assert.equal(imported.raidAccess.revision, revision);
  assert.deepEqual(Object.values(imported.raidAccess.rows), [], 'A valid empty access map is retained as an authoritative revocation');
  assert.deepEqual(Object.values(imported.guildRaids), []);
  for (const fields of [
    {},
    { guildRaids: null, raidAccess: null },
    { guildRaids: {}, raidAccess: { revision: 'not-an-iso-revision', rows: [] } },
    { guildRaids: [], raidAccess: { revision, rows: {} } },
    { guildRaids: [null, { id: 'malformed' }], raidAccess: { revision, rows: [{ wowName: 'Main', raidIds: 'raid-1' }] } },
  ]) {
    snapshot = { ...base, ...fields };
    imported = await sync();
    assert.deepEqual(Object.values(imported.guildRaids), [], 'No previous public raid list survives a missing or malformed replacement');
    assert.equal(imported.raidAccess, undefined, 'Missing or invalid access metadata never inherits a stale prior map or invented revision');
    assert.deepEqual(imported.raids, base.raids, 'Private raids remain available for the addon fallback');
  }
});
