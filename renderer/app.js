const $ = id => document.getElementById(id);
let installationId;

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
    $('results').append(row);
  }
}

function message(text, error = false) {
  $('lastSync').textContent = text;
  $('lastSync').style.color = error ? '#ff8f9b' : '';
}
function showProfile(profile) {
  const connected = Boolean(profile);
  const box = $('discordProfile');
  box.querySelector('strong').textContent = profile ? profile.name : 'Not connected';
  box.querySelector('small').textContent = profile ? 'Verified Virtuous Discord member' : 'Only Virtuous members can synchronise.';
  $('roleList').replaceChildren(...(profile?.roles || []).map(role => {
    const badge = document.createElement('span'); badge.textContent = role.name; return badge;
  }));
  $('login').hidden = connected;
  $('logout').hidden = !connected;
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
  showProfile(config.profile);
  await scan();
  if (config.profile) message('Watching addon files for changes every two minutes.');
}
$('browse').onclick = async () => {
  const root = await window.virtuous.chooseWow();
  if (root) { $('wowRoot').value = root; await scan(); }
};
$('login').onclick = async () => {
  $('login').disabled = true; message('Complete the Discord login in your browser…');
  try {
    await window.virtuous.saveConfig({ wowRoot: $('wowRoot').value, installationId });
    const profile = await window.virtuous.discordLogin(); showProfile(profile);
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
  $('sync').disabled = true; $('results').replaceChildren(); message('Synchronising…');
  try {
    await window.virtuous.saveConfig({ wowRoot: $('wowRoot').value, installationId });
    const results = await window.virtuous.sync();
    showResults(results);
    message(`Completed at ${new Date().toLocaleTimeString()}. Use /reload in WoW to import the latest data.`);
    $('state').textContent = 'Ready for /reload'; $('state').className = 'pill ok';
  } catch (error) { message(error.message, true); }
  finally { $('sync').disabled = false; }
};
window.virtuous.onAutoSync(event => {
  if (!event.ok) { message(`Automatic sync: ${event.error}`, true); return; }
  showResults(event.results);
  message(`Automatically synchronised at ${new Date(event.at).toLocaleTimeString()}. Use /reload in WoW to import the latest data.`);
  $('state').textContent = 'Ready for /reload';
  $('state').className = 'pill ok';
});
init().catch(error => message(error.message, true));

