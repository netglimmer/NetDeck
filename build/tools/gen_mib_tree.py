#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""从 IETF/IANA 标准 MIB 模块离线生成 NetDeck 的 MIB 树数据。

   读取随系统分发的 SMI 文本（/usr/share/snmp/mibs），把 OBJECT-TYPE /
   OBJECT IDENTIFIER / NOTIFICATION-TYPE 定义解析成数值 OID，再按 OID 层级
   组装成一棵树，输出 netdeck/desktop/real/mib-data.js。产物随包分发，界面
   不联网也能浏览标准 MIB 并用符号名（sysDescr.0）直接查询。
"""

import json
import os
import re
import sys

MIB_DIRS = [
    '/usr/share/snmp/mibs/ietf',
    '/usr/share/snmp/mibs/iana',
    '/usr/share/snmp/mibs',
]

# 优先级顺序：同一 OID 上先出现的模块胜出（新 MIB 覆盖 RFC1213 的旧口径）。
MODULES = [
    'RFC1155-SMI', 'SNMPv2-SMI', 'SNMPv2-TC', 'SNMPv2-CONF',
    'SNMPv2-MIB', 'IF-MIB', 'IANAifType-MIB', 'IANA-RTPROTO-MIB',
    'IANA-ADDRESS-FAMILY-NUMBERS-MIB', 'IP-MIB', 'IP-FORWARD-MIB',
    'TCP-MIB', 'UDP-MIB', 'SNMP-FRAMEWORK-MIB', 'INET-ADDRESS-MIB',
    'ENTITY-MIB', 'ENTITY-SENSOR-MIB', 'HOST-RESOURCES-MIB', 'BRIDGE-MIB',
    'DISMAN-PING-MIB', 'DISMAN-TRACEROUTE-MIB', 'NOTIFICATION-LOG-MIB',
    'RMON-MIB', 'RFC1213-MIB',
]

# 只用于符号解析、不进树的基文件（SMI 定义本身没有可查询对象）。
BASE_ONLY = {'RFC1155-SMI', 'SNMPv2-SMI', 'SNMPv2-TC', 'SNMPv2-CONF'}

# SMI 里作为子标识出现在引用中的常见符号（RFC1155/SNMPv2-SMI 提供）。
CLAUSE_RE = re.compile(
    r'^(OBJECT-TYPE|OBJECT IDENTIFIER|TEXTUAL-CONVENTION|OBJECT-GROUP|'
    r'NOTIFICATION-GROUP|NOTIFICATION-TYPE|MODULE-COMPLIANCE|AGENT-CONTROLS|'
    r'AUGMENTS|APPLIES)\b')
DEF_RE = re.compile(
    r'^([A-Za-z][A-Za-z0-9\-]*)\s+(OBJECT-TYPE|OBJECT IDENTIFIER|MODULE-IDENTITY|'
    r'TEXTUAL-CONVENTION|NOTIFICATION-TYPE|OBJECT-GROUP|NOTIFICATION-GROUP|MODULE-COMPLIANCE)\b')
# IANAifType-MIB 这类纯 TC 模块写成 `Name ::= TEXTUAL-CONVENTION`。
DEF_ALT_RE = re.compile(
    r'^([A-Za-z][A-Za-z0-9\-]*)\s*::=\s*(OBJECT-TYPE|OBJECT IDENTIFIER|MODULE-IDENTITY|'
    r'TEXTUAL-CONVENTION|NOTIFICATION-TYPE|OBJECT-GROUP|NOTIFICATION-GROUP|MODULE-COMPLIANCE)\b')
ASSIGN_RE = re.compile(r'::=\s*\{([^\}]*)\}')
SUBCLAUSE_RE = re.compile(r'^\s*(SYNTAX|MAX-ACCESS|ACCESS|STATUS|DEFINITION|DESCRIPTION|REFERENCE|INDEX|IMPLEMENTS|AUGMENTS|DISPLAY-HINT|CONTAINING|PATTERN|ENUMVAL)\b')

WELL_KNOWN_ARCS = {
    'iso': '1', 'org': '1.3', 'dod': '1.3.6', 'internet': '1.3.6.1',
    'mgmt': '1.3.6.1.2', 'mib': '1.3.6.1.2.1', 'mib-2': '1.3.6.1.2.1',
    'transmission': '1.3.6.1.2.1.10', 'experimental': '1.3.6.1.3',
    'private': '1.3.6.1.4', 'enterprises': '1.3.6.1.4.1',
    'snmp': '1.3.6.1.2.1.11', 'products': '1.3.6.1.4.1',
}

ARC_TOKEN = re.compile(r'^([A-Za-z][A-Za-z0-9\-]*)\s*(?:\((\d+)\))?')
NUM_TOKEN = re.compile(r'^(\d+)')


def strip_comments(text):
    out = []
    i = 0
    n = len(text)
    in_quote = False
    while i < n:
        ch = text[i]
        if in_quote:
            out.append(ch)
            if ch == '"':
                in_quote = False
            i += 1
            continue
        if ch == '"':
            in_quote = True
            out.append(ch)
            i += 1
            continue
        if ch == '-' and text[i:i + 2] == '--':
            j = text.find('\n', i)
            if j < 0:
                break
            # 保留换行，避免行结构被压扁。
            i = j
            continue
        if ch == '/' and text[i:i + 2] == '/*':
            j = text.find('*/', i)
            i = n if j < 0 else j + 2
            out.append('\n')
            continue
        out.append(ch)
        i += 1
    return ''.join(out)


def find_mib_file(name):
    for d in MIB_DIRS:
        for cand in (name, name + '.txt', name + '.my', name + '.mi'):
            p = os.path.join(d, cand)
            if os.path.isfile(p):
                return p
    return None


BARE_ID = re.compile(r'^[A-Za-z][A-Za-z0-9\-]*$')
CLAUSE_ONLY = re.compile(
    r'^(OBJECT-TYPE|OBJECT IDENTIFIER|MODULE-IDENTITY|TEXTUAL-CONVENTION|'
    r'NOTIFICATION-TYPE|OBJECT-GROUP|NOTIFICATION-GROUP|MODULE-COMPLIANCE)\b')


def split_definitions(body):
    """把模块正文按定义行切成块。

       标准 MIB 有两种写法：`name CLAUSE ...` 同行，以及 SNMP-FRAMEWORK-MIB
       那种名称独占一行、下一行才是子句关键字，两种都要识别，否则整棵子树丢失。
    """
    lines = body.split('\n')
    blocks = []
    current = None
    i = 0
    while i < len(lines):
        line = lines[i]
        stripped = line.strip()
        pair = None
        head = line
        m = DEF_RE.match(stripped) or DEF_ALT_RE.match(stripped)
        if m:
            pair = (m.group(1), m.group(2))
        elif BARE_ID.match(stripped):
            j = i + 1
            while j < len(lines) and not lines[j].strip():
                j += 1
            if j < len(lines):
                m2 = CLAUSE_ONLY.match(lines[j].strip())
                if m2:
                    pair = (stripped, m2.group(1))
                    head = stripped + ' ' + m2.group(1)
        if pair:
            if current:
                blocks.append(current)
            current = [head]
            i += 1
            continue
        if not line[:1].isspace() and (stripped.startswith('--') or stripped == 'END'):
            if current:
                blocks.append(current)
            current = None
            i += 1
            continue
        if current is not None:
            current.append(line)
        i += 1
    if current:
        blocks.append(current)
    return blocks


def clause_value(block, clause, stops):
    """取出某个子句（如 SYNTAX / DESCRIPTION）的文本值。"""
    collecting = False
    parts = []
    for line in block:
        if line.strip().startswith('::='):
            break
        m = SUBCLAUSE_RE.match(line.strip())
        key = m.group(1) if m else None
        if collecting and key and key != clause:
            break
        if collecting:
            parts.append(line.strip())
        elif key == clause:
            collecting = True
            parts.append(re.sub(r'^\s*' + clause + r'\b\s*', '', line).strip())
    text = ' '.join(p for p in parts if p)
    if clause == 'DESCRIPTION':
        text = text.strip('"')
    else:
        # 截断到下一个子句关键字之前。
        best = len(text)
        for stop in stops:
            idx = re.search(r'(^|\s)' + stop + r'(\s|$|\[)', text)
            if idx and idx.start() > 0:
                best = min(best, idx.start())
        text = text[:best].strip()
    return re.sub(r'\s+', ' ', text).strip()


def parse_enums(syntax):
    m = re.search(r'Enumeration\s*\{([^}]*)\}', syntax, re.S)
    if not m:
        m = re.search(r'INTEGER\s*\{([^}]*)\}', syntax, re.S)
    if not m:
        return None
    enums = {}
    for item in m.group(1).split(','):
        im = re.match(r'\s*([A-Za-z][A-Za-z0-9\-]*)\s*\((-?\d+)\)', item)
        if im:
            enums[im.group(2)] = im.group(1)
    return enums or None


def syntax_name(syntax):
    """SYNTAX 若是单个标识符（TC 或 Sequence），返回它。"""
    text = re.sub(r'--.*', '', syntax).strip()
    m = re.match(r'^([A-Za-z][A-Za-z0-9\-]*)\s*(\(\d+\)\s*(SIZE|TEXT)\b)?.*$', text)
    if m:
        return m.group(1)
    return None


class Reader:
    def __init__(self):
        self.symbols = dict(WELL_KNOWN_ARCS)   # name -> numeric oid
        self.kinds = {}                        # name -> 'object' | 'node' | 'notification'
        self.objects = {}                      # oid -> info dict
        self.tcs = {}                          # (module, tc) -> {syntax, enums}
        self.tc_by_name = {}                   # tc -> {syntax, enums} (首个)
        self.syms = {}                         # name -> [sub arcs] 未解析引用
        self.warnings = 0
        self.modules = []

    def load(self, module):
        path = find_mib_file(module)
        if not path:
            self.warnings += 1
            return False
        self.modules.append(module)
        raw = open(path, encoding='utf-8', errors='replace').read()
        text = strip_comments(raw)
        begin = text.find('::= BEGIN')
        end = text.rfind('\nEND')
        body = text[begin + len('::= BEGIN'):end] if begin > 0 and end > begin else text
        for block in split_definitions(body):
            self.parse_block(module, block)
        return True

    def parse_block(self, module, block):
        head = DEF_RE.match(block[0].strip()) or DEF_ALT_RE.match(block[0].strip())
        if not head:
            return
        name, clause = head.group(1), head.group(2)
        tail = '\n'.join(block)
        assign = ASSIGN_RE.search(tail + ' ')
        if clause == 'TEXTUAL-CONVENTION':
            syntax = clause_value(block, 'SYNTAX', ['STATUS', 'REFERENCE'])
            tc = {'syntax': syntax, 'enums': parse_enums(syntax)}
            self.tcs[(module, name)] = tc
            self.tc_by_name.setdefault(name, tc)
            return
        if clause in ('OBJECT-GROUP', 'NOTIFICATION-GROUP', 'MODULE-COMPLIANCE'):
            return
        if not assign:
            return
        arcs = self.reference_arcs(assign.group(1), module)
        if arcs is None:
            self.syms[name] = (module, assign.group(1))
            return
        oid = arcs[0]
        if clause == 'OBJECT-TYPE':
            syntax = clause_value(block, 'SYNTAX', ['MAX-ACCESS', 'ACCESS', 'STATUS', 'DESCRIPTION'])
            access = clause_value(block, 'MAX-ACCESS', ['STATUS', 'DESCRIPTION', 'REFERENCE']) or \
                clause_value(block, 'ACCESS', ['STATUS', 'DESCRIPTION'])
            status = clause_value(block, 'STATUS', ['DESCRIPTION', 'REFERENCE', 'DEFINITION'])
            desc = re.sub(r'\s+', ' ', clause_value(block, 'DESCRIPTION', [])).strip()
            info = {'oid': oid, 'name': name, 'kind': 'object', 'module': module,
                    'syntax': syntax, 'access': access, 'status': status,
                    'desc': desc[:220], 'enums': parse_enums(syntax)}
        elif clause == 'NOTIFICATION-TYPE':
            info = {'oid': oid, 'name': name, 'kind': 'notification', 'module': module,
                    'syntax': '', 'access': '', 'status': '',
                    'desc': re.sub(r'\s+', ' ', clause_value(block, 'DESCRIPTION', [])).strip()[:220]}
        else:
            info = {'oid': oid, 'name': name, 'kind': 'node', 'module': module,
                    'syntax': '', 'access': '', 'status': '', 'desc': ''}
        # 同名符号可能被多个模块定义；OID 冲突时保留先来者。
        if name not in self.symbols:
            self.symbols[name] = oid
        if oid not in self.objects or module in MODULES[:len(MODULES) // 2]:
            prev = self.objects.get(oid)
            if prev is None or prev['name'] != name or clause != 'OBJECT IDENTIFIER' or prev['kind'] == 'node':
                if not (prev and clause == 'OBJECT IDENTIFIER' and prev['kind'] in ('object', 'notification')):
                    self.objects[oid] = info
        # OBJECT IDENTIFIER 别名也要能被引用解析（如 iface -> 1.3.6.1.2.1.10）。
        if clause == 'OBJECT IDENTIFIER' and name not in self.symbols:
            self.symbols[name] = oid

    def reference_arcs(self, text, module):
        """解析 `{ system 1 }` 形式，返回 [完整oid, 深度…] 或 None。"""
        parts = text.strip().split()
        if not parts:
            return None
        oid = None
        for idx, token in enumerate(parts):
            if idx == 0:
                m = re.match(r'^([A-Za-z][A-Za-z0-9\-]*)(\.\.\.|[.][A-Za-z0-9.\-]*)?$', token)
                if m:
                    base = None
                    dotted = m.group(1)
                    if (module, dotted) in self.symbols:
                        base = self.symbols[(module, dotted)]
                    base = self.symbols.get(dotted)
                    if base is None:
                        return None
                    oid = base
                    if m.group(2):
                        for seg in m.group(2).lstrip('.').split('.'):
                            if not seg:
                                continue
                            sm = re.match(r'^([A-Za-z][A-Za-z0-9\-]*)$', seg)
                            if sm:
                                val = self.symbols.get(sm.group(1))
                                if val is None:
                                    return None
                                oid = oid + '.' + val
                            else:
                                nm = NUM_TOKEN.match(seg)
                                if not nm:
                                    return None
                                oid = oid + '.' + nm.group(1)
                    continue
                nm = NUM_TOKEN.match(token)
                if nm:
                    oid = nm.group(1)
                    continue
                return None
            token = token.rstrip(',')
            m = ARC_TOKEN.match(token)
            if m:
                label, num = m.group(1), m.group(2)
                if num is not None:
                    oid += '.' + num
                    continue
                if label in self.symbols:
                    sub = self.symbols[label]
                    if sub.startswith(oid + '.'):
                        continue
                    oid += '.' + sub
                    continue
                return None
            nm = NUM_TOKEN.match(token)
            if nm:
                oid += '.' + nm.group(1)
                continue
            return None
        return [oid] if oid else None

    def resolve_pending(self):
        """符号引用可能后定义，循环解析直到不再变化。"""
        for _ in range(6):
            pending = {n: v for n, v in self.syms.items() if n not in self.symbols}
            if not pending:
                return
            progressed = False
            for name, (module, text) in list(pending.items()):
                arcs = self.reference_arcs(text, module)
                if arcs is not None:
                    self.symbols[name] = arcs[0]
                    del self.syms[name]
                    progressed = True
            if not progressed:
                return

    def inherit_tc(self):
        for oid, info in self.objects.items():
            if info['kind'] != 'object' or info['enums']:
                continue
            sn = syntax_name(info.get('syntax', ''))
            if not sn:
                continue
            tc = self.tcs.get((info['module'], sn)) or self.tc_by_name.get(sn)
            if not tc:
                continue
            if tc['enums']:
                info['enums'] = tc['enums']
            if tc['syntax']:
                info['syntax'] = re.sub(r'^\s*', '', tc['syntax'])
                info['tc'] = sn


def arc_label(arc, known):
    if str(arc) in known:
        return known[str(arc)]
    return None


BASE_LABELS = {
    '1': 'iso', '1.3': 'org', '1.3.6': 'dod', '1.3.6.1': 'internet',
    '1.3.6.1.2': 'mgmt', '1.3.6.1.2.1': 'mib-2', '1.3.6.1.3': 'experimental',
    '1.3.6.1.4': 'private', '1.3.6.1.4.1': 'enterprises',
}


def build_tree(reader, root='1.3.6.1'):
    names = {}
    for name, oid in reader.symbols.items():
        if oid.startswith(root + '.') or oid == root:
            prev = names.get(oid)
            if prev is None or prev[1] == 'node':
                names[oid] = (name, 'node')
    for oid, info in reader.objects.items():
        if not oid.startswith(root + '.'):
            continue
        prev = names.get(oid)
        if prev is None or info['kind'] in ('object', 'notification'):
            names[oid] = (info['name'], info['kind'])

    # 收集所有需要出现的节点（含为连接路径而生的中间节点）。
    keep = set()
    for oid in list(reader.objects) + list(names):
        if not (oid == root or oid.startswith(root + '.')):
            continue
        cur = oid
        while cur and cur.startswith(root):
            keep.add(cur)
            if cur == root:
                break
            cur = cur.rsplit('.', 1)[0]

    kids = {}
    for oid in sorted(keep):
        if oid == root:
            continue
        parent = oid.rsplit('.', 1)[0]
        kids.setdefault(parent, []).append(oid)

    def arc_of(oid):
        return int(oid.rsplit('.', 1)[1])

    def emit(oid, parent_kind):
        info = reader.objects.get(oid) or {}
        label = names.get(oid, (None, None))[0] or BASE_LABELS.get(oid)
        node = {'a': arc_of(oid), 'n': label}
        kind = info.get('kind', 'node')
        children = sorted(kids.get(oid, []), key=arc_of)
        if kind == 'object':
            if not children:
                kind = 'column' if parent_kind == 'entry' else 'scalar'
            elif parent_kind == 'table':
                kind = 'entry'
            elif parent_kind == 'entry':
                kind = 'column'
            else:
                syntax = (info.get('syntax') or '').upper()
                kind = 'table' if 'SEQUENCE' in syntax else 'group'
        if kind != 'node':
            node['t'] = kind
        if info:
            if info.get('module'):
                node['m'] = info['module']
            if info.get('syntax'):
                node['y'] = info['syntax'][:90]
            if info.get('access'):
                node['x'] = info['access']
            if info.get('desc'):
                node['d'] = info['desc']
            if info.get('enums'):
                node['e'] = info['enums']
        if children:
            node['k'] = [emit(c, kind) for c in children]
        return node

    tree = {'o': root, 'n': 'internet'}
    top = sorted(kids.get(root, []), key=arc_of)
    tree['k'] = [emit(c, 'root') for c in top]
    return tree


def main():
    out_path = sys.argv[1] if len(sys.argv) > 1 else None
    reader = Reader()
    loaded = []
    for module in MODULES:
        if reader.load(module):
            loaded.append(module)
        else:
            print('missing module: ' + module, file=sys.stderr)
    reader.resolve_pending()
    reader.inherit_tc()
    reader.symbols.update({name: oid for name, oid in WELL_KNOWN_ARCS.items()
                           if name not in reader.symbols})
    reader.resolve_pending()
    tree = build_tree(reader)
    blob = json.dumps(tree, ensure_ascii=False, separators=(',', ':'))
    js = ('"use strict";\n\n'
          '/* 标准 MIB 树数据，由 build/tools/gen_mib_tree.py 从 IETF/IANA MIB\n'
          '   模块离线生成，请勿手工编辑。节点字段：a 子标识、n 名称、t 类型、\n'
          '   m 所属模块、y SYNTAX、x MAX-ACCESS、d 描述、e 枚举、k 子节点。 */\n\n'
          'module.exports = ' + blob + ';\n')
    if out_path:
        open(out_path, 'w', encoding='utf-8').write(js)
    stats = {
        'modules': loaded,
        'objects': sum(1 for i in reader.objects.values() if i['kind'] == 'object'),
        'nodes': len(reader.objects),
        'bytes': len(js.encode('utf-8')),
        'warnings': reader.warnings + len(reader.syms),
        'unresolved': sorted(reader.syms)[:12],
    }
    print(json.dumps(stats, ensure_ascii=False, indent=2))
    if not out_path:
        sys.exit('no output path')


if __name__ == '__main__':
    main()
