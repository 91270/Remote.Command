[中文](README.md) · [English](README.en.md)

<div align="center">

# Remote.Command

**Self-hosted Remote MCP service for controlling your local computer from ChatGPT / Codex**

[![Node.js](https://img.shields.io/badge/Node.js-24%E2%80%9326-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Docker](https://img.shields.io/badge/Gateway-Docker%20Compose-2496ED?logo=docker&logoColor=white)](compose.yaml)
[![Platform](https://img.shields.io/badge/Agent-Windows%20%7C%20macOS%20%7C%20Linux-555555)](#quick-start)
[![Core](https://img.shields.io/badge/Core-Desktop%20Commander%200.3.3%20(MIT)-blue)](vendor/desktop-commander-full/LICENSE)

[Quick Start](#quick-start) · [Permissions & Tasks](#permissions-approvals--background-tasks) · [Advanced](#advanced-usage) · [Tools](#tool-overview) · [Documentation](#tests--documentation)

</div>

---

## Architecture & Features

```mermaid
flowchart LR
  C["ChatGPT / Codex / MCP Client"] -- "HTTPS + OAuth 2.0 (/mcp)" --> P["Host Nginx (Domain / TLS)"]
  P -- "127.0.0.1:8787" --> G["Gateway Container (Google OIDC / Queue / SQLite)"]
  A["Local Agent (Windows / macOS / Linux)"] -- "Outbound HTTPS Long Polling" --> P
  A -- "stdio" --> D["Desktop Commander 0.3.3 Core (25 Tools)"]
```

- **Outbound long polling**: The local Agent connects outbound over HTTPS (`/device/sync`, 25s long polling). Target machines need no public IP or open inbound ports.
- **Permissions & approval modes**: Each device in `/manage` configures capabilities (`read` / `write` / `exec`) independently alongside three remote approval modes (**Full Access** `full` / **Smart** `smart` / **Ask Every Time** `ask`, supporting one-click console approval and remembered rules by tool or safe command prefix), plus an orthogonal local terminal `y/n` confirmation mode (`approvalMode`: `client` / `exec-only` / `strict`) under advanced device settings. File tools enforce `workspace` boundaries after path resolution.
- **Multi-tenant & quotas**: Gateway authenticates users via Google OIDC and supports admin roles, invite-only/open/closed registration, Free (10,000 billable device calls/month) and Pro redeem codes, plus an admin console.
- **Tool reuse & result recovery**: Wraps the Desktop Commander 0.3.3 MIT core (25 tools and 2 MCP App resources). Completed local results are saved under `<stateDir>/pending-results` and re-sent after disconnects or restarts; task payloads (arguments and outputs) are purged 30 minutes after completion by default.

---

## Quick Start

Pick the deployment path matching your server environment. The first three paths pull the official GHCR image and require only a single `compose.yaml` file (2.6 KB) without downloading source archives. `deploy.tar.gz` is needed only for offline deployments or building the image from source. Each subsection below is self-contained from setup through admin sign-in.

| Deployment Mode | Files Needed | Use Case |
| --- | --- | --- |
| [Docker Compose + Host Nginx](#docker-compose--host-nginx) (Recommended) | Single `compose.yaml` + Nginx site config | Standard Linux server managed via CLI |
| [BT Panel / aaPanel](#bt-panel--aapanel) | Single `compose.yaml` (paste or upload) | Server managed with BT Panel / aaPanel |
| [1Panel](#1panel) | Single `compose.yaml` (paste or upload) | Server managed with 1Panel |
| [Offline Bundle & Source Build](#offline-bundle--source-build) | `deploy.tar.gz` + offline image | Air-gapped servers or local Docker builds |
| [Local Dev & Tunnel](docs/development.en.md) ([中文](docs/development.md)) | Repository checkout | Local testing via Cloudflare Tunnel without a public host |

Confirm three prerequisites before deploying the Gateway:

- A Linux server running Docker Compose and Nginx (or BT/aaPanel or 1Panel), with `mcp.example.com` pointed to it and HTTPS certificates ready
- A Google account with a **Web application** OAuth client in [Google Cloud Console](https://console.cloud.google.com/auth) whose redirect URI is `https://mcp.example.com/auth/google/callback` (details in [Production Guide](docs/production.en.md#1-initial-deployment) · [中文](docs/production.md#1-首次部署))
- Host firewall allowing `80` and `443` while blocking direct public access to port `8787`

### Deploy the Gateway

#### Docker Compose + Host Nginx

1. Create a deployment directory, download `compose.yaml`, and prepare `./data` owned by UID/GID `1000:1000`:

```sh
mkdir -p remote-command && cd remote-command
curl -fL https://github.com/91270/Remote.Command/releases/download/v0.7.2/remote-command-0.7.2-compose.yaml -o compose.yaml
sudo install -d -m 0700 -o 1000 -g 1000 ./data
```

2. Create `.env` with the required production settings (full optional variables are listed in [production.env.example](deploy/production.env.example)):

```sh
cat <<'EOF' > .env && chmod 600 .env
PUBLIC_ORIGIN=https://mcp.example.com
GOOGLE_CLIENT_ID=your-web-client-id
GOOGLE_CLIENT_SECRET=your-client-secret
ADMIN_GOOGLE_EMAILS=owner@example.com
TRUST_PROXY=1
GATEWAY_BIND_IP=127.0.0.1
EOF
```

3. Start the Gateway container and download the Nginx site template:

```sh
docker compose up -d --wait
sudo curl -fL https://raw.githubusercontent.com/91270/Remote.Command/v0.7.2/deploy/nginx/remote-command.conf -o /etc/nginx/conf.d/remote-command.conf
```

Update `server_name` and certificate paths inside `/etc/nginx/conf.d/remote-command.conf`, then run `sudo nginx -t && sudo systemctl reload nginx`.

4. Verify `curl -fsS https://mcp.example.com/readyz` returns `200`, then open `https://mcp.example.com/manage` and sign in with an email listed in `ADMIN_GOOGLE_EMAILS`.

#### BT Panel / aaPanel

1. Create `/www/wwwroot/remote-command`, set up `./data` owned by `1000:1000`, and write `.env` (keep `GATEWAY_BIND_IP=127.0.0.1` for same-host Nginx):

```sh
mkdir -p /www/wwwroot/remote-command && cd /www/wwwroot/remote-command
sudo install -d -m 0700 -o 1000 -g 1000 ./data
cat <<'EOF' > .env && chmod 600 .env
PUBLIC_ORIGIN=https://mcp.example.com
GOOGLE_CLIENT_ID=your-web-client-id
GOOGLE_CLIENT_SECRET=your-client-secret
ADMIN_GOOGLE_EMAILS=owner@example.com
TRUST_PROXY=1
GATEWAY_BIND_IP=127.0.0.1
EOF
```

2. Download `compose.yaml` and start the Gateway container (or paste [compose.yaml](compose.yaml) and the environment variables into BT **Docker → Compose**; no source archive needed):

```sh
curl -fL https://github.com/91270/Remote.Command/releases/download/v0.7.2/remote-command-0.7.2-compose.yaml -o compose.yaml
docker compose up -d --wait
```

3. In BT **Websites**, add a static site for `mcp.example.com` (no PHP needed) and enable SSL.

4. Open **Reverse Proxy → Add**, set target URL to `http://127.0.0.1:8787`, save, and verify these four directives exist in the proxy rule config so 40 MiB uploads and 25s long polling work cleanly:

```nginx
client_max_body_size 40m;
proxy_buffering off;
proxy_cache off;
proxy_read_timeout 65s;
```

5. BT/aaPanel sites often contain `location /.well-known { allow all; }` or `location ~ \.well-known` static rules that intercept OAuth discovery with 404. Open the site **Config**, replace or precede them with the priority prefix blocks below, and preferably remove `TLSv1.1` from `ssl_protocols` plus set `ssl_early_data off;` to prevent 0-RTT replay on POST requests:

```nginx
location ^~ /.well-known/acme-challenge/ { allow all; }
location ^~ /.well-known/oauth- {
    proxy_pass http://127.0.0.1:8787;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
}
```

6. Verify `https://mcp.example.com/readyz` returns `200`, then open `https://mcp.example.com/manage` and sign in with an email listed in `ADMIN_GOOGLE_EMAILS`.

#### 1Panel

1. Prepare the host directory, `./data` owned by UID/GID `1000:1000`, `compose.yaml`, and `.env` (no source archive needed):

```sh
mkdir -p /opt/remote-command && cd /opt/remote-command
sudo install -d -m 0700 -o 1000 -g 1000 ./data
curl -fL https://github.com/91270/Remote.Command/releases/download/v0.7.2/remote-command-0.7.2-compose.yaml -o compose.yaml
cat <<'EOF' > .env && chmod 600 .env
PUBLIC_ORIGIN=https://mcp.example.com
GOOGLE_CLIENT_ID=your-web-client-id
GOOGLE_CLIENT_SECRET=your-client-secret
ADMIN_GOOGLE_EMAILS=owner@example.com
TRUST_PROXY=1
GATEWAY_BIND_IP=127.0.0.1
EOF
```

2. In 1Panel **Containers → Compose → Create**, load `compose.yaml` and `.env` from `/opt/remote-command` (or paste [compose.yaml](compose.yaml) with those `.env` variables). If Step 3 routes OpenResty over `1panel-network` instead of host loopback, remove `GATEWAY_BIND_IP` from `.env` and add `compose.override.yaml`:

```yaml
services:
  gateway:
    ports: !reset []
    networks:
      - 1panel-network
networks:
  1panel-network:
    external: true
```

3. Under **Websites → Create → Reverse Proxy**, enter `mcp.example.com`, enable HTTPS, and set the proxy target:
   - Use `http://127.0.0.1:8787` when OpenResty can reach host loopback.
   - Use `http://gateway:8787` when connected via `1panel-network`.

4. Open **Website Config → Reverse Proxy → Source**, confirm these four directives exist inside `location /`, and ensure no static rule intercepts `/.well-known/oauth-`:

```nginx
client_max_body_size 40m;
proxy_buffering off;
proxy_cache off;
proxy_read_timeout 65s;
```

5. Verify `https://mcp.example.com/readyz` returns `200`, then sign in at `https://mcp.example.com/manage` with an email listed in `ADMIN_GOOGLE_EMAILS`.

#### Offline Bundle & Source Build

When deploying on a host without GHCR/GitHub access or building the image locally, download `remote-command-0.7.2-deploy.tar.gz` (and optionally `remote-command-0.7.2-gateway-linux-amd64.tar.gz` for air-gapped loading) from [GitHub Releases](https://github.com/91270/Remote.Command/releases/tag/v0.7.2) and copy them to the server.

1. Extract the bundle and create `./data` owned by `1000:1000`:

```sh
mkdir -p remote-command && cd remote-command
tar -xzf /path/to/remote-command-0.7.2-deploy.tar.gz --strip-components=1
sudo install -d -m 0700 -o 1000 -g 1000 ./data
```

2. Copy the environment template to `.env` and fill in the required settings:

```sh
cp deploy/production.env.example .env && chmod 600 .env
```

```dotenv
PUBLIC_ORIGIN=https://mcp.example.com
GOOGLE_CLIENT_ID=your-web-client-id
GOOGLE_CLIENT_SECRET=your-client-secret
ADMIN_GOOGLE_EMAILS=owner@example.com
TRUST_PROXY=1
GATEWAY_BIND_IP=127.0.0.1
```

3. Load the offline image (or build from the extracted source) and start with `--pull never`:

```sh
# Option A: load prebuilt offline Gateway image
docker image load -i /path/to/remote-command-0.7.2-gateway-linux-amd64.tar.gz

# Option B: build locally from the extracted source
# docker build -t ghcr.io/91270/remote.command:latest .

docker compose up -d --pull never --wait
```

4. Copy the bundled Nginx config, update your domain and certificate paths, and reload Nginx:

```sh
sudo cp deploy/nginx/remote-command.conf /etc/nginx/conf.d/remote-command.conf
# Edit /etc/nginx/conf.d/remote-command.conf with your server_name and SSL certificates
sudo nginx -t && sudo systemctl reload nginx
```

5. Verify deployment readiness: run `node scripts/verify-deploy.mjs --require-loopback` if Node.js 24+ is installed, or run `curl -fsS https://mcp.example.com/readyz` (`200`). Open `https://mcp.example.com/manage` and sign in with an email listed in `ADMIN_GOOGLE_EMAILS`.

---

### Install & Pair the Agent

The easiest path is signing in to `https://mcp.example.com/manage` and clicking **Add Device**, which generates a ready-to-copy install command prefilled with your Gateway URL (and offers `remote-windows.cmd` for Windows).

Alternatively, run the matching one-liner directly on the target machine (downloads portable Node.js 24 if missing and installs the matching Agent):

- **Windows (PowerShell)**
  ```powershell
  irm https://mcp.example.com/install.ps1 | iex
  ```
- **macOS / Linux (Bash)**
  ```sh
  curl -fsSL https://mcp.example.com/install.sh | bash
  ```

On first run, the CLI opens a browser pairing page (use `--no-browser` on headless machines). Pick device capabilities and the approval mode to authorize, and the terminal switches to Online. Three flags are most common:

- `--workspace /path/to/dir`: choose the workspace directory (defaults to current working directory, falling back to `~/RemoteCommand-Workspace` when run in `$HOME` or `/`)
- `--install-service`: register and start a user-level background service after pairing
- `--no-browser`: print the pairing URL without launching a browser

Installs stage dependencies and run a startup check before switching over; if an install is interrupted, rerun the exact same command to clean up partial files while preserving existing credentials and local policy. Afterward, run `~/.remote-command/bin/remote-command status` (Windows: `%USERPROFILE%\.remote-command\bin\remote-command.cmd status`) anytime to inspect the active version, pairing, and service health.

<details>
<summary>Manual offline install (Node.js 24–26 already installed)</summary>

Download `remote-command-0.7.2.tgz` from [GitHub Releases](https://github.com/91270/Remote.Command/releases) and run:

```sh
npx --yes --ignore-scripts --package=./remote-command-0.7.2.tgz remote-command remote
```

</details>

> [!TIP]
> Minimal Debian systems need `procps`. Markdown-to-PDF (`write_pdf`) requires Chrome or Chromium on the machine.
> To enforce OS-level isolation for `exec` commands, run the Agent in the non-root container template described in [Agent Docker Hard-Isolation Guide](docs/agent-isolation.en.md) ([中文](docs/agent-isolation.md)).

---

### Connect ChatGPT / Codex

1. Add MCP Server URL `https://mcp.example.com/mcp` in ChatGPT Web or Codex.
2. Select **OAuth** authentication; the client discovers `/.well-known/oauth-*` and registers via `/oauth/register` (DCR) with no manual client credentials.
3. Approve access on the Gateway consent page with your Google account.
4. Ask AI to call `list_devices` (a single online device is selected automatically, or switch with `select_device`).

---

## Permissions, Approvals & Background Tasks

### Approval Modes & Local Confirmation

Each device in `/manage` supports two orthogonal approval layers:

1. **Dashboard Remote Approval Mode (`remoteApprovalMode`)**:
   - **`full` (Full Access)**: Executes requests directly within the device's authorized capabilities without pausing in the dashboard.
   - **`smart` (Smart)**: Auto-approves read-only operations while pausing writes and commands for one-click approval in `/manage` (with optional remembered rules by tool name or safe command prefix).
   - **`ask` (Ask Every Time)**: Pauses every read, write, and command for one-click confirmation in `/manage` (jump directly via `/manage?approve=<taskId>`).

2. **Local Terminal Confirmation (`approvalMode`, advanced device settings)**:
   - **`client` (default)**: Trusts MCP client prompts and dashboard remote approvals without pausing in the local terminal.
   - **`exec-only`**: Also pauses `exec` operations (`start_process`, `kill_process`, `disconnect`, URL reads) for local terminal approval.
   - **`strict`**: Also pauses both `write` and `exec` operations for local terminal approval.

Pending calls return a `call_id` (valid for 5 minutes). In an interactive foreground terminal you can answer `y/n` directly; for background services or non-interactive terminals, use the CLI:

```sh
# List pending approvals and arguments
remote-command agent approvals ~/.remote-command/agent.json

# Approve or deny (replace PASTE_CALL_ID_HERE with the actual call_id)
remote-command agent decide ~/.remote-command/agent.json PASTE_CALL_ID_HERE approve
```

> From a source checkout, run `node dist/agent.js approvals agent.local.json` and `node dist/agent.js decide agent.local.json <CALL_ID> approve`.

### Background Tasks & Result Recovery

- **Async tasks**: Fast calls return inline. Longer calls can be checked with `get_tool_result(call_id)` or cancelled with `cancel_tool_call(call_id)`. `review_device_call` previews unexecuted calls.
- **Persistent terminals**: `start_process` returns a PID for a running session; read output with `read_process_output` and stop it with `force_terminate` (cancelling an MCP call does not kill a running process).
- **Recovery & limits**:
  - Completed results are buffered to `<stateDir>/pending-results` before reporting, then re-sent and deduplicated on reconnect or restart; unconfirmed interrupts carry an `outcome` reason.
  - Limits per device: **4 concurrent dispatched tasks**, **64 queued tasks** (per-user limits: 8 active, 128 queued). Queued items expire in 15 minutes; task payloads purge after **30 minutes** by default and task metadata is kept for **7 days**.
  - Approved commands run with the OS permissions of the user running the Agent.

---

## Advanced Usage

### CLI Commands & Options

Alongside `remote-command remote`, the CLI provides `status` (show active version, fixed launcher, paired device, workspace, and service state), `upgrade` (check/install updates from the Gateway with startup self-checks, service health verification, and automatic rollback on failure), `service` (`render` / `install` / `start` / `stop` / `status` / `remove`), `agent` (`approvals` / `decide`), and `--version`.

Common `remote-command remote` flags:

| Flag | Description |
| --- | --- |
| `--config <PATH>` | Select custom Agent JSON config path |
| `--gateway <URL>` | Preset Gateway HTTPS URL on first run |
| `--workspace <PATH>` | Preset workspace directory on first run |
| `-y, --yes` | Accept defaults for first-run prompts |
| `--install-service` | Register and start a user-level background service after pairing |
| `--no-browser` | Print pairing URL without opening a browser |
| `--no-persist-session` | Pair in memory only and revoke on clean exit |
| `--disable-no-sleep` | Disable macOS `caffeinate` keep-awake |
| `-v, --verbose` | Show expanded tool arguments and output previews in foreground console |
| `--log-file` | Write operational metadata logs under `<stateDir>/logs/` (no task payloads by default) |
| `--log-task-previews` / `--no-log-task-previews` | Opt in/out of redacted task previews in persistent logs (off by default) |
| `--debug` | Print executor recovery logs |
| `--logout` | Revoke device on Gateway and delete local credentials |
| `--report` | Print `[PASS]`/`[WARN]`/`[FAIL]` terminal self-check summary with remediation hints and export a redacted diagnostics ZIP |
| `-h, --help` | Show CLI help |

### Running from Source & Manual Config

Copy [agent.example.json](agent.example.json) to `agent.local.json`:

<details>
<summary>Show agent.local.json fields</summary>

| Field | Description |
| --- | --- |
| `gateway` | Self-hosted Gateway HTTPS origin (e.g. `https://mcp.example.com`) |
| `workspace` | Absolute path to allowed local workspace |
| `stateDir` | Private Agent state directory outside the workspace (`0700` on Unix) |
| `allowInsecureLoopback` | Default `false`; set `true` only for local `http://127.0.0.1` testing |
| `logToFile` | Default `false`; write operational metadata logs under `<stateDir>/logs/` |
| `logTaskPreviews` | Default `false`; save redacted task previews in persistent logs |
| `noSleep` | Default `true`; keep macOS awake while running |
| `ripgrep` | Optional absolute path to `rg` |
| `chromePath` | Optional Chrome/Chromium path for `write_pdf` |
| `capabilities` | Optional legacy override; leave unset to manage permissions from `/manage` |

</details>

**One-step launcher** (detects Node.js 24–26, downloads portable runtime verified by SHA-256 if absent, builds and runs):

```sh
# macOS / Linux
./launch.sh agent.local.json
```

```powershell
# Windows PowerShell
.\launch.ps1 agent.local.json
```

**Manual build & commands** (Node.js 24–26 installed):

```sh
npm ci --include=dev --ignore-scripts
npm run build

node dist/agent.js connect agent.local.json
node dist/agent.js login agent.local.json
node dist/agent.js run agent.local.json
node dist/agent.js pair agent.local.json
node dist/agent.js status agent.local.json
node dist/agent.js report agent.local.json
node dist/agent.js logout agent.local.json
```

> [!NOTE]
> Only one Agent process can run per device identity at a time. If the local MCP child process exits, the Agent restarts it with backoff and pauses task dispatch until ready.

### Server Operations & Backups

The `/manage` web console manages devices, OAuth sessions, audit logs, and system settings. Equivalent CLI commands are available inside the Gateway container:

```sh
docker compose exec gateway node dist/admin.js devices
docker compose exec gateway node dist/admin.js pair laptop read,write,exec
docker compose exec gateway node dist/admin.js invite-user 5
docker compose exec gateway node dist/admin.js revoke <DEVICE_ID>
docker compose exec gateway node dist/admin.js oauth-revoke
docker compose exec gateway node dist/admin.js audit
```

Backup and restore steps are in [Production Guide](docs/production.en.md#6-online-backup--restore-drill).

---

## Tool Overview

| Category | Tools |
| --- | --- |
| **File Read** | `read_file`, `read_multiple_files`, `get_file_info` (text, images, URLs, Excel, PDF, DOCX) |
| **Files & Directories** | `write_file`, `create_directory`, `list_directory`, `move_file`, `edit_block` |
| **PDF** | `write_pdf` (create, modify, merge) |
| **Terminal & Processes** | `start_process`, `interact_with_process`, `read_process_output`, `list_sessions`, `list_processes`, `kill_process`, `force_terminate` |
| **Search** | `start_search`, `get_more_search_results`, `stop_search`, `list_searches` |
| **Config & Stats** | `get_config`, `set_config_value`, `get_usage_stats`, `get_recent_tool_calls`, `give_feedback_to_desktop_commander` |
| **Remote & Tasks** | `list_devices`, `select_device`, `who_am_i`, `get_tool_result`, `cancel_tool_call`, `list_remote_tool_calls`, `review_device_call`, `shutdown` |

- File tools honor `allowedDirectories` inside `workspace` and keep upstream schemas (negative `offset`, `append`, `searchType`, `sheet/range`, etc.).
- File preview and config editor are exposed as 2 MCP App resources; the Gateway forwards `content`, image data, `structuredContent`, and `_meta`.

---

## Tests & Documentation

```sh
# Unit and end-to-end tests
npm test

# macOS / Linux: include real TLS and TTY approval tests (requires OpenSSL and Python 3)
RCM_TEST_TLS=1 RCM_TEST_TTY=1 npm test
```

| Document | Contents |
| --- | --- |
| [Architecture](docs/architecture.en.md) ([中文](docs/architecture.md)) | Gateway, Agent, recovery semantics, and core reuse |
| [Agent Docker Isolation](docs/agent-isolation.en.md) ([中文](docs/agent-isolation.md)) | Non-root container deployment and isolation checks |
| [Development Setup](docs/development.en.md) ([中文](docs/development.md)) | Local Gateway, Cloudflare Tunnel, Google OIDC, and troubleshooting |
| [Production & Operations](docs/production.en.md) ([中文](docs/production.md)) | Production deployment, Google OAuth, Nginx, backup/restore |
| [Verification](docs/verification.en.md) ([中文](docs/verification.md)) | Test environments and verification records |
| [Client Analysis](docs/client-analysis.md) | Historical archive: upstream 0.3.3 client analysis (Chinese) |
| [Official Architecture](docs/official-architecture.md) | Historical archive: upstream 0.3.4 vs early self-hosted comparison (Chinese) |
| [MIT License](vendor/desktop-commander-full/LICENSE) / [Notice](vendor/desktop-commander-full/NOTICE.md) | Upstream Desktop Commander license and local changes |
