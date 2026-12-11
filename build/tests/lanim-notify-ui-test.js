'use strict';
/* LAN IM notification + avatar end-to-end UI checks against the live Electron
   app: a raw loopback peer delivers real MSG packets while the user is on
   another page; the sidebar icon must flash, show a hover preview, and jump
   straight into the chat on click. Avatar picker (presets + image upload)
   must persist through the engine config on disk. */
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const dgram = require('dgram');
const cdp = require('./cdp-client.js');
const { DeviceIdentity } = require('../../netdeck/desktop/real/lan/identity');
const { TransferManager } = require('../../netdeck/desktop/real/lan/transfer/manager');
const { APP_NAMESPACE, PROTOCOL_VERSION, DEVICE_IDENTITY_FILENAME } = require('../../netdeck/desktop/real/lan/constants');

const APP_DIR = process.env.IPOP_APP_DIR || path.resolve(__dirname, '../../netdeck');
const ELECTRON = process.env.IPOP_ELECTRON || '/tmp/el45/electron';
const PORT = Number(process.env.IPOP_LANIM_UI_CDP_PORT || 9391);
const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), 'ipop-lanim-notify-'));
const OUT = process.env.IPOP_LANIM_UI_OUT || '/tmp/ipop-lanim-notify-ui.log';
const DISPLAY = ':' + (100 + Math.floor(Math.random() * 500));

const results = [];
const exceptions = [];
const consoleErrors = [];
let failCount = 0;

function record(name, ok, detail) {
  if (!ok) failCount += 1;
  results.push({ name, ok });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  → ' + String(detail).slice(0, 600) : ''));
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const port = probe.address().port;
      probe.close(() => resolve(port));
    });
  });
}
async function freeBase() {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const base = 45000 + Math.floor(Math.random() * 10000);
    const probes = [];
    try {
      for (const offset of [0, 1, 2]) {
        probes.push(await new Promise((resolve, reject) => {
          const server = net.createServer();
          server.once('error', reject);
          server.listen(base + offset, '127.0.0.1', () => resolve(server));
        }));
      }
      return base;
    } catch {
      /* try another range */
    } finally {
      for (const server of probes) { try { server.close(); } catch { } }
    }
  }
  throw new Error('无法找到可用端口区段');
}

function findLanImFile(name) {
  const stack = [PROFILE];
  while (stack.length) {
    const dir = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { stack.push(full); continue; }
      if (entry.name === name && dir.endsWith('lan-im')) return full;
    }
  }
  return null;
}
function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

const PEER_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'netdeck-lanim-ui-peer-'));
const peerIdentity = new DeviceIdentity(PEER_DIR, { deviceId: 'ui-notify-peer' });
const peerFingerprint = peerIdentity.fingerprint;
const peerTransfers = new TransferManager({ dataDir: PEER_DIR, identity: peerIdentity });

function signedPeerMessage(base, message, identity, username) {
  const signer = identity || peerIdentity;
  const signed = Object.assign({
    type: 'HELLO',
    app: APP_NAMESPACE,
    protocol: PROTOCOL_VERSION,
    from_ip: '127.0.0.1',
    from_id: signer.fingerprint,
    from_user: username || '通知对端',
    addresses: ['127.0.0.1'],
    avatar: '',
    controlPort: 0,
    dataPort: 0,
    port: base,
    caps: 2,
    signPublicJwk: signer.signPublicJwk,
    exchangePublicJwk: signer.exchangePublicJwk,
    fingerprint: signer.fingerprint,
    timestamp: Date.now()
  }, message || {});
  delete signed.sig;
  signed.sig = signer.sign(signed);
  return signed;
}

function sendHello(base, peerCtrl, peerData, identity, username) {
  return new Promise(resolve => {
    const socket = dgram.createSocket('udp4');
    const payload = Buffer.from(JSON.stringify(signedPeerMessage(base, {
      controlPort: peerCtrl, dataPort: peerData
    }, identity, username)));
    socket.send(payload, base, '127.0.0.1', () => socket.close(resolve));
  });
}
function sendMsg(base, id, content, identity, username) {
  return sendControl(base, {
    type: 'MSG', id, content, msgType: 'text', timestamp: Date.now()
  }, identity, username);
}
function sendControl(base, message, identity, username) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port: base + 1 });
    socket.once('error', reject);
    socket.once('connect', () => {
      socket.end(JSON.stringify(signedPeerMessage(base, message, identity, username)) + '\n');
      resolve();
    });
  });
}

const UTIL = `
  window.__U = {
    wait: ms => new Promise(r => setTimeout(r, ms || 250)),
    real: (method, params) => window.ipopReal.invoke(method, params || {}),
    hash: async h => { location.hash = h; await window.__U.wait(500); },
    nav: () => {
      const el = document.querySelector('#nav [data-page="lanim"]');
      if (!el) return null;
      const badge = el.querySelector('.nav-item-badge');
      return { flash: el.classList.contains('flashing'), badge: badge ? badge.textContent.trim() : '' };
    },
    hover: async on => {
      const el = document.querySelector('#nav [data-page="lanim"]');
      if (!el) return 'missing';
      if (on) el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      else el.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }));
      await window.__U.wait(220);
      const tip = document.querySelector('.lanim-nav-tip');
      if (!tip) return null;
      const rect = tip.getBoundingClientRect();
      return {
        text: tip.textContent.replace(/\\s+/g, ' '),
        inside: rect.left >= 0 && rect.top >= 0 && rect.right <= window.innerWidth && rect.bottom <= window.innerHeight
      };
    },
    clickNav: async () => {
      const el = document.querySelector('#nav [data-page="lanim"]');
      if (!el) return 'missing';
      el.click();
      await window.__U.wait(900);
      return 'ok';
    }
  };
  true;
`;

