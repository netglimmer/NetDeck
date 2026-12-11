'use strict';
/* Loopback-only FTP client regressions: passive address trust, transfer
   completion ordering, stale socket callbacks, and failure cleanup. */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { TerminalManager } = require(path.resolve(__dirname, '../../netdeck/desktop/real/terminal.js'));

let total = 0;
let failed = 0;
function record(name, ok, detail) {
  total += 1;
  if (!ok) failed += 1;
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  → ' + detail : ''));
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(check, label, timeout = 4000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await delay(20);
  }
  throw new Error('等待超时：' + label);
}
function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}
function closeServer(server, sockets) {
  return new Promise(resolve => {
    for (const socket of sockets) { try { socket.destroy(); } catch { } }
    server.close(() => resolve());
  });
}
function pasv(port) {
  return `227 Entering Passive Mode (127,0,0,1,${port >> 8},${port & 255})`;
}
function lineText(session) {
  return session.lines.map(line => line.t || '').join('\n');
}

async function makeFtp(options) {
  const sockets = new Set();
  const dataSockets = new Set();
  const commands = [];
  const controls = [];
  const saved = {};
  let dataPort = 0;
  let dataServer = null;
  if (options.onData) {
    dataServer = net.createServer(socket => {
      sockets.add(socket);
      dataSockets.add(socket);
      socket.on('close', () => { sockets.delete(socket); dataSockets.delete(socket); });
      options.onData(socket, dataSockets, controls);
    });
    dataPort = await listen(dataServer);
  }
  const controlServer = net.createServer(socket => {
    sockets.add(socket);
    controls.push(socket);
    socket.on('close', () => sockets.delete(socket));
    let buffer = '';
    socket.write('220 loopback ready\r\n');
    socket.on('data', chunk => {
      buffer += chunk.toString('utf8');
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const command = buffer.slice(0, index).replace(/\r$/, '');
        buffer = buffer.slice(index + 1);
        commands.push(command);
        options.onCommand(command, line => socket.write(line + '\r\n'), dataPort, socket);
      }
    });
  });
  const port = await listen(controlServer);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'netdeck-ftp-test-'));
  const store = {
    get(key, fallback) { return Object.prototype.hasOwnProperty.call(saved, key) ? saved[key] : fallback; },
    set(key, value) { saved[key] = value; }
  };
  const manager = new TerminalManager({ store, dataDir, psDir: '/tmp' });
  const created = await manager.create({ type: 'FTP', host: '127.0.0.1', port });
  const session = manager.sessions.get(created.id);
  await waitFor(() => session.ftp && session.status === 'connected', 'FTP 控制连接就绪');
  return {
    manager, session, dataDir, commands, controls, dataSockets,
    async cleanup() {
      await manager.dispose();
      await closeServer(controlServer, sockets);
      if (dataServer) await closeServer(dataServer, sockets);
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  };
}

