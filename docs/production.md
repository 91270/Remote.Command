[中文](production.md) · [English](production.en.md)

# Remote.Command 生产部署与运维指南

本文档面向单实例或多租户生产环境部署，涵盖 **Gateway 首次部署（Google OIDC + Docker Compose + HTTPS）、离线镜像导入、版本升级与回退、构建发布、Agent 后台服务托管、在线备份恢复与日常巡检**。本地开发环境搭建请见 [开发环境指南](development.md)。

> [!NOTE]
> 宿主机 Nginx（或反代边缘）负责公网域名和 HTTPS TLS 终止；Gateway 使用 GitHub Container Registry（GHCR）上的官方容器镜像，监听 `8787`。SQLite 状态与轮转日志存放在 Compose 的 `volumes.source` 宿主机目录（默认 `./data`）。

---

## 1. 首次部署

先根据你的环境选择对应的部署方式。直接拉取 GHCR 官方镜像时只需要单个 `compose.yaml`（约 2.6 KB），不需要下载源码压缩包。

| 部署方式 | 所需文件 | 说明 |
| --- | --- | --- |
| **Docker Compose + 原生 Nginx** | `remote-command-0.7.2-compose.yaml` + Nginx 站点配置 | 宿主机直接跑 Docker Compose 和 Nginx |
| **宝塔面板 / 1Panel** | 单个 `compose.yaml`（可直接粘贴内容） | 在面板导入 Compose 编排并配置图形化反代 |
| **离线镜像 / 源码自建** | `remote-command-0.7.2-deploy.tar.gz` + 离线镜像包 | 无外网、自建镜像或需运行 `verify-deploy.mjs` / `backup.mjs` 时选用，见第 2 节与第 6 节 |
| **本地开发联调** | 仓库源码 + Cloudflare Tunnel | 无公网服务器调试见 [开发环境指南](development.md) |

### 1.1 架构与前置准备

准备一台已安装 **Docker Engine / Docker Compose** 与 **Nginx**（或等效 HTTPS 反向代理）的 Linux 服务器：

- 将一个独立生产域名（如 `mcp.example.com`，**建议与开发测试子域名分开**）解析到该服务器。
- 为宿主机 Nginx 申请并配置好 TLS 证书（例如 Let's Encrypt），确保公网统一通过 HTTPS `443` 访问。

### 1.2 配置生产环境 Google OAuth 2.0

Gateway 已统一采用 **Google OIDC** 鉴权，不再使用本地账号密码，启动前需要准备好 Google OAuth 凭证。

