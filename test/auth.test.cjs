'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { validateAuthorizeAttempt, validateCompanionSession } = require('../src/auth.cjs');

const secret = 'a'.repeat(43);
test('allows only the official Discord OAuth address to open externally', () => {
  const valid = validateAuthorizeAttempt({ authorizeUrl: 'https://discord.com/oauth2/authorize?client_id=1', pollToken: secret, expiresIn: 900 });
  assert.equal(valid.authorizeUrl.hostname, 'discord.com');
  assert.equal(valid.expiresIn, 600);
  for (const url of ['https://discord.example/oauth2/authorize', 'http://discord.com/oauth2/authorize', 'https://discord.com/channels/@me']) {
    assert.throws(() => validateAuthorizeAttempt({ authorizeUrl: url, pollToken: secret }), /invalid Discord login/);
  }
});
test('rejects malformed companion sessions', () => {
  assert.throws(() => validateCompanionSession({ sessionToken: 'short', profile: { id: '12345', name: 'Member', roles: [] } }), /invalid companion session/);
  assert.doesNotThrow(() => validateCompanionSession({ sessionToken: secret, profile: { id: '991209303082012702', name: 'Member', roles: [] } }));
});
