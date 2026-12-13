[中文](verification.md) · [English](verification.en.md)

# 如何验证一次发布

自动化测试会用模拟登录服务和 MCP 客户端检查功能。要确认用户能从 ChatGPT 连上自己的电脑，还需要在实际部署的域名上走一次完整流程。

## 在本机运行测试

在仓库根目录使用 Node.js 24–26 和 npm。

```sh
npm ci --include=dev --ignore-scripts
npm test
```

在 macOS 或 Linux 上，还可以安装 OpenSSL 和 Python 3，启用真实 TLS 连接和交互式终端测试。

```sh
RCM_TEST_TLS=1 RCM_TEST_TTY=1 npm test
```

<details>
<summary>在 Linux 上检查刚构建的 Docker 镜像</summary>

从仓库根目录执行，确保本机 8787 端口空闲。下面的命令会在临时目录中创建单独的配置和数据目录。示例值仅用于检查服务能否启动，无法用于 Google 登录。

```sh
(
  set -eu
  docker build -t remote-command:compose-test .
  test_dir=$(mktemp -d)
  echo "$test_dir"
  sed 's|^    image: .*|    image: remote-command:compose-test|' compose.yaml > "$test_dir/compose.yaml"
  cd "$test_dir"
  sudo install -d -m 0700 -o 1000 -g 1000 ./data
  export GATEWAY_DATA_DIR="$test_dir/data" GATEWAY_BIND_IP=127.0.0.1 GATEWAY_PORT=8787
  export PUBLIC_ORIGIN=https://mcp.example.com
  export GOOGLE_CLIENT_ID=example-only GOOGLE_CLIENT_SECRET=example-only
  export COMPOSE_PROJECT_NAME="rcm-verify-$$"
  docker compose -f compose.yaml config -q
  trap 'docker compose -f compose.yaml down' EXIT
  docker compose -f compose.yaml up -d --pull never --wait --wait-timeout 45
  docker compose -f compose.yaml port gateway 8787
  curl -fsS http://127.0.0.1:8787/readyz
)
```

端口应显示 `127.0.0.1:8787`，就绪检查应返回 `{"ok":true}`。命令结束时会停止测试容器，数据仍保留在开头打印的临时目录里。

</details>

### GitHub Actions 会跑哪些检查

- 推送到 `dev` 时，如果同一提交已经有发版 PR 的检查记录，就跳过重复的快速测试。查不到记录或查询失败时照常测试。
- 合入 `dev` 的 PR 根据改动文件选择测试。例如，修改 `deploy/` 会触发 Compose 检查。
- 合入 `main` 的 PR 在 Linux 上跑完整的端到端测试。macOS 和 Windows 还会检查安装升级、后台服务、配对和工具调用，包括审批和工作区限制。
- 发布时，只有源码树一致且 Linux、macOS、Windows 和 Compose 检查都通过，才能复用结果。否则重新运行测试。

## 以前的测试结果

<details>
<summary>查看 0.2.x 至 0.4.1 的记录</summary>

2026-11-18，0.2.0 在 macOS（Node.js 26.11.0）和 Debian bookworm（Node.js 24.22.3）验证了 Desktop Commander 0.3.3 的 25 个工具和 2 个界面资源。测试还覆盖浏览器配对、断线恢复和 Compose 的 TLS 连接。原始数据见[配对记录](client-probe-results.json)和[桥接记录](client-bridge-probe-results.json)。

## Remote.Command 0.3.0

独立安装包约 895 KiB。安装后验证了 OAuth 和 HTTPS、工具调用及子进程重启。Chrome 测试覆盖桌面和 390 像素宽的控制台与调用预览。

## Remote.Command 0.4.0

核对了 npm 包、部署包、Linux amd64 离线镜像和 SHA-256 清单。SQLite 恢复演练保留了原库、账号和安全日志，未重复执行中断的任务。

## Remote.Command 0.4.1

本机回环测试中，`read_file` 的中位耗时从 1,609 毫秒降至 810 毫秒，p95 从 1,816 毫秒降至 1,010 毫秒。控制台可以批量停用设备。

</details>

### 0.8.0 的 macOS 回归记录

启用 TLS 和交互式终端测试后，95 项单元和浏览器测试、13 项端到端测试全部通过，没有跳过。版本脚本当时核对了 11 份文件。

- 在 1280 × 900 和 390 × 844 的 Chrome 窗口中检查了设备引导、审批与兑换操作、主题显示和管理后台。拒绝授权后，浏览器能返回 AI 客户端。
- 测试覆盖三种审批方式、符号链接与私有目录保护，以及工作区和信任目录之外的逐次审批。
- 断线后能补传结果且不会重复记录。测试也检查了结果清理、账号隔离、套餐计数和限流。
- 三个平台的安装测试覆盖中断重试、升级失败回退、状态查询和诊断报告。默认日志不含参数和结果正文。

## Remote.Command 0.8.1

### 上线前还要确认什么

以下项目待实测。验收时记录部署的版本、提交号和测试日期，并附上对应的自动化测试结果。

- [ ] 检查公网证书，确认 `/readyz` 返回成功，OAuth 发现地址指向本站的 `/mcp`。
- [ ] 分别用管理员和受邀账号登录，核对各自能看到的设备。
- [ ] 在 ChatGPT 连接 `/mcp`，先拒绝一次，再重新授权。在「账号设置」确认授权记录。
- [ ] 保持第一台设备在线，再配对第二台。刷新页面后，确认两台设备的状态和任务各自独立。
- [ ] 用 `list_devices` 找到测试设备。选「请求批准」后用 `read_file` 读取测试文件，确认批准后才返回内容。
- [ ] 用 `get_tool_result` 查询一次后台任务，核对结果和调用记录。
- [ ] 按[备份和恢复步骤](production.md#6-在线备份与恢复演练)在独立环境恢复一次，确认能重新登录和配对。