1. 在 [Google Cloud Console](https://console.cloud.google.com/) 进入 **Google Auth Platform**（`https://console.cloud.google.com/auth`）。
   - **建议为生产环境单独新建 Web 应用 OAuth Client**（与本地开发客户端隔离）。
2. 在 **客户端（Clients）→ 创建客户端（Web 应用）** 中填写：
   - **已获授权的重定向 URI（Authorized redirect URIs）**：精确填写（无尾部斜杠）：
     ```text
     https://mcp.example.com/auth/google/callback
     ```
3. 记录 **`Client ID`** 与 **`Client Secret`**。
4. **目标群体（Audience）状态选择**：
   - **仅限自己或固定白名单成员使用**：保持 **测试（Testing）** 状态，把允许登录的 Gmail 加入 **Test users（测试用户）**，无需提交 Google 审核。
   - **需面向任意公众 Google 账号开放**：在 Google Auth Platform 完善 **Branding（品牌信息、域名验证与隐私政策链接）** 后点击发布到 **In Production**；本项目仅请求基础非敏感 scope（`openid email profile`）。

### 1.3 Docker Compose + 原生 Nginx 部署

1. 创建部署目录、下载单个 `remote-command-0.7.2-compose.yaml` 并准备好归属容器用户 UID/GID `1000:1000` 的数据目录（如果 GHCR 镜像为私有，先用具备 `read:packages` 权限的账号执行 `docker login ghcr.io`）。

```sh
mkdir -p remote-command && cd remote-command
curl -fL https://github.com/91270/Remote.Command/releases/download/v0.7.2/remote-command-0.7.2-compose.yaml -o compose.yaml
sudo install -d -m 0700 -o 1000 -g 1000 ./data
```

2. 创建受保护的 `.env` 文件并填入必填环境变量（完整可选变量说明见 [1.6 常用环境变量与初始化策略说明](#16-常用环境变量与初始化策略说明) 与 [deploy/production.env.example](../deploy/production.env.example)）。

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

3. 启动 Gateway 容器并查看启动日志，确认无缺少环境变量报错（容器会在 `./data` 初始化 `gateway.sqlite` 与权限 `0600` 的 `.owner_key` 等凭据）。

```sh
docker compose up -d --wait
docker compose logs --tail 50 gateway
```

4. 下载 [Nginx 站点示例](../deploy/nginx/remote-command.conf) 到宿主机 Nginx 站点目录（如 `/etc/nginx/conf.d/remote-command.conf`），替换其中的 `server_name`、`ssl_certificate` 与 `ssl_certificate_key` 后重载服务。

```sh
sudo curl -fL https://raw.githubusercontent.com/91270/Remote.Command/v0.7.2/deploy/nginx/remote-command.conf -o /etc/nginx/conf.d/remote-command.conf
# 编辑 /etc/nginx/conf.d/remote-command.conf 修改域名与证书路径
sudo nginx -t && sudo systemctl reload nginx
```

   手动编写 Nginx 配置时须包含以下参数：`client_max_body_size 40m;`（匹配 Gateway 的 40 MiB 同步体积上限）、`proxy_buffering off;`、`proxy_cache off;`、`proxy_read_timeout 65s;`（防止 25 秒 `/device/sync` 长轮询在 60 秒默认超时断连），并透传 `Host`、`X-Forwarded-Proto`、`X-Forwarded-For` 与 `X-Real-IP` 请求头。

5. 验证 `curl -fsS http://127.0.0.1:8787/readyz` 与 `curl -fsS https://mcp.example.com/readyz` 均返回 `200`，确认 `https://mcp.example.com/.well-known/oauth-protected-resource/mcp` 返回的 `resource` 为 `https://mcp.example.com/mcp`，随后打开 `https://mcp.example.com/manage` 用 `ADMIN_GOOGLE_EMAILS` 中的管理员 Google 账号登录初始化。

### 1.4 宝塔面板（BT / aaPanel）部署

1. 创建部署目录并准备好归属 UID/GID `1000:1000` 的 `./data` 目录与 `.env` 文件（同机使用宝塔 Nginx，保留 `GATEWAY_BIND_IP=127.0.0.1`）。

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

2. 下载单个 `remote-command-0.7.2-compose.yaml` 并启动 Gateway 容器（也可以在宝塔「Docker → 编排」直接粘贴 [compose.yaml](../compose.yaml) 内容并引用上面的 `.env`，不需下载源码）。

```sh
curl -fL https://github.com/91270/Remote.Command/releases/download/v0.7.2/remote-command-0.7.2-compose.yaml -o compose.yaml
docker compose up -d --wait
docker compose logs --tail 50 gateway
```

3. 在宝塔「网站」新建纯静态站点填入 `mcp.example.com`（不需 PHP），申请并开启 SSL 证书。

4. 进入该站点的「反向代理 → 添加反向代理」，目标 URL 填 `http://127.0.0.1:8787`。保存后打开该反代规则的 **配置文件**，在 `location` 内补齐以下四项参数：

```nginx
client_max_body_size 40m;
proxy_buffering off;
proxy_cache off;
proxy_read_timeout 65s;
```

5. 宝塔默认站点配置通常带有 `location /.well-known { allow all; }` 或 `location ~ \.well-known` 静态规则，会拦截 OAuth 自动发现请求并返回 404。打开站点 **配置文件**，将其替换为下面的前缀转发块（建议同时将 `ssl_protocols` 收紧为 `TLSv1.2 TLSv1.3;` 并关闭 `ssl_early_data off;`，避免 POST 接口遭遇 0-RTT 重放）：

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

### 1.5 1Panel 部署

1. 在宿主机准备部署目录、归属 UID/GID `1000:1000` 的 `./data` 目录、`compose.yaml` 与 `.env` 文件（不需下载源码）。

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

2. 在 1Panel「容器 → 编排 → 创建编排」导入 `/opt/remote-command` 中的 `compose.yaml` 与 `.env`（或直接在 1Panel 面板表单粘贴 [compose.yaml](../compose.yaml) 与对应环境变量）。如果第 3 步让 OpenResty 与 Gateway 走 Docker 内网通信，把 `.env` 中的 `GATEWAY_BIND_IP` 删掉并同目录新增 `compose.override.yaml`：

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

3. 进入「网站 → 创建网站 → 反向代理」填写 `mcp.example.com` 并启用 HTTPS：
   - OpenResty 可访问宿主机 `127.0.0.1` 时，反代上游填 `http://127.0.0.1:8787`。
   - 通过第 2 步接入 `1panel-network` 网络时，反代上游填 `http://gateway:8787`。

4. 打开「配置 → 反向代理 → 源文」，确认 `location /` 内包含 `client_max_body_size 40m;`、`proxy_buffering off;`、`proxy_cache off;`、`proxy_read_timeout 65s;`，并确认没有静态规则拦截 `/.well-known/oauth-`。

5. 访问 `https://mcp.example.com/readyz` 确认返回 `200`，打开 `https://mcp.example.com/manage` 用 `ADMIN_GOOGLE_EMAILS` 中的管理员 Google 账号登录初始化。

### 1.6 常用环境变量与初始化策略说明

- **`ADMIN_GOOGLE_EMAILS`（强烈建议填写）**：指定允许初始化注册首个管理员的 Google 邮箱（多个用英文逗号分隔）。配置后，空库状态下其他 Google 账号登录将被 `403` 拦截；若留空，首个完成 Google 登录的人成为管理员。
- **`TRUST_PROXY=1`**：容器运行在 Nginx、宝塔或 1Panel 反向代理之后时开启，确保速率限制器依据 `X-Forwarded-For` / `X-Real-IP` 识别真实来源 IP。
- **`GATEWAY_DATA_DIR`（可选）**：默认挂载当前目录下的 `./data`；如需存放到独立磁盘路径，可在 `.env` 中指定（如 `GATEWAY_DATA_DIR=/srv/remote-command/data`），同样需要 UID/GID `1000:1000` 权限。
- **端口绑定与通用容器化反代覆盖**：
  - 默认 `compose.yaml` 绑定 `0.0.0.0:8787`，请配合防火墙禁止公网直接访问 `8787` 端口；同机反代在 `.env` 设置 `GATEWAY_BIND_IP=127.0.0.1` 收紧到本机回环。
  - 若使用 Caddy、Traefik 或 Nginx Proxy Manager 等容器反代与 Gateway 共享 Docker 网络，新建 `compose.override.yaml` 关闭宿主机端口暴露并接入反代网络（反代上游指向 `http://gateway:8787`）：
    ```yaml
    services:
      gateway:
        ports: !reset []
        networks:
          - proxy_net
    networks:
      proxy_net:
        external: true
    ```
- **`MCP_ICON_URL`（可选）**：Gateway 默认内置品牌图标并对外提供 `/icon.png`、`/favicon.svg`、`/favicon.ico` 与 MCP `serverInfo.icons`；如需覆盖为自定义 HTTPS 图标地址，在 `.env` 设置 `MCP_ICON_URL=https://cdn.example.com/icon.png`（实际展示效果同时取决于 ChatGPT 等客户端策略）。
- **OAuth DCR**：ChatGPT 与 Codex 会通过 `/.well-known/oauth-*` 与 `/oauth/register` 自动完成动态客户端注册，不需手动配置静态 `OAUTH_CLIENT_ID` 或 `OAUTH_REDIRECT_URIS`。
- **确认注册策略并接入设备**：首次登录 `/manage` 后，进入 **成员与邀请** 设置新用户注册模式（默认 `invite_only` 仅凭管理员生成的邀请码注册，也可改为 `closed` 或 `open`），再按 [README 安装并配对 Agent](../README.md#安装并配对-agent) 在目标电脑接入设备并在 ChatGPT 添加 `https://mcp.example.com/mcp`。

---

## 2. 离线镜像与源码自建

### 使用完整部署包与离线镜像包（无外网环境）

1. 在有网络的电脑从 [GitHub Releases](https://github.com/91270/Remote.Command/releases/tag/v0.7.2) 下载 `remote-command-0.7.2-deploy.tar.gz` 与 `remote-command-0.7.2-gateway-linux-amd64.tar.gz`，上传到目标服务器后解压部署包并准备 `./data`：

```sh
mkdir -p remote-command && cd remote-command
tar -xzf /path/to/remote-command-0.7.2-deploy.tar.gz --strip-components=1
sudo install -d -m 0700 -o 1000 -g 1000 ./data
```

2. 复制环境变量模板并写入必填项：

```sh
cp deploy/production.env.example .env && chmod 600 .env
# 编辑 .env 填入 PUBLIC_ORIGIN、GOOGLE_CLIENT_ID、GOOGLE_CLIENT_SECRET、ADMIN_GOOGLE_EMAILS、TRUST_PROXY=1、GATEWAY_BIND_IP=127.0.0.1
```

3. 导入离线 `linux/amd64` 镜像（导入后的本地 tag 须与 `compose.yaml` 中 `image:` 一致）并用 `--pull never` 启动：

```sh
docker image load -i /path/to/remote-command-0.7.2-gateway-linux-amd64.tar.gz
docker compose up -d --pull never --wait
```

4. 复制包内 [Nginx 站点模板](../deploy/nginx/remote-command.conf) 到宿主机并重载：

```sh
sudo cp deploy/nginx/remote-command.conf /etc/nginx/conf.d/remote-command.conf
# 编辑域名与证书路径后检验并重载
sudo nginx -t && sudo systemctl reload nginx
```

5. 如果宿主机装有 Node.js 24+，可在部署目录运行包内自检脚本 `node scripts/verify-deploy.mjs --require-loopback` 检查配置、端口、HTTPS 与回调路由（无 Node.js 可用 `curl -fsS https://mcp.example.com/readyz`），再访问 `https://mcp.example.com/manage` 完成管理员初始化。

### 从源码目录直接构建

维护者在源码根目录或解压 `deploy.tar.gz` 后的目录直接构建本地镜像，将测试环境 `compose.yaml` 的 `image:` 设为 `remote-command:local`（或保留与 `compose.yaml` 一致的版本标签）后启动：

```sh
docker build -t remote-command:local .
docker compose up -d --pull never --wait
```

---

## 3. 升级与回退

1. **备份先行**：升级前执行在线备份并校验备份文件（见第 6 节），同时保留现用镜像标签、Compose 配置、`.env` 和密钥文件。
2. **更新镜像**：默认 `compose.yaml` 已使用 `:latest` 跟踪最新稳定版；保持同一个宿主机 `./data` 目录与 `.env`，直接执行拉取并重建即可（如需锁定或回退到指定版本，可将 `compose.yaml` 中的 `image:` 改为具体版本号如 `:0.7.2`）：

```sh
docker compose pull && docker compose up -d --wait
```

3. **升级验收**：等待 `/readyz` 返回成功、检查 `/manage` Google 登录状态正常，并在 ChatGPT 中对已配对设备执行一次读取、一次需本机确认的操作和一次后台任务，核对结果正常。
4. **回退处理**：需要回退数据时，将升级前的 SQLite 快照恢复到新数据库路径（见第 6 节），并恢复对应镜像版本与 Compose 配置。

---

## 4. 构建、升版与发布产物

维护者在升级版本号时，可运行一键升版脚本同步所有清单、锁文件与双语文档（`--check` 仅校验是否一致）：

```sh
npm run version:bump -- <version>
npm run version:bump -- --check
```

从源码生成完整发布产物需要 **Node.js 24–26**、`npm` 与 `tar`；附加 `--with-image` 时还需本机安装 Docker（若本机已通过 Buildx 构建镜像，可追加 `--prebuilt-image <tag>` 跳过重复构建）：

```sh
npm run package:release -- --with-image
cd releases
shasum -a 256 -c remote-command-<version>-SHA256SUMS
```

将新版本合入 `main` 分支后，**CI & Release** 工作流在全部测试与部署全链路校验通过后会自动打包发布（当 `refs/tags/v<version>` 尚不存在时）：将 Gateway 镜像推送至 GHCR（纯三段式稳定版 `X.Y.Z` 会同时推送 `:<version>` 与 `:latest` 标签，预发布版仅推送 `:<version>`），并在 GitHub Release 上传独立 Compose 文件、Agent 安装包、部署包、离线镜像与 SHA-256 清单；也可手动触发 **CI & Release** 进行试运行打包或补发。

---

## 5. Agent 安装与后台服务托管

### 一键安装并启用后台常驻（推荐）

首次通过 Gateway 安装脚本或 CLI 接入设备时，可直接附加 `--install-service`（Windows PowerShell 使用 `?service=1`），在配对完成后自动安装并启动当前用户级后台常驻服务，并打印可用的启停与状态管理命令：

```sh
# macOS / Linux
curl -fsSL https://mcp.example.com/install.sh | bash -s -- --install-service

# 或在已安装 CLI 中执行
remote-command remote --gateway https://mcp.example.com --install-service
```

```powershell
# Windows：在控制台「添加设备」下载 remote-windows.cmd 双击运行，或执行以下 PowerShell（自动创建桌面快捷方式可选 ?shortcut=1）
irm 'https://mcp.example.com/install.ps1?service=1' | iex
# 或下载双击安装器：https://mcp.example.com/install/remote-windows.cmd?service=1
```

### 手动解包与独立服务注册

将 Agent 解包到当前用户管理的固定目录并按锁文件安装依赖，也可手动注册为系统用户级后台服务（开机/登录自启）：

### macOS / Linux

```sh
rcm_client="$HOME/.remote-command/client"
mkdir -p "$rcm_client"
tar -xzf /path/to/remote-command-<version>.tgz -C "$rcm_client" --strip-components=1
(cd "$rcm_client" && npm ci --omit=dev --ignore-scripts)

# 1. 先在前台完成首次交互式配对（用你的 Google 账号完成确认），成功后按 Ctrl+C 退出
node "$rcm_client/dist/remote-cli.js" remote

# 2. 注册并启动后台服务（若使用自定义配置路径，请替换最后一个参数）
node "$rcm_client/dist/remote-cli.js" service install "$HOME/.remote-command/agent.json"
```

### Windows（PowerShell）

在固定目录中使用 `tar.exe` 解包并执行相同的 `npm ci --omit=dev --ignore-scripts`，随后使用 `node` 调用解包目录下的 `dist\remote-cli.js` 完成配对与 `service install`。

### 平台服务机制与管理命令

| 平台 | 后台服务机制 | 前置要求 |
| --- | --- | --- |
| **macOS** | `LaunchAgent` | 当前用户会话 |
| **Linux** | `systemd` 用户服务 | 可用的 `systemd --user` 会话 |
| **Windows** | Task Scheduler（当前用户登录触发） | 桌面版 PowerShell 与当前用户任务写入权限 |

- **服务子命令与固定入口**：`service` 支持 `install`、`render`、`status`、`start`、`stop`、`remove`，均需传入安装时使用的配置文件路径；同时安装器会维护固定启动入口（macOS / Linux 为 `~/.remote-command/bin/remote-command`，Windows 为 `%USERPROFILE%\.remote-command\bin\remote-command.cmd`），可执行 `~/.remote-command/bin/remote-command status` 或 `remote-command --version` 查看实际运行版本与服务状态。安装失败中断时直接重跑原安装命令即可保留配对、工作区和本机策略继续完成。
- **平滑升级与失败回滚**：已安装的客户端可直接执行 `~/.remote-command/bin/remote-command upgrade`（或先 `--check` 检查），升级会在暂存目录完成 `npm ci` 与启动自检后再替换并重启服务；若新版启动失败或服务健康检查不通过，会自动回滚服务、固定入口与运行版本并保留所有配对与本机策略。
- **安全与运行说明**：后台服务的身份、日志与敏感操作审批均归属当前操作系统用户，并遵循系统睡眠设置；退出配对或撤销设备后后台 Agent 会自动停止。

### 本机日志、预览开关与清理

- **默认只记录运行信息**：交互式前台终端会显示脱敏后的参数与输出预览；但启用 `--log-file`（或配置 `"logToFile": true`）写入磁盘日志，以及使用 `--service` 后台常驻运行（输出可能进入系统日志如 `systemd` journal）时，**默认仅保存时间戳、`taskId`、工具名、终态状态、耗时及断线重连等排障元数据**，不将命令正文、参数或执行结果写入持久日志，避免本机日志保留时间长于 Gateway 的 30 分钟正文清理周期。
- **显式开启与关闭预览落盘**：确需在持久日志中保存脱敏任务预览时，可在启动命令附加 `--log-task-previews`，或在 `agent.json` 中设置 `"logTaskPreviews": true`；要恢复默认不记正文，去掉该配置项、设为 `false`，或直接附加 `--no-log-task-previews`（命令行优先覆盖配置）。
- **日志位置与轮转**：开启 `--log-file` 时，轮转日志保存在配置 `stateDir` 下的 `logs/YYYYMMDD-HHmm.log`（默认 `~/.remote-command/device/logs/`），权限 `0600`，单文件上限 10 MiB、最多保留 5 个分片。
- **手动清理**：如需立即清空历史文件日志，停止 Agent 后删除 `<stateDir>/logs/*.log` 即可（仅包含事件与指标的 `client-events.jsonl` 同样不含任务正文，位于 `<stateDir>/`）。

---

## 6. 在线备份与恢复演练

备份文件包含用户、设备配对、审计历史以及尚未过期的近期工具结果，请仅限管理员读写，并在异机保留加密副本。Gateway 默认在任务结束 **30 分钟**（`RCM_RESULT_TTL_MINUTES`）后自动清空任务正文（`args` / `output` / `mcp_result`），缩短正文在备份中的保留时间。SQLite 快照之外，还需单独备份 `.env`、`data/.owner_key`、Compose 和 Nginx 配置。

### 在线备份与校验

在部署目录执行以下命令。从容器在线导出 SQLite 快照，校验通过后原子写入最终备份文件，已有同名文件会保留：

```sh
(
  umask 077
  backup=/private/backups/rcm-$(date +%F).sqlite
  temporary=$(mktemp "$backup.XXXXXX") || exit
  trap 'rm -f -- "$temporary"' EXIT
  docker compose exec -T gateway node dist/admin.js backup > "$temporary" &&
    docker compose exec -T gateway node dist/admin.js verify-backup < "$temporary" &&
    ln -T -- "$temporary" "$backup"
)
```

### 恢复流程

为避免覆盖现网数据，恢复操作会写入**新的数据库路径**（目标文件若已存在将拒绝恢复，中断后可使用同一快照重试）：

```sh
# 1. 将备份导入新路径
docker compose run --rm --no-deps -T -e STATE_DB=/data/gateway-recovered.sqlite gateway \
  node dist/admin.js restore < /private/backups/rcm-YYYY-MM-DD.sqlite
```

2. 在维护窗口给 Compose 的 `gateway.environment` 增加 `STATE_DB: /data/gateway-recovered.sqlite`，然后重启 Gateway：

```sh
docker compose up -d --wait gateway
```

> [!IMPORTANT]
> 恢复操作会保留用户账号、已完成调用的结果与审计记录，但会**清除所有登录会话、OAuth 会话和待用邀请**，将所有设备标为已撤销、进行中的任务标为已中断。恢复完成后请重新通过 Google 登录 `/manage`、重新配对设备并重新授权 ChatGPT，同时检查原设备是否有旧进程仍在运行。

---

## 7. 日常巡检清单

| 检查项 | 验证方式与说明 |
| --- | --- |
| **服务健康** | `/healthz`（存活）与 `/readyz`（数据库可访问）均返回 `200`。`/manage` 设备页顶部展示公开的 Gateway 健康状态胶囊；管理员可在「管理后台 → 系统健康」卡片或 `GET /manage/api/admin/health`（非管理员返回 `403`）查看事件循环延迟（p50/p99）、在线设备与长轮询等待连接数、进程内存、SQLite 主库/WAL 体积及限流拦截命中计数。 |
| **HTTPS 与 OAuth** | 确认 TLS 证书有效，`/.well-known/oauth-protected-resource/mcp` 指向你的 HTTPS Gateway，且 `/auth/google/start` 能正常重定向到 Google 授权页。 |
| **日志与磁盘** | 执行 `docker compose logs --tail 100 gateway`，查看限流或上游 OIDC 错误；检查宿主机 Nginx 日志与备份磁盘空间。 |
| **数据保留策略** | 终态任务正文（`args` / `output` / `mcp_result`）默认保留 **30 分钟**（`RCM_RESULT_TTL_MINUTES`，设为 `0` 可关闭提前清理），到期后仅保留任务元数据（默认 **7 天**，`RCM_TASK_RETENTION_DAYS`）；脱敏用量元数据（`usage_events`，不含参数与输出正文）默认保留 **210 天**以支撑近 6 个月趋势统计，审计日志默认保留 **90 天**（`RCM_AUDIT_RETENTION_DAYS`），DCR 注册客户端默认保留 **30 天**（`RCM_DCR_CLIENT_TTL_DAYS`），均可在环境配置中调整。 |
| **长轮询与背压策略** | `/device/sync` 默认启用 **HTTP Long Polling**（`RCM_LONG_POLL_MS=25000`，兼容旧版短轮询 Agent），Gateway 同步等待窗口默认 **15 秒**（`RCM_SYNC_WAIT_MS=15000`），长任务执行租约默认 **6 分钟**并由 Agent 自动续期（`RCM_TASK_LEASE_MS=360000`）；多租户按用户默认并发上限 `RCM_MAX_USER_ACTIVE=8`、排队上限 `RCM_MAX_USER_WAITING=128`。 |
| **租户限流与安装包分流** | Gateway 按用户限制 `/mcp`（`RCM_MCP_RATE_LIMIT_PER_MIN=600`）和 `/manage/api/*`（`RCM_DASHBOARD_RATE_LIMIT_PER_MIN=180`）每分钟请求数，超限返回 `429 Retry-After`。设置 `INSTALL_TGZ_URL` 后 `/install/agent.tgz` 直接返回 `302` 跳转到外部 CDN/对象存储，不占业务带宽。 |
| **月度软配额告警** | 可选配置 `RCM_MONTHLY_SOFT_QUOTA`（正整数；未配置或 `0` 表示关闭）。当月调用量达到 **80%** 阈值时，`/manage` 控制台与 `who_am_i` 工具将返回非阻断软告警（默认不阻断任何自建工具调用）。 |
| **Free / Pro 套餐与兑换码** | 普通用户默认为 **Free（10,000 次有效设备调用/月，每月 1 日 00:00 UTC 重置）**；到达设备并完成执行的工具/资源调用计 1 次，控制工具与失败超时不计次。达 80% 返回提醒，达 100% 暂停新设备调用（保持设备配对不断开，`who_am_i` / `list_devices` 仍可用）。用户可在 `/manage`「套餐与计费」输入 **Pro 兑换码**（月卡/季卡/年卡/永久卡）自助升级，限时 Pro 到期自动降级回 Free。 |
| **管理员后台治理** | `role = admin` 账号登录 `/manage` 后可使用专属「管理后台」分组（全站概览、用户与套餐、邀请码与兑换码、全站设备与审计、系统策略），支持用户启停、强制踢下线、一键调整套餐/单用户配额、批量生成与作废邀请码/Pro 兑换码、跨租户紧急撤销设备以及在线调整注册策略、Free 默认配额与正文保留时长（所有 `/manage/api/admin/*` 接口对非管理员返回 `403`）。 |
| **紧急撤销与诊断** | 控制台 `/manage` 可按用户撤销单台设备、全部设备或 OAuth 授权，管理员还可停用异常成员账号；离线设备卡片内置排查指引（含 `remote-command status` 与 `remote-command remote --report` 复制命令），客户端执行 `remote --report` 会输出 `[PASS]` / `[WARN]` / `[FAIL]` 终端自检摘要与修复建议，并同步导出脱敏诊断包。 |

真实域名生产验收应验证外网 TLS 证书与真实 Google OIDC 登录流程，并用真实 ChatGPT 账号分别完成读取、本机审批及后台任务查询，同时完成一次备份恢复演练。当前已验证环境与待测项见 [验收记录](verification.md)。
