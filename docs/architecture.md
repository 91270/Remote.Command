[中文](architecture.md) · [English](architecture.en.md)

# 一次请求如何到达你的电脑

假设你让 ChatGPT 读项目里的 README。ChatGPT 把请求交给网关，电脑上的设备程序（Agent）从网关领取任务，读取文件后把结果传回去。电脑主动发起连接，无需开放入站端口。

```mermaid
flowchart LR
    User["ChatGPT / AI 客户端"] -->|OAuth + Streamable HTTP| Nginx["反向代理 Nginx (域名 / TLS)"]
    Owner["Web 控制台 (/manage)"] -->|Google 登录与设备管理| Nginx
    Agent["设备端 Agent"] -->|"HTTPS 长轮询 /device/sync"| Nginx
    Nginx -->|反向代理 :8787| Gateway["Gateway 容器"]
    Gateway --> Storage["SQLite (用户 / 设备 / 任务 / 配额 / 安全日志)"]
    Agent -->|stdio| Core["Desktop Commander 0.3.3 核心"]
```

## 哪个账号能访问哪台设备

1. 你在 `/manage` 用 Google 登录，用浏览器短码或一次性令牌配对设备。一次性令牌有效期为 10 分钟。网关只保存设备凭据的哈希值。
2. AI 客户端通过 `/oauth/register` 动态注册，使用 OAuth 2.0 和 PKCE 获取授权，再通过 `/mcp` 发送请求。每个账号有自己的设备、调用记录和授权。
3. 只有一台设备在线时，网关可以直接选中它。有多台时，客户端可在请求里指定设备，或用 `select_device` 选择。开发版按 MCP 会话保存选择，没有会话 ID 时按授权连接保存。

用户能在控制台查看用量和套餐。Free 默认每月 10,000 次有效设备调用，Pro 不限次数。只有管理员能查看全站运行情况和设备版本分布。

## 哪些操作要先确认

配对时默认选中「完全访问」。在设备列表里可以随时更改审批方式。

| 审批方式 | 工作区和信任目录内 | 其他目录 |
| --- | --- | --- |
| 完全访问 | 无需控制台确认 | 无需控制台确认 |
| 帮我审批 | 按风险判断，可记住部分规则 | 每次确认，不记住规则 |
| 请求批准 | 每次读写或执行命令前确认 | 同样每次确认 |

文件工具会解析符号链接，按真实路径检查访问范围。设备程序保护自己的配置和私有状态。终端命令继承运行程序的系统用户权限，若需要限制命令能接触的本机目录，可[用 Docker 单独挂载项目](agent-isolation.md)。

## 如果设备断线

本地工具准备好后，设备才会显示「在线」。设备程序通过 `/device/sync` 获取任务、取消通知和策略更新。每次长轮询默认最多等待 25 秒。

- 任务已完成，结果已保存。设备将结果暂存在 `<stateDir>/pending-results`。重连后自动补传，网关去重并确认收到后，设备才删除本地副本。
- 任务中断，结果无法确认。控制台会提示「结果未确认」。先查文件或进程的实际状态，避免重复写入。

默认每台设备最多同时运行 4 个任务，另有 64 个排队名额。同一账号下的所有设备合计最多运行 8 个任务，另有 128 个排队名额。排队任务 15 分钟后过期。网关默认在任务结束 30 分钟后清理参数和结果，保留摘要和统计。

## 本地工具从哪里来

`src/dc-core.ts` 通过标准输入输出连接 Desktop Commander 0.3.3，提供 25 个工具和 2 个界面资源。文本、图片和结构化结果都可以返回给客户端。项目用本地实现替换了上游的遥测、功能分发、反馈上报和欢迎页。配置与历史记录保存在设备私有目录。

- 采用 [@wonderwhy-er/desktop-commander@0.3.3](https://www.npmjs.com/package/@wonderwhy-er/desktop-commander/v/0.3.3)（MIT 许可，修订 `bce370e9395f5bc74eda34913e5ae1dee48df8f8`）。
- [MIT 许可证](../vendor/desktop-commander-full/LICENSE) · [本地改动说明](../vendor/desktop-commander-full/NOTICE.md) · [文件清单](../vendor/desktop-commander-full/manifest.json) · [生成脚本](../scripts/prepare-dc-core.mjs)

早期版本的比较依据见[客户端分析](client-analysis.md)和[官方架构核对](official-architecture.md)。

| 维度 | 早期官方托管方案（0.3.3/0.3.4 调研） | Remote.Command 自建实现 |
| --- | --- | --- |
| **认证与账户** | 官方托管账号与 OAuth 服务 | 自建 Google 登录隔离与 OAuth 2.0 DCR / PKCE |
| **同步通道** | Supabase Broadcast + PostgREST + MQTT | 单一 HTTPS 出站长轮询（`/device/sync`）+ SQLite 事务租约 |
| **审批控制** | 本地能力开关与控制台审阅预览 | 默认工作区路径解析 + 三档审批方式与控制台一键确认 |
| **隐私与运维** | 托管控制台与内置隐私清理 | 自建 `/manage` 控制台、30 分钟正文清理、在线备份恢复与脱敏诊断包 |
