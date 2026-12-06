[中文](verification.md) · [English](verification.en.md)

# 验收记录

本文档记录 **Remote.Command** 的自动化测试复现方法、CI 测试策略与各版本实测验收结果。当前版本结果位于页面末尾，早期探针与历史版本记录按时间顺序保留。

---

## 复现测试

从干净仓库目录运行全量测试：

```sh
npm ci --include=dev --ignore-scripts
npm test
```

在 macOS / Linux 补充运行真实 TLS 与终端交互测试（需安装 OpenSSL 与 Python 3）：

```sh
RCM_TEST_TLS=1 RCM_TEST_TTY=1 npm test
```

在本地验证 Docker Compose 部署（需本机 `8787` 端口空闲）：

```sh
docker build -t remote-command:compose-test .
docker compose -p rcm-verify config -q
docker compose -p rcm-verify up -d --pull never --wait --wait-timeout 45
docker compose -p rcm-verify port gateway 8787
curl --fail http://127.0.0.1:8787/readyz
docker compose -p rcm-verify down
```

### GitHub Actions 触发与去重策略

- 推送到 `dev` 时，若同一提交已有对应的发版 PR 检查记录，自动跳过重复快速回归；未命中记录或 API 查询失败时正常运行。
- 发往 `dev` 的 PR 按改动路径筛选安装与部署检查（修改 `deploy/` 下任意文件触发 Compose 检查）；发往 `main` 的 PR 在 Linux 运行全量端到端测试，在 macOS 与 Windows 覆盖安装、升级、后台服务、配对、工具、审批与工作区路径校验。
- 合入 `main` 自动发版或手动运行 **CI & Release** 且启用复用已验证结果时，需确认实际源码树一致且 Linux、macOS、Windows 与 Compose 全部通过，否则重新执行完整测试。

---

## 历史版本验证记录（0.2.x – 0.4.1）

<details>
<summary>展开查看 0.2.x – 0.4.1 历史测试与探针结果</summary>

### 0.2.0 初期基线（2026-11-18）

使用 Desktop Commander 0.3.3 发布包完成认证与 stdio 桥接探测，并在 macOS（Node.js 26.11.0）与 Debian bookworm（Node.js 24.22.3）完成 25 个原生工具、2 个 MCP App 资源、浏览器短码配对、断线恢复与 Docker Compose TLS 连通验证。[配对探针](client-probe-results.json) · [桥接探针](client-bridge-probe-results.json)

### 0.2.1 – 0.3.0（独立安装包与 Chrome 控制台）

## Remote.Command 0.3.0

- `npm run package:client` 生成约 895 KiB `.tgz` 安装包，独立安装后覆盖 OAuth、HTTPS、工具调用、子进程重建与 Chrome 控制台及调用审阅组件验证（覆盖桌面与 390px 窄屏布局）。

## Remote.Command 0.4.0

- 发布产物校验覆盖 npm 安装包、部署压缩包与离线 Linux amd64 Gateway 镜像及 SHA-256 清单，验证在线 SQLite 备份与隔离恢复（原库不被覆盖，恢复后不重放未完成任务，保留账号与安全日志）。

## Remote.Command 0.4.1

- 长轮询优化将本机回环下 `read_file` 的 p50 延迟从 1,609 ms 降至 810 ms，p95 从 1,816 ms 降至 1,010 ms，控制台支持批量停用设备。

</details>

---

## Remote.Command 0.8.1

### 自动化验证结果

| 验证领域 | 结果与覆盖范围 |
| --- | --- |
| **目录边界与三档审批** | 统一工作区起点、符号链接真实路径校验、Agent 私有状态目录与配置文件硬保护，以及 `完全访问` / `帮我审批` / `请求批准` 实时切换与工作区外审批拒绝记住规则均通过测试。 |
| **控制台 UI 与全终端适配** | 在 Headless Chrome（`1280×900` 与 `390×844`）验证：浮层 Toast 无布局抖动、设备引导与模板智能折叠、设备卡片与设置抽屉操作分层、兑换栏与审批按钮等高、后台 3×2 健康网格、OAuth 拒绝授权回跳、主题首绘同步与全量中文化审计日志。 |
| **断线恢复与数据隔离** | `<stateDir>/pending-results` 本地缓存补传、重连去重、不确定状态提示、30 分钟调用正文自动清理与多账号隔离均通过单元与端到端测试。 |
| **安装重试、升级回滚与诊断** | 三平台安装器断点续装、固定启动入口 `remote-command status`、`remote-command upgrade` 失败自动回滚、`remote --report` 终端自检及默认不含正文的轮转日志均通过测试。 |
| **全量回归实测** | 在 macOS 开启 `RCM_TEST_TLS=1 RCM_TEST_TTY=1` 运行全量测试：95 项单元与无头浏览器用例全部通过，13 项隔离端到端场景全部通过（0 失败、0 跳过），`scripts/bump-version.mjs --check` 校验 11 份文件版本号全部一致。 |

### 公网生产独立验收清单

> 自动化测试使用模拟 OIDC 与标准 MCP 客户端在隔离环境验证协议与打包产物；合并至 `main` 发版前后，生产域名与真实 ChatGPT 账号需在下表独立核对：

| 验收项 | 验收标准 | 当前状态 | 备注 |
| --- | --- | --- | --- |
| **公网 HTTPS 证书** | 域名 TLS 证书有效，`/readyz` 与 `/.well-known/oauth-*` 返回 HTTP `200` | 待生产实测 | 部署后运行 `scripts/verify-deploy.mjs` 核验 |
| **ChatGPT OAuth 连接** | 在 ChatGPT 添加 `/mcp` 地址完成动态注册、授权与拒绝回跳测试 | 待生产实测 | 在控制台「账号设置」确认已授权客户端记录 |
| **新设备精确引导** | 已有设备在线时新增第二台设备，向导与卡片状态独立跟踪且刷新保留 | 待生产实测 | 确认与已有设备调用互不干扰 |
| **只读与控制台审批** | ChatGPT 成功调用 `list_devices` 与 `read_file`，高风险写入触发 `/manage` 一键审批 | 待生产实测 | 确认引导第三步标记完成并记录工具名 |
