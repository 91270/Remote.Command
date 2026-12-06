[中文](agent-isolation.md) · [English](agent-isolation.en.md)

# Agent Docker 强隔离运行指南

本文档面向需要在高安全边界下运行 **Remote.Command Agent** 的场景，提供非 root 最小化容器镜像、加固版 Docker Compose 模板与强隔离验收步骤。

---

## 1. 为什么需要容器强隔离

Remote.Command 本机内置了两层软/应用级边界：

| 边界机制 | 生效范围 | 定位与限制 |
| :--- | :--- | :--- |
| **`workspace` 与 `allowedDirectories`** | 文件读写、目录枚举、全文搜索 | 由本机 `dc-core.ts` 与文件工具强制校验，确保文件工具不越出工作区；**但无法限制已授权的 `exec` Shell 进程**。 |
| **`blockedCommands` 与审批模式** | 终端命令拦截与控制台/本机确认 | 防止误执行高危系统命令；但一旦在远端「完全访问」且本机 `client` 模式下放行自定义脚本，进程仍以宿主机当前用户权限运行。 |
| **Docker 容器强隔离（本模板）** | **所有文件与终端进程** | 利用 Linux 挂载命名空间、非 root 用户、丢弃全部内核能力与只读根文件系统，从操作系统层面隔离宿主机未挂载目录，即使执行任意 Shell 命令也无法访问宿主机其他路径。 |

> [!TIP]
> 只读浏览代码时，在控制台将权限设为 **「仅读取」** 即可；需要让 AI 在项目里跑测试、编译或执行脚本（`exec`）时，建议启用本容器模板。

---

## 2. 镜像与 Compose 安全基线

[deploy/agent/Dockerfile](../deploy/agent/Dockerfile) 与 [deploy/agent/compose.yaml](../deploy/agent/compose.yaml) 默认启用以下安全加固：

- **非 root 运行（`USER node`）**：容器内进程以普通用户 `node`（UID/GID `1000`）运行，不拥有宿主机或容器 root 权限。
- **最小挂载面**：
  - `/workspace`：仅挂载你显式指定的单一宿主机项目目录（**严禁挂载 `/` 或 `$HOME`**）。支持通过 `AGENT_WORKSPACE_MODE=ro` 在宿主机内核层面强制只读。
  - `/state`：独立 Docker 命名卷 `agent-state`，存放 `agent.json`、`identity.json`、`core/config.json` 与断点结果，与 `/workspace` 分开挂载，容器内文件工具无法读写 `/state`。
- **只读根文件系统（`read_only: true`）**：容器根文件系统不可写（`/tmp` 使用带 `nosuid,nodev` 的内存 `tmpfs`），防止被篡改运行代码或系统工具。
- **最小权限与进程限制**：`cap_drop: [ALL]`、`security_opt: [no-new-privileges:true]`、`init: true`（内置 `tini` 回收僵尸进程）、`pids_limit: 256`、`mem_limit: 1g`，且**不挂载 Docker Socket**。

---

## 3. 快速部署与 `--no-browser` 配对

### 3.1 准备配置

在仓库根目录执行：

```sh
cp deploy/agent/agent.env.example deploy/agent/.env
chmod 600 deploy/agent/.env
```

编辑 `deploy/agent/.env`，至少填写两项必填配置：

```dotenv
# 自建 Gateway 的 HTTPS Origin（无尾部斜杠）
RCM_GATEWAY=https://mcp.example.com

# 宿主机上唯一允许 AI 访问的项目目录绝对路径（严禁填写 / 或 $HOME）
AGENT_WORKSPACE_DIR=/path/to/your/isolated-workspace

# 可选：rw（默认可读写）或 ro（宿主机层强制只读）
AGENT_WORKSPACE_MODE=rw

# 可选：在控制台显示的设备主机名
AGENT_DEVICE_NAME=rcm-docker-agent
```

### 3.2 构建并启动隔离容器

```sh
docker compose -f deploy/agent/compose.yaml --env-file deploy/agent/.env up -d --build
```

### 3.3 完成 `--no-browser` 设备配对

容器入口脚本 [entrypoint.sh](../deploy/agent/entrypoint.sh) 默认以 `--no-browser --disable-no-sleep --config /state/agent.json --workspace /workspace` 启动。查看容器日志获取配对短码：

```sh
docker compose -f deploy/agent/compose.yaml logs -f agent
```

日志中会输出类似提示：

```text
🔗 Pair this device in your browser: https://mcp.example.com/manage?user_code=ABCDE12345
🔑 Verify the device code: ABCDE-12345
```

