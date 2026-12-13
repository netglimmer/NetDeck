#!/usr/bin/env python3
"""Build the NetDeck Windows x64 portable release and offline HTML preview."""
from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import uuid
import zipfile
import zlib
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WORK = ROOT
APP = WORK / 'netdeck'
BUILD = WORK / 'build'
CACHE = BUILD / 'cache'
TOOLS = BUILD / 'tools'
STAGE = BUILD / 'stage'
PACKAGE = json.loads((APP / 'package.json').read_text(encoding='utf-8'))
VERSION = PACKAGE['version']
DIST_NAME = f'NetDeck-{VERSION}-win-x64'
DIST = STAGE / DIST_NAME
RELEASE = WORK / 'release'
ELECTRON_ZIP = Path(os.environ.get('NETDECK_ELECTRON_ZIP') or (CACHE / 'electron-v45.0.0-win32-x64.zip'))
ELECTRON_VERSION = PACKAGE.get('devDependencies', {}).get('electron') or '45.0.0'
# 官方 v45.0.0 SHASUMS256.txt（win32-x64）。升级 Electron 时必须同步更新。
ELECTRON_SHA256 = {
    'electron-v45.0.0-win32-x64.zip': 'ae53887a23bb640369c93dbd38c408a2af5c0deb86f2fa76c6c244cb444b7f47',
}
SIGN_PFX = os.environ.get('NETDECK_SIGN_PFX') or ''
SIGN_PASSWORD = os.environ.get('NETDECK_SIGN_PASSWORD') or ''
SIGN_TIMESTAMP = os.environ.get('NETDECK_SIGN_TIMESTAMP') or 'http://timestamp.digicert.com'
NODE = Path(os.environ.get('NETDECK_NODE') or (TOOLS / 'node-v24.22.1-linux-x64' / 'bin' / 'node'))
if not NODE.exists() and shutil.which('node'):
    NODE = Path(shutil.which('node'))
PATCH_EXE = TOOLS / 'patch_exe.js'
RESEDIT_ENTRY = Path(os.environ.get('NETDECK_RESEDIT') or (TOOLS / 'resedit' / 'node_modules' / 'resedit' / 'dist' / 'index.js'))
ASAR_ENTRY = Path(os.environ.get('NETDECK_ASAR') or (TOOLS / 'asar' / 'node_modules' / '@electron' / 'asar' / 'bin' / 'asar.js'))
ASAR_UNPACK_DIRS = ('desktop/ps', 'assets')
CHECK_BRAND = TOOLS / 'check_exe_brand.js'
INSTALLER_SCRIPT = BUILD / 'installer.nsi'
MAKENSIS = Path(os.environ.get('NETDECK_MAKENSIS') or shutil.which('makensis') or '/usr/bin/makensis')
KEEP_LOCALES = {'en-US.pak', 'zh-CN.pak', 'zh-TW.pak'}
RENDERER_SCRIPTS = 16
# 桌面版使用严格 CSP；单文件预览把脚本和样式都内联了，必须放开对应的 inline 来源。
CSP_OFFLINE = (
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; "
    "img-src data: blob: http: https:; font-src data:; media-src blob: data:; "
    "connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'"
)
CSP_META_RE = re.compile(r'<meta http-equiv="Content-Security-Policy" content="[^"]*">')
APP_ASSETS = {
    'icon-32.png',
    'netdeck-icon.png',
    'netdeck-tray.png',
    'netdeck-tray-alert.png',
}


def log(message: str) -> None:
    print('==>', message, flush=True)


def ignore_app_dependencies(_directory: str, names: list[str]) -> set[str]:
    ignored = set()
    for name in names:
        lower = name.lower()
        if name in {'.package-lock.json', 'test', 'tests'}:
            ignored.add(name)
        elif lower.endswith('.md') and not lower.startswith(('license', 'copying', 'notice')):
            ignored.add(name)
    return ignored


def verify_electron_archive(path: Path) -> None:
    expected = os.environ.get('NETDECK_ELECTRON_SHA256') or ELECTRON_SHA256.get(path.name)
    if not expected:
        raise SystemExit(
            f'no pinned SHA256 for {path.name}; set NETDECK_ELECTRON_SHA256 explicitly'
        )
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    if digest.lower() != expected.lower():
        raise SystemExit(
            f'Electron archive checksum mismatch for {path.name}:\n'
            f'  expected {expected}\n  actual   {digest}'
        )
    log(f'electron archive sha256 verified ({path.name})')


