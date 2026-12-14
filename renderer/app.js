const $ = id => document.getElementById(id);
let installationId;
let connection = { profile: null, expiresAt: null, authRequired: false };

function showUpdate(state) {
  const status = state.status;
  const labels = {
    idle: 'Updates download automatically and apply while the app runs in the tray.',
    checking: 'Checking for updates…',
    current: 'You have the latest version. Updates are checked automatically.',
    downloading: `Downloading version ${state.nextVersion || ''}… ${state.percent || 0}%`,
    ready: `Version ${state.nextVersion || ''} is ready. Close the window to update quietly in the tray, or restart now.`,
    installing: 'Finishing sync and restarting to install the update…',
    error: state.message || 'Updates are temporarily unavailable. We will try again automatically.',
    disabled: 'Automatic updates are available in the installed Windows app.',
    'auth-required': 'Connect Discord to enable automatic updates.',
  };
  $('updateStatus').textContent = labels[status] || labels.idle;
  $('checkUpdate').hidden = status === 'disabled';
  $('checkUpdate').disabled = ['checking', 'downloading', 'ready', 'installing'].includes(status);
  $('installUpdate').hidden = !['ready', 'installing'].includes(status);
  $('installUpdate').disabled = status === 'installing';
}
$('checkUpdate').onclick = async () => {
  $('checkUpdate').disabled = true;
  try { showUpdate(await window.virtuous.checkForUpdates()); }
  catch { showUpdate({ status: 'error' }); }
};
$('installUpdate').onclick = async () => {
  $('installUpdate').disabled = true;
  try { showUpdate(await window.virtuous.installUpdate()); }
  catch { showUpdate({ status: 'error' }); }
};
window.virtuous.onUpdateState(showUpdate);

function showBackground(preferences) {
  $('startWithWindows').checked = preferences.startWithWindows;
  $('startWithWindows').disabled = !preferences.startupAvailable;
  $('keepRunningInBackground').checked = preferences.keepRunningInBackground;
  $('backgroundStatus').textContent = preferences.startupAvailable
    ? 'Changes are saved automatically.'
    : 'Windows startup is available in the installed app.';
}
for (const id of ['startWithWindows', 'keepRunningInBackground']) {
  $(id).onchange = async () => {
    const checked = $(id).checked;
    $(id).disabled = true;
    try { showBackground(await window.virtuous.setBackgroundSettings({ [id]: checked })); }
    catch (error) { $(id).checked = !checked; $('backgroundStatus').textContent = error.message; }
    finally { $(id).disabled = false; }
  };
}

function showResults(results) {
  $('results').replaceChildren();
  for (const item of results) {
    const row = document.createElement('li');
    row.textContent = `${item.uploaded} uploaded - ${item.acknowledged} acknowledged - ${item.received} tickets and ${item.raids || 0} raids prepared for /reload`;
    if (item.professionSync) row.textContent += ` - ${item.professionSync.skills.uploaded} profession skills and ${item.professionSync.recipes.uploaded} recipe scans uploaded`;
    $('results').append(row);
    for (const notice of item.notices || []) {
      const warning = document.createElement('li'); warning.textContent = notice; $('results').append(warning);
    }
  }
}

function showSyncOutcome(results, at, automatic = false) {
  const outcome = window.VirtuousSyncStatus.syncOutcome(results, at, automatic);
  message(outcome.text, outcome.error);
  $('state').textContent = outcome.state;
  $('state').className = outcome.className;
}

function message(text, error = false) {
  $('lastSync').textContent = text;
  $('lastSync').style.color = error ? '#ff8f9b' : '';
}
function showProfile(profile, expiresAt = null, authRequired = false) {
  connection = { profile, expiresAt, authRequired };
  const status = window.VirtuousSessionStatus.connectionStatus(connection);
  const connected = status.status === 'connected';
  const box = $('discordProfile');
  box.querySelector('strong').textContent = profile ? profile.name : 'Not connected';
  box.querySelector('small').textContent = status.description;
  $('roleList').replaceChildren(...(connected ? profile?.roles || [] : []).map(role => {
    const badge = document.createElement('span'); badge.textContent = role.name; return badge;
  }));
  $('login').hidden = connected;
  $('login').textContent = status.loginLabel;
  $('logout').hidden = !profile;
}
function showExpiredConnection() {
  showProfile(connection.profile, connection.expiresAt, true);
  message(window.VirtuousSessionStatus.EXPIRED_MESSAGE, true);
  $('state').textContent = 'Discord connection expired';
  $('state').className = 'pill';
}
async function scan() {
  const root = $('wowRoot').value; if (!root) return;
  const result = await window.virtuous.scanWow(root);
  $('scan').textContent = result.running ? `WoW is running · ${result.files.length} addon file(s) found` : `WoW closed · ${result.files.length} addon file(s) found`;
  $('state').textContent = result.files.length ? 'Addon found' : 'Waiting for addon';
  $('state').className = result.files.length ? 'pill ok' : 'pill';
}
async function init() {
  $('version').textContent = `v${await window.virtuous.getVersion()}`;
  showUpdate(await window.virtuous.getUpdateState());
  showBackground(await window.virtuous.getBackgroundSettings());
  const config = await window.virtuous.getConfig();
  installationId = config.installationId;
  $('wowRoot').value = config.wowRoot;
  showProfile(config.profile, config.expiresAt);
  await scan();
  if (window.VirtuousSessionStatus.connectionStatus(connection).status === 'auth-required') showExpiredConnection();
  else if (config.profile) message('Watching addon files for changes every two minutes.');
}
$('browse').onclick = async () => {
  const root = await window.virtuous.chooseWow();
  if (root) { $('wowRoot').value = root; await scan(); }
};
$('login').onclick = async () => {
  $('login').disabled = true; message('Complete the Discord login in your browser…');
  try {
    await window.virtuous.saveConfig({ wowRoot: $('wowRoot').value, installationId });
    const profile = await window.virtuous.discordLogin();
    const config = await window.virtuous.getConfig(); showProfile(profile, config.expiresAt);
    message(`Connected as ${profile.name}.`); $('state').textContent = 'Discord connected'; $('state').className = 'pill ok';
  } catch (error) { message(error.message, true); }
  finally { $('login').disabled = false; }
};
$('logout').onclick = async () => {
  $('logout').disabled = true;
  try { await window.virtuous.discordLogout(); showProfile(null); message('Discord disconnected.'); $('state').textContent = 'Not connected'; $('state').className = 'pill'; }
  catch (error) { message(error.message, true); }
  finally { $('logout').disabled = false; }
};
$('sync').onclick = async () => {
  if (window.VirtuousSessionStatus.connectionStatus(connection).status === 'auth-required') { showExpiredConnection(); return; }
  $('sync').disabled = true; $('results').replaceChildren(); message('Synchronising…');
  try {
    await window.virtuous.saveConfig({ wowRoot: $('wowRoot').value, installationId });
    const results = await window.virtuous.sync();
    showResults(results);
    showSyncOutcome(results, new Date().toISOString());
  } catch (error) {
    if (/Discord connection expired|Reconnect Discord/.test(error.message)) showExpiredConnection();
    else message(error.message, true);
  }
  finally { $('sync').disabled = false; }
};
window.virtuous.onAutoSync(event => {
  if (!event.ok) {
    if (event.code === 'AUTH_REQUIRED' || /Discord connection expired|Reconnect Discord/.test(event.error)) showExpiredConnection();
    else message(`Automatic sync: ${event.error}`, true);
    return;
  }
  showResults(event.results);
  showSyncOutcome(event.results, event.at, true);
});
init().catch(error => message(error.message, true));
