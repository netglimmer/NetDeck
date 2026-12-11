'use strict';
/* LAN IM 联系人体验端到端 UI 检查（真实 Electron 渲染层 + 真实协议对端）：
   1) 文件传完后会话里要出现“传输记录”卡片，且它只是本机记录：不入队、不算未读；
   2) 联系人行只显示在线/离线，不再拼“刚刚在线”；
   3) 联系人可改备注（只写本机、不被名片改名覆盖）、可勾选批量删除；
   4) 同一设备换 IP 后仍复用同一联系人，主地址跟随新地址且界面标出“已换地址”。 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const dgram = require('dgram');
const cdp = require('./cdp-client.js');
const { LanIM } = require('../../netdeck/desktop/real/lan-im');

const APP_DIR = process.env.IPOP_APP_DIR || path.resolve(__dirname, '../../netdeck');
const ELECTRON = process.env.IPOP_ELECTRON || '/tmp/el45/electron';
const PORT = Number(process.env.IPOP_LANIM_UI_CDP_PORT || 9397);
const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), 'ipop-lanim-contacts-'));
const PEER_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ipop-lanim-contacts-peer-'));
const OUT = process.env.IPOP_LANIM_UI_OUT || '/tmp/ipop-lanim-contacts-ui.log';
const DISPLAY = ':' + (100 + Math.floor(Math.random() * 500));
const LOOPBACK = '127.0.0.1';
/* 回环网段的第二个地址：用来模拟“同一台设备换了 IP”。 */
const ALT_IP = '127.0.0.2';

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
    probe.listen(0, LOOPBACK, () => {
      const port = probe.address().port;
      probe.close(() => resolve(port));
    });
  });
}
async function freeBase(exclude) {
  const taken = new Set(exclude || []);
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const base = 45000 + Math.floor(Math.random() * 10000);
    if (taken.has(base)) continue;
    const probes = [];
    try {
      for (const offset of [0, 1, 2]) {
        probes.push(await new Promise((resolve, reject) => {
          const server = net.createServer();
          server.once('error', reject);
          server.listen(base + offset, LOOPBACK, () => resolve(server));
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
/* 引擎落盘有 500ms 去抖，磁盘断言要等一等再看。 */
async function waitDisk(name, predicate, timeout) {
  const deadline = Date.now() + (timeout || 6000);
  let last = null;
  for (;;) {
    const file = findLanImFile(name);
    last = file ? readJson(file) : null;
    if (last != null && predicate(last)) return last;
    if (Date.now() >= deadline) return last;
    await sleep(250);
  }
}

/* 从指定回环地址发一条报文：模拟对端换网后的广播。 */
function sendDatagram(payload, port, bindAddress) {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    socket.once('error', error => { try { socket.close(); } catch { } reject(error); });
    socket.bind(0, bindAddress || LOOPBACK, () => {
      socket.send(Buffer.from(JSON.stringify(payload)), port, LOOPBACK, error => {
        socket.close(() => error ? reject(error) : resolve());
      });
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
    row: key => {
      const el = document.querySelector('.lanim-contact[data-ip="' + key + '"]');
      if (!el) return null;
      const meta = el.querySelector('.lanim-contact-meta');
      return {
        name: (el.querySelector('.lanim-contact-name') || {}).textContent || '',
        meta: meta ? meta.textContent : '',
        title: meta ? (meta.getAttribute('title') || '') : '',
        moved: !!el.querySelector('.lanim-ip-moved'),
        check: !!el.querySelector('input[data-lanim-contact-check]'),
        checked: !!(el.querySelector('input[data-lanim-contact-check]') || {}).checked,
        tags: Array.from(el.querySelectorAll('.lanim-tag')).map(tag => tag.textContent)
      };
    },
    notes: () => Array.from(document.querySelectorAll('.lanim-messages .lanim-file-note')).map(el => ({
      cls: el.className,
      name: (el.querySelector('.lanim-file-note-name') || {}).textContent || '',
      meta: (el.querySelector('.lanim-file-note-meta') || {}).textContent || '',
      openFile: !!el.querySelector('[data-action="lanim-open-transfer-file"]'),
      openDir: !!el.querySelector('[data-action="lanim-open-transfer-directory"]'),
      path: (el.querySelector('.lanim-transfer-path') || {}).textContent || ''
    })),
    head: () => {
      const title = document.querySelector('.lanim-chat-head .card-title');
      const sub = document.querySelector('.lanim-chat-head .card-sub');
      if (!title || !sub) return null;
      return {
        title: title.textContent,
        origin: (title.querySelector('.lanim-name-origin') || {}).textContent || '',
        sub: sub.textContent,
        subTitle: sub.getAttribute('title') || ''
      };
    }
  };
  true;
`;

async function main() {
  const xvfb = spawn('Xvfb', [DISPLAY, '-screen', '0', '1440x900x24', '-nolisten', 'tcp'], {
    env: process.env, stdio: 'ignore', detached: true
  });
  await sleep(500);
  const appEnv = Object.assign({}, process.env, { ELECTRON_ENABLE_LOGGING: '1', HOME: PROFILE, DISPLAY });
  const child = spawn(ELECTRON, [
    '--no-sandbox', '--disable-gpu',
    '--remote-debugging-port=' + PORT,
    '--user-data-dir=' + PROFILE,
    APP_DIR
  ], { env: appEnv, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  const log = fs.createWriteStream(OUT, { flags: 'w' });
  child.stdout.pipe(log);
  child.stderr.pipe(log);
  const killApp = () => {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { } }
    try { process.kill(-xvfb.pid, 'SIGKILL'); } catch { try { xvfb.kill('SIGKILL'); } catch { } }
  };

  /* 真实协议栈对端：双向传输、广播换网都要走真报文。 */
  const appBase = await freeBase();
  const peerBase = await freeBase([appBase]);
  const peerIM = new LanIM({ dataDir: PEER_DIR, getStack: () => 'v4' });
  peerIM.config.port = peerBase;
  peerIM.saveConfig();
  const peerAccepted = [];
  peerIM.on('file-request', request => peerAccepted.push(request));
  await peerIM.start();
  await peerIM.updateConfig({ bindIP: LOOPBACK, username: '原始名片名' });
  const peerFingerprint = peerIM.identity.fingerprint;

  let client = null;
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
  function peerHello(extra) {
    return peerIM.protectControl(peerIM.envelope('HELLO', Object.assign({
      from_ip: LOOPBACK,
      addresses: [LOOPBACK]
    }, extra || {})));
  }
  async function refreshContacts() {
    await evaluate(`(async () => {
      const btn = document.querySelector('[data-action="lanim-refresh"]');
      if (btn) btn.click();
      await window.__U.wait(400);
    })()`);
  }

  try {
    const target = await cdp.attachPage(PORT, 'index.html');
    client = await cdp.connect(target.webSocketDebuggerUrl);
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

    const ready = await waitFor(`!!window.ipopReal && !!window.IPOP && !!document.querySelector('#view .page')`, 32000);
    record('应用启动并暴露 UI 状态', !!ready);
    if (!ready) throw new Error('应用未就绪');
    await evaluate(UTIL);

    const cfg = await real('lanim.updateConfig', { port: appBase, bindIP: LOOPBACK, username: 'UI联系人测试' });
    const started = await real('lanim.start');
    const running = await waitFor(`window.IPOP.state.lanim && window.IPOP.state.lanim.running === true`);
    record('引擎按测试端口启动', !!(cfg.ok && started.ok && running), 'base=' + appBase);
    if (!running) throw new Error('LAN IM 未启动');

    await evaluate(`window.__U.hash('#/lanim')`);
    const added = await real('lanim.addContact', { ip: LOOPBACK, controlPort: peerIM.controlPort });
    const peerKey = added.ok && added.contact ? added.contact.fingerprint : peerFingerprint;
    const linked = await waitFor(`(() => {
      const contacts = window.IPOP.state.lanim.contacts || [];
      const peer = contacts.find(c => (c.fingerprint || c.deviceId) === '${peerKey}');
      return peer ? { count: contacts.length, ip: peer.ip, status: peer.status, remark: peer.remark || '' } : null;
    })()`);
    record('应用与真实对端建立联系人', !!(added.ok && linked && linked.count === 1), JSON.stringify({ added, linked }));
    const appLink = await peerIM.addContactByIP(LOOPBACK, { controlPort: appBase + 1 });
    const appFingerprint = appLink && appLink.contact ? appLink.contact.fingerprint : '';

    /* ---- 1. 状态口径：联系人行只显示在线/离线 ---- */
    const onlineRow = await waitFor(`(() => {
      const r = window.__U.row('${peerKey}');
      return r && r.meta.indexOf('在线') !== -1 ? r : null;
    })()`);
    record('在线联系人行只显示“在线”，无“刚刚在线/未连接”',
      !!(onlineRow && onlineRow.meta.indexOf('刚刚在线') === -1 && onlineRow.meta.indexOf('最后在线') === -1 &&
        onlineRow.meta.indexOf('未连接') === -1 && /\d+\.\d+\.\d+\.\d+/.test(onlineRow.meta)),
      JSON.stringify(onlineRow));

    /* 离线联系人（含 recent lastSeen）也必须只写“离线”：这是用户投诉的那一行。 */
    const offlineRender = await evaluate(`(() => {
      const html = Pages._lanIM_contactItem({
        ip: '192.0.2.31', deviceId: 'fp-off', fingerprint: 'fp-off', username: '离线的同事',
        status: 'offline', lastSeen: Date.now() - 4000, addresses: ['192.0.2.31']
      }, '', false, false);
      const host = document.createElement('div');
      host.innerHTML = html;
      const meta = host.querySelector('.lanim-contact-meta');
      return { text: meta.textContent.replace(/\\s+/g, ' '), title: meta.getAttribute('title') || '', html: html.length > 0 };
    })()`);
    record('离线联系人行只输出“离线”，时间信息降级到悬浮提示',
      !!(offlineRender && offlineRender.text.indexOf('离线') !== -1 && offlineRender.text.indexOf('刚刚在线') === -1 &&
        offlineRender.text.indexOf('分钟前') === -1 && offlineRender.title.indexOf('最后在线') !== -1),
      JSON.stringify(offlineRender));

    /* ---- 2. 传完文件后会话里出现传输记录卡片 ---- */
    await evaluate(`(async () => {
      const el = document.querySelector('.lanim-contact[data-ip="${peerKey}"]');
      if (el) el.click();
      await window.__U.wait(700);
      await window.__U.real('lanim.setContactTrusted', { ip: '${peerKey}', trusted: true });
    })()`);
    const badgeBefore = await evaluate(`window.__U.nav()`);
    const outgoingFile = path.join(PEER_DIR, '会话记录-发送.txt');
    fs.writeFileSync(outgoingFile, 'NETDECK_UI_TRANSFER_' + 'x'.repeat(6000));
    const beforeRequests = peerAccepted.length;
    const sent = await real('lanim.sendFile', { toIP: peerKey, filePath: outgoingFile });
    /* 对端接受：走真实数据通道，两端都会收到 file-complete。 */
    const offer = await (async () => {
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        if (peerAccepted.length > beforeRequests) return peerAccepted[peerAccepted.length - 1];
        await sleep(150);
      }
      return null;
    })();
    let accepted = null;
    if (offer) {
      const savePath = path.join(PEER_DIR, 'received', '会话记录-发送.txt');
      accepted = await peerIM.acceptFile(offer.transferId, savePath).catch(error => ({ ok: false, error: error.message }));
    }
    const outNote = await waitFor(`(() => {
      const notes = window.__U.notes();
      return notes.find(note => note.name === '会话记录-发送.txt') || null;
    })()`, 20000);
    const noteDebug = outNote ? null : await evaluate(`(async () => ({
      sent, offered: !!offer, accepted,
      transfers: (window.IPOP.state.lanim.transfers || []).map(t => ({ id: t.transferId, status: t.status, dir: t.direction })),
      messages: ((await window.__U.real('lanim.getMessages', { contactIP: '${peerKey}' })).data || []).map(m => ({ type: m.msgType, status: m.status }))
    }))()`);
    record('发送完成后会话出现文件记录卡片（名称/方向/状态）',
      !!(sent.ok && offer && accepted && accepted.ok !== false && outNote &&
        outNote.cls.indexOf('status-complete') !== -1 && outNote.meta.indexOf('发送') !== -1 &&
        outNote.meta.indexOf('已完成') !== -1 && outNote.meta.indexOf('KB') !== -1),
      JSON.stringify({ sent, offer: offer && offer.transferId, accepted, outNote, noteDebug }));

    const storedNote = await waitFor(`(async () => {
      const r = await window.__U.real('lanim.getMessages', { contactIP: '${peerKey}' });
      const items = ((r.data || []).filter(m => m.msgType === 'transfer'));
      return items.length ? items : null;
    })()`, 10000);
    const queueState = await evaluate(`(async () => {
      const r = await window.__U.real('lanim.getMessages', { contactIP: '${peerKey}' });
      const list = r.data || [];
      const state = await window.__U.real('lanim.getState');
      return {
        queued: list.filter(m => m.status === 'queued').length,
        pending: (state.data || {}).pending,
        noteId: (list.find(m => m.msgType === 'transfer') || {}).id || '',
        noteStatus: (list.find(m => m.msgType === 'transfer') || {}).status || ''
      };
    })()`);
    record('传输记录是本机记录：不入队、不算未读、id 幂等',
      !!(storedNote && storedNote.length === 1 && storedNote[0].id === 'transfer:' + (offer && offer.transferId) &&
        storedNote[0].direction === 'outgoing' && storedNote[0].status === 'sent' &&
        storedNote[0].transfer && storedNote[0].transfer.status === 'complete' &&
        storedNote[0].transfer.fileName === '会话记录-发送.txt' && storedNote[0].transfer.sourcePath === outgoingFile &&
        queueState && queueState.queued === 0 && !queueState.pending),
      JSON.stringify({ storedNote, queueState }));

    /* ---- 3. 接收方向同样留记录，且不产生新消息提醒 ---- */
    const incomingFile = path.join(PEER_DIR, '会话记录-接收.txt');
    fs.writeFileSync(incomingFile, 'NETDECK_UI_INBOUND_' + 'y'.repeat(3000));
    const peerSend = await peerIM.sendFile(appFingerprint || peerIM.resolveContact(LOOPBACK).deviceId, incomingFile)
      .catch(error => ({ ok: false, error: error.message }));
    const inNote = await waitFor(`(() => {
      const notes = window.__U.notes();
      return notes.find(note => note.name === '会话记录-接收.txt') || null;
    })()`, 20000);
    const badgeAfter = await evaluate(`window.__U.nav()`);
    record('对端发来的文件传完后也留一条“接收”记录，且不触发未读提醒',
      !!(peerSend && peerSend.ok !== false && inNote && inNote.cls.indexOf('status-complete') !== -1 &&
        inNote.meta.indexOf('接收') !== -1 && inNote.meta.indexOf('已完成') !== -1 &&
        badgeAfter && badgeAfter.badge === '' && !badgeAfter.flash),
      JSON.stringify({ peerSend, inNote, badgeBefore, badgeAfter }));
    const noteCount = await evaluate(`(async () => {
      const r = await window.__U.real('lanim.getMessages', { contactIP: '${peerKey}' });
      const list = (r.data || []).filter(m => m.msgType === 'transfer');
      return { count: list.length, ui: document.querySelectorAll('.lanim-messages .lanim-file-note').length,
        fakeText: (r.data || []).some(m => m.direction === 'incoming' && m.msgType === 'text') };
    })()`);
    record('一次传输只留一条记录，界面与存储数量一致',
      !!(noteCount && noteCount.count === 2 && noteCount.ui === 2 && noteCount.fakeText === false), JSON.stringify(noteCount));

    /* ---- 3b. 发文件夹：记录要说明白是文件夹、几个文件 ---- */
    const folderPath = path.join(PEER_DIR, '会话记录-资料包');
    fs.mkdirSync(path.join(folderPath, '子目录'), { recursive: true });
    fs.writeFileSync(path.join(folderPath, '说明.txt'), 'A' .repeat(2048));
    fs.writeFileSync(path.join(folderPath, '数据.csv'), 'B'.repeat(4096));
    fs.writeFileSync(path.join(folderPath, '子目录', '附件.log'), 'C'.repeat(1024));
    const folderBefore = peerAccepted.length;
    const folderSent = await real('lanim.sendFile', { toIP: peerKey, filePath: folderPath });
    const folderOffer = await (async () => {
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        if (peerAccepted.length > folderBefore) return peerAccepted[peerAccepted.length - 1];
        await sleep(150);
      }
      return null;
    })();
    const folderAccepted = folderOffer
      ? await peerIM.acceptFile(folderOffer.transferId, path.join(PEER_DIR, 'received-folder') + '/')
        .catch(error => ({ ok: false, error: error.message }))
      : null;
    const folderNote = await waitFor(`(() => {
      const note = window.__U.notes().find(item => item.name === '会话记录-资料包');
      if (!note) return null;
      return note;
    })()`, 20000);
    const folderStored = await evaluate(`(async () => {
      const r = await window.__U.real('lanim.getMessages', { contactIP: '${peerKey}' });
      const note = (r.data || []).find(m => m.msgType === 'transfer' && m.transfer && m.transfer.fileName === '会话记录-资料包');
      return note ? { id: note.id, direction: note.direction, status: note.status, content: note.content,
        isFolder: note.transfer.isFolder, fileCount: note.transfer.fileCount, totalSize: note.transfer.totalSize } : null;
    })()`);
    record('发文件夹完成后记录写明“文件夹 · 3 个文件”',
      !!(folderSent.ok && folderOffer && folderAccepted && folderAccepted.ok !== false &&
        folderNote && folderNote.cls.indexOf('status-complete') !== -1 &&
        folderNote.meta.indexOf('文件夹') !== -1 && folderNote.meta.indexOf('3 个文件') !== -1 &&
        folderStored && folderStored.id === 'transfer:' + folderOffer.transferId &&
        folderStored.isFolder === true && folderStored.fileCount === 3 && folderStored.direction === 'outgoing' &&
        folderStored.content.indexOf('文件夹「会话记录-资料包」') !== -1),
      JSON.stringify({ folderSent, folder: folderOffer && folderOffer.transferId, folderAccepted, folderNote, folderStored }));

    /* ---- 4. 修改备注：列表、会话标题、搜索都用备注 ---- */
    const openRemark = await evaluate(`(async () => {
      const btn = document.querySelector('.lanim-contact[data-ip="${peerKey}"] [data-action="lanim-contact-menu"]');
      if (!btn) return 'missing-menu-button';
      btn.click();
      await window.__U.wait(300);
      const item = document.querySelector('.context-menu [data-menu-id="lanim-remark"]');
      if (!item) return 'missing-remark-item';
      item.click();
      await window.__U.wait(400);
      const input = document.getElementById('lanim-remark-input');
      return input ? { maxlength: input.getAttribute('maxlength'), hint: (document.querySelector('.overlay .mini-note') || {}).textContent || '' } : 'missing-input';
    })()`);
    record('联系人菜单可打开备注弹窗（限制 24 字）',
      !!(openRemark && openRemark.maxlength === '24' && openRemark.hint.indexOf('对方改名') !== -1), JSON.stringify(openRemark));
    const saved = await evaluate(`(async () => {
      const input = document.getElementById('lanim-remark-input');
      input.value = '   机房跳板机  ';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      const buttons = document.querySelectorAll('[data-action="lanim-save-remark"]');
      buttons[buttons.length - 1].click();
      await window.__U.wait(900);
      return { row: window.__U.row('${peerKey}'), head: window.__U.head() };
    })()`);
    const remarkDisk = await evaluate(`(async () => {
      const r = await window.__U.real('lanim.getContacts');
      const peer = (r.data || []).find(c => (c.fingerprint || c.deviceId) === '${peerKey}');
      return peer ? { remark: peer.remark || '', displayName: peer.displayName || '' } : null;
    })()`);
    const diskList = await waitDisk('devices.json',
      list => Array.isArray(list) && list.some(item => item.fingerprint === peerFingerprint && item.remark === '机房跳板机'));
    const diskPeer = Array.isArray(diskList) ? diskList.find(item => item.fingerprint === peerFingerprint) : null;
    record('备注保存后列表与会话标题改用备注，原名片名保留为提示',
      !!(saved && saved.row && saved.row.name.indexOf('机房跳板机') !== -1 && saved.row.name.indexOf('原始名片名') === -1 &&
        saved.row.tags.indexOf('备注') !== -1 && saved.head && saved.head.title.indexOf('机房跳板机') !== -1 &&
        saved.head.origin.indexOf('原始名片名') !== -1 && remarkDisk && remarkDisk.remark === '机房跳板机' &&
        remarkDisk.displayName === '机房跳板机' && diskPeer && diskPeer.remark === '机房跳板机'),
      JSON.stringify({ saved, remarkDisk, disk: diskPeer && diskPeer.remark }));

    /* 名片改名不得覆盖备注（对方在报文里自称别的名字）。 */
    await sendDatagram(peerHello({ from_user: '对方改的名', addresses: [LOOPBACK] }), appBase, LOOPBACK);
    const afterRename = await waitFor(`(async () => {
      const r = await window.__U.real('lanim.getContacts');
      const peer = (r.data || []).find(c => (c.fingerprint || c.deviceId) === '${peerKey}');
      if (!peer || peer.username !== '对方改的名') return null;
      return { remark: peer.remark || '', displayName: peer.displayName || '', row: window.__U.row('${peerKey}') };
    })()`, 10000);
    record('对端改名不会覆盖本机备注',
      !!(afterRename && afterRename.remark === '机房跳板机' && afterRename.displayName === '机房跳板机' &&
        afterRename.row && afterRename.row.name.indexOf('机房跳板机') !== -1), JSON.stringify(afterRename));

    /* 搜索按备注命中，未命中时列表过滤掉该联系人。 */
    const search = await evaluate(`(async () => {
      const field = document.querySelector('[data-lanim-search]');
      if (!field) return 'missing-search';
      const placeholder = field.getAttribute('placeholder') || '';
      field.value = '跳板';
      field.dispatchEvent(new Event('input', { bubbles: true }));
      await window.__U.wait(700);
      const hit = !!document.querySelector('.lanim-contact[data-ip="${peerKey}"]');
      field.value = 'zzz-不存在';
      field.dispatchEvent(new Event('input', { bubbles: true }));
      await window.__U.wait(700);
      const miss = !!document.querySelector('.lanim-contact[data-ip="${peerKey}"]');
      field.value = '';
      field.dispatchEvent(new Event('input', { bubbles: true }));
      await window.__U.wait(600);
      return { placeholder, hit, miss, back: !!document.querySelector('.lanim-contact[data-ip="${peerKey}"]') };
    })()`);
    record('搜索命中备注，未命中时过滤掉联系人',
      !!(search && search.hit && !search.miss && search.back && search.placeholder.indexOf('备注') !== -1), JSON.stringify(search));

    /* ---- 5. 换 IP 后仍复用同一联系人（真实广播） ---- */
    /* 先停掉对端引擎：只留我们自己控制的广播，避免周期性 HELLO 把主地址又改回去，
       去重断言才有确定性。发现的报文签名与引擎是否在跑无关。 */
    await peerIM.stop();
    await refreshContacts();
    await sendDatagram(peerHello({ from_ip: ALT_IP, addresses: [ALT_IP], from_user: '换网后的名片' }), appBase, ALT_IP);
    const moved = await waitFor(`(async () => {
      const r = await window.__U.real('lanim.getContacts');
      const contacts = r.data || [];
      const peer = contacts.find(c => (c.fingerprint || c.deviceId) === '${peerKey}');
      if (!peer || peer.ip !== '${ALT_IP}') return null;
      await window.__U.wait(200);
      return { count: contacts.length, row: window.__U.row('${peerKey}'), peer: {
        ip: peer.ip, previousIP: peer.previousIP || '', addresses: peer.addresses || [], remark: peer.remark || '', displayName: peer.displayName || '' } };
    })()`, 12000);
    record('对端换 IP 后复用同一联系人：主地址跟随、旧地址保留、界面标出换址',
      !!(moved && moved.count === 1 && moved.peer.previousIP === LOOPBACK &&
        moved.peer.addresses.indexOf(LOOPBACK) !== -1 && moved.peer.addresses.indexOf(ALT_IP) !== -1 &&
        moved.row && moved.row.moved && moved.row.meta.indexOf(ALT_IP) !== -1 &&
        moved.row.title.indexOf('曾使用地址 ' + LOOPBACK) !== -1 && moved.peer.remark === '机房跳板机'),
      JSON.stringify(moved));
    await refreshContacts();
    await sendDatagram(peerHello({ from_ip: LOOPBACK, addresses: [LOOPBACK] }), appBase, LOOPBACK);
    const backHome = await waitFor(`(async () => {
      const r = await window.__U.real('lanim.getContacts');
      const contacts = r.data || [];
      const peer = contacts.find(c => (c.fingerprint || c.deviceId) === '${peerKey}');
      if (!peer || peer.ip !== '${LOOPBACK}' || (peer.previousIP || '') !== '${ALT_IP}') return null;
      /* 引擎已经回切，界面靠 contact 事件刷新；这里主动点一次刷新把渲染拉平，
         断言才只反映“界面是否跟上了真实状态”。 */
      const btn = document.querySelector('[data-action="lanim-refresh"]');
      if (btn) btn.click();
      await window.__U.wait(500);
      const row = window.__U.row('${peerKey}');
      if (!row || row.meta.indexOf('${LOOPBACK}') === -1) return null;
      return { count: contacts.length, previousIP: peer.previousIP, row };
    })()`, 15000);
    record('对端切回原地址仍是一个联系人，不产生重复行',
      !!(backHome && backHome.count === 1 && backHome.previousIP === ALT_IP && backHome.row &&
        backHome.row.meta.indexOf(LOOPBACK) !== -1), JSON.stringify(backHome));

    /* ---- 6. 批量删除：勾选、全选、一次确认删多个 ---- */
    const selectMode = await evaluate(`(async () => {
      const btn = document.querySelector('[data-action="lanim-select-mode"]');
      if (!btn) return 'missing-mode-button';
      btn.click();
      await window.__U.wait(700);
      const bar = document.querySelector('.lanim-select-bar');
      return {
        bar: bar ? bar.textContent.replace(/\\s+/g, ' ') : '',
        check: !!document.querySelector('input[data-lanim-contact-check][value="${peerKey}"]'),
        row: window.__U.row('${peerKey}')
      };
    })()`);
    record('进入批量管理模式后联系人行出现勾选框且仍显示备注名',
      !!(selectMode && selectMode.bar && selectMode.check && selectMode.bar.indexOf('已选 0 / 1') !== -1 &&
        selectMode.row && selectMode.row.name.indexOf('机房跳板机') !== -1 &&
        selectMode.row.checked === false), JSON.stringify(selectMode));

    /* 勾一个、取消一个，验证状态来自 state 而不是 DOM 残留 */
    const toggle = await evaluate(`(async () => {
      const box = document.querySelector('input[data-lanim-contact-check][value="${peerKey}"]');
      box.click();
      await window.__U.wait(500);
      const picked = (window.IPOP.state.lanimSelection || []).slice();
      const count1 = document.querySelector('.lanim-select-count').textContent;
      box.click();
      await window.__U.wait(500);
      return { picked, count1, count2: document.querySelector('.lanim-select-count').textContent,
        state: (window.IPOP.state.lanimSelection || []).slice(), checked: box.checked };
    })()`);
    record('勾选/取消即时更新已选计数',
      !!(toggle && toggle.picked.length === 1 && toggle.count1.indexOf('已选 1 / 1') !== -1 &&
        toggle.count2.indexOf('已选 0 / 1') !== -1 && toggle.state.length === 0 && toggle.checked === false),
      JSON.stringify(toggle));

    /* 上面走的是 element.click()：合成点击的 activation 行为在派发之后跑，
       所以“行冒泡 + 勾选框 change”各切一次的冲突不容易暴露。真实鼠标在 mouseup
       就派发 change，随后 click 才冒泡到行——一旦行里再切一次，用户看到的就是
       “点了没反应”，或“已选 1”而勾选框没勾上。这里用 CDP 真点一次锁死这个口径。 */
    const tickPoint = await evaluate(`(() => {
      const el = document.querySelector('input[data-lanim-contact-check][value="${peerKey}"]');
      if (!el) return null;
      el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), w: Math.round(r.width) };
    })()`);
    if (tickPoint) {
      await evaluate(`(window.__Vt = [], ['click', 'change', 'input'].forEach(t => document.addEventListener(t, e => {
        const el = e.target;
        if (!el.closest || !el.closest('.lanim-contact')) return;
        window.__Vt.push({ t, tag: el.tagName, cls: String(el.className || '').slice(0, 24),
          isCheck: !!(el.hasAttribute && el.hasAttribute('data-lanim-contact-check')),
          prop: el.type === 'checkbox' ? el.checked : null,
          sel: (window.IPOP.state.lanimSelection || []).length });
      }, true)), true)`);
      await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: tickPoint.x, y: tickPoint.y, button: 'none' });
      await client.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: tickPoint.x, y: tickPoint.y, button: 'left', clickCount: 1 });
    }
    const pressed = await evaluate(`(() => {
      const el = document.querySelector('input[data-lanim-contact-check][value="${peerKey}"]');
      const hit = document.elementFromPoint(${tickPoint ? tickPoint.x : 0}, ${tickPoint ? tickPoint.y : 0});
      return { prop: !!(el && el.checked), sel: (window.IPOP.state.lanimSelection || []).length,
        hit: hit ? hit.tagName + '.' + String(hit.className || '').slice(0, 20) : '' };
    })()`);
    if (tickPoint) {
      await client.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: tickPoint.x, y: tickPoint.y, button: 'left', clickCount: 1 });
    }
    const realTick = await evaluate(`(async () => {
      await window.__U.wait(600);
      const el = document.querySelector('input[data-lanim-contact-check][value="${peerKey}"]');
      return {
        picked: (window.IPOP.state.lanimSelection || []).slice(),
        count: (document.querySelector('.lanim-select-count') || {}).textContent.replace(/\\s+/g, ' ').trim(),
        checked: !!(el && el.checked), attr: !!(el && el.hasAttribute('checked'))
      };
    })()`);
    record('真实鼠标点勾选框只切一次，且勾选框显示与“已选 N”一致',
      !!(tickPoint && realTick && realTick.picked.length === 1 && realTick.picked.indexOf(peerKey) !== -1 &&
        realTick.count.indexOf('已选 1 / 1') !== -1 && realTick.checked === true && realTick.attr === true),
      JSON.stringify({ tickPoint, pressed, realTick, trace: await evaluate('window.__Vt || []') }));
    /* 再点一次应当取消选中，而不是回到“已选 1 / 1”。 */
    if (tickPoint) {
      await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: tickPoint.x, y: tickPoint.y, button: 'none' });
      await client.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: tickPoint.x, y: tickPoint.y, button: 'left', clickCount: 1 });
      await client.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: tickPoint.x, y: tickPoint.y, button: 'left', clickCount: 1 });
    }
    const realUntick = await evaluate(`(async () => {
      await window.__U.wait(600);
      const el = document.querySelector('input[data-lanim-contact-check][value="${peerKey}"]');
      return {
        picked: (window.IPOP.state.lanimSelection || []).slice(),
        count: (document.querySelector('.lanim-select-count') || {}).textContent.replace(/\\s+/g, ' ').trim(),
        checked: !!(el && el.checked)
      };
    })()`);
    record('再点一次真实鼠标取消选中，计数回到 0 / 1',
      !!(realUntick && realUntick.picked.length === 0 && realUntick.count.indexOf('已选 0 / 1') !== -1 && realUntick.checked === false),
      JSON.stringify(realUntick));

    const selectAll = await evaluate(`(async () => {
      document.querySelector('[data-action="lanim-select-all"]').click();
      await window.__U.wait(600);
      return { state: (window.IPOP.state.lanimSelection || []).slice(), checked: document.querySelector('input[data-lanim-contact-check]').checked };
    })()`);
    const confirmDelete = await evaluate(`(async () => {
      document.querySelector('[data-action="lanim-delete-selected"]').click();
      await window.__U.wait(500);
      const modal = document.querySelector('.overlay');
      return modal ? modal.textContent.replace(/\\s+/g, ' ') : 'missing-confirm';
    })()`);
    record('批量删除确认框列出备注名与数量',
      !!(selectAll && selectAll.state.length === 1 && selectAll.checked && confirmDelete !== 'missing-confirm' &&
        confirmDelete.indexOf('批量删除 1 个联系人') !== -1 && confirmDelete.indexOf('机房跳板机') !== -1 &&
        confirmDelete.indexOf('设备指纹') !== -1), JSON.stringify({ selectAll, confirmDelete }));

    await evaluate(`(async () => {
      document.querySelector('[data-action="confirm-yes"]').click();
      await window.__U.wait(1200);
    })()`);
    const afterDelete = await waitFor(`(async () => {
      const r = await window.__U.real('lanim.getContacts');
      if (!r.ok || r.data.some(c => (c.fingerprint || c.deviceId) === '${peerKey}')) return null;
      return {
        contacts: r.data.length,
        row: !!document.querySelector('.lanim-contact[data-ip="${peerKey}"]'),
        selectMode: window.IPOP.state.lanimSelectMode === true,
        messages: ((await window.__U.real('lanim.getMessages', { contactIP: '${peerKey}' })).data || []).length,
        tools: !!document.querySelector('[data-action="lanim-select-mode"]')
      };
    })()`, 10000);
    const tombstones = readJson(findLanImFile('deleted-devices.json'));
    record('批量删除清理联系人、聊天记录并退出勾选模式',
      !!(afterDelete && afterDelete.contacts === 0 && !afterDelete.row && !afterDelete.selectMode &&
        afterDelete.messages === 0 && afterDelete.tools && Array.isArray(tombstones) &&
        tombstones.some(item => item.fingerprint === peerFingerprint)),
      JSON.stringify({ afterDelete, tombstones }));

    /* 删除后按指纹屏蔽：换 IP 广播也不能让它自己回来（否则等于没删）。 */
    await sendDatagram(peerHello({ from_ip: ALT_IP, addresses: [ALT_IP] }), appBase, ALT_IP);
    await sleep(1200);
    const staysGone = await evaluate(`(async () => {
      const r = await window.__U.real('lanim.getContacts');
      return { count: (r.data || []).length, row: !!document.querySelector('.lanim-contact[data-ip="${peerKey}"]') };
    })()`);
    record('删除后同一设备重新广播不会自动复活', staysGone && staysGone.count === 0 && !staysGone.row, JSON.stringify(staysGone));

    /* ---- 7. 换网行的纯渲染兜底（多网卡、无回环可用时同样成立） ---- */
    const synthetic = await evaluate(`(() => {
      const html = Pages._lanIM_contactItem({
        ip: '10.20.30.41', previousIP: '10.20.30.9', deviceId: 'fp-moved', fingerprint: 'fp-moved',
        username: '同事的笔记本', remark: '张工的工作台', status: 'offline', lastSeen: Date.now() - 86400000,
        addresses: ['10.20.30.41', '10.20.30.9']
      }, '', true, true);
      const host = document.createElement('div');
      host.innerHTML = html;
      const meta = host.querySelector('.lanim-contact-meta');
      return {
        moved: !!host.querySelector('.lanim-ip-moved'),
        checked: host.querySelector('input[data-lanim-contact-check]').checked,
        text: meta.textContent.replace(/\\s+/g, ' '),
        title: meta.getAttribute('title') || '',
        name: host.querySelector('.lanim-contact-name').textContent
      };
    })()`);
    record('渲染兜底：换址标记、勾选态、仅显示在线/离线、备注优先',
      !!(synthetic && synthetic.moved && synthetic.checked && synthetic.text.indexOf('离线') !== -1 &&
        synthetic.text.indexOf('刚刚在线') === -1 && synthetic.text.indexOf('昨天') === -1 &&
        synthetic.name.indexOf('张工的工作台') !== -1 && synthetic.title.indexOf('最后在线') !== -1 &&
        synthetic.title.indexOf('已知地址') !== -1), JSON.stringify(synthetic));
    const matcher = await evaluate(`(() => {
      const contact = { ip: '10.20.30.41', username: '同事的笔记本', remark: '张工的工作台', group: '机房', addresses: ['10.20.30.9'] };
      const match = Pages._lanIM_matchKeyword;
      return {
        remark: match(contact, '张工'), username: match(contact, '笔记本'), ip: match(contact, '30.9'),
        group: match(contact, '机房'), miss: match(contact, 'nope'), display: Pages._lanIM_displayName(contact),
        noRemark: Pages._lanIM_displayName({ ip: '1.1.1.1', username: '', remark: '' })
      };
    })()`);
    record('搜索匹配覆盖备注/名片名/历史地址/分组，显示名口径统一',
      !!(matcher && matcher.remark && matcher.username && matcher.ip && matcher.group && !matcher.miss &&
        matcher.display === '张工的工作台' && matcher.noRemark === '1.1.1.1'), JSON.stringify(matcher));

    await real('lanim.stop');
    record('运行期间无未捕获异常', exceptions.length === 0, exceptions.slice(0, 2).join(' | '));
    record('运行期间无控制台错误', consoleErrors.length === 0, consoleErrors.slice(0, 2).join(' | '));
  } catch (err) {
    record('测试执行完整', false, err && err.message);
  } finally {
    killApp();
    await peerIM.stop().catch(() => { });
    await sleep(400);
    try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch { }
    try { fs.rmSync(PEER_DIR, { recursive: true, force: true }); } catch { }
    log.end();
  }

  console.log((failCount ? 'FAIL ' : 'ALL PASS · ') + results.length + ' checks' + (failCount ? ' (' + failCount + ' failed)' : ''));
  process.exit(failCount ? 1 : 0);
}

main();