def ensure_runtime() -> None:
    if not ELECTRON_ZIP.exists():
        raise SystemExit(f'missing Electron archive: {ELECTRON_ZIP}')
    verify_electron_archive(ELECTRON_ZIP)
    # 每次发布都从固定归档重建，避免增量构建留下已删除的运行时文件或旧品牌 EXE。
    if DIST.exists():
        shutil.rmtree(DIST)
    DIST.mkdir(parents=True)
    log(f'extracting Electron runtime -> {DIST}')
    with zipfile.ZipFile(ELECTRON_ZIP) as archive:
        archive.extractall(DIST)
    global ELECTRON_VERSION
    version_file = DIST / 'version'
    if not version_file.is_file():
        raise SystemExit('Electron archive is missing its version metadata')
    runtime_version = version_file.read_text(encoding='utf-8').splitlines()[0].strip()
    archive_match = re.fullmatch(r'electron-v(.+)-win32-x64\.zip', ELECTRON_ZIP.name)
    if not runtime_version or (archive_match and archive_match.group(1) != runtime_version):
        raise SystemExit(f'Electron archive name/version mismatch: {ELECTRON_ZIP.name} vs {runtime_version!r}')
    ELECTRON_VERSION = runtime_version
    log(f'electron runtime version: {ELECTRON_VERSION}')


def copy_app() -> None:
    app_dir = DIST / 'resources' / 'app'
    shutil.rmtree(app_dir, ignore_errors=True)
    app_dir.mkdir(parents=True)
    for name in ('index.html', 'styles.css', 'package.json'):
        shutil.copy2(APP / name, app_dir / name)
    # MIT 要求副本附带版权与许可声明；Electron/LICENSES.chromium.html 只覆盖运行时。
    shutil.copy2(ROOT / 'LICENSE', app_dir / 'LICENSE')
    for name in ('js', 'desktop'):
        shutil.copytree(APP / name, app_dir / name)
    # 终端 SSH 依赖纯 JS 的 ssh2 及其传递依赖，必须一起打包：
    # 便携版不安装、不联网，运行时不能再 npm install。
    shutil.copytree(APP / 'node_modules', app_dir / 'node_modules', ignore=ignore_app_dependencies)
    (app_dir / 'assets').mkdir()
    for name in sorted(APP_ASSETS):
        shutil.copy2(APP / 'assets' / name, app_dir / 'assets' / name)

    # Windows PowerShell 5.1 在没有 BOM 时按系统 ANSI 代码页（中文系统为 GBK）
    # 读取 .ps1，中文字面量会变乱码甚至吞掉引号导致脚本无法解析。
    # 打包时统一补 UTF-8 BOM，保证桥接脚本在 5.1 下按 UTF-8 读取。
    for ps1 in (app_dir / 'desktop' / 'ps').glob('*.ps1'):
        raw = ps1.read_bytes()
        if not raw.startswith(b'\xef\xbb\xbf'):
            ps1.write_bytes(b'\xef\xbb\xbf' + raw)
            log(f'normalised ps1 encoding: {ps1.name}')

    default_asar = DIST / 'resources' / 'default_app.asar'
    if default_asar.exists():
        default_asar.unlink()

    locales = DIST / 'locales'
    removed = []
    for pak in locales.glob('*.pak'):
        if pak.name not in KEEP_LOCALES:
            pak.unlink()
            removed.append(pak.name)
    bundled = sorted(p.name for p in (app_dir / 'node_modules').iterdir())
    log(f'copied app files; trimmed {len(removed)} unused locales; bundled node_modules: {", ".join(bundled)}')


def asar_unpack_glob(app_dir: Path) -> str:
    patterns = [(app_dir / name / '**/*').as_posix() for name in ASAR_UNPACK_DIRS]
    patterns.append((app_dir / '**/*.node').as_posix())
    return '{' + ','.join(patterns) + '}'


def pack_asar() -> None:
    app_dir = DIST / 'resources' / 'app'
    archive = DIST / 'resources' / 'app.asar'
    unpacked = DIST / 'resources' / 'app.asar.unpacked'
    if not app_dir.is_dir():
        raise SystemExit(f'missing staged app directory: {app_dir}')
    for stale in (archive, unpacked):
        if stale.is_dir():
            shutil.rmtree(stale)
        elif stale.exists():
            stale.unlink()
    log('packing resources/app.asar')
    # Anchor globs to the source path because ** does not cross hidden ancestors by default.
    subprocess.run(
        [str(NODE), str(ASAR_ENTRY), 'pack', str(app_dir), str(archive), '--unpack', asar_unpack_glob(app_dir)],
        check=True,
    )
    shutil.rmtree(app_dir)
    if (DIST / 'resources' / 'electron.asar').exists():
        log('keeping stock electron.asar')


