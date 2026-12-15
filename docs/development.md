[中文](development.md) · [English](development.en.md)

# 在本机运行 Remote.Command

只想检查一次代码改动，完成编译后运行 `npm test` 即可。要从 ChatGPT 访问本机网关，还需要一个测试域名和 Google 登录配置。下文用 Cloudflare Tunnel 把请求转发到本机的 `8787` 端口。

修改界面前，请阅读[界面开发与验收](ui.md)，了解各页面的组件归属和多端检查步骤。

## 编译和测试

安装 Git、Node.js 24–26 和 npm，在仓库根目录运行以下命令。

```bash
npm ci --include=dev --ignore-scripts
npm run build
npm test
```

需要验证真实 TLS 和终端交互时，按[验收记录](verification.md)运行扩展测试。

<details>
<summary>只在本机调试，不连接 ChatGPT</summary>

在本机网关环境中设置 `ALLOW_INSECURE_LOOPBACK=1` 和 `PUBLIC_ORIGIN="http://127.0.0.1:8787"`。设备配置中加入 `"allowInsecureLoopback": true`。登录仍需配置 Google 回调地址。全程使用 `127.0.0.1`，混用 `localhost` 会让浏览器找不到登录时保存的 Cookie。

只启动网关时给下方启动脚本加上 `gateway` 参数。

</details>

## 用测试域名连接 ChatGPT

### 1. 把域名指向本机

[启动脚本](../scripts/dev-local.mjs)可将 `cloudflared` 安装到 `~/.local/bin`。按系统选择一条命令。

- macOS / Linux 用 `./scripts/dev-local.sh install-tunnel`
- Windows PowerShell 用 `.\scripts\dev-local.ps1 install-tunnel`

在 [Cloudflare Zero Trust](https://one.dash.cloudflare.com/) 新建 Cloudflared 隧道，保存 Tunnel Token。将 `dev-mcp.example.com` 指向 `http://127.0.0.1:8787`，路径留空。这样控制台、登录回调和设备请求都能到达网关。

### 2. 给测试账号开通登录

在 [Google Auth Platform](https://console.cloud.google.com/auth) 填写应用名称和支持邮箱，选择外部用户并保持测试状态。将参与测试的 Google 账号加入测试用户。

创建 Web 应用类型的 OAuth 客户端，记录 Client ID 和 Client Secret。将下面的回调地址换成测试域名，末尾不要加斜杠。

```text
https://dev-mcp.example.com/auth/google/callback
```

### 3. 保存本机配置并启动

首次运行时复制[环境变量模板](../local-test.env.example)。已配置过就直接编辑 `state/local-test.env`，避免覆盖旧值。测试数据库和密钥留在 `state/`，不要提交到 Git。

**macOS / Linux**

```bash
install -d -m 0700 state
cp -n local-test.env.example state/local-test.env
chmod 600 state/local-test.env
```

**Windows PowerShell**

```powershell
New-Item -ItemType Directory -Force state | Out-Null
if (-not (Test-Path state\local-test.env)) { Copy-Item local-test.env.example state\local-test.env }
```

在 `state/local-test.env` 中填写以下内容。

| 变量 | 填什么 |
| --- | --- |
| `PUBLIC_ORIGIN` | 测试站点地址，例如 `https://dev-mcp.example.com` |
| `GOOGLE_CLIENT_ID` 和 `GOOGLE_CLIENT_SECRET` | 上一步保存的客户端凭据 |
| `ADMIN_GOOGLE_EMAILS` | 首次登录的管理员邮箱 |
| `CLOUDFLARED_TUNNEL_TOKEN` | 创建隧道时拿到的令牌 |

macOS / Linux 运行 [`./scripts/dev-local.sh`](../scripts/dev-local.sh)，Windows PowerShell 运行 [`.\scripts\dev-local.ps1`](../scripts/dev-local.ps1)。按 Ctrl+C 一起停止网关和隧道。也可加 `gateway` 或 `tunnel` 单独启动其中一个。

脚本用环境变量传递隧道令牌。缺少 `dist/gateway.js` 时会自动编译。改过源码后请运行 `npm run build` 再重启。

### 4. 验证连接

1. 打开 `https://dev-mcp.example.com/readyz`，应看到 `{"ok":true}`。访问 `/.well-known/oauth-protected-resource/mcp`，确认 `resource` 指向该站点的 `/mcp`。
2. 在 `/manage` 登录，确认能看到「管理后台」。要验证账号隔离，可在「邀请兑换」生成邀请码，用另一个测试账号注册，确认看不到第一个账号的设备。
3. 另开终端，使用独立的测试目录和配置文件。不要把主目录、磁盘根目录或仓库本身当作测试工作区。

**macOS / Linux**

```bash
mkdir -p /tmp/rcm-test-workspace
node dist/remote-cli.js remote \
  --config "$HOME/.remote-command/agent-local-test.json" \
  --gateway "https://dev-mcp.example.com" \
  --workspace "/tmp/rcm-test-workspace"
```

**Windows PowerShell**

```powershell
$workspace = Join-Path $env:TEMP 'rcm-test-workspace'
New-Item -ItemType Directory -Force $workspace | Out-Null
node dist/remote-cli.js remote --config "$HOME\.remote-command\agent-local-test.json" --gateway "https://dev-mcp.example.com" --workspace "$workspace"
```

4. 配对时选「请求批准」，点击「授权设备」。在 ChatGPT 添加 `https://dev-mcp.example.com/mcp`，选择 OAuth。先拒绝一次确认能返回，再重新连接并授权。
5. 让 ChatGPT 调用 `who_am_i` 和 `list_devices` 核对账号与设备，再列出测试目录。确认网页出现审批请求，批准后能看到结果。

## 常见问题

| 现象 | 常见原因 | 处理方式 |
| --- | --- | --- |
| Google 返回 `403 access_denied` | 应用处于测试状态且当前邮箱不在测试用户列表 | 在 Google Cloud Console 测试用户列表添加该 Gmail 后重试 |
| Google 返回 `400 redirect_uri_mismatch` | `PUBLIC_ORIGIN` 与 Console 中的回调 URI 不一致 | 确认 Console 精确填写 `https://<域名>/auth/google/callback` |
| 回调报 `502` 无法连接 Google | 本机无法直连 `accounts.google.com` | 在 `state/local-test.env` 配置 `NODE_USE_ENV_PROXY="1"` 与 `HTTPS_PROXY` |
| 登录回调提示状态失效或过期 | 回环模式下混用了 `localhost` 与 `127.0.0.1` | 回环调试全程固定使用 `http://127.0.0.1:<端口>` |
| Gateway 启动报缺少 OAuth 凭证 | 未加载环境变量或 `Client ID/Secret` 为空 | 检查 `state/local-test.env` 是否正确填写并生效 |
| Agent 报错目录隔离校验失败 | 工作区设为 `$HOME`、根目录或包含了状态目录 | 为测试单独新建目录（如 `/tmp/rcm-test-workspace`） |
