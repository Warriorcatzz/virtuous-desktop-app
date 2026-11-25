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
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => snapshot }));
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

test('live legacy sync fetches the whole guild directory and preserves good data on failure', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'virtuous-live-directory-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const saved = path.join(root, '_forever_', 'WTF', 'Account', 'TEST', 'SavedVariables', 'VirtuousCompanion.lua');
  await fs.mkdir(path.dirname(saved), { recursive: true });
  await fs.writeFile(saved, 'VirtuousAddonDB = { outbox = {} }\n');
  const settings = { apiUrl: 'https://virtuous.dk', token: 'test-session', installationId: 'test-install' };
  const roster = [{ wowName: 'Another Guild Member', discordName: 'Other Discord Name' }];
  let rosterStatus = 200;
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push(String(url));
    if (String(url).startsWith('https://virtuous.dk/')) {
      return { ok: true, json: async () => ({ protocol: 1, tickets: [], acknowledgedEventIds: [],
        profile: { name: 'My Discord Name' }, characters: [{ name: 'My Character', wowName: 'My' }] }) };
    }
    assert.equal(String(url), 'https://data.virtuous.dk/api/v1/guilds/991209303082012702/companion-roster?env=live');
    assert.equal(options.headers.authorization, 'Bearer test-session');
    assert.equal(options.headers['x-virtuous-installation-id'], 'test-install');
    return { ok: rosterStatus === 200, status: rosterStatus, json: async () => ({ protocol: 1, guild_id: '991209303082012702', env: 'live', discordRoster: roster }) };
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
});
