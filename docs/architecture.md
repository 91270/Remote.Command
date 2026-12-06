[中文](architecture.md) · [English](architecture.en.md)

# 系统架构与核心复用

本文档说明 **Remote.Command** 的整体链路、分层职责、安全边界，以及对上游 Desktop Commander 核心的复用方式。早期对上游 0.3.3 与 0.3.4 版本的调研归档见 [客户端分析](client-analysis.md) 与 [官方架构核对](official-architecture.md)。

---

## 整体链路

```mermaid
flowchart LR
    User["ChatGPT / AI 客户端"] -->|OAuth S256 & Streamable HTTP| Nginx["反向代理 Nginx (域名 / TLS)"]
    Owner["Web 控制台 (/manage)"] -->|Google 登录与设备管理| Nginx
    Agent["设备端 Agent"] -->|HTTPS 长轮询外连 (/device/sync)| Nginx
    Nginx -->|反向代理 :8787| Gateway["Gateway 容器"]
    Gateway --> Storage["SQLite (用户 / 设备 / 任务 / 配额 / 安全日志)"]
    Agent -->|stdio| Core["Desktop Commander 0.3.3 核心"]
```

---

## 分层职责

| 模块 | 核心职责 |
| --- | --- |
| **MCP Gateway** | 提供 Streamable HTTP 接入（`/mcp`）、OAuth 2.0 PKCE 与动态客户端注册（`/oauth/register`）、设备路由、任务队列及结果查询。 |
| **账号与额度体系** | 控制台 `/manage` 采用 Google 登录，按账号隔离设备、调用记录与 OAuth 授权，支持邀请注册、Free 每月 10,000 次额度、Pro 兑换码及管理员后台治理。 |
| **设备配对与同步** | 支持浏览器短码配对与一次性令牌配对，服务端只存储设备凭据哈希。Agent 通过 `/device/sync` 发起 25 秒 HTTP 长轮询接收任务、取消指令与策略更新。 |
| **本地执行与恢复** | Agent 确认本地 stdio 工具服务就绪后上线。调用结果先落盘至 `<stateDir>/pending-results`，确认回传后清理；断线重连时自动补传并去重，无法确认结果时标注明确状态而不盲目重试。 |
| **控制台与运维分层** | 普通用户界面提供设备管理、用量图表、套餐兑换、中文化操作记录与安全日志；Gateway 运行状态、客户端版本分布与全站日志统一归入管理员后台。 |

---

## 安全边界与审批机制

- **默认工作区与路径校验**：设备启动时绑定默认工作区目录，文件工具在解析真实路径（含符号链接）后校验工作区与本机信任目录范围。Agent 私有状态与配置文件始终处于硬保护之下，拒绝任何远程读写。
- **三档审批方式**：设备权限统一由控制台的 **审批方式** 控制，支持随时热切换：
  - **完全访问**：工作区内外直接执行，无需控制台确认。
  - **帮我审批**：工作区与本机信任目录内按风险自动判断并支持记住放行规则；工作区外路径一律需在控制台批准，且不记住规则。
  - **请求批准**：所有文件读写与命令执行均需在控制台批准后运行。
- **操作系统级强隔离**：已批准的终端命令以运行 Agent 的系统用户权限执行。需要从操作系统层面隔离项目外目录时，可使用 [Agent 容器强隔离指南](agent-isolation.md) 中的非 root 容器模板。
- **队列容量与数据清理**：单台设备上限为 4 个并发运行与 64 个排队任务（单账号 8 并发、128 排队，排队 15 分钟过期）。调用参数与输出正文默认保留 30 分钟后自动清理，仅保留记录摘要与统计计数。

---

## 本地核心复用基线

- **上游基线**：采用 [@wonderwhy-er/desktop-commander@0.3.3](https://www.npmjs.com/package/@wonderwhy-er/desktop-commander/v/0.3.3)（MIT 许可，修订 `bce370e9395f5bc74eda34913e5ae1dee48df8f8`）。
- **本地适配**：通过 `src/dc-core.ts` 启动本地核心并用本地适配器替换官方遥测、rollouts、反馈上报与欢迎页，核心配置与运行历史保存于设备私有状态目录。
- **导出工具**：提供 25 个本地文件、检索与终端工具及 2 个调用审阅界面资源，完整保留文本、图片与结构化返回内容。
- **许可与清单**：[MIT 许可证](../vendor/desktop-commander-full/LICENSE) · [本地改动说明](../vendor/desktop-commander-full/NOTICE.md) · [文件清单](../vendor/desktop-commander-full/manifest.json) · [生成脚本](../scripts/prepare-dc-core.mjs)

---

## 与早期官方托管方案的差异

| 维度 | 早期官方托管方案（0.3.3/0.3.4 调研） | Remote.Command 自建实现 |
| --- | --- | --- |
| **认证与账户** | 官方托管账号与 OAuth 服务 | 自建 Google 登录隔离与 OAuth 2.0 DCR / PKCE |
| **同步通道** | Supabase Broadcast + PostgREST + MQTT | 单一 HTTPS 出站长轮询（`/device/sync`）+ SQLite 事务租约 |
| **审批控制** | 本地能力开关与控制台审阅预览 | 默认工作区路径解析 + 三档审批方式与控制台一键确认 |
| **隐私与运维** | 托管控制台与内置隐私清理 | 自建 `/manage` 控制台、30 分钟正文清理、在线备份恢复与脱敏诊断包 |
