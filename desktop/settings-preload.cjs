'use strict';
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('quizSettings', Object.freeze({
  load: () => ipcRenderer.invoke('settings:load'),
  save: value => ipcRenderer.invoke('settings:save', value),
  forget: provider => ipcRenderer.invoke('settings:forget', provider),
  openKeyPage: provider => ipcRenderer.invoke('settings:key-page', provider),
  close: () => ipcRenderer.invoke('settings:close'),
}));
