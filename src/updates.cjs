'use strict';

const CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
const CHECK_DELAY_MS = 15_000;
const INSTALL_DELAY_MS = 60_000;

function createUpdateController({ app, autoUpdater, publish = () => {}, beforeInstall = async () => {}, shouldInstallAutomatically = () => false, platform = process.platform, portable = Boolean(process.env.PORTABLE_EXECUTABLE_FILE), timers = globalThis }) {
  const enabled = app.isPackaged && platform === 'win32' && !portable;
  let state = { status: enabled ? 'idle' : 'disabled', version: app.getVersion() };
  let checkTimer;
  let interval;
  let installTimer;
  const update = patch => { state = { ...state, ...patch }; publish({ ...state }); };
  const unavailable = () => update({ status: 'error', message: 'Updates are temporarily unavailable. We will check again automatically.' });

  if (enabled) {
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.allowPrerelease = false;
    autoUpdater.allowDowngrade = false;
    autoUpdater.disableWebInstaller = true;
    autoUpdater.on('checking-for-update', () => update({ status: 'checking', message: '' }));
    autoUpdater.on('update-not-available', () => update({ status: 'current', message: '' }));
    autoUpdater.on('update-available', info => update({ status: 'downloading', nextVersion: info.version, percent: 0, message: '' }));
    autoUpdater.on('download-progress', progress => update({ status: 'downloading', percent: Math.max(0, Math.min(100, Math.floor(Number(progress.percent) || 0))) }));
    autoUpdater.on('update-downloaded', info => {
      update({ status: 'ready', nextVersion: info.version, percent: 100, message: '' });
      scheduleInstall();
    });
    autoUpdater.on('error', unavailable);
  }

  async function check() {
    if (!enabled || ['checking', 'downloading', 'ready', 'installing'].includes(state.status)) return { ...state };
    update({ status: 'checking', message: '' });
    try { await autoUpdater.checkForUpdates(); } catch { unavailable(); }
    return { ...state };
  }

  async function install() {
    if (!enabled || state.status !== 'ready') return { ...state };
    update({ status: 'installing', message: '' });
    try {
      await beforeInstall();
      autoUpdater.quitAndInstall(true, true);
    } catch { unavailable(); }
    return { ...state };
  }

  function scheduleInstall() {
    if (installTimer) timers.clearTimeout(installTimer);
    installTimer = timers.setTimeout(async () => {
      installTimer = undefined;
      if (state.status !== 'ready') return;
      if (shouldInstallAutomatically()) await install();
      else scheduleInstall();
    }, INSTALL_DELAY_MS);
    installTimer?.unref?.();
  }

  return {
    getState: () => ({ ...state }),
    check,
    start() {
      if (!enabled || interval) return;
      checkTimer = timers.setTimeout(() => void check(), CHECK_DELAY_MS);
      interval = timers.setInterval(() => void check(), CHECK_INTERVAL_MS);
      checkTimer?.unref?.();
      interval?.unref?.();
    },
    stop() {
      if (checkTimer) timers.clearTimeout(checkTimer);
      if (interval) timers.clearInterval(interval);
      if (installTimer) timers.clearTimeout(installTimer);
      checkTimer = interval = installTimer = undefined;
    },
    install,
  };
}

module.exports = { createUpdateController, CHECK_INTERVAL_MS, CHECK_DELAY_MS, INSTALL_DELAY_MS };
