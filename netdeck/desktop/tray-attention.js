'use strict';

const electron = (() => {
  try { return require('electron'); } catch { return null; }
})();

const MAX_ALERTS = 20;
const FLASH_INTERVAL = 650;

function compactText(value, limit) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, limit || 80);
}

function messagePreview(data) {
  if (data.msgType === 'image') return '[图片]';
  if (data.msgType === 'file') return '[文件] ' + compactText(data.fileName, 60);
  if (data.msgType === 'code') return '[代码] ' + compactText(data.content, 60);
  return compactText(data.content, 80) || '[消息]';
}

function alertKey(alert) {
  return [alert.kind, alert.groupId || '', alert.contactFingerprint || '', alert.contactIP, alert.messageId || alert.transferId || alert.clipboardId || ''].join(':');
}

function matchesAlert(alert, detail) {
  if (!detail || typeof detail !== 'object' || Object.keys(detail).length === 0) return true;
  if (detail.kind && detail.kind !== alert.kind) return false;
  if (detail.groupId && detail.groupId !== alert.groupId) return false;
  if (detail.contactFingerprint && detail.contactFingerprint !== alert.contactFingerprint) return false;
  if (detail.contactIP && detail.contactIP !== alert.contactIP) return false;
  if (detail.messageId && detail.messageId !== alert.messageId) return false;
  if (detail.transferId && detail.transferId !== alert.transferId) return false;
  if (detail.clipboardId && detail.clipboardId !== alert.clipboardId) return false;
  return true;
}

class TrayAttention {
  constructor(options) {
    const opts = options || {};
    this.getTray = opts.getTray || (() => null);
    this.getWindow = opts.getWindow || (() => null);
    this.normalIconPath = opts.normalIconPath || '';
    this.alertIconPath = opts.alertIconPath || '';
    this.imageFactory = opts.imageFactory || (file => electron && electron.nativeImage
      ? electron.nativeImage.createFromPath(file) : null);
    this.menuFactory = opts.menuFactory || (template => ({ template }));
    this.baseMenuFactory = typeof opts.baseMenuFactory === 'function' ? opts.baseMenuFactory : () => [];
    this.baseTooltip = opts.baseTooltip || 'NetDeck — Network Engineering Suite';
    this.onOpen = typeof opts.onOpen === 'function' ? opts.onOpen : null;
    this.onError = typeof opts.onError === 'function' ? opts.onError : null;
    this.icons = {};
    this.alerts = [];
    this.pending = null;
    this.flashTimer = null;
    this.flashVisible = false;
    this.activating = false;
    this.boundWindow = null;
    this.onWindowFocus = () => this.refresh();
    this.onWindowBlur = () => this.refresh();
  }

  currentTray() {
    try {
      const tray = this.getTray();
      return tray && !tray.isDestroyed() ? tray : null;
    } catch {
      return null;
    }
  }

  currentWindow() {
    try {
      const win = this.getWindow();
      return win && !win.isDestroyed() ? win : null;
    } catch {
      return null;
    }
  }

  bindWindow(win) {
    if (this.boundWindow === win) return;
    if (this.boundWindow && typeof this.boundWindow.removeListener === 'function') {
      this.boundWindow.removeListener('focus', this.onWindowFocus);
      this.boundWindow.removeListener('blur', this.onWindowBlur);
    }
    this.boundWindow = win;
    if (win && typeof win.on === 'function') {
      win.on('focus', this.onWindowFocus);
      win.on('blur', this.onWindowBlur);
    }
  }

  windowFocused(win) {
    try { return !!(win && typeof win.isFocused === 'function' && win.isFocused()); }
    catch { return false; }
  }

  windowNeedsAttention(win) {
    if (!win) return true;
    try {
      if (typeof win.isMinimized === 'function' && win.isMinimized()) return true;
      if (typeof win.isVisible === 'function' && !win.isVisible()) return true;
    } catch { }
    return !this.windowFocused(win);
  }

  reportError(error) {
    if (!this.onError) return;
    try { this.onError(error && error.message ? error.message : String(error)); } catch { }
  }

