'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { prepareRelay, finishRelay, relayEvent, relayReceipt, relayCapability, relayFingerprint, MAX_PENDING, MAX_BATCH, MAX_BATCH_BYTES, RETENTION_SECONDS } = require('../src/relay.cjs');
const { syncFile } = require('../src/bridge.cjs');
const { syncChangedFiles } = require('../src/file-sync.cjs');
const { serializeLua, parseSavedVariables } = require('../src/lua.cjs');

const epoch = () => Math.floor(Date.now() / 1000);
const origin = { name: 'Alice Fullname', realm: 'Moonstalker', guid: 'Player-6941-ABCD' };
const event = (id = 'raid-1', patch = {}) => {
  const value = { id, type: 'raid.signup', createdAt: epoch(), sequence: 1,
    origin, payload: { eventId: '44', action: 'signup', raidRole: '' }, ...patch };
  value.fingerprint = patch.fingerprint || relayFingerprint(value) || '1234567890abcdef';
  return value;
};
const receipt = (value, patch = {}) => ({ id: value.id, origin: value.origin, fingerprint: value.fingerprint, status: 'accepted', ...patch });
const reply = value => ({ ok: true, status: 200, json: async () => ({ protocol: 1, tickets: [], acknowledgedEventIds: [], discordRoster: [], ...value }) });

async function fixture(t, addon = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'virtuous-relay-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, '_forever_', 'WTF', 'Account', 'TEST', 'SavedVariables', 'VirtuousCompanion.lua');
  const settings = { apiUrl: 'https://guild.example', token: 'private-desktop-session', installationId: 'test-installation', relayStateDir: path.join(root, 'user-data', 'relay-state') };
  const write = async value => { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, `VirtuousAddonDB = ${serializeLua(value)}\n`); };
  await write(addon);
  return { file, settings, write };
}
async function inbox(result) {
  return parseSavedVariables((await fs.readFile(result.dataFile, 'utf8')).split('\n').slice(1).join('\n')).VirtuousDesktopInbox;
}

test('relay whitelists member actions and drops account IDs and credentials from envelopes', () => {
  const value = event();
  value.origin.discordId = 'never-export'; value.payload.characterId = 'never-trust'; value.token = 'never-export';
  assert.deepEqual(relayEvent(value), { id: value.id, type: value.type, createdAt: value.createdAt, sequence: value.sequence,
    origin: { name: origin.name, realm: origin.realm, guid: origin.guid }, payload: { eventId: '44', action: 'signup', raidRole: '' }, fingerprint: value.fingerprint });
  for (const [type, payload] of [
    ['ticket.material.create', { materials: 'Copper\nIron', purpose: 'A new helm', bis: '', notes: 'Thanks' }],
    ['ticket.absence.create', { firstDate: '2026-12-10', lastDate: '2026-12-12', reason: 'Holiday' }],
    ['ticket.reply', { ticketKind: 'material', ticketId: 'ticket-1', message: 'A reply' }],
  ]) assert.equal(relayEvent(event('test', { type, payload })).type, type);
  for (const patch of [
    { type: 'raid.event.delete' }, { type: 'raid.lineup.update' }, { type: 'officer.promote' }, { sequence: 0 }, { sequence: 1.5 },
    { fingerprint: 'not-a-fingerprint' }, { origin: { ...origin, guid: '\n' } }, { payload: { eventId: '44', action: 'signup', raidRole: 'Officer' } },
    { createdAt: epoch() + 301 }, { type: 'ticket.material.create', payload: { materials: 'x'.repeat(1001), purpose: 'Helm' } },
  ]) assert.equal(relayEvent(event('test', patch)), null);
});

