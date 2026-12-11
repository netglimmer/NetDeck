'use strict';

const { app, BrowserWindow, Menu, Tray, ipcMain, shell, screen, dialog, safeStorage } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const url = require('node:url');
const { Backend } = require('./real/backend');
const { TrayAttention } = require('./tray-attention');

const APP_ID = 'com.ipopstudio.desktop';
const isWindows = process.platform === 'win32';
/* 开机自启通过 --hidden 注册，因此必须在解析命令行参数后才决定是否显示窗口；
   否则每次登录都会弹出一个完整界面。 */
const startHidden = process.argv.slice(1).some(arg => arg === '--hidden' || arg === '--start-in-tray');

let mainWindow = null;
let tray = null;
let isQuitting = false;
let trayHintShown = false;
let saveTimer = null;
let backend = null;
let backendStart = null;
let backendDisposed = false;
let closeToTray = true;

app.setName('NetDeck');
if (isWindows) app.setAppUserModelId(APP_ID);

const appRoot = () => path.join(__dirname, '..');

/* asar 内的路径不能交给外部进程读取，打包时 ps 与 assets 已解包到
   app.asar.unpacked；这里统一解析出可被 PowerShell/Tray 使用的真实目录。 */
const unpackedDir = () => {
  const marker = path.sep + 'app.asar' + path.sep;
  if (__dirname.includes(marker)) {
    return __dirname.replace(marker, path.sep + 'app.asar.unpacked' + path.sep);
  }
  return __dirname;
};

/* index.html 是渲染进程唯一的可信来源；导航与 IPC 都以此校验。 */
const trustedIndexHtml = () => {
  try {
    return url.pathToFileURL(path.join(appRoot(), 'index.html')).href;
  } catch {
    return '';
  }
};
function isTrustedAppUrl(target) {
  const trusted = trustedIndexHtml();
  if (!trusted || typeof target !== 'string') return false;
  if (target === trusted) return true;
  try {
    const parsed = new URL(target);
    const base = new URL(trusted);
    return parsed.protocol === 'file:' && parsed.hostname === base.hostname &&
      decodeURIComponent(parsed.pathname).toLowerCase() === decodeURIComponent(base.pathname).toLowerCase();
  } catch {
    return false;
  }
}
const assetPath = name => path.join(unpackedDir(), '..', 'assets', name);
const trayAttention = new TrayAttention({
  getTray: () => tray,
  getWindow: () => mainWindow,
  normalIconPath: assetPath('netdeck-tray.png'),
  alertIconPath: assetPath('netdeck-tray-alert.png'),
  menuFactory: template => Menu.buildFromTemplate(template),
  baseMenuFactory: () => [
    { label: '打开 NetDeck', click: () => trayAttention.open() },
    { label: '重新载入界面', click: () => mainWindow && mainWindow.reload() },
    { type: 'separator' },
    { label: '版本 ' + app.getVersion(), enabled: false },
    { label: '退出', click: quitApp }
  ],
  onOpen: () => showWindow(),
  onError: message => engineLog('tray-attention ' + message)
});
const windowStatePath = () => path.join(app.getPath('userData'), 'window-state.json');

/* Engine diagnostics must survive in the portable build: the packaged app has
   no console, so bridge stderr and exit codes are appended to
   %APPDATA%\NetDeck\logs\engine.log (rotated once at 2 MB). */
function engineLog(message) {
  const line = new Date().toISOString() + ' ' + message + '\n';
  if (!app.isPackaged) console.log('[ipop-real] ' + message);
  try {
    const dir = path.join(app.getPath('userData'), 'logs');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'engine.log');
    try {
      if (fs.statSync(file).size > 2 * 1024 * 1024) fs.renameSync(file, file + '.1');
    } catch {
      // no previous log
    }
    fs.appendFileSync(file, line);
  } catch {
    // Logging is best-effort and must never break the app.
  }
}

