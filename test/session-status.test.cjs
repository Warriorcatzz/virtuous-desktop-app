'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { sessionExpired, connectionStatus, requireActiveSession, EXPIRED_MESSAGE } = require('../src/session-status.js');
const { syncFile } = require('../src/bridge.cjs');
const profile = { id: '991209303082012702', name: 'Member', roles: [{ id: '12345', name: 'Raider' }] };
const now = Date.parse('2026-12-14T20:00:00Z');

test('known session expiry requires reconnect while valid and legacy missing expiry remain usable', () => {
  for (const expiresAt of ['2026-12-08T14:27:48.658Z', '2026-12-14T20:00:00Z', 'invalid']) {
    assert.equal(sessionExpired(expiresAt, now), true);
    const state = connectionStatus({ profile, expiresAt }, now);
    assert.equal(state.status, 'auth-required');
    assert.equal(state.loginLabel, 'Reconnect Discord');
    assert.doesNotMatch(state.description, /Verified/);
    assert.throws(() => requireActiveSession({ expiresAt }, now), error => error.code === 'AUTH_REQUIRED' && error.message === EXPIRED_MESSAGE);
  }
  for (const expiresAt of ['2026-12-15T20:00:00Z', undefined, null, '']) {
    assert.equal(sessionExpired(expiresAt, now), false);
    assert.equal(connectionStatus({ profile, expiresAt }, now).status, 'connected');
    assert.doesNotThrow(() => requireActiveSession({ expiresAt }, now));
  }
  assert.equal(connectionStatus({}).status, 'disconnected');
});

test('expired sessions stop before reading addon data or making any bridge request without clearing credentials', async t => {
  const settings = { apiUrl: 'https://virtuous.dk', token: 'saved-token', expiresAt: '2026-12-08T14:27:48.658Z', profile };
  const before = JSON.stringify(settings);
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => { requests++; throw new Error('Expired connection must not upload'); });
  await assert.rejects(syncFile('does-not-exist.lua', settings), error => error.code === 'AUTH_REQUIRED');
  assert.equal(requests, 0);
  assert.equal(JSON.stringify(settings), before);
});

test('main manual and automatic sync reject known expiry before locating files or sending data', async () => {
  const filename = path.join(__dirname, '..', 'src', 'main.cjs'), realRequire = createRequire(filename);
  const stored = { wowRoot: 'C:\\WoW', token: Buffer.from('encrypted-token').toString('base64'), profile,
    installationId: '123e4567-e89b-42d3-a456-426614174000', expiresAt: '2026-12-08T14:27:48.658Z' };
  let reads = 0, requests = 0;
  const events = [];
  const electron = { app: { getPath: () => 'unused-user-data', whenReady: () => ({ then() {} }), on() {}, requestSingleInstanceLock: () => true },
    safeStorage: { isEncryptionAvailable: () => true, decryptString: () => 'decrypted-token' } };
  const context = vm.createContext({ Buffer, URL, process: { argv: [] }, setTimeout() {}, setInterval() {},
    fetch: async () => { requests++; throw new Error('Must not fetch'); },
    require: name => {
      if (name === 'electron') return electron;
      if (name === 'node:fs/promises') return { readFile: async () => JSON.stringify(stored) };
      if (name === './bridge.cjs') return { findSavedVariableFiles: async () => { reads++; return []; }, syncFile: async () => { requests++; } };
      return realRequire(name);
    } });
  vm.runInContext(fs.readFileSync(filename, 'utf8'), context, { filename });
  await assert.rejects(vm.runInContext('performSync()', context), error => error.code === 'AUTH_REQUIRED');
  context.testWindow = { isDestroyed: () => false, webContents: { send: (...args) => events.push(args) } };
  vm.runInContext('mainWindow = testWindow', context);
  await vm.runInContext('automaticSync()', context);
  assert.equal(reads, 0);
  assert.equal(requests, 0);
  assert.equal(events[0][0], 'sync:auto-result');
  assert.equal(events[0][1].code, 'AUTH_REQUIRED');
  assert.equal(events[0][1].error, EXPIRED_MESSAGE);
  assert.equal(stored.token, Buffer.from('encrypted-token').toString('base64'));
});

function node() {
  const children = new Map();
  return { textContent: '', hidden: false, disabled: false, value: '', style: {}, childNodes: [],
    querySelector(selector) { if (!children.has(selector)) children.set(selector, node()); return children.get(selector); },
    replaceChildren(...items) { this.childNodes = items; }, append(item) { this.childNodes.push(item); } };
}
async function renderer(config) {
  const nodes = new Map(), callbacks = {}, calls = { login: 0, sync: 0, save: 0 };
  const document = { getElementById(id) { if (!nodes.has(id)) nodes.set(id, node()); return nodes.get(id); }, createElement: node };
  const window = { VirtuousSessionStatus: require('../src/session-status.js'), VirtuousSyncStatus: require('../renderer/sync-status.js'),
    virtuous: { getVersion: async () => '0.8.5', getUpdateState: async () => ({ status: 'current' }),
      getBackgroundSettings: async () => ({ startupAvailable: true }), getConfig: async () => config,
      scanWow: async () => ({ running: true, files: ['addon.lua'] }), onUpdateState() {}, onAutoSync: callback => { callbacks.autoSync = callback; },
      discordLogin: async () => { calls.login++; return config.profile; }, sync: async () => { calls.sync++; return []; },
      saveConfig: async () => { calls.save++; } } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8'), { window, document });
  await new Promise(resolve => setImmediate(resolve));
  return { nodes, calls, callbacks };
}

test('expired renderer exposes Reconnect Discord and removes verified roles without initiating OAuth', async () => {
  const { nodes, calls } = await renderer({ profile, expiresAt: '2026-12-08T14:27:48.658Z', wowRoot: 'C:\\WoW' });
  assert.equal(nodes.get('login').hidden, false);
  assert.equal(nodes.get('login').textContent, 'Reconnect Discord');
  assert.doesNotMatch(nodes.get('discordProfile').querySelector('small').textContent, /Verified/);
  assert.equal(nodes.get('roleList').childNodes.length, 0);
  assert.equal(nodes.get('logout').hidden, false, 'The saved connection remains available for explicit disconnect');
  assert.equal(nodes.get('lastSync').textContent, EXPIRED_MESSAGE);
  assert.equal(nodes.get('state').textContent, 'Discord connection expired');
  await nodes.get('sync').onclick();
  assert.deepEqual(calls, { login: 0, sync: 0, save: 0 });
});

test('valid and legacy renderer connections stay verified until an auth-required sync event', async () => {
  for (const expiresAt of ['2099-12-15T20:00:00Z', undefined]) {
    const { nodes, callbacks, calls } = await renderer({ profile, expiresAt, wowRoot: 'C:\\WoW' });
    assert.equal(nodes.get('login').hidden, true);
    assert.match(nodes.get('discordProfile').querySelector('small').textContent, /Verified/);
    assert.equal(nodes.get('roleList').childNodes.length, 1);
    callbacks.autoSync({ ok: false, code: 'AUTH_REQUIRED', error: EXPIRED_MESSAGE });
    assert.equal(nodes.get('login').hidden, false);
    assert.equal(nodes.get('login').textContent, 'Reconnect Discord');
    assert.equal(nodes.get('lastSync').style.color, '#ff8f9b');
    assert.equal(nodes.get('state').textContent, 'Discord connection expired');
    assert.equal(calls.login, 0);
  }
});