def app_manifest(app_dir: Path) -> dict[str, str]:
    return {
        path.relative_to(app_dir).as_posix(): hashlib.sha256(path.read_bytes()).hexdigest()
        for path in sorted(app_dir.rglob('*')) if path.is_file()
    }


def validate_asar(expected: dict[str, str]) -> None:
    resources = DIST / 'resources'
    archive = resources / 'app.asar'
    unpacked = resources / 'app.asar.unpacked'
    if not archive.exists():
        raise SystemExit('resources/app.asar was not produced')
    if (resources / 'app').exists():
        raise SystemExit('staged resources/app directory was not removed after packing')
    with tempfile.TemporaryDirectory(prefix='netdeck-asar-') as temporary:
        extracted = Path(temporary) / 'app'
        subprocess.run([str(NODE), str(ASAR_ENTRY), 'extract', str(archive), str(extracted)], check=True)
        actual: dict[str, str] = {}
        for root in (extracted, unpacked):
            for path in root.rglob('*'):
                if not path.is_file():
                    continue
                name = path.relative_to(root).as_posix()
                digest = hashlib.sha256(path.read_bytes()).hexdigest()
                if name in actual and actual[name] != digest:
                    raise SystemExit(f'app.asar duplicate entry differs: {name}')
                actual[name] = digest
        missing = sorted(set(expected) - set(actual))
        extra = sorted(set(actual) - set(expected))
        if missing or extra:
            raise SystemExit(f'app.asar entry mismatch: missing={missing}, extra={extra}')
        changed = [name for name, digest in expected.items() if actual[name] != digest]
        if changed:
            raise SystemExit('app.asar content mismatch: ' + ', '.join(changed))
    entries = set(expected)
    required = [
        'package.json', 'LICENSE', 'index.html', 'styles.css',
        'desktop/main.js', 'desktop/preload.js', 'desktop/tray-attention.js',
        'js/theme-boot.js', 'js/send-core.js', 'js/ports-window.js', 'js/nav-shell.js', 'js/pcap-filter.js',
        'js/pages4.js', 'js/ops.js', 'js/app.js', 'js/tools.js',
        'desktop/real/backend.js', 'desktop/real/speedtest.js',
        'desktop/real/speedtest-worker.js', 'desktop/real/speedtest-worker-client.js',
        'desktop/real/diagnosis.js', 'desktop/real/system-win.js',
        'desktop/real/smb-name.js', 'desktop/real/lan-im.js', 'desktop/real/oui-data.txt',
        'desktop/real/lan/constants.js', 'desktop/real/lan/identity.js',
        'desktop/real/lan/framing.js', 'desktop/real/lan/transfer/journal.js',
        'desktop/real/lan/transfer/manager.js',
        'desktop/real/trace.js', 'desktop/real/snmp.js',
        'desktop/real/netprobe.js', 'desktop/real/pcap-analysis.js',
        'desktop/real/dhcp.js', 'desktop/real/tftp-transfer.js', 'desktop/real/http-share.js',
        'node_modules/ssh2/package.json', 'node_modules/nan/LICENSE.md',
    ]
    missing = [name for name in required if name not in entries]
    if missing:
        raise SystemExit('app.asar is missing entries: ' + ', '.join(missing))
    # unpack 规则必须真的生效：external PowerShell 与 Tray 只能读磁盘文件。
    for name in ('system.ps1', 'capture.ps1', 'serial.ps1', 'hostinfo.ps1', 'trace.ps1'):
        ps1 = unpacked / 'desktop' / 'ps' / name
        if not ps1.exists():
            raise SystemExit(f'ps1 was not unpacked: {name}')
        if not ps1.read_bytes().startswith(b'\xef\xbb\xbf'):
            raise SystemExit(f'unpacked ps1 lost UTF-8 BOM: {name}')
    for name in APP_ASSETS:
        if not (unpacked / 'assets' / name).exists():
            raise SystemExit(f'asset was not unpacked: {name}')
    for native in unpacked.rglob('*.node'):
        log(f'native module unpacked: {native.relative_to(unpacked)}')
    log(f'validated app.asar ({len(entries)} entries) and unpacked bridge files')


