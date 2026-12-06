[中文](agent-isolation.md) · [English](agent-isolation.en.md)

# Agent Docker Hard-Isolation Deployment Guide

This guide describes how to run the **Remote.Command Agent** inside a hardened, non-root Docker container with explicit workspace-only bind mounts and verifiable OS-level isolation.

---

## 1. Why Container Isolation Matters

Remote.Command provides built-in application-level safeguards, but each layer has a distinct boundary:

| Safeguard | Enforced For | Boundary & Limitation |
| :--- | :--- | :--- |
| **`workspace` & `allowedDirectories`** | File read/write, directory listing, search | Enforced locally by `dc-core.ts` and filesystem tools so file tools stay inside the workspace; **does not sandbox `exec` shell processes**. |
| **`blockedCommands` & approval modes** | Command blocklist & dashboard/local confirmation | Prevents accidental dangerous commands; however, once permitted under **Full Access** (`full`) and local `client` mode, any script executes with the host OS user's permissions. |
| **Docker Hard Isolation (this template)** | **All file tools & shell processes** | Uses Linux mount namespaces, a non-root user, dropped capabilities, and a read-only rootfs so unmounted host directories are unreachable even to arbitrary shell commands. |

> [!TIP]
> If you only need read-only code inspection, switching the device to **Read-only** in `/manage` is sufficient. When granting `exec` so the AI can run tests, builds, or scripts, running the Agent inside this Docker template provides true OS-level isolation.

---

## 2. Image & Compose Security Baseline

[deploy/agent/Dockerfile](../deploy/agent/Dockerfile) and [deploy/agent/compose.yaml](../deploy/agent/compose.yaml) apply the following hardening defaults:

- **Non-root execution (`USER node`)**: Runs as the unprivileged `node` user (UID/GID `1000`).
- **Minimal mounts**:
  - `/workspace`: Binds ONLY the single host project directory you explicitly configure (**never mount `/` or `$HOME`**). Setting `AGENT_WORKSPACE_MODE=ro` enforces read-only access at the container runtime level.
  - `/state`: Dedicated Docker named volume (`agent-state`) storing `agent.json`, `identity.json`, `core/config.json`, and pending results, completely separated from `/workspace`.
- **Immutable root filesystem (`read_only: true`)**: Prevents modifying `/app` or system binaries (`/tmp` uses an in-memory `tmpfs` with `nosuid,nodev`).
- **Least privilege & resource bounds**: `cap_drop: [ALL]`, `security_opt: [no-new-privileges:true]`, `init: true` (reaps child processes), `pids_limit: 256`, `mem_limit: 1g`, and **no Docker socket mount**.

---

## 3. Quick Start & `--no-browser` Pairing

### 3.1 Prepare Environment Configuration

From the repository root:

```sh
cp deploy/agent/agent.env.example deploy/agent/.env
chmod 600 deploy/agent/.env
```

Edit `deploy/agent/.env` and set the required values:

```dotenv
# Your self-hosted Gateway HTTPS origin (no trailing slash)
RCM_GATEWAY=https://mcp.example.com

# Absolute host path of the single workspace folder to mount (never / or $HOME)
AGENT_WORKSPACE_DIR=/path/to/your/isolated-workspace

# Optional: rw (default read-write) or ro (container-enforced read-only)
AGENT_WORKSPACE_MODE=rw

# Optional: Device hostname displayed in /manage
AGENT_DEVICE_NAME=rcm-docker-agent
```

### 3.2 Build and Start the Isolated Container

```sh
docker compose -f deploy/agent/compose.yaml --env-file deploy/agent/.env up -d --build
```

### 3.3 Pair Using `--no-browser`

The container [entrypoint.sh](../deploy/agent/entrypoint.sh) starts the Agent with `--no-browser --disable-no-sleep --config /state/agent.json --workspace /workspace`. Follow the logs to retrieve the pairing code:

```sh
docker compose -f deploy/agent/compose.yaml logs -f agent
```

Look for output similar to:

