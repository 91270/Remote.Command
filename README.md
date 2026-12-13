[中文](README.md) · [English](README.en.md)

<div align="center">

# Remote.Command

**自建 Remote MCP 网关，让 ChatGPT 等 AI 客户端安全直连本地设备**

[![Node.js](https://img.shields.io/badge/Node.js-24%E2%80%9326-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Docker](https://img.shields.io/badge/Gateway-Docker%20Compose-2496ED?logo=docker&logoColor=white)](compose.yaml)
[![Platform](https://img.shields.io/badge/Agent-Windows%20%7C%20macOS%20%7C%20Linux-555555)](#快速开始)
[![Core](https://img.shields.io/badge/Core-Desktop%20Commander%200.3.3%20(MIT)-blue)](vendor/desktop-commander-full/LICENSE)

[快速开始](#快速开始) · [审批方式与后台任务](#审批方式与后台任务) · [进阶用法](#进阶用法) · [工具清单](#工具清单) · [参考文档](#测试与参考文档)

</div>

---

## 架构与特性

```mermaid
flowchart LR
  C["ChatGPT / AI 客户端"] -- "HTTPS + OAuth 2.0 (/mcp)" --> P["Nginx 反向代理 (域名 / TLS)"]
  P -- "127.0.0.1:8787" --> G["Gateway 容器 (Google 登录 / 队列 / SQLite)"]
  A["本地设备 Agent (Windows / macOS / Linux)"] -- "HTTPS 长轮询外连" --> P
  A -- "stdio" --> D["Desktop Commander 0.3.3 核心 (25 工具)"]
```

- **主动外连网关**：设备端 Agent 通过 HTTPS 长轮询主动连接 Gateway，目标电脑无需公网 IP 或开放入站端口。
- **工作区与三档审批**：设备访问范围以默认工作区为起点，通过控制台的 **审批方式** 统一管控（**完全访问**、**帮我审批**、**请求批准**），支持工作区内外路径精确分辨与本机私有状态目录硬保护。
- **账号隔离与额度管理**：控制台使用 Google 登录，按账号隔离设备、调用记录与 OAuth 授权；提供邀请注册、Free 每月 10,000 次调用额度与 Pro 兑换码，管理员可通过专属管理后台集中运维。
- **工具能力与断线恢复**：内置 25 个本地文件、检索与终端工具及 2 个调用审阅界面。设备重启或断线重连后，已完成的本地结果会自动补传至 Gateway 并去重。

---

## 快速开始

根据服务器环境选择一种部署方式。前三种方式直接拉取 GHCR 官方镜像，仅需单个 `compose.yaml`（约 2.6 KB），无需下载源码；离线环境或本地编译镜像时使用 `deploy.tar.gz`。

| 部署方式 | 所需文件 | 适用场景 |
| --- | --- | --- |
| [Docker Compose + 原生 Nginx](#docker-compose--原生-nginx推荐)（推荐） | 单个 `compose.yaml` + Nginx 配置 | 在 Linux 服务器直接使用命令行管理 |
| [宝塔面板](docs/production.md#14-宝塔面板部署) | 单个 `compose.yaml` | 服务器使用宝塔面板图形化管理 |
| [1Panel](docs/production.md#15-1panel-部署) | 单个 `compose.yaml` | 服务器使用 1Panel 面板管理 |
| [离线部署与源码自建](docs/production.md#2-离线镜像与源码自建) | `deploy.tar.gz` 与离线镜像包 | 无外网环境或需本地构建镜像 |
| [本地开发联调](docs/development.md) · [English](docs/development.en.md) | 仓库源码 | 本机调试或配合 Cloudflare Tunnel 联调 |

开始部署前，请确认以下三项准备就绪：

1. 一台已安装 Docker Compose 与反向代理服务（Nginx、宝塔或 1Panel）的 Linux 服务器，域名 `mcp.example.com` 已完成解析并配置 HTTPS 证书。
2. 一个用于管理登录的 Google 账号，并在 [Google Cloud Console](https://console.cloud.google.com/auth) 创建 **Web 应用** OAuth 客户端，授权回调地址填写为 `https://mcp.example.com/auth/google/callback`（详细创建步骤见 [生产部署与运维指南](docs/production.md#1-首次部署) · [English](docs/production.en.md#1-initial-deployment)）。
3. 服务器防火墙放行 `80` 与 `443` 端口，并屏蔽外网直接访问 `8787` 端口。

### 部署 Gateway

下方默认展示推荐的 **Docker Compose + 原生 Nginx** 完整步骤；如使用 **宝塔面板**、**1Panel** 或 **离线部署与源码自建**，可展开对应说明。

#### Docker Compose + 原生 Nginx（推荐）

1. 创建部署目录、下载单个 `compose.yaml` 并提前设置数据目录权限（容器内运行用户为 UID/GID `1000:1000`）：

```sh
mkdir -p remote-command && cd remote-command
curl -fL https://github.com/91270/Remote.Command/releases/download/v0.8.1/remote-command-0.8.1-compose.yaml -o compose.yaml
sudo install -d -m 0700 -o 1000 -g 1000 ./data
```

2. 新建 `.env` 文件并写入必填配置（完整可选变量说明见 [production.env.example](deploy/production.env.example)）：

```sh
cat <<'EOF' > .env && chmod 600 .env
PUBLIC_ORIGIN=https://mcp.example.com
GOOGLE_CLIENT_ID=你的_Client_ID
GOOGLE_CLIENT_SECRET=你的_Client_Secret
ADMIN_GOOGLE_EMAILS=owner@example.com
TRUST_PROXY=1
GATEWAY_BIND_IP=127.0.0.1
EOF
```

3. 启动 Gateway 容器并配置 Nginx 站点模板：

```sh
docker compose up -d --wait
sudo curl -fL https://raw.githubusercontent.com/91270/Remote.Command/v0.8.1/deploy/nginx/remote-command.conf -o /etc/nginx/conf.d/remote-command.conf
```

将 `/etc/nginx/conf.d/remote-command.conf` 中的域名 `mcp.example.com` 与证书路径替换为你的实际配置，随后检查并重载 Nginx：

```sh
sudo nginx -t && sudo systemctl reload nginx
```

4. 执行 `curl -fsS https://mcp.example.com/readyz` 确认返回 `200`，随后在浏览器打开 `https://mcp.example.com/manage`，使用 `ADMIN_GOOGLE_EMAILS` 中填写的管理员 Google 账号完成首次登录。

<details>
<summary>使用宝塔面板部署</summary>

1. 创建部署目录、数据目录与 `.env` 配置文件（保持 `GATEWAY_BIND_IP=127.0.0.1`）：

```sh
mkdir -p /www/wwwroot/remote-command && cd /www/wwwroot/remote-command
sudo install -d -m 0700 -o 1000 -g 1000 ./data
cat <<'EOF' > .env && chmod 600 .env
PUBLIC_ORIGIN=https://mcp.example.com
GOOGLE_CLIENT_ID=你的_Client_ID
GOOGLE_CLIENT_SECRET=你的_Client_Secret
ADMIN_GOOGLE_EMAILS=owner@example.com
TRUST_PROXY=1
GATEWAY_BIND_IP=127.0.0.1
EOF
```

2. 下载 `compose.yaml` 并启动 Gateway（也可在宝塔「Docker → 编排」直接粘贴 [compose.yaml](compose.yaml) 内容并加载该目录 `.env`）：

```sh
curl -fL https://github.com/91270/Remote.Command/releases/download/v0.8.1/remote-command-0.8.1-compose.yaml -o compose.yaml
docker compose up -d --wait
```

3. 在宝塔「网站」新建纯静态站点（域名填 `mcp.example.com`，无需 PHP）并配置 SSL 证书。
4. 进入该站点的「反向代理 → 添加反向代理」，目标 URL 填 `http://127.0.0.1:8787`。保存后打开该反代规则的 **配置文件**，在 `location` 内补全以下四项参数：

```nginx
client_max_body_size 40m;
proxy_buffering off;
proxy_cache off;
proxy_read_timeout 65s;
```

5. 宝塔默认站点配置常包含静态 `.well-known` 规则，会拦截 OAuth 自动发现请求。打开站点 **配置文件**，将原 `.well-known` 规则替换为下方配置，并确保 `ssl_early_data` 为 `off`：

```nginx
location ^~ /.well-known/acme-challenge/ { allow all; }
location ^~ /.well-known/oauth- {
    proxy_pass http://127.0.0.1:8787;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
}
```

6. 访问 `https://mcp.example.com/readyz` 确认返回 `200`，再访问 `https://mcp.example.com/manage` 完成管理员初始化登录。

</details>

<details>
<summary>使用 1Panel 部署</summary>

1. 准备部署目录、数据目录、`compose.yaml` 与 `.env` 文件：

```sh
mkdir -p /opt/remote-command && cd /opt/remote-command
sudo install -d -m 0700 -o 1000 -g 1000 ./data
curl -fL https://github.com/91270/Remote.Command/releases/download/v0.8.1/remote-command-0.8.1-compose.yaml -o compose.yaml
cat <<'EOF' > .env && chmod 600 .env
PUBLIC_ORIGIN=https://mcp.example.com
GOOGLE_CLIENT_ID=你的_Client_ID
GOOGLE_CLIENT_SECRET=你的_Client_Secret
ADMIN_GOOGLE_EMAILS=owner@example.com
TRUST_PROXY=1
GATEWAY_BIND_IP=127.0.0.1
EOF
```

2. 在 1Panel「容器 → 编排 → 创建编排」导入上述目录的 `compose.yaml` 与 `.env`。如果希望 OpenResty 通过 Docker 内网直连容器，删除 `.env` 中的 `GATEWAY_BIND_IP` 并在同目录添加 `compose.override.yaml`：

```yaml
services:
  gateway:
    ports: !reset []
    networks:
      - 1panel-network
networks:
  1panel-network:
    external: true
```

3. 在「网站 → 创建网站 → 反向代理」填写 `mcp.example.com` 并启用 HTTPS：
   - 走本机回环时，代理地址填 `http://127.0.0.1:8787`。
   - 接入 `1panel-network` 时，代理地址填 `http://gateway:8787`。
4. 打开「配置 → 反向代理 → 源文」，确认 `location /` 内已包含以下四项参数且未拦截 `/.well-known/oauth-`：

```nginx
client_max_body_size 40m;
proxy_buffering off;
proxy_cache off;
proxy_read_timeout 65s;
```

5. 访问 `https://mcp.example.com/readyz` 确认返回 `200`，再打开 `https://mcp.example.com/manage` 完成管理员初始化登录。

</details>

<details>
<summary>离线部署与源码自建</summary>

服务器无法直连 GitHub 或 GHCR 时，可在联网机器从 [GitHub Releases](https://github.com/91270/Remote.Command/releases/tag/v0.8.1) 下载 `remote-command-0.8.1-deploy.tar.gz` 与离线镜像 `remote-command-0.8.1-gateway-linux-amd64.tar.gz` 并上传至服务器。

1. 解压部署包并准备 `./data` 目录：

```sh
mkdir -p remote-command && cd remote-command
tar -xzf /path/to/remote-command-0.8.1-deploy.tar.gz --strip-components=1
sudo install -d -m 0700 -o 1000 -g 1000 ./data
```

2. 生成并配置 `.env`：

```sh
cp deploy/production.env.example .env && chmod 600 .env
```

确认填入必填环境变量：

```dotenv
PUBLIC_ORIGIN=https://mcp.example.com
GOOGLE_CLIENT_ID=你的_Client_ID
GOOGLE_CLIENT_SECRET=你的_Client_Secret
ADMIN_GOOGLE_EMAILS=owner@example.com
TRUST_PROXY=1
GATEWAY_BIND_IP=127.0.0.1
```

3. 导入离线镜像或从源码构建，然后使用 `--pull never` 启动容器：

```sh
# 方式 A：导入离线 Gateway 镜像
docker image load -i /path/to/remote-command-0.8.1-gateway-linux-amd64.tar.gz

# 方式 B：从当前源码构建（标签须与 compose.yaml 一致）
# docker build -t ghcr.io/91270/remote.command:latest .

docker compose up -d --pull never --wait
```

4. 复制包内 Nginx 模板至系统目录，修改域名与证书路径后重载：

```sh
sudo cp deploy/nginx/remote-command.conf /etc/nginx/conf.d/remote-command.conf
sudo nginx -t && sudo systemctl reload nginx
```

5. 运行检查确认服务正常：若服务器装有 Node.js 24+，可执行 `node scripts/verify-deploy.mjs --require-loopback`；否则执行 `curl -fsS https://mcp.example.com/readyz` 确认返回 `200`。最后打开 `https://mcp.example.com/manage` 完成首次登录。

</details>

---

### 安装并配对设备

登录控制台 `https://mcp.example.com/manage`，点击右上角 **「+ 添加设备」**，按系统复制专属安装命令（Windows 也可直接下载 `remote-windows.cmd` 双击安装）：

- **Windows（PowerShell）**
  ```powershell
  irm https://mcp.example.com/install.ps1 | iex
  ```
- **macOS / Linux（Bash）**
  ```sh
  curl -fsSL https://mcp.example.com/install.sh | bash
  ```

安装脚本会自动准备便携版 Node.js 24 运行环境并启动设备端 Agent，随后生成配对短码并打开浏览器确认页（无图形界面可附加 `--no-browser`）。在网页中选择该设备的 **审批方式** 并点击 **「授权设备」**，几秒后设备即可上线。常用启动参数包括：

- `--workspace <PATH>`：指定设备默认工作目录（未指定时使用当前目录；若在用户主目录或磁盘根目录运行，将自动回退到 `~/RemoteCommand-Workspace`）。
- `--install-service`：配对完成后自动安装并启动用户级后台服务，重启电脑后自动重连。
- `--no-browser`：仅在终端输出配对地址与短码，不自动打开浏览器。

安装完成后，可在终端通过 `remote-command status`（完整固定路径为 `~/.remote-command/bin/remote-command status`，Windows 为 `%USERPROFILE%\.remote-command\bin\remote-command.cmd status`）随时查看当前运行版本、已配对设备与后台服务状态，也可通过 `remote-command upgrade` 检查并安全升级客户端。

<details>
<summary>手动离线安装（设备已安装 Node.js 24–26）</summary>

从 [GitHub Releases](https://github.com/91270/Remote.Command/releases) 下载 `remote-command-0.8.1.tgz` 后运行：

```sh
npx --yes --ignore-scripts --package=./remote-command-0.8.1.tgz remote-command remote
```

</details>

> [!TIP]
> 精简版 Linux 发行版建议预先安装 `procps`；使用 `write_pdf` 的 Markdown 转 PDF 功能需本机安装 Chrome 或 Chromium。如需从操作系统层面限制终端命令可见目录，请使用非 root Docker 容器模板运行 Agent，详见 [Agent 容器强隔离指南](docs/agent-isolation.md) · [English](docs/agent-isolation.en.md)。

---

### 接入 ChatGPT 等 AI 客户端

1. 在控制台 **「我的设备」** 页面复制当前账号专属的 MCP 地址（`https://mcp.example.com/mcp`）。
2. 在 ChatGPT 设置中新增自定义 MCP 连接，粘贴该地址并将认证方式选为 **OAuth**（客户端会自动完成动态注册，无需填写 Client ID 或 Secret）。
3. 跳转至授权页面后确认你的账号与客户端信息，点击 **「确认授权」** 完成连接（如需取消可点击 **「拒绝授权」**）。
4. 在新对话中让 AI 列出你的在线设备并尝试只读操作，例如：「使用 Remote.Command 列出我当前在线的设备，不要修改任何文件。」

> [!TIP]
> 如需向 OpenAI 开发者后台导入草稿插件包，可在控制台连接弹窗底部或直接访问 `https://mcp.example.com/install/plugin-package.zip` 下载当前站点预配置的 ChatGPT 独立插件包（Agent Plugins 1.0 格式）。

---

## 审批方式与后台任务

### 三种审批方式

所有设备的访问边界均由控制台上的 **审批方式** 统一控制，且可随时在设备列表中切换并即时生效：

- **完全访问**：工作区内外操作均直接执行，无需控制台确认（设备私有状态目录与本机凭据文件始终受保护，禁止远程读写）。
- **帮我审批**：默认工作区与本机信任目录内按操作风险自动判断，危险写入或命令需在控制台确认，批准时可勾选记住此类放行规则；涉及工作区及信任目录以外的路径时，每次均需在控制台批准且不会记住放行规则。
- **请求批准**：所有文件读写及命令执行均需先在控制台确认后方可运行。

当某项操作需要确认时，ChatGPT 对话内会弹出内嵌审批卡片，核对目标设备、默认工作目录与调用参数后可直接点击批准并自动继续，同时也会提供专用网页审批链接（`/approve/<taskId>`）。如需查看本机配置的信任目录、拦截命令清单、客户端版本与诊断命令，或进行重命名与停用设备操作，可在设备卡片点击 **「设置」** 展开查看。

### 后台任务与断线恢复

- **任务查询与取消**：短耗时调用会同步返回结果；长耗时调用可通过 `get_tool_result` 查询进度或通过 `cancel_tool_call` 取消排队或待审批任务，`review_device_call` 支持在执行前预览参数与本地拦截提示。
- **持久终端会话**：`start_process` 返回的进程 PID 可由 `read_process_output` 持续读取输出，由 `force_terminate` 结束会话。取消上层 MCP 请求不会终止已启动的后台进程。
- **结果恢复与容量限制**：
  - 设备端完成调用后会先将结果安全缓存在本机待回传目录，断线重连或进程重启后自动补传并去重；若设备中断前未能保存结果，控制台任务详情会明确标注状态为「结果未确认」，不会自动重复执行写操作。
  - 单台设备上限为 4 个并发运行任务与 64 个排队任务，单账号总上限为 8 个并发任务与 128 个排队任务。排队任务 15 分钟过期；已完成调用的参数与结果默认在 30 分钟后自动清理，仅保留调用记录摘要。

---

## 进阶用法

### CLI 命令参考

除了核心启动命令 `remote-command remote` 外，客户端还提供以下管理子命令：

- `remote-command status`：查看实际运行版本、固定启动入口、已配对设备、工作区与后台服务状态。
- `remote-command upgrade`：检查并从 Gateway 原子升级客户端；若新版启动或健康检查异常，自动回滚到升级前版本并保留全部配对设置。
- `remote-command service <install|render|status|start|stop|remove> <CONFIG_PATH>`：管理用户级后台常驻服务。
- `remote-command --version`：打印当前客户端版本号。

`remote-command remote` 常用参数如下：

| 参数 | 说明 |
| --- | --- |
| `--config <PATH>` | 指定配置文件路径 |
| `--gateway <URL>` | 预设 Gateway HTTPS 地址 |
| `--workspace <PATH>` | 预设默认工作目录 |
| `-y, --yes` | 自动确认可按默认处理的交互提示 |
| `--install-service` | 配对后注册并启动用户级后台服务 |
| `--no-browser` | 不自动打开浏览器，仅输出配对链接与短码 |
| `--no-persist-session` | 使用临时会话，仅在内存保留凭据并在正常退出时撤销 |
| `--disable-no-sleep` | 停用 macOS 运行期间防休眠保持 |
| `-v, --verbose` | 在前台终端输出完整参数与结果预览 |
| `--log-file` | 将运行统计记录写入状态目录日志文件（默认不记录参数与结果正文） |
| `--log-task-previews` / `--no-log-task-previews` | 控制是否在持久日志中记录参数与输出预览（默认关闭） |
| `--debug` | 输出本地执行器连接与重连调试日志 |
| `--logout` | 向 Gateway 注销当前设备并清理本地凭据 |
| `--report` | 打印终端自检报告及修复建议，并导出本地脱敏诊断包 |
| `-h, --help` | 显示完整命令行帮助 |

### 从源码运行与手动配置

将 [agent.example.json](agent.example.json) 复制为 `agent.local.json` 并按需修改：

<details>
<summary>查看配置文件字段说明</summary>

| 字段 | 说明 |
| --- | --- |
| `gateway` | 自建 Gateway 的 HTTPS 地址（如 `https://mcp.example.com`） |
| `workspace` | 默认工作目录的绝对路径 |
| `stateDir` | Agent 私有状态目录（须位于工作区之外，Unix 权限为 `0700`） |
| `allowInsecureLoopback` | 默认 `false`；仅纯本地调试 `http://127.0.0.1` 时设为 `true` |
| `logToFile` | 默认 `false`；是否将运行统计写入 `<stateDir>/logs/` |
| `logTaskPreviews` | 默认 `false`；是否在持久日志记录调用预览 |
| `noSleep` | 默认 `true`；macOS 运行期间保持系统唤醒 |
| `ripgrep` | 可选，指定本地 `rg` 可执行文件路径 |
| `chromePath` | 可选，指定本机 Chrome 或 Chromium 路径以启用 `write_pdf` 渲染 |

</details>

使用一键启动脚本运行（自动校验 Node.js 版本并按需安装便携版）：

```sh
# macOS / Linux
./launch.sh agent.local.json
```

```powershell
# Windows PowerShell
.\launch.ps1 agent.local.json
```

手动编译与启动：

```sh
npm ci --include=dev --ignore-scripts
npm run build

# 首次连接配对（后续可直接启动）
node dist/agent.js connect agent.local.json

# 常用管理入口
node dist/agent.js status agent.local.json
node dist/agent.js report agent.local.json
node dist/agent.js logout agent.local.json
```

> [!NOTE]
> 同一个设备身份同时只能运行一个 Agent 实例。本地工具子进程异常退出时会自动退避重启，恢复期间设备在控制台显示为 `离线` 并暂停接收新任务。

### 服务端命令行运维

日常管理建议直接在控制台 **「管理后台」** 完成；服务器运维排查或批处理也可在 Gateway 容器内执行管理命令：

```sh
docker compose exec gateway node dist/admin.js devices
docker compose exec gateway node dist/admin.js pair laptop read,write,exec
docker compose exec gateway node dist/admin.js invite-user 5
docker compose exec gateway node dist/admin.js revoke <DEVICE_ID>
docker compose exec gateway node dist/admin.js oauth-revoke
docker compose exec gateway node dist/admin.js audit
```

在线备份与恢复演练步骤见 [生产部署与运维指南](docs/production.md#6-在线备份与恢复演练)。

---

## 工具清单

| 类别 | 工具名称 |
| --- | --- |
| **文件读取** | `read_file`、`read_multiple_files`、`get_file_info`（支持文本、图片、URL、Excel、PDF、DOCX） |
| **文件与目录操作** | `write_file`、`create_directory`、`list_directory`、`move_file`、`edit_block` |
| **PDF 处理** | `write_pdf`（创建、编辑与合并） |
| **终端与进程** | `start_process`、`interact_with_process`、`read_process_output`、`list_sessions`、`list_processes`、`kill_process`、`force_terminate` |
| **全文检索** | `start_search`、`get_more_search_results`、`stop_search`、`list_searches` |
| **配置与统计** | `get_config`、`set_config_value`、`get_usage_stats`、`get_recent_tool_calls`、`give_feedback_to_desktop_commander` |
| **远程设备与任务** | `list_devices`、`select_device`、`who_am_i`、`get_tool_result`、`cancel_tool_call`、`list_remote_tool_calls`、`review_device_call`、`show_approval_card`、`shutdown` |

---

## 测试与参考文档

```sh
# 运行标准测试套件
npm test

# macOS / Linux 补充运行真实 TLS 与终端交互测试（需 OpenSSL 与 Python 3）
RCM_TEST_TLS=1 RCM_TEST_TTY=1 npm test
```

| 文档 | 内容概览 |
| --- | --- |
| [系统架构](docs/architecture.md) · [English](docs/architecture.en.md) | 架构分层、同步恢复机制与核心组件复用 |
| [Agent 容器强隔离指南](docs/agent-isolation.md) · [English](docs/agent-isolation.en.md) | 非 root 容器部署、只读挂载与目录强隔离验收 |
| [本地开发指南](docs/development.md) · [English](docs/development.en.md) | 本地 Gateway、Cloudflare Tunnel、Google 登录配置与排查 |
| [生产部署与运维指南](docs/production.md) · [English](docs/production.en.md) | 生产部署、OAuth 配置、Nginx 模板、备份恢复与巡检清单 |
| [验收记录](docs/verification.md) · [English](docs/verification.en.md) | 测试覆盖范围、自动化回归命令与实测记录 |
| [客户端分析（归档）](docs/client-analysis.md) | 历史调研归档：上游 0.3.3 客户端实现解析 |
| [官方架构核对（归档）](docs/official-architecture.md) | 历史调研归档：上游 0.3.4 传输行为核对 |
| [MIT 许可证](vendor/desktop-commander-full/LICENSE) · [本地改动说明](vendor/desktop-commander-full/NOTICE.md) | 复用的 Desktop Commander 开源许可与本地适配 |
