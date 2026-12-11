--[[

NDST1 —— NetDeck 带宽测速私有协议 Wireshark dissector
=====================================================

为什么要这个脚本
----------------
NetDeck 的测速流量在 2.9.12 及更早版本默认走 5201，正好是 iperf3 的公认端口。
Wireshark 按端口挑 dissector，于是真实抓包里出现了两件很“怪”的事：

  * UDP 每包都被标 “(Loss or out-of-order delivery)”，序列号每包正好 +65536；
  * TCP 被解析成 “iPerf3 … State ID: Unknown (0)”。

两个现象都不是网络问题，而是字节被按错误的表读：NDST1 的 22 字节 UDP 头里，
magic 'NDU1' 被当成 iPerf3 的 sec（int('NDU1') = 1313101105），会话 token 被当成
usec，而 (seq & 0xFFFF) << 16 | float64(sentAt) 的高半字节被当成序列号 —— 因为
sentAt 的高位在两次采样之间几乎不变，seq 低 16 位左移 16 位就表现为 +65536 步进。

NetDeck 从 2.9.13 起默认端口改为 15201，不再被 iPerf3 规则命中；旧抓包（5201）
用下面的用法手动挂上即可。

UDP 数据报文头（22 字节，全大端）
---------------------------------
  偏移  长度  字段
   0     4    magic  = "NDU1"
   4     4    token  = UInt32，一次会话的随机标识（非 0）
   8     1    stream = UInt8，并发流序号（0 起）
   9     1    flags  = 0x00 数据包 / 0x02 收尾标记（标记包长度恰为 22，无载荷）
  10     4    seq    = UInt32，该流内报文序号（0 起，单调）
  14     8    sentAt = Float64，发送端 Date.now() 毫秒（墙上时钟；结束标记里恒为 0）
  22     N    payload = 全零填充

  注意 1：发送端每 64 个报文才刷新一次 sentAt（STAMP_CHUNKS = 64，省掉逐包取时钟），
  所以时间轴上 sentAt 必然呈 64 包一级的台阶 —— 这不是丢包，也不是发送停顿。
  注意 2：sentAt 是「发送端」时钟，与抓包机时钟可能差出秒级（NetDeck 测速报告里的
  “两端时钟差”就是它）。判断丢包/乱序请看 ndst1.seq 的连续性。
  注意 3：blockSize 含 22 字节头，所以 MTU 默认 1472 时线上是 1472 + 8 UDP + 20 IP
  = 1500 字节 IP 包、1514 字节以太网帧，正好压着 1500 MTU。

TCP
---
  * 控制连接：换行（0x0A）分隔的 JSON 行，每行都带 "v":"NDST1"。消息类型 t =
    start / ack / data / ready / tick / ping / pong / done / report / error / bye。
  * 数据连接：先有一行 JSON（t = data），其后同一连接永远是裸字节块（无长度前缀，
    块大小 = 测速配置里的 tcpBlock，默认 262144）。数据块复用 UDP 的模板缓冲，
    所以前 4 字节同样是 "NDU1"，其后全零 —— 这也是本脚本不能只靠 magic 区分方向的原因。
  * UDP 侧还有一份“裸 JSON 节拍”：服务端在 UDP 上单播一个以 '{' 开头、不带换行符
    的 tick，用于在控制通道拥塞时补统计。

用法
----
  tshark -X lua_script:build/tools/wireshark/ndst1.lua -r cap.pcapng -Y ndst1

  GUI：命令行加 -X lua_script:… 启动，或放进 Lua 插件目录（Help ▸ About Wireshark
  ▸ Folders ▸ Personal Lua Plugins），必要时在 init.lua 里 dofile 本文件。

  旧抓包（5201）：UDP 由启发式按 magic 自动命中；TCP 5201 已由本脚本登记进端口表。
  若内置 iPerf3 仍然抢占，可显式覆盖：
    tshark -X lua_script:ndst1.lua -d udp.port==5201,ndst1 -d tcp.port==5201,ndst1 -r cap.pcapng

  首选项 ▸ Protocols ▸ NDST1：
    ndst1.port              额外登记的 TCP 端口，默认 15201（改端口后老抓包设成 5201）
    ndst1.decode_tcp_data   是否把 TCP 里非 JSON 的字节块显示为 NDST1 数据块（默认 true）

已知限制：本脚本按 TCP 段做行切分，不接管 Wireshark 的再组装；当一个段里同时出现
“JSON 行 + 裸数据”时会依次解出，但跨段拼接的 JSON 行只显示前半段（信息字段会带
“partial line” 提示），不影响 seq/sentAt 统计。

兼容性：只用 Wireshark 3.2+ 的稳定 Lua API（Proto / ProtoField / DissectorTable /
register_heuristic / Pref）。不覆盖内置 iPerf3 的 dissector 本体，只登记端口。
--]]

