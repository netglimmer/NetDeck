'use strict';
/* Live Electron checks for discussion groups, file fan-out, manual endpoints,
   recent records and the confirmation-only clipboard flow. */
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const dgram = require('dgram');
const cdp = require('./cdp-client.js');
const { DeviceIdentity } = require('../../netdeck/desktop/real/lan/identity');
const { APP_NAMESPACE, PROTOCOL_VERSION, CAP_TRANSFER_V2 } = require('../../netdeck/desktop/real/lan/constants');

const APP_DIR = process.env.IPOP_APP_DIR || path.resolve(__dirname, '../../netdeck');
const ELECTRON = process.env.IPOP_ELECTRON || '/tmp/el45/electron';
const PORT = Number(process.env.IPOP_LANIM_COLLAB_UI_CDP_PORT || 9392);
const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), 'ipop-lanim-collab-'));
const OUT = process.env.IPOP_LANIM_COLLAB_UI_OUT || '/tmp/ipop-lanim-collab-ui.log';
const DISPLAY = ':' + (100 + Math.floor(Math.random() * 500));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let failed = 0;

function record(name, ok, detail) {
  if (!ok) failed += 1;
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  → ' + String(detail).slice(0, 260) : ''));
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

async function freeBase(excluded) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const base = 28000 + Math.floor(Math.random() * 26000);
    if ((excluded || []).some(value => Math.abs(value - base) < 4)) continue;
    const ports = [];
    try {
      for (const offset of [0, 1, 2]) {
        ports.push(await new Promise((resolve, reject) => {
          const server = offset === 0 ? dgram.createSocket('udp4') : net.createServer();
          server.once('error', reject);
          const listening = () => resolve(server);
          if (offset === 0) server.bind(base + offset, '127.0.0.1', listening);
          else server.listen(base + offset, '127.0.0.1', listening);
        }));
      }
      return base;
    } catch {
      /* try another range */
    } finally {
      for (const server of ports) { try { server.close(); } catch { } }
    }
  }
  throw new Error('无法找到可用端口区段');
}

function waitPort(port, timeout) {
  const deadline = Date.now() + timeout;
  return new Promise(resolve => {
    const attempt = () => {
      const socket = net.connect({ host: '127.0.0.1', port });
      const done = ok => {
        socket.destroy();
        if (ok || Date.now() >= deadline) resolve(ok);
        else setTimeout(attempt, 100);
      };
      socket.once('connect', () => done(true));
      socket.once('error', () => done(false));
    };
    attempt();
  });
}

function signed(identity, base, controlPort, dataPort, alias, message) {
  const value = Object.assign({
    type: 'HELLO',
    app: APP_NAMESPACE,
    protocol: PROTOCOL_VERSION,
    from_ip: alias,
    from_id: identity.fingerprint,
    addresses: [alias],
    from_user: '',
    avatar: '',
    controlPort,
    dataPort,
    port: base,
    caps: CAP_TRANSFER_V2,
    signPublicJwk: identity.signPublicJwk,
    exchangePublicJwk: identity.exchangePublicJwk,
    fingerprint: identity.fingerprint,
    timestamp: Date.now()
  }, message || {});
  delete value.sig;
  value.sig = identity.sign(value);
  return value;
}

function sendDatagram(base, alias, message) {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    socket.once('error', reject);
    socket.bind(0, alias, () => {
      socket.send(Buffer.from(JSON.stringify(message)), base, '127.0.0.1', error => {
        socket.close(() => error ? reject(error) : resolve());
      });
    });
  });
}

function sendControl(port, alias, message) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port, localAddress: alias });
    socket.once('error', reject);
    socket.once('connect', () => {
      socket.end(JSON.stringify(message) + '\n');
      resolve();
    });
  });
}

