# NetDeck 网台

NetDeck 是一个面向网络工程师、开发者与极客的 Windows 网络工作台：在一个界面里完成网络信息查看、IP/路由/MAC 管理、端口与报文工具、远程终端、常用服务托管、局域网通讯和带宽测速。

- 桌面运行时：Electron 45
- 渲染层：原生 HTML / CSS / JavaScript，无前端框架
- 本机能力：Electron 主进程 + PowerShell 5.1 桥接（Windows）
- 私有测速协议：NDST1，两端都需运行 NetDeck；默认端口 15201，TCP 与 UDP 同端口分别监听

## 平台支持

| 平台 | 状态 | 说明 |
| --- | --- | --- |
| Windows 10 x64（1809 及以上） | 支持 | 主要开发与测试平台 |
| Windows 11 x64 | 支持 | |
| Windows Server 2019 / 2022 x64 | 支持 | 无桌面交互的服务器需先安装桌面体验 |
| Windows 7 / 8 / 8.1 | 不支持 | Electron 23 起已移除对旧版 Windows 的支持 |
| Linux / macOS | 不提供桌面包 | 纯逻辑测试可在 Linux 上运行 |

完整网络能力（IP Helper、WMI、PowerShell）只在 Windows 上可用；其他平台用于运行单元测试和构建脚本。

## 功能

- 工作台：接口吞吐、系统信息、活动日志
- 地址与路由：IP 绑定、路由、MAC 信息、端口映射
- 监控与分析：网络统计、网卡流量、端口信息、报文捕获
- 调试工具：终端（SSH / Telnet / TCP / UDP 等）、调试服务、报文发送、带宽测速
- 服务：网络计算器、局域网通讯
- 带宽测速：TCP / UDP 服务端与多流客户端、定额限速、RTT、丢包/抖动、两端时钟差与 MTU/分片风险提示、报告导出

## 目录结构

```text
.
├── netdeck/                 # 应用源码
│   ├── index.html
│   ├── styles.css
│   ├── package.json
│   ├── assets/              # 图标与托盘资源
│   ├── js/                  # 渲染层
│   └── desktop/             # 主进程、preload、Windows 引擎与 PowerShell 脚本
├── build/
│   ├── build_release.py     # Windows 安装包 / 便携包 / 离线 HTML / SBOM 构建脚本
│   ├── installer.nsi        # NSIS 安装脚本
│   ├── tests/               # 回归测试（run-all.js 为统一入口）
│   └── tools/               # 构建辅助脚本（不包含 Node 运行时和 Electron 包）
│       └── wireshark/       # NDST1 抓包 dissector（仅源码树，不随包发布）
├── .github/workflows/       # CI：Linux 测试 + Windows 构建与产物
├── LICENSE
└── README.md
```

## 开发运行

需要 Node.js 20+（构建脚本使用 Node 24）和 Windows 10/11 x64。完整网络能力依赖 Windows 的 IP Helper、WMI、PowerShell 与可选的 Npcap。

```bash
cd netdeck
npm install
npx electron@45 .
```

## 构建 Windows 发布包

构建脚本默认从仓库根目录推导路径，产物写入 `release/`。需要准备：

1. Node.js 24（可通过环境变量 `NETDECK_NODE` 指定）
2. Electron 45 win32-x64 压缩包，放到 `build/cache/electron-v45.0.0-win32-x64.zip`（或设置 `NETDECK_ELECTRON_ZIP`）
3. `resedit` 3.x，安装到 `build/tools/resedit/node_modules/resedit`（或设置 `NETDECK_RESEDIT`）
4. `@electron/asar` 3.4.1，安装到 `build/tools/asar`（或设置 `NETDECK_ASAR`）
5. NSIS `makensis`（或设置 `NETDECK_MAKENSIS`）
6. Python 3（图标透明角检查由 `build/build_release.py` 自带的标准库读数完成，不需要 ImageMagick；只有重新生成图标时才需要它）

```bash
mkdir -p build/cache
curl -L -o build/cache/electron-v45.0.0-win32-x64.zip \
  https://github.com/electron/electron/releases/download/v45.0.0/electron-v45.0.0-win32-x64.zip
npm ci --prefix build/tools/resedit
npm ci --prefix build/tools/asar
```

构建脚本会校验 Electron 压缩包的 SHA256（`ELECTRON_SHA256`，升级 Electron 时同步更新）；使用自定义构建可用 `NETDECK_ELECTRON_SHA256` 覆盖。渲染层与桌面代码会打包为 `resources/app.asar`，其中 `desktop/ps/**`、`assets/**` 与原生模块解包到 `app.asar.unpacked`，供外部 PowerShell 进程和原生图标读取。

```bash
cd netdeck && npm ci && cd ..
python3 build/build_release.py
```

产物：

- `release/NetDeck-<version>-setup.exe`
- `release/NetDeck-<version>-win-x64.zip`（内含项目 `LICENSE` 与 Electron `LICENSES.chromium.html`）
- `release/NetDeck-<version>-offline.html`
- `release/NetDeck-<version>-sbom.cdx.json`（CycloneDX 1.5 SBOM）
- `release/SHA256SUMS.txt`

### 可选代码签名

不设置环境变量时产物不签名。设置以下变量后，构建脚本会在打包前签 `NetDeck.exe`、生成安装包后再签 `setup.exe`：

