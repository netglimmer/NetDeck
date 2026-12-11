'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('ipopDesktop', {
  isDesktop: true,
  /* File.path 在新版 Electron 中已移除，粘贴/拖入的本地文件只能经 webUtils 取回路径。 */
  getPathForFile: file => {
    try { return webUtils.getPathForFile(file) || ''; } catch { return ''; }
  },
  minimize: () => ipcRenderer.send('window:minimize'),
  toggleMaximize: () => ipcRenderer.send('window:toggle-maximize'),
  close: () => ipcRenderer.send('window:close'),
  isMaximized: () => ipcRenderer.invoke('window:is-maximized'),
  getInfo: () => ipcRenderer.invoke('app:info'),
  /* 渲染层没有文件系统权限；错误只写本地日志，不包含网络数据或凭据。 */
  logError: payload => ipcRenderer.send('app:log-error', payload),
  onLanimTrayAlert: callback => {
    if (typeof callback !== 'function') return () => {};
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('lanim:tray-alert', handler);
    return () => ipcRenderer.removeListener('lanim:tray-alert', handler);
  },
  clearLanimTrayAlert: detail => ipcRenderer.send('lanim:attention-clear', detail || {}),
  onMaximized: callback => {
    if (typeof callback !== 'function') return () => {};
    const handler = (_event, value) => callback(!!value);
    ipcRenderer.on('window:maximized', handler);
    return () => ipcRenderer.removeListener('window:maximized', handler);
  }
});

contextBridge.exposeInMainWorld('ipopReal', {
  isReal: true,
  invoke: (method, params) => ipcRenderer.invoke('real:invoke', String(method || ''), params || {}),
  onEvent: callback => {
    if (typeof callback !== 'function') return () => {};
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('real:event', handler);
    return () => ipcRenderer.removeListener('real:event', handler);
  }
});
