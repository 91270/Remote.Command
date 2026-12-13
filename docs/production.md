[中文](production.md) · [English](production.en.md)

# Remote.Command 生产部署与运维指南

本文档适用于生产环境部署与日常运维，涵盖首次部署（Google 登录配置、Docker Compose 与反向代理）、离线部署、升级回退、构建发布、设备后台服务管理、在线备份恢复以及日常巡检。本地联调请参考 [本地开发指南](development.md)。

> [!NOTE]
> 反向代理（Nginx、宝塔或 1Panel）负责公网域名与 HTTPS 证书终止；Gateway 容器监听 `8787` 端口，数据库与日志保存在挂载的数据目录中（默认为当前目录下的 `./data`）。

**快速跳转**：[首次部署](#1-首次部署) · [离线镜像与自建](#2-离线镜像与源码自建) · [升级与回退](#3-升级与回退) · [构建发版](#4-构建升版与发布) · [设备服务与日志](#5-设备端安装后台服务与本机日志) · [备份与恢复](#6-在线备份与恢复演练) · [日常巡检](#7-日常巡检清单)

---

## 1. 首次部署

先根据服务器环境选择部署方式。前三种方式直接拉取 GHCR 官方镜像，仅需单个 `compose.yaml`（约 2.6 KB），无需下载源码；离线环境或需自行编译镜像、执行离线自检脚本时选用第 2 节的部署包。

| 部署方式 | 所需文件 | 说明 |
| --- | --- | --- |
| **Docker Compose + 原生 Nginx** | `remote-command-0.8.1-compose.yaml` + Nginx 配置 | 适合直接使用命令行管理 Docker 与 Nginx 的 Linux 服务器 |
| **宝塔面板 / 1Panel** | 单个 `compose.yaml` | 适合在面板导入编排并配置图形化反向代理 |
| **离线镜像 / 源码自建** | `remote-command-0.8.1-deploy.tar.gz` + 离线镜像包 | 无外网环境或需本地构建镜像时选用 |
| **本地开发联调** | 仓库源码 + Cloudflare Tunnel | 无公网服务器调试见 [本地开发指南](development.md) |

### 1.1 前置准备

准备一台已安装 Docker Compose 与 Nginx（或等效 HTTPS 反向代理）的 Linux 服务器：

- 将独立的生产域名（例如 `mcp.example.com`，建议与开发环境子域名分开）解析到服务器。
- 为反向代理配置受信任的 TLS 证书，确保公网统一通过 HTTPS `443` 端口访问。

### 1.2 配置 Google 登录凭证

控制台统一使用 Google 账号登录，启动 Gateway 前需提前准备好 Web 应用 OAuth 凭证：

1. 登录 [Google Cloud Console](https://console.cloud.google.com/)，进入 **Google Auth Platform**（`https://console.cloud.google.com/auth`）。
   - 建议为生产环境创建独立的 Web 应用 OAuth 客户端。
2. 在 **客户端 → 创建客户端（Web 应用）** 中填写授权回调地址（精确匹配、末尾不加斜杠）：
   ```text
   https://mcp.example.com/auth/google/callback
   ```
3. 保存生成的 **`Client ID`** 与 **`Client Secret`**。
4. 按实际开放范围设置 **目标群体** 状态：
   - **仅限本人或指定成员**：保持 **测试** 状态，将允许登录的 Gmail 添加至 **测试用户** 即可，无需提交 Google 审核。
   - **面向公开用户开放**：在 **品牌信息** 完善应用名称、域名验证与隐私政策链接后发布为正式状态（本项目仅申请 `openid email profile` 基础权限）。

### 1.3 Docker Compose + 原生 Nginx 部署

1. 创建部署目录、下载 `compose.yaml` 并配置数据目录权限（容器内以 UID/GID `1000:1000` 运行，若拉取私有镜像请先执行 `docker login ghcr.io`）：

```sh
mkdir -p remote-command && cd remote-command
curl -fL https://github.com/91270/Remote.Command/releases/download/v0.8.1/remote-command-0.8.1-compose.yaml -o compose.yaml
sudo install -d -m 0700 -o 1000 -g 1000 ./data
```

2. 新建 `.env` 文件并写入必填配置（全部变量见 [1.6 环境变量与初始化](#16-环境变量与初始化) 与 [deploy/production.env.example](../deploy/production.env.example)）：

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

3. 启动 Gateway 容器并查看日志确认启动正常（系统会在 `./data` 自动创建数据库与密钥文件）：

```sh
docker compose up -d --wait
docker compose logs --tail 50 gateway
```

4. 下载 [Nginx 站点模板](../deploy/nginx/remote-command.conf) 至站点配置目录，替换域名 `mcp.example.com` 与证书路径后重载 Nginx：

```sh
sudo curl -fL https://raw.githubusercontent.com/91270/Remote.Command/v0.8.1/deploy/nginx/remote-command.conf -o /etc/nginx/conf.d/remote-command.conf
sudo nginx -t && sudo systemctl reload nginx
```

自定义 Nginx 配置须包含 `client_max_body_size 40m;`、`proxy_buffering off;`、`proxy_cache off;`、`proxy_read_timeout 65s;`（保障 25 秒长轮询不被默认超时中断），并透传 `Host`、`X-Forwarded-Proto`、`X-Forwarded-For` 与 `X-Real-IP` 请求头。

5. 执行 `curl -fsS http://127.0.0.1:8787/readyz` 与 `curl -fsS https://mcp.example.com/readyz` 确认均返回 `200`，检查 `https://mcp.example.com/.well-known/oauth-protected-resource/mcp` 的 `resource` 为 `https://mcp.example.com/mcp`，最后访问 `https://mcp.example.com/manage` 完成管理员首次登录。

### 1.4 宝塔面板部署

1. 创建部署目录、数据目录与 `.env` 文件（保持 `GATEWAY_BIND_IP=127.0.0.1`）：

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

2. 下载 `compose.yaml` 并启动容器（也可直接在宝塔「Docker → 编排」粘贴 [compose.yaml](../compose.yaml) 内容并加载该 `.env`）：

```sh
curl -fL https://github.com/91270/Remote.Command/releases/download/v0.8.1/remote-command-0.8.1-compose.yaml -o compose.yaml
docker compose up -d --wait
docker compose logs --tail 50 gateway
```

3. 在宝塔「网站」新建纯静态站点（域名填 `mcp.example.com`，无需 PHP）并配置 SSL 证书。
4. 添加反向代理指向 `http://127.0.0.1:8787`，保存后打开反代 **配置文件**，在 `location` 内补全以下参数：

```nginx
client_max_body_size 40m;
proxy_buffering off;
proxy_cache off;
proxy_read_timeout 65s;
```

5. 在站点 **配置文件** 替换默认 `.well-known` 静态规则，避免拦截 OAuth 发现接口，同时确保关闭 `ssl_early_data` 并将 TLS 协议限定为 `TLSv1.2 TLSv1.3;`：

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

6. 验证 `https://mcp.example.com/readyz` 返回 `200` 后，登录 `https://mcp.example.com/manage` 完成初始化。

### 1.5 1Panel 部署

1. 创建部署目录、数据目录、`compose.yaml` 与 `.env` 文件：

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

2. 在 1Panel「容器 → 编排 → 创建编排」导入该目录配置。如 OpenResty 与 Gateway 通过容器内网互通，可删除 `.env` 中的 `GATEWAY_BIND_IP` 并在同目录新增 `compose.override.yaml`：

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
   - 经本机回环连接时，代理地址填 `http://127.0.0.1:8787`。
   - 接入 `1panel-network` 时，代理地址填 `http://gateway:8787`。
4. 在「配置 → 反向代理 → 源文」确认 `location /` 内包含 `client_max_body_size 40m;`、`proxy_buffering off;`、`proxy_cache off;` 与 `proxy_read_timeout 65s;`，且未拦截 `/.well-known/oauth-`。
5. 验证 `https://mcp.example.com/readyz` 返回 `200`，随后在 `https://mcp.example.com/manage` 登录初始化。

### 1.6 环境变量与初始化

- **`ADMIN_GOOGLE_EMAILS`（建议必填）**：指定允许激活首个管理员身份的 Google 邮箱，多个邮箱以英文逗号分隔。配置后，空库状态下其他邮箱登录会被 `403` 拒绝；留空时首个登录用户成为管理员。
- **`TRUST_PROXY=1`**：Gateway 运行在反向代理后方时开启，用于识别代理转发的客户端真实 IP。
- **`GATEWAY_DATA_DIR`（可选）**：默认使用同目录 `./data`；若需存放在独立磁盘路径（如 `GATEWAY_DATA_DIR=/srv/remote-command/data`），目录权限须属于 UID/GID `1000:1000`。
- **端口绑定与容器化反代**：
  - 默认 `compose.yaml` 绑定 `0.0.0.0:8787`，同机反代建议在 `.env` 设为 `GATEWAY_BIND_IP=127.0.0.1` 仅监听本机回环。
  - 若使用 Caddy、Traefik 等容器反代与 Gateway 共用 Docker 网络，可创建 `compose.override.yaml` 移除端口映射并接入同一网络，反代上游指向 `http://gateway:8787`：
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
- **`MCP_ICON_URL`（可选）**：Gateway 默认提供内置应用图标（`/icon.png`、`/favicon.svg`、`/favicon.ico`），如需自定义，可填写完整的 HTTPS 图标 URL。
- **OAuth 动态注册**：ChatGPT 等支持标准 OAuth 的客户端会自动通过 `/.well-known/oauth-*` 与 `/oauth/register` 完成注册，无需预配置静态 Client ID。
- **注册方式与接入设备**：管理员首次登录后，可在管理后台 **「系统设置」** 切换新用户注册方式（默认仅凭邀请码注册），并在 **「邀请兑换」** 生成注册邀请码；随后参考 [安装并配对设备](../README.md#安装并配对设备) 连接电脑与 AI 客户端。

---

## 2. 离线镜像与源码自建

### 使用部署包与离线镜像包

1. 在联网环境从 [GitHub Releases](https://github.com/91270/Remote.Command/releases/tag/v0.8.1) 下载 `remote-command-0.8.1-deploy.tar.gz` 与 `remote-command-0.8.1-gateway-linux-amd64.tar.gz` 上传至目标服务器，解压并准备数据目录：

```sh
mkdir -p remote-command && cd remote-command
tar -xzf /path/to/remote-command-0.8.1-deploy.tar.gz --strip-components=1
sudo install -d -m 0700 -o 1000 -g 1000 ./data
```

2. 复制模板生成 `.env` 并写入配置：

```sh
cp deploy/production.env.example .env && chmod 600 .env
```

3. 导入离线 `linux/amd64` 镜像（标签须与 `compose.yaml` 一致）并启动容器：

```sh
docker image load -i /path/to/remote-command-0.8.1-gateway-linux-amd64.tar.gz
docker compose up -d --pull never --wait
```

4. 安装并重载包内 Nginx 配置：

```sh
sudo cp deploy/nginx/remote-command.conf /etc/nginx/conf.d/remote-command.conf
sudo nginx -t && sudo systemctl reload nginx
```

5. 如服务器装有 Node.js 24+，可运行 `node scripts/verify-deploy.mjs --require-loopback` 检查配置、端口与回调路由（或执行 `curl -fsS https://mcp.example.com/readyz`），随后登录 `https://mcp.example.com/manage` 完成初始化。

### 从源码构建镜像

在源码目录或部署包目录构建本地镜像后，将 `compose.yaml` 中的 `image:` 设为 `remote-command:local` 启动：

```sh
docker build -t remote-command:local .
docker compose up -d --pull never --wait
```

---

## 3. 升级与回退

1. **升级前备份**：按第 6 节流程备份并校验 SQLite 快照，保留当前 `compose.yaml`、`.env` 与镜像版本记录。
2. **拉取并重启**：默认 `compose.yaml` 跟踪 `:latest` 稳定版；保持 `./data` 与 `.env` 不变执行升级（如需锁定或回退指定版本，将 `compose.yaml` 的 `image:` 改为具体标签如 `:0.8.1`）：

```sh
docker compose pull && docker compose up -d --wait
```

3. **升级检查**：确认 `/readyz` 返回 `200` 与 Google 登录正常后，在 ChatGPT 中完成一次读取操作与一次后台任务查询确认通道畅通。
4. **回退处理**：若需回退数据，按第 6 节将升级前快照恢复到新的数据库路径，并切回原镜像标签与配置文件。

---

## 4. 构建、升版与发布

更新版本号时运行统一升版脚本同步所有清单与双语文档，`--check` 用于校验一致性：

```sh
npm run version:bump -- <version>
npm run version:bump -- --check
```

打包完整发布产物需要 Node.js 24–26、`npm` 与 `tar`（包含容器镜像时需安装 Docker；若已提前构建镜像，可附加 `--prebuilt-image <tag>` 跳过重复构建）：

```sh
npm run package:release -- --with-image
cd releases
shasum -a 256 -c remote-command-<version>-SHA256SUMS
```

将新版本合并至 `main` 后，若对应 `refs/tags/v<version>` 尚未创建，GitHub Actions 中的 **CI & Release** 工作流会自动完成验证、镜像推送（稳定版同时打入具体版本号与 `:latest`，预发布版仅打入具体版本号）与发布包上传。也可手动触发该工作流进行打包验证或补发。

- **Beta 测试镜像发布**：在 `dev` 分支手动触发 **CI & Release**（设置 `publish_beta=true`）可构建并推送 `ghcr.io/91270/remote.command:beta` 及对应预发布版本号标签。Gateway 容器内置同步版本化的测试版 Agent 安装包，部署 `:beta` 后执行安装脚本或 `remote-command upgrade` 即可同步获取测试版客户端。
- **ChatGPT 插件包导出**：Gateway 提供限流保护的 `GET /install/plugin-package.zip` 端点，按当前 `PUBLIC_ORIGIN` 动态生成 Agent Plugins 1.0 独立插件压缩包，供导入 OpenAI 开发者后台使用。

---

## 5. 设备端安装、后台服务与本机日志

### 一键安装并启用后台服务

安装或连接设备时附加 `--install-service`（Windows PowerShell 使用 `?service=1`），配对成功后自动注册并启动当前用户级后台常驻服务：

```sh
# macOS / Linux
curl -fsSL https://mcp.example.com/install.sh | bash -s -- --install-service

# 或在已安装 CLI 中执行
remote-command remote --gateway https://mcp.example.com --install-service
```

```powershell
# Windows：也可在控制台「添加设备」下载 remote-windows.cmd 双击运行
irm 'https://mcp.example.com/install.ps1?service=1' | iex
```

### 手动安装与服务注册

#### macOS / Linux

```sh
rcm_client="$HOME/.remote-command/client"
mkdir -p "$rcm_client"
tar -xzf /path/to/remote-command-<version>.tgz -C "$rcm_client" --strip-components=1
(cd "$rcm_client" && npm ci --omit=dev --ignore-scripts)

# 1. 先在前台完成交互配对，成功后按 Ctrl+C 退出
node "$rcm_client/dist/remote-cli.js" remote

# 2. 注册并启动后台服务
node "$rcm_client/dist/remote-cli.js" service install "$HOME/.remote-command/agent.json"
```

#### Windows（PowerShell）

在固定目录使用 `tar.exe` 解包后执行 `npm ci --omit=dev --ignore-scripts`，再通过 `node dist\remote-cli.js` 完成配对与 `service install`。

### 平台服务与客户端维护

| 平台 | 后台服务机制 | 前置要求 |
| --- | --- | --- |
| **macOS** | `LaunchAgent` | 当前用户会话 |
| **Linux** | `systemd` 用户服务 | 可用的 `systemd --user` 会话 |
| **Windows** | Task Scheduler（用户登录触发） | PowerShell 与当前用户任务创建权限 |

- **服务子命令与固定入口**：`service` 支持 `install`、`render`、`status`、`start`、`stop`、`remove`，均接收配置文件路径参数。安装器维护固定启动入口（macOS / Linux 为 `~/.remote-command/bin/remote-command`，Windows 为 `%USERPROFILE%\.remote-command\bin\remote-command.cmd`），可通过 `remote-command status` 查看运行版本、配对设备与服务状态。安装因网络中断时，重跑同一命令即可保留原有配对和本地设置继续安装。
- **客户端升级与回滚**：在设备终端执行 `remote-command upgrade`（或先用 `--check` 检查）即可从 Gateway 检查并原子升级；若新版本启动或服务存活检查失败，会自动回滚至旧版本并保持所有配对配置完整。

### 本机日志与隐私开关

- **默认不落盘参数与结果**：交互式前台仅显示经隐藏敏感字段处理后的预览；启用 `--log-file` 或后台常驻运行时，持久日志默认仅记录时间戳、调用 ID、工具名称、状态、耗时与重连等运行信息，不写入具体参数或返回内容，避免本机日志留存时间超出服务端 30 分钟的自动清理周期。
- **按需启用或关闭预览**：排查问题需在持久日志中写入预览时，可传参 `--log-task-previews` 或设置 `"logTaskPreviews": true`；关闭可传 `--no-log-task-previews` 或将配置设回 `false`。
- **日志路径与手动清理**：开启 `--log-file` 时，日志位于状态目录下 `logs/YYYYMMDD-HHmm.log`（默认 `~/.remote-command/device/logs/`），文件权限 `0600`，单文件上限 10 MiB、最多保留 5 个分片。停止客户端后删除 `<stateDir>/logs/*.log` 即可清空历史日志。

---

## 6. 在线备份与恢复演练

备份快照包含账号、设备配对、安全日志与未到期的近期调用结果。Gateway 默认在调用结束 30 分钟（`RCM_RESULT_TTL_MINUTES`）后清理参数与输出正文，减少敏感内容滞留。请仅限管理员访问备份目录，并同时异地妥善保管 `.env`、`data/.owner_key`、Compose 与 Nginx 配置。

### 在线备份与校验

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

恢复命令写入新的数据库路径，避免直接覆盖现网运行库：

```sh
# 1. 将快照恢复到新路径
docker compose run --rm --no-deps -T -e STATE_DB=/data/gateway-recovered.sqlite gateway \
  node dist/admin.js restore < /private/backups/rcm-YYYY-MM-DD.sqlite
```

2. 在维护窗口为 Compose 的 `gateway.environment` 添加 `STATE_DB: /data/gateway-recovered.sqlite`，随后重启服务：

```sh
docker compose up -d --wait gateway
```

> [!IMPORTANT]
> 恢复后保留所有账号信息、已完成记录与安全日志，但会清空已有登录会话、AI 客户端授权和未使用的邀请，将所有设备设为 `已停用` 并将进行中的任务标为已中断。恢复完成后请重新登录 `/manage`、重新配对设备并重新授权 AI 客户端，同时确认旧设备进程已停止。

---

## 7. 日常巡检清单

### 核心巡检项

| 检查项 | 预期状态 | 排查入口 |
| --- | --- | --- |
| **服务运行状态** | `/healthz` 与 `/readyz` 返回 HTTP `200` | 管理后台 **「运行概览」** / `GET /manage/api/admin/health` |
| **设备与版本分布** | 在线设备正常响应，无异常离线告警 | 管理后台 **「设备监控」** |
| **HTTPS 与 OAuth** | 证书有效，OAuth 发现接口指向 HTTPS 入口 | 浏览器访问 `/.well-known/oauth-protected-resource/mcp` |
| **容器日志与磁盘** | 无上游 OIDC 错误，数据与备份磁盘充足 | `docker compose logs --tail 100 gateway` |
| **设备本机排障** | 无阻塞性配置或网络告警 | 设备卡片 **「设置 → 高级设置」** / `remote-command remote --report` |

### 数据保留与限流默认值

- **数据保留周期**：调用参数与结果正文默认保留 30 分钟（`RCM_RESULT_TTL_MINUTES`，设为 `0` 关闭清理）；调用记录摘要保留 7 天（`RCM_TASK_RETENTION_DAYS`）；用量趋势记录保留 210 天；安全日志保留 90 天（`RCM_AUDIT_RETENTION_DAYS`）；OAuth 注册客户端保留 30 天（`RCM_DCR_CLIENT_TTL_DAYS`）；MCP 会话设备选择默认保留 24 小时（`RCM_MCP_SESSION_TTL_MINUTES`）。
- **长轮询与并发上限**：`/device/sync` 长轮询 25 秒（`RCM_LONG_POLL_MS=25000`），同步等待 15 秒（`RCM_SYNC_WAIT_MS=15000`），任务租约 6 分钟并自动续期（`RCM_TASK_LEASE_MS=360000`）；单账号默认上限 8 并发、128 排队任务。
- **频率限制与分流**：`/mcp` 默认限流 600 次/分钟（`RCM_MCP_RATE_LIMIT_PER_MIN`），`/manage/api/*` 默认限流 180 次/分钟（`RCM_DASHBOARD_RATE_LIMIT_PER_MIN`）。设置 `INSTALL_TGZ_URL` 可将 `/install/agent.tgz` 302 重定向至外部存储节省带宽。

### 套餐额度与管理后台

- **Free / Pro 套餐**：新账号默认为 **Free**（每月 10,000 次有效设备调用，每月 1 日 00:00 UTC 重置；控制工具与失败超时不计费）。达 80% 提示、达 100% 暂停新调用；用户在 **「套餐额度」** 使用兑换码即可升级 **Pro**（不限次数）。可选 `RCM_MONTHLY_SOFT_QUOTA` 用于启用非阻断软告警。
- **管理后台能力**：管理员可通过 **「用户管理」「邀请兑换」「设备监控」「系统设置」** 启停账号、断开用户会话、调整额度与有效期、发放或作废邀请码与兑换码、紧急停用设备，以及实时修改注册方式、Free 默认额度和结果保留时长。

公网生产验收应涵盖：正式 TLS 证书校验、管理员与受邀用户登录、真实 ChatGPT OAuth 授权与拒绝授权、只读与控制台审批调用、后台任务查询，以及一次完整备份恢复演练。过往验证与回归记录见 [验收记录](verification.md)。
