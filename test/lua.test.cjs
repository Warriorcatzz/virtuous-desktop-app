'use strict';
const test = require('node:test'); const assert = require('node:assert/strict');
const { parseSavedVariables, writeSavedVariables } = require('../src/lua.cjs');
test('round trips addon SavedVariables without evaluating Lua', () => {
  const source = { VirtuousAddonDB: { protocol: 1, outbox: [{ id: 'abc', type: 'raid.signup', payload: { eventId: '42', action: 'signup' } }], enabled: true }, VirtuousDesktopInbox: { tickets: [{ id: 'ticket-1' }], characters: [{ id: 'character-1', name: 'Virtuous' }], raids: [{ id: '42', title: 'Sunday raid', signups: [{ characterName: 'Virtuous' }] }] } };
  assert.deepEqual(parseSavedVariables(writeSavedVariables(source)), source);
});
test('rejects executable Lua', () => assert.throws(() => parseSavedVariables('VirtuousAddonDB = os.execute("bad")'), /Unsupported Lua value|Expected/));
test('reads the shape written by the WoW client', () => {
  const parsed = parseSavedVariables('VirtuousAddonDB = { ["protocol"] = 1, ["outbox"] = { [1] = { ["id"] = "evt-1", }, }, }\n');
  assert.equal(parsed.VirtuousAddonDB.outbox[0].id, 'evt-1');
});