test('server capabilities are fresh, bounded leases and receipts contain only narrow fields', () => {
  const now = Date.now(), expiresAt = Math.floor(now / 1000) + 3600;
  assert.deepEqual(relayCapability({ protocol: 1, supported: true, expiresAt, token: 'excluded' }, now), { protocol: 1, supported: true, expiresAt });
  for (const value of [undefined, { protocol: 1, supported: true, expiresAt: expiresAt + 2 * 86400 }, { protocol: 1, supported: true, expiresAt: 1 }, { protocol: 1, supported: true, expiresAt: '2026-12-07' }]) assert.equal(relayCapability(value, now), undefined);
  const accepted = relayReceipt(receipt(event(), { tickets: ['private'], profile: { name: 'private' } }));
  assert.equal(accepted.status, 'accepted'); assert.equal('tickets' in accepted, false); assert.equal('profile' in accepted, false);
  assert.equal(relayReceipt(receipt(event(), { status: 'retry' })), null);
  const blankRealm = event('blank-realm', { origin: { ...origin, realm: '' } });
  assert.equal(relayEvent(blankRealm).origin.realm, '');
  assert.equal(relayReceipt(receipt(blankRealm, { message: '' })).origin.realm, '');
  assert.equal(relayReceipt(receipt(event(), { message: 'å'.repeat(151) })), null);
});

test('canonical wire fingerprints agree across addon and server implementations', () => {
  const value = event('relay-test-1', { createdAt: 1796688000, sequence: 1,
    origin: { guid: 'Player-6941-ABCD', name: 'Alice Fullname', realm: 'Moonstalker' },
    payload: { eventId: '44', action: 'signup', raidRole: 'Tank' } });
  assert.equal(value.fingerprint, 'eeb123febfd3c862');
  assert.equal(relayEvent({ ...value, payload: { ...value.payload, action: 'withdraw' } }), null, 'Changed contents never inherit an old receipt identity');
  const unicode = event('unicode', { origin: { ...origin, name: 'Déad Lock' } });
  assert.equal(relayEvent(unicode).origin.name, 'Déad Lock');
  assert.notEqual(unicode.fingerprint, event('unicode').fingerprint, 'Names are hashed as UTF-8 bytes');
  assert.equal(relayEvent(event('x'.repeat(200))).id.length, 200);
  assert.equal(relayEvent(event('x'.repeat(201))), null);
  assert.equal(relayEvent(event('long-name', { origin: { ...origin, name: 'å'.repeat(51) } })), null);
});

test('a failed upload survives desktop restart and a later WoW save without exposing the session', async t => {
  const value = event(), f = await fixture(t, { outbox: [{ id: 'my-event' }], relayOutbox: [value] });
  let online = false, calls = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const body = JSON.parse(options.body); calls.push(body);
    if (!online) throw new Error('Offline');
    return reply({ relay: { protocol: 1, supported: true, expiresAt: epoch() + 3600 }, relayReceipts: body.relayedEvents.map(value => receipt(value)), acknowledgedEventIds: ['my-event'] });
  });
  await assert.rejects(syncFile(f.file, f.settings), /Offline/);
  const files = await fs.readdir(f.settings.relayStateDir);
  const stored = await fs.readFile(path.join(f.settings.relayStateDir, files[0]), 'utf8');
  assert.equal(stored.includes(f.settings.token), false);
  assert.equal(files[0].includes(f.settings.token), false);
  assert.equal(JSON.parse(stored).pending[0].id, value.id);
  await f.write({ outbox: [{ id: 'my-event' }], relayOutbox: [] });
  online = true;
  const result = await syncFile(f.file, f.settings), imported = await inbox(result);
  assert.equal(result.uploaded, 1, 'Only personal actions affect the existing sync count');
  assert.equal(result.retryRequired, false);
  assert.deepEqual(calls[1].events, [{ id: 'my-event' }]);
  assert.deepEqual(calls[1].relayedEvents, [relayEvent(value)]);
  assert.equal(imported.relayReceipts[0].fingerprint, value.fingerprint);
  assert.equal(imported.relay.supported, true);
});

