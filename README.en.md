[中文](README.md) · [English](README.en.md)

<div align="center">

# Remote.Command

**Self-Hosted Remote MCP Gateway Connecting ChatGPT and MCP Clients to Your Devices**

[![Node.js](https://img.shields.io/badge/Node.js-24%E2%80%9326-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Docker](https://img.shields.io/badge/Gateway-Docker%20Compose-2496ED?logo=docker&logoColor=white)](compose.yaml)
[![Platform](https://img.shields.io/badge/Agent-Windows%20%7C%20macOS%20%7C%20Linux-555555)](#quick-start)
[![Core](https://img.shields.io/badge/Core-Desktop%20Commander%200.3.3%20(MIT)-blue)](vendor/desktop-commander-full/LICENSE)

[Quick Start](#quick-start) · [Approvals & Background Tasks](#approvals--background-tasks) · [Advanced Usage](#advanced-usage) · [Tools](#available-tools) · [Documentation](#testing--documentation)

</div>

---

## Architecture & Highlights

```mermaid
flowchart LR
  C["ChatGPT / AI Clients"] -- "HTTPS + OAuth 2.0 (/mcp)" --> P["Nginx Reverse Proxy (Domain / TLS)"]
  P -- "127.0.0.1:8787" --> G["Gateway Container (Google Sign-In / Queue / SQLite)"]
  A["Local Device Agent (Windows / macOS / Linux)"] -- "Outbound HTTPS Long Polling" --> P
  A -- "stdio" --> D["Desktop Commander 0.3.3 Core (25 Tools)"]
```

- **Outbound-Only Connection**: The local Agent connects outbound to the Gateway via HTTPS long polling, requiring no public IP or open inbound firewall ports on your computer.
- **Unified Workspace & 3-Mode Approvals**: Device access starts at its default workspace and is governed solely by **Approval Mode** (**Full Access**, **Smart**, **Ask Every Time**) in the dashboard, with symlink realpath verification and strict protection for the Agent's own state and config directories.
- **Account Isolation & Quotas**: `/manage` uses Google sign-in to isolate each user's devices, activity logs, and authorized AI clients, with invite-based onboarding, Free monthly quotas (10,000 billable device calls), Pro redeem codes, and a dedicated Admin Console.
- **Tool Suite & Disconnect Recovery**: Bundles 25 local file, search, and terminal tools plus 2 MCP App review resources. Completed results are buffered on disk and replayed automatically without duplication if the Agent disconnects or restarts.

---

## Quick Start

Choose the deployment option that fits your server. The first three pull the official GHCR container image using only a single `compose.yaml` file (~2.6 KB) without downloading source code; use `deploy.tar.gz` for offline servers or custom builds.

| Method | Required Files | Best For |
| --- | --- | --- |
| [Docker Compose + Nginx](#docker-compose--nginx-recommended) (Recommended) | `compose.yaml` + Nginx site config | Standard Linux VPS or bare-metal servers |
| [BT / aaPanel](docs/production.en.md#14-bt--aapanel) | `compose.yaml` | Servers managed with BT / aaPanel |
| [1Panel](docs/production.en.md#15-1panel) | `compose.yaml` | Servers managed with 1Panel |
| [Offline Bundle & Source Build](docs/production.en.md#2-offline-images--source-builds) | `deploy.tar.gz` + image tarball | Air-gapped servers or local Docker builds |
| [Local Development](docs/development.en.md) · [中文](docs/development.md) | Repository checkout | Local debugging with Cloudflare Tunnel |

Prerequisites before starting:

1. A Linux host running Docker Compose and a reverse proxy (Nginx, BT/aaPanel, or 1Panel) with a domain such as `mcp.example.com` and valid HTTPS certificates.
2. A Google account with a **Web application** OAuth client created in [Google Cloud Console](https://console.cloud.google.com/auth), setting the authorized redirect URI to `https://mcp.example.com/auth/google/callback` (step-by-step instructions in [Production & Operations Guide](docs/production.en.md#1-initial-deployment) · [中文](docs/production.md#1-首次部署)).
3. Firewall open on ports `80` and `443`, blocking direct public access to port `8787`.

### Deploy the Gateway

The recommended **Docker Compose + Nginx** workflow is shown below. Expand the sections underneath for **BT / aaPanel**, **1Panel**, or **Offline Bundle & Source Build**.

#### Docker Compose + Nginx (Recommended)

1. Create a deployment folder, download `compose.yaml`, and set ownership on `./data` for container UID/GID `1000:1000`:

```sh
mkdir -p remote-command && cd remote-command
curl -fL https://github.com/91270/Remote.Command/releases/download/v0.8.1/remote-command-0.8.1-compose.yaml -o compose.yaml
sudo install -d -m 0700 -o 1000 -g 1000 ./data
```

2. Create a protected `.env` file with the required variables (see [production.env.example](deploy/production.env.example) for all options):

```sh
cat <<'EOF' > .env && chmod 600 .env
PUBLIC_ORIGIN=https://mcp.example.com
GOOGLE_CLIENT_ID=your_web_client_id
GOOGLE_CLIENT_SECRET=your_web_client_secret
ADMIN_GOOGLE_EMAILS=owner@example.com
TRUST_PROXY=1
GATEWAY_BIND_IP=127.0.0.1
EOF
```

3. Start the Gateway container and install the Nginx site configuration:

```sh
docker compose up -d --wait
sudo curl -fL https://raw.githubusercontent.com/91270/Remote.Command/v0.8.1/deploy/nginx/remote-command.conf -o /etc/nginx/conf.d/remote-command.conf
```

Update `mcp.example.com` and the TLS certificate paths inside `/etc/nginx/conf.d/remote-command.conf`, then test and reload Nginx:

```sh
sudo nginx -t && sudo systemctl reload nginx
```

4. Run `curl -fsS https://mcp.example.com/readyz` to verify HTTP `200`, then open `https://mcp.example.com/manage` and sign in with an admin Google email listed in `ADMIN_GOOGLE_EMAILS`.

<details>
<summary>Deploy with BT / aaPanel</summary>

1. Prepare the deployment folder, `./data` directory permissions, and `.env`:

```sh
mkdir -p /www/wwwroot/remote-command && cd /www/wwwroot/remote-command
sudo install -d -m 0700 -o 1000 -g 1000 ./data
cat <<'EOF' > .env && chmod 600 .env
PUBLIC_ORIGIN=https://mcp.example.com
GOOGLE_CLIENT_ID=your_web_client_id
GOOGLE_CLIENT_SECRET=your_web_client_secret
ADMIN_GOOGLE_EMAILS=owner@example.com
TRUST_PROXY=1
GATEWAY_BIND_IP=127.0.0.1
EOF
```

2. Download `compose.yaml` and start the container (or paste [compose.yaml](compose.yaml) in **Docker → Compose** referencing this `.env`):

```sh
curl -fL https://github.com/91270/Remote.Command/releases/download/v0.8.1/remote-command-0.8.1-compose.yaml -o compose.yaml
docker compose up -d --wait
```

3. Create a static website in BT/aaPanel for `mcp.example.com` (no PHP needed) and enable SSL.
4. Add a Reverse Proxy targeting `http://127.0.0.1:8787`, then open the proxy rule's **Config** and add these four directives inside `location`:

```nginx
client_max_body_size 40m;
proxy_buffering off;
proxy_cache off;
proxy_read_timeout 65s;
```

5. Replace BT/aaPanel's default `.well-known` static rule in the site **Config** so OAuth discovery requests reach the Gateway, and ensure `ssl_early_data` is `off`:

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

6. Verify `https://mcp.example.com/readyz` returns `200`, then open `https://mcp.example.com/manage` and complete admin sign-in.

</details>

<details>
<summary>Deploy with 1Panel</summary>

1. Prepare the deployment folder, `./data` directory, `compose.yaml`, and `.env`:

```sh
mkdir -p /opt/remote-command && cd /opt/remote-command
sudo install -d -m 0700 -o 1000 -g 1000 ./data
curl -fL https://github.com/91270/Remote.Command/releases/download/v0.8.1/remote-command-0.8.1-compose.yaml -o compose.yaml
cat <<'EOF' > .env && chmod 600 .env
PUBLIC_ORIGIN=https://mcp.example.com
GOOGLE_CLIENT_ID=your_web_client_id
GOOGLE_CLIENT_SECRET=your_web_client_secret
ADMIN_GOOGLE_EMAILS=owner@example.com
TRUST_PROXY=1
GATEWAY_BIND_IP=127.0.0.1
EOF
```

2. Import `compose.yaml` and `.env` under **Containers → Compose**. If routing OpenResty over Docker's internal network instead of host loopback, remove `GATEWAY_BIND_IP` from `.env` and add `compose.override.yaml`:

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

3. Under **Websites → Create → Reverse Proxy**, configure `mcp.example.com` with HTTPS:
   - Point upstream to `http://127.0.0.1:8787` (loopback) or `http://gateway:8787` (`1panel-network`).
4. In **Website Config → Reverse Proxy → Source**, ensure `location /` includes `client_max_body_size 40m;`, `proxy_buffering off;`, `proxy_cache off;`, and `proxy_read_timeout 65s;` and no static block intercepts `/.well-known/oauth-`.
5. Verify `https://mcp.example.com/readyz` returns `200`, then sign in at `https://mcp.example.com/manage`.

</details>

<details>
<summary>Offline Bundle & Source Build</summary>

For offline hosts, download `remote-command-0.8.1-deploy.tar.gz` and `remote-command-0.8.1-gateway-linux-amd64.tar.gz` from [GitHub Releases](https://github.com/91270/Remote.Command/releases/tag/v0.8.1) on an internet-connected machine and transfer them to the server.

1. Extract the bundle and prepare `./data`:

```sh
mkdir -p remote-command && cd remote-command
tar -xzf /path/to/remote-command-0.8.1-deploy.tar.gz --strip-components=1
sudo install -d -m 0700 -o 1000 -g 1000 ./data
```

2. Copy `.env` from the template and configure required values:

```sh
cp deploy/production.env.example .env && chmod 600 .env
```

3. Load the offline image or build from source, then start with `--pull never`:

```sh
# Option A: load offline Gateway image
docker image load -i /path/to/remote-command-0.8.1-gateway-linux-amd64.tar.gz

# Option B: build from source matching the tag in compose.yaml
# docker build -t ghcr.io/91270/remote.command:latest .

docker compose up -d --pull never --wait
```

4. Install and reload the bundled Nginx site config:

```sh
sudo cp deploy/nginx/remote-command.conf /etc/nginx/conf.d/remote-command.conf
sudo nginx -t && sudo systemctl reload nginx
```

5. If Node.js 24+ is installed, run `node scripts/verify-deploy.mjs --require-loopback` (or `curl -fsS https://mcp.example.com/readyz`), then sign in at `https://mcp.example.com/manage`.

</details>

---

### Install & Pair Devices

Sign in to `https://mcp.example.com/manage` and click **"+ Add Device"** to copy the pre-configured setup command for your Gateway domain (Windows users can also download `remote-windows.cmd` directly):

- **Windows (PowerShell)**
  ```powershell
  irm https://mcp.example.com/install.ps1 | iex
  ```
- **macOS / Linux (Bash)**
  ```sh
  curl -fsSL https://mcp.example.com/install.sh | bash
  ```

The installer sets up a portable Node.js 24 runtime if needed, launches the Agent, prints a short pairing code, and opens your browser to authorize the device (pass `--no-browser` on headless machines). Choose the **Approval Mode** on the confirmation dialog and click **"Authorize Device"**—the device comes online within seconds. Common flags:

- `--workspace <PATH>`: Set the device's default workspace (defaults to the current directory, or falls back to `~/RemoteCommand-Workspace` if launched from `$HOME` or `/`).
- `--install-service`: Automatically install and start a user-level background service after pairing so the Agent reconnects on boot/login.
- `--no-browser`: Print the verification URL and pairing code without opening a browser window.

Once installed, run `remote-command status` (at `~/.remote-command/bin/remote-command status` on macOS/Linux or `%USERPROFILE%\.remote-command\bin\remote-command.cmd status` on Windows) anytime to check the active version, paired device, and service health, or run `remote-command upgrade` to apply atomic updates with automatic rollback on failure.

<details>
<summary>Manual install (machines with Node.js 24–26)</summary>

Download `remote-command-0.8.1.tgz` from [GitHub Releases](https://github.com/91270/Remote.Command/releases) and run:

```sh
npx --yes --ignore-scripts --package=./remote-command-0.8.1.tgz remote-command remote
```

</details>

> [!TIP]
> Minimal Linux distributions need `procps` installed, and `write_pdf` Markdown-to-PDF rendering requires Chrome or Chromium. For OS-level filesystem isolation of shell commands, run the Agent using the non-root Docker template documented in [Agent Docker Hard Isolation Guide](docs/agent-isolation.en.md) · [中文](docs/agent-isolation.md).

---

### Connect ChatGPT & MCP Clients

1. Copy your MCP Server URL (`https://mcp.example.com/mcp`) from the **Devices** panel in `/manage`.
2. Add a custom MCP connection in ChatGPT settings using that URL and choose **OAuth** (Dynamic Client Registration handles client ID and redirects automatically).
3. Review the authorization screen and click **Approve** (or **Deny** to cancel cleanly).
4. Start a chat and ask ChatGPT to list your online devices read-only before running changes.

> [!TIP]
> To upload a draft plugin package in the OpenAI Developer Portal, download the preconfigured ChatGPT standalone plugin bundle (Agent Plugins 1.0 format) from the bottom of the connection drawer in `/manage` or directly at `https://mcp.example.com/install/plugin-package.zip`.

---

## Approvals & Background Tasks

### Unified Approval Modes

Every device's execution boundary is controlled in real time via its **Approval Mode** in `/manage`:

- **Full Access (`full`)**: Executes file and command requests inside and outside the workspace without pausing for console approval (the Agent's own state and config directories remain strictly protected).
- **Smart (`smart`)**: Evaluates operations inside the default workspace and local trusted directories by risk and allows saving remembered approval rules; any access outside the workspace and trusted directories always pauses for console approval without remembering allow rules.
- **Ask Every Time (`ask`)**: Requires explicit console approval for every read, write, and command.

When an operation requires confirmation, ChatGPT renders an inline approval card so you can review the target device, default workspace, and exact arguments, approve inline, and continue automatically, alongside a dedicated web approval link (`/approve/<taskId>`). Click **Settings** on any device row to inspect read-only local trusted directories, blocked commands, client version diagnostics, or rename/revoke the device.

### Background Tasks & Disconnect Recovery

- **Async tracking & cancellation**: Fast calls return inline; longer calls can be inspected via `get_tool_result` or cancelled via `cancel_tool_call`. `review_device_call` previews unexecuted call arguments and local block reasons.
- **Persistent terminal sessions**: `start_process` returns a PID for long-running sessions; read output with `read_process_output` and terminate with `force_terminate` (cancelling an MCP call does not terminate an already started background process).
- **Recovery & limits**:
  - Completed outputs are buffered under `<stateDir>/pending-results` and replayed without duplication after reconnects or restarts; uncertain interrupted operations are clearly flagged rather than replayed blindly.
  - Per-device limits: 4 concurrent running calls and 64 queued calls (8 concurrent and 128 queued per user; queued calls expire after 15 minutes). Stored payloads clear automatically after 30 minutes while summary metadata remains for auditing.

---

## Advanced Usage

### CLI Subcommands & Flags

In addition to `remote-command remote`, the CLI provides:

- `remote-command status`: Displays active version, fixed launcher path, paired device, workspace, and background service state.
- `remote-command upgrade`: Checks for updates from the Gateway and performs atomic upgrades with health verification and automatic rollback.
- `remote-command service <install|render|status|start|stop|remove> <CONFIG_PATH>`: Manages the user-level background service.
- `remote-command --version`: Prints the CLI version.

Common options for `remote-command remote`:

| Flag | Description |
| --- | --- |
| `--config <PATH>` | Path to config JSON |
| `--gateway <URL>` | Gateway HTTPS origin |
| `--workspace <PATH>` | Default workspace directory |
| `-y, --yes` | Accept safe interactive defaults |
| `--install-service` | Register and start user background service after pairing |
| `--no-browser` | Print verification URL and pairing code without launching a browser |
| `--no-persist-session` | Ephemeral in-memory credentials; revokes pairing on clean exit |
| `--disable-no-sleep` | Disable macOS `caffeinate` while running |
| `-v, --verbose` | Print expanded arguments and output previews in foreground terminal |
| `--log-file` | Write rotating operational logs under `<stateDir>/logs/` (no payloads by default) |
| `--log-task-previews` / `--no-log-task-previews` | Opt in or out of redacted task previews in persistent logs (off by default) |
| `--debug` | Print local MCP subprocess recovery debug logs |
| `--logout` | Revoke device pairing on the Gateway and delete local credentials |
| `--report` | Print `[PASS]` / `[WARN]` / `[FAIL]` self-check summary and export a redacted diagnostic ZIP |
| `-h, --help` | Show CLI help |

### Running From Source & Manual Config

Copy [agent.example.json](agent.example.json) to `agent.local.json`:

<details>
<summary>Expand agent.local.json field reference</summary>

| Field | Description |
| --- | --- |
| `gateway` | Gateway HTTPS origin (e.g. `https://mcp.example.com`) |
| `workspace` | Absolute path to default workspace directory |
| `stateDir` | Private Agent state directory outside the workspace (`0700` on Unix) |
| `allowInsecureLoopback` | Default `false`; set `true` only for local `http://127.0.0.1` testing |
| `logToFile` | Default `false`; enable rotating operational logs in `<stateDir>/logs/` |
| `logTaskPreviews` | Default `false`; opt in to redacted previews in persistent logs |
| `noSleep` | Default `true`; keep macOS awake while running |
| `ripgrep` | Optional path to local `rg` binary |
| `chromePath` | Optional path to Chrome/Chromium for `write_pdf` |

</details>

Run with the helper launchers (installs portable Node.js 24–26 if needed and builds automatically):

```sh
# macOS / Linux
./launch.sh agent.local.json
```

```powershell
# Windows PowerShell
.\launch.ps1 agent.local.json
```

Or build and run manually:

```sh
npm ci --include=dev --ignore-scripts
npm run build
node dist/agent.js connect agent.local.json
node dist/agent.js status agent.local.json
node dist/agent.js report agent.local.json
node dist/agent.js logout agent.local.json
```

> [!NOTE]
> Only one Agent process may run per paired device identity at a time. If the local MCP subprocess exits unexpectedly, the Agent marks the device `Offline` during backoff recovery before re-announcing availability.

### Server CLI Operations

Routine user, invite, device, and policy management is available in the Admin section of `/manage`. For server-side administration or automation inside the Gateway container:

```sh
docker compose exec gateway node dist/admin.js devices
docker compose exec gateway node dist/admin.js pair laptop read,write,exec
docker compose exec gateway node dist/admin.js invite-user 5
docker compose exec gateway node dist/admin.js revoke <DEVICE_ID>
docker compose exec gateway node dist/admin.js oauth-revoke
docker compose exec gateway node dist/admin.js audit
```

See [Production & Operations Guide](docs/production.en.md#6-online-backup--restore-drills) for online SQLite backup and restore commands.

---

## Available Tools

| Category | Tools |
| --- | --- |
| **File Reading** | `read_file`, `read_multiple_files`, `get_file_info` (text, images, URLs, Excel, PDF, DOCX) |
| **Files & Directories** | `write_file`, `create_directory`, `list_directory`, `move_file`, `edit_block` |
| **PDF Tools** | `write_pdf` (create, edit, merge) |
| **Terminal & Processes** | `start_process`, `interact_with_process`, `read_process_output`, `list_sessions`, `list_processes`, `kill_process`, `force_terminate` |
| **Search Sessions** | `start_search`, `get_more_search_results`, `stop_search`, `list_searches` |
| **Config & Stats** | `get_config`, `set_config_value`, `get_usage_stats`, `get_recent_tool_calls`, `give_feedback_to_desktop_commander` |
| **Remote Devices & Tasks** | `list_devices`, `select_device`, `who_am_i`, `get_tool_result`, `cancel_tool_call`, `list_remote_tool_calls`, `review_device_call`, `show_approval_card`, `shutdown` |

---

## Testing & Documentation

```sh
# Standard automated test suite
npm test

# Include real TLS and interactive TTY tests on macOS / Linux (requires OpenSSL & Python 3)
RCM_TEST_TLS=1 RCM_TEST_TTY=1 npm test
```

| Document | Summary |
| --- | --- |
| [System Architecture](docs/architecture.en.md) · [中文](docs/architecture.md) | System layers, sync/recovery flow, and core integration |
| [Agent Docker Hard Isolation](docs/agent-isolation.en.md) · [中文](docs/agent-isolation.md) | Non-root container deployment, read-only mounts, and verification |
| [Local Development Guide](docs/development.en.md) · [中文](docs/development.md) | Local Gateway, Cloudflare Tunnel, Google Sign-In, and troubleshooting |
| [Production & Operations Guide](docs/production.en.md) · [中文](docs/production.md) | Production deployment, Google OAuth, Nginx config, backups, and checklists |
| [Verification Records](docs/verification.en.md) · [中文](docs/verification.md) | Test coverage, reproducible commands, and verification logs |
| [Client Analysis (Archive)](docs/client-analysis.md) | Historical research note on upstream 0.3.3 client internals |
| [Official Architecture (Archive)](docs/official-architecture.md) | Historical comparison against upstream 0.3.4 transport |
| [MIT License](vendor/desktop-commander-full/LICENSE) · [Local Notice](vendor/desktop-commander-full/NOTICE.md) | Bundled Desktop Commander MIT license and local modifications |