```bash
export NETDECK_SIGN_PFX=/path/to/cert.pfx       # 必填，启用签名
export NETDECK_SIGN_PASSWORD=...                # PFX 口令
export NETDECK_SIGN_TIMESTAMP=http://timestamp.digicert.com  # 可选
```

优先使用 `osslsigncode`（Linux / macOS / CI 均可），没有时回退到 Windows SDK 的 `signtool`。证书和口令只通过环境变量传入，不要写进仓库；GitHub Actions 中可配置 `WINDOWS_PFX_BASE64` 和 `WINDOWS_PFX_PASSWORD` 两个 secret。

## 测试

跨平台回归测试只用 Node，无 Windows 依赖：

```bash
cd netdeck
npm ci
npm test          # 等价于 node ../build/tests/run-all.js
npm test -- services   # 只跑名称匹配的用例
npm run lint      # ESLint：渲染层共享全局 + 桌面 CommonJS
```

`npm run lint` 需要先安装构建期工具：

```bash
npm ci --prefix build/tools/lint
```

需要真实 PowerShell / .NET 的桥接测试默认跳过，可在 Windows 或装有 `pwsh` 的机器上启用：

```bash
NETDECK_TEST_WINDOWS=1 npm test
```

界面回归需要 Chromium（离线预览）或 Electron（桌面应用）以及可视化环境，Linux 下可用 `xvfb-run`：

```bash
node build/tests/offline-check.js
node build/tests/defects-246-ui-test.js
node build/tests/defects-248-ui-test.js
IPOP_APP_DIR="$PWD/netdeck" IPOP_ELECTRON=/path/to/electron \
  xvfb-run -a -s "-screen 0 1440x1000x24" node build/tests/speedtest-ui-test.js
```

部分测试依赖 Windows、Npcap 或 PowerShell，在非 Windows 环境下会失败或跳过，这是预期行为。

## 抓包排查 NDST1

测速协议是私有的 NDST1：UDP 数据报文为 22 字节大端头（`NDU1` magic + 会话 token + 流号 + 标志 + 序号 +
发送端墙上时钟）后接零填充，TCP 控制连接是换行分隔的 JSON（每行带 `"v":"NDST1"`），数据连接在第一行之后
是无长度前缀的裸字节块。默认端口是 **15201**，选它是因为测速流量一旦落在某个已知协议的
公认端口上（例如 5201），按端口识别协议的抓包工具就会用别人的字段表来读它：序号与时间戳会被读成
“每包 +65536 的假乱序/假丢包”，看起来像网络问题，其实是解析口径错了。

`build/tools/wireshark/ndst1.lua` 是配套的 Wireshark dissector（只登记自己的端口，不改动任何内置解析器，不随安装包发布）：

```bash
tshark -X lua_script:build/tools/wireshark/ndst1.lua -r cap.pcapng -Y ndst1
# 测速跑在别的端口、或该端口已被内置解析器占用时，显式覆盖：
tshark -X lua_script:build/tools/wireshark/ndst1.lua \
  -d udp.port==5201,ndst1 -d tcp.port==5201,ndst1 -r cap.pcapng
```

首选项 ▸ Protocols ▸ NDST1 里 `ndst1.port` 可追加其它 TCP 端口，`ndst1.decode_tcp_data` 控制是否展开裸数据块。
偏移表与 `netdeck/desktop/real/speedtest.js` 的报文构造由 `build/tests/speedtest-ndst1-wire-test.js` 三方对齐
（引擎实发字节 ↔ 规范表 ↔ dissector），协议漂移会在回归里直接失败，无需 Wireshark 也能跑。

## 许可证与第三方组件

本项目以 [MIT License](LICENSE) 开源。

第三方组件的许可证与版权声明不得移除：

- Electron / Chromium：分发二进制包时必须保留包内的 `LICENSE` 与 `LICENSES.chromium.html`
- ssh2（MIT）、asn1（MIT）、bcrypt-pbkdf（BSD-3-Clause）、safer-buffer（MIT）、tweetnacl（Unlicense）
- IEEE OUI 厂商前缀数据（`netdeck/desktop/real/oui-data.txt`）由 `build/tools/gen_oui.py` 生成

依赖的许可证原文保留在各自 npm 包的 `LICENSE` 文件中。

## 安全说明

- NetDeck 是网络诊断工具，请只在自有或已获授权的网络中扫描、发包和测试。
- FTP 服务首次启用时会生成随机口令，并且默认只监听 `127.0.0.1`；需要局域网访问时再显式修改绑定地址和口令。
- 局域网通讯可在页面设置共享口令：发现广播使用 HMAC-SHA256 签名，控制消息（消息/文件握手/指令）使用 AES-256-GCM 加密并带时间窗与重放防护；文件内容本身不分块加密。口令只在本机以 scrypt 派生密钥保存（`lan-im/shared.key`，0600），不与任何服务器同步。
- 渲染层的未捕获错误只写入本机 `%APPDATA%\NetDeck\logs\renderer.log`，不上传。
- 终端密码由系统 DPAPI / Electron safeStorage 加密后保存在本机；SSH 口令短语默认只驻留内存。
- 本仓库不包含原版 IPOP 4.1 的可执行文件、逆向分析产物或任何测试环境凭据。