def patch_executable() -> None:
    source = DIST / 'electron.exe'
    target = DIST / 'NetDeck.exe'
    if not source.exists():
        raise SystemExit('electron.exe is missing from the runtime stage')
    env = dict(os.environ)
    env['RESEDIT_MODULE'] = str(RESEDIT_ENTRY)
    log('branding executable icon and version resources')
    subprocess.run(
        [str(NODE), str(PATCH_EXE), str(source), str(target), str(APP / 'assets' / 'netdeck.ico'), VERSION],
        check=True,
        env=env,
    )
    source.unlink()


def sign_windows_file(path: Path) -> None:
    if not SIGN_PFX:
        return
    pfx = Path(SIGN_PFX)
    if not pfx.exists():
        raise SystemExit(f'code signing certificate not found: {pfx}')
    if not SIGN_PASSWORD:
        raise SystemExit('NETDECK_SIGN_PASSWORD is required when NETDECK_SIGN_PFX is set')
    osslsigncode = shutil.which('osslsigncode')
    signtool = shutil.which('signtool') or shutil.which('signtool.exe')
    if osslsigncode:
        with tempfile.NamedTemporaryFile(prefix=path.stem + '-signed-', suffix=path.suffix, delete=False) as tmp:
            signed = Path(tmp.name)
        try:
            subprocess.run([
                osslsigncode, 'sign',
                '-pkcs12', str(pfx), '-pass', SIGN_PASSWORD,
                '-h', 'sha256', '-ts', SIGN_TIMESTAMP,
                '-in', str(path), '-out', str(signed),
            ], check=True)
            signed.replace(path)
        finally:
            signed.unlink(missing_ok=True)
    elif signtool:
        subprocess.run([
            signtool, 'sign', '/f', str(pfx), '/p', SIGN_PASSWORD,
            '/fd', 'sha256', '/tr', SIGN_TIMESTAMP, '/td', 'sha256', str(path),
        ], check=True)
    else:
        raise SystemExit('signing requested but neither osslsigncode nor signtool is available')
    log(f'signed {path.name}')


SPDX_ID_RE = re.compile(r'^[A-Za-z0-9.+-]+$')