  icon(name) {
    if (Object.prototype.hasOwnProperty.call(this.icons, name)) return this.icons[name];
    const file = name === 'alert' ? this.alertIconPath : this.normalIconPath;
    if (!file) { this.icons[name] = null; return null; }
    try {
      const image = this.imageFactory(file);
      if (!image || image.isEmpty()) throw new Error('tray ' + name + ' icon is empty');
      this.icons[name] = image;
    } catch (error) {
      this.icons[name] = null;
      this.reportError(error);
    }
    return this.icons[name];
  }

  applyIcon(alert) {
    const tray = this.currentTray();
    if (!tray) return;
    const image = this.icon(alert ? 'alert' : 'normal');
    if (!image) return;
    try { tray.setImage(image); } catch (error) { this.reportError(error); }
  }

  startFlashing() {
    if (this.flashTimer || !this.alerts.length) return;
    this.flashVisible = true;
    this.applyIcon(true);
    this.flashTimer = setInterval(() => {
      this.flashVisible = !this.flashVisible;
      this.applyIcon(this.flashVisible);
    }, FLASH_INTERVAL);
    if (this.flashTimer.unref) this.flashTimer.unref();
  }

  stopFlashing(resetIcon) {
    if (this.flashTimer) clearInterval(this.flashTimer);
    this.flashTimer = null;
    this.flashVisible = false;
    if (resetIcon !== false) this.applyIcon(false);
  }

  contactNames() {
    return Array.from(new Set(this.alerts.map(alert => alert.name || alert.contactIP || '未知设备')));
  }

  tooltip() {
    if (!this.pending) return this.baseTooltip;
    const names = this.contactNames();
    if (names.length === 1) return compactText('NetDeck — ' + names[0] + ' 有新消息', 127);
    return compactText('NetDeck — ' + names.slice(0, 2).join('、') + ' 等 ' + names.length +
      ' 个会话有 ' + this.alerts.length + ' 条新消息', 127);
  }

  refreshMenu() {
    const tray = this.currentTray();
    if (!tray) return;
    const template = [];
    if (this.alerts.length) {
      template.push({ label: '局域网提醒（' + this.alerts.length + '）', enabled: false });
      for (const alert of this.alerts.slice(0, 6)) {
        const label = alert.name || alert.contactIP || '未知设备';
        template.push({
          label: '查看：' + compactText(label, 88),
          click: () => this.open(alert)
        });
      }
      template.push(
        { label: '忽略全部提醒', click: () => this.acknowledge() },
        { type: 'separator' }
      );
    }
    try {
      template.push(...this.baseMenuFactory());
      tray.setContextMenu(this.menuFactory(template));
    } catch (error) {
      this.reportError(error);
    }
  }

  showMenu() {
    const tray = this.currentTray();
    if (!tray) return false;
    this.refreshMenu();
    try {
      if (typeof tray.popUpContextMenu !== 'function') return false;
      tray.popUpContextMenu();
      return true;
    } catch (error) {
      this.reportError(error);
      return false;
    }
  }

  refresh() {
    const tray = this.currentTray();
    const win = this.currentWindow();
    this.bindWindow(win);
    if (!tray) {
      this.stopFlashing(false);
      return;
    }
    if (this.alerts.length && this.windowNeedsAttention(win)) this.startFlashing();
    else this.stopFlashing();
    try { tray.setToolTip(this.tooltip()); } catch (error) { this.reportError(error); }
    this.refreshMenu();
  }