local ndst1 = Proto("ndst1", "NetDeck NDST1 Speed Test")

local UDP_MAGIC = "NDU1"
local UDP_HEADER = 22
local TCP_TAG = "NDST1"
local OPEN_BRACE = 0x7B -- '{'

-- ---------------------------------------------------------------- 位运算兜底
-- Wireshark 自带 bit（旧版）或 bit32（Lua 5.2/5.3），Lua 5.4 发行版两者都可能没有。
local band, rshift, lshift
if bit then
    band, rshift, lshift = bit.band, bit.rshift, bit.lshift
elseif bit32 then
    band, rshift, lshift = bit32.band, bit32.rshift, bit32.lshift
else
    band = function(a, b)
        local result, mask = 0, 1
        while mask <= a and mask <= b do
            local am, bm = a % (2 * mask), b % (2 * mask)
            if am >= mask and bm >= mask then
                result = result + mask
            end
            a, b = a - am, b - bm
            mask = mask * 2
        end
        return result
    end
    rshift = function(a, n) return math.floor(a / (2 ^ n)) end
    lshift = function(a, n) return a * (2 ^ n) end
end

-- ---------------------------------------------------------------- 字段定义
-- 偏移表与 netdeck/desktop/real/speedtest.js 的 UDP 头写出顺序一一对应；
-- build/tests/speedtest-ndst1-wire-test.js 会校验双方，规范漂移会在回归里直接失败。
-- 整数类 ProtoField 的参数顺序在各版本间有出入，这里只传 abbrev + 名称 + base，
-- 解释性文字一律走 append_text，避免歧义。
local f_magic = ProtoField.string("ndst1.magic", "Magic")
local f_token = ProtoField.uint32("ndst1.token", "Session token", base_dec)
local f_stream = ProtoField.uint8("ndst1.stream", "Stream", base_dec)
local f_flags = ProtoField.uint8("ndst1.flags", "Flags", base_hex)
local f_seq = ProtoField.uint32("ndst1.seq", "Sequence", base_dec)
local f_sentat = (ProtoField.double and ProtoField.double("ndst1.sentat", "Sent at (sender wall clock)"))
    or ProtoField.bytes("ndst1.sentat", "Sent at (raw 8 bytes)")
local f_sentat_ms = ProtoField.string("ndst1.sentat_ms", "Sent at (UTC)")
local f_payload = ProtoField.bytes("ndst1.payload", "Padding payload")
local f_json = ProtoField.string("ndst1.json", "Control message")
local f_ctype = ProtoField.string("ndst1.type", "Message type")
local f_data = ProtoField.bytes("ndst1.data", "NDST1 data block")

ndst1.fields = {
    f_magic, f_token, f_stream, f_flags, f_seq, f_sentat, f_sentat_ms,
    f_payload, f_json, f_ctype, f_data
}

-- ---------------------------------------------------------------- 偏好设置
ndst1.prefs.port = Pref.uint("NDST1 TCP port", 15201,
    "额外登记的 TCP 端口；2.9.12 及更早版本的默认端口是 5201（与 iperf3 冲突）")
ndst1.prefs.decode_tcp_data = Pref.bool("Dissect TCP data blocks", true,
    "关闭后，TCP 里非 JSON 的裸字节块只统计长度，不展开 NDST1 data 字段（数据块是全零填充，展开很吃内存）")

local function pref(name, fallback)
    local source = ndst1.params
    if source == nil then
        source = ndst1.prefs
    end
    local value = source and source[name]
    if value == nil then
        return fallback
    end
    return value
end

-- ---------------------------------------------------------------- 小工具
local function format_millis(ms)
    if type(ms) ~= "number" or ms ~= ms or ms <= 0 then
        return "invalid"
    end
    local sec = math.floor(ms / 1000)
    local msec = ms - sec * 1000
    local ok, stamp = pcall(os.date, "!%Y-%m-%d %H:%M:%S", sec)
    if not ok or type(stamp) ~= "string" then
        return string.format("%.3f", ms)
    end
    return string.format("%s.%03d", stamp, msec)
end

-- Buffer:double() 在个别发行版上取不到；退化到手算 IEEE-754，保证整包仍能解析。
local function read_double_be(buffer, offset)
    local raw = buffer(offset, 8)
    if raw.double then
        local ok, value = pcall(function() return raw:double() end)
        if ok and type(value) == "number" then
            return value
        end
    end
    local hi = raw(0, 4):uint()
    local lo = raw(4, 4):uint()
    local sign = 1
    if hi >= 0x80000000 then
        sign = -1
        hi = hi - 0x80000000
    end
    local expo = rshift(band(hi, 0x7FF00000), 20)
    if expo == 0 then
        return 0
    end
    local frac = lshift(band(hi, 0x000FFFFF), 16) + lo
    return sign * ((2 ^ 52) + frac) * (2 ^ (expo - 1075))