1. 打开上述配对链接（或在 `/manage` 点击 **「输入配对码」** 填入 `ABCDE-12345`）。
2. 为该设备选择合适的能力范围（**仅读取** / **读写文件** / **完整能力**）与审批模式（**完全访问** / **帮我审批** / **请求批准**），点击 **「授权设备」**。
3. 几秒后日志出现 `Device marked as online` 与就绪横幅，即完成上线；配对凭证自动持久化在 `agent-state` 卷中，后续重启容器无需重新配对。

---

## 4. 权限分层与审批建议

1. **只读巡检 / 代码审查**：
   - 在 `deploy/agent/.env` 设置 `AGENT_WORKSPACE_MODE=ro` 并重建容器；
   - 同时在 `/manage` 设备列表将该设备切换为 **「仅读取」**。即使容器内出现任意异常，宿主机目录在内核层面也绝对只读。
2. **开发联调 / 需要本机确认**：
   - 若希望在控制台逐次审批，将设备设为 **「帮我审批」** 或 **「请求批准」**；若需要在目标容器终端执行本地 `y/n` 或 CLI 审批，请在 `/manage` 设备高级设置中将本机终端确认设为 `exec-only` 或 `strict`：
   - 当 AI 发起命令执行时，任务会挂起为 `awaiting_approval`，在宿主机通过 `docker compose exec` 完成确认或拒绝：
     ```sh
     # 查看待审批调用及完整参数
     docker compose -f deploy/agent/compose.yaml exec agent \
       node /app/dist/agent.js approvals /state/agent.json

     # 批准或拒绝（将 <CALL_ID> 替换为实际 call_id）
     docker compose -f deploy/agent/compose.yaml exec -it agent \
       node /app/dist/agent.js decide /state/agent.json <CALL_ID> approve
     ```
3. **检查生效策略边界**：
   - 容器上线后，在 `/manage` 设备卡片点击 **「安全策略」**，可只读核对 `workspace`（`/workspace`）、`allowedDirectories`（`["/workspace"]`）、`blockedCommands` 与生效能力。

---

## 5. 强隔离验证步骤

部署完成后，建议按以下步骤验证容器强隔离是否生效：

1. **验证非 root 身份与只读根文件系统**：
   ```sh
   docker compose -f deploy/agent/compose.yaml exec agent id
   # 预期输出：uid=1000(node) gid=1000(node) groups=1000(node)

   docker compose -f deploy/agent/compose.yaml exec agent touch /app/should-fail 2>&1 || true
   # 预期输出：Read-only file system
   ```
2. **验证宿主机未挂载目录不可见**：
   - 在宿主机创建临时测试文件（例如 `~/host-secret-check.txt`），确认宿主机与 `/workspace` 无关的目录在容器内不存在：
     ```sh
     docker compose -f deploy/agent/compose.yaml exec agent ls -la /home/node
     ```
   - 通过 ChatGPT / MCP 客户端调用 `read_file` 或 `start_process` 尝试访问宿主机真实路径（如 `/Users/...` 或 `/etc/shadow`），确认无法读取宿主机私有文件，而 `/workspace` 内的项目文件可正常读写与搜索。

---

## 6. 运维与常见问题

- **查看设备状态与生成脱敏诊断包**：
  ```sh
  docker compose -f deploy/agent/compose.yaml exec agent node /app/dist/agent.js status /state/agent.json
  docker compose -f deploy/agent/compose.yaml exec agent node /app/dist/remote-cli.js remote --config /state/agent.json --report
  ```
- **注销设备并清理配对**：
  ```sh
  docker compose -f deploy/agent/compose.yaml exec agent node /app/dist/remote-cli.js remote --config /state/agent.json --logout
  docker compose -f deploy/agent/compose.yaml down
  # 如需彻底清空状态卷再追加 -v：docker compose -f deploy/agent/compose.yaml down -v
  ```
- **代码更新后重建镜像**：
  ```sh
  git pull
  docker compose -f deploy/agent/compose.yaml --env-file deploy/agent/.env up -d --build
  ```
- **Linux 宿主机目录写入权限（`EACCES`）**：
  - 容器内 `node` 用户的 UID/GID 为 `1000`。若宿主机目录属于其他 UID（且模式为 `rw`），可先将宿主机工作区目录权限对齐（或新建专用目录 `chown 1000:1000 /path/to/workspace`），不建议在容器配置中使用 `user: "0:0"`。
- **需要 `write_pdf`（Markdown 转 PDF）时**：
  - 默认镜像保持精简未打包 Chromium；若需在隔离容器内导出 PDF，可基于本 Dockerfile 扩展安装 `chromium` 并设置 `RCM_CHROME_PATH=/usr/bin/chromium`。
