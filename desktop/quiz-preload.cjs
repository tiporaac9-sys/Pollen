'use strict';
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('quizDesktop', Object.freeze({
  openSettings: () => ipcRenderer.invoke('quiz:open-settings'),
}));
