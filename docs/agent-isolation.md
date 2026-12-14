[中文](agent-isolation.md) · [English](agent-isolation.en.md)

# 只把一个项目交给设备程序

如果你希望 ChatGPT 运行命令时也只能接触指定的本机项目，可以把设备程序（Agent）放进 Docker 容器。只需要阅读代码时，把项目设为只读。

直接在电脑上运行时，文件工具会检查路径，终端命令则以当前用户的权限运行。容器让你另外决定哪些本机目录对这些命令可见。容器里还有程序文件、临时目录和设备状态卷。

## 选好项目目录

在已安装 Docker Compose 的电脑上，进入仓库根目录。首次使用时复制配置模板，已有 `deploy/agent/.env` 则直接编辑。

```sh
cp -n deploy/agent/agent.env.example deploy/agent/.env
chmod 600 deploy/agent/.env
```

编辑 `deploy/agent/.env`。将示例域名和路径换成实际值，项目目录必须已经存在。请勿挂载整个用户主目录或磁盘根目录。

```dotenv
RCM_GATEWAY=https://mcp.example.com
AGENT_WORKSPACE_DIR=/path/to/your/isolated-workspace
AGENT_WORKSPACE_MODE=ro
AGENT_DEVICE_NAME=rcm-docker-agent
```

模板默认可读写（`rw`）。上例特意选用只读（`ro`），适合首次检查。需要保存修改时改回 `rw`，再运行下面的启动命令让配置生效。

## 启动并配对

在仓库根目录执行下面的命令。第一条构建并启动容器，第二条显示配对信息。

```sh
docker compose -f deploy/agent/compose.yaml --env-file deploy/agent/.env up -d --build
docker compose -f deploy/agent/compose.yaml --env-file deploy/agent/.env logs -f agent
```

[启动脚本](../deploy/agent/entrypoint.sh)使用 `--no-browser`。日志会给出配对地址和 10 位短码。下方仅为格式示例。

```text
Pair this device in your browser: https://mcp.example.com/manage?user_code=ABCDE12345
Verify the device code: ABCDE-12345
```

1. 在浏览器打开日志里的链接，或登录控制台点击「输入配对码」。核对网页和日志中的短码。
2. 选择审批方式。默认是「完全访问」。要逐次核对操作，选「请求批准」。要按风险判断，选「帮我审批」。点击「授权设备」。
3. 等设备显示「在线」，按 Ctrl+C 退出日志查看。容器会继续运行。打开「设置 → 高级设置」核对工作区 `/workspace`。

## 确认挂载和运行身份

让 ChatGPT 列出 `/workspace` 第一层的文件，确认和你选的项目一致。再在本机执行以下命令。

```sh
docker compose -f deploy/agent/compose.yaml --env-file deploy/agent/.env exec agent id
docker compose -f deploy/agent/compose.yaml --env-file deploy/agent/.env exec agent cat /proc/mounts
```

第一条应显示 `uid=1000(node)`。第二条输出里，根目录 `/` 应为 `ro`，`/workspace` 应与所选的 `ro` 或 `rw` 一致。即使在网页批准写入，只读挂载也不会变成可写。

<details>
<summary>容器里还保存了什么</summary>

[Dockerfile](../deploy/agent/Dockerfile) 和 [Compose 配置](../deploy/agent/compose.yaml) 将项目挂载到 `/workspace`。单独的 `agent-state` 卷挂载到 `/state`，保存 `agent.json`、配对凭据和等待回传的结果。重启容器会继续使用这些数据。

容器以普通用户运行，根文件系统只读，`/tmp` 使用临时内存。模板移除了 Linux capabilities，禁止提权，限制进程数和内存，也没有挂载 Docker Socket。

</details>

## 日常使用

**查看状态和生成诊断包**

第一条显示设备状态。需要排错再执行第二条，终端会打印诊断包在容器中的路径。

```sh
docker compose -f deploy/agent/compose.yaml --env-file deploy/agent/.env exec agent node /app/dist/agent.js status /state/agent.json
docker compose -f deploy/agent/compose.yaml --env-file deploy/agent/.env exec agent node /app/dist/remote-cli.js remote --config /state/agent.json --report
```

- 无法写入时先检查挂载模式。Linux 用 `rw` 仍提示 `EACCES` 时，确认 UID/GID `1000:1000` 有项目目录的写入权限。
- 将 Markdown 转成 PDF 需要 Chrome 或 Chromium。默认镜像不含浏览器，可以在 Dockerfile 安装 Chromium，按需在设备配置中设置 `chromePath`。
- 更新源码后，重新运行上面的构建和启动命令。

**暂时停止或解除配对**

Compose 默认使用 `restart: on-failure`：进程异常崩溃时会自动重启，但通过远程 `shutdown` 主动断开或运行下面停止命令后，容器会保持停止状态。需要重新上线时，运行 `start agent` 即可恢复。

```sh
docker compose -f deploy/agent/compose.yaml --env-file deploy/agent/.env stop agent
```

确定要解除配对时，在停止容器后运行以下命令。`down` 默认保留状态卷，只有确定要删除其中的所有数据时才加 `-v`。

```sh
docker compose -f deploy/agent/compose.yaml --env-file deploy/agent/.env run --rm --no-deps agent --logout
docker compose -f deploy/agent/compose.yaml --env-file deploy/agent/.env down
```
