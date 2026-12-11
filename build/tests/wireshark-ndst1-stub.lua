--[[

Wireshark Lua API 的最小桩，用来在回归里真跑一遍 ndst1.lua。
============================================================
它不是 Wireshark：只实现 dissector 用到的那几个调用（Proto / ProtoField / Pref /
DissectorTable / TvbRange / ProtoNode / pinfo.cols），目的是让 build/tests/
speedtest-ndst1-wire-test.js 能把“引擎实际发出的字节”喂给 dissector，核对解出来的
seq / stream / flags / sentAt 与 Node 侧独立解码的结果一致。也就是说：这个桩验证的是
字段偏移与分支逻辑，不验证 Wireshark 自身的渲染。

用法：lua5.4 wireshark-ndst1-stub.lua <ndst1.lua> <fixture.txt>
fixture 每行一条记录：
  U <hex>   UDP 数据报（走 UDP 启发式）
  C <hex>   TCP 段，客户端 → 服务端
  S <hex>   TCP 段，服务端 → 客户端
输出：
  R <rec> <kind> <len> <ret> <info>
  N <rec> <label>
  F <rec> <abbrev> <value> <rawhex>
  P <table> <port> <proto>
  Q <pref> <value>
--]]

local script = arg[1]
local fixture_path = arg[2]
if not script or not fixture_path then
    io.stderr:write("usage: lua5.4 wireshark-ndst1-stub.lua <ndst1.lua> <fixture.txt>\n")
    os.exit(2)
end

-- ---------------------------------------------------------------- TvbRange
local range_mt = {}

local function new_range(bytes, start, stop)
    return setmetatable({ bytes = bytes, start = start, stop = stop }, range_mt)
end

range_mt.__call = function(self, offset, length)
    local start = self.start + (offset or 0)
    local stop = length and (start + length - 1) or self.stop
    if stop > #self.bytes then
        stop = #self.bytes
    end
    return new_range(self.bytes, start, stop)
end

local function slice(self)
    if self.stop < self.start then
        return ""
    end
    return string.sub(self.bytes, self.start, self.stop)
end

range_mt.__index = {
    len = function(self) return math.max(0, self.stop - self.start + 1) end,
    string = function(self) return slice(self) end,
    uint = function(self)
        local value = 0
        for i = self.start, self.stop do
            value = value * 256 + string.byte(self.bytes, i)
        end
        return value
    end,
    double = function(self)
        -- 大端 IEEE-754：Lua 5.4 有原生位运算符，这里等价拼出 double。
        local hi, lo = 0, 0
        for i = self.start, self.start + 3 do
            hi = hi * 256 + string.byte(self.bytes, i)
        end
        for i = self.start + 4, self.stop do
            lo = lo * 256 + string.byte(self.bytes, i)
        end
        local sign = (hi & 0x80000000) ~= 0 and -1 or 1
        local expo = (hi >> 20) & 0x7FF
        local frac = (hi & 0x000FFFFF) * 4294967296 + lo
        if expo == 0 then
            return 0
        end
        return sign * (2 ^ 52 + frac) * (2 ^ (expo - 1075))
    end,
    tvb = function(self) return self end
}

local function to_hex(text)
    return (text:gsub(".", function(ch) return string.format("%02x", string.byte(ch)) end))
end

-- ---------------------------------------------------------------- ProtoNode
local leaf_mt = { __index = {} }
local node_mt = { __index = {} }

local function new_node(label)
    return { label = label, children = {} }
end

