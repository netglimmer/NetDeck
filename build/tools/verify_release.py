#!/usr/bin/env python3
"""Verify a finished NetDeck release package without touching anything outside release/.

发给 Windows 实机之前，打包产物必须先在本地自证：
结构（安装器 ZIP 覆层、便携 ZIP、asar 头与条目边界、跨产物哈希、PE 版本资源、版本口径）、
内容（包内副本 == 当前工作树，且真的带着这批修复）、回归登记（新用例进了 run-all）。
Windows 侧只做严格只读验收，不承担发现打包缺陷的责任。

用法：python3 build/tools/verify_release.py [version]
默认取 netdeck/package.json 的版本号，结果写 release/netdeck-<version>-release-verification.json。
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import struct
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent.parent
APP = ROOT / 'netdeck'
BUILD = ROOT / 'build'
TOOLS = BUILD / 'tools'
RELEASE = ROOT / 'release'
STAGE = BUILD / 'stage'

RESEDIT_ENTRY = TOOLS / 'resedit' / 'node_modules' / 'resedit' / 'dist' / 'index.js'
CHECK_BRAND = TOOLS / 'check_exe_brand.js'
BRIDGE_SCRIPTS = ('system.ps1', 'capture.ps1', 'serial.ps1', 'hostinfo.ps1', 'trace.ps1')
INSPECTED = (
    'package.json', 'index.html', 'js/app.js', 'js/pages3.js', 'js/ops.js', 'styles.css',
    'desktop/real/backend.js', 'desktop/real/lan-im.js', 'desktop/real/services.js',
    'desktop/real/http-share.js',
    'desktop/real/diagnosis.js', 'desktop/real/lan/identity.js',
    'desktop/real/lan/transfer/manager.js', 'desktop/real/speedtest.js',
)

# 按版本记录“这批修复必须在交付包里读得到”的证据；'!' 前缀表示必须读不到。
# 断言一律打在 asar 内的副本上，而不是工作树——工作树对了不代表打进去对了。
RELEASE_ASSERTIONS: dict[str, list[tuple[str, str, list[str]]]] = {
    '2.9.11': [
        ('bug1 engine records a chat note when a transfer finishes', 'desktop/real/lan-im.js', [
            'recordTransferNote(card)', "id: 'transfer:' + transfer.transferId",
            'TRANSFER_NOTE_STATUS', 'replaceExisting: true',
        ]),
        ('bug1 transfer notes cover folder sends and all terminal states', 'desktop/real/lan-im.js', [
            'fileCount', 'isFolder', "this.transferManager.on('file-complete'",
        ]),
        ('bug1 renderer draws the note card with open-file / open-folder actions', 'js/pages3.js', [
            'lanim-file-note', 'lanim-open-transfer-file', 'lanim-open-transfer-directory',
        ]),
        ('bug1 transfer note CSS present', 'styles.css', [
            '.lanim-file-note {', '.lanim-file-note-meta', '.lanim-file-note-actions',
        ]),
        ('bug2 status line is online/offline only, “刚刚在线” gone from renderer', 'js/pages3.js', [
            "return online ? '在线' : '离线';", "!刚刚在线'", '!"刚刚在线"',
        ]),
        ('bug3 remark edit reaches the engine', 'js/app.js', [
            "callReal('lanim.setContactRemark'",
        ]),
        ('bug3 batch delete removes contacts by fingerprint', 'js/app.js', [
            'function deleteLanimSelectedContacts()', "callReal('lanim.removeContacts'",
        ]),
        ('bug3 engine side remark / batch APIs and fingerprint tombstones', 'desktop/real/lan-im.js', [
            'setContactRemark(ip, remark)', 'removeContacts(targets)', '_detachContact(target)',
            'deletedContactsFile',
        ]),
        ('bug3 batch entry is a header icon, not a fifth tools-bar button', 'js/pages3.js', [
            'data-action="lanim-select-mode"', 'data-action="lanim-select-exit"',
            'data-action="lanim-select-all"', '!批量管理</button>',
        ]),
        ('bug3 selection layout CSS present', 'styles.css', ['.lanim-contact.selecting']),
        ('bug3 checkbox selection has one owner (real mouse click toggles exactly once)', 'js/app.js', [
            'el.checked = picked.indexOf(key) !== -1;',
            '!if (el.checked && at === -1) picked.push(key);',
        ]),
        ('bug3 checkedness survives the click (no blanket preventDefault on form controls)', 'js/app.js', [
            'if (!nativeControl) e.preventDefault();',
            'function syncLanimCheckboxes()',
        ]),
        ('regression suite pins the real-mouse checkbox contract', '@build/tests/lanim-contacts-ui-test.js', [
            'Input.dispatchMouseEvent', '真实鼠标点勾选框只切一次', '再点一次真实鼠标取消选中',
        ]),
        ('bug4 contact identity follows the peer across address changes', 'desktop/real/lan-im.js', [
            'contact.previousIP = contact.ip;', 'previousIP',
        ]),
        ('bug4 UI shows the moved-address chip instead of a duplicate contact', 'js/pages3.js', [
            'lanim-ip-moved', '曾使用地址',
        ]),
        ('bug4 moved-address chip CSS present', 'styles.css', ['.lanim-ip-moved {']),
        ('regression suite registers the LAN contact UI test', '@build/tests/run-all.js', [
            'lanim-contacts-ui-test.js',
        ]),
        ('regression suite carries the updated contact context-menu contract', '@build/tests/lanim-notify-ui-test.js', [
            '批量删除联系人', '添加备注',
        ]),
    ],
    '2.9.12': [
        # 本批唯一产品改动：2.9.11 Windows 实机验收抓到接收端漏文件句柄（DEP0137）。
        ('receive finalize closes the directory handle even when fsync throws (Windows)',
         'desktop/real/lan/transfer/manager.js', [
             'if (parent) await parent.close().catch(() => {});',
             '} finally {',
             '2.9.11 实机验收抓到 fd 6/7',
             '!await parent.sync();\n        await parent.close();',
         ]),
        ('regression suite pins the Windows directory-fsync leak', '@build/tests/lan-v2-transfer-test.js', [
             '目录 fsync 抛错（Windows 行为）时接收照常完成，且不漏文件句柄',
             'simulated Windows fsync on directory',
             'assert.deepEqual(leaked, [], ',
         ]),
        # 上一批的四项修复必须仍然在包里（2.9.12 是同一批局域网优化的收尾版）。
        ('bug1 transfer note still recorded by the engine', 'desktop/real/lan-im.js', [
            'recordTransferNote(card)', "id: 'transfer:' + transfer.transferId", 'TRANSFER_NOTE_STATUS',
        ]),
        ('bug1 note card still rendered with open actions', 'js/pages3.js', [
            'lanim-file-note', 'lanim-open-transfer-file', 'lanim-open-transfer-directory',
        ]),
        ('bug2 status line is still online/offline only', 'js/pages3.js', [
            "return online ? '在线' : '离线';", '!刚刚在线"',
        ]),
        ('bug3 checkbox still has a single owner and keeps its checkedness', 'js/app.js', [
            'el.checked = picked.indexOf(key) !== -1;',
            'if (!nativeControl) e.preventDefault();',
            'function syncLanimCheckboxes()',
            '!if (el.checked && at === -1) picked.push(key);',
        ]),
        ('bug3 remark / batch delete APIs still reach the engine', 'desktop/real/lan-im.js', [
            'setContactRemark(ip, remark)', 'removeContacts(targets)', 'deletedContactsFile',
        ]),
        ('bug4 address move still folds into one fingerprint', 'desktop/real/lan-im.js', [
            'contact.previousIP = contact.ip;',
        ]),
        ('bug4 moved-address chip still rendered', 'js/pages3.js', ['lanim-ip-moved', '曾使用地址']),
        ('regression suite still registers the LAN contact UI test', '@build/tests/run-all.js', [
            'lanim-contacts-ui-test.js', 'lan-v2-transfer-test.js',
        ]),
    ],
    '2.9.13': [
        # 本批由服务端抓包截图引出：测速流量落在别人的公认端口上时，抓包工具按端口挑
        # dissector，于是 UDP 每包被报 “Loss or out-of-order”、序列号每包 +65536；
        # 抓包时间轴上的“启动空转”其实是两端系统时钟差。四项修复都必须在包内读得到。
        # 首发没有历史客户端，所以旧默认端口的那套提示与一键改回已经整条撤掉。
        ('item2 default speed-test port is 15201, no legacy-port constant left', 'desktop/real/speedtest.js', [
            'const DEFAULT_PORT = 15201;',
            '!const LEGACY_DEFAULT_PORT',
            'if (!Number.isFinite(n) || n <= 0) return DEFAULT_PORT;',
        ]),
        ('item2 cleared port field falls back to the default instead of port 1', 'desktop/real/speedtest.js', [
            'if (input.port !== undefined && input.port !== null) next.port = resolvePort(input.port);',
        ]),
        ('item2 port-in-use error names the default port without leaning on any third-party tool', 'desktop/real/speedtest.js', [
            '请另选端口，或清空端口使用默认',
            '!iperf',
            '!LEGACY_DEFAULT_PORT',
        ]),
        ('item2 renderer carries the single 15201 default and no legacy-port branch', 'js/pages3.js', [
            'const SPEEDTEST_DEFAULT_PORT = 15201;',
            '!SPEEDTEST_LEGACY_DEFAULT_PORT',
            '!speedtest-default-port',
            '!iperf',
            '!|| 5201',
        ]),
        ('item2 renderer drops the incompatibility claim from the summary footer', 'js/pages3.js', [
            '两端都需运行 NetDeck；默认端口 ',
            'TCP 与 UDP 同端口分别监听',
            '!不兼容、无法互通',
            '!iperf',
        ]),
        ('item1 clock offset is estimated from tick wall stamps', 'desktop/real/speedtest.js', [
            'class ClockOffsetMeter {',
            'function rttWithClock(rttMeter, clockMeter)',
            'if (this.samples.length > 240) this.samples.shift();',
        ]),
        ('item1 exported report explains 两端系统时钟差, no fake dead time', 'desktop/real/speedtest.js', [
            '> 两端系统时钟差约 ',
            '抓包里 sentAt 与本机时间轴的平移量就是它',
        ]),
        ('item1 summary card shows 两端时钟差 with the RFC 3550 caveat', 'js/pages3.js', [
            "'两端时钟差'",
            'RFC 3550 取相邻间隔之差',
        ]),
        ('item4 engine surfaces MTU/MSS instead of leaving dashes', 'desktop/real/speedtest.js', [
            'function normalizeLinkHint(value)',
            'Math.max(0, mtuFixed - (family === 6 ? 60 : 40))',
            "Math.max(0, mtuFixed - (family === 6 ? 48 : 28))",
        ]),
        ('item4 link line reaches both the UI summary and the exported report', 'desktop/real/speedtest.js', [
            '- 本机链路：出接口 ',
            '已超出本机出接口 MTU ',
            '默认端口 ',
        ]),
        ('item4 config modal + summary carry the link context', 'js/pages3.js', [
            'function speedtestLinkHint(state)',
            "'本机链路 · MTU'",
            "'UDP 分片风险'",
            '，TCP 与 UDP 同端口分别监听；清空则回到默认，两端填同一个端口。',
        ]),
        ('item3 NDST1 Wireshark dissector ships in the source tree', '@build/tools/wireshark/ndst1.lua', [
            'Proto("ndst1", "NetDeck NDST1 Speed Test")',
            'local UDP_HEADER = 22',
            'register_heuristic("udp"',
            'tcp_table:add(5201, ndst1)',
        ]),
        ('item3 wire test reconciles engine bytes with the dissector', '@build/tests/speedtest-ndst1-wire-test.js', [
            'wireshark-ndst1-stub.lua',
            'packet.writeDoubleBE(job.udpStampWall, 14)',
            'assert.strictEqual(STAMP_CHUNKS, 64)',
        ]),
        ('item3 dissector is exercised through a Wireshark-API stub', '@build/tests/wireshark-ndst1-stub.lua', [
            'function Proto(', 'DissectorTable', 'register_heuristic',
        ]),
        ('regression suite registers the NDST1 wire test', '@build/tests/run-all.js', [
            'speedtest-ndst1-wire-test.js',
        ]),
        ('suite pins the port defaults, link passthrough and clock offset', '@build/tests/speedtest-test.js', [
            "assert.strictEqual(legacyCfg.getConfig().port, 28501",
            "assert.strictEqual(DEFAULT_PORT, 15201",
            'assert.strictEqual(linkSrv.serverLink.mss, 1360',
            '两端系统时钟差约',
        ]),
        ('UI suite pins the link hint, clock row and the plain default-port hint', '@build/tests/speedtest-ui-test.js', [
            "placeholder === '15201'",
            'noLegacyBanner',
            'UDP 分片风险',
            '!NetDeckSpeedtestDefaultPort',
            '!SPEEDTEST_LEGACY_DEFAULT_PORT',
        ]),
    ],
    '2.9.14': [
        # 深色模式下拉框发白：控件与 option 的半透明玻璃底会让 Chromium 退回系统
        # field / menu-field 色，展开就是一块白板配浅色文字。两套主题都要实色，
        # 桌面样式与共享页样式（内联在 http-share.js 里）两个现场都得在包内读得到。
        # 实色规则必须自带 :focus 那一组——.select:focus (0,2,0) 压过 select.select
        # (0,1,1)，而下拉框恰恰是在被点开的那一刻发白（Windows 实机第一轮量到的就是它）。
        ('dropdown control and option list are pinned to an opaque field colour', 'styles.css', [
            '--field-solid: #1b232c;',
            '--field-solid: #ffffff;',
            'select, select.input, select.select,',
            'select:focus, select.input:focus, select.select:focus { background-color: var(--field-solid); }',
            'select option, select optgroup { background: var(--field-solid); color: var(--text); }',
            'background: color-mix(in srgb, var(--accent) 26%, var(--field-solid));',
            '!select option, select optgroup { background: var(--panel-soft)',
        ]),
        ('share page stylesheet carries the same opaque dropdown fix', 'desktop/real/http-share.js', [
            '--field-solid:#ffffff;',
            '--field-solid:#16212b;',
            'select{background-color:var(--field-solid)}',
            'select option,select optgroup{background:var(--field-solid);color:var(--fg)}',
            'select option:checked{background:var(--field-solid);',
        ]),
        ('CSS gate holds both sites so the glass background cannot come back', '@build/tests/css-cost-test.js', [
            '下拉控件与选项列表使用实色底（深色模式不再发白）',
            '共享页样式同样给下拉框实色底',
            "'select:focus', 'select.input:focus', 'select.select:focus'",
            r'/--field-solid:\s*(#[0-9a-f]{3,8})/gi',
            r'--field-solid:\s*([^;]+);',
        ]),
        ('regression suite still registers the CSS gate', '@build/tests/run-all.js', [
            'css-cost-test.js',
        ]),
    ],
    '2.9.15': [
        # 服务页每个配置框都是 data-role="svc-field"，旧 captureFocus 只记 role，
        # preserveFocus 重绘后焦点必塌到第一个（共享目录）——用户表现为「点监听端口就跳走，端口改不了」。
        # 交付包里必须读得到多属性身份 + 同身份列号 + 裸控件的字段序号兜底。
        ('focus identity records every attribute that distinguishes a field', 'js/app.js', [
            "const FOCUS_ATTR_KEYS = ['data-role', 'data-field', 'data-id', 'data-index', 'data-ufield',",
            "const FOCUS_FIELDS = 'input:not([type=hidden]), select, textarea';",
            'info.ordinal = Array.prototype.indexOf.call(view.querySelectorAll(FOCUS_FIELDS), el);',
            'el = twins.length === 1 ? twins[0] : twins[info.rank] || null;',
            'if (!el || !view.contains(el) || el === document.activeElement) return;',
            "!if (info.role) el = view.querySelector('[data-role=\"'",
        ]),
        ('service config modal restores by column rank too', 'js/app.js', [
            'rank: twins.length > 1 ? Array.prototype.indexOf.call(twins, el) : 0,',
            'const next = twins.length === 1 ? twins[0] : twins[keep.rank] || null;',
            'restoreModalField(host, keep);',
        ]),
        ('regression suite registers the focus identity sweep', '@build/tests/run-all.js', [
            'focus-identity-ui-test.js',
        ]),
        ('focus sweep covers pages, services, modal and the real pointer gesture',
         '@build/tests/focus-identity-ui-test.js', [
            '22 个页面的输入框/下拉框重绘后焦点不跳走',
            '17 个服务的配置区与配置弹窗焦点不跳走',
            '鼠标点按「监听端口」后焦点仍留在端口框',
            '页面侧扫到的控件够多（>=80）',
            '弹窗侧扫到的控件够多（>=60 且覆盖 >=10 个服务）',
            '下拉框/勾选框 change 触发的整页重绘也不抢焦点',
            'change 路径扫到足够多的下拉框（>=5）',
        ]),
        # 同一轮里把只 render() 的字段 change 处理器也改成保焦点，否则切网卡/协议筛选时光标照丢。
        # settings-adapter 与 svc-* 刻意不在此列：它们要落盘或重启监听，不能为了焦点去动状态。
        ('field change handlers preserve focus', 'js/app.js', [
            "case 'route-family': state.routeFamily = el.value; state.listPage.routes = 1; render({ preserveFocus: true }); break;",
            "case 'port-proto': state.portProto = el.value; state.probePage.ports = 1; render({ preserveFocus: true }); break;",
            "case 'traffic-adapter': state.trafficAdapter = el.value; render({ preserveFocus: true }); break;",
            "case 'capture-iface': state.captureIface = el.value; render({ preserveFocus: true }); break;",
            "} else { render({ preserveFocus: true }); toast('默认网卡已设置'",
        ]),
    ],
}


def node_binary() -> Path:
    env = os.environ.get('NETDECK_NODE')
    if env:
        return Path(env)
    local = TOOLS / 'node-v24.22.1-linux-x64' / 'bin' / 'node'
    if local.exists():
        return local
    from shutil import which
    return Path(which('node') or 'node')


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


class Reporter:
    def __init__(self) -> None:
        self.checks: list[dict] = []

    def check(self, name: str, ok: object, detail: object = '') -> bool:
        value = bool(ok)
        self.checks.append({'name': name, 'ok': value, 'detail': detail})
        print(('PASS ' if value else 'FAIL ') + name +
              (' -> ' + json.dumps(detail, ensure_ascii=False) if detail != '' and detail is not None else ''))
        return value


def parse_asar(rep: Reporter, blob: bytes, label: str) -> tuple[dict[str, tuple[int, int]], int]:
    """返回 (文件表 名称→(偏移, 大小), 数据区起始偏移)；失败返回 ({}, -1)。"""
    if len(blob) < 16:
        rep.check(f'{label} ASAR header prefix valid', False, len(blob))
        return {}, -1
    first, _second, declared, aligned = struct.unpack_from('<4I', blob, 0)
    rep.check(f'{label} ASAR header prefix valid', first == 4, {'first': first, 'declared': declared, 'aligned': aligned})
    start = blob.find(b'{', 4, 64)
    if start < 0:
        rep.check(f'{label} ASAR JSON payload fully parsed', False, 'no JSON header')
        return {}, -1
    try:
        header, consumed = json.JSONDecoder().raw_decode(blob[start:].decode('utf-8', 'replace'))
    except ValueError as error:
        rep.check(f'{label} ASAR JSON payload fully parsed', False, str(error))
        return {}, -1
    rep.check(f'{label} ASAR JSON payload size matches header',
              declared == consumed or abs(declared - consumed) < 8, {'declared': declared, 'parsed': consumed, 'aligned': aligned})
    rep.check(f'{label} ASAR JSON payload fully parsed', True, f'{consumed}/{aligned}')

    files: dict[str, tuple[int, int]] = {}

    def walk(node: dict, base: str) -> None:
        for name, meta in (node.get('files') or {}).items():
            rel = f'{base}/{name}' if base else name
            if 'files' in meta:
                walk(meta, rel)
            elif meta.get('offset') is not None:
                files[rel] = (int(meta['offset']), int(meta['size']))

    walk(header, '')
    data_start = -1
    anchor = files.get('index.html')
    local = APP / 'index.html'
    if anchor and local.is_file():
        probe = local.read_bytes()[:48]
        hit = blob.find(probe)
        if hit >= 0:
            data_start = hit - anchor[0]
    rep.check(f'{label} ASAR data region located', data_start >= 0, data_start)
    outside = [rel for rel, (offset, size) in files.items() if data_start >= 0 and offset + size > len(blob) - data_start]
    rep.check(f'{label} ASAR entry bounds valid (archive-wide)', not outside,
              {'entries': len(files), 'dataStart': data_start, 'outOfRange': outside[:3]})
    return files, data_start


def extract(blob: bytes, data_start: int, entry: tuple[int, int]) -> bytes:
    offset, size = entry
    return blob[data_start + offset:data_start + offset + size]


def main() -> int:
    version = sys.argv[1] if len(sys.argv) > 1 else json.loads((APP / 'package.json').read_text(encoding='utf-8'))['version']
    rep = Reporter()
    setup = RELEASE / f'NetDeck-{version}-setup.exe'
    portable = RELEASE / f'NetDeck-{version}-win-x64.zip'
    offline = RELEASE / f'NetDeck-{version}-offline.html'
    sbom = RELEASE / f'NetDeck-{version}-sbom.cdx.json'
    sums = RELEASE / 'SHA256SUMS.txt'
    stage_dir = STAGE / f'NetDeck-{version}-win-x64'

    for path in (setup, portable, offline, sbom, sums):
        rep.check(f'release file exists: {path.name}', path.is_file(), path.stat().st_size if path.is_file() else 0)
    if not (setup.is_file() and portable.is_file()):
        return finish(rep, version)

    expected = {}
    for line in sums.read_text(encoding='utf-8').splitlines() if sums.is_file() else []:
        parts = line.split()
        if len(parts) == 2:
            expected[parts[1]] = parts[0].lower()
    for name, digest in expected.items():
        target = RELEASE / name
        rep.check(f'SHA256SUMS matches: {name}', target.is_file() and sha(target.read_bytes()) == digest, digest)

    # ---------- 安装器：NSIS 外壳 + 追加的 ZIP 覆层 ----------
    with zipfile.ZipFile(setup) as overlay:
        rep.check('setup has ZIP overlay', bool(overlay.namelist()), len(overlay.namelist()))
        rep.check('setup ZIP overlay CRC valid', overlay.testzip() is None, overlay.testzip() or '')
        names = set(overlay.namelist())
        for needed in ('NetDeck.exe', 'resources/app.asar', 'resources/app.asar.unpacked/desktop/ps/system.ps1'):
            rep.check(f'setup overlay contains {needed}', needed in names, '')
        setup_asar_bytes = overlay.read('resources/app.asar') if 'resources/app.asar' in names else b''
        setup_exe_bytes = overlay.read('NetDeck.exe') if 'NetDeck.exe' in names else b''
        for ps1 in BRIDGE_SCRIPTS:
            member = f'resources/app.asar.unpacked/desktop/ps/{ps1}'
            rep.check(f'unpacked bridge BOM: {ps1}', member in names and overlay.read(member).startswith(b'\xef\xbb\xbf'),
                      'missing' if member not in names else '')

    # ---------- 便携包 ----------
    with zipfile.ZipFile(portable) as archive:
        root_prefix = f'NetDeck-{version}-win-x64/'
        rep.check('portable ZIP CRC valid', archive.testzip() is None, archive.testzip() or '')
        roots = {name.split('/')[0] for name in archive.namelist() if name}
        rep.check('portable ZIP uses single versioned root', roots == {root_prefix.rstrip('/')}, len(roots))
        listing = set(archive.namelist())
        for ps1 in BRIDGE_SCRIPTS:
            member = root_prefix + f'resources/app.asar.unpacked/desktop/ps/{ps1}'
            rep.check(f'portable bridge BOM: {ps1}', member in listing and archive.read(member).startswith(b'\xef\xbb\xbf'), '')
        portable_asar = archive.read(root_prefix + 'resources/app.asar') if root_prefix + 'resources/app.asar' in listing else b''
        portable_exe = archive.read(root_prefix + 'NetDeck.exe') if root_prefix + 'NetDeck.exe' in listing else b''
    rep.check('portable ASAR equals setup ASAR', portable_asar and sha(portable_asar) == sha(setup_asar_bytes), sha(setup_asar_bytes))
    rep.check('portable app EXE equals setup app EXE', portable_exe and sha(portable_exe) == sha(setup_exe_bytes), sha(setup_exe_bytes))
    stage_asar = stage_dir / 'resources' / 'app.asar'
    stage_exe = stage_dir / 'NetDeck.exe'
    if stage_asar.is_file() and stage_exe.is_file():
        rep.check('setup ASAR equals build stage', sha(setup_asar_bytes) == sha(stage_asar.read_bytes()), '')
        rep.check('setup app EXE equals build stage', sha(setup_exe_bytes) == sha(stage_exe.read_bytes()), '')

    # ---------- PE 版本资源 ----------
    env = dict(os.environ)
    env['RESEDIT_MODULE'] = str(RESEDIT_ENTRY)
    brand_target = stage_exe if stage_exe.is_file() else None
    with tempfile.TemporaryDirectory(prefix='netdeck-verify-') as temp:
        setup_copy = Path(temp) / 'setup.exe'
        setup_copy.write_bytes(setup.read_bytes())
        for label, exe in (('setup', setup_copy), ('app', brand_target)):
            if not exe:
                rep.check(f'{label} EXE available for brand check', False, 'missing stage executable')
                continue
            out = subprocess.run([str(node_binary()), str(CHECK_BRAND), str(exe)], capture_output=True, text=True, env=env)
            brand = json.loads(out.stdout or '{}')
            if label == 'setup':
                rep.check('setup EXE ProductName is NetDeck', brand.get('ProductName') == 'NetDeck', brand.get('ProductName'))
                rep.check('setup EXE description is installer', '安装' in (brand.get('FileDescription') or ''), brand.get('FileDescription'))
            else:
                rep.check('app EXE ProductName is NetDeck', brand.get('ProductName') == 'NetDeck', brand.get('ProductName'))
                rep.check('app EXE OriginalFilename is NetDeck.exe', brand.get('OriginalFilename') == 'NetDeck.exe', brand.get('OriginalFilename'))
            raw = exe.read_bytes()
            rep.check(f'{label} EXE numeric version metadata is {version}.0', (version + '.0').encode('utf-16-le') in raw, '')
        stale = previous_version(version)
        if stale and brand_target:
            rep.check(f'app EXE carries no stale version resource ({stale})',
                      (stale + '.0').encode('utf-16-le') not in brand_target.read_bytes(), stale)

    # ---------- 包内源码 == 工作树 ----------
    files, data_start = parse_asar(rep, setup_asar_bytes, 'setup')
    if data_start < 0:
        return finish(rep, version)
    bundled: dict[str, bytes] = {}
    for rel in INSPECTED:
        entry = files.get(rel)
        rep.check(f'ASAR entry is regular file: {rel}', entry is not None, '')
        if not entry:
            continue
        blob = extract(setup_asar_bytes, data_start, entry)
        rep.check(f'ASAR entry bounds valid: {rel}', len(blob) == entry[1],
                  f'{entry[0]}:{entry[0] + entry[1]}/{len(setup_asar_bytes)}')
        bundled[rel] = blob
        local = APP / rel
        rep.check(f'bundled current source: {rel}', local.is_file() and sha(blob) == sha(local.read_bytes()), rel)

    # ---------- 本轮交付内容 ----------
    for name, rel, needles in RELEASE_ASSERTIONS.get(version, []):
        if rel.startswith('@'):
            text = (ROOT / rel.lstrip('@')).read_text(encoding='utf-8')
        else:
            text = (bundled.get(rel) or b'').decode('utf-8', 'replace')
        if not text:
            rep.check(name, False, f'{rel} unreadable in package')
            continue
        missing = [needle for needle in needles
                   if (needle.startswith('!') and needle[1:] in text) or (not needle.startswith('!') and needle not in text)]
        rep.check(name, not missing, missing[:3])
    if version not in RELEASE_ASSERTIONS:
        rep.check(f'release assertions table covers {version}', False, 'add the batch assertions before verifying')

    # ---------- 版本口径 ----------
    pkg = bundled.get('package.json')
    try:
        rep.check(f'bundled package version is {version}', json.loads(pkg)['version'] == version, json.loads(pkg)['version'])
    except (TypeError, ValueError, KeyError) as error:
        rep.check(f'bundled package version is {version}', False, str(error))
    lock = json.loads((APP / 'package-lock.json').read_text(encoding='utf-8'))
    rep.check('lock root and packages[""] agree with package.json',
              lock.get('version') == version and lock.get('packages', {}).get('', {}).get('version') == version, '')
    bundled_lock = files.get('package-lock.json')
    if bundled_lock:
        rep.check(f'bundled lock root version is {version}',
                  json.loads(extract(setup_asar_bytes, data_start, bundled_lock)).get('packages', {}).get('', {}).get('version') == version, '')
    try:
        bom = json.loads(sbom.read_text(encoding='utf-8'))
        rep.check(f'SBOM product version is {version}', bom['metadata']['component']['version'] == version, '')
        rep.check('SBOM is valid CycloneDX 1.5', bom.get('bomFormat') == 'CycloneDX' and bom.get('specVersion') == '1.5'
                  and isinstance(bom.get('components'), list), len(bom.get('components') or []))
    except (ValueError, KeyError) as error:
        rep.check('SBOM is valid CycloneDX 1.5', False, str(error))
    if offline.is_file():
        text = offline.read_text(encoding='utf-8', errors='replace')
        rep.check('offline HTML contains product and version', 'NetDeck' in text and version in text, len(text))
    nsi = (BUILD / 'installer.nsi').read_text(encoding='utf-8')
    rep.check(f'installer default version is {version}', f'!define VERSION "{version}"' in nsi, '')
    rep.check(f'installer default output is {version} setup', f'NetDeck-{version}-setup.exe' in nsi, '')
    return finish(rep, version)


def previous_version(version: str) -> str:
    seen = sorted({match.group(1) for path in RELEASE.glob('NetDeck-*-setup.exe')
                   if (match := re.fullmatch(r'NetDeck-(\d+\.\d+\.\d+)-setup\.exe', path.name))},
                  key=lambda item: [int(part) for part in item.split('.')])
    seen = [item for item in seen if item != version]
    return seen[-1] if seen else ''


def finish(rep: Reporter, version: str) -> int:
    failed = [check for check in rep.checks if not check['ok']]
    out = RELEASE / f'netdeck-{version}-release-verification.json'
    out.write_text(json.dumps({'version': version, 'checks': rep.checks, 'failed': len(failed)},
                              ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    print(f'\nRELEASE_VERIFY version={version} checks={len(rep.checks)} failed={len(failed)} -> {out.name}')
    for check in failed:
        print('FAILED ' + check['name'] + ' -> ' + json.dumps(check['detail'], ensure_ascii=False)[:200])
    return 1 if failed else 0


if __name__ == '__main__':
    sys.exit(main())
