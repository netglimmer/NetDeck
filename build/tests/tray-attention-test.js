'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { TrayAttention } = require('../../netdeck/desktop/tray-attention');

class FakeContents extends EventEmitter {
  constructor(loading) {
    super();
    this.loading = !!loading;
    this.destroyed = false;
    this.sent = [];
  }
  isDestroyed() { return this.destroyed; }
  isLoadingMainFrame() { return this.loading; }
  send(channel, payload) { this.sent.push({ channel, payload }); }
}

class FakeWindow extends EventEmitter {
  constructor(loading) {
    super();
    this.destroyed = false;
    this.focused = false;
    this.visible = true;
    this.minimized = false;
    this.webContents = new FakeContents(loading);
  }
  isDestroyed() { return this.destroyed; }
  isFocused() { return this.focused; }
  isVisible() { return this.visible; }
  isMinimized() { return this.minimized; }
}

class FakeTray {
  constructor() {
    this.destroyed = false;
    this.images = [];
    this.tooltips = [];
    this.menus = [];
    this.popupCalls = 0;
  }
  isDestroyed() { return this.destroyed; }
  setImage(image) { this.images.push(image); }
  setToolTip(value) { this.tooltips.push(value); }
  setContextMenu(menu) { this.menus.push(menu); }
  popUpContextMenu() { this.popupCalls++; }
}