/* 渲染层崩溃/未捕获异常只落在本地日志，便于用户回传而无网络上报。 */
function rendererLog(payload) {
  try {
    const data = payload && typeof payload === 'object' ? payload : { message: String(payload || '') };
    const dir = path.join(app.getPath('userData'), 'logs');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'renderer.log');
    try {
      if (fs.statSync(file).size > 2 * 1024 * 1024) fs.renameSync(file, file + '.1');
    } catch {
      // no previous log
    }
    const line = new Date().toISOString() +
      ' [' + String(data.kind || 'error').slice(0, 24) + '] ' +
      String(data.message || '').slice(0, 2000) +
      (data.detail ? ' | ' + String(data.detail).slice(0, 8000) : '') +
      '\n';
    fs.appendFileSync(file, line);
  } catch {
    // Best-effort only.
  }
}

function readWindowState() {
  try {
    const saved = JSON.parse(fs.readFileSync(windowStatePath(), 'utf8'));
    if (!saved || !Number.isFinite(saved.width) || !Number.isFinite(saved.height)) return null;
    const displays = screen.getAllDisplays();
    const visible = displays.some(display => {
      const area = display.bounds;
      return saved.x + saved.width > area.x + 80 &&
        saved.x < area.x + area.width - 80 &&
        saved.y + saved.height > area.y + 40 &&
        saved.y < area.y + area.height - 40;
    });
    return visible ? saved : null;
  } catch {
    return null;
  }
}

function saveWindowState() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    const bounds = mainWindow.isMaximized() ? mainWindow.getNormalBounds() : mainWindow.getBounds();
    fs.writeFileSync(windowStatePath(), JSON.stringify({
      ...bounds,
      maximized: mainWindow.isMaximized()
    }));
  } catch {
    // Window state persistence is best-effort.
  }
}

function scheduleSaveWindowState() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveWindowState, 400);
}

function notifyMaximized(value) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('window:maximized', value);
  }
}

function showWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function hideToTray() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  saveWindowState();
  mainWindow.hide();
  if (isWindows && tray && !trayHintShown) {
    try {
      tray.displayBalloon({
        title: 'NetDeck 仍在运行',
        content: '窗口已收起至系统托盘，服务与捕获任务会继续运行。',
        iconType: 'info'
      });
    } catch {
      // Balloon notifications are optional.
    }
    trayHintShown = true;
  }
}

let quitWatchdog = null;

/* 退出兜底：dispose 或窗口关闭事件再卡住，也在固定时间后强制结束进程，
   避免 Electron 主进程或子进程残留在后台。 */
function armQuitWatchdog() {
  if (quitWatchdog) return;
  quitWatchdog = setTimeout(() => {
    engineLog('quit watchdog fired: forcing process exit');
    try { if (backend && !backendDisposed && backend.forceClose) backend.forceClose(); } catch { }
    app.exit(0);
  }, 7000);
  if (quitWatchdog.unref) quitWatchdog.unref();
}

function quitApp() {
  isQuitting = true;
  trayAttention.clear();
  saveWindowState();
  armQuitWatchdog();
  app.quit();
}

function applyLoginItem(settings) {
  if (!isWindows && process.platform !== 'darwin') return;
  try {
    app.setLoginItemSettings({
      openAtLogin: Boolean(settings && settings.launchAtLogin),
      args: ['--hidden']
    });
  } catch {
    // Login item APIs are platform specific; ignore unsupported hosts.
  }
}

async function applySettings(settings) {
  closeToTray = !settings || settings.closeToTray !== false;
  applyLoginItem(settings);
}

function dialogParent() {
  return mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
}