```text
🔗 Pair this device in your browser: https://mcp.example.com/manage?user_code=ABCDE12345
🔑 Verify the device code: ABCDE-12345
```

1. Open the verification URL (or click **Enter Pairing Code** in `/manage` and enter `ABCDE-12345`).
2. Choose the capability scope (**Read-only** / **Read & Write** / **Full Access**) and approval mode (**Full Access** / **Smart** / **Ask Every Time**), then authorize the device.
3. Within seconds the logs report `Device marked as online`. The device identity persists in the `agent-state` volume across container restarts.

---

## 4. Permission Layering & Local Approvals

1. **Strict Read-Only Review**:
   - Set `AGENT_WORKSPACE_MODE=ro` in `deploy/agent/.env` and recreate the container, and select **Read-only** in `/manage`.
2. **Interactive Approval Inside the Container**:
   - Set the device to **Smart** or **Ask Every Time** for dashboard confirmation, or enable `exec-only` / `strict` local terminal confirmation under advanced device settings in `/manage`:
   - When a command pauses in `awaiting_approval`, inspect and decide from the host via `docker compose exec`:
     ```sh
     # List pending approvals
     docker compose -f deploy/agent/compose.yaml exec agent \
       node /app/dist/agent.js approvals /state/agent.json

     # Approve or deny a specific call_id
     docker compose -f deploy/agent/compose.yaml exec -it agent \
       node /app/dist/agent.js decide /state/agent.json <CALL_ID> approve
     ```
3. **Verify Active Policy in `/manage`**:
   - Click **Security Policy** on the device row in `/manage` to inspect the read-only summary (`workspace: "/workspace"`, `allowedDirectories: ["/workspace"]`, `blockedCommands`, and effective `capabilities`).

---

## 5. Verifying Isolation

After startup, verify that the container cannot escape its mounted workspace:

1. **Confirm non-root UID and read-only rootfs**:
   ```sh
   docker compose -f deploy/agent/compose.yaml exec agent id
   # Expected: uid=1000(node) gid=1000(node) groups=1000(node)

   docker compose -f deploy/agent/compose.yaml exec agent touch /app/should-fail 2>&1 || true
   # Expected: Read-only file system
   ```
2. **Confirm unmounted host paths are invisible**:
   - Verify unmounted host folders do not exist inside the container:
     ```sh
     docker compose -f deploy/agent/compose.yaml exec agent ls -la /home/node
     ```
   - Test via ChatGPT / MCP (`read_file` or `start_process`) that files under `/workspace` work as expected while host paths outside the mount are inaccessible.

---

## 6. Operations & Troubleshooting

- **Check device status or generate a redacted diagnostics ZIP**:
  ```sh
  docker compose -f deploy/agent/compose.yaml exec agent node /app/dist/agent.js status /state/agent.json
  docker compose -f deploy/agent/compose.yaml exec agent node /app/dist/remote-cli.js remote --config /state/agent.json --report
  ```
- **Revoke pairing and stop container**:
  ```sh
  docker compose -f deploy/agent/compose.yaml exec agent node /app/dist/remote-cli.js remote --config /state/agent.json --logout
  docker compose -f deploy/agent/compose.yaml down
  # Add -v to also delete the agent-state volume: docker compose -f deploy/agent/compose.yaml down -v
  ```
- **Rebuild after pulling updates**:
  ```sh
  git pull
  docker compose -f deploy/agent/compose.yaml --env-file deploy/agent/.env up -d --build
  ```
- **Linux host write permissions (`EACCES`)**:
  - The container runs as UID/GID `1000` (`node`). If your Linux host workspace directory is owned by a different UID in `rw` mode, align ownership on a dedicated workspace directory (e.g. `chown 1000:1000 /path/to/workspace`) rather than switching the container to `root`.
- **Optional Markdown-to-PDF (`write_pdf`) support**:
  - Chromium is omitted by default to keep the image small. Extend `deploy/agent/Dockerfile` to install `chromium` and set `RCM_CHROME_PATH=/usr/bin/chromium` if needed.