test('terminal receipts survive repeat syncs, cache reconstruction, and stale SavedVariables', async t => {
  const value = event(), f = await fixture(t, { relayOutbox: [value] });
  const batches = []; let modern = true;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const body = JSON.parse(options.body); batches.push(body.relayedEvents || []);
    return reply(modern ? { relay: { protocol: 1, supported: true, expiresAt: epoch() + 3600 }, relayReceipts: [receipt(value)] } : {});
  });
  let result = await syncFile(f.file, f.settings);
  assert.equal((await inbox(result)).relayReceipts.length, 1);
  for (const file of await fs.readdir(f.settings.relayStateDir)) await fs.unlink(path.join(f.settings.relayStateDir, file));
  modern = false;
  result = await syncFile(f.file, f.settings);
  assert.equal((await inbox(result)).relayReceipts.length, 1, 'Previously generated receipts restore the disk cache');
  assert.equal((await inbox(result)).relay, undefined, 'An older server never advertises a courier capability');
  assert.deepEqual(batches.map(batch => batch.length), [1, 0]);
});

test('mismatched and retry receipts retain pending actions for the next normal automatic tick', async t => {
  const value = event(), f = await fixture(t, { relayOutbox: [value] });
  let mode = 'mismatched', requests = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    requests++;
    return reply({ relayReceipts: [receipt(value, mode === 'mismatched' ? { fingerprint: 'aaaaaaaaaaaaaaaa' } : mode === 'retry' ? { status: 'retry' } : { status: 'rejected', message: 'This raid is closed.' })] });
  });
  const observedFiles = new Map();
  const pass = () => syncChangedFiles([f.file], f.settings, { automatic: true, observedFiles, fileFingerprint: async () => 'unchanged', syncFile });
  assert.equal((await pass())[0].retryRequired, true);
  assert.equal(observedFiles.size, 0);
  mode = 'retry'; assert.equal((await pass())[0].retryRequired, true);
  mode = 'rejected'; const completed = await pass();
  assert.equal(completed[0].retryRequired, false);
  assert.equal((await inbox(completed[0])).relayReceipts[0].status, 'rejected');
  assert.deepEqual(await pass(), []);
  assert.equal(requests, 3, 'Retries use existing scheduling without an immediate retry loop');
});

test('durable relay queues and upload batches stay bounded and drain without truncating actions', async t => {
  const f = await fixture(t), events = Array.from({ length: 150 }, (_, index) => event(`material-${index}`, {
    type: 'ticket.material.create', sequence: index + 1, payload: { materials: 'm'.repeat(1000), purpose: 'p'.repeat(1000), bis: 'b'.repeat(1000), notes: 'n'.repeat(1000) },
  }));
  let queue = await prepareRelay({ ...f, addon: { relayOutbox: events } });
  assert.equal(queue.state.pending.length, MAX_PENDING); assert.equal(queue.deferred, true);
  const delivered = new Set();
  while (queue.state.pending.length) {
    assert.ok(queue.batch.length <= MAX_BATCH);
    assert.ok(Buffer.byteLength(JSON.stringify({ relayedEvents: queue.batch }), 'utf8') <= MAX_BATCH_BYTES);
    for (const value of queue.batch) { assert.equal(value.payload.materials.length, 1000); delivered.add(value.id); }
    await finishRelay(queue, queue.batch.map(value => receipt(value)));
    queue = await prepareRelay({ ...f, addon: { relayOutbox: [] } });
  }
  assert.equal(delivered.size, MAX_PENDING);
});

test('expired actions produce a durable rejection without being uploaded', async t => {
  const f = await fixture(t), now = epoch(), value = event('expired', { createdAt: now - RETENTION_SECONDS - 1 });
  const queue = await prepareRelay({ ...f, addon: { relayOutbox: [value] }, now });
  assert.deepEqual(queue.batch, []);
  const result = await finishRelay(queue, []);
  assert.equal(result.retryRequired, false);
  assert.equal(result.relayReceipts[0].status, 'rejected');
  assert.match(result.relayReceipts[0].message, /expired/);
});
