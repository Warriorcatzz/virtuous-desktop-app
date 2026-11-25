'use strict';

// CI-only end-to-end check: launch the previous installed release, download this
// build through its real updater, then use the normal Restart and update button.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const { execFileSync } = require('node:child_process');
const { _electron } = require('playwright-core');
const { extractFile } = require('@electron/asar');

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

(async () => {
  if (process.env.GITHUB_ACTIONS !== 'true' || process.platform !== 'win32') throw new Error('Run this installer test only on a disposable Windows GitHub runner.');
  const installDir = path.resolve(process.env.VIRTUOUS_UPGRADE_DIR || '');
  const runnerTemp = path.resolve(process.env.RUNNER_TEMP);
  if (!installDir.startsWith(`${runnerTemp}${path.sep}`)) throw new Error('Upgrade test installation must be inside RUNNER_TEMP.');
  const executable = path.join(installDir, 'Virtuous Companion.exe');
  const releaseDir = path.resolve(__dirname, '../release');
  const expectedVersion = require('../package.json').version;
  const allowed = new Set(['latest.yml', 'Virtuous-Companion-Setup.exe', 'Virtuous-Companion-Setup.exe.blockmap']);
  const server = http.createServer(async (req, res) => {
    const name = new URL(req.url, 'http://localhost').pathname.slice(1);
    if (!allowed.has(name)) { res.writeHead(404).end(); return; }
    try {
      const content = await fs.readFile(path.join(releaseDir, name));
      res.writeHead(200, { 'Content-Length': content.length, 'Cache-Control': 'no-store' });
      res.end(content);
    } catch { res.writeHead(500).end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let application;
  try {
    // Keep unpublished CI artifacts local; the public GitHub feed is separately
    // tested against the released assets. Hash and installer verification stay on.
    await fs.writeFile(path.join(installDir, 'resources/app-update.yml'), `provider: generic\nurl: http://127.0.0.1:${server.address().port}\nupdaterCacheDirName: virtuous-upgrade-ci\n`);
    application = await _electron.launch({ executablePath: executable, timeout: 60_000 });
    const page = await application.firstWindow();
    await page.locator('#version').filter({ hasText: /^v\d/ }).waitFor();
    const oldVersion = (await page.locator('#version').textContent()).slice(1);
    assert.notEqual(oldVersion, expectedVersion, 'Upgrade requires a previous release');
    const userData = await application.evaluate(({ app }) => app.getPath('userData'));
    const installationId = await page.evaluate(async () => {
      const config = await window.virtuous.getConfig();
      await window.virtuous.saveConfig({ wowRoot: 'C:\\Virtuous Upgrade Check', installationId: config.installationId });
      await window.virtuous.setBackgroundSettings({ startWithWindows: true, keepRunningInBackground: true });
      return config.installationId;
    });
    await page.getByRole('button', { name: 'Check for updates', exact: true }).click();
    const restart = page.getByRole('button', { name: 'Restart and update', exact: true });
    await restart.waitFor({ state: 'visible', timeout: 120_000 });
    assert.match(await page.locator('#updateStatus').textContent(), new RegExp(`Version ${expectedVersion.replaceAll('.', '\\.')} is ready`));
    const closed = application.waitForEvent('close', { timeout: 60_000 });
    await restart.click();
    await closed;
    application = null;
    let installedVersion;
    for (let attempt = 0; attempt < 120; attempt++) {
      try { installedVersion = JSON.parse(extractFile(path.join(installDir, 'resources/app.asar'), 'package.json').toString()).version; } catch { /* Installer is replacing files. */ }
      if (installedVersion === expectedVersion) break;
      await wait(1_000);
    }
    assert.equal(installedVersion, expectedVersion, 'Downloaded update must replace the installed app');
    const config = JSON.parse(await fs.readFile(path.join(userData, 'config.json'), 'utf8'));
    assert.equal(config.installationId, installationId);
    assert.equal(config.wowRoot, 'C:\\Virtuous Upgrade Check');
    assert.equal(config.startWithWindows, true);
    assert.equal(config.keepRunningInBackground, true);
    console.log(JSON.stringify({ previousVersion: oldVersion, installedVersion, downloadedThroughUpdater: true, settingsPreserved: true }));
    // Give the silent installer time to finish its registry writes and relaunch.
    await wait(5_000);
  } finally {
    if (application) await application.close().catch(() => {});
    await new Promise(resolve => server.close(resolve));
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Get-Process | Where-Object { $_.Path -eq $env:VIRTUOUS_UPGRADE_EXE } | Stop-Process -Force'], { env: { ...process.env, VIRTUOUS_UPGRADE_EXE: executable }, windowsHide: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
