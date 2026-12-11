'use strict';

/* HTTP 文件共享（调试服务 WEB）回归测试：地址过滤解析、路径收敛、ZIP 结构，
   以及通过 ServiceManager 起真实监听后逐条验证认证、权限、回收目录与统计。
   只用 Node 内置模块，任何平台都能跑（不依赖 Windows API）。 */

const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { Store } = require('../../netdeck/desktop/real/store');
const { ServiceManager } = require('../../netdeck/desktop/real/services');
const { Backend } = require('../../netdeck/desktop/real/backend');
const {
  parseAclRules, aclHit, buildZip, crc32, resolveTarget, containsSymlink,
  normalizeShareLogo, shareLogoUri, createHttpShare
} = require('../../netdeck/desktop/real/http-share');

const results = [];
function ok(name) { results.push('PASS ' + name); console.error('· ' + name); }
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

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

/* 走真实 HTTP 客户端，顺带验证 URL 编码与响应头都能被浏览器接受。
   agent:false：Node 默认会复用长连接，服务重启后连接被服务端收掉，
   池里的死 socket 会让下一条请求报 socket hang up，与共享逻辑无关。 */
function req(port, method, urlPath, options) {
  const opt = options || {};
  return new Promise((resolve, reject) => {
    const call = http.request({
      host: '127.0.0.1', port, method, path: encodeURI(urlPath), agent: false,
      headers: opt.headers || {}, timeout: 8000
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const body = Buffer.concat(chunks);
        resolve({ status: res.statusCode, headers: res.headers, body, text: body.toString('utf8') });
      });
    });
    call.on('error', err => reject(new Error(method + ' ' + urlPath + ' 失败：' + err.message)));
    call.on('timeout', () => call.destroy(new Error('请求超时')));
    if (opt.body != null) call.write(opt.body);
    call.end();
  });
}
const basic = (name, password) => ({
  Authorization: 'Basic ' + Buffer.from(name + ':' + password).toString('base64')
});
function cookieOf(res) {
  const raw = res.headers['set-cookie'];
  return (Array.isArray(raw) ? raw : raw ? [raw] : []).map(item => item.split(';')[0]).join('; ');
}
function setCookieText(res) {
  const raw = res.headers['set-cookie'];
  return (Array.isArray(raw) ? raw : raw ? [raw] : []).join('; ');
}
/* buildZip 的逆向读取：只看本地文件头，够验证条目、CRC 与压缩数据可还原。 */
function readZip(buf) {
  const out = [];
  for (let i = 0; i + 30 <= buf.length; i++) {
    if (buf.readUInt32LE(i) !== 0x04034b50) continue;
    const method = buf.readUInt16LE(i + 8);
    const crc = buf.readUInt32LE(i + 14);
    const packed = buf.readUInt32LE(i + 18);
    const nameLen = buf.readUInt16LE(i + 26);
    const extraLen = buf.readUInt16LE(i + 28);
    const start = i + 30 + nameLen + extraLen;
    const raw = buf.subarray(start, start + packed);
    out.push({
      name: buf.subarray(i + 30, i + 30 + nameLen).toString('utf8'),
      utf8: (buf.readUInt16LE(i + 6) & 0x0800) !== 0,
      crc,
      data: method === 8 ? zlib.inflateRawSync(raw) : raw
    });
    i = start + packed - 1;
  }
  return out;
}

/* ------------------------------------------------------------------ 纯逻辑 */

function aclTests() {
  const parsed = parseAclRules([
    '# 注释行应被忽略',
    '192.168.1.0/24',
    '10.3.1.7',
    'fe80::1/64',
    'not-an-ip',
    '192.168.1.0/33',
    'fe80::/129',
    '172.16.0.0/12; 172.20.0.1'
  ].join('\n'));
  assert.strictEqual(parsed.rules.length, 5, '应解析出 5 条可用规则');
  assert.deepStrictEqual(parsed.invalid, ['not-an-ip', '192.168.1.0/33', 'fe80::/129'], '非法条目要原样列出且不成规则');
  assert.strictEqual(parsed.rules[0].family, 4);
  assert.strictEqual(parsed.rules[2].family, 6, 'IPv6 规则的族应为 6');

  assert.strictEqual(aclHit(parsed.rules, '192.168.1.66'), true, 'CIDR 内地址应命中');
  assert.strictEqual(aclHit(parsed.rules, '192.168.2.66'), false, 'CIDR 外地址不应命中');
  assert.strictEqual(aclHit(parsed.rules, '10.3.1.7'), true, '单地址等同 /32');
  assert.strictEqual(aclHit(parsed.rules, '[fe80::25]'), true, '带方括号的 v6 对端要能比对');
  assert.strictEqual(aclHit(parsed.rules, 'fe80::25%eth0'), true, '带 zone 的对端要能剥离');
  assert.strictEqual(aclHit(parsed.rules, '::ffff:10.3.1.7'), true, 'v4 映射写法不能绕过 v4 规则');
  assert.strictEqual(aclHit(parseAclRules('fe80::/10').rules, 'fd00::1'), false, '前缀之外不应命中');
  assert.strictEqual(aclHit([], '127.0.0.1'), false, '空规则集不命中任何地址');
  ok('地址过滤：注释、分隔符、非法条目与 v4/v6 命中');
}

