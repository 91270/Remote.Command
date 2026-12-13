[中文](agent-isolation.md) · [English](agent-isolation.en.md)

# Agent Docker Hard Isolation Guide

This guide shows how to run the **Remote.Command Agent** inside a hardened, non-root Docker container so file tools and shell processes can access only one explicitly mounted workspace directory.

---

## 1. Why Container Isolation Matters

Built-in workspace checks and approval modes govern normal file tools and console confirmations, while Docker adds kernel-level filesystem isolation whenever you allow shell execution:

| Layer | Scope | Protection & Limits |
| --- | --- | --- |
| **Workspace & Trusted Dirs** | File reads, writes, searches | Resolves real paths (including symlinks) to keep file tools scoped, but cannot sandbox an approved shell subprocess. |
| **Blocked Commands & Approvals** | All file tools & commands | Enforces blocked command patterns and **Smart** / **Ask Every Time** confirmations; once allowed, commands run with the OS user's permissions. |
| **Docker Hard Isolation (This Template)** | **All file tools & shell commands** | Uses Linux mount namespaces, a non-root user, dropped capabilities, and a read-only rootfs so unmounted host directories do not exist inside the container. |

> [!TIP]
> For strict read-only inspection, mount the workspace with `AGENT_WORKSPACE_MODE=ro`. Pair **Smart** or **Ask Every Time** with the container whenever running tests or build scripts.

---

## 2. Container Security Baseline

[deploy/agent/Dockerfile](../deploy/agent/Dockerfile) and [deploy/agent/compose.yaml](../deploy/agent/compose.yaml) enable the following hardening defaults:

- **Non-root execution (`USER node`)**: Runs as UID/GID `1000` with no root privileges.
- **Minimal mounts**:
  - `/workspace`: Mounts only the single target project directory (never mount `/` or `$HOME`); supports kernel-enforced read-only mode via `AGENT_WORKSPACE_MODE=ro`.
  - `/state`: Separate named Docker volume (`agent-state`) storing Agent credentials, config, and pending results outside `/workspace`.
- **Read-only root filesystem (`read_only: true`)**: Rootfs is immutable (`nosuid,nodev` `tmpfs` for `/tmp`).
- **Capability & resource limits**: `cap_drop: [ALL]`, `no-new-privileges:true`, `init: true`, `pids_limit: 256`, `mem_limit: 1g`, and no Docker socket mount.

---

## 3. Quick Setup & `--no-browser` Pairing

### 3.1 Prepare Environment Config

Copy the example environment file from the repository root:

```sh
cp deploy/agent/agent.env.example deploy/agent/.env
chmod 600 deploy/agent/.env
```

Edit `deploy/agent/.env` with your Gateway URL and target project path:

```dotenv
# HTTPS origin of your Gateway (no trailing slash)
RCM_GATEWAY=https://mcp.example.com

# Absolute path of the single host project directory to mount (never / or $HOME)
AGENT_WORKSPACE_DIR=/path/to/your/isolated-workspace

# Optional: rw (read-write, default) or ro (read-only mount)
AGENT_WORKSPACE_MODE=rw

# Optional display name shown in the dashboard
AGENT_DEVICE_NAME=rcm-docker-agent
```

### 3.2 Build & Start

```sh
docker compose -f deploy/agent/compose.yaml --env-file deploy/agent/.env up -d --build
```

### 3.3 Pair Using `--no-browser`

The container entrypoint [entrypoint.sh](../deploy/agent/entrypoint.sh) launches the Agent with `--no-browser --disable-no-sleep --config /state/agent.json --workspace /workspace`. Follow the container logs to copy the pairing URL and 10-character code:

```sh
docker compose -f deploy/agent/compose.yaml logs -f agent
```

Expected output:

```text
Pair this device in your browser: https://mcp.example.com/manage?user_code=ABCDE12345
Verify the device code: ABCDE-12345
```

1. Open the URL (or click **"Enter Pairing Code"** in `/manage`).
2. Select the device's **Approval Mode** (**Full Access**, **Smart**, or **Ask Every Time**) and click **"Authorize Device"**.
3. The device comes online within seconds; credentials persist inside `agent-state` across container restarts.

---

## 4. Usage Recommendations

- **Read-only code audits**: Set `AGENT_WORKSPACE_MODE=ro` in `deploy/agent/.env` and recreate the container so neither file tools nor shell commands can modify the host directory.
- **Controlled edits & builds**: Set the device to **Smart** or **Ask Every Time** in `/manage`. Operations requiring approval present an interactive in-chat approval card (with inline approval and automatic continuation) alongside a dedicated `/approve/<taskId>` page link for browser confirmation.
- **Inspect active boundaries**: Open **Settings → Advanced** on the device card in `/manage` to inspect the read-only `/workspace` path, local trusted directories, blocked commands, and client version.

---

## 5. Verification Steps

1. Confirm non-root user and read-only rootfs:

```sh
docker compose -f deploy/agent/compose.yaml exec agent id
# Expected: uid=1000(node) gid=1000(node) groups=1000(node)

docker compose -f deploy/agent/compose.yaml exec agent touch /app/should-fail 2>&1 || true
# Expected: Read-only file system
```

2. Confirm unmounted host directories are unreachable: run `ls -la /home/node` inside the container and verify attempts from ChatGPT (`read_file` or `start_process`) to read host paths outside `/workspace` fail while `/workspace` works normally.

---

## 6. Operations & Troubleshooting

- **Check device status & export diagnostics**:
  ```sh
  docker compose -f deploy/agent/compose.yaml exec agent node /app/dist/agent.js status /state/agent.json
  docker compose -f deploy/agent/compose.yaml exec agent node /app/dist/remote-cli.js remote --config /state/agent.json --report
  ```
- **Unpair and tear down**:
  ```sh
  docker compose -f deploy/agent/compose.yaml exec agent node /app/dist/remote-cli.js remote --config /state/agent.json --logout
  docker compose -f deploy/agent/compose.yaml down
  # Add -v only if you want to wipe agent-state
  ```
- **Rebuild after updates**:
  ```sh
  git pull && docker compose -f deploy/agent/compose.yaml --env-file deploy/agent/.env up -d --build
  ```
- **Linux `EACCES` on `/workspace`**: Ensure the mounted host folder is writable by UID/GID `1000:1000` rather than running the container as root.
- **Using `write_pdf` Markdown rendering**: The minimal image omits Chromium; extend the Dockerfile with `chromium` and set `RCM_CHROME_PATH=/usr/bin/chromium` if needed.