def build_sbom() -> Path:
    RELEASE.mkdir(parents=True, exist_ok=True)
    lock = json.loads((APP / 'package-lock.json').read_text(encoding='utf-8'))
    components = []
    for rel, info in sorted((lock.get('packages') or {}).items()):
        if not rel.startswith('node_modules/'):
            continue
        manifest = APP / rel / 'package.json'
        if not manifest.exists():
            # 锁文件含未安装的可选依赖；只声明真正随包的文件。
            continue
        info = {**info, **json.loads(manifest.read_text(encoding='utf-8'))}
        name = str(info.get('name') or rel.split('node_modules/')[-1])
        version = str(info.get('version') or '')
        if not version:
            continue
        component = {
            'type': 'library',
            'name': name,
            'version': version,
            'purl': f'pkg:npm/{name}@{version}',
        }
        license_id = str(info.get('license') or '').strip()
        if license_id:
            key = 'id' if SPDX_ID_RE.match(license_id) else 'name'
            component['licenses'] = [{'license': {key: license_id}}]
        components.append(component)
    components.append({
        'type': 'framework',
        'name': 'electron',
        'version': ELECTRON_VERSION,
        'purl': f'pkg:npm/electron@{ELECTRON_VERSION}',
        'licenses': [{'license': {'id': 'MIT'}}],
    })
    sbom = {
        'bomFormat': 'CycloneDX',
        'specVersion': '1.5',
        'serialNumber': f'urn:uuid:{uuid.uuid4()}',
        'version': 1,
        'metadata': {
            'timestamp': datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'),
            'tools': [{'vendor': 'Netglimmer', 'name': 'build_release.py', 'version': VERSION}],
            'component': {
                'type': 'application',
                'name': 'NetDeck',
                'version': VERSION,
                'licenses': [{'license': {'id': 'MIT'}}],
            },
        },
        'components': components,
    }
    out = RELEASE / f'NetDeck-{VERSION}-sbom.cdx.json'
    out.write_text(json.dumps(sbom, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    log(f'sbom: {out.name} ({len(components)} components)')
    return out


def inline_script_source(code: str) -> str:
    # HTML 解析器对结束标签大小写不敏感；内联 JS 必须同样处理，避免提前闭合脚本。
    return re.sub(r'</script', r'<\\/script', code, flags=re.IGNORECASE)


def build_offline_html() -> Path:
    RELEASE.mkdir(parents=True, exist_ok=True)
    html = (APP / 'index.html').read_text(encoding='utf-8')
    css = (APP / 'styles.css').read_text(encoding='utf-8')
    app_js = (APP / 'js' / 'app.js').read_text(encoding='utf-8')

    icon_raw = (APP / 'assets' / 'icon-32.png').read_bytes()
    icon_uri = 'data:image/png;base64,' + base64.b64encode(icon_raw).decode('ascii')

    html = html.replace(
        '<link rel="icon" type="image/png" sizes="32x32" href="assets/icon-32.png">',
        f'<link rel="icon" type="image/png" sizes="32x32" href="{icon_uri}">'
    )
    html = html.replace(
        '<link rel="stylesheet" href="styles.css">',
        '<style>\n' + css + '\n</style>'
    )

    html, csp_count = CSP_META_RE.subn(
        f'<meta http-equiv="Content-Security-Policy" content="{CSP_OFFLINE}">', html
    )
    if csp_count != 1:
        raise SystemExit(f'expected one CSP meta tag, replaced {csp_count}')

    script_re = re.compile(r'<script src="(js/[^"]+)"></script>')
    def inline_script(match: re.Match[str]) -> str:
        rel = match.group(1)
        code = (APP / rel).read_text(encoding='utf-8')
        if rel == 'js/app.js':
            code = app_js
        if rel == 'js/theme-boot.js':
            # 离线版没有后端快照，关于页的版本号只能靠这里注入。
            code = 'window.NETDECK_VERSION = ' + json.dumps(VERSION) + ';\n' + code
        return '<script>\n' + inline_script_source(code) + '\n</script>'

    html, count = script_re.subn(inline_script, html)
    if count != RENDERER_SCRIPTS:
        raise SystemExit(f'expected {RENDERER_SCRIPTS} external scripts, replaced {count}')

    html = html.replace(
        '<title>NetDeck · 网络工程工作台</title>',
        '<title>NetDeck · 网络工程工作台（离线预览）</title>'
    )
    banner = '<!-- 单文件离线预览：CSS 与 JS 已内嵌，可直接双击打开。 -->\n'
    html = html.replace('<!DOCTYPE html>', '<!DOCTYPE html>\n' + banner, 1)

    out = RELEASE / f'NetDeck-{VERSION}-offline.html'
    out.write_text(html, encoding='utf-8')
    log(f'built offline single-file preview ({out.stat().st_size / 1024:.0f} KB)')
    return out


def icon_corner_alpha(path: Path) -> list[float]:
    """逐层读 .ico 左上角 alpha（0=透明，1=不透明），只用标准库。

    ICO 的小尺寸层是 BI_RGB DIB（像素阵列自下而上，后面跟 1bpp AND 掩码），256 层
    通常是内嵌 PNG。ImageMagick 判透明时掩码与 alpha 通道两个都看，这里保持一致。
    不借外部图像处理工具，是因为 Windows runner 上 C:\\Windows\\System32\\convert.exe
    是磁盘格式转换工具，按 PATH 找 convert 会先命中它，校验拿不到输出便误报缺陷。
    """
    data = path.read_bytes()
    _reserved, kind, count = struct.unpack('<HHH', data[:6])
    if kind != 1 or not count:
        raise SystemExit(f'not an icon file: {path} (type={kind}, layers={count})')
    values = []
    for index in range(count):
        entry = 6 + index * 16
        _w, _h, _c, _r, _p, _bpp, size, offset = struct.unpack('<BBBBHHII', data[entry:entry + 16])
        blob = data[offset:offset + size]
        values.append(_png_corner_alpha(blob) if blob[:4] == b'\x89PNG' else _dib_corner_alpha(blob))
    return values


def _png_corner_alpha(blob: bytes) -> float:
    """内嵌 PNG：解 IDAT 后只需还原第一行扫描线。"""
    pos, idat, width, channels = 8, b'', 0, 4
    while pos + 12 <= len(blob):
        length, marker = struct.unpack('>I4s', blob[pos:pos + 8])
        pos += 8
        chunk = blob[pos:pos + length]
        pos += length + 4
        if marker == b'IHDR':
            width, _height, depth, color = struct.unpack('>IIBB', chunk[:10])
            if depth != 8 or color not in (2, 6):
                raise SystemExit(f'icon PNG layer is not 8-bit RGB/RGBA: depth={depth} color={color}')
            channels = 4 if color == 6 else 3
        elif marker == b'IDAT':
            idat += chunk
        elif marker == b'IEND':
            break
    if not width or channels != 4:
        return 1.0                            # 无 alpha 通道的 PNG 视为不透明
    raw = zlib.decompress(idat)
    line = bytearray(raw[1:1 + width * 4])
    filter_id = raw[0]
    if filter_id == 1:                        # Sub：首像素左边按 0
        for i in range(4, width * 4):
            line[i] = (line[i] + line[i - 4]) & 255
    elif filter_id == 3:                      # Average：首行之上按全 0 行
        for i in range(width * 4):
            left = line[i - 4] if i >= 4 else 0
            line[i] = (line[i] + (left >> 1)) & 255
    elif filter_id == 4:                      # Paeth：b=c=0 时预测值即 a
        for i in range(width * 4):
            left = line[i - 4] if i >= 4 else 0
            line[i] = (line[i] + left) & 255
    elif filter_id != 0:
        raise SystemExit(f'icon PNG first scanline filter unsupported: {filter_id}')
    return line[3] / 255


def _dib_corner_alpha(blob: bytes) -> float:
    """BI_RGB DIB：AND 掩码置位即透明，否则看 32bpp 的 alpha 通道。"""
    (_size, width, height, _planes, bitcount, compression, _image, _x, _y,
     colors_used, _colors_important) = struct.unpack('<IiiHHIIiiII', blob[:40])
    if compression:
        raise SystemExit(f'icon DIB layer is not BI_RGB: compression={compression}')
    rows = abs(height)
    if rows == 2 * width:                     # ICO 把 AND 掩码也算进 biHeight
        rows //= 2
    mask_stride = ((width + 31) // 32) * 4
    if bitcount == 32:
        pixel_stride, palette = width * 4, 0
    elif bitcount in (1, 4, 8):
        pixel_stride = (width * bitcount + 31) // 32 * 4
        palette = (colors_used or (1 << bitcount)) * 4
    else:
        raise SystemExit(f'icon DIB layer has unexpected bit depth: {bitcount}')
    mask_at = 40 + palette + pixel_stride * rows
    if blob[mask_at + (rows - 1) * mask_stride] & 0x80:
        return 0.0
    if bitcount == 32:
        return blob[40 + (rows - 1) * pixel_stride + 3] / 255
    return 1.0


def validate() -> None:
    exe = DIST / 'NetDeck.exe'
    app_dir = DIST / 'resources' / 'app'
    required = [
        exe,
        app_dir / 'package.json',
        app_dir / 'LICENSE',
        app_dir / 'index.html',
        app_dir / 'styles.css',
        app_dir / 'desktop' / 'main.js',
        app_dir / 'desktop' / 'preload.js',
        app_dir / 'js' / 'app.js',
        app_dir / 'assets' / 'netdeck-icon.png',
        app_dir / 'assets' / 'netdeck-tray.png',
        app_dir / 'assets' / 'netdeck-tray-alert.png',
        DIST / 'LICENSES.chromium.html',
    ]
    # 渲染层与真实引擎的每个组成文件都必须在包内，缺一个就会白屏或功能禁用。
    for name in ('theme-boot.js', 'icons.js', 'frame.js', 'send-core.js', 'ports-window.js', 'nav-shell.js', 'data.js', 'charts.js',
                 'pages.js', 'pcap-filter.js', 'pages2.js', 'pages3.js', 'pages4.js', 'ops.js', 'app.js', 'tools.js'):
        required.append(app_dir / 'js' / name)
    for name in ('backend.js', 'diagnosis.js', 'ops.js', 'system-win.js', 'system-linux.js', 'sender.js',
                 'services.js', 'terminal.js', 'capture-manager.js', 'mappings.js',
                 'ports.js', 'pcap.js', 'store.js', 'format.js',
                 'ansi.js', 'batch-ping.js', 'targets.js', 'range.js', 'oui.js',
                 'lan-im.js', 'secret-vault.js', 'speedtest.js', 'speedtest-worker.js',
                 'speedtest-worker-client.js', 'smb-name.js',
                 'trace.js', 'snmp.js', 'mib.js', 'netprobe.js', 'pcap-analysis.js',
                 'dhcp.js', 'tftp-transfer.js', 'tcping.js', 'http-share.js'):
        required.append(app_dir / 'desktop' / 'real' / name)
    for name in ('system.ps1', 'capture.ps1', 'serial.ps1', 'hostinfo.ps1', 'trace.ps1'):
        required.append(app_dir / 'desktop' / 'ps' / name)
    for name in ('ssh2', 'asn1', 'bcrypt-pbkdf', 'tweetnacl', 'safer-buffer'):
        required.append(app_dir / 'node_modules' / name / 'package.json')
    required.append(app_dir / 'node_modules' / 'nan' / 'LICENSE.md')
    required.append(app_dir / 'desktop' / 'real' / 'oui-data.txt')
    required.append(app_dir / 'desktop' / 'real' / 'mib-data.js')
    for name in ('constants.js', 'identity.js', 'framing.js', 'transfer/journal.js', 'transfer/manager.js'):
        required.append(app_dir / 'desktop' / 'real' / 'lan' / name)
    missing = [str(p) for p in required if not p.exists()]
    if missing:
        raise SystemExit('missing release files: ' + ', '.join(missing))
    # 厂商表是离线随包的：行数过少说明生成脚本被截断，界面会整列显示“未收录”。
    oui_rows = sum(1 for line in (app_dir / 'desktop' / 'real' / 'oui-data.txt')
                   .read_text(encoding='utf-8').splitlines() if not line.startswith('#'))
    if oui_rows < 30000:
        raise SystemExit(f'oui table looks truncated: {oui_rows} prefixes')
    # 离线 MIB 树是 SNMP 页的唯一数据来源，被截断时整棵树都打不开。
    mib_bytes = (app_dir / 'desktop' / 'real' / 'mib-data.js').stat().st_size
    if mib_bytes < 250000:
        raise SystemExit(f'MIB table looks truncated: {mib_bytes} bytes')
    pkg = json.loads((app_dir / 'package.json').read_text(encoding='utf-8'))
    assert pkg['main'] == 'desktop/main.js'
    assert pkg['version'] == VERSION
    # 可执行文件的版本资源也是品牌的一部分（资源管理器属性页直接可见）。
    brand_env = dict(os.environ)
    brand_env['RESEDIT_MODULE'] = str(RESEDIT_ENTRY)
    brand = json.loads(subprocess.run(
        [str(NODE), str(CHECK_BRAND), str(exe)], check=True, capture_output=True,
        text=True, env=brand_env
    ).stdout)
    if brand.get('ProductName') != 'NetDeck' or brand.get('OriginalFilename') != 'NetDeck.exe':
        raise SystemExit(f'executable brand metadata is stale: {brand}')
    for glob in ('js/*.js', 'desktop/*.js', 'desktop/real/**/*.js'):
        for js in sorted(app_dir.glob(glob)):
            subprocess.run([str(NODE), '--check', str(js)], check=True)
    # 桥接脚本在 Windows PowerShell 5.1 下的两个硬性要求（曾导致引擎直接退出）：
    # 1) 必须带 UTF-8 BOM，否则中文按 GBK 解码；
    # 2) 静态成员调用必须写成 [Type]::Member，裸 Type::Member 是解析错误。
    for ps1 in sorted((app_dir / 'desktop' / 'ps').glob('*.ps1')):
        raw = ps1.read_bytes()
        if not raw.startswith(b'\xef\xbb\xbf'):
            raise SystemExit(f'ps1 without UTF-8 BOM: {ps1.name}')
        text = raw.decode('utf-8-sig')
        bare = re.findall(r'(?<![\w\]\.])(IpopNative|IpopPcap)::', text)
        if bare:
            raise SystemExit(f'unbracketed static call in {ps1.name}: {bare[0]}::')
    # 原版可执行文件绝不能出现在交付包内。
    forbidden = [p for p in DIST.rglob('*') if p.is_file() and 'IPOP 4.1' in p.name]
    if forbidden:
        raise SystemExit('original executable must not be bundled: ' + ', '.join(str(p) for p in forbidden))
    scripts = re.findall(r'<script src="(js/[^"]+)"></script>', (app_dir / 'index.html').read_text(encoding='utf-8'))
    if len(scripts) != RENDERER_SCRIPTS:
        raise SystemExit(f'renderer script list changed: {scripts}')
    # 工作室地址只允许 .cn：安装完成页曾写死 .com，构建时兜底拦一次。
    wrong_host = [str(p.relative_to(DIST)) for p in list(app_dir.glob('js/*.js')) + [INSTALLER_SCRIPT]
                  if 'netglimmer.com' in p.read_text(encoding='utf-8')]
    if wrong_host:
        raise SystemExit('stale studio host (must be www.netglimmer.cn): ' + ', '.join(wrong_host))
    if 'https://www.netglimmer.cn' not in INSTALLER_SCRIPT.read_text(encoding='utf-8'):
        raise SystemExit('installer finish page has no studio link')
    # 图标必须真的带透明圆角，否则 Windows 快捷方式会显示白色方角。
    icon = APP / 'assets' / 'netdeck.ico'
    alphas = icon_corner_alpha(icon)
    if len(alphas) < 7:
        raise SystemExit(f'icon must carry all 7 sizes (16…256), got {len(alphas)}')
    opaque = [f'layer {i} alpha={alpha:.3f}' for i, alpha in enumerate(alphas) if alpha > 0.02]
    if opaque:
        raise SystemExit('icon corner is not transparent: ' + ', '.join(opaque))
    log(f'icon corner transparent on all {len(alphas)} layers (max alpha {max(alphas):.3f})')
    log('validated app manifest, JS syntax, engine modules, node_modules and required files')


def append_installer_payload(installer: Path, payload: Path) -> None:
    with zipfile.ZipFile(payload) as archive:
        if archive.testzip():
            raise SystemExit('installer payload failed ZIP integrity validation')
    with installer.open('ab') as target, payload.open('rb') as source:
        shutil.copyfileobj(source, target, 8 * 1024 * 1024)
    with zipfile.ZipFile(installer) as archive:
        if archive.testzip():
            raise SystemExit('appended installer payload failed ZIP integrity validation')


def build_installer() -> Path:
    out = RELEASE / f'NetDeck-{VERSION}-setup.exe'
    if out.exists():
        out.unlink()
    icon = APP / 'assets' / 'netdeck.ico'
    with tempfile.TemporaryDirectory(prefix='.netdeck-installer-', dir=BUILD) as temporary:
        payload = Path(temporary) / 'NetDeck-payload.zip'
        log('creating installer ZIP overlay')
        with zipfile.ZipFile(payload, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
            for path in sorted(DIST.rglob('*')):
                if path.is_file():
                    archive.write(path, path.relative_to(DIST).as_posix())
        log('building NSIS installer stub')
        command = [str(MAKENSIS), '-V2',
                   f'-DVERSION={VERSION}',
                   f'-DOUTPUT_FILE={out}',
                   f'-DAPP_ICON={icon}',
                   str(INSTALLER_SCRIPT)]
        subprocess.run(command, check=True, cwd=str(BUILD))
        append_installer_payload(out, payload)
    if not out.exists() or out.stat().st_size < 20 * 1024 * 1024:
        raise SystemExit(f'installer was not produced correctly: {out}')
    log(f'installer: {out.name} ({out.stat().st_size / (1024 * 1024):.1f} MB)')
    return out


def make_zip(offline_html: Path, installer: Path, sbom: Path) -> tuple[Path, str]:
    archive_path = RELEASE / f'{DIST_NAME}.zip'
    if archive_path.exists():
        archive_path.unlink()
    log(f'creating {archive_path.name} (deflate)')
    with zipfile.ZipFile(archive_path, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
        for path in sorted(DIST.rglob('*')):
            if path.is_file():
                archive.write(path, Path(DIST_NAME) / path.relative_to(DIST))
    with zipfile.ZipFile(archive_path) as archive:
        bad = archive.testzip()
        if bad:
            raise SystemExit(f'zip integrity failure at {bad}')
    digest = hashlib.sha256(archive_path.read_bytes()).hexdigest()
    html_digest = hashlib.sha256(offline_html.read_bytes()).hexdigest()
    installer_digest = hashlib.sha256(installer.read_bytes()).hexdigest()
    sbom_digest = hashlib.sha256(sbom.read_bytes()).hexdigest()
    (RELEASE / 'SHA256SUMS.txt').write_text(
        f'{digest}  {archive_path.name}\n'
        f'{html_digest}  {offline_html.name}\n'
        f'{installer_digest}  {installer.name}\n'
        f'{sbom_digest}  {sbom.name}\n', encoding='utf-8'
    )
    log(f'release zip: {archive_path.stat().st_size / (1024 * 1024):.1f} MB')
    log('sha256 ' + digest)
    return archive_path, digest


def main() -> None:
    for tool in (NODE, PATCH_EXE, RESEDIT_ENTRY, ASAR_ENTRY):
        if not tool.exists():
            raise SystemExit(f'missing build tool: {tool}')
    ensure_runtime()
    copy_app()
    patch_executable()
    sign_windows_file(DIST / 'NetDeck.exe')
    offline_html = build_offline_html()
    sbom = build_sbom()
    validate()
    manifest = app_manifest(DIST / 'resources' / 'app')
    pack_asar()
    validate_asar(manifest)
    installer = build_installer()
    sign_windows_file(installer)
    make_zip(offline_html, installer, sbom)
    log('release build complete')


if __name__ == '__main__':
    main()
