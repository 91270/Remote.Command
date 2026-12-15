[中文](README.md) · [English](README.en.md)

<div align="center">

<img src="web/icon.svg" width="56" height="56" alt="Remote.Command" />

<h1>Remote.Command</h1>

<p>
  <a href="https://github.com/91270/Remote.Command/releases/latest"><img src="https://img.shields.io/github/v/release/91270/Remote.Command?label=Release&color=135DCC&style=flat-square" alt="最新版本" /></a>
  <a href="https://github.com/91270/Remote.Command/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/91270/Remote.Command/ci.yml?branch=main&label=CI&style=flat-square" alt="CI" /></a>
  <a href="package.json"><img src="https://img.shields.io/badge/Node.js-24%E2%80%9326-287846?logo=nodedotjs&logoColor=white&style=flat-square" alt="Node.js 24–26" /></a>
  <a href="docs/architecture.md"><img src="https://img.shields.io/badge/Remote-MCP-495974?style=flat-square" alt="Remote MCP" /></a>
  <img src="https://img.shields.io/badge/macOS%20%7C%20Linux%20%7C%20Windows-495974?style=flat-square" alt="支持平台 · macOS / Linux / Windows" />
</p>

<p>
  <a href="#安装并配对设备">安装并配对设备</a> ·
  <a href="#连接-chatgpt">连接 ChatGPT</a> ·
  <a href="#常见问题排查">常见问题排查</a> ·
  <a href="#工具清单">工具清单</a> ·
  <a href="#参考文档">参考文档</a>
</p>

</div>

Remote.Command 让 ChatGPT 在你的电脑上查找文件、阅读代码或运行命令。电脑会主动连接你指定的网关，不需要公网 IP，也不用开放入站端口。

<table width="100%">
  <tr>
    <td>
      <strong>演示站点</strong> · <a href="https://remote.mcp.592.la/"><code>remote.mcp.592.la</code> ↗</a><br />
      无需自行部署，可直接登录控制台并体验设备配对与连接流程。
    </td>
    <td align="right" valign="middle" width="180">
      <a href="https://remote.mcp.592.la/"><img src="https://img.shields.io/badge/%E6%89%93%E5%BC%80%E6%BC%94%E7%A4%BA%E7%AB%99%E7%82%B9-135DCC?style=for-the-badge" alt="打开演示站点" /></a>
    </td>
  </tr>
</table>

### 选择入口

