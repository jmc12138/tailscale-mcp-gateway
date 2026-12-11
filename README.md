# tailscale-mcp-gateway

一套面向 Windows 环境的**低延迟远程 MCP 网关、并发缓存桥接器与高可用公网隧道中继**套件。

把一台远程主力主机上的本地 MCP Server（如 `filesystem` 或 `desktop-commander`）同时通过 **Tailscale P2P 内网直连（低延迟、免公网限流）** 和 **Cloudflare Named Tunnel + OAuth 2.1（固定公网域名，适配网页端/移动端 AI）** 安全、流畅地暴露给你的本地 IDE（Antigravity / Claude Desktop / Cursor / Windsurf）和网页端 AI 客户端（Gemini Web / Claude Web 等）。

---

## 为什么做这个项目？

在实际跨网远程调用 MCP 时，原生直连通常会撞上 5 个典型痛点，本项目逐一给出工程级解法：

| 痛点 | 传统方案表现 | 本项目解法 |
|---|---|---|
| **静态 UI 资源流量放大** | 客户端频繁拉取 `ui://` 资源（单次可达 `1.13 MB`），跨省/跨运营商极易触发 UDP QoS 丢包与十几秒卡顿 | 服务端 `oauth.js` 流式 `gzip`（`Z_SYNC_FLUSH`）+ 本机 `bridge.mjs` LRU 缓存（30 min）与并发去重，实测带宽节省 **>99%**，命中缓存仅 **~33 ms** |
| **串行队头阻塞（HOL Blocking）** | 单条 `start_process` 耗时 30s 时，其他对话的 `read_file` / `list_sessions` 全部排长队甚至超时 | `bridge.mjs` 8 路并发信号量 + HTTP Keep-Alive 连接池 + `TCP_NODELAY`，仅串行化 `initialize` 握手 |
| **超时误重试破坏幂等性** | 长命令超时后盲目重试 `tools/call` 或重置共享 Session，导致命令重复执行、全会话中断 | 精准区分 `isTimeout` 与会话失效（`404`），非幂等调用超时绝不自动重放，仅在 `404` 时并发去重自动重建 Session |
| **网页端 AI 必须 OAuth 2.1** | `supergateway` 仅支持静态 Bearer Token，无法接入要求 DCR + PKCE 的网页端 AI | 内置零依赖 OAuth 2.1 适配层（RFC 7591 DCR + PKCE S256 + RFC 8414/9728 发现 + 限流 + 时序安全校验） |
| **透明代理 Fake-IP 导致隧道假死** | 在运行 Clash/Mihomo Fake-IP 代理的电脑上，`cloudflared` 过夜后常因伪 IP 过期进入无限重连 | `mcp-tunnel.js` 启动时通过 DoH 解析真实 Cloudflare Anycast 边缘 IP 并传入 `--edge`，辅以 `30s` `/ready` 自愈与 Windows 计划任务保活 |

---

## 整体架构

```mermaid
flowchart LR
    IDE["本地 IDE / Agent\n(Antigravity / Claude / Cursor)"] -->|stdio JSON-RPC| Bridge["bridge/bridge.mjs\n(8路并发 + LRU缓存 + gzip + 自动重连)"]
    WebAI["网页端 / 移动端 AI\n(Gemini Web / Claude Web)"] -->|HTTPS + OAuth 2.1| CF["Cloudflare Edge\n(mcp.example.com)"]
    CF -->|HTTP/2 Tunnel| Tunnel["tunnel/mcp-tunnel.js\n(可选公网中继 · DoH真实Edge + /ready自愈)"]

    Bridge -->|Tailscale P2P HTTPS| TS["远端主机 tailscale serve\n(443 -> 127.0.0.1:8100)"]
    Tunnel -->|Tailscale P2P HTTPS| TS

    TS --> OAuth["server/src/oauth.js\n(127.0.0.1:8100 · OAuth 2.1 + 流式gzip + SSE保活)"]
    OAuth --> GW["supergateway\n(127.0.0.1:8000 · Stateful Streamable HTTP)"]
    GW --> MCP["MCP Server\n(filesystem / desktop-commander)"]
```

