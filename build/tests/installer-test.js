'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');

const ROOT = path.resolve(__dirname, '../..');
const source = fs.readFileSync(path.join(ROOT, 'build/installer.nsi'), 'utf8');
const stopScript = fs.readFileSync(path.join(ROOT, 'build/stop_installed_app.ps1'), 'utf8');
/* 只读验收脚本随仓库发布（早先放在被 gitignore 的 release/ 里，全新克隆时读不到，
   CI 上这个测试就会因 ENOENT 直接红）。挪到 build/tests/ 下，断言口径不变。 */
const readOnlyValidator = fs.readFileSync(path.join(__dirname, 'windows-293-p0-validation.js'), 'utf8');
const install = source.slice(source.indexOf('Section "NetDeck 主程序"'), source.indexOf('Section "Uninstall"'));
const uninstall = source.slice(source.indexOf('Section "Uninstall"'));

function before(text, left, right) {
  assert.ok(text.includes(left), `missing installer step: ${left}`);
  assert.ok(text.includes(right), `missing installer step: ${right}`);
  assert.ok(text.indexOf(left) < text.indexOf(right), `installer step out of order: ${left} -> ${right}`);
}

test('installer stops only processes from the selected executable path', () => {
  assert.ok(source.includes('File "stop_installed_app.ps1"'));
  assert.ok(source.includes('-TargetExe "$INSTDIR\\${APP_EXE}"'));
  assert.ok(stopScript.includes('Get-CimInstance Win32_Process -Filter "Name=\'NetDeck.exe\'"'), 'process stop must work from 32-bit PowerShell for 64-bit apps');
  assert.ok(stopScript.includes('(Get-EquivalentExePath $_.ExecutablePath) -ieq $targetPath'), 'process stop must compare the full executable path');
  assert.ok(stopScript.includes('Resolve-Path -LiteralPath'), 'process stop must normalize short and long path forms');
  assert.doesNotMatch(stopScript, /taskkill(?:\.exe)?["']?\s+\/IM/i);
  assert.doesNotMatch(source, /\$\\'/);
});

test('installer aborts safely when the running app cannot be stopped', () => {
  before(install, 'Call StopInstalledApp', 'StrCmp $0 "0" 0 stop_app_failed');
  before(install, 'StrCmp $0 "0" 0 stop_app_failed', 'StrCpy $InstallStage');
  before(uninstall, 'Call un.StopInstalledApp', 'StrCmp $0 "0" 0 uninstall_stop_failed');
  before(uninstall, 'StrCmp $0 "0" 0 uninstall_stop_failed', 'Delete "$DESKTOP\\NetDeck.lnk"');
  assert.match(stopScript, /AddSeconds\(10\)/);
  assert.match(stopScript, /AddSeconds\(5\)/);
  assert.match(stopScript, /exit 1/);
});

test('installer hides helper consoles and reports fatal helper failures', () => {
  assert.equal((source.match(/nsExec::ExecToStack/g) || []).length, 2);
  assert.equal((source.match(/-WindowStyle Hidden/g) || []).length, 2);
  assert.doesNotMatch(source, /ExecWait[^\n]*powershell\.exe/i);
  assert.doesNotMatch(source, /cmd\.exe[^\n]*type[^\n]*netdeck-extract\.log/i);
  assert.doesNotMatch(source, /-File "\$PLUGINSDIR/);
  assert.equal((source.match(/CreateDirectory "\$TEMP\\netdeck-installer-\$\{VERSION\}"/g) || []).length, 2);
  assert.equal((source.match(/RMDir \/r "\$TEMP\\netdeck-installer-\$\{VERSION\}"/g) || []).length, 2);
  const stopFailure = install.slice(install.indexOf('stop_app_failed:'), install.indexOf('stage_conflict:'));
  assert.match(stopFailure, /SetErrorLevel 1/);
  assert.match(stopFailure, /IfSilent stop_app_failed_done/);
  assert.match(stopFailure, /MessageBox MB_OK\|MB_ICONEXCLAMATION/);
  assert.match(stopFailure, /netdeck-stop\.log/);
  assert.match(stopFailure, /stop_app_failed_done:\s*Quit/);
  const uninstallStopFailure = uninstall.slice(uninstall.indexOf('uninstall_stop_failed:'), uninstall.indexOf('legacy_uninstall:'));
  assert.match(uninstallStopFailure, /SetErrorLevel 1/);
  assert.match(uninstallStopFailure, /IfSilent uninstall_stop_failed_done/);
  assert.match(uninstallStopFailure, /MessageBox MB_OK\|MB_ICONEXCLAMATION/);
  assert.match(uninstallStopFailure, /netdeck-stop\.log/);
  assert.match(uninstallStopFailure, /uninstall_stop_failed_done:\s*Quit/);
  const extractFailure = install.slice(install.indexOf('expand_failed:'), install.indexOf('expand_complete:'));
  assert.match(extractFailure, /SetErrorLevel 1/);
  assert.match(extractFailure, /MessageBox MB_OK\|MB_ICONEXCLAMATION/);
  assert.match(extractFailure, /netdeck-extract\.log/);
});

test('installer extracts and validates a complete stage before replacing the old install', () => {
  before(install, 'StrCpy $InstallStage', 'IfFileExists "$InstallStage\\*.*" stage_conflict');
  before(install, 'nsExec::ExecToStack', 'StrCmp $0 "0" 0 expand_failed');
  before(install, 'WriteUninstaller "$InstallStage\\Uninstall.exe"', 'IfFileExists "$InstallStage\\${APP_EXE}" 0 stage_invalid');
  before(install, 'IfFileExists "$InstallStage\\resources\\app.asar" 0 stage_invalid', 'Rename "$INSTDIR" "$InstallBackup"');
  before(install, 'Rename "$INSTDIR" "$InstallBackup"', 'Rename "$InstallStage" "$INSTDIR"');
});

test('upgrade preserves unknown files before deleting the backup', () => {
  before(install, 'Call PreserveUnknownFiles', 'StrCmp $PreserveFailed 1 preserve_failed');
  before(install, 'StrCmp $PreserveFailed 1 preserve_failed', 'RMDir /r "$InstallBackup"');
  assert.match(source, /Function PreserveUnknownFiles/);
  assert.match(source, /Call IsOwnedInstallFile/);
  assert.match(source, /StrCmp \$OwnedFileResult 1 preserve_advance/);
});

test('failed swap and preservation restore the previous installation', () => {
  const swap = install.slice(install.indexOf('swap_failed:'), install.indexOf('preserve_failed:'));
  assert.match(swap, /Rename "\$InstallBackup" "\$INSTDIR"/);
  const preserve = install.slice(install.indexOf('preserve_failed:'), install.indexOf('installed:'));
  assert.match(preserve, /RMDir \/r "\$INSTDIR"/);
  assert.match(preserve, /Rename "\$InstallBackup" "\$INSTDIR"/);
});

test('install and uninstall never delete user data during upgrade', () => {
  assert.doesNotMatch(install, /RMDir\s+\/r\s+"\$APPDATA\\NetDeck"/i);
  assert.doesNotMatch(install, /DeleteRegKey\s+HKCU/i);
  assert.match(uninstall, /IfSilent keep_data/);
  assert.match(uninstall, /IDNO keep_data/);
  assert.match(uninstall, /RMDir \/r "\$APPDATA\\NetDeck"/);
});

test('uninstall removes manifest-owned files and retains unrelated files', () => {
  assert.match(uninstall, /IfFileExists "\$INSTDIR\\\$\{INSTALL_MANIFEST\}" 0 legacy_uninstall/);
  assert.match(uninstall, /StrCmp \$ManifestPass 1 manifest_second_pass/);
  assert.match(uninstall, /Delete "\$INSTDIR\\\$3"/);
  assert.match(uninstall, /RMDir "\$INSTDIR\\\$3"/);
  assert.match(uninstall, /RMDir "\$INSTDIR"/);
  assert.doesNotMatch(uninstall, /RMDir\s+\/r\s+"\$INSTDIR"/i);
});

test('Windows read-only validation keeps fresh and upgrade outputs separate', () => {
  assert.ok(readOnlyValidator.includes("const LABEL = process.env.NETDECK_VALIDATION_LABEL || 'p0-readonly'"));
  assert.ok(readOnlyValidator.includes('windows-293-${LABEL}-validation.json'));
});

test('installer registers shortcuts and per-user uninstall metadata', () => {
  assert.match(source, /RequestExecutionLevel user/);
  assert.match(source, /InstallDir "\$LOCALAPPDATA\\Programs\\NetDeck"/);
  assert.match(install, /CreateShortCut "\$DESKTOP\\NetDeck\.lnk"/);
  assert.match(install, /CreateShortCut "\$SMPROGRAMS\\NetDeck\\NetDeck\.lnk"/);
  assert.match(install, /WriteRegStr HKCU "\$\{UNINST_REG\}" "UninstallString"/);
  assert.match(install, /WriteRegStr HKCU "\$\{UNINST_REG\}" "QuietUninstallString"/);
});

test('installer fallback defaults track the shipped package version', () => {
  /* build_release.py 总是传 -DVERSION/-DOUTPUT_FILE，但有人手工 makensis 时用的是
     模板里的兜底值；兜底版本落后就会打出“新版本代码 + 旧版本号”的安装器。 */
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'netdeck/package.json'), 'utf8'));
  const dotted = manifest.version.replace(/\./g, '\\.');
  assert.match(source, new RegExp('!ifndef VERSION\\s*\\n\\s*!define VERSION "' + dotted + '"'),
    '兜底 VERSION 必须与 netdeck/package.json 的 ' + manifest.version + ' 一致');
  assert.ok(source.includes('../release/NetDeck-' + manifest.version + '-setup.exe'),
    '兜底 OUTPUT_FILE 必须指向 NetDeck-' + manifest.version + '-setup.exe');
});

test('shipped icon keeps transparent corners without leaning on ImageMagick', (t) => {
  /* 图标圆角以前靠 shutil.which('convert') 读 alpha。Windows runner 上
     C:\Windows\System32\convert.exe 是磁盘格式转换工具，which 先命中它，构建拿不到
     输出便误报「icon layer 2 corner is not transparent」；Linux 上又恰好有真的
     ImageMagick，所以这条只在 CI 暴露。现在读数全部走标准库，这里锁三件事：
     不回退到 which('convert')、随包 .ico 七层圆角确实透明、读数不是摆设。 */
  const buildScript = fs.readFileSync(path.join(ROOT, 'build/build_release.py'), 'utf8');
  assert.doesNotMatch(buildScript, /shutil\.which\((['"])convert\1\)/,
    'build_release.py 不该再用 which("convert") 找 ImageMagick');
  assert.ok(buildScript.includes('def icon_corner_alpha('), 'build_release.py 必须自带 .ico 圆角读数');

  const probe = [
    'import json, os, struct, sys, tempfile',
    "sys.path.insert(0, 'build')",
    'import build_release as b',
    "real = b.icon_corner_alpha(b.APP / 'assets' / 'netdeck.ico')",
    'w = h = 16',
    "dib = struct.pack('<IiiHHIIiiII', 40, w, h * 2, 1, 32, 0, 0, 0, 0, 0, 0)",
    'dib += bytes([0, 0, 0, 255]) * (w * h) + bytes(4) * h',
    "ico = struct.pack('<HHH', 0, 1, 1) + struct.pack('<BBBBHHII', w, h, 0, 0, 1, 32, len(dib), 22) + dib",
    "tmp = tempfile.NamedTemporaryFile(suffix='.ico', delete=False)",
    'tmp.write(ico)',
    'tmp.close()',
    'try:',
    '    opaque = b.icon_corner_alpha(b.Path(tmp.name))',
    'finally:',
    '    os.unlink(tmp.name)',
    "print(json.dumps({'real': real, 'opaque': opaque}))",
  ].join('\n');
  const proc = spawnSync('python3', ['-c', probe], { cwd: ROOT, encoding: 'utf8' });
  if (proc.error || proc.status !== 0) {
    t.skip('python3 unavailable: ' + String(proc.stderr || proc.error || '').trim().slice(0, 160));
    return;
  }
  const reading = JSON.parse(proc.stdout.trim().split('\n').pop());
  assert.equal(reading.real.length, 7, 'netdeck.ico 必须带 16/24/32/48/64/128/256 七层');
  reading.real.forEach((alpha, layer) => {
    assert.ok(alpha <= 0.02, `netdeck.ico 第 ${layer} 层左上角不透明：alpha=${alpha}`);
  });
  assert.ok(reading.opaque[0] > 0.02, '全不透明样本必须被判成不透明，否则这条校验形同摆设');
});