  handleEvent(event) {
    const data = event && event.data ? event.data : null;
    if (!data) return false;
    if (event.type === 'lanim.message' && data.direction === 'incoming' && data.msgType !== 'system') {
      const contactIP = String(data.contactIP || data.from_ip || '').trim();
      if (!contactIP) return false;
      this.show({
        kind: 'message',
        contactIP,
        contactFingerprint: String(data.deviceId || data.contactFingerprint || ''),
        messageId: String(data.id || ''),
        name: String(data.from_user || contactIP),
        text: messagePreview(data),
        timestamp: Number(data.timestamp) || Date.now()
      });
      return true;
    }
    if (event.type === 'lanim.group-message' && data.direction === 'incoming') {
      const groupId = String(data.groupId || '').trim();
      if (!groupId) return false;
      this.show({
        kind: 'group-message',
        groupId,
        messageId: String(data.id || ''),
        contactIP: String(data.from_ip || ''),
        contactFingerprint: String(data.senderFingerprint || ''),
        name: String(data.groupName || '讨论组'),
        text: messagePreview(data),
        timestamp: Number(data.timestamp) || Date.now()
      });
      return true;
    }
    if (event.type === 'lanim.clipboard-request') {
      const clipboardId = String(data.id || '').trim();
      if (!clipboardId) return false;
      this.show({
        kind: 'clipboard',
        clipboardId,
        contactIP: String(data.from_ip || ''),
        contactFingerprint: String(data.senderFingerprint || ''),
        name: String(data.from_user || data.from_ip || '未知设备'),
        text: '请求写入 ' + (Number(data.length) || 0) + ' 个字符 · 需确认',
        preview: String(data.preview || ''),
        timestamp: Number(data.timestamp) || Date.now()
      });
      return true;
    }
    if (event.type === 'lanim.file-request') {
      const contactIP = String(data.contactIP || data.from_ip || '').trim();
      const transferId = String(data.transferId || '').trim();
      if (!contactIP || !transferId) return false;
      const fileName = compactText(data.fileName, 80);
      this.show({
        kind: 'file',
        contactIP,
        contactFingerprint: String(data.peerFingerprint || data.senderFingerprint || ''),
        transferId,
        fromIP: String(data.from_ip || contactIP),
        name: String(data.from_user || contactIP),
        fileName,
        text: fileName ? '发送文件 ' + fileName : '请求传输文件',
        fileSize: Number(data.fileSize) || 0,
        fileCount: Number(data.fileCount) || 1,
        isFolder: !!data.isFolder,
        fileHash: String(data.fileHash || ''),
        files: Array.isArray(data.files) ? data.files.slice(0, 1000) : [],
        timestamp: Number(data.timestamp) || Date.now()
      });
      return true;
    }
    return false;
  }

  show(alert) {
    if (!alert) return false;
    this.alerts = this.alerts.filter(item => alertKey(item) !== alertKey(alert));
    this.alerts.unshift(alert);
    if (this.alerts.length > MAX_ALERTS) this.alerts.length = MAX_ALERTS;
    this.pending = this.alerts[0] || null;
    this.refresh();
    return true;
  }

  open(alert) {
    const target = alert || this.pending;
    if (this.onOpen) {
      try { this.onOpen(); } catch (error) { this.reportError(error); }
    }
    return this.activate(target);
  }

  clear() {
    this.alerts = [];
    this.pending = null;
    this.stopFlashing();
    const tray = this.currentTray();
    if (!tray) return;
    try { tray.setToolTip(this.baseTooltip); } catch (error) { this.reportError(error); }
    this.refreshMenu();
  }

  afterChange() {
    this.pending = this.alerts[0] || null;
    this.refresh();
  }

  acknowledge(detail) {
    const before = this.alerts.length;
    this.alerts = this.alerts.filter(alert => !matchesAlert(alert, detail));
    if (this.alerts.length === before) return false;
    this.afterChange();
    return true;
  }

  ignore(detail) {
    return this.acknowledge(detail);
  }

  dispatch(alert) {
    const win = this.currentWindow();
    if (!win || !win.webContents || win.webContents.isDestroyed()) return;
    const send = () => {
      if (!win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
        win.webContents.send('lanim:tray-alert', alert);
      }
    };
    try {
      if (win.webContents.isLoadingMainFrame()) win.webContents.once('did-finish-load', send);
      else send();
    } catch {
      send();
    }
  }

  activate(alert) {
    const target = alert || this.pending;
    if (!target || !this.alerts.includes(target) || this.activating) return target || null;
    this.activating = true;
    setImmediate(() => { this.activating = false; });
    this.alerts = this.alerts.filter(item => item !== target);
    this.pending = this.alerts[0] || null;
    this.refresh();
    this.dispatch(target);
    return target;
  }
}

module.exports = { TrayAttention };
