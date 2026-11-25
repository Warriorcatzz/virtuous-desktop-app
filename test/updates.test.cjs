'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { EventEmitter } = require('node:events');
const { createUpdateController, configureUpdateAuthentication, CHECK_INTERVAL_MS, CHECK_DELAY_MS, INSTALL_DELAY_MS } = require('../src/updates.cjs');
const { releaseVersion } = require('../scripts/release-version.cjs');

function fixture(options = {}) {
  const updater = new EventEmitter();
  const states = [];
  let checks = 0, installs = 0;
  updater.checkForUpdates = async () => { checks++; updater.emit('update-not-available'); };
  updater.quitAndInstall = (silent, restart) => { assert.equal(silent, true); assert.equal(restart, true); installs++; };
  const controller = createUpdateController({ app: { isPackaged: true, getVersion: () => '0.8.1' }, autoUpdater: updater, platform: 'win32', portable: false, publish: state => states.push(state), beforeCheck: async () => true, ...options });
  return { updater, controller, states, get checks() { return checks; }, get installs() { return installs; } };
}

test('installed Windows app downloads stable updates automatically and installs on app quit', async () => {
  const f = fixture();
  await f.controller.check();
  assert.equal(f.checks, 1);
  assert.equal(f.updater.autoDownload, true);
  assert.equal(f.updater.autoInstallOnAppQuit, true);
  assert.equal(f.updater.allowPrerelease, false);
  assert.equal(f.updater.allowDowngrade, false);
  assert.equal(f.updater.disableDifferentialDownload, true);
  assert.equal(f.controller.getState().status, 'current');
});

test('development, portable and non-Windows apps never query or install updates', async () => {
  for (const options of [{ app: { isPackaged: false, getVersion: () => '0.8.0' } }, { portable: true }, { platform: 'linux' }]) {
    const f = fixture(options);
    await f.controller.check(); await f.controller.install();
    assert.equal(f.checks, 0); assert.equal(f.installs, 0);
    assert.equal(f.controller.getState().status, 'disabled');
  }
});

test('downloaded updates wait for active sync before a single restart', async () => {
  let finishSync;
  const f = fixture({ beforeInstall: () => new Promise(resolve => { finishSync = resolve; }) });
  f.updater.emit('update-available', { version: '0.8.2' });
  f.updater.emit('download-progress', { percent: 47.9 });
  assert.equal(f.controller.getState().percent, 47);
  await f.controller.install();
  assert.equal(f.installs, 0, 'cannot install an unfinished download');
  f.updater.emit('update-downloaded', { version: '0.8.2' });
  const installing = f.controller.install();
  await f.controller.install();
  assert.equal(f.installs, 0);
  finishSync(); await installing;
  assert.equal(f.installs, 1);
});

test('background checks never overlap a check, download or pending installation', async () => {
  const f = fixture();
  f.updater.checkForUpdates = () => new Promise(() => {});
  void f.controller.check();
  await f.controller.check();
  assert.equal(f.controller.getState().status, 'checking');
  f.updater.emit('update-downloaded', { version: '0.8.2' });
  await f.controller.check();
  assert.equal(f.controller.getState().status, 'ready');
});

test('offline failures remain nonfatal and can be retried', async () => {
  const f = fixture();
  f.updater.checkForUpdates = async () => { throw new Error('offline'); };
  await f.controller.check(); assert.equal(f.controller.getState().status, 'error');
  f.updater.checkForUpdates = async () => f.updater.emit('update-not-available');
  await f.controller.check(); assert.equal(f.controller.getState().status, 'current');
});

test('update scheduling is stopped cleanly on app quit', () => {
  const scheduled = [], cleared = [];
  const timers = { setTimeout: (_fn, delay) => { scheduled.push(delay); return 'startup'; }, setInterval: (_fn, delay) => { scheduled.push(delay); return 'periodic'; }, clearTimeout: id => cleared.push(id), clearInterval: id => cleared.push(id) };
  const f = fixture({ timers }); f.controller.start(); f.controller.start(); f.controller.stop();
  assert.deepEqual(scheduled, [CHECK_DELAY_MS, CHECK_INTERVAL_MS]);
  assert.deepEqual(cleared, ['startup', 'periodic']);
});