function createBackend() {
  if (backend) return backend;
  const savedSettings = (() => {
    try {
      const file = path.join(app.getPath('userData'), 'ipop-real-store.json');
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      return parsed && parsed.settings ? parsed.settings : {};
    } catch {
      return {};
    }
  })();
  closeToTray = savedSettings.closeToTray !== false;
  try { applyLoginItem(savedSettings); } catch { }

  backend = new Backend({
    userData: app.getPath('userData'),
    psDir: path.join(unpackedDir(), 'ps'),
    version: app.getVersion(),
    electronVersion: process.versions.electron,
    safeStorage,
    logger: message => engineLog(message),
    dialogs: {
      openFile: async options => {
        const opts = options || {};
        const result = await dialog.showOpenDialog(dialogParent(), {
          title: opts.title || '打开文件',
          properties: opts.properties || ['openFile'],
          filters: opts.filters || []
        });
        if (opts.multiple) return result.filePaths;
        return result.canceled ? null : (result.filePaths[0] || null);
      },
      saveFile: async options => {
        const opts = options || {};
        const result = await dialog.showSaveDialog(dialogParent(), {
          title: opts.title || '保存文件',
          defaultPath: opts.defaultPath || undefined,
          filters: opts.filters || []
        });
        return result.canceled ? null : (result.filePath || null);
      },
      openDirectory: async title => {
        const result = await dialog.showOpenDialog(dialogParent(), {
          title: title || '选择目录',
          properties: ['openDirectory', 'createDirectory']
        });
        return result.canceled ? null : (result.filePaths[0] || null);
      },
      openPath: async target => {
        if (!target) return false;
        const error = await shell.openPath(String(target));
        return !error;
      }
    },
    onSettingsChanged: applySettings
  });

  backend.on('event', event => {
    trayAttention.handleEvent(event);
    if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
      mainWindow.webContents.send('real:event', event);
    }
  });

  engineLog('start app=' + app.getVersion() + ' electron=' + process.versions.electron + ' ' + process.platform + '-' + process.arch);
  try {
    if (backend.system && typeof backend.system.describe === 'function') {
      const info = backend.system.describe();
      engineLog('bridge powershell=' + info.powershell + ' script=' + info.script);
    }
  } catch {
    // Diagnostics only.
  }

  backendStart = backend.start().catch(err => {
    console.error('[ipop-real] backend start failed:', err && err.message ? err.message : err);
    return null;
  });
  return backend;
}

async function disposeBackend() {
  if (!backend || backendDisposed) return;
  backendDisposed = true;
  /* 引擎里有 socket、子进程和抓包线程；任何一项卡住都会让“退出”永远停在
     关闭事件里，所以给 dispose 一个硬超时，超时后同步关闭子资源并记入日志。 */
  const current = backend;
  let timedOut = false;
  const done = Promise.resolve().then(() => current.dispose());
  const timer = new Promise(resolve => setTimeout(() => { timedOut = true; resolve(); }, 3000));
  try {
    await Promise.race([done.catch(err => { console.error('[ipop-real] dispose failed:', err); }), timer]);
  } catch (err) {
    console.error('[ipop-real] dispose failed:', err);
  }
  if (timedOut) {
    engineLog('backend dispose timeout: forcing child shutdown');
    try { current.forceClose(); } catch (err) { console.error('[ipop-real] forceClose failed:', err); }
  }
  engineLog('backend dispose finished' + (timedOut ? ' (forced)' : ''));
  backend = null;
}

function createTray() {
  try {
    tray = new Tray(assetPath('netdeck-tray.png'));
    tray.on('click', () => trayAttention.open());
    tray.on('double-click', () => trayAttention.open());
    tray.on('right-click', () => trayAttention.showMenu());
    trayAttention.refresh();
  } catch {
    tray = null;
  }
}

const WINDOW_LAYOUT = Object.freeze({ width: 1500, height: 940, minZoom: 0.75, maxZoom: 1.15 });
let windowZoomQueued = false;

function syncWindowZoom() {
  windowZoomQueued = false;
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const [width, height] = mainWindow.getSize();
  const fit = Math.min(width / WINDOW_LAYOUT.width, height / WINDOW_LAYOUT.height);
  const zoom = Math.max(WINDOW_LAYOUT.minZoom, Math.min(WINDOW_LAYOUT.maxZoom, fit));
  if (Math.abs(mainWindow.webContents.getZoomFactor() - zoom) > 0.005) {
    mainWindow.webContents.setZoomFactor(zoom);
  }
}

function scheduleWindowZoom() {
  if (windowZoomQueued) return;
  windowZoomQueued = true;
  setImmediate(syncWindowZoom);
}