async function makePeer(root, name, base, alias, targetBase) {
  const identity = new DeviceIdentity(path.join(root, name));
  const controlPort = await freePort();
  const dataPort = await freePort();
  const messages = [];
  const sockets = new Set();
  const server = net.createServer({ allowHalfOpen: true }, socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.setEncoding('utf8');
    let buffer = '';
    socket.on('data', chunk => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        messages.push(message);
        if (message.type === 'MSG') {
          const ack = signed(identity, base, controlPort, dataPort, alias, {
            type: 'MSG_ACK', id: String(message.id || ''), status: 'received'
          });
          try { socket.end(JSON.stringify(ack) + '\n'); } catch { }
          return;
        }
        if (message.type === 'PING') {
          const pong = signed(identity, base, controlPort, dataPort, alias, { type: 'PONG', from_user: name });
          try { socket.end(JSON.stringify(pong) + '\n'); } catch { }
          return;
        }
        try { socket.end(); } catch { }
        return;
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(controlPort, alias, resolve);
  });
  return {
    identity, base, alias, controlPort, dataPort, messages, server, sockets,
    hello: () => sendDatagram(base, alias, signed(identity, base, controlPort, dataPort, alias, {
      type: 'HELLO', from_user: name
    })),
    send: message => sendControl(targetBase + 1, alias, signed(identity, base, controlPort, dataPort, alias, message)),
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => server.close(resolve));
    }
  };
}

const UTIL = `
  window.__U = {
    wait: ms => new Promise(r => setTimeout(r, ms || 250)),
    real: (method, params) => window.ipopReal.invoke(method, params || {}),
    hash: async hash => { location.hash = hash; await window.__U.wait(500); },
    click: async selector => {
      const el = document.querySelector(selector);
      if (!el) return false;
      el.click();
      await window.__U.wait(250);
      return true;
    }
  };
  true;
`;

