[中文](agent-isolation.md) · [English](agent-isolation.en.md)

# Agent 容器强隔离运行指南

本文档面向高安全边界场景，说明如何使用非 root Docker 容器隔离运行设备端 **Agent**，使终端命令与文件操作仅能接触显式挂载的单一项目目录。

---

## 1. 为什么需要容器强隔离

本机运行 Agent 已具备路径与审批控制，但在允许 AI 客户端直接执行 Shell 命令时，容器隔离可进一步封锁未挂载的本机目录：

| 隔离层级 | 生效范围 | 保护能力与边界 |
| --- | --- | --- |
| **工作区与信任目录** | 文件读写、目录遍历、检索 | 本机解析真实路径并限制文件工具范围，但无法阻止已批准的任意 Shell 进程读写其他目录。 |
| **拦截命令与审批方式** | 所有文件操作与终端命令 | 通过黑名单命令拦截及 **帮我审批** / **请求批准** 人工把关；一旦在 **完全访问** 放行，脚本仍以当前系统用户运行。 |
| **Docker 强隔离（本模板）** | **所有文件与终端进程** | 通过 Linux 挂载命名空间、非 root 用户、全量内核权限剥离与只读根文件系统，从系统层彻底隔绝未挂载的本机文件。 |

> [!TIP]
> 仅做只读代码巡检时，可在 `.env` 将工作区设为 `AGENT_WORKSPACE_MODE=ro`；需要运行构建、测试或脚本时配合容器隔离使用更稳妥。

---

## 2. 容器安全基线

[deploy/agent/Dockerfile](../deploy/agent/Dockerfile) 与 [deploy/agent/compose.yaml](../deploy/agent/compose.yaml) 默认启用以下加固措施：

- **非 root 用户**：容器进程以普通用户 `node`（UID/GID `1000`）运行。
- **最小目录挂载**：
  - `/workspace`：仅挂载指定的单一项目目录（切勿挂载 `/` 或 `$HOME`），支持通过 `AGENT_WORKSPACE_MODE=ro` 从系统层设为只读。
  - `/state`：挂载独立命名卷 `agent-state` 存放配置、设备凭据与待补传结果，与 `/workspace` 彻底隔离。
- **只读根文件系统**：容器根文件系统设置为 `read_only: true`（仅 `/tmp` 使用带 `nosuid,nodev` 标记的内存临时卷）。
- **权限与资源约束**：丢弃全部 Linux 内核权限（`cap_drop: [ALL]`）、禁用提权（`no-new-privileges:true`）、限定进程数与内存上限，且不挂载 Docker Socket。

---

## 3. 快速部署与配对

### 3.1 准备配置

在仓库根目录复制示例环境变量并修改权限：

```sh
cp deploy/agent/agent.env.example deploy/agent/.env
chmod 600 deploy/agent/.env
```

编辑 `deploy/agent/.env`，填入 Gateway 地址与允许访问的项目目录：

```dotenv
# 自建 Gateway 地址（无尾部斜杠）
RCM_GATEWAY=https://mcp.example.com

# 允许 AI 客户端访问的单一项目目录绝对路径（严禁填写 / 或 $HOME）
AGENT_WORKSPACE_DIR=/path/to/your/isolated-workspace

# 可选：rw（可读写）或 ro（只读挂载）
AGENT_WORKSPACE_MODE=rw

# 可选：控制台显示的设备名称
AGENT_DEVICE_NAME=rcm-docker-agent
```

### 3.2 启动隔离容器

```sh
docker compose -f deploy/agent/compose.yaml --env-file deploy/agent/.env up -d --build
```

### 3.3 完成 `--no-browser` 设备配对

容器默认通过 [entrypoint.sh](../deploy/agent/entrypoint.sh) 以 `--no-browser --disable-no-sleep --config /state/agent.json --workspace /workspace` 启动。查看容器日志获取配对链接和 10 位配对码：

```sh
docker compose -f deploy/agent/compose.yaml logs -f agent
```

日志中会打印类似信息：

```text
Pair this device in your browser: https://mcp.example.com/manage?user_code=ABCDE12345
Verify the device code: ABCDE-12345
```

1. 打开上述配对链接，或在控制台点击 **「输入配对码」** 填入 10 位短码。
2. 选择该设备的 **审批方式**（**完全访问**、**帮我审批** 或 **请求批准**）并点击 **「授权设备」**。
3. 几秒后设备即变为 `在线`；配对凭据已持久化在 `agent-state` 卷中，后续重启容器无需重复配对。

---

## 4. 使用场景与配置建议

- **只读巡检与代码审查**：在 `deploy/agent/.env` 设置 `AGENT_WORKSPACE_MODE=ro` 并重建容器，即使执行终端命令也无法修改项目目录。
- **高风险操作人工确认**：在控制台设备列表中将 **审批方式** 切换为 **帮我审批** 或 **请求批准**。当触发需要确认的操作时，AI 客户端会呈现内嵌审批卡片（支持卡片内直接批准并自动继续），同时提供 `/approve/<taskId>` 专用网页链接用于在浏览器核对参数后确认。
- **核对生效配置**：设备上线后，在控制台设备行点击 **「设置 → 高级设置」**，即可只读查看当前工作区路径、本机信任目录、拦截命令清单与客户端版本。

---

## 5. 强隔离验证

1. 验证非 root 身份与只读根文件系统：

```sh
docker compose -f deploy/agent/compose.yaml exec agent id
# 预期输出：uid=1000(node) gid=1000(node) groups=1000(node)

docker compose -f deploy/agent/compose.yaml exec agent touch /app/should-fail 2>&1 || true
# 预期输出：Read-only file system
```

2. 验证本机私有目录不可见：在容器中运行 `ls -la /home/node`，确认容器无法访问任何未挂载的本机目录；通过 ChatGPT 调用 `read_file` 或 `start_process` 尝试读取容器外路径时均应失败或不存在。

---

## 6. 常用运维与排查

- **查看设备状态与生成脱敏诊断包**：
  ```sh
  docker compose -f deploy/agent/compose.yaml exec agent node /app/dist/agent.js status /state/agent.json
  docker compose -f deploy/agent/compose.yaml exec agent node /app/dist/remote-cli.js remote --config /state/agent.json --report
  ```
- **注销设备并停止容器**：
  ```sh
  docker compose -f deploy/agent/compose.yaml exec agent node /app/dist/remote-cli.js remote --config /state/agent.json --logout
  docker compose -f deploy/agent/compose.yaml down
  # 如需彻底清理状态卷，可追加 -v
  ```
- **源码更新后重建镜像**：
  ```sh
  git pull && docker compose -f deploy/agent/compose.yaml --env-file deploy/agent/.env up -d --build
  ```
- **Linux 目录写入权限报错（`EACCES`）**：容器内 `node` 用户的 UID/GID 为 `1000`，可将本机工作区目录权限调整为 `1000:1000`（不建议使用 root 运行容器）。
- **使用 `write_pdf` 转换 Markdown**：默认精简镜像未内置浏览器，如需在隔离容器导出 PDF，可在 Dockerfile 补充安装 `chromium` 并设置 `RCM_CHROME_PATH=/usr/bin/chromium`。