function node_mt.__index.add(self, field, a, b)
    if type(field) == "table" and field.__proto then
        local label = nil
        if type(b) == "string" then
            label = b
        elseif type(a) == "string" then
            label = a
        else
            label = field.__name
        end
        local child = setmetatable(new_node(label), node_mt)
        self.children[#self.children + 1] = child
        return child
    end
    local value, raw = nil, ""
    if type(a) == "table" and a.len then
        raw = to_hex(slice(a))
        local kind = field.kind
        if kind == "int" then
            value = tostring(a:uint())
        elseif kind == "double" then
            value = string.format("%.3f", a:double())
        elseif kind == "string" then
            value = a:string()
        else
            value = "bytes:" .. tostring(a:len())
        end
    else
        value = tostring(a)
    end
    local leaf = { field = field, value = value, extra = "", raw = raw }
    self.children[#self.children + 1] = leaf
    return setmetatable({ leaf = leaf, owner = self }, leaf_mt)
end

function leaf_mt.__index.append_text(self, text)
    self.leaf.extra = self.leaf.extra .. tostring(text)
    return self
end

-- ---------------------------------------------------------------- API 桩
local heuristic = nil
local protos = {}
local port_adds = {}

function Proto(name, description)
    local proto = {
        __proto = true,
        __name = name,
        description = description,
        fields = {},
        params = {},
        register_heuristic = function(self, qualifier, fn)
            if qualifier == "udp" then
                heuristic = fn
            end
        end
    }
    proto.prefs = setmetatable({}, {
        __newindex = function(t, key, value)
            rawset(t, key, value)
            proto.params[key] = value
        end
    })
    protos[#protos + 1] = proto
    return proto
end

ProtoField = {}
local function field(kind, abbrev, name)
    return { kind = kind, abbrev = abbrev, name = name }
end
ProtoField.string = function(abbrev, name) return field("string", abbrev, name) end
ProtoField.bytes = function(abbrev, name) return field("bytes", abbrev, name) end
ProtoField.uint8 = function(abbrev, name) return field("int", abbrev, name) end
ProtoField.uint16 = function(abbrev, name) return field("int", abbrev, name) end
ProtoField.uint32 = function(abbrev, name) return field("int", abbrev, name) end
ProtoField.double = function(abbrev, name) return field("double", abbrev, name) end
ProtoField.float = function(abbrev, name) return field("double", abbrev, name) end

Pref = {
    uint = function(name, default) return default end,
    bool = function(name, default) return default end,
    string = function(name, default) return default end
}

DissectorTable = {
    get = function(kind)
        return {
            add = function(_, port, proto)
                port_adds[#port_adds + 1] = { table = kind, port = port, name = proto.__name }
            end
        }
    end
}

Dissector = { get = function() return nil end }

-- ---------------------------------------------------------------- 跑 dissector
local chunk, load_err = loadfile(script)
if not chunk then
    io.stderr:write("load failed: " .. tostring(load_err) .. "\n")
    os.exit(1)
end
chunk()

local proto = protos[1]
if not proto then
    io.stderr:write("no proto registered\n")
    os.exit(1)
end

local function hex_to_bytes(text)
    local out = {}
    for i = 1, #text - 1, 2 do
        out[#out + 1] = string.char(tonumber(string.sub(text, i, i + 1), 16))
    end
    return table.concat(out)
end

local function dump(node, rec)
    for i = 1, #node.children do
        local child = node.children[i]
        if child.children then
            io.write(string.format("N %d %s\n", rec, tostring(child.label)))
            dump(child, rec)
        else
            io.write(string.format("F %d %s %s %s\n", rec, child.field.abbrev,
                (tostring(child.value) .. child.extra):gsub("%s", "_"), child.raw))
        end
    end
end

local probe = io.open(fixture_path, "rb")
if not probe then
    io.stderr:write("cannot open fixture: " .. tostring(fixture_path) .. "\n")
    os.exit(1)
end
probe:close()

local rec = 0
for line in io.lines(fixture_path) do
    local kind, hex = line:match("^(%a)%s+(.+)$")
    if kind then
        rec = rec + 1
        local bytes = hex_to_bytes((hex:gsub("%s", "")))
        local buffer = new_range(bytes, 1, #bytes)
        local info = nil
        local pinfo = {
            port_type = (kind == "U") and 2 or 3,
            cols = setmetatable({}, {
                __newindex = function(t, key, value)
                    if key == "info" then
                        info = tostring(value)
                    else
                        rawset(t, key, value)
                    end
                end
            })
        }
        local root = setmetatable(new_node("root"), node_mt)
        local ret
        if kind == "U" then
            ret = (heuristic and heuristic(buffer, pinfo, root)) and 1 or 0
        else
            ret = proto.dissector(buffer, pinfo, root)
        end
        io.write(string.format("R %d %s %d %s %s\n", rec, kind, #bytes, tostring(ret),
            (info or ""):gsub("%s", "_")))
        dump(root, rec)
    end
end

for i = 1, #port_adds do
    io.write(string.format("P %s %s %s\n", port_adds[i].table, tostring(port_adds[i].port), port_adds[i].name))
end
io.write("Q port " .. tostring(proto.params.port) .. "\n")
io.write("Q decode_tcp_data " .. tostring(proto.params.decode_tcp_data) .. "\n")
