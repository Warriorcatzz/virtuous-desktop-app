'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { createBackgroundSettings } = require('../src/background.cjs');

function fixture(options = {}, initial = {}) {
  let config = { ...initial };
  const calls = [];
  let enabled = false;
  const app = {
    isPackaged: true,
    setLoginItemSettings(value) { calls.push(value); enabled = value.openAtLogin; },
    getLoginItemSettings: () => ({ executableWillLaunchAtLogin: enabled }),
  };
  const settings = createBackgroundSettings({ app, platform: 'win32', portable: false, executable: 'C:\\Users\\A Person\\Virtuous Companion.exe', loadConfig: async () => config, saveConfig: async patch => { config = { ...config, ...patch }; }, ...options });
  return { settings, calls, disableInWindows: () => { enabled = false; } };
}

test('first installed launch enables quiet Windows startup and background by default', async () => {
  const f = fixture();
  const state = await f.settings.initialize();
  assert.equal(state.startWithWindows, true);
  assert.equal(state.keepRunningInBackground, true);
  assert.equal(f.calls[0].name, 'dk.virtuous.companion');
  assert.deepEqual(f.calls[0].args, ['--startup']);
  assert.equal(f.calls[0].path, 'C:\\Users\\A Person\\Virtuous Companion.exe');
});

test('later launches respect disabling startup through Windows', async () => {
  const f = fixture(); await f.settings.initialize(); f.disableInWindows();
  const state = await f.settings.initialize();
  assert.equal(state.startWithWindows, false);
  assert.equal(f.calls.length, 1);
});

test('both startup and close-to-tray preferences can be turned off and persist', async () => {
  const f = fixture(); await f.settings.initialize();
  const state = await f.settings.set({ startWithWindows: false, keepRunningInBackground: false });
  assert.equal(state.startWithWindows, false);
  assert.equal(state.keepRunningInBackground, false);
  await f.settings.initialize();
  assert.equal(f.calls.length, 2);
});

test('portable and development launches never register Windows startup', async () => {
  for (const options of [{ portable: true }, { platform: 'linux' }, { app: { isPackaged: false } }]) {
    const f = fixture(options);
    await f.settings.initialize();
    const state = await f.settings.set({ startWithWindows: true });
    assert.equal(state.startupAvailable, false);
    assert.equal(f.calls.length, 0);
  }
});
