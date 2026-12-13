[中文](plugin-marketplace.md) · [English](plugin-marketplace.en.md)

# OpenAI / Codex 插件市场包接入指南

`Remote.Command` 内置符合 OpenAI Agent Plugin 与插件市场规范的清单与 Skill（`.agents/plugins/marketplace.json` + `plugins/remote-command/`），可通过三种方式导入，并随包同步真实版本号与操作规范。

---

## 1. 直接从 Gateway Git URL 添加（推荐）

Gateway 原生内置只读 Git Smart HTTP 插件市场入口 `/plugin.git`，自动写入当前服务器的 `PUBLIC_ORIGIN` 与真实版本号，无需额外配置或自建 Git 仓库：

1. 在客户端打开 **添加插件市场 → 从 Git URL 添加**。
2. 填入你的网关地址：

```text
https://你的网关域名/plugin.git
```

3. 选择安装 `remote-command` 并按提示完成 OAuth 2.0 授权。
4. 每次服务端升级后，在客户端刷新该插件市场即可同步最新版本号与 Skill（也可以通过 Codex CLI 执行 `codex plugin marketplace add https://你的网关域名/plugin.git`）。

---

## 2. 从本地文件夹导入（控制台一键导出 `.zip`）

1. 登录管理控制台 `/manage`，展开「其他远程接入」，点击 **下载本地插件包**（或访问 `https://你的网关域名/install/plugin.zip`）。
2. 解压下载的 `remote-command-plugin-<版本号>.zip`，得到 `remote-command-plugin` 文件夹。
3. 在客户端打开 **添加插件市场 → 从本地文件夹添加**，选中解压后的 `remote-command-plugin` 文件夹即可。

---

## 3. 从 GitHub 仓库导入

如果你希望通过自己的 GitHub 仓库分发，可 Fork 本仓库并将 `plugins/remote-command/.mcp.json` 中的占位地址修改为实际网关入口，再从客户端通过 **从 GitHub 仓库添加** 导入（或在 Codex CLI 运行 `codex plugin marketplace add <owner/repo>`）。

---

## 4. 目录结构与安全边界

| 路径 | 作用 |
| --- | --- |
| `.agents/plugins/marketplace.json` | 插件市场目录索引与安装策略声明 |
| `plugins/remote-command/.codex-plugin/plugin.json` | 插件名称、真实版本号（与服务端/Agent 自动同步）、图标及界面信息 |
| `plugins/remote-command/.mcp.json` | Streamable HTTP 远端 MCP 连接入口配置 |
| `plugins/remote-command/skills/remote-command/SKILL.md` | 内置操作规范：先只读排查、变更先出方案、审批卡片与不可信输出边界 |

- **零凭据暴露**：`/plugin.git` 与 `/install/plugin.zip` 仅暴露公开清单、图标、Skill 说明与你的网关公开访问地址，**不包含任何 OAuth 令牌、设备凭据或本机私有状态**。
- **权限仍在服务端与本机把关**：安装后首次连接仍需完成 Google + OAuth 2.0 PKCE 授权；工作区范围与高危命令审批边界始终由本机 Agent 强制执行。
