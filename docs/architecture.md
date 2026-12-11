# 架构与性能优化详解

本文档记录 `tailscale-mcp-gateway` 三个核心组件的设计决策与实测优化原理，便于二次开发或深度调优。

---

## 1. `bridge/bridge.mjs`（本机 Stdio ↔ Streamable HTTP 并发缓存桥接器）

### 1.1 并发模型与会话一致性
- **握手串行**：`initialize` 与 `notifications/initialized` 通过 `initChain` 串行化，保证所有后续请求在会话初始化完成后发出。
- **业务并发**：其余请求通过 8 路并发信号量（`MCP_MAX_CONCURRENCY=8`）与 `http.Agent` 连接池（`keepAlive: true`、`maxSockets >= concurrency + 2`、`TCP_NODELAY`）并行发往远端 `supergateway`（`--stateful` 模式按 JSON-RPC `id` 精准回路由）。
- **取消不排队**：`notifications/cancelled` 直接绕过并发信号量，确保即使 8 个槽位被长耗时命令占满，取消指令也能立即送达远端。
- **防竞态重建 Session**：当空闲超过 `sessionTimeoutMs` 触发 `HTTP 404 Session not found` 时，`reinitialize()` 通过 `reinitInFlight` 合并并发重建请求，并校验 `failedSessionId` 防止已被其他请求轮换的新 Session 被误覆盖。
- **`hasInitialized` 保护**：在客户端真正完成首次 `initialize` 前，客户端发出的探测方法（如 `server/discover` 返回 `400`）不会误触发多余的 `reinitialize`。

### 1.2 LRU 静态缓存与在途去重（解决 1.13 MB UI 资源风暴）
许多桌面 AI 客户端在多标签页/每次渲染工具卡片时，会高频重复拉取 `resources/read`（`ui://...` 体积常在 `360 KB–1.13 MB`）与 `tools/list`（`~54 KB`）。
- **两级缓存**：`ui://` 资源默认缓存 30 分钟，`tools/list` / `resources/list` / `resources/templates/list` 默认缓存 5 分钟（上限 32 条 LRU）。
- **In-flight 去重**：同一时刻多个并发请求命中同一个未缓存 key 时，仅向远端发起 1 次真实 HTTP 请求，其余调用方共享结果。
- **自动失效**：显式 `initialize` 会清空全部缓存；收到服务端 `notifications/tools/list_changed`、`notifications/resources/list_changed`、`notifications/resources/updated` 时精准失效对应条目。

### 1.3 $O(N)$ 流式 SSE 解析与流式 gzip 解压
- 请求头固定携带 `Accept-Encoding: gzip`，自动对 `gzip`/`deflate` 响应流式解压。
- SSE 文本分片使用 `StringDecoder` + `pendingChunks` 数组缓冲，仅在“末尾 4 字符 + 当前 chunk”命中事件边界（`\n\n` 或 `\r\n\r\n`）或流结束时合并解析，避免大 payload 下的 $O(N^2)$ 反复整串拷贝。
- 收到预期 `id` 的最终响应后，给予 `SSE_DRAIN_GRACE_MS`（默认 `300 ms`）宽限期让服务端自然结束流，从而最大化复用 Keep-Alive TLS 连接。

### 1.4 非幂等调用超时保护
- 当 `tools/call` 这类非幂等操作因远端命令执行时间过长触发 `Request timeout`（`err.isTimeout = true`）时：
  - **绝不重试**（避免把远端命令执行两遍）；
  - **绝不销毁共享 Session**（避免殃及同一时间正在运行的其他并发对话）。

---

## 2. `server/src/oauth.js` 与 `supervisor.js`（远端网关 + OAuth 2.1 + 流式压缩）