async function main() {
  const base = await freeBase();
  const peerRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'netdeck-lanim-collab-peers-'));
  const peers = [
    await makePeer(peerRoot, '协同甲', base + 10, '127.0.0.2', base),
    await makePeer(peerRoot, '协同乙', base + 20, '127.0.0.3', base)
  ];
  const sourcePath = path.join(peerRoot, 'collab-sample.txt');
  fs.writeFileSync(sourcePath, 'NetDeck 文件群发 UI 样本\n', 'utf8');  const args = [
    ELECTRON, '--no-sandbox', '--disable-gpu', '--remote-debugging-port=' + PORT,
    '--user-data-dir=' + PROFILE, APP_DIR
  ];
  const xvfb = spawn('Xvfb', [DISPLAY, '-screen', '0', '1440x900x24', '-nolisten', 'tcp'], {
    env: process.env, stdio: 'ignore', detached: true
  });
  await sleep(500);
  const appEnv = Object.assign({}, process.env, { ELECTRON_ENABLE_LOGGING: '1', HOME: PROFILE, DISPLAY });
  const child = spawn(ELECTRON, args.slice(1), { env: appEnv, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  const log = fs.createWriteStream(OUT, { flags: 'w' });
  child.stdout.pipe(log);
  child.stderr.pipe(log);
  const exceptions = [];
  const consoleErrors = [];
  const xdo = (...command) => spawnSync('xdotool', command, { env: appEnv, encoding: 'utf8', timeout: 7000 });
  const stop = async () => {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { } }
    try { process.kill(-xvfb.pid, 'SIGKILL'); } catch { try { xvfb.kill('SIGKILL'); } catch { } }
    await Promise.allSettled(peers.map(peer => peer.close()));
  };

  try {
    const target = await cdp.attachPage(PORT, 'index.html');
    const client = await cdp.connect(target.webSocketDebuggerUrl);
    await client.send('Runtime.enable');
    await client.send('Page.enable');
    client.on(msg => {
      if (msg.method === 'Runtime.exceptionThrown') {
        const detail = msg.params && msg.params.exceptionDetails;
        exceptions.push((detail && ((detail.exception && detail.exception.description) || detail.text)) || 'unknown');
      }
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        const text = (msg.params.args || []).map(arg => arg.value != null ? arg.value : (arg.description || arg.type)).join(' ');
        if (!/Failed to load resource|favicon|GPU|dbus|EGL|Fontconfig/i.test(text)) consoleErrors.push(text);
      }
    });
    const evaluate = async expression => {
      const result = await client.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) {
        throw new Error('eval failed: ' + ((result.exceptionDetails.exception && result.exceptionDetails.exception.description) || result.exceptionDetails.text));
      }
      return result.result && result.result.value;
    };
    const real = async (method, params) => evaluate(`window.__U.real(${JSON.stringify(method)}, ${JSON.stringify(params || {})})`) || { ok: false };
    const waitFor = async (expression, timeout) => {
      const limit = Date.now() + (timeout || 12000);
      let last = null;
      while (Date.now() < limit) {
        last = await evaluate(expression);
        if (last) return last;
        await sleep(250);
      }
      return last;
    };
    const ready = await waitFor(`!!window.ipopReal && !!window.IPOP && !!document.querySelector('#view .page')`, 32000);
    record('协同 UI 测试应用启动', !!ready);
    if (!ready) throw new Error('应用未就绪');
    await evaluate(UTIL);
    const started = await real('lanim.updateConfig', { port: base, username: '协同主端' });
    const startResult = await real('lanim.start');
    const running = await waitFor(`window.IPOP.state.lanim && window.IPOP.state.lanim.running === true`);
    const listening = running ? await waitPort(base + 1, 10000) : false;
    record('局域网服务按隔离端口启动', !!(started.ok && startResult.ok && running && listening), 'base=' + base);
    if (!running || !listening) throw new Error('局域网服务未启动');

    await Promise.all(peers.map(peer => peer.hello()));
    let contactResult = await waitFor(`(async () => {
      const result = await window.__U.real('lanim.getContacts');
      return result.ok && (result.data || []).length === 2 ? result.data : null;
    })()`);
    if (!contactResult) {
      const added = [];
      for (const peer of peers) {
        added.push(await real('lanim.addContact', { ip: peer.alias, controlPort: peer.controlPort }));
      }
      console.log('[diagnostic] manual contact probe: ' + JSON.stringify(added.map(item => ({ ok: item.ok, username: item.data && item.data.contact && item.data.contact.username }))));
      contactResult = await waitFor(`(async () => {
        const result = await window.__U.real('lanim.getContacts');
        return result.ok && (result.data || []).length === 2 ? result.data : null;
      })()`);
    }
    const contacts = await waitFor(`(window.IPOP.state.lanim.contacts || []).length === 2 ? window.IPOP.state.lanim.contacts : null`);
    const contactDebug = contacts ? null : await evaluate(`(async () => {
      const state = await window.__U.real('lanim.getState');
      return { data: state.data && { contacts: state.data.contacts, discovery: state.data.discovery }, rendered: window.IPOP.state.lanim.contacts };
    })()`);
    record('两名签名设备进入联系人列表', !!(contactResult && contacts && contacts.length === 2), JSON.stringify(contactDebug || (contacts && contacts.map(item => item.username).join(','))));
    if (!contacts) throw new Error('两名测试设备未进入联系人列表');
    await evaluate(`window.__U.hash('#/lanim')`);

    const createOpened = await evaluate(`window.__U.click('[data-action="lanim-create-group"]')`);
    await evaluate(`(() => {
      const input = document.getElementById('lanim-group-name');
      if (input) input.value = 'UI 研发讨论';
      document.querySelectorAll('[data-lanim-create-modal] input[type=checkbox]').forEach(item => { item.checked = true; });
    })()`);
    await evaluate(`window.__U.click('[data-action="lanim-create-group-confirm"]')`);
    const groupReady = await waitFor(`(() => {
      const group = (window.IPOP.state.lanim.groups || [])[0];
      return group && window.IPOP.state.lanimSelectedGroup === group.id && document.querySelector('.lanim-group') ? group : null;
    })()`);
    record('创建讨论组并进入群聊', !!(createOpened && groupReady && groupReady.memberCount === 3), groupReady && groupReady.name);

    await evaluate(`(() => {
      const input = document.querySelector('[data-lanim-input]');
      if (input) { input.value = '群聊 UI 直发消息'; input.dispatchEvent(new Event('input', { bubbles: true })); }
    })()`);
    await evaluate(`window.__U.click('[data-action="lanim-send-group-message"]')`);
    const delivered = await waitFor(`(() => {
      const text = document.querySelector('.lanim-messages');
      return text && text.textContent.includes('群聊 UI 直发消息') && text.textContent.includes('2/2 已送达') ? text.textContent.replace(/\\s+/g, ' ').slice(-120) : null;
    })()`);
    const peerGroupMessages = peers.map(peer => peer.messages.filter(item => item.type === 'MSG' && item.groupId && item.content === '群聊 UI 直发消息').length);
    record('群消息逐台直发并显示投递状态', !!delivered && peerGroupMessages.every(count => count === 1), JSON.stringify({ delivered, peerGroupMessages }));

    const group = await evaluate(`(window.IPOP.state.lanim.groups || [])[0]`);
    if (!group) throw new Error('讨论组未创建，无法继续接收群消息验证');
    const selfFingerprint = await evaluate(`window.IPOP.state.lanim.securityFingerprint`);
    await peers[0].send({
      type: 'MSG', id: 'incoming-group-ui', content: '对端群消息 UI 回显', msgType: 'text',
      groupId: group.id, groupName: group.name,
      groupMembers: [selfFingerprint].concat(peers.map(peer => peer.identity.fingerprint))
    });
    const incomingGroup = await waitFor(`(() => {
      const text = document.querySelector('.lanim-messages');
      return text && text.textContent.includes('对端群消息 UI 回显') ? true : null;
    })()`);
    record('接收群消息并刷新群聊气泡', !!incomingGroup);
    await evaluate(`window.__U.click('[data-action="lanim-group-members"]')`);
    const memberCount = await evaluate(`document.querySelectorAll('.modal .lanim-choice').length`);
    record('群成员弹窗包含自身与两名对端', memberCount === 3, 'members=' + memberCount);
    await evaluate(`window.__U.click('[data-action="close-modal"]')`);

    const batchOpened = await evaluate(`window.__U.click('[data-action="lanim-batch-files"]')`);
    const batchTargets = await evaluate(`document.querySelectorAll('[data-lanim-batch-target]').length`);
    await evaluate(`document.querySelectorAll('[data-lanim-batch-target]').forEach(item => { item.checked = true; item.dispatchEvent(new Event('change', { bubbles: true })); })`);
    await evaluate(`window.__U.click('[data-action="lanim-batch-add-files"]')`);
    let dialogId = '';
    for (let attempt = 0; attempt < 30 && !dialogId; attempt += 1) {
      const found = xdo('search', '--onlyvisible', '--name', '选择要发送');
      dialogId = String(found.stdout || '').trim().split(/\s+/).pop() || '';
      if (!dialogId) await sleep(200);
    }
    if (dialogId) {
      xdo('windowfocus', dialogId);
      xdo('key', '--clearmodifiers', 'ctrl+l');
      await sleep(500);
      spawnSync('import', ['-display', appEnv.DISPLAY, '-window', 'root', '/tmp/ipop-lanim-file-dialog.png'], { env: appEnv, timeout: 7000 });
      xdo('type', '--clearmodifiers', '--delay', '1', sourcePath);
      await sleep(700);
      const geometry = String(xdo('getwindowgeometry', '--shell', dialogId).stdout || '');
      const width = Number((/WIDTH=(\d+)/.exec(geometry) || [])[1]) || 1440;
      const height = Number((/HEIGHT=(\d+)/.exec(geometry) || [])[1]) || 900;
      xdo('mousemove', '--window', dialogId, String(width - 58), String(height - 40), 'click', '1');
    }
    const batchFile = await waitFor(`(() => {
      const list = document.querySelector('.lanim-batch-files');
      return list && list.textContent.includes('collab-sample.txt') ? list.textContent.trim() : null;
    })()`);
    record('文件群发弹窗支持多接收人与原生多文件选择', !!(batchOpened && batchTargets === 2 && batchFile), JSON.stringify({ batchTargets, batchFile, dialogId }));
    await evaluate(`window.__U.click('[data-action="lanim-batch-send"]')`);
    const batchTransfers = await waitFor(`(async () => {
      const result = await window.__U.real('lanim.listTransfers');
      const items = (result.data || []).filter(item => item.fileName === 'collab-sample.txt');
      return items.length === 2 && !document.querySelector('[data-lanim-batch-modal]') ? items : null;
    })()`);
    record('群发为两名联系人创建独立传输任务', !!(batchTransfers && batchTransfers.length === 2), batchTransfers && batchTransfers.map(item => item.status).join(','));

    await evaluate(`window.__U.click('[data-action="lanim-recent"]')`);
    const recent = await evaluate(`document.querySelector('.lanim-recent-list') && document.querySelector('.lanim-recent-list').textContent`);
    record('最近记录显示讨论组与文件', !!(recent && recent.includes('UI 研发讨论') && recent.includes('collab-sample.txt')), recent && recent.replace(/\s+/g, ' ').slice(0, 160));
    await evaluate(`window.__U.click('[data-action="close-modal"]')`);

    await evaluate(`window.__U.click('[data-action="lanim-endpoints"]')`);
    await evaluate(`(() => {
      const ip = document.getElementById('lanim-endpoint-ip');
      const port = document.getElementById('lanim-endpoint-port');
      const control = document.getElementById('lanim-endpoint-control');
      if (ip) ip.value = '${peers[0].alias}';
      if (port) port.value = '${base + 10}';
      if (control) control.value = '${peers[0].controlPort}';
    })()`);
    await evaluate(`window.__U.click('[data-action="lanim-save-endpoint"]')`);
    const endpointSaved = await waitFor(`(() => {
      const list = document.querySelector('.lanim-endpoint-list');
      return list && list.textContent.includes('${base + 10}') && list.textContent.includes('控制通道可达') ? list.textContent.replace(/\\s+/g, ' ') : null;
    })()`);
    record('手动端点并行诊断并保存 TCP 可达状态', !!endpointSaved, endpointSaved && endpointSaved.slice(0, 180));
    await evaluate(`window.__U.click('[data-action="lanim-remove-endpoint"]')`);
    const endpointRemoved = await waitFor(`(() => {
      const list = document.querySelector('.lanim-endpoint-list');
      return list && !list.textContent.includes('${base + 10}') ? true : null;
    })()`);
    record('手动端点可从界面删除', !!endpointRemoved);
    await evaluate(`window.__U.click('[data-action="close-modal"]')`);

    await evaluate(`window.__U.click('[data-action="lanim-clipboard"]')`);
    const clipboardDefault = await evaluate(`!document.querySelector('[data-lanim-clipboard-enabled]').checked`);
    record('剪贴板接收默认关闭', clipboardDefault);
    await evaluate(`(() => {
      const toggle = document.querySelector('[data-lanim-clipboard-enabled]');
      toggle.checked = true;
      toggle.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    const clipboardEnabled = await waitFor(`window.IPOP.state.lanim.clipboard && window.IPOP.state.lanim.clipboard.enabled === true`);
    record('剪贴板接收开关持久化到协同状态', !!clipboardEnabled);
    await evaluate(`(() => {
      const select = document.getElementById('lanim-clipboard-target');
      const text = document.getElementById('lanim-clipboard-text');
      select.value = ${JSON.stringify(peers[0].identity.fingerprint)};
      select.dispatchEvent(new Event('change', { bubbles: true }));
      text.value = '从 UI 发送的剪贴板文本';
    })()`);
    await evaluate(`window.__U.click('[data-action="lanim-clipboard-send"]')`);
    const clipboardSent = await waitFor(`${JSON.stringify(peers[0].messages)}.some(item => item.type === 'MSG' && item.msgType === 'clipboard' && item.content === '从 UI 发送的剪贴板文本')`, 8000);
    record('剪贴板文本通过控制通道发送', !!clipboardSent);
    await peers[0].send({
      type: 'MSG', id: 'clipboard-accept-ui', msgType: 'clipboard', clipboardId: 'clipboard-accept-ui',
      content: '需要确认写入的文本', to_ip: '127.0.0.2'
    });
    await peers[1].send({
      type: 'MSG', id: 'clipboard-reject-ui', msgType: 'clipboard', clipboardId: 'clipboard-reject-ui',
      content: '应当被拒绝的文本', to_ip: '127.0.0.3'
    });
    const clipboardPending = await waitFor(`window.IPOP.state.lanim.clipboard.pending.length === 2 && document.querySelectorAll('.lanim-clipboard-item').length === 2`);
    record('收到的剪贴板仅进入待确认队列', !!clipboardPending);
    await evaluate(`window.__U.click('[data-action="lanim-clipboard-accept"][data-id="clipboard-accept-ui"]')`);
    await sleep(700);
    const clipboardDebug = await evaluate(`(async () => {
      const state = window.IPOP.state.lanim.clipboard;
      return { pending: state.pending.map(item => item.id) };
    })()`);
    const xclipText = spawnSync('xclip', ['-selection', 'clipboard', '-o'], { env: appEnv, encoding: 'utf8', timeout: 3000 }).stdout || '';
    clipboardDebug.xclipText = xclipText;
    const clipboardWritten = clipboardDebug.pending.length === 1 && clipboardDebug.xclipText === '需要确认写入的文本';
    record('确认后写入本机剪贴板并移除待办', clipboardWritten, JSON.stringify(clipboardDebug));
    await evaluate(`window.__U.click('[data-action="lanim-clipboard-reject"][data-id="clipboard-reject-ui"]')`);
    const clipboardRejected = await waitFor(`window.IPOP.state.lanim.clipboard.pending.length === 0 && document.querySelectorAll('.lanim-clipboard-item').length === 0`);
    record('拒绝后移除待办且不写入内容', !!clipboardRejected);
    await evaluate(`window.__U.click('[data-action="close-modal"]')`);

    await evaluate(`window.__U.click('[data-action="lanim-back-contacts"]')`);
    await waitFor(`!window.IPOP.state.lanimMobileChat && !!document.querySelector('.lanim-tools')`);
    await client.send('Emulation.setDeviceMetricsOverride', { width: 900, height: 700, deviceScaleFactor: 1, mobile: false });
    await sleep(500);
    const narrow = await evaluate(`(() => {
      const tools = document.querySelector('.lanim-tools');
      const style = tools && getComputedStyle(tools);
      const rows = tools && new Set(Array.from(tools.querySelectorAll('button')).map(item => Math.round(item.getBoundingClientRect().top))).size;
      const modalOpen = !!document.querySelector('.modal');
      return {
        tools: tools && tools.getBoundingClientRect().width,
        rows,
        overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
        modalOpen
      };
    })()`);
    record('窄窗口协同工具栏保持两列且无横向溢出', !!(narrow && !narrow.overflow && narrow.rows === 2), JSON.stringify(narrow));

    const groupShot = await client.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync('/tmp/ipop-lanim-collab-group.png', Buffer.from(groupShot.data, 'base64'));
    record('运行期间无未捕获异常', exceptions.length === 0, exceptions.join('\n'));
    record('运行期间无控制台错误', consoleErrors.length === 0, consoleErrors.join('\n'));
  } finally {
    await stop();
  }
  if (failed) {
    console.error(`COLLAB_UI_FAILED ${failed}`);
    process.exitCode = 1;
    return;
  }
  console.log('COLLAB_UI_PASSED');
}

main().catch(error => {
  console.error(error && error.stack ? error.stack : error);
  process.exitCode = 1;
});
