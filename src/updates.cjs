'use strict';

const CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
const CHECK_DELAY_MS = 15_000;
const INSTALL_DELAY_MS = 60_000;

function configureUpdateAuthentication(autoUpdater, settings, now = Date.now()) {
  const valid = /^[A-Za-z0-9_-]{43}$/.test(settings.token || '')
    && /^[A-Za-z0-9_-]{8,128}$/.test(settings.installationId || '')
    && (!settings.expiresAt || Date.parse(settings.expiresAt) > now);
  autoUpdater.requestHeaders = valid ? {
    Authorization: `Bearer ${settings.token}`,
    'x-virtuous-installation-id': settings.installationId,
  } : {};
  return valid;
}

function createUpdateController({ app, autoUpdater, publish = () => {}, beforeCheck = async () => false, beforeInstall = async () => {}, shouldInstallAutomatically = () => false, platform = process.platform, portable = Boolean(process.env.PORTABLE_EXECUTABLE_FILE), timers = globalThis }) {
  const enabled = app.isPackaged && platform === 'win32' && !portable;
  let state = { status: enabled ? 'idle' : 'disabled', version: app.getVersion() };
  let checkTimer;
  let interval;
  let installTimer;
  let generation = 0;
  let checkResult;
  let suspended = false;
  const update = patch => { state = { ...state, ...patch }; publish({ ...state }); };
  const unavailable = () => update({ status: 'error', message: 'Updates are temporarily unavailable. We will check again automatically.' });

  if (enabled) {
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.allowPrerelease = false;
    autoUpdater.allowDowngrade = false;
    autoUpdater.disableWebInstaller = true;
    autoUpdater.disableDifferentialDownload = true;
    autoUpdater.on('checking-for-update', () => { if (!suspended) update({ status: 'checking', message: '' }); });
    autoUpdater.on('update-not-available', () => { if (!suspended) update({ status: 'current', message: '' }); });
    autoUpdater.on('update-available', info => { if (!suspended) update({ status: 'downloading', nextVersion: info.version, percent: 0, message: '' }); });
    autoUpdater.on('download-progress', progress => { if (!suspended) update({ status: 'downloading', percent: Math.max(0, Math.min(100, Math.floor(Number(progress.percent) || 0))) }); });
    autoUpdater.on('update-downloaded', info => {
      if (suspended) return;
      update({ status: 'ready', nextVersion: info.version, percent: 100, message: '' });
      scheduleInstall();
    });
    autoUpdater.on('error', () => { if (!suspended) unavailable(); });
  }

  async function check() {
    if (!enabled || ['checking', 'downloading', 'ready', 'installing'].includes(state.status)) return { ...state };
    update({ status: 'checking', message: '' });
    const checkingGeneration = generation;
    try {
      const authenticated = await beforeCheck();
      if (checkingGeneration !== generation) return { ...state };
      if (!authenticated) {
        suspended = true;
        update({ status: 'auth-required', message: '', nextVersion: undefined, percent: undefined });
        return { ...state };
      }
      suspended = false;
      autoUpdater.autoInstallOnAppQuit = true;
      checkResult = await autoUpdater.checkForUpdates();
      if (checkingGeneration !== generation) checkResult?.cancellationToken?.cancel();
    } catch { if (checkingGeneration === generation) unavailable(); }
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
    suspend() {
      generation++;
      suspended = true;
      checkResult?.cancellationToken?.cancel();
      autoUpdater.requestHeaders = {};
      autoUpdater.autoInstallOnAppQuit = false;
      if (installTimer) timers.clearTimeout(installTimer);
      installTimer = undefined;
      if (enabled) update({ status: 'auth-required', message: '', nextVersion: undefined, percent: undefined });
    },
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

module.exports = { createUpdateController, configureUpdateAuthentication, CHECK_INTERVAL_MS, CHECK_DELAY_MS, INSTALL_DELAY_MS };

