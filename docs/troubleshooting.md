# 常见问题与排障手册

---

## 1. 为什么 `bridge.log` 里经常出现 `HTTP 404: Session not found`？

**这是正常的空闲回收机制，不是故障。**

远端 `supergateway` 默认配置了 `sessionTimeoutMs = 300000`（5 分钟）。当超过 5 分钟没有任何 MCP 请求时，远端会自动回收空闲会话和对应的子进程以释放内存；下一次请求到达时，`bridge.mjs` 收到 `404` 后会在 ~0.4 秒内自动重新握手并无缝重放本次请求，对上层 AI 对话完全透明。

---

## 2. 感觉 MCP 变卡、延迟飙到 200ms–700ms 怎么办？

优先按以下顺序排查：

1. **检查 Tailscale 是否掉到了 DERP 中继**
   ```powershell
   tailscale status
   ```
   正常应显示 `active; direct <公网IP>:<端口>`；如果变成 `relay "tok"` / `relay "hkg"`，运行主动探测帮助重新打洞：
   ```powershell
   tailscale ping -c 5 <远端主机名>
   ```
2. **排查跨运营商 UDP QoS 与同链路大流量争抢**
   国内跨省跨运营商（例如联通 ↔ 移动）UDP 隧道常有突发速率限制。如果同时在同一条 Tailscale 隧道上跑远程桌面（如 RustDesk Direct IP）或大文件传输，UDP 丢包会急剧上升。尽量避免高码率远程桌面与 MCP 争抢同一条跨网 UDP 隧道。
3. **确认 `bridge.mjs` 的缓存与 gzip 是否生效**
   查看 `bridge/bridge.log` 中是否出现 `Cached ui:...`、`Cached meta:tools/list`，以及单次工具调用是否异常耗时。

---

## 3. 在命令行直接运行 `node tunnel/mcp-tunnel.js restart`，命令一结束隧道进程就跟着没了？

在部分 IDE 内置终端或自动化外壳（Windows Job Object `KILL_ON_JOB_CLOSE`）中，子进程即使 `detached: true` 也会随外壳退出被系统回收。

**正确做法**：使用 `scripts/setup-tunnel-task.ps1` 注册 Windows 计划任务，之后始终通过计划任务启动或重启：

```powershell
Start-ScheduledTask -TaskName "mcp-tunnel"
```

---

## 4. `tunnel.log` 出现 `x509: certificate signed by unknown authority`

Windows 版 `cloudflared.exe` 默认不会读取 Windows 系统根证书存储，导致校验 Tailscale Serve 的 Let's Encrypt 证书失败。

**不要**简单加上 `noTLSVerify: true`（会丧失 TLS 防中间人保护），请运行本项目自带脚本导出系统受信任根证书：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\export-ca-bundle.ps1
```

并在 `tunnel/cloudflared/config.yml` 的 `originRequest` 中配置：

```yaml
caPool: C:\path\to\tailscale-mcp-gateway\tunnel\cloudflared\ca-bundle.pem
```

---

## 5. `tunnel.log` 频繁出现 `failed to proxy HTTP: context canceled`

如果 `node tunnel/mcp-tunnel.js status` 仍为 `READY=true` 且 `127.0.0.1:20241/ready` 返回 `readyConnections: 4`，这**不是隧道故障**，而是外部网页端 MCP 客户端主动断开了长连的 `GET /mcp` SSE 流（例如切换页面、会话结束或客户端每 5 分钟轮换连接）。

---

## 6. 远端主机出现多个 `desktop-commander` 进程，是僵尸泄漏吗？

如果开启了公网隧道并有外部客户端密集新建会话，每个外部会话在断开 `GET /mcp` SSE 后，还要再等一个 `sessionTimeoutMs`（默认 5 分钟）才会被 `supergateway` 回收，因此短暂并发存在多个子进程（每个约 `180 MB` 内存）属于正常现象。

可通过以下方式验证是否在正常回收：
- 观察 `supergateway` 所在端口（`8000`）的 `Established` 连接数；
- 停止外部接入等待 10 分钟后复查，进程数应回落到仅剩活跃会话（通常为 1 个）。

如果希望降低公网高频接入时的瞬时内存峰值，可将远端 `server/config.json` 中的 `sessionTimeoutMs` 从 `300000` 调短为 `120000`（2 分钟）后执行 `npm run server:restart`。

---

## 7. 为什么 `curl` 探测 `https://your-host.your-tailnet.ts.net/mcp` 走错路线或超时？

如果本机开启了系统代理（如 Clash/FlClash 监听 `127.0.0.1:7890`），`curl` 默认会把请求发给代理导致 `*.ts.net` 无法直连。排障时务必加 `--noproxy "*"`：

```powershell
curl.exe --noproxy "*" -sS -o NUL -w "HTTP=%{http_code} TIME=%{time_total}s\n" "https://your-host.your-tailnet.ts.net/mcp"
```

同时确保代理软件的规则/分流中将 `*.ts.net` 与 `100.64.0.0/10` 设为 `DIRECT`（直连）并排除在系统代理绕过列表中。