end

-- TvbRange:string() 遇到非法 UTF-8（切在多字节中文中间、或裸二进制）可能返回 nil
-- 或直接抛错，所有取字符串的地方都过这一层，保证坏包也只是“解不出来”而不是崩。
local function tvb_string(range)
    local ok, value = pcall(function() return range:string() end)
    if ok and type(value) == "string" then
        return value
    end
    return ""
end

-- pinfo.port_type: 0=无端口, 2=UDP, 3=TCP（Wireshark 2.0+ 提供）
local function protocol_of(pinfo)
    local value = pinfo and pinfo.port_type
    if value == 2 then
        return "udp"
    end
    if value == 3 then
        return "tcp"
    end
    return nil
end

local function tvb_uint(buffer, offset, length)
    local ok, value = pcall(function() return buffer(offset, length):uint() end)
    if ok and type(value) == "number" then
        return value
    end
    return 0
end

-- TCP 数据块同样以 "NDU1" 开头（引擎复用同一块模板缓冲），其后全零；结束标记则相反：
-- 引擎只往窗口缓冲里写时间戳，标记包用的是模板本身，所以 sentAt 恒为 0（2.9.12 及
-- 更早版本也一样，服务端收到标记只取 seq，不看时间戳）。只比 magic 会把 TCP 段认成
-- UDP，只比“时间戳合理”又会漏掉标记包，因此两条都认：
--   合理毫秒时间戳（约 2001-09-09 ~ 2096-10-02），或
--   长度恰为 22 且 flags 带 0x02（标记包；TCP 块最小 1024 字节且第 9 字节为 0，不会撞车）。
local function looks_like_udp(buffer, len)
    if len < UDP_HEADER or tvb_string(buffer(0, 4)) ~= UDP_MAGIC then
        return false
    end
    if len == UDP_HEADER and band(tvb_uint(buffer, 9, 1), 0x02) ~= 0 then
        return true
    end
    local stamp = read_double_be(buffer, 14)
    return type(stamp) == "number" and stamp >= 1e12 and stamp < 4e12
end

-- ---------------------------------------------------------------- UDP 解析
local function dissect_udp(buffer, pinfo, tree)
    local len = buffer:len()
    if not looks_like_udp(buffer, len) then
        return 0
    end
    local subtree = tree:add(ndst1, buffer(), "NetDeck NDST1 speed test (UDP)")
    subtree:add(f_magic, buffer(0, 4))
    subtree:add(f_token, buffer(4, 4))
    local stream = buffer(8, 1):uint()
    local seq = buffer(10, 4):uint()
    subtree:add(f_stream, buffer(8, 1))
    local flags = buffer(9, 1):uint()
    local flags_node = subtree:add(f_flags, buffer(9, 1))
    if band(flags, 0x02) ~= 0 then
        flags_node:append_text("  (end-of-stream marker)")
    end
    subtree:add(f_seq, buffer(10, 4))
    local sent_at = read_double_be(buffer, 14)
    subtree:add(f_sentat, buffer(14, 8)):append_text("  = " .. format_millis(sent_at) .. " UTC")
    subtree:add(f_sentat_ms, format_millis(sent_at))
    if len > UDP_HEADER then
        subtree:add(f_payload, buffer(UDP_HEADER, len - UDP_HEADER))
    end
    if band(flags, 0x02) ~= 0 or len == UDP_HEADER then
        pinfo.cols.info = string.format("NDST1 marker stream=%d seq=%d", stream, seq)
    else
        pinfo.cols.info = string.format("NDST1 stream=%d seq=%d payload=%d", stream, seq, len - UDP_HEADER)
    end
    return len
end

-- ---------------------------------------------------------- UDP 裸 JSON 节拍
local function dissect_udp_json(buffer, pinfo, tree)
    local len = buffer:len()
    local text = tvb_string(buffer())
    local subtree = tree:add(ndst1, buffer(), "NetDeck NDST1 over UDP")
    local msg_type = text:match('"t"%s*:%s*"([^"]*)"')
    if msg_type then
        subtree:add(f_ctype, msg_type)
    end
    subtree:add(f_json, text)
    pinfo.cols.info = "NDST1 " .. (msg_type or "message") .. " (UDP)"
    return len
end

-- ---------------------------------------------------------------- TCP 解析
local JSON_WINDOW = 131072