function pathTests() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nd-share-root-'));
  const inner = path.join(root, '子目录');
  fs.mkdirSync(inner, { recursive: true });
  fs.writeFileSync(path.join(inner, 'a.txt'), 'hello world');

  assert.strictEqual(resolveTarget(root, '/子目录/a.txt').full, path.join(inner, 'a.txt'));
  assert.strictEqual(resolveTarget(root, '/').rel, '/', '根目录相对路径应为 /');
  assert.strictEqual(resolveTarget(root, '/../etc/passwd').full, path.join(root, 'etc', 'passwd'), '.. 应被收敛成根目录内的路径');
  assert.ok(resolveTarget(root, '/../etc/passwd').full.startsWith(root + path.sep), '收敛后的路径必须仍在共享目录内');
  assert.strictEqual(resolveTarget(root, '/a/../../b').full, path.join(root, 'b'), '多余的 .. 应被收敛在根内');
  assert.throws(() => resolveTarget(root, '/a\0b'), /非法字符/, 'NUL 必须直接拒绝');
  assert.strictEqual(resolveTarget(inner, '../outside').full, path.join(inner, 'outside'), '路径一律以共享根为锚点，无法写到根外');

  assert.strictEqual(containsSymlink(root, path.join(inner, 'a.txt')), false, '目录内的正常路径不算软链接');
  assert.strictEqual(containsSymlink(root, path.join(root, '..', 'elsewhere')), true, '目录外的路径要拦截');
  const link = path.join(root, 'escape');
  try {
    fs.symlinkSync(os.tmpdir(), link, 'dir');
    assert.strictEqual(containsSymlink(root, link), true, '指向外部的软链接必须识别出来');
  } catch {
    results.push('SKIP 软链接目录（当前平台无创建权限）');
  }
  fs.rmSync(root, { recursive: true, force: true });
  ok('路径收敛：.. 跳出、NUL、绝对路径与软链接判定');
}

function zipTests() {
  assert.strictEqual(crc32(Buffer.from('123456789')), 0xCBF43926, 'CRC32 标准校验值必须正确');
  const text = Buffer.from('共享目录打包内容 '.repeat(80), 'utf8');
  const tiny = Buffer.from('x');
  const entries = readZip(buildZip([
    { name: '读我.txt', data: text, mtime: new Date(2026, 0, 2, 3, 4, 5) },
    { name: 'sub/keep.txt', data: tiny, mtime: new Date() }
  ]));
  assert.strictEqual(entries.length, 2, '条目数应与传入一致');
  assert.strictEqual(entries[0].name, '读我.txt', '中文条目名要以 UTF-8 写入');
  assert.strictEqual(entries[0].utf8, true, '必须置起 UTF-8 文件名标志位');
  assert.strictEqual(entries[0].data.equals(text), true, '压缩条目要能原样还原');
  assert.strictEqual(entries[1].data.equals(tiny), true, '压完更大的条目要退回 stored 并可还原');
  assert.strictEqual(entries[0].crc, crc32(text));
  assert.strictEqual(entries[1].crc, crc32(tiny));
  ok('ZIP：条目、CRC、UTF-8 文件名与数据可还原');
}

/* ---------------------------------------------------------------- 集成链路 */