### 两种部署模式

1. **纯 Tailnet 内网模式（最简单，推荐起步）**：仅部署 `server/` + `bridge/`，全程走 Tailscale P2P 加密直连，不需要公网域名或 Cloudflare。
2. **双入口模式（内网直连 + 公网 OAuth 2.1）**：在模式 1 基础上增加 `tunnel/`（可部署在任意能稳定直连 Cloudflare 边缘的中继机上，或直接设 `server/config.json` 中 `"tunnel": "named"` 跑在远端主机本机）。

---

## 目录结构

```text
tailscale-mcp-gateway/
├── server/                        # [远端被控主机] MCP 网关 + OAuth 2.1 + 流式 gzip + 进程自愈
│   ├── mcp-share.js               # CLI: start | restart | stop | status | test | autostart
│   ├── mcp-share.bat              # Windows 快捷批处理
│   ├── launch_hidden.vbs          # 无弹窗静默启动脚本（相对路径，开箱即用）
│   ├── config.example.json        # 主配置模板（复制为 config.json 使用）
│   └── src/
│       ├── paths.js               # 路径、JSON、日志轮转与 Windows 进程树清理
│       ├── supervisor.js          # 守护进程（supergateway + oauth + 可选 cloudflared）
│       ├── oauth.js               # OAuth 2.1 适配层 + 流式 gzip / SSE 保活反向代理
│       └── test-oauth.js          # 10 项端到端自动化自检脚本
├── bridge/                        # [本机客户端] 高性能 Stdio <-> Streamable HTTP 桥接器
│   ├── bridge.mjs                 # 零第三方依赖，Node 18+ 原生 ESM
│   └── mcp_config.example.json    # Antigravity / Claude / Cursor 客户端配置模板
├── tunnel/                        # [可选 · 中继机] Cloudflare 命名隧道守护与 Fake-IP 免疫层
│   ├── mcp-tunnel.js              # CLI: start | restart | stop | status | autostart
│   ├── mcp-tunnel.bat             # Windows 快捷批处理
│   ├── run-hidden.vbs             # 供 Windows 任务计划程序静默拉起
│   └── cloudflared/
│       └── config.example.yml     # Cloudflare 隧道入口配置模板
├── scripts/                       # 辅助运维脚本
│   ├── generate-token.mjs         # 生成 64 位高强度随机 Hex Bearer Token
│   ├── export-ca-bundle.ps1       # 导出 Windows 受信任根证书供 cloudflared 严格校验 TLS
│   ├── setup-tunnel-task.ps1      # 一键注册 Windows 开机自启 + 5 分钟保活计划任务
│   └── health-check.ps1           # 本地链路/进程/日志一键健康检查
├── docs/
│   ├── architecture.md            # 核心机制与性能调优深度说明
│   └── troubleshooting.md         # 常见问题与排障手册
├── package.json
├── .gitignore
└── LICENSE
```

---

## 前置准备