(async () => {
  /* A malicious PASV host must never receive a connection. EPSV is the only
     accepted fallback because it uses the control connection's peer address. */
  {
    let bounced = 0;
    const bounce = net.createServer(socket => { bounced += 1; socket.destroy(); });
    const bouncePort = await listen(bounce);
    const fixture = await makeFtp({
      onCommand(command, reply) {
        if (command === 'PASV') reply(`227 Entering Passive Mode (127,0,0,2,${bouncePort >> 8},${bouncePort & 255})`);
        else if (command === 'EPSV') reply('522 EPSV not supported');
      }
    });
    try {
      fixture.manager.write(fixture.session.id, 'LIST\r\n');
      await waitFor(() => fixture.commands.includes('EPSV'), 'PASV 不一致后尝试 EPSV');
      await delay(100);
      record('PASV 第三方地址不会建立数据连接', bounced === 0);
      record('PASV 不一致会明确终止待传输任务', !fixture.session.ftp.pending && !fixture.session.ftp.currentData);
      record('PASV 不一致留下安全错误说明', lineText(fixture.session).includes('已拒绝第三方数据地址'));
    } finally {
      await fixture.cleanup();
      await closeServer(bounce, new Set());
    }
  }

  /* A server that accepts PASV but never answers must not leave the client
     permanently wedged. The dead control session is failed so a delayed reply
     cannot leak into a later transfer; reconnect establishes a clean session. */
  {
    let pasvCount = 0;
    const fixture = await makeFtp({
      onData(...args) {
        args[0].end('recovered\r\n', () => args[2][args[2].length - 1].write('226 Transfer complete\r\n'));
      },
      onCommand(command, reply, dataPort) {
        if (command === 'PASV') {
          pasvCount += 1;
          if (pasvCount > 1) { reply(pasv(dataPort)); reply('150 Opening data connection'); }
        }
      }
    });
    try {
      fixture.manager.write(fixture.session.id, 'LIST\r\n');
      const pending = await waitFor(() => fixture.session.ftp.pending, 'PASV 等待状态');
      fixture.manager.write(fixture.session.id, 'RETR blocked.txt\r\n');
      await waitFor(() => !fixture.session.ftp.pending, '被动模式应答超时', 12000);
      record('被动模式无应答会超时清理', !pending.pendingTimer && lineText(fixture.session).includes('等待被动模式应答超时'));
      record('被动模式超时会关闭旧控制连接', fixture.session.status === 'error');
      await fixture.manager.reconnect(fixture.session.id);
      await waitFor(() => fixture.session.ftp && fixture.session.status === 'connected', '超时后重新连接');
      fixture.manager.write(fixture.session.id, 'LIST\r\n');
      await waitFor(() => lineText(fixture.session).includes('recovered'), '重连后再次传输');
      record('重连后后续数据命令可恢复', pasvCount === 2 && !fixture.session.ftp.pending && !fixture.session.ftp.currentData);
    } finally { await fixture.cleanup(); }
  }

  /* ABOR while PASV is still pending cancels the local request without killing
     the control connection, so the next data command can start cleanly. */
  {
    let pasvCount = 0;
    const fixture = await makeFtp({
      onData(...args) {
        args[0].end('pending-abort-ok\r\n', () => args[2][args[2].length - 1].write('226 Transfer complete\r\n'));
      },
      onCommand(command, reply, dataPort) {
        if (command === 'PASV') {
          pasvCount += 1;
          if (pasvCount > 1) { reply(pasv(dataPort)); reply('150 Opening data connection'); }
        } else if (command === 'ABOR') reply('226 Transfer aborted');
      }
    });
    try {
      fixture.manager.write(fixture.session.id, 'LIST\r\n');
      await waitFor(() => fixture.session.ftp.pending, '等待 PASV 时执行 ABOR');
      fixture.manager.write(fixture.session.id, 'ABOR\r\n');
      await waitFor(() => fixture.commands.includes('ABOR') && !fixture.session.ftp.pending, 'ABOR 取消待传输任务');
      record('ABOR 会取消待传输任务并保留连接', fixture.session.status === 'connected' && !fixture.session.ftp.currentData);
      fixture.manager.write(fixture.session.id, 'LIST\r\n');
      await waitFor(() => lineText(fixture.session).includes('pending-abort-ok'), '取消等待后再次传输');
      record('取消等待后的新传输可正常完成', pasvCount === 2 && !fixture.session.ftp.currentData);
    } finally { await fixture.cleanup(); }
  }

  /* A valid EPSV fallback still works and always connects to the control peer. */
  {
    let bounced = 0;
    const bounce = net.createServer(socket => { bounced += 1; socket.destroy(); });
    const bouncePort = await listen(bounce);
    const fixture = await makeFtp({
      onData(...args) {
        args[0].end('via-epsv\r\n', () => args[2][0].write('226 Transfer complete\r\n'));
      },
      onCommand(command, reply, dataPort) {
        if (command === 'PASV') reply(`227 Entering Passive Mode (127,0,0,2,${bouncePort >> 8},${bouncePort & 255})`);
        else if (command === 'EPSV') { reply(`229 Entering Extended Passive Mode (|||${dataPort}|)`); reply('150 Opening data connection'); }
      }
    });
    try {
      fixture.manager.write(fixture.session.id, 'LIST\r\n');
      await waitFor(() => lineText(fixture.session).includes('via-epsv'), 'EPSV 回退列表完成');
      record('PASV 不一致后有效 EPSV 可完成传输', !fixture.session.ftp.currentData && bounced === 0);
      record('EPSV 回退未连接 PASV 指定第三方', bounced === 0);
    } finally {
      await fixture.cleanup();
      await closeServer(bounce, new Set());
    }
  }

  /* Data EOF is not success: until the control channel returns 226, partial
     listing data must remain buffered and must not be displayed as complete. */
  {
    const fixture = await makeFtp({
      onData(socket) { socket.end('alpha\r\nbeta\r\n'); },
      onCommand(command, reply, dataPort, control) {
        if (command === 'PASV') { reply(pasv(dataPort)); reply('150 Opening data connection'); }
      }
    });
    try {
      fixture.manager.write(fixture.session.id, 'LIST\r\n');
      const task = await waitFor(() => {
        const current = fixture.session.ftp.currentData;
        return current && current.dataClosed ? current : null;
      }, '数据连接关闭');
      record('数据关闭但无 226 时保留任务', fixture.session.ftp.currentData === task);
      record('数据关闭但无 226 时不展示半截列表', !lineText(fixture.session).includes('alpha'));
      fixture.controls[0].write('226 Transfer complete\r\n');
      await waitFor(() => !fixture.session.ftp.currentData, '226 后完成列表');
      record('226 到达后才展示完整列表', lineText(fixture.session).includes('alpha') && lineText(fixture.session).includes('beta'));
      record('完成后清空数据状态', !fixture.session.ftp.dataSocket && fixture.session.ftp.dataChunks.length === 0 && !fixture.session.ftp.dataTimer);
    } finally { await fixture.cleanup(); }
  }

  /* A server may send 226 before closing its data socket. The download must
     still wait for EOF and must not create an early or partial file. */
  {
    const fixture = await makeFtp({
      onData(socket) { socket.write('complete-payload'); },
      onCommand(command, reply, dataPort) {
        if (command === 'PASV') reply(pasv(dataPort));
        else if (command === 'RETR report.txt') { reply('150 Opening data connection'); reply('226 Transfer complete'); }
      }
    });
    try {
      fixture.manager.write(fixture.session.id, 'RETR report.txt\r\n');
      const task = await waitFor(() => {
        const current = fixture.session.ftp.currentData;
        return current && current.replyDone ? current : null;
      }, '收到提前的 226');
      const dir = path.join(fixture.dataDir, 'terminal-downloads');
      record('226 先到时仍等待数据关闭', fixture.session.ftp.currentData === task);
      record('数据未关闭前不写下载文件', !fs.existsSync(dir) || fs.readdirSync(dir).length === 0);
      fixture.dataSockets.values().next().value.end();
      await waitFor(() => !fixture.session.ftp.currentData, '数据关闭后完成下载');
      const files = fs.readdirSync(dir);
      record('正常下载只生成一个完整文件', files.length === 1 && fs.readFileSync(path.join(dir, files[0]), 'utf8') === 'complete-payload');
    } finally { await fixture.cleanup(); }
  }

  /* A refused data connection happens before any RETR command is sent and must
     not produce a zero-byte download. */
  {
    const unused = net.createServer();
    const unusedPort = await listen(unused);
    await closeServer(unused, new Set());
    const fixture = await makeFtp({
      onCommand(command, reply) {
        if (command === 'PASV') reply(pasv(unusedPort));
      }
    });
    try {
      fixture.manager.write(fixture.session.id, 'RETR early.txt\r\n');
      await waitFor(() => lineText(fixture.session).includes('FTP 数据连接失败'), '连接前失败被清理');
      record('数据连接未建立时明确失败', lineText(fixture.session).includes('FTP 数据连接失败'));
      record('数据连接未建立时不发送 RETR', !fixture.commands.includes('RETR early.txt'));
      const dir = path.join(fixture.dataDir, 'terminal-downloads');
      record('数据连接未建立时不创建空文件', !fs.existsSync(dir) || fs.readdirSync(dir).length === 0);
    } finally { await fixture.cleanup(); }
  }

  /* Only the final PASV line may resolve the pending request. A multiline
     continuation must neither cancel it nor create a partial endpoint. */
  {
    const fixture = await makeFtp({
      onData(...args) {
        args[0].end('multiline-ok\r\n', () => args[2][0].write('226 Transfer complete\r\n'));
      },
      onCommand(command, reply, dataPort, control) {
        if (command === 'PASV') {
          reply('227-First passive line');
          setTimeout(() => { reply(pasv(dataPort)); reply('150 Opening data connection'); }, 40);
        }
      }
    });
    try {
      fixture.manager.write(fixture.session.id, 'LIST\r\n');
      const pending = await waitFor(() => fixture.session.ftp.pending, '多行 PASV 等待状态');
      await delay(10);
      record('PASV 多行中间行不会取消等待', fixture.session.ftp.pending === pending && !fixture.session.ftp.currentData);
      await waitFor(() => lineText(fixture.session).includes('multiline-ok'), '多行 PASV 最终行完成传输');
      record('PASV 多行最终行可完成传输', !fixture.session.ftp.currentData && fixture.commands.filter(command => command === 'EPSV').length === 0);
    } finally { await fixture.cleanup(); }
  }

  /* Once connected, a peer that never closes the data channel must still be
     bounded by the transfer deadline, with no partial download written. */
  {
    const nativeSetTimeout = global.setTimeout;
    let expireTransfer = null;
    let fixture;
    global.setTimeout = (callback, ms, ...args) => {
      if (ms === 10 * 60 * 1000 && !expireTransfer) {
        expireTransfer = callback;
        return nativeSetTimeout(() => {}, ms);
      }
      return nativeSetTimeout(callback, ms, ...args);
    };
    try {
      fixture = await makeFtp({
        onData(socket) { socket.write('partial-payload'); },
        onCommand(command, reply, dataPort) {
          if (command === 'PASV') { reply(pasv(dataPort)); reply('150 Opening data connection'); }
        }
      });
      fixture.manager.write(fixture.session.id, 'RETR stalled.txt\r\n');
      await waitFor(() => {
        const current = fixture.session.ftp.currentData;
        return current && current.started && current.transferTimer ? current : null;
      }, '数据传输开始');
    } finally {
      global.setTimeout = nativeSetTimeout;
    }
    try {
      record('已建立数据传输总超时', typeof expireTransfer === 'function');
      expireTransfer();
      await waitFor(() => !fixture.session.ftp.currentData, '传输总超时清理');
      record('数据口不关闭会触发传输总超时', lineText(fixture.session).includes('数据传输超时'));
      record('传输超时清空 socket 与缓冲', !fixture.session.ftp.dataSocket &&
        fixture.session.ftp.dataChunks.length === 0 && fixture.session.ftp.dataBytes === 0);
      const dir = path.join(fixture.dataDir, 'terminal-downloads');
      record('传输超时不写半截下载文件', !fs.existsSync(dir) || fs.readdirSync(dir).length === 0);
    } finally { await fixture.cleanup(); }
  }

  /* Closing a session after an early 226 invalidates the old task. Its later
     data EOF must not be mistaken for permission to write a download. */
  {
    const fixture = await makeFtp({
      onData(socket) { socket.write('must-not-save'); },
      onCommand(command, reply, dataPort) {
        if (command === 'PASV') reply(pasv(dataPort));
        else if (command === 'RETR closed.txt') { reply('150 Opening data connection'); reply('226 Transfer complete'); }
      }
    });
    try {
      fixture.manager.write(fixture.session.id, 'RETR closed.txt\r\n');
      const task = await waitFor(() => {
        const current = fixture.session.ftp.currentData;
        return current && current.replyDone ? current : null;
      }, '关闭前收到提前 226');
      record('关闭前任务仍等待数据 EOF', fixture.session.ftp.currentData === task && !task.dataClosed);
      await fixture.manager.close(fixture.session.id);
      await delay(40);
      const dir = path.join(fixture.dataDir, 'terminal-downloads');
      record('关闭会话后旧数据 EOF 不写文件', !fs.existsSync(dir) || fs.readdirSync(dir).length === 0);
      record('关闭会话后旧任务引用已释放', !fixture.session.ftp.currentData && !fixture.session.ftp.dataSocket);
    } finally { await fixture.cleanup(); }
  }

  /* ABOR terminates the current transfer even when the server acknowledges the
     abort with 226. Buffered bytes must not become a successful download. */
  {
    let accepted = 0;
    const fixture = await makeFtp({
      onData(...args) {
        accepted += 1;
        if (accepted === 1) args[0].write('partial-payload');
        else args[0].end('after-abort', () => args[2][0].write('226 Transfer complete\r\n'));
      },
      onCommand(command, reply, dataPort) {
        if (command === 'PASV') reply(pasv(dataPort));
        else if (command === 'RETR aborted.txt' || command === 'RETR good.txt') reply('150 Opening data connection');
        else if (command === 'ABOR') setTimeout(() => reply('226 Transfer aborted'), 80);
      }
    });
    try {
      fixture.manager.write(fixture.session.id, 'RETR aborted.txt\r\n');
      const task = await waitFor(() => fixture.session.ftp.currentData && fixture.session.ftp.dataBytes > 0 ? fixture.session.ftp.currentData : null, 'ABOR 前收到部分数据');
      fixture.manager.write(fixture.session.id, 'ABOR\r\n');
      await waitFor(() => fixture.commands.includes('ABOR'), 'ABOR 命令送达');
      fixture.manager.write(fixture.session.id, 'RETR good.txt\r\n');
      await delay(10);
      record('ABOR 确认前拒绝插入新传输', fixture.session.ftp.currentData === task &&
        !fixture.commands.includes('RETR good.txt') && fixture.commands.filter(command => command === 'PASV').length === 1);
      await waitFor(() => !fixture.session.ftp.currentData, 'ABOR 清理传输');
      record('ABOR 会发送命令并终止当前任务', fixture.commands.includes('ABOR') &&
        !fixture.session.ftp.dataSocket && fixture.session.ftp.dataChunks.length === 0);
      record('ABOR 明确显示已中止', lineText(fixture.session).includes('传输已中止'));
      let dir = path.join(fixture.dataDir, 'terminal-downloads');
      record('ABOR 的 226 不会保存半截文件', !fs.existsSync(dir) || fs.readdirSync(dir).length === 0);
      fixture.manager.write(fixture.session.id, 'RETR good.txt\r\n');
      await waitFor(() => lineText(fixture.session).includes('下载完成 · good.txt'), 'ABOR 后继续传输');
      dir = path.join(fixture.dataDir, 'terminal-downloads');
      const files = fs.readdirSync(dir);
      record('ABOR 后新传输可正常完成', files.length === 1 && fs.readFileSync(path.join(dir, files[0]), 'utf8') === 'after-abort');
    } finally { await fixture.cleanup(); }
  }

  /* Some servers answer ABOR with 225 while leaving the data socket open. The
     client must still stop locally and discard buffered bytes. */
  {
    const fixture = await makeFtp({
      onData(socket) { socket.write('partial-225'); },
      onCommand(command, reply, dataPort) {
        if (command === 'PASV') { reply(pasv(dataPort)); reply('150 Opening data connection'); }
        else if (command === 'ABOR') reply('225 Data connection open; no transfer in progress');
      }
    });
    try {
      fixture.manager.write(fixture.session.id, 'RETR abort225.txt\r\n');
      await waitFor(() => fixture.session.ftp.currentData && fixture.session.ftp.dataBytes > 0, '225 中止前收到数据');
      fixture.manager.write(fixture.session.id, 'ABOR\r\n');
      await waitFor(() => !fixture.session.ftp.currentData, '225 应答后清理');
      record('ABOR 的 225 应答会终止本地传输', lineText(fixture.session).includes('传输已中止') &&
        !fixture.session.ftp.dataSocket && fixture.session.ftp.dataChunks.length === 0);
      const dir = path.join(fixture.dataDir, 'terminal-downloads');
      record('ABOR 的 225 应答不会保存半截文件', !fs.existsSync(dir) || fs.readdirSync(dir).length === 0);
    } finally { await fixture.cleanup(); }
  }

  /* RST/error must clear all buffered data. A duplicate close/error from that
     old socket must not affect a subsequent transfer. */
  {
    let accepted = 0;
    let secondData = null;
    const fixture = await makeFtp({
      onData(socket) {
        accepted += 1;
        if (accepted === 1) {
          socket.write(Buffer.alloc(32768));
          setTimeout(() => socket.resetAndDestroy(), 20);
        } else {
          secondData = socket;
          socket.write('second-payload');
        }
      },
      onCommand(command, reply, dataPort, control) {
        if (command === 'PASV') { reply(pasv(dataPort)); reply('150 Opening data connection'); }
      }
    });
    try {
      fixture.manager.write(fixture.session.id, 'LIST\r\n');
      const stale = await waitFor(() => fixture.session.ftp.currentData, '首次传输开始');
      const staleSocket = stale.dataSocket;
      await waitFor(() => !fixture.session.ftp.currentData, 'RST 后清理');
      record('RST 后清空缓冲与 socket 引用', fixture.session.ftp.dataChunks.length === 0 &&
        fixture.session.ftp.dataBytes === 0 && !fixture.session.ftp.dataSocket && !fixture.session.ftp.dataTimer);
      record('RST 半截数据不会作为列表完成', !lineText(fixture.session).includes('alpha') && !lineText(fixture.session).includes('下载完成'));

      fixture.manager.write(fixture.session.id, 'RETR second.txt\r\n');
      const current = await waitFor(() => {
        const task = fixture.session.ftp.currentData;
        return task && task !== stale && task.started ? task : null;
      }, '第二次传输开始');
      staleSocket.emit('close');
      staleSocket.emit('error', new Error('stale socket error'));
      record('旧 socket 回调不会终结新传输', fixture.session.ftp.currentData === current &&
        fixture.session.ftp.dataSocket === current.dataSocket);
      fixture.manager.write(fixture.session.id, 'LIST\r\n');
      await delay(50);
      record('传输中拒绝并发数据命令', fixture.session.ftp.currentData === current &&
        fixture.commands.filter(command => command === 'PASV').length === 2 &&
        lineText(fixture.session).includes('当前已有数据传输'));
      assert.ok(secondData);
      secondData.end();
      fixture.controls[0].write('226 Transfer complete\r\n');
      await waitFor(() => !fixture.session.ftp.currentData, '第二次传输完成');
      record('第二次传输可正常完成', lineText(fixture.session).includes('下载完成 · second.txt · 14 字节'));
    } finally { await fixture.cleanup(); }
  }

  console.log(`\n${failed ? 'FAILED' : 'OK'} ${total - failed}/${total} FTP terminal checks`);
  if (failed) process.exit(1);
})().catch(error => {
  console.error(error && error.stack || error);
  process.exit(1);
});