async function integrationTests() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nd-share-'));
  const store = new Store(dir);
  const services = new ServiceManager({ dataDir: dir, store });
  const root = path.join(dir, 'shared');
  fs.mkdirSync(path.join(root, '资料 库'), { recursive: true });
  fs.writeFileSync(path.join(root, '说明.html'), '<script>alert(1)</script>');
  fs.writeFileSync(path.join(root, 'index.html'), 'HOME-PAGE-MARKER');
  fs.writeFileSync(path.join(root, '资料 库', 'note.txt'), 'hello world');
  const noteStamp = new Date(2024, 2, 5, 7, 8, 9);
  fs.utimesSync(path.join(root, '资料 库', 'note.txt'), noteStamp, noteStamp);
  fs.writeFileSync(path.join(root, '资料 库', 'big.txt'), 'A'.repeat(4000));
  const port = await freePort();
  const pass = () => services.getPublic().find(s => s.id === 'web');
  const restart = async () => { await services.stop('web'); await services.start('web'); };

  const defaults = services.getConfig('web');
  assert.strictEqual(defaults.allowGuest, true, '默认允许访客访问');
  assert.deepStrictEqual(defaults.guestRights, { get: true, put: false, del: false }, '访客默认只能读取');
  assert.strictEqual(defaults.allowWrite, true);
  assert.strictEqual(defaults.allowDelete, false, '删除默认关闭');
  assert.strictEqual(defaults.sessionMinutes, 30, '默认会话时长 30 分钟');
  assert.strictEqual(defaults.deleteMode, 'trash', '默认移入回收目录');
  assert.strictEqual(defaults.dirDownload, 'all');
  assert.strictEqual(defaults.tls, false, '未填证书不应假装启用 HTTPS');
  ok('WEB 文件共享安全默认：访客只读、删除关闭');

  /* 既没账号又不让访客进 = 谁都进不来，这种配置直接拒绝启动而不是空跑监听。 */
  services.setConfig('web', { root, port, bind: '127.0.0.1', allowGuest: false, users: [] });
  await assert.rejects(() => services.start('web'), /账号|访客/, '无账号且关闭访客时不得启动');
  services.clearLogs('web');

  const saved = services.setConfig('web', {
    title: '回归共享台', notice: '第一行\n第二行', allowGuest: true, allowDelete: true,
    guestRights: { get: true, put: false, del: false },
    users: [{ name: 'share', password: 'pass-123456', rights: { get: true, put: true, del: true } }]
  });
  assert.strictEqual(saved.tls, false);
  const pub = services.publicConfig('web', saved);
  assert.strictEqual(pub.users[0].password, '', '公开配置不得包含明文口令');
  assert.strictEqual(pub.users[0].hasPassword, true, '界面需要知道该账号已有口令');
  assert.ok(/•/.test(pub.users[0].masked), '回显应为掩码字符');
  assert.strictEqual(JSON.stringify(pub).indexOf('pass-123456'), -1, '整份公开配置里都不能出现口令明文');
  assert.throws(() => services.setConfig('web', { filterRules: 'not-an-ip' }), /无法识别/, '非法过滤规则要在保存时就拒绝');
  assert.throws(() => services.setConfig('web', { certFile: '/tmp/a.pem', keyFile: '' }), /同时填写/, '证书只填一半要拒绝保存');
  assert.strictEqual(services.getConfig('web').filterMode, 'off', '被拒绝的保存不得留下半个配置');
  assert.strictEqual(services.getConfig('web').listing, true, '目录浏览默认开启，选了文件夹就直接渲染列表');
  ok('配置写入：口令脱敏与非法配置拒绝');

  await services.start('web');
  assert.strictEqual(pass().status, 'running');
  assert.strictEqual(String(pass().port), String(port), '监听端口应为配置端口');

  const listing = await req(port, 'GET', '/');
  assert.strictEqual(listing.status, 200, '访客应能浏览目录');
  assert.ok(/回归共享台/.test(listing.text), '页面标题应来自配置');
  assert.ok(/第二行/.test(listing.text), '公告栏内容应展示且保留换行分段');
  assert.ok(listing.text.indexOf(encodeURIComponent('资料 库')) >= 0, '目录链接要对中文与空格做 URL 编码');
  assert.ok((listing.headers['content-security-policy'] || '').indexOf("script-src 'self'") >= 0, '共享页必须带 CSP');
  assert.ok(/<img class="mark" src="data:image\/svg\+xml;base64,[A-Za-z0-9+/=]+"/.test(listing.text), '页头默认图标应为内联软件图标');
  assert.ok(/<link rel="icon" href="data:image\/svg\+xml;base64,/.test(listing.text), 'favicon 应跟随页面图标');
  assert.ok(listing.text.indexOf('<span class="mark"') < 0, '旧字母 N 角标应已移除');
  assert.strictEqual(listing.text.indexOf('局域网文件共享'), -1, '品牌副标题文案应已移除');
  assert.strictEqual(listing.text.indexOf('class="sub"'), -1, '副标题节点应已移除');
  assert.ok(/<div class="notice" role="status"><span class="notice-ic" aria-hidden="true"><svg/.test(listing.text), '公告栏应为图标+正文的新结构');
  assert.ok(/<div class="notice-body">第一行\n第二行<\/div>/.test(listing.text), '公告正文要保留换行');
  assert.ok(/<span class="fi k-dir" title="目录"><svg/.test(listing.text), '目录行要用着色的文件夹 SVG 图标');
  assert.strictEqual(listing.text.indexOf('class="kind'), -1, '旧文字角标应已移除');
  assert.ok(/<th class="num col-size"/.test(listing.text) && /<th class="hide-s col-time"/.test(listing.text), '大小/时间列要有稳定列宽');
  assert.ok(/<td class="time hide-s"/.test(listing.text), '修改时间列用独立的等宽时间样式');
  assert.ok(/<td class="act"><a class="btn sm[^"]*"[^>]*><svg/.test(listing.text), '操作按钮要带图标');
  assert.strictEqual((listing.headers['set-cookie'] ? 1 : 0), 0, '纯浏览不应下发 Cookie');

  /* 首页文件功能已经去掉：目录里放了 index.html 也只用内置列表渲染，不返回文件内容。 */
  assert.strictEqual(listing.text.indexOf('HOME-PAGE-MARKER'), -1, 'index.html 不得再被当首页返回');
  assert.ok(listing.text.indexOf('>index.html<') >= 0, 'index.html 应作为普通文件列在目录里');

  /* 内置列表的结构：表头四列、可搜索的行、每行的下载/打包按钮、访客也能看到登录入口。 */
  assert.ok(/<table id="files"/.test(listing.text), '列表表格要有可供脚本定位的 id');
  assert.ok(/data-sort="name"[^>]*>文件<\/button>/.test(listing.text), '首列列名与参考界面一致，且可点击排序');
  assert.ok(/根目录<\/a>/.test(listing.text), '根目录面包屑写“根目录”');
  const sub = await req(port, 'GET', '/资料 库/');
  assert.strictEqual(sub.status, 200, '子目录应可浏览');
  assert.ok(sub.text.indexOf('<span class="sep">/</span>') >= 0, '子页面面包屑用独立分隔符 span');
  assert.ok(sub.text.indexOf('2024-03-05 07:08') >= 0, '修改时间列应带年份（YYYY-MM-DD HH:mm）');
  assert.ok(/title="2024-03-05 07:08:09"/.test(sub.text), '悬停提示应保留到秒');
  assert.ok(sub.text.indexOf('/__login?next=%2F%E8%B5%84%E6%96%99%20%E5%BA%93') >= 0, '登录入口要记住当前子目录');
  assert.ok(/data-n="资料 库|data-n="[^"]*"/.test(listing.text), '每一行要带用于页内搜索的名字');
  assert.ok(/\?dl=1"><svg[\s\S]*?<\/svg>下载<\/a>/.test(listing.text), '文件行要有带图标的下载按钮');
  assert.ok(/\?__zip=1"><svg[\s\S]*?<\/svg>打包<\/a>/.test(listing.text), '目录行要有带图标的打包按钮');
  assert.ok(listing.text.indexOf('id="q"') >= 0 && listing.text.indexOf('在当前页面中搜索') >= 0, '多于一条时要给出页内搜索框');
  assert.ok(/<div class="bar file-tools"><label class="search-field">[\s\S]*?id="q"/.test(listing.text), '搜索框应放在文件工具栏并与排序控件同排');
  const headTools = (listing.text.match(/<div class="head-tools">([\s\S]*?)<\/div><\/div>/) || [])[1] || '';
  assert.strictEqual(headTools.indexOf('id="q"'), -1, '顶部品牌操作区不再放置搜索框');
  assert.ok(listing.text.indexOf('/__login?next=%2F') >= 0, '访客状态要给出登录入口并带回原路径');
  assert.strictEqual(listing.text.indexOf(' style='), -1, '共享页不得写内联样式（CSP 只放行 style-src ’self’）');
  assert.ok((listing.headers['content-security-policy'] || '').indexOf("style-src 'self'") >= 0, '样式必须走外链文件');
  /* 样式是字符串数组拼出来的：断行处少一个分号就会吞掉相邻 token，
     这里直接校验所有 var() 引用都有定义，避免玻璃底色/圆角静默失效。 */
  const css = await req(port, 'GET', '/__share.css');
  assert.strictEqual(css.status, 200, '样式外链应可访问');
  const defined = new Set((css.text.match(/--[\w-]+\s*:/g) || []).map(s => s.replace(/\s*:$/, '')));
  const used = [...new Set((css.text.match(/var\((--[\w-]+)\)/g) || []).map(s => s.slice(4, -1)))];
  assert.deepStrictEqual(used.filter(v => !defined.has(v)), [], '样式引用的自定义属性必须都有定义');

  /* 排序：三列表头可点，行上带排序用的原始数值，窄屏另有排序下拉。 */
  ['name', 'size', 'time'].forEach(key => {
    assert.ok(listing.text.indexOf('data-sort="' + key + '"') >= 0, '表头要能按 ' + key + ' 排序');
    assert.ok(listing.text.indexOf('data-key="' + key + '"') >= 0, '表头要标出排序列供脚本回写 aria-sort');
  });
  assert.ok(/aria-sort="ascending"/.test(listing.text), '默认按名称升序，与服务端顺序一致');
  assert.ok(/data-size="\d+"/.test(listing.text) && /data-time="\d+"/.test(listing.text) && /data-dir="[01]"/.test(listing.text),
    '每行要带大小/时间/目录标记供页内排序');
  assert.ok(listing.text.indexOf('id="sort-key"') >= 0 && listing.text.indexOf('id="sort-dir"') >= 0, '窄屏要有排序下拉与方向按钮');
  assert.ok(/id="share-pager"/.test(listing.text) && /id="share-page-size"/.test(listing.text), '多文件目录要有分页条与每页数量选择');
  assert.ok(/<option value="20" selected>20<\/option>/.test(listing.text), '每页默认 20 项');
  assert.ok(listing.text.indexOf('id="share-prev"') >= 0 && listing.text.indexOf('id="share-next"') >= 0, '分页要有上一页和下一页按钮');
  assert.strictEqual(listing.text.indexOf('id="share-top"'), -1, '目录页不再提供返回顶部悬浮按钮');
  assert.strictEqual(listing.text.indexOf('class="back-top"'), -1, '目录页不再渲染返回顶部按钮容器');
  const shareJs = await req(port, 'GET', '/__share.js');
  assert.strictEqual(shareJs.status, 200, '脚本外链应可访问');
  assert.strictEqual(shareJs.text.indexOf('da!==db'), -1, '排序不得再把目录钉在最前，目录与文件混合排序');
  assert.ok(shareJs.text.indexOf('nd.share.pageSize') >= 0, '每页数量要按浏览器记忆');
  assert.ok(shareJs.text.indexOf('pageSizes=[10,20,50,100,200]') >= 0, '每页数量只接受预设选项');
  assert.ok(css.text.indexOf('backdrop-filter:blur(26px)') >= 0 && css.text.indexOf('--glass:rgba(255,255,255,.48)') >= 0,
    '共享页应使用高透云朵磨砂玻璃底色与模糊');
  assert.ok(css.text.indexOf('--table:rgba(255,255,255,.24)') >= 0 && css.text.indexOf('backdrop-filter:blur(18px)') >= 0,
    '文件表格应使用独立半透明玻璃层，而不是纯白底板');
  assert.ok(css.text.indexOf('--cloud-peach:') >= 0 && css.text.indexOf('--cloud-cyan:') >= 0 && css.text.indexOf('--cloud-blue:') >= 0,
    '浅色主题应有柔和桃色、青色与蓝色云层光斑');
  assert.strictEqual(shareJs.text.indexOf('syncTopButton'), -1, '不再保留返回顶部按钮的滚动监听与定位逻辑');
  assert.strictEqual(css.text.indexOf('.back-top'), -1, '不再保留返回顶部按钮样式');
  assert.ok(/<div class="foot">NetDeck<\/div>/.test(listing.text), '页脚角标只写 NetDeck');

  /* 中英切换：/__lang 写 cookie 后跳回原路径，英文页整页换文案。 */
  assert.ok(listing.text.indexOf('/__lang?to=en&next=%2F') >= 0, '中文页要给出切到英文的入口');
  const langJump = await req(port, 'GET', '/__lang?to=en&next=%2F');
  assert.strictEqual(langJump.status, 302, '语言切换应跳回原路径');
  assert.strictEqual(langJump.headers.location, '/', '跳转目标必须是站内路径');
  assert.ok((langJump.headers['set-cookie'] || []).join(';').indexOf('ndlang=en') >= 0, '语言要写进 cookie');
  const en = await req(port, 'GET', '/', { headers: { Cookie: 'ndlang=en' } });
  assert.ok(/<html lang="en">/.test(en.text), '英文页要标 lang=en');
  assert.ok(en.text.indexOf('>Name</button>') >= 0 && en.text.indexOf('>Modified</button>') >= 0, '表头要换成英文');
  assert.ok(en.text.indexOf('Per page') >= 0 && en.text.indexOf('>Previous</button>') >= 0 && en.text.indexOf('>Next</button>') >= 0, '分页控件要跟随英文语言');
  assert.strictEqual(en.text.indexOf('Back to top'), -1, '英文页同样不提供返回顶部按钮');
  assert.ok(en.text.indexOf('>Sign in</a>') >= 0, '登录按钮要换成英文');
  assert.ok(en.text.indexOf('/__lang?to=zh') >= 0, '英文页要能切回中文');
  assert.ok(en.text.indexOf('根目录') < 0 && en.text.indexOf('操作') < 0, '英文页不应残留中文界面文案');
  const enLogin = await req(port, 'GET', '/__login?next=%2F', { headers: { Cookie: 'ndlang=en' } });
  assert.ok(enLogin.text.indexOf('>Username<input') >= 0 && enLogin.text.indexOf('Sessions last') >= 0, '登录页同样跟随语言');

  const page = await req(port, 'GET', '/说明.html');
  assert.strictEqual(page.status, 200);
  assert.ok(/^attachment/.test(page.headers['content-disposition'] || ''), 'HTML 只能附件下载，避免在共享域名下执行脚本');
  assert.ok(page.text.indexOf('<script>alert(1)</script>') >= 0, '附件内容本身不应被改写');

  const inline = await req(port, 'GET', '/资料 库/note.txt');
  assert.ok(/^inline/.test(inline.headers['content-disposition'] || ''), '普通文本可内联预览');
  const ranged = await req(port, 'GET', '/资料 库/note.txt', { headers: { Range: 'bytes=2-5' } });
  assert.strictEqual(ranged.status, 206, 'Range 请求应返回 206');
  assert.strictEqual(ranged.text, 'llo ');
  assert.strictEqual(ranged.headers['content-range'], 'bytes 2-5/11');

  const outside = await req(port, 'GET', '/资料 库/../../../../../etc/passwd');
  assert.ok([400, 403, 404].indexOf(outside.status) >= 0, '越界路径必须被拒绝，实际 ' + outside.status);
  assert.strictEqual(outside.text.indexOf('root:'), -1, '不得泄露系统文件内容');

  const guestPut = await req(port, 'PUT', '/访客写入.txt', { body: 'x' });
  assert.strictEqual(guestPut.status, 403, '访客默认只读，写入必须被拒绝');
  assert.strictEqual(fs.existsSync(path.join(root, '访客写入.txt')), false, '被拒的上传不能落盘');
  const badAuth = await req(port, 'GET', '/', { headers: basic('share', 'wrong') });
  assert.strictEqual(badAuth.status, 401, '错误口令应 401 而不是 500');
  assert.ok(/^Basic realm="[ -~]*"$/.test(badAuth.headers['www-authenticate'] || ''), '挑战头必须是纯 ASCII');

  const put = await req(port, 'PUT', '/来自测试的上传.txt', { headers: basic('share', 'pass-123456'), body: 'uploaded' });
  assert.strictEqual(put.status, 201, '有上传权限的账号应写入成功');
  assert.strictEqual(fs.existsSync(path.join(root, '来自测试的上传.txt')), true, '文件要真正落盘');

  const zip = await req(port, 'GET', '/资料 库/?__zip=1');
  assert.strictEqual(zip.status, 200, '目录打包下载应成功');
  assert.ok(/^attachment/.test(zip.headers['content-disposition'] || ''), '打包结果必须是附件');
  const packed = readZip(zip.body);
  assert.strictEqual(packed.length, 2, '打包条目数应等于目录内文件数');
  assert.strictEqual(packed[0].data.toString('utf8') === 'hello world' || packed[1].data.toString('utf8') === 'hello world', true, '包内内容应与磁盘一致');

  const mkcol = await req(port, 'MKCOL', '/新建目录', { headers: basic('share', 'pass-123456') });
  assert.strictEqual(mkcol.status, 201, '有写权限的账号可建目录');
  assert.strictEqual(fs.existsSync(path.join(root, '新建目录')), true);
  const propfind = await req(port, 'PROPFIND', '/', { headers: { Depth: '1' } });
  assert.strictEqual(propfind.status, 207, 'WebDAV 只读映射应响应 PROPFIND 207');
  assert.ok(/multistatus/.test(propfind.text));
  const lock = await req(port, 'LOCK', '/', {});
  assert.strictEqual(lock.status, 501, '写类 WebDAV 方法要明确不支持');

  const deniedBeforeBadLogin = pass().denied;
  const deniedLogin = await req(port, 'POST', '/__login', {
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'user=share&password=nope'
  });
  assert.strictEqual(deniedLogin.status, 401, '口令错误时登录页要重新出现');
  assert.ok(pass().denied > deniedBeforeBadLogin, '登录失败也要计入拦截次数');
  const login = await req(port, 'POST', '/__login', {
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'user=share&password=pass-123456&next=' + encodeURIComponent('/资料 库/')
  });
  assert.strictEqual(login.status, 302, '登录成功应跳回原页面');
  assert.strictEqual(login.headers.location, '/%E8%B5%84%E6%96%99%20%E5%BA%93/', 'Location 必须百分号编码，中文直接写头会让 Node 抛错');
  assert.ok(/ndshare=/.test(cookieOf(login)), '应下发会话 Cookie');
  assert.ok(/HttpOnly/i.test(setCookieText(login)), '会话 Cookie 必须 HttpOnly');
  assert.ok(/SameSite=Lax/i.test(setCookieText(login)), '会话 Cookie 必须限制 SameSite');
  const deleteBySession = await req(port, 'DELETE', '/来自测试的上传.txt', { headers: { Cookie: cookieOf(login) } });
  assert.strictEqual(deleteBySession.status, 204, '会话内应可删除（账号有删除权且全局开关已放开）');
  assert.strictEqual(fs.existsSync(path.join(root, '来自测试的上传.txt')), false, '文件应已从共享目录移走');
  const trashRoot = path.join(dir, 'service-data', 'web', '.trash');
  const trashed = fs.existsSync(trashRoot)
    ? fs.readdirSync(trashRoot).reduce((n, day) => n + fs.readdirSync(path.join(trashRoot, day)).length, 0)
    : 0;
  assert.ok(trashed >= 1, '默认删除方式是回收目录，副本要能在 ' + trashRoot + ' 找到');
  const logout = await req(port, 'GET', '/__logout', { headers: { Cookie: cookieOf(login) } });
  assert.ok(/ndshare=;/.test(setCookieText(logout)), '退出应清掉会话 Cookie');

  assert.ok(pass().uploads >= 1, '上传计数应上界面');
  assert.ok(pass().deletes >= 1, '删除计数应上界面');

  await services.setConfig('web', { filterMode: 'white', filterRules: '10.255.255.254' });
  await restart();
  const blocked = await req(port, 'GET', '/');
  assert.strictEqual(blocked.status, 403, '白名单外的地址必须被拦截（曾因规则未编译整站 500）');
  assert.ok(pass().denied >= 1, '拦截次数应计入统计');
  await services.setConfig('web', { filterMode: 'black', filterRules: '127.0.0.1' });
  await restart();
  assert.strictEqual((await req(port, 'GET', '/')).status, 403, '黑名单命中应拦截');
  await services.setConfig('web', { filterMode: 'off', filterRules: '' });
  await restart();
  assert.strictEqual((await req(port, 'GET', '/')).status, 200, '关闭过滤后应恢复访问');
  ok('运行链路：浏览、上传、打包、WebDAV、会话、回收目录与地址过滤');

  await services.setConfig('web', { dirDownload: 'none' });
  await restart();
  assert.strictEqual((await req(port, 'GET', '/资料 库/?__zip=1')).status, 403, '禁止目录打包时策略要生效');
  const stillReadable = await req(port, 'GET', '/资料 库/note.txt');
  assert.strictEqual(stillReadable.status, 200, '禁止打包不能影响单文件读取');
  await services.setConfig('web', { dirDownload: 'all', guestRights: { get: true, put: true, del: false } });
  await restart();
  assert.strictEqual((await req(port, 'PUT', '/访客可写.txt', { body: 'y' })).status, 201, '显式放开访客上传后应可写入');
  assert.ok(pass().uploads >= 1, '访客写入同样计入上传计数');
  const deniedBeforeGuestDelete = pass().denied;
  const noDelete = await req(port, 'DELETE', '/访客可写.txt');
  assert.strictEqual(noDelete.status, 403, '访客未拿删除权时不能删');
  assert.ok(pass().denied > deniedBeforeGuestDelete, '权限不足的拒绝同样要计入拦截次数');
  await services.setConfig('web', { allowWrite: false });
  await restart();
  assert.strictEqual((await req(port, 'PUT', '/全局关闭.txt', { body: 'z' })).status, 403, '全局写入开关要能一票否决');
  ok('策略开关：目录打包限制、访客写入与全局开关收口');

  /* 没有共享账号时也要给登录入口：点进去说明去哪儿加账号，而不是把按钮藏掉。 */
  await services.setConfig('web', { users: [] });
  await restart();
  const noUsers = await req(port, 'GET', '/');
  assert.ok(noUsers.text.indexOf('/__login?next=%2F') >= 0, '没有账号时访客页仍要显示登录按钮');
  const noUsersLogin = await req(port, 'GET', '/__login?next=%2F');
  assert.strictEqual(noUsersLogin.status, 200);
  assert.ok(noUsersLogin.text.indexOf('尚未创建共享账号') >= 0, '无账号时登录页要说明如何添加账号');
  assert.ok(noUsersLogin.text.indexOf('name="user"') < 0, '无账号时不展示注定失败的登录表单');
  await services.setConfig('web', { users: [{ name: 'share', password: 'pass-123456', rights: { get: true, put: true, del: true } }] });
  await restart();
  ok('登录入口：无账号时仍可见并给出添加账号指引');

  const logs = services.getLogs().web || [];
  const errors = logs.filter(entry => entry.level === 'err');
  assert.strictEqual(errors.length, 0, '整轮请求不得产生引擎错误日志：' + errors.map(e => e.text).join(' | '));
  assert.ok(logs.some(entry => /PUT/.test(entry.text)), '操作日志应记录写入动作');
  assert.ok(logs.some(entry => /地址过滤拒绝/.test(entry.text)), '拦截动作应留痕');
  assert.ok(logs.some(entry => /移入回收目录/.test(entry.text)), '删除方式应写进日志');

  /* 会话数、上传/拦截这些逐次变化的计数只能靠日志节流补推，否则配置页会一直
     停在启动那一刻显示 0。 */
  let pushed = 0;
  const countState = () => { pushed++; };
  services.on('state', countState);
  await req(port, 'GET', '/');
  await wait(1200);
  services.removeListener('state', countState);
  assert.ok(pushed >= 1, '有访问日志时应补推一次服务状态');

  await services.stop('web');
  await services.stopAll();
  assert.strictEqual(services.getSummary().running, 0, 'stopAll 后不应有运行中的服务');
  assert.strictEqual(pass().status, 'stopped');
  const afterStop = pushed;
  await wait(700);
  assert.strictEqual(pushed, afterStop, '停止后不应有残留计时器继续推送');

  const persisted = JSON.parse(fs.readFileSync(path.join(dir, 'ipop-real-store.json'), 'utf8'));
  assert.strictEqual(persisted.serviceConfigs.web.users[0].password, 'pass-123456', '共享账号口令写入本机 store');
  assert.strictEqual(persisted.serviceConfigs.web.title, '回归共享台');
  assert.strictEqual(persisted.serviceConfigs.web.allowWrite, false, '全局开关要持久化');
  await services.close();
  fs.rmSync(dir, { recursive: true, force: true });
  ok('收尾：日志留痕、状态补推、停止与配置持久化');
}

async function brandingTests() {
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  assert.strictEqual(normalizeShareLogo(''), '', '空值归一为空串');
  assert.strictEqual(normalizeShareLogo(null), '', 'null 归一为空串');
  assert.strictEqual(normalizeShareLogo(png), png, '合法 PNG data URL 原样保留');
  assert.strictEqual(normalizeShareLogo('javascript:alert(1)'), '', '脚本协议必须拒绝');
  assert.strictEqual(normalizeShareLogo('data:text/html;base64,PHNjcmlwdD4='), '', '非图片类型必须拒绝');
  assert.strictEqual(normalizeShareLogo('data:image/png;base64,***'), '', '非法 base64 字符必须拒绝');
  assert.strictEqual(normalizeShareLogo('x'.repeat(400001)), '', '超长值必须拒绝');
  assert.ok(shareLogoUri({}).indexOf('data:image/svg+xml;base64,') === 0, '未配置时回退软件图标');
  assert.strictEqual(shareLogoUri({ logo: png }), png, '配置合法时用自定义图标');
  ok('图标归一化：类型白名单、长度上限与默认回退');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nd-share-brand-'));
  const store = new Store(dir);
  const services = new ServiceManager({ dataDir: dir, store });
  const root = path.join(dir, 'www');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'a.txt'), 'x');
  const port = await freePort();
  services.setConfig('web', { root, port, bind: '127.0.0.1' });
  await services.start('web');

  const custom = await (async () => {
    services.setConfig('web', { logo: png });
    await services.stop('web');
    await services.start('web');
    return req(port, 'GET', '/');
  })();
  assert.ok(custom.text.indexOf('<img class="mark" src="' + png + '"') >= 0, '自定义图标应出现在页头');
  assert.ok(custom.text.indexOf('<link rel="icon" href="' + png + '"') >= 0, 'favicon 应跟随自定义图标');
  assert.strictEqual(services.getConfig('web').logo, png, '合法图标应持久化');

  services.setConfig('web', { logo: 'javascript:alert(1)' });
  assert.strictEqual(services.getConfig('web').logo, '', '非法图标保存时归零而不是带病运行');
  await services.stop('web');
  await services.start('web');
  const back = await req(port, 'GET', '/');
  assert.ok(/<img class="mark" src="data:image\/svg\+xml;base64,/.test(back.text), '清空后回到默认软件图标');

  const fixed = new Date(2023, 10, 20, 9, 7, 6);
  fs.utimesSync(path.join(root, 'a.txt'), fixed, fixed);
  const timed = await req(port, 'GET', '/');
  assert.ok(timed.text.indexOf('2023-11-20 09:07') >= 0, '修改时间应显示完整年份');

  await services.stopAll();
  await services.close();
  fs.rmSync(dir, { recursive: true, force: true });
  ok('页面品牌：自定义图标 round-trip、非法回退与时间年份');
}

/* 服务日志卡的「打开日志目录」必须落在 logs 基目录，而不是 WEB 的共享根目录。 */
async function logFolderTests() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nd-share-logdir-'));
  const opened = [];
  const backend = new Backend({
    userData: dir,
    dialogs: { openPath: async target => { opened.push(target); return true; } }
  });
  const root = path.join(dir, 'share-root');
  fs.mkdirSync(root, { recursive: true });
  backend.services.setConfig('web', { root, port: 18991, bind: '127.0.0.1' });

  const work = await backend.serviceOpenFolder({ id: 'web' });
  assert.strictEqual(work.path, root, '打开共享目录仍应指向共享根');
  const logDir = await backend.serviceOpenFolder({ id: 'web', kind: 'log' });
  assert.strictEqual(logDir.path, path.join(dir, 'logs'), '日志目录跳转必须指向 logs 基目录而非共享根');
  assert.strictEqual(logDir.opened, true, '目录应真正交给资源管理器打开');
  assert.ok(fs.existsSync(logDir.path), '日志目录不存在时要先创建');
  assert.deepStrictEqual(opened, [root, path.join(dir, 'logs')], '两次跳转的目标顺序要正确');

  await backend.dispose();
  fs.rmSync(dir, { recursive: true, force: true });
  ok('日志目录跳转：kind=log 指向 logs 基目录，共享目录入口不受影响');
}

async function zipConcurrencyTests() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nd-share-zip-race-'));
  const root = path.join(dir, 'root');
  fs.mkdirSync(root, { recursive: true });
  const file = path.join(root, 'x.bin');
  fs.writeFileSync(file, Buffer.alloc(256 * 1024, 65));
  const share = createHttpShare({
    config: { root, allowGuest: true, guestRights: { get: true }, dirDownload: 'all', listing: true },
    runtime: {}, dataDir: dir
  });
  await new Promise(resolve => share.server.listen(0, '127.0.0.1', resolve));
  const port = share.server.address().port;
  const originalDeflate = zlib.deflateRaw;
  const originalRead = fs.readFileSync;
  let reads = 0;
  zlib.deflateRaw = function (data, options, callback) {
    setTimeout(() => originalDeflate(data, options, callback), 200);
  };
  fs.readFileSync = function (target, ...args) {
    if (target === file) reads += 1;
    return originalRead.call(this, target, ...args);
  };
  try {
    const first = req(port, 'GET', '/?__zip=1');
    const deadline = Date.now() + 3000;
    while (reads === 0 && Date.now() < deadline) await wait(10);
    assert.strictEqual(reads, 1, '首个打包请求应开始读取文件');
    const second = await req(port, 'GET', '/?__zip=1');
    const firstResult = await first;
    assert.strictEqual(firstResult.status, 200);
    assert.strictEqual(second.status, 503, '并发打包必须直接返回繁忙');
    assert.strictEqual(reads, 1, '繁忙请求不得在检查 busy 前同步收集文件');
    ok('并发 ZIP 在收集文件前占用 busy，第二个请求返回 503');
  } finally {
    zlib.deflateRaw = originalDeflate;
    fs.readFileSync = originalRead;
    share.dispose();
    await new Promise(resolve => share.server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  aclTests();
  pathTests();
  zipTests();
  await zipConcurrencyTests();
  await integrationTests();
  await brandingTests();
  await logFolderTests();
  console.log(results.join('\n'));
  console.log('\nHTTP_SHARE_TESTS_PASSED ' + results.filter(x => x.indexOf('PASS') === 0).length);
}

main().catch(err => {
  console.error(results.join('\n'));
  console.error('HTTP_SHARE_TESTS_FAILED ' + (err && err.stack ? err.stack : err));
  process.exit(1);
});
