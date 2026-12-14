[中文](production.md) · [English](production.en.md)

# 部署和维护 Remote.Command

如果你已经能登录控制台，直接[连接电脑](../README.md#安装并配对设备)。下面的步骤供服务器管理员使用。

[首次部署](#1-首次部署) · [离线镜像](#2-离线镜像与源码自建) · [升级与回退](#3-升级与回退) · [发布](#4-构建升版与发布) · [后台服务](#5-设备端安装后台服务与本机日志) · [备份与恢复](#6-在线备份与恢复演练) · [日常巡检](#7-日常巡检清单)

## 1. 首次部署

准备一台装有 Docker Compose 的 Linux 服务器。把域名指向这台服务器，为网站配置 HTTPS 证书。下文用 `mcp.example.com` 举例，操作前请换成自己的域名。

让反向代理接收公网请求，服务器只需对外提供网站端口。下面的配置将网关限制在本机 `127.0.0.1:8787`。如果省略 `GATEWAY_BIND_IP`，Compose 默认会绑定所有网卡。

### 配置 Google 登录

1. 打开 [Google Auth Platform](https://console.cloud.google.com/auth)，为生产站点创建一个「Web 应用」类型的 OAuth 客户端。
2. 将授权重定向地址填为 `https://mcp.example.com/auth/google/callback`，末尾不要加斜杠。保存 Client ID 和 Client Secret。
3. 测试期间，把参与登录的账号加入测试用户。公开使用前，检查目标群体、品牌信息和域名设置。网关申请 `openid email profile` 权限。

### 准备部署目录

使用 Nginx、宝塔或 1Panel 都可以从同一份 Compose 文件开始。服务器无法拉取镜像时，先转到[离线部署](#2-离线镜像与源码自建)。

```sh
mkdir -p remote-command && cd remote-command
curl -fL https://github.com/91270/Remote.Command/releases/download/v0.9.0/remote-command-0.9.0-compose.yaml -o compose.yaml
sudo install -d -m 0700 -o 1000 -g 1000 ./data
```

容器以 `1000:1000` 运行，需要写入 `./data`。使用其他磁盘时，将 `GATEWAY_DATA_DIR` 设为实际路径，并给该目录相同的权限。私有镜像需要先运行 `docker login ghcr.io`。

### 填写站点配置

在部署目录新建 `.env`，权限设为 `600`。将下面的示例值替换成实际配置。已有文件时只编辑需要改的字段。

**请填入管理员邮箱。** 空数据库首次登录时，只有列表里的 Google 账号能成为管理员。多个地址用英文逗号分隔。留空时，第一个登录的人会成为管理员。

```dotenv
PUBLIC_ORIGIN=https://mcp.example.com
GOOGLE_CLIENT_ID=你的_Client_ID
GOOGLE_CLIENT_SECRET=你的_Client_Secret
ADMIN_GOOGLE_EMAILS=owner@example.com
TRUST_PROXY=1
GATEWAY_BIND_IP=127.0.0.1
```

同机反向代理使用 `TRUST_PROXY=1`。其他选项见[环境变量模板](../deploy/production.env.example)。默认镜像跟随 `:latest`，要固定版本可把 `image:` 末尾的标签改为 `:0.9.0`。

### 启动网关

从部署目录运行以下命令。使用离线镜像或面板编排时，按对应小节启动一次即可。

```sh
docker compose up -d --wait
docker compose logs --tail 50 gateway
```

网关会在数据目录中创建 `gateway.sqlite` 和 `.owner_key`。接下来只选一种反向代理。

### Nginx

先下载[站点模板](../deploy/nginx/remote-command.conf)。已有同名配置时先备份。

```sh
sudo curl -fL https://raw.githubusercontent.com/91270/Remote.Command/v0.9.0/deploy/nginx/remote-command.conf -o /etc/nginx/conf.d/remote-command.conf
```

编辑站点文件，替换示例域名和证书路径，再检查并重载。

```sh
sudo nginx -t && sudo systemctl reload nginx
```

自定义配置要转发 `Host`、`X-Forwarded-Proto`、`X-Forwarded-For` 和 `X-Real-IP`。在 `location /` 中保留以下设置，避免代理缓存响应或过早断开长轮询。

```nginx
client_max_body_size 40m;
proxy_buffering off;
proxy_cache off;
proxy_read_timeout 65s;
```

<details>
<summary>宝塔面板</summary>

1. 可在「Docker → 编排」导入部署目录里的 `compose.yaml` 和 `.env`。确认数据目录指向刚才准备的路径。
2. 在「网站」新建静态站点，配置 HTTPS。反向代理指向 `http://127.0.0.1:8787`，补上前面的代理设置。
3. 若默认规则把 `.well-known` 当作静态文件目录，请让 OAuth 请求转发到网关，并保留证书验证路径。使用 TLS 1.2 或 1.3，关闭 `ssl_early_data`。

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

</details>

<details>
<summary>1Panel 或其他容器反向代理</summary>

在「容器 → 编排」导入部署目录的配置。如果 OpenResty 能访问主机回环地址，上游填 `http://127.0.0.1:8787`。

如果反向代理在独立容器里，请让两个容器加入同一网络。将下面的内容保存为 `compose.override.yaml`，把 `1panel-network` 换成现有网络名。确认编排加载了这份文件，再启动服务。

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

此时上游填 `http://gateway:8787`。在网站设置中开启 HTTPS，检查代理参数，并确认 `/.well-known/oauth-` 开头的请求能到达网关。

</details>

### 检查登录和连接

从服务器检查网站。第一条命令应返回 `{"ok":true}`，第二条结果中的 `resource` 应当是 `https://mcp.example.com/mcp`。

```sh
curl -fsS https://mcp.example.com/readyz
curl -fsS https://mcp.example.com/.well-known/oauth-protected-resource/mcp
```

打开 `https://mcp.example.com/manage`，用设置的管理员账号登录。默认凭邀请码注册。管理员可在「邀请兑换」生成邀请码，在「系统设置」更改注册方式。接下来[安装并配对设备](../README.md#安装并配对设备)。

## 2. 离线镜像与源码自建

服务器无法访问 GitHub 或 GHCR 时，可以手动传输安装文件。登录仍需要访问 Google，ChatGPT 也需要通过 HTTPS 访问网关。

在联网电脑上从 [GitHub Releases](https://github.com/91270/Remote.Command/releases/tag/v0.9.0) 下载 `remote-command-0.9.0-deploy.tar.gz` 和 `remote-command-0.9.0-gateway-linux-amd64.tar.gz`。以下示例适用于 Linux amd64。把两个文件上传到同一目录，从该目录执行以下命令。

```sh
mkdir -p remote-command && cd remote-command
tar -xzf ../remote-command-0.9.0-deploy.tar.gz --strip-components=1
sudo install -d -m 0700 -o 1000 -g 1000 ./data
cp -n deploy/production.env.example .env && chmod 600 .env
docker image load -i ../remote-command-0.9.0-gateway-linux-amd64.tar.gz
```

按第 1 节填写 `.env`，同机代理请取消 `GATEWAY_BIND_IP=127.0.0.1` 前的注释。**把 `compose.yaml` 中的 `image:` 改为导入命令输出的完整镜像名**，格式为 `remote-command:版本号`。保留默认的 GHCR 标签会找不到刚导入的镜像。

如果要从源码构建，可以跳过镜像导入，改在源码或部署包目录运行 `docker build -t remote-command:local .`，并将 `image:` 设为 `remote-command:local`。构建需要能获取基础镜像和 npm 依赖。

确认镜像名后启动服务。

```sh
docker compose up -d --pull never --wait
```

使用包内的 `deploy/nginx/remote-command.conf`，按第 1 节修改域名与证书路径，再安装配置并检查登录。已安装 Node.js 24–26 且使用回环端口时，可运行 `node scripts/verify-deploy.mjs --require-loopback` 进一步检查。

## 3. 升级与回退

先按第 6 节备份并校验数据库。记下正在运行的镜像版本，保存 `compose.yaml` 和 `.env`。如果你使用在线镜像，确认目标标签后再拉取。

```sh
docker compose pull && docker compose up -d --wait
```

检查 `/readyz`，登录控制台，再通过 ChatGPT 读一次文件并查询后台任务。要回退时，换回原镜像和配置。如果还要回退数据，请将快照恢复到新路径，保留现有数据库。

## 4. 构建、升版与发布

在源码目录使用 Node.js 24–26、npm 和 tar。打包镜像还需要 Docker。先输入目标版本，脚本会更新项目清单和双语文档中的版本引用。验收结果需单独核对。

```sh
printf 'Version: '
read -r version && npm run version:bump -- "$version" && npm run version:bump -- --check
```

已构建镜像时，可在打包命令末尾加上 `--prebuilt-image` 和镜像名。

```sh
version=$(node -p 'require("./package.json").version')
npm run package:release -- --with-image &&
  (cd releases && shasum -a 256 -c "remote-command-$version-SHA256SUMS")
```

新版本合入 `main` 且没有同名版本标签时，GitHub Actions 的 **CI & Release** 会验证并发布。稳定版更新版本标签和 `:latest`，预发布版只更新版本标签。也可以手动运行工作流验证打包或补发。

在 `dev` 手动运行并设置 `publish_beta=true`，可发布 `ghcr.io/91270/remote.command:beta` 和对应测试版本。测试设备通过安装脚本或 `remote-command upgrade` 获取同版程序。

支持导出插件的网关会在控制台的 ChatGPT 连接说明下方显示下载链接。`/install/plugin-package.zip` 按 `PUBLIC_ORIGIN` 生成 Agent Plugins 1.0 独立包，供提交 OpenAI 开发者后台使用。v0.8.1 没有这个入口，普通 OAuth 连接也不需要下载插件。

## 5. 设备端安装、后台服务与本机日志

如果希望关闭终端后设备仍然在线，在「添加设备」中勾选「注册为后台常驻服务」。也可以在目标电脑上选择适合系统的一条命令。已在前台运行时，先按 Ctrl+C 退出。

```sh
# macOS / Linux
curl -fsSL https://mcp.example.com/install.sh | bash -s -- --install-service
```

```powershell
irm 'https://mcp.example.com/install.ps1?service=1' | iex
```

如果已经配对并能在终端使用 `remote-command`，运行 `remote-command remote --install-service` 就能改为后台运行。服务随当前用户运行，重启后能否自动上线取决于用户登录状态。

| 平台 | 后台服务机制 | 前置要求 |
| --- | --- | --- |
| **macOS** | `LaunchAgent` | 当前用户会话 |
| **Linux** | `systemd` 用户服务 | 可用的 `systemd --user` 会话 |
| **Windows** | Task Scheduler（用户登录触发） | PowerShell 与当前用户任务创建权限 |

`remote-command status` 显示配对和服务状态。`remote-command service` 支持 `install`、`render`、`status`、`start`、`stop` 和 `remove`，操作名后填写配置文件路径。启动文件的完整路径见[设备排错](../README.md#遇到问题怎么办)。

安装中断后，重新运行安装命令会保留已有配对。先用 `remote-command upgrade --check` 检查版本，再用 `remote-command upgrade` 更新。新版本启动或服务检查失败会自动回退。

<details>
<summary>从客户端压缩包安装后台服务</summary>

在 macOS 或 Linux 上，从下载目录运行以下命令。请先准备 Node.js 24–26 和 npm。

```sh
rcm_client="$HOME/.remote-command/client"
mkdir -p "$rcm_client"
tar -xzf ./remote-command-0.9.0.tgz -C "$rcm_client" --strip-components=1
(cd "$rcm_client" && npm ci --omit=dev --ignore-scripts)
node "$rcm_client/dist/remote-cli.js" remote --install-service
```

Windows 用户用 `tar.exe` 解压到固定目录，在包含 `package.json` 的目录运行 `npm ci --omit=dev --ignore-scripts`，再运行 `node dist\remote-cli.js remote --install-service`。

</details>

### 本机日志

前台会隐藏预览中的敏感字段。后台服务或 `--log-file` 默认只记录调用时间、工具名称和运行状态等信息。排查问题时可用 `--log-task-previews` 或 `"logTaskPreviews": true` 保存预览，结束后用 `--no-log-task-previews` 或 `false` 关闭。

日志位于 `<stateDir>/logs/YYYYMMDD-HHmm.log`，默认目录是 `~/.remote-command/device/logs/`。文件权限为 `0600`，每份最多 10 MiB，最多保留 5 份。需要清理时，先停止设备程序，再删除该目录下的日志文件。

## 6. 在线备份与恢复演练

快照包含账号、设备配对和安全日志，也可能包含尚未清理的调用内容。先准备只有管理员能访问的 `/private/backups` 目录。将备份和 `.env`、`data/.owner_key`、Compose 及 Nginx 配置一起妥善保存在异地。

### 在线备份

在部署目录运行。校验成功才会生成当天的备份，已有同名文件不会被覆盖。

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

恢复会保留账号、已完成记录和安全日志。原有登录会话、AI 客户端授权和未使用的邀请会清空。设备会显示「已停用」，进行中的任务会标为已中断。

1. 将 `YYYY-MM-DD` 换成备份日期，恢复到一个尚不存在的数据库路径。

```sh
# 1. 将快照恢复到新路径
docker compose run --rm --no-deps -T -e STATE_DB=/data/gateway-recovered.sqlite gateway \
  node dist/admin.js restore < /private/backups/rcm-YYYY-MM-DD.sqlite
```

2. 在维护窗口为 Compose 的 `gateway.environment` 添加 `STATE_DB: /data/gateway-recovered.sqlite`，随后重启服务。

```sh
docker compose up -d --wait gateway
```

3. 确认旧设备进程已经停止。重新登录 `/manage`，配对设备并重新授权 AI 客户端。

## 7. 日常巡检清单

| 检查项 | 预期状态 | 排查入口 |
| --- | --- | --- |
| **服务运行状态** | `/healthz` 与 `/readyz` 返回 HTTP `200` | 管理后台 **「运行概览」** / `GET /manage/api/admin/health` |
| **设备与版本分布** | 在线设备正常响应，无异常离线告警 | 管理后台 **「设备监控」** |
| **HTTPS 与 OAuth** | 证书有效，OAuth 发现接口指向 HTTPS 入口 | 浏览器访问 `/.well-known/oauth-protected-resource/mcp` |
| **容器日志与磁盘** | 无上游 OIDC 错误，数据与备份磁盘充足 | `docker compose logs --tail 100 gateway` |
| **设备本机排障** | 无阻塞性配置或网络告警 | 设备卡片 **「设置 → 高级设置」** / `remote-command remote --report` |

### 数据保留与限流默认值

| 项目 | 默认值 | 环境变量 |
| --- | --- | --- |
| 调用参数 | 任务结束时立即清空（含完成、取消、补传） | 无（固定行为） |
| 调用结果正文 | 30 分钟定期清理；设为 0 关闭自动清理 | `RCM_RESULT_TTL_MINUTES` |
| 调用摘要 | 7 天 | `RCM_TASK_RETENTION_DAYS` |
| 安全日志 | 90 天 | `RCM_AUDIT_RETENTION_DAYS` |
| 用量趋势 | 210 天（月度汇总持续保留） | 无 |
| 动态注册的客户端 | 30 天 | `RCM_DCR_CLIENT_TTL_DAYS` |
| 会话内的设备选择 | 24 小时 | `RCM_MCP_SESSION_TTL_MINUTES` |
| 设备长轮询 | 25 秒 | `RCM_LONG_POLL_MS` |
| 等待同步结果 | 15 秒 | `RCM_SYNC_WAIT_MS` |
| 任务租约，自动续期 | 6 分钟 | `RCM_TASK_LEASE_MS` |
| 每账号运行和排队上限 | 8 / 128 | `RCM_MAX_USER_ACTIVE` / `RCM_MAX_USER_WAITING` |
| 每账号 MCP 请求 | 600 次/分钟 | `RCM_MCP_RATE_LIMIT_PER_MIN` |
| 每账号控制台请求 | 180 次/分钟 | `RCM_DASHBOARD_RATE_LIMIT_PER_MIN` |
| 调试日志 | 关闭（默认仅输出启动、停机与错误） | `RCM_DEBUG` |

时间变量以名称末尾的单位为准。将 `RCM_RESULT_TTL_MINUTES` 设为 `0` 仅关闭结果正文的自动定期清理（结果随 7 天调用摘要保留），调用参数仍会在任务进入终态时立即清空。会话设备选择是开发版功能，当前 Compose 模板未转发该变量。自定义图标用 `MCP_ICON_URL`，用 `INSTALL_TGZ_URL` 可将安装包下载重定向到外部存储。

### 账号与额度

Free 默认每月 10,000 次有效设备调用，按 UTC 每月 1 日零点重置。用到 80% 会收到提示，用完暂停新调用。用户可在「套餐额度」兑换不限次数的 Pro。`RCM_MONTHLY_SOFT_QUOTA` 只发提醒。

| 调用类型 / 终态 | 是否计入月度额度 | 说明 |
| --- | --- | --- |
| 设备调用成功（`succeeded`） | 计入（1 次） | 设备工具调用与资源读取完成，按 UTC 完成月份计次 |
| 设备调用失败（`failed`） | 计入（1 次） | 已送达设备执行并返回失败，按 UTC 完成月份计次 |
| 中断后补传恢复（`succeeded` / `failed`） | 计入（1 次） | 仅在补传确认时按 UTC 恢复月份计 1 次，重复上报不重复计次 |
| 已拒绝（`denied`） | 不计入 | 审批拒绝或审批超时 |
| 已取消（`cancelled`） | 不计入 | 派发前或执行中取消 |
| 已超时（`timed_out`） | 不计入 | 排队超时，未送达设备执行 |
| 未恢复中断（`interrupted`） | 不计入 | 断线、重启或租约到期且未补传确认 |
| 控制工具 | 不计入 | 设备管理、会话切换、结果查询、取消任务与断开连接等控制操作 |

管理员可以管理账号和登录会话，发放或作废邀请码与兑换码，停用设备。在「系统设置」中可调整注册方式、Free 默认额度和结果保留时间。

<details>
<summary>服务器命令及其影响范围</summary>

在部署目录中运行下面的命令查看设备。要执行其他操作，请把末尾的 `devices` 换成表中对应的子命令。

```sh
docker compose exec gateway node dist/admin.js devices
```

| 子命令 | 作用 |
| --- | --- |
| `devices` / `audit` | 查询设备或最近的安全日志 |
| `invite-user 5` | 创建可用 5 次的注册邀请码 |
| `pair laptop read,write,exec` | 生成一次性配对令牌，允许读写和执行命令 |
| `revoke DEVICE_ID` | 停用指定设备，先替换设备 ID |
| `oauth-revoke` | **撤销全站 OAuth 授权，影响所有账号** |

</details>

上线前按[验收记录](verification.md)核对真实登录、设备审批和备份恢复。