test('push builds receive monotonically increasing stable release versions', () => {
  assert.equal(releaseVersion('0.8.0', '1'), '0.8.1');
  assert.equal(releaseVersion('0.8.0', '2'), '0.8.2');
  assert.equal(releaseVersion('0.9.0', '20'), '0.9.20');
  for (const run of [0, -1, '1; echo unsafe', 65536]) assert.throws(() => releaseVersion('0.8.0', run));
  assert.throws(() => releaseVersion('0.8.1', 3));
});

test('ready updates apply automatically only after the window is hidden', async () => {
  let hidden = false;
  let scheduled;
  const timers = { setTimeout: (fn, delay) => { assert.equal(delay, INSTALL_DELAY_MS); scheduled = fn; return 'install'; }, clearTimeout() {} };
  const f = fixture({ timers, shouldInstallAutomatically: () => hidden });
  f.updater.emit('update-downloaded', { version: '0.8.2' });
  await scheduled();
  assert.equal(f.installs, 0, 'visible window defers automatic installation');
  hidden = true;
  await scheduled();
  assert.equal(f.installs, 1);
  assert.equal(f.controller.getState().status, 'installing');
});

test('quitting cancels pending automatic installation', () => {
  const cleared = [];
  const timers = { setTimeout: () => 'install', clearTimeout: id => cleared.push(id) };
  const f = fixture({ timers });
  f.updater.emit('update-downloaded', { version: '0.8.2' });
  f.controller.stop();
  assert.deepEqual(cleared, ['install']);
});

test('unpaired and expired sessions never query update metadata', async () => {
  for (const settings of [{}, { token: 'c'.repeat(43), installationId: 'valid-device-id', expiresAt: '2000-01-01T00:00:00Z' }]) {
    const f = fixture({ beforeCheck: async () => configureUpdateAuthentication(f.updater, settings) });
    await f.controller.check();
    assert.equal(f.checks, 0);
    assert.equal(f.controller.getState().status, 'auth-required');
    assert.deepEqual(f.updater.requestHeaders, {});
  }
});

test('missing credential hook fails closed', async () => {
  const f = fixture({ beforeCheck: undefined });
  await f.controller.check();
  assert.equal(f.checks, 0);
  assert.equal(f.controller.getState().status, 'auth-required');
});

test('paired session headers refresh before every metadata and installer check', async () => {
  const settings = { token: 'a'.repeat(43), installationId: 'valid-device-id', expiresAt: '2099-01-01T00:00:00Z' };
  const f = fixture({ beforeCheck: async () => configureUpdateAuthentication(f.updater, settings) });
  f.updater.checkForUpdates = async () => {
    assert.equal(f.updater.requestHeaders.Authorization, `Bearer ${settings.token}`);
    assert.equal(f.updater.requestHeaders['x-virtuous-installation-id'], settings.installationId);
    f.updater.emit('update-not-available');
  };
  await f.controller.check();
  settings.token = 'b'.repeat(43);
  await f.controller.check();
  assert.equal(f.controller.getState().status, 'current');
});

test('a new pairing enables checks after the unpaired state', async () => {
  let paired = false;
  const f = fixture({ beforeCheck: async () => paired });
  await f.controller.check();
  paired = true;
  await f.controller.check();
  assert.equal(f.checks, 1);
  assert.equal(f.controller.getState().status, 'current');
});

test('logout during credential loading prevents a stale update request', async () => {
  let allow;
  const f = fixture({ beforeCheck: () => new Promise(resolve => { allow = resolve; }) });
  const checking = f.controller.check();
  f.controller.suspend();
  allow(true);
  await checking;
  assert.equal(f.checks, 0);
  assert.equal(f.controller.getState().status, 'auth-required');
});

test('logout cancels the download and ignores late installer events', async () => {
  let cancelled = 0;
  const f = fixture();
  f.updater.checkForUpdates = async () => ({ cancellationToken: { cancel: () => cancelled++ } });
  await f.controller.check();
  f.controller.suspend();
  f.updater.emit('update-downloaded', { version: '0.8.2' });
  f.updater.emit('error', new Error('cancelled'));
  await f.controller.install();
  assert.equal(cancelled, 1);
  assert.equal(f.installs, 0);
  assert.equal(f.controller.getState().status, 'auth-required');
  assert.equal(f.updater.autoInstallOnAppQuit, false);
  assert.deepEqual(f.updater.requestHeaders, {});
});

