[中文](README.md) · [English](README.en.md)

# Remote.Command

[![最新版本](https://img.shields.io/github/v/release/91270/Remote.Command?label=Release&color=135DCC)](https://github.com/91270/Remote.Command/releases/latest)
[![CI](https://img.shields.io/github/actions/workflow/status/91270/Remote.Command/ci.yml?branch=main&label=CI)](https://github.com/91270/Remote.Command/actions/workflows/ci.yml)
[![Node.js 24–26](https://img.shields.io/badge/Node.js-24%E2%80%9326-287846?logo=nodedotjs&logoColor=white)](package.json)
[![Remote MCP](https://img.shields.io/badge/Remote-MCP-495974)](docs/architecture.md)
![支持平台 · macOS / Linux / Windows](https://img.shields.io/badge/macOS%20%7C%20Linux%20%7C%20Windows-495974)

Remote.Command 让 ChatGPT 在你的电脑上查找文件、阅读代码或运行命令。电脑会主动连接你指定的网关，不需要公网 IP，也不用开放入站端口。

<table>
  <tr>
    <td>
      <strong>演示站点</strong> · <a href="https://remote.mcp.592.la/"><strong>remote.mcp.592.la ↗</strong></a><br>
      无需自行部署，可直接登录控制台并体验设备配对与连接流程。<br><br>
      <a href="https://remote.mcp.592.la/"><img src="https://img.shields.io/badge/%E6%89%93%E5%BC%80%E6%BC%94%E7%A4%BA%E7%AB%99%E7%82%B9-135DCC?style=for-the-badge" alt="打开演示站点" /></a>
    </td>
  </tr>
</table>

**已有控制台地址？** 从下面的配对步骤开始。如果你要自己搭建服务，请先读[部署指南](docs/production.md)。开发者可以[在本机运行网关](docs/development.md)。

## 安装并配对设备

1. 用 Google 账号登录控制台，例如 `https://mcp.example.com/manage`。如果首次注册需要邀请码，请联系管理员。
2. 在「我的设备」点击 **+ 添加设备**，选择电脑的操作系统。默认情况下，关闭终端后设备会离线。想让它继续运行，请先勾选「注册为后台常驻服务」。
3. 在要连接的电脑上打开终端，进入项目目录，粘贴控制台提供的安装命令。Windows 用户也可以下载并双击 `remote-windows.cmd`。安装程序会检查 Node.js 版本，需要时下载便携版。
4. 核对配对页上的设备名称、短码和工作目录。如果浏览器没有自动打开，在控制台点击「输入配对码」，填入终端显示的短码。

**授权前先选审批方式。** 配对页默认选中「完全访问」，工作目录以外的操作也无需在控制台确认。想每次都先确认，请选「请求批准」。

| 审批方式 | 什么时候需要你确认 |
| --- | --- |
| 请求批准 | 每次读写文件或执行命令前 |
| 帮我审批 | 工作区和本机信任目录内按风险判断，可记住部分批准规则。其他目录每次都要确认，不能记住规则 |
| 完全访问 | 工作区内外均无需在控制台确认 |

点击 **授权设备**。等设备显示「在线」后，就可以连接 ChatGPT。以后可在设备列表更改审批方式，在「设置 → 高级设置」核对信任目录和拦截命令。

工作区是默认工作目录。文件工具会检查真实路径，并保护设备程序自己的配置和凭据。终端命令以运行程序的系统用户身份执行。若只想让它接触一个项目，可用 [Docker 隔离工作区](docs/agent-isolation.md)。

## 连接 ChatGPT

1. 在「我的设备」的「连接 AI 客户端」区域点击「复制 MCP 地址」。同一个网关共用一个 MCP 地址，例如 `https://mcp.example.com/mcp`。授权时登录的账号决定能看到哪些设备。
2. 在 ChatGPT 中添加自定义 MCP 连接，粘贴地址并选择 **OAuth**。无需手填 Client ID 或 Secret。
3. 在授权页核对账号和 AI 客户端，点击「确认授权」。如果信息不符，点击「拒绝授权」。
4. 在新对话中启用 Remote.Command，发送下面这句话。

> 使用 Remote.Command 列出我当前在线的设备，不要修改任何文件。

看到刚才配对的设备后，可以再试一次文件读取。多台设备在线时，先注明设备名称。

> 在我的笔记本上列出工作区第一层的文件，读一下 README，告诉我这个项目怎么启动。先不要运行命令。

<details>
<summary>连接 Claude、Gemini 或其他 AI 客户端</summary>

网关默认已放行 Claude、Gemini 官方 OAuth 回调域名以及本机回环地址，无需额外配置环境变量，直接复用同一个 MCP 地址（例如 `https://mcp.example.com/mcp`）即可：

- **Claude**：在「设置 → 连接器」中添加自定义远程连接器，粘贴 MCP 地址并选择 **OAuth**（留空 Client ID / Secret），完成 Google 授权后在对话中启用。
- **Gemini**：在自定义 MCP 连接器中填写 MCP 地址并选择 **OAuth**（兼容消费端与 Gemini Enterprise 回调），授权后即可让 Gemini 列出在线设备。
- **其他客户端**：任意支持 MCP Streamable HTTP 与 OAuth 2.0（DCR + PKCE）的客户端均使用同一 MCP 地址接入。

</details>

## 遇到问题怎么办

| 现象 | 先做什么 |
| --- | --- |
| 关闭终端后设备离线 | 把下方命令末尾的 `status` 换成 `remote`，重新连接，或[启用后台服务](docs/production.md#5-设备端安装后台服务与本机日志) |
| 设备在线，ChatGPT 却没有调用工具 | 新建对话，确认已启用 Remote.Command，再让它列出设备。若列表为空，核对授权账号 |
| 操作停在「待审批」 | 到控制台查看调用记录，核对设备和参数后批准或拒绝。批准后查询原任务，不要重复提交 |
| 断线后显示「结果未确认」 | 先检查目标文件或进程是否已改变，再决定是否重试。已保存的结果会在设备重连后自动补传 |
| 找不到 `remote-command` 命令 | 用下面的完整路径运行。安装程序会创建启动文件，终端未必能直接找到它 |

**macOS / Linux**

```sh
~/.remote-command/bin/remote-command status
```

**Windows PowerShell**

```powershell
& "$env:USERPROFILE\.remote-command\bin\remote-command.cmd" status
```

`status` 显示版本、配对信息和后台服务状态。设备当前是否在线，以控制台为准。需要进一步排查时，将末尾的 `status` 换成 `remote --report`。

## 安装和使用细节

<details>
<summary>从终端安装，或在没有浏览器的电脑上配对</summary>

把 `mcp.example.com` 换成你的网关域名。只运行来自可信网关的安装脚本。

**Windows PowerShell**

```powershell
irm https://mcp.example.com/install.ps1 | iex
```

**macOS / Linux**

```sh
curl -fsSL https://mcp.example.com/install.sh | bash
```

通过 SSH 首次安装时，可以指定已存在的项目目录，并在另一台设备上打开配对链接。

```sh
curl -fsSL https://mcp.example.com/install.sh | bash -s -- --no-browser --workspace "$PWD"
```

首次配置未指定工作区时，程序默认使用当前目录。如果当前目录是用户主目录、磁盘根目录，或与安装目录等冲突，会改用 `~/RemoteCommand-Workspace`。已有配置时，重新启动会沿用原来的工作区。

</details>

<details>
<summary>用发布包临时运行，或下载服务器部署文件</summary>

已安装 Node.js 24–26 和 npm 的电脑，可以从 [GitHub Releases](https://github.com/91270/Remote.Command/releases/tag/v0.9.0) 下载 `remote-command-0.9.0.tgz`，在下载目录执行下面的命令。首次运行可能需要联网安装依赖。

```sh
npx --yes --ignore-scripts --package=./remote-command-0.9.0.tgz remote-command remote
```

服务器可单独下载 [Compose 文件](https://github.com/91270/Remote.Command/releases/download/v0.9.0/remote-command-0.9.0-compose.yaml)。宝塔、1Panel 和离线镜像的配置见[生产部署指南](docs/production.md)。

</details>

<details>
<summary>查看后台任务、取消调用或升级设备程序</summary>

- 超时还没拿到结果时，让 AI 用 `get_tool_result` 查询原任务。`cancel_tool_call` 可以取消排队或待审批的任务。
- 取消请求不会停止已经启动的进程。`start_process` 返回进程编号，`read_process_output` 用它读取输出，`force_terminate` 用它结束进程。
- `review_device_call` 仅供预览。支持审批卡片的版本可在对话内确认，也可打开 `/approve/<taskId>`。使用 v0.8.1 时，请按提示前往控制台审批。
- 用 `remote-command upgrade --check` 检查更新，再用 `remote-command upgrade` 升级。新版本启动或服务检查失败时会自动回退。
- 精简版 Linux 建议安装 `procps`。将 Markdown 转成 PDF 还需要 Chrome 或 Chromium。

</details>

<details>
<summary>命令行参数和手动配置</summary>

如果启动文件所在目录已加入 PATH，可以直接使用下面的命令。否则请用上面的完整路径替换 `remote-command`。

- `remote-command status`　查看实际运行版本、固定启动入口、已配对设备、工作区与后台服务状态。
- `remote-command upgrade`　从网关下载并安装新版本。如果启动或健康检查失败，程序会退回旧版本，保留配对设置。
- `remote-command service <install|render|status|start|stop|remove> <CONFIG_PATH>`　管理用户级后台常驻服务。
- `remote-command --version`　打印当前客户端版本号。

运行 `remote-command remote` 时可选用以下参数。

| 参数 | 说明 |
| --- | --- |
| `--config <PATH>` | 指定配置文件路径 |
| `--gateway <URL>` | 首次配置时指定网关的 HTTPS 地址 |
| `--workspace <PATH>` | 首次配置时指定工作目录 |
| `-y, --yes` | 首次配置时接受默认选项，仍需提供网关地址 |
| `--install-service` | 配对后注册并启动用户级后台服务 |
| `--no-browser` | 不自动打开浏览器，仅输出配对链接与短码 |
| `--no-persist-session` | 使用临时会话，仅在内存保留凭据并在正常退出时撤销 |
| `--disable-no-sleep` | 允许 macOS 在运行期间休眠 |
| `-v, --verbose` | 在前台终端输出更详细的参数与结果预览 |
| `--log-file` | 将运行统计记录写入状态目录日志文件（默认不记录参数与结果正文） |
| `--log-task-previews` / `--no-log-task-previews` | 控制是否在持久日志中记录参数与输出预览（默认关闭） |
| `--debug` | 输出本地执行器连接与重连调试日志 |
| `--logout` | 解除这台设备的配对并清理本地凭据 |
| `--report` | 打印终端自检报告及修复建议，并导出本地脱敏诊断包 |
| `--lang <en\|zh-CN>` | 指定终端显示语言（优先级：`--lang` > `RCM_LANG` > `agent.json` 的 `language` > 系统语言） |
| `-h, --help` | 显示完整命令行帮助 |

**从源码运行**

将 [agent.example.json](agent.example.json) 复制为 `agent.local.json`，填写网关地址和路径。工作区需要提前创建，不能包含仓库、配置文件或私有状态目录。

| 字段 | 说明 |
| --- | --- |
| `gateway` | 自建 Gateway 的 HTTPS 地址（如 `https://mcp.example.com`） |
| `workspace` | 默认工作目录的绝对路径 |
| `stateDir` | Agent 私有状态目录（须位于工作区之外，Unix 权限为 `0700`） |
| `allowInsecureLoopback` | 默认关闭。只在本机调试 `http://127.0.0.1` 时开启 |
| `logToFile` | 开启后将运行统计写入 `<stateDir>/logs/`，默认关闭 |
| `logTaskPreviews` | 在日志中保存调用预览，默认关闭 |
| `noSleep` | 在 macOS 上保持系统唤醒，默认开启 |
| `ripgrep` | 可选，指定本地 `rg` 可执行文件路径 |
| `chromePath` | 可选，指定本机 Chrome 或 Chromium 路径以启用 `write_pdf` 渲染 |
| `language` | 可选，指定终端界面语言（如 `zh-CN`、`en`；未配置时自动识别系统语言并回退英文） |

在仓库根目录按系统选择一个启动脚本。

```sh
# macOS / Linux
./launch.sh agent.local.json
```

```powershell
# Windows PowerShell
.\launch.ps1 agent.local.json
```

也可手动编译并启动。

```sh
npm ci --include=dev --ignore-scripts
npm run build

# 首次连接配对（后续可直接启动）
node dist/agent.js connect agent.local.json
```

查询状态用 `node dist/agent.js status agent.local.json`，生成报告用 `node dist/agent.js report agent.local.json`。只有确定要解除配对时才运行 `node dist/agent.js logout agent.local.json`。

同一设备身份只能启动一个实例。本地工具进程意外退出后，设备暂时显示「离线」，程序会自动尝试恢复。

</details>

## 工具清单

<details>
<summary>按用途查找工具名</summary>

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

## 参考文档

| 我想做什么 | 去哪里找 |
| --- | --- |
| 部署网关、备份或恢复数据 | [生产部署与运维](docs/production.md) |
| 限制命令能访问的目录 | [用 Docker 运行设备程序](docs/agent-isolation.md) · [English](docs/agent-isolation.en.md) |
| 在本机调试或运行测试 | [本地开发](docs/development.md) · [验收记录](docs/verification.md) |
| 了解请求如何到达电脑 | [系统架构](docs/architecture.md) |
| 了解核心代码与开源许可 | [MIT 许可证](core/LICENSE) · [本地核心说明](core/NOTICE.md) |