function createWindow() {
  const saved = readWindowState();
  const workArea = screen.getPrimaryDisplay().workAreaSize;
  const width = saved ? saved.width : Math.min(WINDOW_LAYOUT.width, workArea.width - 48);
  const height = saved ? saved.height : Math.min(WINDOW_LAYOUT.height, workArea.height - 48);

  mainWindow = new BrowserWindow({
    width,
    height,
    x: saved ? saved.x : undefined,
    y: saved ? saved.y : undefined,
    minWidth: 1024,
    minHeight: 680,
    frame: false,
    show: false,
    backgroundColor: '#0b1115',
    title: 'NetDeck',
    icon: assetPath('netdeck-icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      webSecurity: true,
      devTools: !app.isPackaged
    }
  });

  mainWindow.webContents.once('did-finish-load', scheduleWindowZoom);
  mainWindow.loadFile(path.join(appRoot(), 'index.html'));

  mainWindow.once('ready-to-show', () => {
    if (startHidden && !mainWindow.isDestroyed()) {
      /* 隐藏启动时遥测也不应采样，等用户从托盘打开后再恢复。 */
      backend && !backendDisposed && backend.setTelemetryPaused && backend.setTelemetryPaused(true);
      return;
    }
    if (saved && saved.maximized) mainWindow.maximize();
    mainWindow.show();
  });

  mainWindow.on('resize', () => { scheduleSaveWindowState(); scheduleWindowZoom(); });
  mainWindow.on('move', scheduleSaveWindowState);
  mainWindow.on('maximize', () => { notifyMaximized(true); scheduleWindowZoom(); });
  mainWindow.on('unmaximize', () => { notifyMaximized(false); scheduleWindowZoom(); });

  /* 采样只在窗口可见时运行。服务、抓包与端口映射由各自模块驱动，
     不依赖遥测定时器，因此隐藏窗口不会影响它们。 */
  const pauseTelemetry = paused => {
    if (backend && !backendDisposed && typeof backend.setTelemetryPaused === 'function') {
      backend.setTelemetryPaused(paused);
    }
  };
  mainWindow.on('minimize', () => pauseTelemetry(true));
  mainWindow.on('hide', () => pauseTelemetry(true));
  mainWindow.on('restore', () => pauseTelemetry(false));
  mainWindow.on('show', () => pauseTelemetry(false));

  mainWindow.on('close', event => {
    if (isQuitting) return;
    event.preventDefault();
    if (tray && closeToTray) {
      hideToTray();
    } else {
      quitApp();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  mainWindow.webContents.setWindowOpenHandler(details => {
    if (/^https?:\/\//i.test(details.url)) shell.openExternal(details.url);
    return { action: 'deny' };
  });

  /* 只允许停留在应用自身的 index.html：任何其它 file://（本机磁盘上的
     HTML）都会带着 window.ipopReal 权限运行，等于把引擎交给外部文件。 */
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (isTrustedAppUrl(url)) return;
    event.preventDefault();
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
  });
}

process.on('exit', () => {
  try { if (backend && !backendDisposed && backend.forceClose) backend.forceClose(); } catch { }
});

/* 主进程里任何一条 Promise 链漏掉 catch 都会让 Node 直接终止进程：正在跑的
   服务、抓包、测速会话全部消失，而便携版没有控制台，用户只会看到“软件自己关了”。
   这里把异常写进 engine.log 并维持运行；连续失控时再走正常退出，避免僵尸状态。 */
let fatalCount = 0;
let fatalWindowStart = 0;
function noteFatal(kind, err) {
  const message = (err && (err.stack || err.message)) || String(err);
  engineLog(kind + ': ' + String(message).replace(/\s+/g, ' ').slice(0, 4000));
  rendererLog({ kind, message: String(message).slice(0, 2000) });
  const now = Date.now();
  if (now - fatalWindowStart > 30000) { fatalWindowStart = now; fatalCount = 0; }
  fatalCount++;
  if (fatalCount >= 5) {
    engineLog('fatal: too many unhandled errors, quitting');
    try { dialog.showErrorBox('NetDeck 遇到重复错误', '引擎连续出现未处理的错误，应用将退出以保证数据一致。\n详细记录见日志文件 engine.log。'); } catch { }
    quitApp();
  }
}
process.on('unhandledRejection', reason => noteFatal('unhandledRejection', reason));
process.on('uncaughtException', err => noteFatal('uncaughtException', err));

const hasLock = app.requestSingleInstanceLock();
if (!hasLock) {
  app.quit();
} else {
  app.on('second-instance', showWindow);

  app.whenReady().then(() => {
    Menu.setApplicationMenu(null);
    /* 引擎初始化失败（用户目录不可写、PowerShell 桥接缺失等）不能只留在
       被拒绝的 Promise 里：必须让用户看到原因，否则界面永远停在空白。 */
    try {
      createBackend();
    } catch (err) {
      engineLog('backend create failed: ' + ((err && (err.stack || err.message)) || err));
      dialog.showErrorBox('NetDeck 引擎无法启动',
        '本机引擎初始化失败，界面数据可能不完整。\n\n' + String((err && (err.message || err)) || '').slice(0, 1200));
    }
    createWindow();
    createTray();
    /* 隐藏启动依赖托盘把窗口唤回来；托盘创建失败（Linux 无 AppIndicator、
       图标缺失、外壳异常）时必须立刻显示窗口，否则软件在后台再也叫不醒。 */
    if (startHidden && !tray) {
      engineLog('start-hidden but tray unavailable: showing window instead');
      setImmediate(showWindow);
    }
    app.on('activate', showWindow);
    /* 自动化退出检查用：设置 NETDECK_TEST_QUIT_MS 后按指定延时走正常退出流程。 */
    const testQuitMs = Number(process.env.NETDECK_TEST_QUIT_MS || 0);
    if (testQuitMs > 0) {
      setTimeout(() => { engineLog('test quit timer fired'); quitApp(); }, testQuitMs);
    }
  }).catch(err => {
    engineLog('app ready failed: ' + ((err && (err.stack || err.message)) || err));
    try {
      dialog.showErrorBox('NetDeck 启动失败', String((err && (err.message || err)) || '').slice(0, 1200));
    } catch { }
    app.exit(1);
  });

  app.on('before-quit', event => {
    isQuitting = true;
    saveWindowState();
    armQuitWatchdog();
    if (backend && !backendDisposed) {
      event.preventDefault();
      disposeBackend().finally(() => {
        isQuitting = true;
        /* app.exit 跳过再次触发的 quit 事件，确保 dispose 完成后进程立即结束。 */
        app.exit(0);
      });
    }
  });

  app.on('window-all-closed', () => {
    if (!tray) app.quit();
  });
}

const trustedSender = event => isTrustedAppUrl(event && event.sender && event.senderFrame && event.senderFrame.url);

ipcMain.on('window:minimize', event => {
  if (!trustedSender(event) || !mainWindow) return;
  mainWindow.minimize();
});

ipcMain.on('window:toggle-maximize', event => {
  if (!trustedSender(event) || !mainWindow) return;
  if (mainWindow.isMaximized()) mainWindow.unmaximize();
  else mainWindow.maximize();
});

ipcMain.on('window:close', event => {
  if (!trustedSender(event) || !mainWindow) return;
  if (tray && closeToTray) hideToTray();
  else quitApp();
});

ipcMain.handle('window:is-maximized', event => (trustedSender(event) && !!mainWindow && mainWindow.isMaximized()));

ipcMain.on('lanim:attention-clear', (event, detail) => {
  if (trustedSender(event)) trayAttention.acknowledge(detail);
});

ipcMain.on('app:log-error', (event, payload) => {
  if (!trustedSender(event)) return;
  rendererLog(payload);
});

ipcMain.handle('app:info', event => {
  if (!trustedSender(event)) return { name: 'NetDeck', version: '', electron: '', platform: process.platform, real: false, rejected: true };
  return {
    name: app.getName(),
    version: app.getVersion(),
    electron: process.versions.electron,
    platform: process.platform,
    real: true
  };
});

ipcMain.handle('real:invoke', async (event, method, params) => {
  if (!trustedSender(event)) {
    return { ok: false, error: '调用来源不受信任，已拒绝访问本机引擎。' };
  }
  if (!backend) return { ok: false, error: '真实引擎尚未启动' };
  if (typeof method !== 'string' || !method) return { ok: false, error: '缺少操作名称' };
  /* bootstrap 自己会等待首次快照；这里不再等整套启动流程，
     否则窗口首屏会被服务自启和端口表读取拖住。 */
  if (backendStart && method !== 'bootstrap' && method !== 'start') {
    await backendStart.catch(() => { });
  }
  return backend.invoke(method, params);
});