| 我当前的情况 | 建议入口 | 说明 |
| --- | --- | --- |
| **已有控制台地址** | [安装并配对设备](#安装并配对设备) | 直接安装设备程序、完成配对并连接 AI 客户端 |
| **需要自行搭建网关** | [生产部署与运维](docs/production.md) | 准备公网域名、Google OAuth 与 Docker Compose |
| **参与开发或本机调试** | [本地开发指南](docs/development.md) | 在本机运行网关、Agent 与自动化测试 |

---

## 安装并配对设备

1. **登录控制台**：使用 Google 账号登录网关控制台（例如 `https://mcp.example.com/manage`）。若首次注册需要邀请码，请联系管理员获取。
2. **获取安装命令**：在「我的设备」点击 **+ 添加设备**，选择电脑的操作系统。默认情况下关闭终端后设备会离线；若需持续在线，先勾选「注册为后台常驻服务」。
3. **在目标电脑安装并启动**：进入项目目录，粘贴控制台生成的安装命令（Windows 用户也可下载并双击 `remote-windows.cmd`）。安装程序会自动检查 Node.js 版本并在需要时下载便携运行时。
4. **核对设备信息**：确认配对页显示的设备名称、短码与工作区路径。若浏览器未自动打开，可在控制台点击「输入配对码」，手动填入终端输出的短码。

> [!IMPORTANT]
> **授权前先选审批方式。** 配对页默认选中「完全访问」，工作区以外的操作也无需在控制台确认。若希望每次都先确认，请选择「请求批准」。

| 审批方式 | 何时需要你在控制台确认 |
| --- | --- |
| **请求批准** | 每次读取、修改文件或执行命令前 |
| **帮我审批** | 工作区和本机信任目录内按风险判断，支持记住规则；其他目录每次均需确认，且不记住规则 |
| **完全访问** | 工作区内外均无需在控制台确认 |

点击 **授权设备**，等待状态变为「在线」即可开始连接 AI 客户端。后续可随时在设备行修改审批方式，或在「设置 → 高级设置」中查看信任目录与拦截命令。

> [!NOTE]
> **工作区与安全边界**：工作区为默认操作目录。文件工具会解析真实路径，并保护设备端自身的配置与凭据；终端命令以当前启动进程的操作系统用户身份运行。如需进一步隔离单项目目录，请参阅 [Docker 隔离工作区](docs/agent-isolation.md)。

---

## 连接 ChatGPT

1. **复制 MCP 地址**：在「我的设备」的「连接 AI 客户端」区域点击「复制 MCP 地址」（例如 `https://mcp.example.com/mcp`）。同一网关共用同一个地址，访问权限由授权时登录的账号决定。
2. **添加自定义连接器**：在 ChatGPT 中添加自定义 MCP 连接，粘贴上述地址并选择 **OAuth**，无需填写 Client ID 或 Secret。
3. **确认 OAuth 授权**：在授权页核对当前账号与 AI 客户端信息，确认无误后点击「确认授权」；若信息不符，点击「拒绝授权」。
4. **验证可用设备与文件读取**：新建对话并启用 Remote.Command，先确认设备列表，再测试读取工作区文件：

> 使用 Remote.Command 列出我当前在线的设备，不要修改任何文件。

当列表出现目标设备后，可继续验证项目文件读取（多台设备在线时请注明设备名称）：

> 在我的笔记本上列出工作区第一层的文件，读一下 README，告诉我这个项目怎么启动。先不要运行命令。

<details>
<summary><strong>连接 Claude、Gemini 或其他 AI 客户端</strong></summary>

网关默认已放行 Claude、Gemini 官方 OAuth 回调域名以及本机回环地址，无需额外配置环境变量，直接复用同一个 MCP 地址（例如 `https://mcp.example.com/mcp`）即可：

| 客户端 | 接入方式 |
| --- | --- |
| **Claude** | 在「设置 → 连接器」中添加自定义远程连接器，粘贴 MCP 地址并选择 **OAuth**（留空 Client ID / Secret），完成 Google 授权后在对话中启用 |
| **Gemini** | 在自定义 MCP 连接器中填写 MCP 地址并选择 **OAuth**（兼容消费端与 Gemini Enterprise 回调），授权后即可在对话中调用 |
| **其他客户端** | 任意支持 MCP Streamable HTTP 与 OAuth 2.0（DCR + PKCE）的客户端均使用同一 MCP 地址接入 |

</details>

---

## 常见问题排查

| 现象 | 排查方式 |
| --- | --- |
| **关闭终端后设备离线** | 将下方命令末尾的 `status` 换成 `remote` 重新连接，或[启用后台服务](docs/production.md#5-设备端安装后台服务与本机日志) |
| **设备在线，ChatGPT 未调用工具** | 新建对话并确认已启用 Remote.Command，让其先列出设备；若为空，核对 OAuth 授权账号是否一致 |
| **调用停在「待审批」** | 前往控制台查看调用详情，核对设备与参数后批准或拒绝；批准后查询原任务，避免重复提交 |
| **断线后显示「结果未确认」** | 先检查目标文件或进程状态再决定是否重试；设备重连后会自动补传已保存的结果 |
| **终端提示找不到 `remote-command`** | 使用下方完整路径执行；安装程序会生成固定启动入口，当前 shell 未必已刷新 `PATH` |

### 查看本机状态与诊断

**macOS / Linux**

```sh
~/.remote-command/bin/remote-command status
```

**Windows PowerShell**

```powershell
& "$env:USERPROFILE\.remote-command\bin\remote-command.cmd" status
```

`status` 会输出当前运行版本、配对信息与后台服务状态；设备实际在线情况以控制台为准。需要进一步排查时，可将末尾的 `status` 替换为 `remote --report` 导出诊断摘要。

---

## 进阶用法与配置

<details>
<summary><strong>从终端直接安装，或在无浏览器的电脑上配对</strong></summary>

将以下示例中的 `mcp.example.com` 替换为你的网关域名，仅运行来自可信网关的安装脚本。

**Windows PowerShell**

```powershell
irm https://mcp.example.com/install.ps1 | iex
```

**macOS / Linux**

```sh
curl -fsSL https://mcp.example.com/install.sh | bash
```

通过 SSH 首次安装时，可指定项目目录并在另一台设备的浏览器中完成配对：

```sh
curl -fsSL https://mcp.example.com/install.sh | bash -s -- --no-browser --workspace "$PWD"
```

首次运行未显式指定 `--workspace` 时默认使用当前目录；若当前目录为用户主目录、磁盘根目录或与程序自身目录冲突，将自动改用 `~/RemoteCommand-Workspace`。已有配置时重启会沿用既有工作区。

</details>

<details>
<summary><strong>使用发布包临时运行，或下载服务器部署文件</strong></summary>

已安装 Node.js 24–26 与 npm 的电脑，可从 [GitHub Releases](https://github.com/91270/Remote.Command/releases/tag/v0.9.0) 下载 `remote-command-0.9.0.tgz`，在下载目录执行：

```sh
npx --yes --ignore-scripts --package=./remote-command-0.9.0.tgz remote-command remote
```

服务器管理员可单独下载 [Compose 模板](https://github.com/91270/Remote.Command/releases/download/v0.9.0/remote-command-0.9.0-compose.yaml)；宝塔、1Panel 与离线镜像部署步骤见[生产部署与运维](docs/production.md)。

</details>

<details>
<summary><strong>查看后台任务、取消调用或升级客户端</strong></summary>

- **查询与取消调用**：超时未拿到输出时，可让 AI 调用 `get_tool_result` 查询原任务结果；`cancel_tool_call` 用于取消排队中或待审批的任务。
- **管理已启动进程**：取消任务不会终止已运行的进程。可通过 `start_process` 返回的进程编号配合 `read_process_output` 读取输出，或用 `force_terminate` 结束进程。
- **审批方式兼容说明**：`review_device_call` 仅作预览；支持审批卡片的版本支持对话内确认与独立审批页 `/approve/<taskId>`，旧版 v0.8.1 请按提示前往控制台审批。
- **检查与升级**：执行 `remote-command upgrade --check` 检查新版本，确认后执行 `remote-command upgrade`。若新版本启动或服务检查失败，会自动回退并保留配对配置。
- **Linux 依赖提示**：精简版 Linux 建议安装 `procps`；使用 Markdown 转 PDF 能力需要本机具备 Chrome 或 Chromium。

</details>

<details>
<summary><strong>命令行参数与配置文件说明</strong></summary>

若启动器所在目录已加入 `PATH`，可直接运行下列子命令；否则请使用完整路径调用 `remote-command`：

| 子命令 | 说明 |
| --- | --- |
| `remote-command status` | 查看实际运行版本、固定启动路径、配对设备、工作区与后台服务状态 |
| `remote-command upgrade` | 从网关下载并升级客户端；失败时自动回退至旧版本 |
| `remote-command service <install\|render\|status\|start\|stop\|remove> <CONFIG_PATH>` | 管理用户级后台常驻服务 |
| `remote-command --version` | 打印当前客户端版本号 |

运行 `remote-command remote` 时常用参数如下：

| 参数 | 说明 |
| --- | --- |
| `--config <PATH>` | 指定配置文件路径 |
| `--gateway <URL>` | 首次配置时指定网关的 HTTPS 地址 |
| `--workspace <PATH>` | 首次配置时指定工作目录 |
| `-y, --yes` | 首次配置时接受默认选项（仍需提供网关地址） |
| `--install-service` | 配对后注册并启动用户级后台服务 |
| `--no-browser` | 不自动打开浏览器，仅输出配对链接与短码 |
| `--no-persist-session` | 使用临时会话，仅在内存保留凭据并在正常退出时撤销 |
| `--disable-no-sleep` | 允许 macOS 在运行期间休眠 |
| `-v, --verbose` | 在前台终端输出更详细的参数与结果预览 |
| `--log-file` | 将运行统计记录写入状态目录日志文件（默认不记录参数与结果正文） |
| `--log-task-previews` / `--no-log-task-previews` | 控制是否在持久日志中记录脱敏预览（默认关闭） |
| `--debug` | 输出本地执行器连接与重连调试日志 |
| `--logout` | 解除设备配对并清理本地凭据 |
| `--report` | 打印终端自检报告及修复建议，并导出本地脱敏诊断包 |
| `--lang <en\|zh-CN>` | 指定终端显示语言（优先级：`--lang` > `RCM_LANG` > `agent.json` `language` > 系统语言） |
| `-h, --help` | 显示完整命令行帮助 |

**从源码运行**

复制 [agent.example.json](agent.example.json) 为 `agent.local.json` 并填写网关地址与路径。工作区须提前创建，且不可包含代码仓库、配置文件或私有状态目录。

| 字段 | 说明 |
| --- | --- |
| `gateway` | 自建 Gateway 的 HTTPS 地址（如 `https://mcp.example.com`） |
| `workspace` | 默认工作目录的绝对路径 |
| `stateDir` | Agent 私有状态目录（须位于工作区之外，Unix 权限 `0700`） |
| `allowInsecureLoopback` | 默认关闭；仅在本机调试 `http://127.0.0.1` 时开启 |
| `logToFile` | 开启后将运行统计写入 `<stateDir>/logs/`（默认关闭） |
| `logTaskPreviews` | 是否在日志中保存调用预览（默认关闭） |
| `noSleep` | 在 macOS 上保持系统唤醒（默认开启） |
| `ripgrep` | 可选，指定本地 `rg` 可执行文件路径 |
| `chromePath` | 可选，指定 Chrome 或 Chromium 路径以启用 `write_pdf` 渲染 |
| `language` | 可选，指定终端界面语言（如 `zh-CN`、`en`；未配置时自动识别系统语言并回退英文） |

在仓库根目录按系统选择启动脚本：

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
```

查询状态可执行 `node dist/agent.js status agent.local.json`，导出诊断可执行 `node dist/agent.js report agent.local.json`；仅在需要解除配对时执行 `node dist/agent.js logout agent.local.json`。同一设备身份只能运行一个实例，本地工具进程意外退出时会短暂显示「离线」并由程序自动恢复。

</details>

---

## 工具清单

<details>
<summary><strong>按用途查找工具名</strong></summary>

| 类别 | 工具名称 |
| --- | --- |
| **文件读取** | `read_file`、`read_multiple_files`、`get_file_info`（支持文本、图片、URL、Excel、PDF、DOCX） |
| **文件与目录操作** | `write_file`、`create_directory`、`list_directory`、`move_file`、`edit_block` |
| **PDF 处理** | `write_pdf`（创建、编辑与合并） |
| **终端与进程** | `start_process`、`interact_with_process`、`read_process_output`、`list_sessions`、`list_processes`、`kill_process`、`force_terminate` |
| **全文检索** | `start_search`、`get_more_search_results`、`stop_search`、`list_searches` |
| **配置与统计** | `get_config`、`set_config_value`、`get_usage_stats`、`get_recent_tool_calls` |
| **远程设备与任务** | `list_devices`、`select_device`、`who_am_i`、`get_tool_result`、`cancel_tool_call`、`list_remote_tool_calls`、`review_device_call`、`show_approval_card`、`shutdown` |

</details>

---

## 参考文档

| 我想做什么 | 文档入口 |
| --- | --- |
| 部署网关、备份或恢复数据 | [生产部署与运维](docs/production.md) · [English](docs/production.en.md) |
| 限制命令能访问的目录 | [用 Docker 运行设备程序](docs/agent-isolation.md) · [English](docs/agent-isolation.en.md) |
| 了解请求如何安全到达电脑 | [系统架构](docs/architecture.md) · [English](docs/architecture.en.md) |
| 查看 Web 界面规范与验收步骤 | [界面开发与验收](docs/ui.md) · [English](docs/ui.en.md) |
| 在本机调试或运行测试 | [本地开发](docs/development.md) · [验收记录](docs/verification.md) |
| 查看核心代码与开源许可 | [MIT 许可证](core/LICENSE) · [本地核心说明](core/NOTICE.md) |