const normalIcon = { name: 'normal', isEmpty: () => false };
const alertIcon = { name: 'alert', isEmpty: () => false };
const message = (contactIP, name, id, content, fingerprint = '') => ({
  type: 'lanim.message',
  data: {
    direction: 'incoming', msgType: 'text', contactIP, from_ip: contactIP,
    id, from_user: name, content, timestamp: Date.now(),
    deviceId: fingerprint, contactFingerprint: fingerprint
  }
});
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function main() {
  let win = new FakeWindow(false);
  const tray = new FakeTray();
  let opens = 0;
  let exits = 0;
  let notificationCalls = 0;
  const attention = new TrayAttention({
    getTray: () => tray,
    getWindow: () => win,
    normalIconPath: 'normal.png',
    alertIconPath: 'alert.png',
    imageFactory: file => file === 'normal.png' ? normalIcon : alertIcon,
    menuFactory: template => ({ template }),
    baseMenuFactory: () => [
      { label: '打开 NetDeck' },
      { label: '退出', click: () => { exits++; } }
    ],
    onOpen: () => {
      opens++;
      win.visible = true;
      win.focused = true;
    },
    notificationFactory: () => {
      notificationCalls++;
      return null;
    }
  });
  const first = message('192.0.2.10', 'Peer A', 'm1', '第一条托盘消息');

  attention.refresh();
  assert.strictEqual(tray.images.at(-1), normalIcon);
  assert.strictEqual(tray.tooltips.at(-1), 'NetDeck — Network Engineering Suite');
  assert.deepStrictEqual(tray.menus.at(-1).template.map(item => item.label), ['打开 NetDeck', '退出']);
  const menuCount = tray.menus.length;
  assert.strictEqual(attention.showMenu(), true);
  assert.strictEqual(tray.popupCalls, 1);
  assert.strictEqual(tray.menus.length, menuCount + 1);
  tray.menus.at(-1).template.find(item => item.label === '退出').click();
  assert.strictEqual(exits, 1);

  assert.strictEqual(attention.handleEvent({ type: 'lanim.message', data: { direction: 'outgoing' } }), false);
  assert.strictEqual(attention.handleEvent({ type: 'lanim.message', data: { direction: 'incoming', msgType: 'system' } }), false);
  assert.strictEqual(attention.handleEvent(first), true);
  assert.strictEqual(attention.pending.contactIP, '192.0.2.10');
  assert.ok(attention.flashTimer);
  assert.strictEqual(tray.images.at(-1), alertIcon);
  assert.ok(tray.tooltips.at(-1).includes('Peer A') && tray.tooltips.at(-1).includes('有新消息'));
  assert.ok(!tray.tooltips.at(-1).includes('第一条托盘消息'));
  assert.ok(tray.tooltips.at(-1).length <= 127);
  const firstMenu = tray.menus.at(-1).template;
  assert.strictEqual(firstMenu[0].label, '局域网提醒（1）');
  assert.ok(firstMenu.some(item => item.label === '查看：Peer A'));
  assert.ok(!firstMenu.some(item => String(item.label || '').includes('第一条托盘消息')));
  assert.ok(firstMenu.some(item => item.label === '忽略全部提醒'));
  assert.strictEqual(attention.showMenu(), true);
  assert.strictEqual(tray.popupCalls, 2);
  assert.ok(tray.menus.at(-1).template.some(item => item.label === '局域网提醒（1）'));
  assert.ok(tray.menus.at(-1).template.some(item => item.label === '退出'));

  firstMenu.find(item => item.label.startsWith('查看：')).click();
  await new Promise(resolve => setImmediate(resolve));
  assert.strictEqual(opens, 1);
  assert.strictEqual(attention.pending, null);
  assert.strictEqual(attention.flashTimer, null);
  assert.strictEqual(tray.images.at(-1), normalIcon);
  assert.strictEqual(win.webContents.sent.length, 1);
  assert.strictEqual(win.webContents.sent[0].channel, 'lanim:tray-alert');
  assert.strictEqual(win.webContents.sent[0].payload.contactIP, '192.0.2.10');
  assert.deepStrictEqual(tray.menus.at(-1).template.map(item => item.label), ['打开 NetDeck', '退出']);

  win.focused = true;
  attention.handleEvent(message('192.0.2.20', 'Peer B', 'm2', '前台会话不闪动'));
  assert.strictEqual(attention.alerts.length, 1);
  assert.strictEqual(attention.flashTimer, null);
  assert.strictEqual(tray.images.at(-1), normalIcon);
  attention.acknowledge({ kind: 'message', contactIP: '192.0.2.20' });

  win.focused = false;
  win.minimized = true;
  attention.handleEvent(message('192.0.2.35', 'Peer C', 'm35', '最小化仍闪动'));
  assert.ok(attention.flashTimer);
  win.minimized = false;
  win.focused = true;
  win.emit('focus');
  assert.strictEqual(attention.flashTimer, null);
  win.focused = false;
  win.emit('blur');
  assert.ok(attention.flashTimer);
  attention.acknowledge({ kind: 'message', contactIP: '192.0.2.35' });

  attention.handleEvent(message('192.0.2.40', 'Peer D', 'm4', '托盘汇总第一条'));
  attention.handleEvent(message('192.0.2.50', 'Peer E', 'm5', '托盘汇总最新一条'));
  assert.strictEqual(attention.alerts.length, 2);
  assert.ok(tray.tooltips.at(-1).includes('2 个会话') && tray.tooltips.at(-1).includes('2 条新消息'));
  const multiMenu = tray.menus.at(-1).template;
  assert.strictEqual(multiMenu.filter(item => item.label && item.label.startsWith('查看：')).length, 2);
  assert.strictEqual(attention.acknowledge({ kind: 'message', contactIP: '192.0.2.99' }), false);
  assert.strictEqual(attention.acknowledge({ kind: 'message', contactIP: '192.0.2.40' }), true);
  assert.strictEqual(attention.alerts.length, 1);
  assert.strictEqual(attention.pending.messageId, 'm5');
  assert.strictEqual(attention.activate().messageId, 'm5');
  assert.strictEqual(attention.pending, null);
  assert.strictEqual(win.webContents.sent.at(-1).payload.contactIP, '192.0.2.50');

  attention.handleEvent(message('192.0.2.60', 'Peer F', 'm6', '合并激活第一条'));
  attention.handleEvent(message('192.0.2.70', 'Peer G', 'm7', '合并激活第二条'));
  const coalesced = new TrayAttention({
    getTray: () => tray,
    getWindow: () => win,
    normalIconPath: 'normal.png',
    alertIconPath: 'alert.png',
    imageFactory: file => file === 'normal.png' ? normalIcon : alertIcon,
    menuFactory: template => ({ template })
  });
  coalesced.handleEvent(message('192.0.2.60', 'Peer F', 'm6', '合并激活第一条'));
  coalesced.handleEvent(message('192.0.2.70', 'Peer G', 'm7', '合并激活第二条'));
  assert.strictEqual(coalesced.activate().messageId, 'm7');
  await new Promise(resolve => setImmediate(resolve));
  assert.strictEqual(coalesced.activate().messageId, 'm6');
  assert.strictEqual(coalesced.alerts.length, 0);
  attention.clear();

  attention.handleEvent(message('192.0.2.80', 'Peer H', 'm8', '通知汇总第一条'));
  attention.handleEvent(message('192.0.2.90', 'Peer I', 'm9', '通知汇总最新一条'));
  await wait(800);
  assert.strictEqual(notificationCalls, 0, '不得创建 Windows 原生消息通知');
  assert.ok(!tray.tooltips.at(-1).includes('通知汇总最新一条'));
  attention.acknowledge();
  assert.strictEqual(attention.alerts.length, 0);
  assert.strictEqual(attention.flashTimer, null);
  assert.strictEqual(tray.images.at(-1), normalIcon);

  attention.handleEvent({
    type: 'lanim.file-request',
    data: { transferId: 'f1', contactIP: '192.0.2.30', from_ip: '192.0.2.31', fileName: 'report.txt', fileSize: 12 }
  });
  assert.strictEqual(attention.pending.kind, 'file');
  assert.ok(tray.tooltips.at(-1).includes('192.0.2.30') && tray.tooltips.at(-1).includes('有新消息'));
  assert.ok(!tray.tooltips.at(-1).includes('report.txt'));
  assert.ok(!tray.menus.at(-1).template.some(item => String(item.label || '').includes('report.txt')));
  assert.strictEqual(attention.acknowledge({ kind: 'file', transferId: 'other' }), false);
  assert.strictEqual(attention.activate().transferId, 'f1');

  attention.handleEvent({
    type: 'lanim.group-message',
    data: { direction: 'incoming', groupId: 'g1', groupName: '研发组', id: 'gm1', from_ip: '192.0.2.80', content: '群消息预览', msgType: 'text' }
  });
  assert.strictEqual(attention.pending.groupId, 'g1');
  assert.ok(tray.tooltips.at(-1).includes('研发组') && tray.tooltips.at(-1).includes('有新消息'));
  assert.ok(!tray.tooltips.at(-1).includes('群消息预览'));
  assert.ok(!tray.menus.at(-1).template.some(item => String(item.label || '').includes('群消息预览')));
  attention.acknowledge({ groupId: 'g1' });

  attention.handleEvent({
    type: 'lanim.clipboard-request',
    data: { id: 'clip1', from_ip: '192.0.2.81', from_user: 'Peer J', length: 12, preview: '待确认文本' }
  });
  assert.strictEqual(attention.pending.clipboardId, 'clip1');
  assert.ok(tray.tooltips.at(-1).includes('Peer J') && tray.tooltips.at(-1).includes('有新消息'));
  assert.ok(!tray.tooltips.at(-1).includes('待确认文本'));
  await new Promise(resolve => setImmediate(resolve));
  assert.strictEqual(attention.activate().clipboardId, 'clip1');
  await new Promise(resolve => setImmediate(resolve));

  win = null;
  tray.destroyed = true;
  assert.strictEqual(attention.showMenu(), false);
  attention.handleEvent(first);
  assert.strictEqual(attention.pending.messageId, 'm1');
  assert.strictEqual(attention.flashTimer, null);
  tray.destroyed = false;
  win = new FakeWindow(true);
  attention.refresh();
  assert.strictEqual(attention.activate().messageId, 'm1');
  assert.strictEqual(win.webContents.sent.length, 0);
  win.webContents.loading = false;
  win.webContents.emit('did-finish-load');
  assert.strictEqual(win.webContents.sent.length, 1);
  assert.strictEqual(win.webContents.sent[0].channel, 'lanim:tray-alert');

  const identitiesWin = new FakeWindow(false);
  const identitiesTray = new FakeTray();
  const identities = new TrayAttention({
    getTray: () => identitiesTray,
    getWindow: () => identitiesWin,
    normalIconPath: 'normal.png',
    alertIconPath: 'alert.png',
    imageFactory: file => file === 'normal.png' ? normalIcon : alertIcon,
    menuFactory: template => ({ template })
  });
  identities.handleEvent(message('192.0.2.200', 'Identity A', 'id-a', '身份甲消息', 'fingerprint-a'));
  identities.handleEvent(message('192.0.2.200', 'Identity B', 'id-b', '身份乙消息', 'fingerprint-b'));
  assert.strictEqual(identities.alerts.length, 2);
  assert.strictEqual(identities.acknowledge({
    kind: 'message', contactIP: '192.0.2.200', contactFingerprint: 'missing'
  }), false);
  assert.strictEqual(identities.acknowledge({
    kind: 'message', contactIP: '192.0.2.200', contactFingerprint: 'fingerprint-a'
  }), true);
  assert.strictEqual(identities.alerts.length, 1);
  assert.strictEqual(identities.activate().contactFingerprint, 'fingerprint-b');
  assert.strictEqual(identitiesWin.webContents.sent[0].payload.contactFingerprint, 'fingerprint-b');
  assert.strictEqual(identitiesWin.webContents.sent[0].payload.contactIP, '192.0.2.200');

  const diagnostics = [];
  const diagnosticTray = new FakeTray();
  const diagnosticWindow = new FakeWindow(false);
  const emptyAttention = new TrayAttention({
    getTray: () => diagnosticTray,
    getWindow: () => diagnosticWindow,
    normalIconPath: 'normal.png',
    alertIconPath: 'alert.png',
    imageFactory: file => file === 'normal.png' ? normalIcon : { isEmpty: () => true },
    menuFactory: template => ({ template }),
    onError: text => diagnostics.push(text)
  });
  emptyAttention.handleEvent(first);
  assert.strictEqual(diagnostics.length, 1);
  assert.strictEqual(diagnostics[0], 'tray alert icon is empty');
  assert.strictEqual(diagnosticTray.images.length, 0);
  emptyAttention.clear();

  const mainSource = fs.readFileSync(path.resolve(__dirname, '../../netdeck/desktop/main.js'), 'utf8');
  assert.match(mainSource, /menuFactory: template => Menu\.buildFromTemplate\(template\)/);
  assert.doesNotMatch(mainSource, /\bNotification\b/);
  assert.doesNotMatch(mainSource, /notificationFactory/);
  assert.match(mainSource, /tray\.on\('right-click', \(\) => trayAttention\.showMenu\(\)\);/);
  assert.match(mainSource, /\{ label: '退出', click: quitApp \}/);
  const quitBody = mainSource.match(/function quitApp\(\) \{([\s\S]*?)\n\}/);
  assert.ok(quitBody);
  assert.match(quitBody[1], /isQuitting = true;/);
  assert.match(quitBody[1], /armQuitWatchdog\(\);/);
  assert.match(quitBody[1], /app\.quit\(\);/);
  assert.match(mainSource, /quit watchdog fired: forcing process exit/);
  assert.match(mainSource, /app\.exit\(0\);/);

  attention.clear();
  coalesced.clear();
  identities.clear();
  console.log('PASS 托盘图标闪动/仅显示发送者/无原生消息弹窗/点击直达/右键菜单与退出/菜单查看与忽略/多联系人汇总/聚焦抑制/指纹隔离');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