### 2.1 完整 OAuth 2.1 闭环
- 元数据发现：`/.well-known/oauth-protected-resource*`（RFC 9728）、`/.well-known/oauth-authorization-server*` 与 `/.well-known/openid-configuration`（RFC 8414）。
- 动态客户端注册：`POST /register`（RFC 7591），校验 `redirect_uri` 仅允许 `https:` 或本机环回 `http://localhost|127.0.0.1|[::1]`，并限制 Body 大小（`64 KB` 超限返回 `413`）。
- 授权与换码：`GET/POST /authorize` + `POST /token`，强制 PKCE `S256`、一次性授权码防重放、`crypto.timingSafeEqual` 校验 Token 哈希、按客户端 IP 进行 5 分钟 10 次失败限流。
- 双入口自动适配：`baseUrl(req)` 自动识别 Cloudflare 请求头（`cf-ray` / `cf-connecting-ip`），公网请求返回 `https://<namedHostname>`，Tailnet 内网请求返回内网域名。

### 2.2 流式 gzip 压缩与 SSE 心跳保活
- `proxyToGateway` 在协商支持 `gzip`（且非 `gzip;q=0`）时，对 `text/event-stream`、`application/json`、`text/*` 开启 `zlib.createGzip({ level: 6 })`；对 SSE chunk 每次写入后执行 `Z_SYNC_FLUSH`，避免缓冲区攒包造成流式卡顿。
- 仅截取每个 chunk 的末尾 8 字节检测 SSE 事件边界，避免对 MB 级响应块做整块 UTF-8 解码造成 CPU 尖峰。
- 每 20 秒在 SSE 事件边界发送 `: ka\n\n` 注释心跳并立即 flush，防止 Cloudflare 边缘代理（100 秒无数据空闲超时）中途切断长连接。

### 2.3 进程守护与自愈
- `supervisor.js` 统一托管 `supergateway`、`oauth.js` 与可选的 `cloudflared`。
- 10 分钟内崩溃不超过 5 次时自动延迟 3 秒原地拉起；退出时按进程树（`taskkill /T /F`）清理全部子进程。
- `supergateway` 启用 `--sessionTimeout`（默认 `300000 ms`），空闲会话到期自动终止对应 MCP 子进程，防止僵尸累积。

---

## 3. `tunnel/mcp-tunnel.js`（免疫 Fake-IP 的 Cloudflare 隧道中继）

### 3.1 解决透明代理 Fake-IP 过夜失效问题
在 Windows 上同时运行 Clash/Mihomo TUN（Fake-IP 模式，分配 `198.18.0.0/15` 地址）和 `cloudflared` 时，`cloudflared` 启动后缓存的 `region1/2.v2.argotunnel.com` 解析结果若为 Fake-IP，代理内核重启或过夜映射过期后 `cloudflared` 会陷入无限重连。

`mcp-tunnel.js` 的解决方案：
1. 每次拉起 `cloudflared` 前，直接向 DoH（默认 `dns.alidns.com`，可通过 `TUNNEL_DOH_HOST` 自定义）查询 `region1.v2.argotunnel.com` 与 `region2.v2.argotunnel.com` 的真实 IPv4 A 记录，过滤掉 `198.18.*`；DoH 不可达时自动回落至 Cloudflare 官方静态 Anycast IP。
2. 通过多个 `--edge <ip>:7844` 参数直接传入真实边缘地址。
3. 同时给子进程注入 Go 标准格式的 `NO_PROXY=.ts.net,*.ts.net,100.64.0.0/10,localhost,127.0.0.1`，确保回源 Tailscale 流量绝对直连不绕代理。

### 3.2 单实例自愈与防并发冲突
- 通过 `--metrics 127.0.0.1:20241` 暴露 `/ready`，每 30 秒检查一次；连续 2 次（60 秒）非 `200` 则触发重启。
- 引入单调递增的 `spawnEpoch` 与 `healthChecking` 重入锁：健康检查强制杀死旧 `cloudflared` 前先递增 `spawnEpoch`，阻止旧进程 `exit` 回调重复拉起第二个实例导致 `20241` 端口冲突；`stopAll()` 额外兜底扫描并清理同一 `config.yml` 的孤儿 `cloudflared.exe`。
