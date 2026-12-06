[中文](development.md) · [English](development.en.md)

# Remote.Command 本地开发与联调指南

本文档面向开发者，说明如何在本机搭建完整的 **Gateway + Google 登录 + 本地设备 + ChatGPT Remote MCP** 开发联调环境。

> [!NOTE]
> 本地测试数据库与敏感环境变量请存放于 `.gitignore` 已忽略的 `state/` 目录，切勿将真实 `GOOGLE_CLIENT_SECRET`、Tunnel Token 或本地数据库提交到仓库。

---

## 1. 环境准备

确认本机已安装 Node.js 24–26、npm 与 Git，并在仓库根目录完成编译：

```bash
npm ci --include=dev --ignore-scripts
npm run build
```

运行自动化测试：

```bash
# 标准单元测试与端到端测试
npm test

# macOS / Linux 补充真实 TLS 与终端交互测试（需 OpenSSL 与 Python 3）
RCM_TEST_TLS=1 RCM_TEST_TTY=1 npm test
```

---

## 2. 访问方案（推荐使用 HTTPS 隧道）

Gateway 默认仅允许 `https://` 公开来源（见 [protocol.ts](../src/protocol.ts)）；Google Web 应用客户端的回调地址通常也要求真实域名。因此开发联调推荐使用 **Cloudflare Tunnel**：仅需 1 条隧道与 1 个测试子域名（如 `https://dev-mcp.example.com`），即可同时跑通控制台、Google 登录、ChatGPT 接入与设备同步。

<details>
<summary>备选方案：仅本机纯后端调试（使用 http://127.0.0.1:8787）</summary>

不连接 ChatGPT 时，可设置 `ALLOW_INSECURE_LOOPBACK=1` 与 `PUBLIC_ORIGIN="http://127.0.0.1:8787"`（不可与 `localhost` 混用，否则 Cookie 无法匹配）；设备配置文件中也需加入 `"allowInsecureLoopback": true`。

</details>

---

## 3. 搭建步骤

### 步骤 1：安装 `cloudflared` 并创建隧道

1. 仓库内置跨平台脚本 [dev-local.mjs](../scripts/dev-local.mjs)（封装入口为 [dev-local.sh](../scripts/dev-local.sh) 与 [dev-local.ps1](../scripts/dev-local.ps1)），可自动下载对应平台二进制文件至 `~/.local/bin`：
   - macOS / Linux：`./scripts/dev-local.sh install-tunnel`
   - Windows PowerShell：`.\scripts\dev-local.ps1 install-tunnel`
