'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { Backend } = require('../../netdeck/desktop/real/backend');

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function freeBase() {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const base = 46000 + Math.floor(Math.random() * 10000);
    const servers = [];
    try {
      for (const offset of [0, 1, 2]) {
        servers.push(await new Promise((resolve, reject) => {
          const server = net.createServer();
          server.once('error', reject);
          server.listen(base + offset, '127.0.0.1', () => resolve(server));
        }));
      }
      return base;
    } catch {
      /* try another range */
    } finally {
      for (const server of servers) { try { server.close(); } catch { } }
    }
  }
  throw new Error('无法找到可用端口区段');
}

async function waitFor(predicate, timeout) {
  const limit = Date.now() + (timeout || 5000);
  while (Date.now() < limit) {
    if (predicate()) return true;
    await wait(40);
  }
  return predicate();
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ipop-lanim-services-'));
  const base = await freeBase();
  let backend = new Backend({ userData: dir, version: 'test' });
  await backend.lanIM.updateConfig({ port: base });

  backend.startAuto();
  assert.strictEqual(await waitFor(() => backend.lanIM.getState().running), true, '首次打开应自动启动局域网通讯');
  const runningService = backend.servicesPublic()[0];
  assert.strictEqual(runningService.id, 'lanim');
  assert.strictEqual(runningService.status, 'running');
  assert.strictEqual(runningService.auto, true);
  assert.strictEqual(backend.servicesSummary().running, 1);

  const stopped = await backend.serviceStop({ id: 'lanim' });
  assert.strictEqual(stopped.stopped, true);
  assert.strictEqual(backend.lanIM.getState().running, false);
  assert.strictEqual(backend.lanIM.getConfig().autoStart, false);
  assert.strictEqual(backend.servicesPublic()[0].auto, false);
  await backend.dispose();
  assert.strictEqual(backend.lanIM.getConfig().autoStart, false, '退出不得改写用户的停止偏好');

  backend = new Backend({ userData: dir, version: 'test' });
  assert.strictEqual(backend.lanIM.getConfig().autoStart, false, '重启后应保持停止');
  backend.startAuto();
  await wait(250);
  assert.strictEqual(backend.lanIM.getState().running, false, '保持停止时不得自动恢复');

  const started = await backend.serviceStart({ id: 'lanim' });
  assert.strictEqual(started.ok, true);
  assert.strictEqual(backend.lanIM.getConfig().autoStart, true, '手动启动应恢复自动启动');
  const allStopped = await backend.serviceStopAll({});
  assert.strictEqual(allStopped.stopped, 1);
  assert.strictEqual(backend.lanIM.getState().running, false);
  assert.strictEqual(backend.lanIM.getConfig().autoStart, false, '全部停止应记住局域网通讯停止');

  await backend.lanIM.start();
  await backend.lanIM.stop(false);
  assert.strictEqual(backend.lanIM.getConfig().autoStart, true);
  const disabledOnly = await backend.serviceStopAll({});
  assert.strictEqual(disabledOnly.stopped, 0);
  assert.strictEqual(backend.lanIM.getConfig().autoStart, false, '全部停止也应关闭未运行服务的自启偏好');
  await backend.dispose();

  backend = new Backend({ userData: dir, version: 'test' });
  assert.strictEqual(backend.lanIM.getConfig().autoStart, false);
  await backend.dispose();

  console.log('PASS 局域网通讯自动启动、服务页停止记忆、手动恢复、全部停止与退出保护');
}

main().catch(err => {
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
