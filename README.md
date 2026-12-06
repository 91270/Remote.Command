[中文](README.md) · [English](README.en.md)

<div align="center">

# Remote.Command

**自建 Remote MCP 服务，通过 ChatGPT / Codex 远程操作本地电脑**

[![Node.js](https://img.shields.io/badge/Node.js-24%E2%80%9326-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Docker](https://img.shields.io/badge/Gateway-Docker%20Compose-2496ED?logo=docker&logoColor=white)](compose.yaml)
[![Platform](https://img.shields.io/badge/Agent-Windows%20%7C%20macOS%20%7C%20Linux-555555)](#快速开始)
[![Core](https://img.shields.io/badge/Core-Desktop%20Commander%200.3.3%20(MIT)-blue)](vendor/desktop-commander-full/LICENSE)

[快速开始](#快速开始) · [权限与任务](#权限审批与后台任务) · [进阶用法](#进阶用法) · [工具列表](#工具能力一览) · [技术文档](#测试与参考文档)

</div>

---

## 架构与功能

```mermaid
flowchart LR
  C["ChatGPT / Codex / MCP 客户端"] -- "HTTPS + OAuth 2.0 (/mcp)" --> P["宿主机 Nginx (域名 / TLS)"]
  P -- "127.0.0.1:8787" --> G["Gateway 容器 (Google OIDC / 队列 / SQLite)"]
  A["本地 Agent (Windows / macOS / Linux)"] -- "HTTPS 长轮询外连" --> P
  A -- "stdio" --> D["Desktop Commander 0.3.3 核心 (25 工具)"]
```

- **出站长轮询**：本地 Agent 主动通过 HTTPS（`/device/sync`，25 秒长轮询）连接 Gateway，目标电脑不需要公网 IP 或开放入站端口。
- **权限与审批**：控制台 `/manage` 按设备独立配置能力范围（`read` / `write` / `exec`）与三档远端审批模式（**完全访问** `full` / **帮我审批** `smart` / **请求批准** `ask`，支持控制台一键审批与按工具/简单命令前缀记住放行），并可在设备高级设置中正交开启本机终端 `y/n` 确认（`approvalMode`：`client` / `exec-only` / `strict`）。文件工具在路径解析后校验 `workspace` 边界。
- **多租户与配额**：Gateway 使用 Google OIDC 登录，支持管理员、邀请注册、Free（每月 10,000 次有效设备调用）与 Pro 兑换码，以及管理员后台治理。
- **工具复用与结果恢复**：复用 Desktop Commander 0.3.3 MIT 核心，提供 25 个本地工具与 2 个 MCP App 资源。Agent 重启或断线后，已完成的本地结果会从 `<stateDir>/pending-results` 补传到 Gateway；任务正文（参数与输出）默认在终态后 30 分钟清空。

---

## 快速开始

### 第一步：部署 Gateway

在已安装 Docker Compose 与 Nginx 的 Linux 服务器上部署，把域名解析到服务器并在 Nginx 配好 TLS 证书（本地用 Cloudflare Tunnel 联调见 [开发环境指南](docs/development.md) · [English](docs/development.en.md)）。

1. 在 Google Cloud Console 创建 **Web 应用** OAuth 客户端，回调地址填 `https://mcp.example.com/auth/google/callback`（步骤见 [生产部署与运维指南](docs/production.md#1-首次部署) · [English](docs/production.en.md)）。
2. 在服务器解压 Release 中的 `remote-command-<版本>-deploy.tar.gz`（或保存 [compose.yaml](compose.yaml) 与 [deploy/production.env.example](deploy/production.env.example)），执行 `cp deploy/production.env.example .env && chmod 600 .env`，配置 `PUBLIC_ORIGIN`、`GOOGLE_CLIENT_ID`、`GOOGLE_CLIENT_SECRET`、`ADMIN_GOOGLE_EMAILS` 与 `TRUST_PROXY=1`。同机 Nginx 反代可取消注释 `GATEWAY_BIND_IP=127.0.0.1`，目录权限按 [部署指南](docs/production.md#1-首次部署) 设为 UID/GID `1000:1000`。
3. 启动 Gateway：

```sh
docker compose up -d --wait
```

4. 在宿主机 Nginx 为域名配置 TLS 并代理到 `127.0.0.1:8787`，配置模板见 [remote-command.conf](deploy/nginx/remote-command.conf)。运行日志按大小分段写入 `data/logs/YYYYMMDD-HHmm.log`。部署后可执行 `node scripts/verify-deploy.mjs` 检查端口、HTTPS 与回调，再访问 `https://mcp.example.com/manage` 用管理员 Google 账号登录初始化。

> [!IMPORTANT]
> 宝塔等面板如果配有 `location ~ \.well-known` 静态规则，会截获 OAuth 发现请求并返回 404。请增加优先前缀规则把 `/.well-known/oauth-` 转发给 Gateway：
> ```nginx
> location ^~ /.well-known/acme-challenge/ { allow all; }
> location ^~ /.well-known/oauth- {
>     proxy_pass http://127.0.0.1:8787;
>     proxy_http_version 1.1;
>     proxy_set_header Host $host;
>     proxy_set_header X-Forwarded-Proto $scheme;
>     proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
> }
> ```

---

### 第二步：在目标电脑启动 Agent

在目标电脑运行 Gateway 托管的一键安装脚本（会自动检测或下载便携版 Node.js 24、安装同版本 Agent 并预设 Gateway 地址）：

- **Windows (PowerShell)**（或在 `/manage`「添加设备」下载 `remote-windows.cmd` 双击运行）：
  ```powershell
  irm https://mcp.example.com/install.ps1 | iex
  ```
- **macOS / Linux (Bash)**：
  ```sh
  curl -fsSL https://mcp.example.com/install.sh | bash
  ```

首次运行可附加 `--workspace /path/to/dir` 指定工作区（默认使用当前目录，若当前目录为 `$HOME` 或根目录则回退到 `~/RemoteCommand-Workspace`），附加 `--install-service` 可在配对后安装为系统用户级后台服务，无桌面环境可加 `--no-browser`。安装过程会在暂存目录完成依赖安装与启动校验后原子生效，若依赖安装意外中断，重新执行同一安装命令即可自动清理残缺目录并重试，不会覆盖已有的配对凭证、工作区与本机策略。安装后会生成固定启动入口（macOS / Linux 为 `~/.remote-command/bin/remote-command`，Windows 为 `%USERPROFILE%\.remote-command\bin\remote-command.cmd`），可随时执行 `~/.remote-command/bin/remote-command status` 查看当前版本、配对状态与后台服务状态。设备权限（`read` / `write` / `exec`）与审批模式在浏览器的配对确认页选择。

<details>
<summary>手动离线安装方式（已安装 Node.js 24–26）</summary>

从 [GitHub Releases](https://github.com/91270/Remote.Command/releases) 下载 `remote-command-0.7.0.tgz` 后运行：

```sh
npx --yes --ignore-scripts --package=./remote-command-0.7.0.tgz remote-command remote
```

</details>

> [!TIP]
> 最小化 Debian 环境需安装 `procps`。`write_pdf` 的 Markdown 转 PDF 功能需要本机安装 Chrome 或 Chromium。
> 如需用操作系统级隔离限制 `exec` 命令，可使用非 root 容器模板运行 Agent，见 [Agent 容器强隔离指南](docs/agent-isolation.md)（[English](docs/agent-isolation.en.md)）。

---

### 第三步：接入 ChatGPT / Codex

1. 在 ChatGPT 网页端或 Codex 添加 MCP Server URL：`https://mcp.example.com/mcp`。
2. 认证方式选择 **OAuth**。客户端会读取 `/.well-known/oauth-protected-resource/mcp` 与 `/.well-known/oauth-authorization-server`，并通过 `/oauth/register` 完成动态客户端注册（DCR），无需手动填写 Client ID、Client Secret 或回调地址。
3. 跳转到 Gateway 授权页后，用你的 Google 账号登录并确认授权。
4. 在对话中调用 `list_devices` 查看设备，再通过 `select_device` 或工具参数 `device_id` 指定目标（只有一台在线设备时会自动选中）。

---

## 权限审批与后台任务

### 审批模式与本地确认

每台设备在 `/manage` 可正交配置两层审批策略：

1. **控制台远端审批模式（`remoteApprovalMode`）**：
   - **`full`（完全访问）**：在设备已授权能力范围内直接执行，不在网页端挂起。
   - **`smart`（帮我审批）**：自动放行只读操作；写入与命令挂起并在 `/manage` 一键审批（支持按工具名或简单命令前缀记住放行规则）。
   - **`ask`（请求批准）**：每次读写与命令均在 `/manage` 一键确认（可通过返回链接 `/manage?approve=<taskId>` 直达审批）。

2. **本机终端确认（`approvalMode`，设备高级设置，与远端审批正交）**：
   - **`client`（默认）**：信任 MCP 客户端与控制台远端审批结果，Agent 收到放行请求后直接执行，不在本地终端挂起。
   - **`exec-only`**：仅对 `exec` 类操作（如 `start_process`、`kill_process`、`disconnect`、带 `isUrl` 的读取）在本地终端额外挂起确认。
   - **`strict`**：对 `write` 与 `exec` 类操作均在本地终端额外挂起确认。

挂起的调用会返回 `call_id`（5 分钟内有效）。交互式前台运行可直接输入 `y/n` 确认；后台服务或无交互终端可通过 CLI 审批：

```sh
# 查看待审批调用及参数
remote-command agent approvals ~/.remote-command/agent.json

# 批准或拒绝（将 PASTE_CALL_ID_HERE 替换为实际的 call_id）
remote-command agent decide ~/.remote-command/agent.json PASTE_CALL_ID_HERE approve
# 拒绝把 approve 改为 deny
```

> 从源码目录运行可用 `node dist/agent.js approvals agent.local.json` 与 `node dist/agent.js decide agent.local.json <CALL_ID> approve`。

### 后台任务与结果恢复

- **异步任务**：短耗时调用直接返回结果；耗时较长的调用可由 `get_tool_result(call_id)` 查询状态，或由 `cancel_tool_call(call_id)` 取消排队/等待。`review_device_call` 可预览尚未执行的调用参数。
- **持久终端**：`start_process` 返回的 PID 指向持续运行的终端会话，需用 `read_process_output` 读输出、用 `force_terminate` 结束进程（取消 MCP 请求不会终止已启动的子进程）。
- **断线恢复与容量上限**：
  - 本地已完成的工具结果会先落盘到 `<stateDir>/pending-results`，Agent 断线重连或重启后会自动补传并由 Gateway 去重；若仍无法确认执行状态，任务结果会标注 `outcome` 不确定原因。
  - 单设备上限为 **4 个并发已派发任务**、**64 个排队任务**（单用户总上限 8 并发、128 排队）；排队 15 分钟过期，任务正文默认保留 **30 分钟**，任务元数据保留 **7 天**。
  - 已批准命令以运行 Agent 的操作系统用户权限执行。

---

## 进阶用法

### CLI 命令与参数

除 `remote-command remote` 外，CLI 还提供 `status`（查看当前实际运行版本、固定启动入口、配对设备、工作区与后台服务状态）、`upgrade`（从 Gateway 检查并原子升级客户端，升级前校验启动健康、升级后核验后台服务存活并在失败时自动回滚至上一版本）、`service`（`render` / `install` / `start` / `stop` / `status` / `remove`）和 `agent`（`approvals` / `decide`）子命令，以及 `--version` 查看版本号。

`remote-command remote` 常用参数：

| 参数 | 说明 |
| --- | --- |
| `--config <PATH>` | 指定配置文件路径 |
| `--gateway <URL>` | 首次运行时预设 Gateway HTTPS 地址 |
| `--workspace <PATH>` | 首次运行时预设允许访问的工作区目录 |
| `-y, --yes` | 首次运行跳过可默认处理的交互提示 |
| `--install-service` | 配对后注册并启动当前用户级后台服务 |
| `--no-browser` | 不打开浏览器，仅在终端打印配对网址 |
| `--no-persist-session` | 创建临时会话，仅在内存保存凭证，正常退出时自动撤销 |
| `--disable-no-sleep` | 停用 macOS 运行期间的 `caffeinate` 防休眠 |
| `-v, --verbose` | 在前台终端显示展开的参数与输出预览 |
| `--log-file` | 将运行元数据日志写入 `<stateDir>/logs/`（默认不含任务正文） |
| `--log-task-previews` / `--no-log-task-previews` | 控制是否在持久日志中记录脱敏任务预览（默认关闭） |
| `--debug` | 输出本地执行器恢复等调试日志 |
| `--logout` | 向 Gateway 撤销当前设备配对并清除本机凭证 |
| `--report` | 输出 `[PASS]`/`[WARN]`/`[FAIL]` 终端自检摘要与修复建议，并生成本地脱敏诊断 ZIP |
| `-h, --help` | 显示完整命令行帮助 |

### 从源码运行与手动配置

将 [agent.example.json](agent.example.json) 复制为 `agent.local.json` 并修改：

<details>
<summary>展开查看 agent.local.json 字段说明</summary>

| 字段 | 说明 |
| --- | --- |
| `gateway` | 自建 Gateway 的 HTTPS origin（如 `https://mcp.example.com`） |
| `workspace` | 允许访问的本地目录绝对路径 |
| `stateDir` | Agent 私有状态目录，须在工作区之外（Unix 权限须为 `0700`） |
| `allowInsecureLoopback` | 默认 `false`；仅纯本地测试 `http://127.0.0.1` 时设为 `true` |
| `logToFile` | 默认 `false`；是否将运行元数据写入 `<stateDir>/logs/` |
| `logTaskPreviews` | 默认 `false`；是否在持久日志写入脱敏任务预览 |
| `noSleep` | 默认 `true`；macOS 上运行期间保持系统唤醒 |
| `ripgrep` | 可选，本地 `rg` 绝对路径 |
| `chromePath` | 可选，本地 Chrome/Chromium 路径，供 `write_pdf` 使用 |
| `capabilities` | 可选遗留字段；留空时权限完全由控制台 `/manage` 控制 |

</details>

**使用一键启动器**（自动检测 Node.js 24–26，缺失时按官方 SHA-256 下载便携版并编译启动）：

```sh
# macOS / Linux
./launch.sh agent.local.json
```

```powershell
# Windows PowerShell
.\launch.ps1 agent.local.json
```

**手动编译与运行**（已安装 Node.js 24–26）：

```sh
npm ci --include=dev --ignore-scripts
npm run build

# 首次连接并配对（后续复用已保存身份）
node dist/agent.js connect agent.local.json

# 单独配对 / 启动已配对设备 / 使用控制台邀请码配对
node dist/agent.js login agent.local.json
node dist/agent.js run agent.local.json
node dist/agent.js pair agent.local.json

# 查看状态 / 生成诊断包 / 注销设备
node dist/agent.js status agent.local.json
node dist/agent.js report agent.local.json
node dist/agent.js logout agent.local.json
```

> [!NOTE]
> 同一设备身份同时只能运行一个 Agent 实例。本地 MCP 子进程异常退出后会自动重启，恢复期间设备显示离线，Gateway 会暂停派发任务。

### 服务端运维与备份

网页控制台 `/manage` 支持管理设备、撤销 OAuth、查看审计日志与调整系统策略，也可以在 Gateway 容器内调用 CLI 管理命令：

```sh
docker compose exec gateway node dist/admin.js devices
docker compose exec gateway node dist/admin.js pair laptop read,write,exec
docker compose exec gateway node dist/admin.js invite-user 5
docker compose exec gateway node dist/admin.js revoke <DEVICE_ID>
docker compose exec gateway node dist/admin.js oauth-revoke
docker compose exec gateway node dist/admin.js audit
```

在线备份与恢复步骤见 [生产部署与运维指南](docs/production.md#6-在线备份与恢复演练)。

---

## 工具能力一览

| 类别 | 包含工具 |
| --- | --- |
| **文件读取** | `read_file`、`read_multiple_files`、`get_file_info`（文本、图片、URL、Excel、PDF、DOCX） |
| **文件与目录操作** | `write_file`、`create_directory`、`list_directory`、`move_file`、`edit_block` |
| **PDF 处理** | `write_pdf`（创建、修改、合并） |
| **终端与进程** | `start_process`、`interact_with_process`、`read_process_output`、`list_sessions`、`list_processes`、`kill_process`、`force_terminate` |
| **搜索会话** | `start_search`、`get_more_search_results`、`stop_search`、`list_searches` |
| **配置与统计** | `get_config`、`set_config_value`、`get_usage_stats`、`get_recent_tool_calls`、`give_feedback_to_desktop_commander` |
| **远程设备与任务** | `list_devices`、`select_device`、`who_am_i`、`get_tool_result`、`cancel_tool_call`、`list_remote_tool_calls`、`review_device_call`、`shutdown` |

- 文件工具在工作区内受 `allowedDirectories` 约束，保留上游参数格式（负数 `offset`、`append`、`searchType`、`sheet/range` 等）。
- 文件预览与配置编辑通过 2 个 MCP App 资源提供，Gateway 透传 `content`、图片、`structuredContent` 与 `_meta`。

---

## 测试与参考文档

```sh
# 运行单元测试与端到端测试
npm test

# macOS / Linux 加测真实 TLS 与终端审批，需 OpenSSL 与 Python 3
RCM_TEST_TLS=1 RCM_TEST_TTY=1 npm test
```

| 文档 | 说明 |
| --- | --- |
| [架构说明](docs/architecture.md)（[EN](docs/architecture.en.md)） | Gateway、Agent、状态恢复与核心复用说明 |
| [Agent 容器强隔离指南](docs/agent-isolation.md)（[EN](docs/agent-isolation.en.md)） | 非 root Docker 容器部署、只读挂载与隔离验证 |
| [开发环境部署](docs/development.md)（[EN](docs/development.en.md)） | 本地 Gateway、Cloudflare Tunnel、Google OIDC 与联调排查 |
| [生产部署与运维](docs/production.md)（[EN](docs/production.en.md)） | 生产部署、Google OAuth、Nginx、备份恢复与巡检 |
| [验证记录](docs/verification.md)（[EN](docs/verification.en.md)） | 测试环境与验收记录 |
| [客户端分析](docs/client-analysis.md) | 历史调研归档：上游 0.3.3 客户端机制分析 |
| [官方架构核对](docs/official-architecture.md) | 历史调研归档：上游 0.3.4 与早期自建方案对照 |
| [MIT 许可证](vendor/desktop-commander-full/LICENSE) / [修改说明](vendor/desktop-commander-full/NOTICE.md) | 复用的 Desktop Commander 核心许可与本地改动 |