local function tcp_control_line(text, buffer, offset, size, tree, complete)
    local subtree = tree:add(ndst1, buffer(offset, size), "NetDeck NDST1 control")
    local msg_type = text:match('"t"%s*:%s*"([^"]*)"')
    if msg_type then
        subtree:add(f_ctype, msg_type)
    end
    if not text:match('"v"%s*:%s*"' .. TCP_TAG .. '"') then
        subtree:append_text("  [NDST1 tag missing]")
    end
    subtree:add(f_json, text)
    if not complete then
        subtree:append_text("  [partial line]")
    end
    return msg_type
end

-- 控制连接是换行分隔的 JSON，数据连接在第一行之后是裸字节块；同一条流里两种都会
-- 出现，所以逐段扫描：以 '{' 开头就吃一整行 JSON，否则整块按数据处理。
local function dissect_tcp(buffer, pinfo, tree)
    local len = buffer:len()
    if len == 0 then
        return 0
    end
    local offset = 0
    local summary = {}
    while offset < len do
        if buffer(offset, 1):uint() == OPEN_BRACE then
            local window = math.min(len - offset, JSON_WINDOW)
            local text = tvb_string(buffer(offset, window))
            local newline = text:find("\n", 1, true)
            local size, complete, shown
            if newline then
                size = newline - 1
                complete = true
                shown = text:sub(1, size)
            else
                size = window
                complete = false
                shown = text
            end
            local msg_type = tcp_control_line(shown, buffer, offset, size, tree, complete)
            summary[#summary + 1] = "msg " .. (msg_type or "control")
            offset = offset + size + (complete and 1 or 0)
        else
            local rest = len - offset
            local subtree = tree:add(ndst1, buffer(offset, rest), "NetDeck NDST1 data block")
            if rest >= 4 and tvb_string(buffer(offset, 4)) == UDP_MAGIC then
                -- 模板缓冲的前 4 字节：TCP 块也带 magic，便于在任何端口上认出本协议。
                subtree:add(f_magic, buffer(offset, 4))
            end
            if pref("decode_tcp_data", true) then
                subtree:add(f_data, buffer(offset, rest))
            end
            summary[#summary + 1] = string.format("data %d B", rest)
            offset = len
        end
    end
    if #summary == 0 then
        return 0
    end
    pinfo.cols.info = "NDST1 " .. table.concat(summary, ", ")
    return len
end

-- 分发入口：TCP 端口表走这里，-d tcp.port==N,ndst1 / -d udp.port==N,ndst1 也走这里。
-- 先用 pinfo.port_type 定方向（Wireshark 2.0+ 暴露该字段），拿不到时按内容嗅探：
-- TCP 数据块是全零填充，永远不会以 "NDU1" 或 '{' 开头，所以嗅探不会误判。
local function dissect_any(buffer, pinfo, tree)
    local len = buffer:len()
    if len == 0 then
        return 0
    end
    local kind = protocol_of(pinfo)
    if kind == nil then
        if looks_like_udp(buffer, len) then
            kind = "udp"
        elseif tvb_string(buffer(0, 1)) == "{" and tvb_string(buffer()):find("\n", 1, true) == nil then
            -- 服务端在 UDP 上单播的裸 JSON 节拍不带换行，TCP 控制行一定带。
            kind = "udp"
        else
            kind = "tcp"
        end
    end
    if kind == "udp" then
        if looks_like_udp(buffer, len) then
            return dissect_udp(buffer, pinfo, tree)
        end
        if buffer(0, 1):uint() == OPEN_BRACE then
            return dissect_udp_json(buffer, pinfo, tree)
        end
        return 0
    end
    return dissect_tcp(buffer, pinfo, tree)
end

ndst1.dissector = dissect_any

-- UDP 只登记一个启发式（同一 qualifier 重复注册在部分版本上会互相覆盖）：
-- 先按 magic 认数据报文，再认服务端在 UDP 上单播的裸 JSON 节拍。
ndst1:register_heuristic("udp", function(buffer, pinfo, tree)
    local len = buffer:len()
    if len == 0 then
        return false
    end
    if looks_like_udp(buffer, len) then
        return dissect_udp(buffer, pinfo, tree) > 0
    end
    if len >= 8 and buffer(0, 1):uint() == OPEN_BRACE
        and tvb_string(buffer()):match('"v"%s*:%s*"' .. TCP_TAG .. '"') then
        return dissect_udp_json(buffer, pinfo, tree) > 0
    end
    return false
end)

local tcp_table = DissectorTable.get("tcp.port")
if tcp_table then
    tcp_table:add(tonumber(pref("port", 15201)) or 15201, ndst1)
    -- 老抓包的默认端口；内置 iPerf3 仍在的话可用 -d tcp.port==5201,ndst1 强制覆盖。
    tcp_table:add(5201, ndst1)
end

return ndst1
