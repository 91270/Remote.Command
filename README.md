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

开始前先按服务器环境挑一种部署方式。前三种方式直接拉取 GHCR 镜像，只需单个 `compose.yaml`（2.6 KB），不需要下载源码；只有离线环境或本地构建镜像时才使用 `deploy.tar.gz`。下方四种方式各自给出完整步骤，选定一种按顺序执行即可。

| 部署方式 | 所需文件 | 适用场景 |
| --- | --- | --- |
| [Docker Compose + 原生 Nginx](#docker-compose--原生-nginx)（推荐） | 单个 `compose.yaml` + Nginx 站点配置 | 在 Linux 宿主机直接用命令行管理 Docker 与 Nginx |
| [宝塔面板（BT / aaPanel）](#宝塔面板bt--aapanel) | 单个 `compose.yaml`（可直接在面板粘贴） | 服务器装有宝塔面板 |
| [1Panel](#1panel) | 单个 `compose.yaml`（可直接在面板粘贴） | 服务器装有 1Panel 面板 |
| [离线部署与源码自建](#离线部署与源码自建) | `deploy.tar.gz` 与离线镜像包 | 服务器无外网，或需要本地构建镜像与运行离线脚本 |
| [本地开发联调](docs/development.md)（[English](docs/development.en.md)） | 仓库源码 | 本机无公网服务器，搭配 Cloudflare Tunnel 联调 |

部署 Gateway 之前先确认三项条件。

- 一台装有 Docker Compose 和对应 Web 服务（原生 Nginx、宝塔面板或 1Panel）的 Linux 服务器，域名 `mcp.example.com` 已解析到该机并配好 HTTPS 证书
- 一个 Google 账号，并在 [Google Cloud Console](https://console.cloud.google.com/auth) 建好 **Web 应用** OAuth 客户端，把回调地址填为 `https://mcp.example.com/auth/google/callback`（创建步骤见 [生产部署与运维指南](docs/production.md#1-首次部署) · [English](docs/production.en.md#1-initial-deployment)）
- 服务器防火墙放行 `80` 与 `443` 端口，并拦截外网直接访问 `8787` 端口

### 部署 Gateway

#### Docker Compose + 原生 Nginx

1. 创建部署目录并下载单个 `compose.yaml`（容器以 UID/GID `1000:1000` 运行，`./data` 须提前设好权限）。

```sh
mkdir -p remote-command && cd remote-command
curl -fL https://github.com/91270/Remote.Command/releases/download/v0.7.2/remote-command-0.7.2-compose.yaml -o compose.yaml
sudo install -d -m 0700 -o 1000 -g 1000 ./data
```

2. 新建受保护的 `.env` 文件并填入必填配置（完整可选变量说明见 [production.env.example](deploy/production.env.example)）。

```sh
cat <<'EOF' > .env && chmod 600 .env
PUBLIC_ORIGIN=https://mcp.example.com
GOOGLE_CLIENT_ID=你的_Web应用_Client_ID
GOOGLE_CLIENT_SECRET=你的_Client_Secret
ADMIN_GOOGLE_EMAILS=owner@example.com
TRUST_PROXY=1
GATEWAY_BIND_IP=127.0.0.1
EOF
```

3. 启动 Gateway 容器并下载宿主机 Nginx 配置模板。

```sh
docker compose up -d --wait
sudo curl -fL https://raw.githubusercontent.com/91270/Remote.Command/v0.7.2/deploy/nginx/remote-command.conf -o /etc/nginx/conf.d/remote-command.conf
```

把 `/etc/nginx/conf.d/remote-command.conf` 中的 `mcp.example.com` 与证书路径替换为你自己的域名和证书，然后执行 `sudo nginx -t && sudo systemctl reload nginx`。

4. 运行 `curl -fsS https://mcp.example.com/readyz` 确认返回 `200`，再打开 `https://mcp.example.com/manage` 用 `ADMIN_GOOGLE_EMAILS` 中的管理员 Google 账号完成首次登录。

#### 宝塔面板（BT / aaPanel）

1. 在服务器创建部署目录并准备好持久化目录权限和 `.env` 文件（同机使用宝塔 Nginx，保留 `GATEWAY_BIND_IP=127.0.0.1`）。

```sh
mkdir -p /www/wwwroot/remote-command && cd /www/wwwroot/remote-command
sudo install -d -m 0700 -o 1000 -g 1000 ./data
cat <<'EOF' > .env && chmod 600 .env
PUBLIC_ORIGIN=https://mcp.example.com
GOOGLE_CLIENT_ID=你的_Web应用_Client_ID
GOOGLE_CLIENT_SECRET=你的_Client_Secret
ADMIN_GOOGLE_EMAILS=owner@example.com
TRUST_PROXY=1
GATEWAY_BIND_IP=127.0.0.1
EOF
```

2. 下载单个 `compose.yaml` 并启动 Gateway 容器（也可以在宝塔「Docker → 编排」直接粘贴 [compose.yaml](compose.yaml) 内容并加载该目录的 `.env`，不需下载源码）。

```sh
curl -fL https://github.com/91270/Remote.Command/releases/download/v0.7.2/remote-command-0.7.2-compose.yaml -o compose.yaml
docker compose up -d --wait
```

3. 在宝塔「网站」新建纯静态站点填入 `mcp.example.com`（不需 PHP），申请并开启 SSL 证书。

4. 打开该站点的「反向代理 → 添加反向代理」，目标 URL 填 `http://127.0.0.1:8787`。保存后点开该反代规则的 **配置文件**，在 `location` 内补全以下四项参数（防止 40 MiB 同步请求报错或长轮询被 60 秒截断）。

```nginx
client_max_body_size 40m;
proxy_buffering off;
proxy_cache off;
proxy_read_timeout 65s;
```

5. 宝塔默认站点配置通常自带 `location /.well-known { allow all; }` 或 `location ~ \.well-known` 静态规则，会把 OAuth 自动发现请求拦截成 404。打开站点 **配置文件**，删掉或替换整块 `.well-known` 规则为下面的前缀匹配（建议同时去掉 `ssl_protocols` 里的 `TLSv1.1` 并把 `ssl_early_data` 改为 `off`，防止 POST 请求 0-RTT 重放）：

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

6. 访问 `https://mcp.example.com/readyz` 确认返回 `200`，再打开 `https://mcp.example.com/manage` 用 `ADMIN_GOOGLE_EMAILS` 中的管理员 Google 账号登录初始化。

#### 1Panel

1. 在宿主机准备部署目录并设置归属 UID/GID `1000:1000` 的数据目录与 `.env` 文件（不需下载源码）。

```sh
mkdir -p /opt/remote-command && cd /opt/remote-command
sudo install -d -m 0700 -o 1000 -g 1000 ./data
curl -fL https://github.com/91270/Remote.Command/releases/download/v0.7.2/remote-command-0.7.2-compose.yaml -o compose.yaml
cat <<'EOF' > .env && chmod 600 .env
PUBLIC_ORIGIN=https://mcp.example.com
GOOGLE_CLIENT_ID=你的_Web应用_Client_ID
GOOGLE_CLIENT_SECRET=你的_Client_Secret
ADMIN_GOOGLE_EMAILS=owner@example.com
TRUST_PROXY=1
GATEWAY_BIND_IP=127.0.0.1
EOF
```

2. 进入 1Panel「容器 → 编排 → 创建编排」，选用上面目录的 `compose.yaml` 与 `.env` 启动容器（也可直接在 1Panel 面板表单粘贴 [compose.yaml](compose.yaml) 内容并填入相同的环境变量）。如果后续第 3 步让 OpenResty 与 Gateway 走 Docker 内网通信，把 `.env` 中的 `GATEWAY_BIND_IP` 删掉并同目录追加下面这份 `compose.override.yaml`。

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

3. 进入 1Panel「网站 → 创建网站 → 反向代理」，填入 `mcp.example.com` 并启用 HTTPS：
   - OpenResty 可访问宿主机 `127.0.0.1` 时，代理地址填 `http://127.0.0.1:8787`。
   - 上一步接入了 `1panel-network` 网络时，代理地址填 `http://gateway:8787`。

4. 打开该站点的「配置 → 反向代理 → 源文」，确认 `location /` 内包含下面四项配置（缺哪项补在里面），并确认没有静态规则拦截 `/.well-known/oauth-`。

```nginx
client_max_body_size 40m;
proxy_buffering off;
proxy_cache off;
proxy_read_timeout 65s;
```

5. 访问 `https://mcp.example.com/readyz` 确认返回 `200`，再打开 `https://mcp.example.com/manage` 用 `ADMIN_GOOGLE_EMAILS` 中的管理员 Google 账号登录初始化。

#### 离线部署与源码自建

服务器无法连接 GHCR 或 GitHub 时，先在有网络的电脑从 [GitHub Releases](https://github.com/91270/Remote.Command/releases/tag/v0.7.2) 下载 `remote-command-0.7.2-deploy.tar.gz`；使用离线镜像而非本机编译时，顺带下载 `remote-command-0.7.2-gateway-linux-amd64.tar.gz` 并传到服务器。

1. 在服务器解压完整部署包并准备权限为 `1000:1000` 的 `./data` 目录。

```sh
mkdir -p remote-command && cd remote-command
tar -xzf /path/to/remote-command-0.7.2-deploy.tar.gz --strip-components=1
sudo install -d -m 0700 -o 1000 -g 1000 ./data
```

2. 从包内模板生成 `.env` 并写入必填环境变量。

```sh
cp deploy/production.env.example .env && chmod 600 .env
```

编辑 `.env` 确认至少填好以下六项：

```dotenv
PUBLIC_ORIGIN=https://mcp.example.com
GOOGLE_CLIENT_ID=你的_Web应用_Client_ID
GOOGLE_CLIENT_SECRET=你的_Client_Secret
ADMIN_GOOGLE_EMAILS=owner@example.com
TRUST_PROXY=1
GATEWAY_BIND_IP=127.0.0.1
```

3. 导入离线镜像（或直接从当前源码目录构建镜像）并用 `--pull never` 启动容器。

```sh
# 选项 A：导入已下载的离线 Gateway 镜像
docker image load -i /path/to/remote-command-0.7.2-gateway-linux-amd64.tar.gz

# 选项 B：无离线镜像包时从当前源码构建（tag 保持与 compose.yaml 一致）
# docker build -t ghcr.io/91270/remote.command:latest .

docker compose up -d --pull never --wait
```

4. 把包内自带的 Nginx 配置复制到系统目录，替换域名和证书路径后重载服务。

```sh
sudo cp deploy/nginx/remote-command.conf /etc/nginx/conf.d/remote-command.conf
# 编辑 /etc/nginx/conf.d/remote-command.conf 修改 server_name 与证书路径
sudo nginx -t && sudo systemctl reload nginx
```

5. 检查服务可用性。装有 Node.js 24+ 时可以直接跑包内自检脚本 `node scripts/verify-deploy.mjs --require-loopback`，没有 Node.js 可运行 `curl -fsS https://mcp.example.com/readyz` 确认返回 `200`。随后打开 `https://mcp.example.com/manage` 用管理员 Google 账号登录初始化。

---

### 安装并配对 Agent

最省心的做法是在浏览器登录 `https://mcp.example.com/manage`，点击右上角 **「添加设备」**，页面会生成带有你实际域名的专属安装命令（Windows 还可直接下载 `remote-windows.cmd` 双击运行）。

也可以在目标电脑直接运行下面对应系统的一键脚本（脚本会自动检测或下载便携版 Node.js 24，并安装同版本 Agent）：

- **Windows (PowerShell)**
  ```powershell
  irm https://mcp.example.com/install.ps1 | iex
  ```
- **macOS / Linux (Bash)**
  ```sh
  curl -fsSL https://mcp.example.com/install.sh | bash
  ```

首次启动会生成本机配对码并在浏览器打开确认页（无桌面环境可加 `--no-browser`），在网页端选好设备能力范围和审批模式点击授权，终端随即显示已连接与在线状态。常用附加参数有三个：

- `--workspace /path/to/dir` 指定工作区（不填默认使用当前目录，若在 `$HOME` 或根目录执行则自动回退到 `~/RemoteCommand-Workspace`）
- `--install-service` 配对成功后直接注册为当前用户的后台常驻服务
- `--no-browser` 只打印配对地址而不弹出浏览器

安装器会先在暂存目录装好依赖并核对启动，再切换生效。若中途断网或失败，重跑同一条命令即可清理残缺目录并重试，已有的配对凭证和策略不会丢失。安装完成后可在任意终端使用固定入口 `~/.remote-command/bin/remote-command status`（Windows 为 `%USERPROFILE%\.remote-command\bin\remote-command.cmd status`）查看运行版本、配对设备和服务状态。

<details>
<summary>手动离线安装（机器已安装 Node.js 24–26）</summary>

从 [GitHub Releases](https://github.com/91270/Remote.Command/releases) 下载 `remote-command-0.7.2.tgz` 后运行以下命令完成配对和启动：

```sh
npx --yes --ignore-scripts --package=./remote-command-0.7.2.tgz remote-command remote
```

</details>

> [!TIP]
> 最小化 Debian 系统需安装 `procps`，`write_pdf` 的 Markdown 转 PDF 功能依赖本机 Chrome 或 Chromium。如果希望用操作系统级隔离限制 `exec` 命令，可使用非 root 容器模板运行 Agent，详见 [Agent 容器强隔离指南](docs/agent-isolation.md)（[English](docs/agent-isolation.en.md)）。

---

### 接入 ChatGPT / Codex

1. 在 ChatGPT 网页端或 Codex 添加 MCP Server URL：`https://mcp.example.com/mcp`。
2. 认证方式选 **OAuth**，客户端会自动读取 `/.well-known/oauth-*` 并通过 `/oauth/register` 完成动态客户端注册（DCR），无需手动填写 Client ID 或回调地址。
3. 页面跳到 Gateway 授权页后，使用你的 Google 账号确认授权。
4. 回到对话试着让 AI 调用 `list_devices`（或直接问「列出我的设备」），只有一台在线设备时会自动选中；多台设备可通过 `select_device` 切换。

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

下表列出 `remote-command remote` 的常用参数。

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

**使用一键启动器**（自动检测 Node.js 24–26，缺失时按官方 SHA-256 下载便携版并编译启动）。

```sh
# macOS / Linux
./launch.sh agent.local.json
```

```powershell
# Windows PowerShell
.\launch.ps1 agent.local.json
```

**手动编译与运行**（已安装 Node.js 24–26）。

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