async function main() {
  const args = [
    ELECTRON, '--no-sandbox', '--disable-gpu',
    '--remote-debugging-port=' + PORT,
    '--user-data-dir=' + PROFILE,
    APP_DIR
  ];
  const xvfb = spawn('Xvfb', [DISPLAY, '-screen', '0', '1440x900x24', '-nolisten', 'tcp'], {
    env: process.env, stdio: 'ignore', detached: true
  });
  await sleep(500);
  const appEnv = Object.assign({}, process.env, { ELECTRON_ENABLE_LOGGING: '1', HOME: PROFILE, DISPLAY });
  const child = spawn(ELECTRON, args.slice(1), {
    env: appEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true
  });
  const killApp = () => {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { } }
    try { process.kill(-xvfb.pid, 'SIGKILL'); } catch { try { xvfb.kill('SIGKILL'); } catch { } }
  };
  const xdo = (...command) => spawnSync('xdotool', command, { env: appEnv, encoding: 'utf8' });
  const activateAppWindow = () => {
    const found = xdo('search', '--name', 'NetDeck');
    const id = String(found.stdout || '').trim().split(/\s+/).filter(Boolean).pop();
    if (!id) return false;
    xdo('windowmap', id);
    xdo('windowfocus', id);
    const second = spawnSync(ELECTRON, args.slice(1).filter(arg => !arg.startsWith('--remote-debugging-port=')), {
      env: appEnv, stdio: 'ignore', timeout: 5000
    });
    return !second.error;
  };
  const log = fs.createWriteStream(OUT, { flags: 'w' });
  child.stdout.pipe(log);
  child.stderr.pipe(log);

  try {
    const target = await cdp.attachPage(PORT, 'index.html');
    const client = await cdp.connect(target.webSocketDebuggerUrl);
    await client.send('Runtime.enable');
    await client.send('Page.enable');
    client.on(msg => {
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params && msg.params.exceptionDetails;
        exceptions.push((d && ((d.exception && d.exception.description) || d.text)) || 'unknown');
      }
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        const text = (msg.params.args || []).map(a => (a.value != null ? a.value : (a.description || a.type))).join(' ');
        if (!/Failed to load resource|favicon|GPU|dbus|EGL|Fontconfig/i.test(text)) consoleErrors.push(text);
      }
    });
    async function evaluate(expr) {
      const res = await client.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
      if (res.exceptionDetails) {
        throw new Error('eval failed: ' + ((res.exceptionDetails.exception && res.exceptionDetails.exception.description) || res.exceptionDetails.text));
      }
      return res.result && res.result.value;
    }
    async function real(method, params) {
      const r = await evaluate(`window.__U.real(${JSON.stringify(method)}, ${JSON.stringify(params || {})})`);
      return r || { ok: false };
    }
    async function waitFor(expr, timeout) {
      const limit = Date.now() + (timeout || 12000);
      let last = null;
      while (Date.now() < limit) {
        last = await evaluate(expr);
        if (last) return last;
        await sleep(300);
      }
      return last;
    }

    const ready = await waitFor(`!!window.ipopReal && !!window.IPOP && !!document.querySelector('#view .page')`, 32000);
    record('应用启动并暴露 UI 状态', !!ready);
    if (!ready) throw new Error('应用未就绪');
    /* 就绪后再注入，避免早期导航把 __U 冲掉。 */
    await evaluate(UTIL);

    const base = await freeBase();
    const peerCtrl = await freePort();
    const peerData = await freePort();
    const cfg = await real('lanim.updateConfig', { port: base, username: 'UI通知测试' });
    const started = await real('lanim.start');
    const running = await waitFor(`window.IPOP.state.lanim && window.IPOP.state.lanim.running === true`);
    record('引擎按测试端口启动', !!(cfg.ok && started.ok && running), 'base=' + base);
    if (!running) throw new Error('LAN IM 未启动');

    /* ---- 1. 不在通讯页时收到消息：图标闪动 + 未读角标 ---- */
    await evaluate(`window.__U.hash('#/overview')`);
    await sendHello(base, peerCtrl, peerData);
    await waitFor(`(window.IPOP.state.lanim.contacts || []).some(c => c.fingerprint === '${peerFingerprint}')`);
    await sendMsg(base, 'notify-1', '第一条闪动测试消息');
    const flash1 = await waitFor(`(() => { const n = window.__U.nav(); return n && n.flash && n.badge === '1' ? n : null; })()`);
    record('收到消息后侧栏图标闪动并显示未读角标', !!flash1, JSON.stringify(flash1));

    /* ---- 2. 悬停图标显示消息预览 ---- */
    const tip = await evaluate(`window.__U.hover(true)`);
    record('悬停图标弹出消息预览', !!(tip && tip.text.indexOf('通知对端') !== -1 && tip.text.indexOf('第一条闪动测试消息') !== -1 && tip.inside), JSON.stringify(tip));
    const tipGone = await evaluate(`window.__U.hover(false)`);
    record('移开鼠标预览自动收起', tipGone === null);

    /* ---- 3. 点击图标直达局域网通讯并清除提醒 ---- */
    await evaluate(`window.__U.clickNav()`);
    const afterJump = await waitFor(`(async () => {
      const n = window.__U.nav();
      const contacts = await window.__U.real('lanim.getContacts');
      const peer = (contacts.data || []).find(c => c.fingerprint === '${peerFingerprint}');
      if (window.IPOP.state.page !== 'lanim' || window.IPOP.state.lanimSelected !== '${peerFingerprint}' || n.flash || n.badge !== '' || !peer || peer.unread !== 0) return null;
      return { page: window.IPOP.state.page, selected: window.IPOP.state.lanimSelected, flash: n.flash, badge: n.badge, unread: peer.unread };
    })()`, 10000);
    const jumpDebug = afterJump ? null : await evaluate(`(async () => {
      const contacts = await window.__U.real('lanim.getContacts');
      return {
        page: window.IPOP.state.page,
        selected: window.IPOP.state.lanimSelected,
        hidden: document.hidden,
        visibility: document.visibilityState,
        focused: document.hasFocus(),
        hash: location.hash,
        nav: window.__U.nav(),
        messagesFor: window.lanIM_messagesFor || '',
        contacts: (contacts.data || []).map(c => ({ ip: c.ip, unread: c.unread }))
      };
    })()`);
    record('点击图标直达对应联系人且提醒与未读清零',
      !!(afterJump && afterJump.page === 'lanim' && afterJump.selected === peerFingerprint && !afterJump.flash && afterJump.badge === '' && afterJump.unread === 0),
      JSON.stringify({ afterJump, jumpDebug }));

    /* ---- 4. 已在会话里时不再闪动 ---- */
    await sendMsg(base, 'notify-2', '会话内消息不应触发闪动');
    await sleep(1200);
    const inChat = await evaluate(`window.__U.nav()`);
    record('停留在会话内时新消息不触发侧栏闪动', !!(inChat && !inChat.flash), JSON.stringify(inChat));

    /* ---- 5. 离开后再收消息：再次闪动，预览更新，点击再次直达 ---- */
    await evaluate(`window.__U.hash('#/overview')`);
    await sendMsg(base, 'notify-3', '第三条闪动测试消息');
    const flash2 = await waitFor(`(() => { const n = window.__U.nav(); return n && n.flash && n.badge === '1' ? n : null; })()`);
    const tip2 = await evaluate(`window.__U.hover(true)`);
    record('离开后新消息再次闪动且预览为最新内容',
      !!(flash2 && tip2 && tip2.text.indexOf('第三条闪动测试消息') !== -1), JSON.stringify({ flash2, tip: tip2 && tip2.text.slice(0, 80) }));
    await evaluate(`window.__U.clickNav()`);
    const cleared2 = await evaluate(`(() => { const n = window.__U.nav(); return { page: window.IPOP.state.page, flash: n.flash }; })()`);
    record('再次点击直达并停止闪动', !!(cleared2 && cleared2.page === 'lanim' && !cleared2.flash), JSON.stringify(cleared2));

    /* ---- 6. 托盘提醒桥接：最小化后收到消息，唤回后直达联系人 ---- */
    await evaluate(`window.ipopDesktop.minimize(); window.__U.hash('#/overview')`);
    await sendMsg(base, 'notify-tray', '托盘唤醒直达消息');
    const minimizedFlash = await waitFor(`(() => { const n = window.__U.nav(); return n && n.flash ? n : null; })()`);
    const trayBridge = await evaluate(`typeof window.ipopDesktop.onLanimTrayAlert === 'function' &&
      typeof window.ipopDesktop.clearLanimTrayAlert === 'function'`);
    const activatedWindow = activateAppWindow();
    await evaluate(UTIL);
    await evaluate(`window.__U.clickNav()`);
    const trayRoute = await waitFor(`(() => {
      if (window.IPOP.state.page !== 'lanim' || window.IPOP.state.lanimSelected !== '${peerFingerprint}') return null;
      const text = document.querySelector('.lanim-messages');
      return text && text.textContent.indexOf('托盘唤醒直达消息') !== -1 ? { selected: window.IPOP.state.lanimSelected } : null;
    })()`, 10000);
    record('最小化后托盘提醒桥接可用且消息可直达对应会话',
      !!(minimizedFlash && trayBridge && trayRoute && activatedWindow), JSON.stringify({ minimizedFlash, trayBridge, trayRoute, activatedWindow }));

    /* ---- 7. 忽略消息：停止侧栏闪动并清除原生提醒 ---- */
    await evaluate(`window.__U.hash('#/overview')`);
    await sendMsg(base, 'notify-ignore', '这条消息将被忽略');
    const ignoreFlash = await waitFor(`(() => { const n = window.__U.nav(); return n && n.flash ? n : null; })()`);
    await evaluate(`window.__U.hover(true)`);
    const ignored = await evaluate(`(async () => {
      const btn = document.querySelector('.lanim-nav-tip [data-action="lanim-ignore-alert"]');
      if (!btn) return 'missing-ignore';
      btn.click();
      await window.__U.wait(500);
      return { flash: window.__U.nav().flash, badge: window.__U.nav().badge };
    })()`);
    record('通知预览可忽略消息并停止图标闪动',
      !!(ignoreFlash && ignored && !ignored.flash), JSON.stringify({ ignoreFlash, ignored }));

    /* ---- 8. 文件提醒：最小化收到文件，唤回后直达并显示接收弹窗 ---- */
    await evaluate(`window.ipopDesktop.minimize(); window.__U.hash('#/overview');
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => false });`);
    const receiverIdentityFile = findLanImFile(DEVICE_IDENTITY_FILENAME);
    const receiverIdentity = DeviceIdentity.parsePublicInfo(readJson(receiverIdentityFile));
    const fileSource = path.join(PEER_DIR, '托盘文件.txt');
    fs.writeFileSync(fileSource, '任务栏文件内容');
    const prepared = await peerTransfers.createSend({
      contact: {
        ...receiverIdentity,
        ip: '127.0.0.1',
        addresses: ['127.0.0.1'],
        controlPort: peerCtrl,
        dataPort: peerData
      },
      filePath: fileSource
    });
    const fileTransferId = prepared.offer.transferId;
    await sendControl(base, Object.assign({}, prepared.offer, {
      type: 'FILE_REQ_V2',
      from_ip: '127.0.0.1', from_user: '通知对端',
      controlPort: peerCtrl, dataPort: peerData, timestamp: Date.now()
    }));
    const fileFlash = await waitFor(`(() => { const n = window.__U.nav(); return n && n.flash ? n : null; })()`);
    const activatedFileWindow = activateAppWindow();
    await evaluate(UTIL);
    const fileRoute = await waitFor(`(() => {
      const modal = document.querySelector('.overlay');
      if (!modal || !modal.textContent.includes('托盘文件.txt')) return null;
      return { buttons: modal.querySelectorAll('[data-action^="lanim-"][data-transfer-id]').length };
    })()`, 10000);
    await evaluate(`delete document.hidden; delete document.hasFocus;`);
    record('最小化后收到文件，唤回后保留接收弹窗与三个操作',
      !!(fileFlash && fileRoute && activatedFileWindow && fileRoute.buttons === 3), JSON.stringify({ fileFlash, fileRoute, activatedFileWindow }));
    const fileIgnored = await evaluate(`(async () => {
      const btn = document.querySelector('.overlay [data-action="lanim-ignore-file"][data-transfer-id="${fileTransferId}"]');
      if (!btn) return 'missing-ignore-file';
      btn.click();
      await window.__U.wait(250);
      await window.__U.clickNav();
      return { modal: !!document.querySelector('.overlay'), flash: window.__U.nav().flash };
    })()`);
    record('文件接收弹窗可忽略并关闭提醒', !!(fileIgnored && !fileIgnored.modal && !fileIgnored.flash), JSON.stringify(fileIgnored));

    /* ---- 8b. 未确认请求保留为 asked，可重发或取消，历史记录可回看 ---- */
    const failedAsk = await real('lanim.sendFile', { toIP: peerFingerprint, filePath: fileSource });
    const askedTransfer = await waitFor(`(() => {
      const item = (window.IPOP.state.lanim.transfers || []).find(t => t.direction === 'send' && t.status === 'asked');
      return item ? item.transferId : null;
    })()`, 10000);
    await waitFor(`!!document.querySelector('.lanim-transfer.status-asked[data-transfer-id="${askedTransfer || ''}"]')`, 5000);
    const askedUi = await evaluate(`(async () => {
      const id = ${JSON.stringify(askedTransfer || '')};
      const card = document.querySelector('.lanim-transfer.status-asked[data-transfer-id="' + id + '"]');
      if (!card) return null;
      return {
        retry: !!card.querySelector('[data-action="lanim-retry-transfer"]'),
        cancel: !!card.querySelector('[data-action="lanim-cancel-transfer"]'),
        text: card.textContent.replace(/\\s+/g, ' ')
      };
    })()`);
    record('未获确认的发送请求显示重发与取消操作',
      !!(failedAsk && !failedAsk.ok && askedTransfer && askedUi && askedUi.retry && askedUi.cancel && askedUi.text.includes('等待对方接受')),
      JSON.stringify({ failedAsk, askedTransfer, askedUi }));
    const cancelledUi = await evaluate(`(async () => {
      const id = ${JSON.stringify(askedTransfer || '')};
      const button = document.querySelector('.lanim-transfer.status-asked[data-transfer-id="' + id + '"] [data-action="lanim-cancel-transfer"]');
      if (!button) return null;
      button.click();
      await window.__U.wait(250);
      const confirm = document.querySelector('[data-action="confirm-yes"]');
      if (!confirm) return null;
      confirm.click();
      await window.__U.wait(700);
      return {
        status: ((window.IPOP.state.lanim.transfers || []).find(t => t.transferId === id) || {}).status,
        activeCard: !!document.querySelector('.lanim-transfers .status-cancelled[data-transfer-id="' + id + '"]')
      };
    })()`);
    record('取消请求后从活动队列移除并保留历史',
      !!(cancelledUi && cancelledUi.status === 'cancelled' && !cancelledUi.activeCard), JSON.stringify(cancelledUi));
    const historyUi = await evaluate(`(async () => {
      const button = document.querySelector('[data-action="lanim-transfer-history"]');
      if (!button) return null;
      button.click();
      await window.__U.wait(300);
      const list = document.querySelector('[data-lanim-transfer-history-list]');
      return list ? { count: list.querySelectorAll('.lanim-transfer').length, cancelled: !!list.querySelector('.status-cancelled') } : null;
    })()`);
    record('传输记录弹窗显示已取消任务', !!(historyUi && historyUi.count >= 1 && historyUi.cancelled), JSON.stringify(historyUi));
    await evaluate(`(async () => { const b = document.querySelector('.overlay [data-action="close-modal"]'); if (b) b.click(); await window.__U.wait(250); })()`);

    /* ---- 9. 联系人头像：弹窗选择内置样式并持久化 ---- */
    const openContactPicker = await evaluate(`(async () => {
      const btn = document.querySelector('[data-action="lanim-open-avatar"][data-ip="${peerFingerprint}"]');
      if (!btn) return 'missing-button';
      btn.click();
      await window.__U.wait(400);
      return document.querySelectorAll('[data-lanim-avatar-modal] [data-action="lanim-avatar-preset"]').length;
    })()`);
    record('聊天头部打开联系人头像选择器（8 款内置样式）', openContactPicker === 8, 'picks=' + openContactPicker);
    const pickContact = await evaluate(`(async () => {
      const btn = document.querySelector('[data-action="lanim-avatar-preset"][data-preset="2"]');
      if (!btn) return 'missing-preset';
      btn.click();
      await window.__U.wait(900);
      const r = await window.__U.real('lanim.getContacts');
      const peer = (r.data || []).find(c => c.fingerprint === '${peerFingerprint}');
      const selected = document.querySelector('[data-action="lanim-avatar-preset"][data-preset="2"]').classList.contains('selected');
      return { avatar: peer ? peer.avatar : null, selected };
    })()`);
    const contactsFile = findLanImFile('devices.json');
    const contactsDisk = readJson(contactsFile) || [];
    const peerDisk = contactsDisk.find(c => c.fingerprint === peerFingerprint);
    record('联系人头像保存成功、选中态正确且写入磁盘',
      !!(pickContact && pickContact.avatar === 'preset:2' && pickContact.selected && peerDisk && peerDisk.avatar === 'preset:2'),
      JSON.stringify({ pickContact, disk: peerDisk && peerDisk.avatar }));
    await evaluate(`(async () => { const b = document.querySelector('[data-action="close-modal"]'); if (b) b.click(); await window.__U.wait(350); })()`);

    /* ---- 10. 我的头像：设置弹窗入口 + 内置样式 ---- */
    const selfPick = await evaluate(`(async () => {
      const set = document.querySelector('[data-action="lanim-settings"]');
      if (!set) return 'missing-settings';
      set.click();
      await window.__U.wait(400);
      const mine = document.querySelector('[data-lanim-settings-modal] [data-action="lanim-open-avatar"][data-ip=""]');
      if (!mine) return 'missing-self-entry';
      mine.click();
      await window.__U.wait(400);
      const btn = document.querySelector('[data-lanim-avatar-modal] [data-action="lanim-avatar-preset"][data-preset="5"]');
      if (!btn) return 'missing-preset';
      btn.click();
      await window.__U.wait(900);
      const r = await window.__U.real('lanim.getConfig');
      return { avatar: r.data ? r.data.avatar : null };
    })()`);
    record('设置弹窗可进入我的头像并保存内置样式', !!(selfPick && selfPick.avatar === 'preset:5'), JSON.stringify(selfPick));

    /* ---- 11. 关闭头像弹窗回到设置弹窗 ---- */
    const backToSettings = await evaluate(`(async () => {
      const b = document.querySelector('[data-action="close-modal"]');
      if (b) b.click();
      await window.__U.wait(450);
      return !!document.querySelector('[data-lanim-settings-modal]');
    })()`);
    record('头像弹窗关闭后回到通讯设置', !!backToSettings);

    const bindOptions = await evaluate(`(() => {
      const field = document.querySelector('[data-lanim-bind-ip]');
      return field ? Array.from(field.options).map(option => ({ value: option.value, text: option.textContent })) : null;
    })()`);
    const bindTarget = bindOptions && bindOptions.find(option => option.value && option.value !== '127.0.0.1');
    record('通讯设置提供自动与本机 IPv4 网卡选项',
      !!(bindTarget && bindOptions.some(option => option.value === '')), JSON.stringify(bindOptions));
    const bindApplied = await waitFor(`(async () => {
      const field = document.querySelector('[data-lanim-bind-ip]');
      const button = document.querySelector('[data-action="lanim-save-bind-ip"]');
      if (!field || !button) return null;
      field.value = ${JSON.stringify(bindTarget ? bindTarget.value : '')};
      button.click();
      await window.__U.wait(500);
      const config = await window.__U.real('lanim.getConfig');
      return config.data && config.data.bindIP === field.value ? config.data.bindIP : null;
    })()`);
    record('网卡选择可保存并热切换通讯监听', !!(bindTarget && bindApplied === bindTarget.value), String(bindApplied));
    const bindRestored = await waitFor(`(async () => {
      const field = document.querySelector('[data-lanim-bind-ip]');
      const button = document.querySelector('[data-action="lanim-save-bind-ip"]');
      if (!field || !button) return null;
      field.value = '';
      button.click();
      await window.__U.wait(500);
      const config = await window.__U.real('lanim.getConfig');
      return config.data && config.data.bindIP === '' ? 'automatic' : null;
    })()`);
    record('网卡选择可恢复自动模式', bindRestored === 'automatic', String(bindRestored));

    /* ---- 12. 上传图片头像：压缩为 data URL 并持久化 ---- */
    const upload = await evaluate(`(async () => {
      const mine = document.querySelector('[data-lanim-settings-modal] [data-action="lanim-open-avatar"][data-ip=""]');
      if (!mine) return 'missing-self-entry';
      mine.click();
      await window.__U.wait(400);
      const input = document.querySelector('[data-role="lanim-avatar-file"]');
      if (!input) return 'missing-input';
      const canvas = document.createElement('canvas');
      canvas.width = 200; canvas.height = 140;
      const ctx = canvas.getContext('2d');
      const grad = ctx.createLinearGradient(0, 0, 200, 140);
      grad.addColorStop(0, '#4cc6b2'); grad.addColorStop(1, '#1d3a5f');
      ctx.fillStyle = grad; ctx.fillRect(0, 0, 200, 140);
      ctx.fillStyle = '#fff'; ctx.font = 'bold 64px sans-serif'; ctx.fillText('N', 78, 92);
      const blob = await new Promise(r => canvas.toBlob(r, 'image/png'));
      const file = new File([blob], 'avatar.png', { type: 'image/png' });
      const dt = new DataTransfer();
      dt.items.add(file);
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      await window.__U.wait(1400);
      const r = await window.__U.real('lanim.getConfig');
      const avatar = r.data ? String(r.data.avatar || '') : '';
      const preview = document.querySelector('[data-lanim-avatar-preview] img');
      return { kind: avatar.slice(0, 15), len: avatar.length, preview: !!preview };
    })()`);
    const configFile = findLanImFile('config.json');
    const configDisk = readJson(configFile) || {};
    record('上传图片自动压缩保存并出现在预览与磁盘配置',
      !!(upload && upload.kind === 'data:image/png;' && upload.len > 100 && upload.len <= 120000 && upload.preview && String(configDisk.avatar || '').startsWith('data:image/')),
      JSON.stringify({ upload, diskKind: String(configDisk.avatar || '').slice(0, 15) }));

    /* ---- 13. 恢复默认头像 ---- */
    const clearSelf = await evaluate(`(async () => {
      const btn = document.querySelector('[data-action="lanim-avatar-clear"]');
      if (!btn) return 'missing-clear';
      btn.click();
      await window.__U.wait(900);
      const r = await window.__U.real('lanim.getConfig');
      const generated = document.querySelector('[data-lanim-avatar-preview] .lanim-avatar.generated');
      return { avatar: r.data ? r.data.avatar : 'x', generated: !!generated };
    })()`);
    record('恢复默认回到字母头像', !!(clearSelf && clearSelf.avatar === '' && clearSelf.generated), JSON.stringify(clearSelf));
    await evaluate(`(async () => { const b = document.querySelector('[data-action="close-modal"]'); if (b) b.click(); await window.__U.wait(300); })()`);
    /* 头像弹窗 onClose 会回到设置弹窗，这里把设置弹窗也关掉，回到纯聊天页。 */
    await evaluate(`(async () => { const b = document.querySelector('[data-action="close-modal"]'); if (b) b.click(); await window.__U.wait(300); })()`);

    /* ---- 14. 头像消息行渲染 ---- */
    const bubbleRows = await evaluate(`(async () => {
      await window.__U.hash('#/lanim');
      await window.__U.wait(700);
      return {
        rows: document.querySelectorAll('.lanim-bubble-row').length,
        avatars: document.querySelectorAll('.lanim-bubble-row .lanim-bubble-av .lanim-avatar').length,
        contactAv: !!document.querySelector('.lanim-contact.selected .lanim-avatar.preset'),
        dbg: {
          sel: window.IPOP.state.lanimSelected,
          for: window.lanIM_messagesFor,
          n: Array.isArray(window.lanIM_messages) ? window.lanIM_messages.length : -1,
          page: window.IPOP.state.page,
          empty: !!document.querySelector('.lanim-messages .empty-state'),
          modal: !!document.querySelector('.overlay')
        }
      };
    })()`);
    record('消息气泡带头像行渲染且联系人列表显示所选头像',
      !!(bubbleRows && bubbleRows.rows >= 3 && bubbleRows.avatars === bubbleRows.rows && bubbleRows.contactAv),
      JSON.stringify(bubbleRows));

    /* ---- 15. 服务页隐藏独立入口，通讯页停止记忆与手动恢复 ---- */
    await evaluate(`window.__U.hash('#/services')`);
    const serviceHidden = await evaluate(`(() => ({
      option: !!document.querySelector('[data-action="select-service"][data-id="lanim"]'),
      panel: !!document.querySelector('[data-action="stop-service"][data-id="lanim"]')
    }))()`);
    record('调试服务页不再显示局域网通讯独立服务', !serviceHidden.option && !serviceHidden.panel, JSON.stringify(serviceHidden));
    await evaluate(`window.__U.hash('#/lanim')`);
    const servicePanel = await evaluate(`(() => {
      const stop = document.querySelector('.lanim-head [data-action="lanim-stop"]');
      const text = document.querySelector('#view').textContent;
      return stop && text.includes('服务运行中');
    })()`);
    record('局域网通讯独立页显示运行状态与停止按钮', !!servicePanel);
    await evaluate(`document.querySelector('.lanim-head [data-action="lanim-stop"]').click()`);
    const serviceStopped = await waitFor(`(async () => {
      const state = await window.__U.real('lanim.getState');
      const config = await window.__U.real('lanim.getConfig');
      return state.data && !state.data.running && config.data && config.data.autoStart === false ? { running: state.data.running, auto: config.data.autoStart } : null;
    })()`);
    const stoppedConfigDisk = readJson(findLanImFile('config.json')) || {};
    const stoppedPanel = await evaluate(`(() => {
      const start = document.querySelector('.lanim-head [data-action="lanim-start"]');
      return start && document.querySelector('#view').textContent.includes('服务未启动');
    })()`);
    record('通讯页停止后持久化保持停止并显示启动按钮',
      !!(serviceStopped && stoppedConfigDisk.autoStart === false && stoppedPanel), JSON.stringify({ serviceStopped, diskAuto: stoppedConfigDisk.autoStart }));
    await evaluate(`document.querySelector('.lanim-head [data-action="lanim-start"]').click()`);
    const serviceRestarted = await waitFor(`(async () => {
      const state = await window.__U.real('lanim.getState');
      const config = await window.__U.real('lanim.getConfig');
      return state.data && state.data.running && config.data && config.data.autoStart === true;
    })()`);
    record('通讯页手动启动恢复运行与自动启动偏好', !!serviceRestarted);

    /* ---- 16. 联系人紧凑行与飞秋式二级操作菜单 ---- */
    const contactLayout = await evaluate(`(() => {
      const row = document.querySelector('.lanim-contact[data-ip="${peerFingerprint}"]');
      if (!row) return null;
      const avatar = row.querySelector('.lanim-avatar');
      const more = row.querySelector('[data-action="lanim-contact-menu"]');
      const rr = row.getBoundingClientRect();
      const ar = avatar.getBoundingClientRect();
      const mr = more.getBoundingClientRect();
      return {
        height: Math.round(rr.height),
        avatar: Math.round(ar.width),
        directButtons: row.querySelectorAll('button').length,
        moreWidth: Math.round(mr.width),
        moreHeight: Math.round(mr.height),
        oldActions: row.querySelectorAll('.lanim-contact-actions').length
      };
    })()`);
    record('联系人改为紧凑单行且仅保留更多操作入口',
      !!(contactLayout && contactLayout.height <= 64 && contactLayout.avatar === 36 &&
        contactLayout.directButtons === 1 && contactLayout.moreWidth === 28 &&
        contactLayout.moreHeight === 28 && contactLayout.oldActions === 0),
      JSON.stringify(contactLayout));
    const contactRightClick = await evaluate(`(() => {
      const row = document.querySelector('.lanim-contact[data-ip="${peerFingerprint}"]');
      if (!row) return null;
      row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 240, clientY: 260 }));
      const menu = document.querySelector('.context-menu');
      return {
        labels: Array.from(menu ? menu.querySelectorAll('[data-menu-id]') : []).map(item => item.textContent.trim()),
        inside: !!menu && (() => { const r = menu.getBoundingClientRect(); return r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight; })()
      };
    })()`);
    record('联系人右键打开星标、分组、备注、信任、批量与删除菜单',
      !!(contactRightClick && contactRightClick.labels.length === 6 &&
        contactRightClick.labels[0].includes('设为星标') && contactRightClick.labels[1].includes('分组 / 移动') &&
        contactRightClick.labels[2].includes('添加备注') && contactRightClick.labels[3].includes('信任并自动接收文件') &&
        contactRightClick.labels[4].includes('批量删除联系人') && contactRightClick.labels[5].includes('删除联系人') &&
        contactRightClick.inside),
      JSON.stringify(contactRightClick));
    await evaluate(`(() => { const menu = document.querySelector('.context-menu'); if (menu) menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); })()`);

    const trustedContact = await evaluate(`(async () => {
      const more = document.querySelector('.lanim-contact[data-ip="${peerFingerprint}"] [data-action="lanim-contact-menu"]');
      if (!more) return null;
      more.click();
      await window.__U.wait(120);
      const item = document.querySelector('.context-menu [data-menu-id="lanim-trusted"]');
      if (!item) return null;
      item.click();
      await window.__U.wait(150);
      const confirm = document.querySelector('[data-action="confirm-yes"]');
      if (!confirm) return { confirmed: false };
      confirm.click();
      await window.__U.wait(700);
      const result = await window.__U.real('lanim.getContacts');
      const contact = result.ok && (result.data || []).find(c => c.fingerprint === '${peerFingerprint}');
      return { confirmed: true, trusted: !!(contact && contact.trusted), modal: !!document.querySelector('.overlay') };
    })()`);
    const trustedDisk = readJson(findLanImFile('devices.json')) || [];
    record('信任自动接收需二次确认并按设备持久化',
      !!(trustedContact && trustedContact.confirmed && trustedContact.trusted && !trustedContact.modal &&
        trustedDisk.some(c => c.fingerprint === peerFingerprint && c.trusted === true)),
      JSON.stringify({ trustedContact, disk: trustedDisk.some(c => c.trusted === true) }));

    /* ---- 17. 更多菜单进入分组、折叠/展开与本地记忆 ---- */
    const groupOpened = await evaluate(`(async () => {
      const more = document.querySelector('.lanim-contact[data-ip="${peerFingerprint}"] [data-action="lanim-contact-menu"]');
      if (!more) return false;
      more.click();
      await window.__U.wait(120);
      const item = document.querySelector('.context-menu [data-menu-id="lanim-group"]');
      if (!item) return false;
      item.click();
      await window.__U.wait(300);
      return !!document.getElementById('lanim-group-input');
    })()`);
    await evaluate(`(() => {
      const input = document.getElementById('lanim-group-input');
      input.value = '研发组';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('[data-action="lanim-confirm-group"]').click();
    })()`);
    const groupSaved = await waitFor(`!!document.querySelector('[data-action="lanim-toggle-group"][data-group="contact-group:研发组"]')`);
    const groupCollapsed = await evaluate(`(async () => {
      const section = document.querySelector('[data-action="lanim-toggle-group"][data-group="contact-group:研发组"]');
      if (!section) return null;
      section.click();
      await window.__U.wait(350);
      const current = document.querySelector('[data-action="lanim-toggle-group"][data-group="contact-group:研发组"]');
      return {
        expanded: current && current.getAttribute('aria-expanded'),
        hidden: !document.querySelector('.lanim-contact[data-ip="${peerFingerprint}"]'),
        stored: JSON.parse(localStorage.getItem('ipop-lanim-collapsed-groups') || '{}')['contact-group:研发组']
      };
    })()`);
    const groupExpanded = await evaluate(`(async () => {
      const section = document.querySelector('[data-action="lanim-toggle-group"][data-group="contact-group:研发组"]');
      if (!section) return null;
      section.click();
      await window.__U.wait(350);
      const current = document.querySelector('[data-action="lanim-toggle-group"][data-group="contact-group:研发组"]');
      return {
        expanded: current && current.getAttribute('aria-expanded'),
        visible: !!document.querySelector('.lanim-contact[data-ip="${peerFingerprint}"]')
      };
    })()`);
    record('联系人可分组，组标题可折叠展开并记忆状态',
      !!(groupOpened && groupSaved && groupCollapsed && groupCollapsed.expanded === 'false' &&
        groupCollapsed.hidden && groupCollapsed.stored === true && groupExpanded &&
        groupExpanded.expanded === 'true' && groupExpanded.visible),
      JSON.stringify({ groupOpened, groupSaved, groupCollapsed, groupExpanded }));

    const starred = await evaluate(`(async () => {
      const more = document.querySelector('.lanim-contact[data-ip="${peerFingerprint}"] [data-action="lanim-contact-menu"]');
      if (!more) return null;
      more.click();
      await window.__U.wait(120);
      const item = document.querySelector('.context-menu [data-menu-id="lanim-star"]');
      if (!item) return null;
      item.click();
      await window.__U.wait(800);
      const row = document.querySelector('.lanim-contact[data-ip="${peerFingerprint}"]');
      const r = await window.__U.real('lanim.getContacts');
      const peer = r.ok && (r.data || []).find(c => c.fingerprint === '${peerFingerprint}');
      document.querySelector('.lanim-contact[data-ip="${peerFingerprint}"] [data-action="lanim-contact-menu"]').click();
      await window.__U.wait(120);
      return {
        starred: !!(peer && peer.starred),
        mark: !!row.querySelector('.lanim-star-mark'),
        menuLabel: (document.querySelector('.context-menu [data-menu-id="lanim-star"] .context-label') || {}).textContent || '',
        section: !!document.querySelector('[data-action="lanim-toggle-group"][data-group="star"]')
      };
    })()`);
    record('更多菜单设为星标生效并移动到星标联系人分组',
      !!(starred && starred.starred && starred.mark && starred.menuLabel === '取消星标' && starred.section),
      JSON.stringify(starred));
    await evaluate(`(() => { const menu = document.querySelector('.context-menu'); if (menu) menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); })()`);

    /* ---- 18. 窄窗口联系人/聊天双视图与返回 ---- */
    await client.send('Emulation.setDeviceMetricsOverride', { width: 760, height: 900, deviceScaleFactor: 1, mobile: false });
    await evaluate(`(async () => { window.IPOP.state.lanimMobileChat = false; window.IPOP.render(); window.dispatchEvent(new Event('resize')); await window.__U.wait(400); })()`);
    const narrowList = await evaluate(`(() => {
      const sidebar = document.querySelector('.lanim-sidebar');
      const chat = document.querySelector('.lanim-chat');
      return {
        sidebar: !!sidebar && getComputedStyle(sidebar).display !== 'none',
        chatHidden: !!chat && getComputedStyle(chat).display === 'none'
      };
    })()`);
    const narrowOpened = await evaluate(`(async () => {
      const row = document.querySelector('.lanim-contact[data-ip="${peerFingerprint}"]');
      if (!row) return null;
      row.click();
      await window.__U.wait(500);
      const shell = document.querySelector('.lanim-shell');
      const sidebar = document.querySelector('.lanim-sidebar');
      const chat = document.querySelector('.lanim-chat');
      const back = document.querySelector('.lanim-back');
      return {
        open: shell && shell.classList.contains('chat-open'),
        sidebarHidden: sidebar && getComputedStyle(sidebar).display === 'none',
        chatVisible: chat && getComputedStyle(chat).display !== 'none',
        backVisible: back && getComputedStyle(back).display !== 'none'
      };
    })()`);
    const narrowBack = await evaluate(`(async () => {
      const back = document.querySelector('.lanim-back');
      if (!back) return null;
      back.click();
      await window.__U.wait(400);
      return {
        closed: !document.querySelector('.lanim-shell').classList.contains('chat-open'),
        sidebarVisible: getComputedStyle(document.querySelector('.lanim-sidebar')).display !== 'none'
      };
    })()`);
    record('窄窗口默认联系人列表，进入聊天后可返回',
      !!(narrowList && narrowList.sidebar && narrowList.chatHidden && narrowOpened &&
        narrowOpened.open && narrowOpened.sidebarHidden && narrowOpened.chatVisible && narrowOpened.backVisible &&
        narrowBack && narrowBack.closed && narrowBack.sidebarVisible),
      JSON.stringify({ narrowList, narrowOpened, narrowBack }));
    await client.send('Emulation.clearDeviceMetricsOverride');
    await evaluate(`(async () => { await window.__U.hash('#/lanim'); await window.__U.wait(300); })()`);

    /* ---- 19. 清空记录：气泡、缓存与后端历史同时清掉 ---- */
    const historyBefore = await real('lanim.getMessages', { contactIP: peerFingerprint });
    await evaluate(`document.querySelector('[data-action="lanim-clear-messages"][data-ip="${peerFingerprint}"]').click()`);
    await evaluate(`window.__U.wait(250); document.querySelector('[data-action="confirm-yes"]').click()`);
    const historyCleared = await waitFor(`(async () => {
      const r = await window.__U.real('lanim.getMessages', { contactIP: '${peerFingerprint}' });
      return r.ok && Array.isArray(r.data) && r.data.length === 0 && !!document.querySelector('.lanim-messages .empty-state')
        ? { count: r.data.length, cache: window.lanIM_messages.length }
        : null;
    })()`);
    await sendMsg(base, 'after-clear', '清空后的新消息');
    const historyAfter = await waitFor(`(async () => {
      const r = await window.__U.real('lanim.getMessages', { contactIP: '${peerFingerprint}' });
      const text = document.querySelector('.lanim-messages');
      return r.ok && r.data.length === 1 && text && text.textContent.includes('清空后的新消息')
        ? { count: r.data.length, rendered: true }
        : null;
    })()`);
    record('清空聊天记录立即刷新且重新收消息不恢复旧记录',
      !!(historyBefore.ok && historyBefore.data.length >= 3 && historyCleared && historyCleared.count === 0 &&
        historyCleared.cache === 0 && historyAfter && historyAfter.count === 1),
      JSON.stringify({ before: historyBefore.data && historyBefore.data.length, historyCleared, historyAfter }));

    /* ---- 20. 同一 IP 的两个身份：列表、消息缓存、草稿与删除互相隔离 ---- */
    const secondIdentity = new DeviceIdentity(path.join(PEER_DIR, 'second'), { deviceId: 'ui-notify-peer-second' });
    const secondFingerprint = secondIdentity.fingerprint;
    await sendHello(base, peerCtrl, peerData, secondIdentity, '同IP第二身份');
    const sameIPContacts = await waitFor(`(async () => {
      const r = await window.__U.real('lanim.getContacts');
      const local = r.ok && (r.data || []).filter(c => c.ip === '127.0.0.1');
      return local && local.length === 2 && local[0].fingerprint !== local[1].fingerprint ? local : null;
    })()`, 10000);
    await sendMsg(base, 'same-ip-second', '同 IP 第二身份消息', secondIdentity, '同IP第二身份');
    const sameIPRouting = await waitFor(`(async () => {
      const first = await window.__U.real('lanim.getMessages', { contactIP: '${peerFingerprint}', markRead: false });
      const contacts = await window.__U.real('lanim.getContacts');
      const second = contacts.ok && (contacts.data || []).find(c => c.fingerprint === '${secondFingerprint}');
      if (!first.ok || !second || second.unread !== 1 || window.IPOP.state.lanimSelected !== '${peerFingerprint}') return null;
      if ((first.data || []).some(item => item.content === '同 IP 第二身份消息')) return null;
      const rows = Array.from(document.querySelectorAll('.lanim-contact[data-contact-ip="127.0.0.1"]'));
      return rows.length === 2 ? { rows: rows.length, selected: window.IPOP.state.lanimSelected, unread: second.unread } : null;
    })()`, 10000);
    await evaluate(`document.querySelector('.lanim-contact[data-ip="${secondFingerprint}"]').click()`);
    const sameIPSelected = await waitFor(`(() => {
      const text = document.querySelector('.lanim-messages');
      return window.IPOP.state.lanimSelected === '${secondFingerprint}' && text && text.textContent.includes('同 IP 第二身份消息') &&
        !text.textContent.includes('清空后的新消息') ? window.IPOP.state.lanimSelected : null;
    })()`, 10000);
    const draftIsolation = await evaluate(`(async () => {
      const setDraft = (value) => {
        const input = document.querySelector('[data-lanim-input]');
        input.value = value;
        input.dispatchEvent(new Event('input', { bubbles: true }));
      };
      document.querySelector('.lanim-contact[data-ip="${peerFingerprint}"]').click();
      await window.__U.wait(350);
      setDraft('身份甲草稿');
      document.querySelector('.lanim-contact[data-ip="${secondFingerprint}"]').click();
      await window.__U.wait(350);
      const second = document.querySelector('[data-lanim-input]').value;
      setDraft('身份乙草稿');
      document.querySelector('.lanim-contact[data-ip="${peerFingerprint}"]').click();
      await window.__U.wait(350);
      return { second, first: document.querySelector('[data-lanim-input]').value };
    })()`);
    record('同 IP 双身份列表、未读、消息缓存与草稿按指纹隔离',
      !!(sameIPContacts && sameIPRouting && sameIPSelected === secondFingerprint &&
        draftIsolation && draftIsolation.second === '' && draftIsolation.first === '身份甲草稿'),
      JSON.stringify({ sameIPContacts: sameIPContacts && sameIPContacts.map(c => c.fingerprint), sameIPRouting, sameIPSelected, draftIsolation }));

    await evaluate(`window.__U.hash('#/overview')`);
    await sendMsg(base, 'same-ip-notify', '同 IP 第二身份提醒直达', secondIdentity, '同IP第二身份');
    const sameIPFlash = await waitFor(`(() => { const n = window.__U.nav(); return n && n.flash ? n : null; })()`);
    await evaluate(`window.__U.clickNav()`);
    const sameIPNotifyRoute = await waitFor(`(() => {
      const text = document.querySelector('.lanim-messages');
      return window.IPOP.state.page === 'lanim' && window.IPOP.state.lanimSelected === '${secondFingerprint}' &&
        text && text.textContent.includes('同 IP 第二身份提醒直达') ? {
          selected: window.IPOP.state.lanimSelected,
          fingerprint: window.IPOP.state.lanimSelectedFingerprint
        } : null;
    })()`, 10000);
    record('同 IP 多身份通知直达仍按指纹选择正确联系人',
      !!(sameIPFlash && sameIPNotifyRoute && sameIPNotifyRoute.fingerprint === secondFingerprint),
      JSON.stringify({ sameIPFlash, sameIPNotifyRoute }));

    /* ---- 21. 删除联系人：自动发现不能立即恢复，消息也被拒绝 ---- */
    await evaluate(`(async () => {
      const more = document.querySelector('.lanim-contact[data-ip="${peerFingerprint}"] [data-action="lanim-contact-menu"]');
      if (!more) return;
      more.click();
      await window.__U.wait(120);
      const item = document.querySelector('.context-menu [data-menu-id="lanim-delete"]');
      if (!item) return;
      item.click();
      await window.__U.wait(250);
    })()`);
    await evaluate(`window.__U.wait(250); document.querySelector('[data-action="confirm-yes"]').click()`);
    const contactDeleted = await waitFor(`(async () => {
      const r = await window.__U.real('lanim.getContacts');
      return r.ok && !r.data.some(c => c.fingerprint === '${peerFingerprint}') &&
        !document.querySelector('.lanim-contact[data-ip="${peerFingerprint}"]');
    })()`);
    await sendHello(base, peerCtrl, peerData);
    await sendMsg(base, 'after-delete', '删除后不应收到');
    await sleep(1400);
    const deletionPersisted = await evaluate(`(async () => {
      const contacts = await window.__U.real('lanim.getContacts');
      const messages = await window.__U.real('lanim.getMessages', { contactIP: '${peerFingerprint}' });
      return {
        absent: contacts.ok && !contacts.data.some(c => c.fingerprint === '${peerFingerprint}'),
        empty: messages.ok && messages.data.length === 0,
        secondRetained: contacts.ok && contacts.data.some(c => c.fingerprint === '${secondFingerprint}')
      };
    })()`);
    const deletedDisk = readJson(findLanImFile('deleted-devices.json'));
    record('删除联系人后不被自动发现恢复且不再接收消息',
      !!(contactDeleted && deletionPersisted && deletionPersisted.absent && deletionPersisted.empty && deletionPersisted.secondRetained &&
        Array.isArray(deletedDisk) && deletedDisk.length > 0),
      JSON.stringify({ contactDeleted, deletionPersisted, tombstones: deletedDisk && deletedDisk.length }));

    await real('lanim.stop');
    record('运行期间无未捕获异常', exceptions.length === 0, exceptions.slice(0, 2).join(' | '));
    record('运行期间无控制台错误', consoleErrors.length === 0, consoleErrors.slice(0, 2).join(' | '));
  } catch (err) {
    record('测试执行完整', false, err && err.message);
  } finally {
    killApp();
    await peerTransfers.stop().catch(() => { });
    await sleep(600);
    try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch { }
    try { fs.rmSync(PEER_DIR, { recursive: true, force: true }); } catch { }
    log.end();
  }

  console.log((failCount ? 'FAIL ' : 'ALL PASS · ') + results.length + ' checks' + (failCount ? ' (' + failCount + ' failed)' : ''));
  process.exit(failCount ? 1 : 0);
}

main();