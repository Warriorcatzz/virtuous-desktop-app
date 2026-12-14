'use strict';
const { app, BrowserWindow, dialog, ipcMain, safeStorage, shell, Tray, Menu, nativeImage } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { findSavedVariableFiles, syncFile, wowIsRunning } = require('./bridge.cjs');
const { validateAuthorizeAttempt, validateCompanionSession } = require('./auth.cjs');
const { createUpdateController, configureUpdateAuthentication } = require('./updates.cjs');
const { createBackgroundSettings, STARTUP_DELAY_MS } = require('./background.cjs');
const { syncChangedFiles } = require('./file-sync.cjs');
const { requireActiveSession } = require('./session-status.js');

let mainWindow;
let syncInFlight = null;
let updates;
let tray;
let background;
let backgroundEnabled = true;
const startupLaunch = process.argv.includes('--startup');
let quitting = false;
let quitApproved = false;
let quitWaiting = false;
const observedFiles = new Map();
const AUTO_SYNC_INTERVAL_MS = 2 * 60 * 1000;
const GUILD_API_URL = 'https://virtuous.dk';
const configPath = () => path.join(app.getPath('userData'), 'config.json');
async function loadConfig() {
  let stored = {}; try { stored = JSON.parse(await fs.readFile(configPath(), 'utf8')); } catch { /* First run. */ }
  let token = '';
  if (stored.token && safeStorage.isEncryptionAvailable()) try { token = safeStorage.decryptString(Buffer.from(stored.token, 'base64')); } catch { /* Re-authenticate. */ }
  return { wowRoot: stored.wowRoot || '', apiUrl: GUILD_API_URL, installationId: stored.installationId || crypto.randomUUID(), token, profile: stored.profile || null, expiresAt: stored.expiresAt || null, startWithWindows: stored.startWithWindows, keepRunningInBackground: stored.keepRunningInBackground !== false, resumeInBackground: stored.resumeInBackground === true };
}
async function saveConfig(input) {
  const current = await loadConfig(); const next = { ...current, ...input };
  const stored = { wowRoot: next.wowRoot, apiUrl: GUILD_API_URL, installationId: next.installationId, profile: next.profile || null, expiresAt: next.expiresAt || null, startWithWindows: next.startWithWindows, keepRunningInBackground: next.keepRunningInBackground, resumeInBackground: next.resumeInBackground };
  if (next.token) {
    if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows credential encryption is not available on this computer.');
    stored.token = safeStorage.encryptString(next.token).toString('base64');
  }
  await fs.mkdir(path.dirname(configPath()), { recursive: true });
  await fs.writeFile(configPath(), JSON.stringify(stored, null, 2), { encoding: 'utf8', mode: 0o600 });
  return next;
}
async function discordLogin() {
  const settings = await loadConfig();
  const startResponse = await fetch(new URL('/api/public/companion/auth/start', settings.apiUrl), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ installationId: settings.installationId }),
  });
  if (!startResponse.ok) throw new Error('Discord login is temporarily unavailable.');
  const attempt = validateAuthorizeAttempt(await startResponse.json());
  await shell.openExternal(attempt.authorizeUrl.toString());
  const deadline = Date.now() + attempt.expiresIn * 1000;
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 2000));
    const response = await fetch(new URL('/api/public/companion/auth/poll', settings.apiUrl), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pollToken: attempt.pollToken }),
    });
    const result = await response.json().catch(() => ({}));
    if (response.status === 202) continue;
    if (!response.ok) throw new Error(result.error === 'not_member' ? 'This Discord account is not a member of Virtuous.' : result.error === 'screening' ? 'Complete the Virtuous Discord membership screening first.' : 'Discord login was not completed.');
    const session = validateCompanionSession(result);
    await saveConfig({ token: session.sessionToken, profile: session.profile, expiresAt: session.expiresAt });
    void updates?.check();
    return session.profile;
  }
  throw new Error('Discord login expired. Please try again.');
}
async function discordLogout() {
  updates?.suspend();
  const settings = await loadConfig();
  if (settings.token) await fetch(new URL('/api/public/companion/auth/logout', settings.apiUrl), { method: 'POST', headers: { authorization: `Bearer ${settings.token}` } }).catch(() => {});
  await saveConfig({ token: '', profile: null, expiresAt: null });
}
async function fileFingerprint(file) {
  const stat = await fs.stat(file);
  return `${stat.size}:${stat.mtimeMs}`;
}
async function performSync({ automatic = false } = {}) {
  if (quitting) return [];
  if (syncInFlight) return syncInFlight;
  syncInFlight = (async () => {
    const settings = await loadConfig();
    requireActiveSession(settings);
    if (!settings.wowRoot || !settings.token) {
      if (automatic) return [];
      throw new Error('Choose the WoW folder and connect Discord first.');
    }
    const files = await findSavedVariableFiles(settings.wowRoot);
    if (!files.length) {
      if (automatic) return [];
      throw new Error('No Virtuous Companion SavedVariables found. Install the addon, log in once, then use /reload.');
    }
    const results = await syncChangedFiles(files, { ...settings, relayStateDir: path.join(app.getPath('userData'), 'relay-state') }, { automatic, observedFiles, fileFingerprint, syncFile });
    const refreshedProfile = results.find(result => result.profile)?.profile;
    if (refreshedProfile) await saveConfig({ profile: refreshedProfile });
    return results;
  })();
  try { return await syncInFlight; } finally { syncInFlight = null; }
}
async function automaticSync() {
  if (quitting) return;
  try {
    const results = await performSync({ automatic: true });
    if (results.length && mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('sync:auto-result', { ok: true, results, at: new Date().toISOString() });
  } catch (error) {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('sync:auto-result', { ok: false, error: error.message, code: error.code || null, at: new Date().toISOString() });
  }
}
function showWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) createWindow();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show(); mainWindow.focus();
}
function createTray() {
  const icon = nativeImage.createFromPath(path.join(__dirname, '..', 'build', 'icon.ico'));
  tray = new Tray(icon);
  tray.setToolTip('Virtuous Companion');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open Virtuous Companion', click: showWindow },
    { label: 'Synchronise now', click: () => void automaticSync() },
    { type: 'separator' },
    { label: 'Quit Virtuous Companion', click: () => app.quit() },
  ]));
  tray.on('double-click', showWindow);
}
function createWindow() {
  mainWindow = new BrowserWindow({ width: 980, height: 820, minWidth: 760, minHeight: 560, backgroundColor: '#090b10', webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true } });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', event => event.preventDefault());
  mainWindow.removeMenu(); mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  mainWindow.on('close', event => {
    if (!quitting && backgroundEnabled && tray) { event.preventDefault(); mainWindow.hide(); }
  });
}
const primaryInstance = app.requestSingleInstanceLock();
if (!primaryInstance) app.quit();
app.on('second-instance', (_event, argv) => {
  if (!argv.includes('--startup')) showWindow();
});
app.on('before-quit', event => {
  quitting = true;
  updates?.stop();
  if (syncInFlight && !quitApproved) {
    event.preventDefault();
    if (!quitWaiting) {
      quitWaiting = true;
      void syncInFlight.catch(() => {}).finally(() => { quitApproved = true; app.quit(); });
    }
  }
});
if (primaryInstance) app.whenReady().then(async () => {
  if (process.platform === 'win32') app.setAppUserModelId('dk.virtuous.companion');
  background = createBackgroundSettings({ app, loadConfig, saveConfig });
  const preferences = await background.initialize();
  backgroundEnabled = preferences.keepRunningInBackground;
  const config = await loadConfig();
  const launchQuietly = startupLaunch || (process.argv.includes('--updated') && config.resumeInBackground);
  if (config.resumeInBackground) await saveConfig({ resumeInBackground: false });
  const { autoUpdater } = require('electron-updater');
  updates = createUpdateController({
    app, autoUpdater,
    beforeCheck: async () => configureUpdateAuthentication(autoUpdater, await loadConfig()),
    publish: state => {
      if (state.status === 'error') quitting = false;
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('updates:state', state);
    },
    beforeInstall: async () => {
      quitting = true;
      if (syncInFlight) await syncInFlight.catch(() => {});
      await saveConfig({ resumeInBackground: !mainWindow || !mainWindow.isVisible() });
    },
    shouldInstallAutomatically: () => !quitting && (!mainWindow || !mainWindow.isVisible()),
  });
  ipcMain.handle('app:version', () => app.getVersion());
  ipcMain.handle('updates:state', () => updates.getState());
  ipcMain.handle('updates:check', () => updates.check());
  ipcMain.handle('updates:install', () => updates.install());
  ipcMain.handle('background:get', () => background.get());
  ipcMain.handle('background:set', async (_event, input) => {
    const preferences = await background.set(input);
    backgroundEnabled = preferences.keepRunningInBackground;
    return preferences;
  });
  ipcMain.handle('config:get', loadConfig);
  ipcMain.handle('config:save', (_event, input) => saveConfig(input));
  ipcMain.handle('wow:choose', async () => (await dialog.showOpenDialog({ properties: ['openDirectory'], title: 'Choose your World of Warcraft folder' })).filePaths[0] || null);
  ipcMain.handle('wow:scan', async (_event, wowRoot) => ({ running: await wowIsRunning(), files: await findSavedVariableFiles(wowRoot) }));
  ipcMain.handle('auth:login', discordLogin);
  ipcMain.handle('auth:logout', discordLogout);
  ipcMain.handle('sync:run', () => performSync());
  createTray();
  // Defer background work at sign-in; create the renderer only when opened.
  if (!launchQuietly) createWindow();
  setTimeout(() => {
    if (quitting) return;
    updates.start();
    void automaticSync();
    setInterval(automaticSync, AUTO_SYNC_INTERVAL_MS);
  }, launchQuietly ? STARTUP_DELAY_MS : 10_000);
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });

