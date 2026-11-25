'use strict';

const STARTUP_DELAY_MS = 60_000;
const LOGIN_ITEM_NAME = 'dk.virtuous.companion';

function createBackgroundSettings({ app, loadConfig, saveConfig, platform = process.platform, portable = Boolean(process.env.PORTABLE_EXECUTABLE_FILE), executable = process.execPath }) {
  const available = app.isPackaged && platform === 'win32' && !portable;
  const loginOptions = { path: executable, args: ['--startup'] };
  async function get() {
    const config = await loadConfig();
    return {
      startupAvailable: available,
      startWithWindows: available && app.getLoginItemSettings(loginOptions).executableWillLaunchAtLogin,
      keepRunningInBackground: config.keepRunningInBackground !== false,
    };
  }
  async function set(input) {
    const patch = {};
    if (typeof input?.startWithWindows === 'boolean' && available) {
      app.setLoginItemSettings({ ...loginOptions, name: LOGIN_ITEM_NAME, openAtLogin: input.startWithWindows, enabled: input.startWithWindows });
      patch.startWithWindows = input.startWithWindows;
    }
    if (typeof input?.keepRunningInBackground === 'boolean') patch.keepRunningInBackground = input.keepRunningInBackground;
    if (Object.keys(patch).length) await saveConfig(patch);
    return get();
  }
  async function initialize() {
    const config = await loadConfig();
    // Set the default once. Later launches respect changes made in Windows Startup Apps.
    if (available && config.startWithWindows === undefined) await set({ startWithWindows: true });
    return get();
  }
  return { get, set, initialize };
}

module.exports = { createBackgroundSettings, STARTUP_DELAY_MS, LOGIN_ITEM_NAME };
