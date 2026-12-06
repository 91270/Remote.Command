[中文](architecture.md) · [English](architecture.en.md)

# 系统架构与核心复用

本文档说明 **Remote.Command** 的系统分层、任务同步与恢复机制，以及对上游 Desktop Commander 核心的复用方式。早期对上游 0.3.3/0.3.4 托管服务的调研归档见 [官方架构核对](official-architecture.md) 与 [客户端分析](client-analysis.md)。

---

## 整体架构

```mermaid
flowchart LR
    User["ChatGPT / Codex / MCP 客户端"] -->|OAuth S256 & Streamable HTTP| Nginx["宿主机 Nginx (域名 / TLS)"]
    Owner["Web 控制台 (/manage)"] -->|Google OIDC 登录与设备管理| Nginx
    Agent["设备端 Agent"] -->|HTTPS 长轮询外连 (/device/sync)| Nginx
    Nginx -->|反向代理 :8787| Gateway["Gateway 容器"]
    Gateway --> Storage["SQLite (用户 / 设备 / 任务 / 配额 / 审计)"]
    Agent -->|stdio| Core["Desktop Commander 0.3.3 核心"]
    Operator["本机终端审批 (可选)"] --> Agent
```

---

## 本地核心复用基线

- **上游基线**：[@wonderwhy-er/desktop-commander@0.3.3](https://www.npmjs.com/package/@wonderwhy-er/desktop-commander/v/0.3.3)（Git 修订 `bce370e9395f5bc74eda34913e5ae1dee48df8f8`）。
- **核心适配**：`src/dc-core.ts` 启动完整 MIT 本地核心，用本地适配器替换官方遥测、rollouts、反馈上报与欢迎页；核心配置与调用历史写入设备私有状态目录。
- **导出能力**：25 个 Desktop Commander 工具与 2 个 MCP App 资源，完整保留文本、图片、`structuredContent` 与 `_meta`。
- **许可与清单**：[MIT 许可证](../vendor/desktop-commander-full/LICENSE) · [本地修改说明](../vendor/desktop-commander-full/NOTICE.md) · [文件清单](../vendor/desktop-commander-full/manifest.json) · [再生成脚本](../scripts/prepare-dc-core.mjs)

---

## 分层职责

| 模块 | 实现机制 |
| --- | --- |
| **MCP Gateway** | 提供 Streamable HTTP（`/mcp`）、OAuth 2.0 S256 与动态客户端注册（`/oauth/register`）、设备路由、任务队列及结果查询。Docker 镜像仅打包 Gateway 运行时依赖、工具 Schema 与控制台前端。 |
| **多租户与账号体系** | 控制台 `/manage` 使用 Google OIDC 登录，按 `user_id` 隔离设备、任务与 OAuth 授权。支持管理员指定（`ADMIN_GOOGLE_EMAILS`）、注册模式切换（`invite_only` / `open` / `closed`）、邀请码、Free（10,000 次有效设备调用/月）与 Pro 兑换码，以及管理员后台治理。 |
| **设备配对与同步** | 支持 S256 浏览器短码配对与 10 分钟一次性邀请码；设备凭证由 Agent 本地生成，服务端只保存哈希。Agent 通过 `/device/sync` 发起 25 秒 HTTP Long Polling（由 `SyncHub` 唤醒，兼容旧版短轮询），同步下发任务、取消信号与设备权限/策略。 |
| **本地执行器** | Agent 在 stdio `listTools` 检查通过后上报在线。子进程异常退出时先撤下在线状态再退避重启，恢复期间 Gateway 暂停向该设备派发任务。 |
| **状态恢复与结果确定性** | SQLite 持久化任务状态与租约（默认 6 分钟，Agent 执行期间续期）。Agent 完成工具调用后先将结果写入 `<stateDir>/pending-results`，收到 Gateway 确认后再删除；断线重连或重启时自动补传并去重。无法确认执行结果的断线/超期任务返回结构化 `outcome` 原因。 |
| **安全边界与审批** | 控制台按设备独立下发能力范围（`read` / `write` / `exec`）与三档远端审批模式（`full` 完全访问 / `smart` 帮我审批 / `ask` 请求批准，支持 `/manage?approve=<taskId>` 一键审批与记住放行规则），并在高级设置中支持正交的本机终端 `y/n` 确认（`approvalMode`：`client` / `exec-only` / `strict`）。文件工具在路径解析后校验 `workspace` 与 `allowedDirectories` 上限；已执行命令继承运行 Agent 的 OS 用户权限，生产隔离建议配合 [Agent Docker 强隔离模板](agent-isolation.md)。 |
| **数据保留与配额** | 单设备上限为 **4 个并发任务**、**64 个排队任务**（单用户 8 并发、128 排队；排队 15 分钟过期）。终态任务正文默认保留 **30 分钟**（`RCM_RESULT_TTL_MINUTES`），元数据保留 **7 天**，脱敏用量统计保留 **210 天**，审计日志保留 **90 天**。 |
| **部署与诊断** | Gateway 容器默认绑定 `0.0.0.0:8787`（支持 `GATEWAY_BIND_IP=127.0.0.1` 收紧到本机回环），由宿主机 Nginx 终止 TLS。Agent 支持三平台系统服务托管（`service` 子命令）、自检升级（`upgrade` 子命令）与 `--report` 结构化 `[PASS]`/`[WARN]`/`[FAIL]` 终端自检和脱敏诊断包导出；`/manage` 提供离线设备排查指引及管理员系统健康快照（`GET /manage/api/admin/health`），持久文件日志默认不记录任务正文。 |

---

## 与早期官方托管架构的差异

| 维度 | 早期官方托管架构（0.3.3/0.3.4 调研） | Remote.Command 自建实现 |
| --- | --- | --- |
| **接入与认证** | 官方 OAuth + DCR，托管账号体系 | Google OIDC 多租户 + 自建 OAuth S256 / DCR |
| **任务通道** | Supabase Realtime Broadcast + PostgREST 认领 + 可选 MQTT 通知 | 单一 HTTPS 出站长轮询（`/device/sync`）+ SQLite 事务租约 |
| **工具与资源** | 25 个本地工具 + 2 个 MCP App 资源 | 复用同一套 25 个本地工具与 2 个 MCP App 资源 |
| **任务查询与审批** | `get_tool_result`、`list_remote_tool_calls`、`review_device_call` | 兼容上述工具并补充 `cancel_tool_call`，支持三档远端审批（`full` / `smart` / `ask`）与正交的本机 `client` / `exec-only` / `strict` 确认模式 |
| **运维与隐私** | 官方控制台与托管数据清理 | 自建 `/manage` 控制台、在线 SQLite 备份恢复、30 分钟正文自动清空、本地脱敏诊断包 |