2. 登录 [Cloudflare Zero Trust Dashboard](https://one.dash.cloudflare.com/)，进入 **Networks → Tunnels → Create a tunnel**（类型选择 Cloudflared），保存生成的 Tunnel Token。
3. 在 **Public Hostname** 添加一条路由规则：指定测试子域名（例如 `dev-mcp.example.com`），**Path 留空**，服务类型选 `HTTP`，目标地址填 `127.0.0.1:8787`。

### 步骤 2：配置 Google Cloud OAuth 客户端

1. 进入 [Google Cloud Console · Google Auth Platform](https://console.cloud.google.com/auth)。
2. 首次配置点击初始化，填写应用名称与支持邮箱；**目标群体** 选择外部并保持 **测试** 状态。
3. 在 **目标群体 → 测试用户** 添加参与联调的 Gmail 地址（如需验证受邀注册，可同时添加第二个测试邮箱）。
4. 在 **客户端 → 创建客户端** 选择 **Web 应用**，授权重定向 URI 精确填写（无尾部斜杠）：
   ```text
   https://dev-mcp.example.com/auth/google/callback
   ```
5. 记录生成的 `Client ID` 与 `Client Secret`。

### 步骤 3：配置本地环境变量并一键启动

1. 从根目录示例模板 [local-test.env.example](../local-test.env.example) 复制一份至 `state/local-test.env`：
   - macOS / Linux：
     ```bash
     install -d -m 0700 state
     cp local-test.env.example state/local-test.env
     chmod 600 state/local-test.env
     ```
   - Windows PowerShell：
     ```powershell
     New-Item -ItemType Directory -Force state | Out-Null
     Copy-Item local-test.env.example state\local-test.env
     ```
2. 编辑 `state/local-test.env`，填入 `PUBLIC_ORIGIN`、`GOOGLE_CLIENT_ID`、`GOOGLE_CLIENT_SECRET`、`ADMIN_GOOGLE_EMAILS` 与 `CLOUDFLARED_TUNNEL_TOKEN`（如需经代理访问 Google 服务，可取消注释 `NODE_USE_ENV_PROXY="1"` 与 `HTTPS_PROXY`）。
3. 启动本地开发环境（按 `Ctrl+C` 一并停止）：
   - macOS / Linux：`./scripts/dev-local.sh`
   - Windows PowerShell：`.\scripts\dev-local.ps1`

> [!NOTE]
> 启动脚本通过环境变量传递隧道令牌（不写入进程参数列表），并在拉起 Gateway 前自动编译过时的 `dist/` 代码。也可使用 `tunnel` 或 `gateway` 子命令分别启动。

### 步骤 4：联调验收

1. **检查服务就绪**：访问 `https://dev-mcp.example.com/readyz` 确认返回 `200`，检查 `https://dev-mcp.example.com/.well-known/oauth-protected-resource/mcp` 的 `resource` 字段匹配当前域名。
2. **管理员首次登录**：访问 `https://dev-mcp.example.com/manage`，使用 Google 账号登录并进入控制台，确认左侧出现 **「管理后台」** 分组。
3. **验证注册与账号隔离（可选）**：在管理后台 **「系统设置」** 切换注册方式（仅凭邀请码 / 开放注册 / 暂停注册），在 **「邀请兑换」** 生成邀请码并使用第二个测试账号激活，验证两账号设备列表互相隔离。
4. **连接本地设备**：新建独立测试工作区目录（不可设为 `$HOME`、磁盘根目录或仓库目录本身）：
   ```bash
   mkdir -p /tmp/rcm-test-workspace
   node dist/remote-cli.js remote \
     --config "$HOME/.remote-command/agent-local-test.json" \
     --gateway "https://dev-mcp.example.com" \
     --workspace "/tmp/rcm-test-workspace"
   ```
   在浏览器配对弹框中选择 **审批方式** 并点击 **「授权设备」**。
5. **联调 ChatGPT**：在 ChatGPT 添加 MCP Server URL `https://dev-mcp.example.com/mcp`（认证选 OAuth），授权页点击 **「确认授权」** 完成绑定（可同时验证 **「拒绝授权」** 回跳是否正常），随后在对话中依次测试 `who_am_i`、`list_devices` 与读写审批流程。

---

## 4. 常见问题排查

| 现象 | 常见原因 | 处理方式 |
| --- | --- | --- |
| Google 返回 `403 access_denied` | 应用处于测试状态且当前邮箱不在测试用户列表 | 在 Google Cloud Console 测试用户列表添加该 Gmail 后重试 |
| Google 返回 `400 redirect_uri_mismatch` | `PUBLIC_ORIGIN` 与 Console 中的回调 URI 不一致 | 确认 Console 精确填写 `https://<域名>/auth/google/callback` |
| 回调报 `502` 无法连接 Google | 本机无法直连 `accounts.google.com` | 在 `state/local-test.env` 配置 `NODE_USE_ENV_PROXY="1"` 与 `HTTPS_PROXY` |
| 登录回调提示状态失效或过期 | 回环模式下混用了 `localhost` 与 `127.0.0.1` | 回环调试全程固定使用 `http://127.0.0.1:<端口>` |
| Gateway 启动报缺少 OAuth 凭证 | 未加载环境变量或 `Client ID/Secret` 为空 | 检查 `state/local-test.env` 是否正确填写并生效 |
| Agent 报错目录隔离校验失败 | 工作区设为 `$HOME`、根目录或包含了状态目录 | 为测试单独新建目录（如 `/tmp/rcm-test-workspace`） |