- **两台主机均已安装**：
  - [Node.js 18+](https://nodejs.org/)（推荐 20 LTS / 22 LTS）
  - [Tailscale](https://tailscale.com/) 并登录**同一个 Tailnet 账号**，且在 Tailscale 控制台启用了 **MagicDNS** 与 **HTTPS Certificates**（`tailscale serve` 需要）。
- **如需公网入口（第三部分，可选）**：
  - 一个托管在 Cloudflare DNS 下的域名（如 `example.com`）与一个子域名（如 `mcp.example.com`）。

---

## 手把手搭建教程

### 第一部分：远端被控主机部署（`server/`）

以下步骤在**你想远程控制的那台主机**上执行。

#### 1. 克隆仓库并安装全局 MCP 依赖

```powershell
git clone https://github.com/jmc12138/tailscale-mcp-gateway.git
cd tailscale-mcp-gateway

# 安装 supergateway 与你希望暴露的 MCP Server
npm install -g supergateway @modelcontextprotocol/server-filesystem

# （可选）如果你需要远程执行终端命令与全盘文件读写，再安装 desktop-commander：
npm install -g @wonderwhy-er/desktop-commander
```

#### 2. 生成访问令牌并创建 `server/config.json`

```powershell
# 生成 64 位高强度随机令牌（记下来，后面客户端也会用到）
npm run token

# 复制模板为实际配置（config.json 已加入 .gitignore，不会被误提交）
Copy-Item .\server\config.example.json .\server\config.json
```

编辑 `server/config.json`：

```json
{
  "directory": "D:\\your-workspace",
  "server": "filesystem",
  "readonly": false,
  "port": 8000,
  "oauth": true,
  "oauthPort": 8100,
  "tunnel": "none",
  "namedHostname": "mcp.example.com",
  "sessionTimeoutMs": 300000,
  "logLevel": "none",
  "token": "粘贴刚才 npm run token 生成的 64 位随机令牌"
}
```

> **安全提醒**：
> - `server` 默认推荐 `"filesystem"`（仅限 `directory` 目录内读写，可设 `"readonly": true`）。
> - 若改为 `"desktop-commander"`，AI 将获得**执行系统命令与读写全盘文件**的能力，此时 `readonly` 不生效，务必使用高强度随机 Token 且仅在受控主机上启用。

#### 3. 启动服务并运行端到端自检

```powershell
# 启动网关 + OAuth 适配层
npm run server:start

# 查看状态
npm run server:status

# 运行 10 项全链路自检（OAuth 元数据、DCR、PKCE、413 防护、/mcp 握手、会话回收、401 鉴权）
npm run server:test
```

看到 `全部通过` 即表示远端服务就绪。

#### 4. 通过 Tailscale Serve 暴露内网 HTTPS 入口

在远端主机执行：

```powershell
# 将本机 127.0.0.1:8100 映射为 Tailnet 专属 HTTPS 域名（自动签发 Let's Encrypt 证书）
tailscale serve --bg 8100

# 查看生成的域名（类似 https://your-host.your-tailnet.ts.net）
tailscale serve status
```

#### 5. （推荐）配置远端主机开机自启

```powershell
node .\server\mcp-share.js autostart on
```

这会在 `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\mcp-share.vbs` 写入静默启动钩子，系统登录后自动后台拉起服务。

---

### 第二部分：本机客户端接入（`bridge/`）

以下步骤在**你日常写代码/使用 AI IDE 的本地电脑**上执行。

#### 1. 克隆仓库并先测试 Tailscale 连通性

```powershell
git clone https://github.com/jmc12138/tailscale-mcp-gateway.git
cd tailscale-mcp-gateway

# 确认两台机器为 direct P2P 直连（而非 relay DERP）
tailscale status

# 测试 HTTPS 入口可达性（注意加上 --noproxy "*" 避免走系统代理；返回 401 说明鉴权生效且链路通畅）
curl.exe --noproxy "*" -sS -o NUL -w "HTTP=%{http_code} TIME=%{time_total}s\n" "https://your-host.your-tailnet.ts.net/mcp"
```

#### 2. 配置你的 MCP 客户端（Antigravity / Claude Desktop / Cursor / Windsurf）

参考 [bridge/mcp_config.example.json](bridge/mcp_config.example.json)，将以下条目加入你的客户端 `mcp_config.json`（如 Antigravity 的 `%USERPROFILE%\.gemini\config\mcp_config.json`）：

```json
{
  "mcpServers": {
    "remote-pc": {
      "command": "node",
      "args": [
        "C:\\path\\to\\tailscale-mcp-gateway\\bridge\\bridge.mjs"
      ],
      "env": {
        "MCP_URL": "https://your-host.your-tailnet.ts.net/mcp",
        "MCP_AUTH_HEADER": "Bearer 替换为你生成的64位Token",
        "MCP_IP_FAMILY": "4",
        "MCP_MAX_CONCURRENCY": "8",
        "MCP_UI_CACHE_TTL_MS": "1800000",
        "MCP_META_CACHE_TTL_MS": "300000",
        "MCP_REQUEST_TIMEOUT_MS": "95000"
      }
    }
  }
}
```

保存后**重启 AI 客户端**即可生效。运行日志自动写入 `bridge/bridge.log`（超过 `1 MB` 自动轮转为 `bridge.log.old`，不记录 Token 与业务内容）。

#### `bridge.mjs` 可选环境变量说明

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `MCP_URL` | （必填） | 远端 MCP HTTP 端点，例如 `https://your-host.your-tailnet.ts.net/mcp` |
| `MCP_AUTH_HEADER` | `""` | 鉴权头，格式为 `Bearer <token>` |
| `MCP_IP_FAMILY` | `4` | `4` 强制 IPv4（避免国内双栈 Happy Eyeballs 绕路）、`6` 强制 IPv6、`0` 自动 |
| `MCP_MAX_CONCURRENCY` | `8` | 允许同时发往远端的最大在途请求数 |
| `MCP_UI_CACHE_TTL_MS` | `1800000` | `ui://` 静态界面资源的内存缓存时长（默认 30 分钟，`0` 关闭） |
| `MCP_META_CACHE_TTL_MS` | `300000` | `tools/list` 等元数据的内存缓存时长（默认 5 分钟，`0` 关闭） |
| `MCP_FAST_TIMEOUT_MS` | `15000` | 握手、列表等轻量请求超时（ms） |
| `MCP_REQUEST_TIMEOUT_MS` | `95000` | 工具调用等长请求超时（ms） |
| `MCP_SLOW_LOG_MS` | `5000` | 超过该耗时在 `bridge.log` 中记录慢请求（ms） |
| `MCP_BRIDGE_LOG_FILE` | `bridge/bridge.log` | 日志文件路径，设为 `none` 可关闭文件日志 |

---

### 第三部分（可选）：公网域名 + OAuth 2.1 中继（`tunnel/`）

如果你还想在 **Gemini 网页端 / Claude 网页端 / 手机端** 连接这台远程主机，可部署 `tunnel/` 模块。本模式把 `cloudflared` 跑在网络出海更稳的中继机（例如你的笔记本）上，再通过 Tailscale 内网转发到远端主机，既保留了固定公网域名，又让远端主机无需折腾代理。

#### 1. 下载 `cloudflared.exe`

从 [Cloudflare cloudflared Releases](https://github.com/cloudflare/cloudflared/releases) 下载 Windows 64 位二进制（`cloudflared-windows-amd64.exe`），重命名放到：

```text
tunnel/bin/cloudflared.exe
```

#### 2. 创建 Cloudflare Named Tunnel 并绑定 DNS

```powershell
cd tunnel

# 1) 登录 Cloudflare 账号（会打开浏览器授权，生成 cert.pem）
.\bin\cloudflared.exe tunnel login
# 将 %USERPROFILE%\.cloudflared\cert.pem 复制到 tunnel\cloudflared\cert.pem
New-Item -ItemType Directory -Force .\cloudflared | Out-Null
Copy-Item "$env:USERPROFILE\.cloudflared\cert.pem" .\cloudflared\cert.pem

# 2) 创建命名隧道（记下输出的 Tunnel UUID）
.\bin\cloudflared.exe --origincert .\cloudflared\cert.pem tunnel create my-mcp-tunnel
Copy-Item "$env:USERPROFILE\.cloudflared\<TUNNEL_UUID>.json" .\cloudflared\

# 3) 绑定公网子域名到该隧道
.\bin\cloudflared.exe --origincert .\cloudflared\cert.pem tunnel route dns my-mcp-tunnel mcp.example.com
```

#### 3. 导出 Windows 受信任根证书包（严格校验证书，不关闭 TLS 验证）

在项目根目录执行：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\export-ca-bundle.ps1
```

会在 `tunnel/cloudflared/ca-bundle.pem` 生成完整根证书包，供 Windows 版 `cloudflared` 校验远端 Tailscale Serve 的 Let's Encrypt 证书。

#### 4. 配置 `tunnel/cloudflared/config.yml`

复制模板：

```powershell
Copy-Item .\tunnel\cloudflared\config.example.yml .\tunnel\cloudflared\config.yml
```

将里面的 `REPLACE_WITH_YOUR_TUNNEL_UUID`、`mcp.example.com`、`your-host.your-tailnet.ts.net` 以及 `credentials-file` / `caPool` 的本地绝对路径替换为你的真实值（`config.yml` 与所有 `.json`/`.pem` 已加入 `.gitignore`）。

同时确认远端主机的 `server/config.json` 中 `"namedHostname"` 与这里的公网域名一致（例如 `"mcp.example.com"`），以便 `oauth.js` 识别 `cf-ray` 头时返回正确的公网 OAuth 元数据地址。

#### 5. 启动隧道并注册 Windows 计划任务保活

```powershell
# 注册开机自启 + 每 5 分钟健康巡检计划任务（独立于 IDE，不随终端退出被杀）
powershell -ExecutionPolicy Bypass -File .\scripts\setup-tunnel-task.ps1

# 立即通过计划任务拉起隧道
Start-ScheduledTask -TaskName "mcp-tunnel"

# 验证运行状态（应看到 STATUS=running 与 READY=true）
npm run tunnel:status

# 端到端探测公网入口（返回 HTTP 401 说明公网 -> Cloudflare -> 中继 -> Tailscale -> 远端 OAuth 链路全通）
curl.exe -sS -o NUL -w "HTTP=%{http_code} TIME=%{time_total}s\n" "https://mcp.example.com/mcp"
```

> **提示**：如果你在海外网络环境，可设置环境变量 `TUNNEL_DOH_HOST=cloudflare-dns.com`（默认使用 `dns.alidns.com` 以适应国内网络环境）。

#### 6. 在网页端 AI 中接入

在支持远程 MCP + OAuth 2.1 的网页端客户端中填入：
- **MCP Server URL**：`https://mcp.example.com/mcp`
- 点击授权后会自动跳转到 `oauth.js` 提供的登录页，输入你的 64 位访问令牌即可完成 PKCE S256 授权。

---

## 日常运维与一键巡检

在本地电脑上随时运行：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\health-check.ps1 -TailscaleIp 100.x.x.x
```

会自动输出：
- Tailscale 是否保持 P2P `direct` 直连与 3 包往返延迟
- `bridge.mjs` 进程 PID、累计读写流量与 `bridge.log` 最近记录
- `mcp-tunnel` 的 `READY` 状态、端口 `20241` 监听 PID 与 `cloudflared` 单实例核对

---

## 深入文档

- [架构与性能优化详解（`docs/architecture.md`）](docs/architecture.md)
- [常见问题与排障手册（`docs/troubleshooting.md`）](docs/troubleshooting.md)

---

## 安全提醒

1. **绝不提交密钥**：`.gitignore` 已屏蔽 `config.json`、`cloudflared/*.json`、`*.pem`、`config.yml`、`runtime/` 与 `*.log`，提交前请用 `git status` 复核。
2. **最小权限原则**：日常文件读写请优先使用 `"server": "filesystem"`（必要时加 `"readonly": true`）；仅在你完全信任接入端且需要远程终端能力时再开启 `"desktop-commander"`。
3. **仅监听本机回环**：`supergateway`（`127.0.0.1:8000`）与 `oauth.js`（`127.0.0.1:8100`）均只绑定 `127.0.0.1`，绝不直接暴露在局域网或公网网卡上，外部流量必须经过 Tailscale Serve 或 Cloudflare Tunnel 的 TLS 加密层与鉴权层。

## License

[MIT](LICENSE)
