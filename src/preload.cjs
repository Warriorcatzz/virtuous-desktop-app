'use strict';
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('virtuous', {
  getVersion: () => ipcRenderer.invoke('app:version'),
  getUpdateState: () => ipcRenderer.invoke('updates:state'),
  checkForUpdates: () => ipcRenderer.invoke('updates:check'),
  installUpdate: () => ipcRenderer.invoke('updates:install'),
  onUpdateState: callback => ipcRenderer.on('updates:state', (_event, value) => callback(value)),
  getBackgroundSettings: () => ipcRenderer.invoke('background:get'),
  setBackgroundSettings: input => ipcRenderer.invoke('background:set', input),
  getConfig: () => ipcRenderer.invoke('config:get'),
  saveConfig: input => ipcRenderer.invoke('config:save', input),
  chooseWow: () => ipcRenderer.invoke('wow:choose'),
  scanWow: root => ipcRenderer.invoke('wow:scan', root),
  discordLogin: () => ipcRenderer.invoke('auth:login'),
  discordLogout: () => ipcRenderer.invoke('auth:logout'),
  sync: () => ipcRenderer.invoke('sync:run'),
  onAutoSync: callback => ipcRenderer.on('sync:auto-result', (_event, value) => callback(value)),
});
