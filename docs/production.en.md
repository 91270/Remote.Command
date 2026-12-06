[中文](production.md) · [English](production.en.md)

# Remote.Command Production Deployment & Operations Guide

This guide covers single-instance and multi-tenant production deployment, including **initial Gateway setup (Google OIDC + Docker Compose + HTTPS), offline image loading, upgrades & rollbacks, release packaging, Agent background services, online backup & restore drills, and routine operations**. For local development setup, see the [Development Setup Guide](development.en.md).

> [!NOTE]
> A host-level Nginx (or equivalent TLS-terminating reverse proxy) serves your public HTTPS domain and forwards traffic to the Gateway container on port `8787`. SQLite state and rotated logs persist on the host directory mapped by Compose `volumes.source` (default `./data`).

---

## 1. Initial Deployment

### 1.1 Architecture & Prerequisites

Prepare a Linux server with **Docker Engine / Docker Compose** and **Nginx** (or an equivalent HTTPS reverse proxy):

- Point a dedicated production domain (such as `mcp.example.com`, separate from any dev/staging subdomain) to this server.
- Provision valid TLS certificates for Nginx (for example via Let's Encrypt) so all public traffic enters over HTTPS `443`.

### 1.2 Configure Production Google OAuth 2.0

The Gateway exclusively authenticates users via **Google OIDC** (no local passwords exist). Prepare Google OAuth credentials before starting the container:

1. Open **Google Auth Platform** in [Google Cloud Console](https://console.cloud.google.com/auth).
   - **Recommended**: Create a separate **Web application** OAuth client dedicated to production rather than sharing credentials with local dev.
2. Under **Clients → Create client (Web application)**, set:
   - **Authorized redirect URIs**: Paste the exact callback URL (no trailing slash):
     ```text
     https://mcp.example.com/auth/google/callback
     ```
3. Record the generated **`Client ID`** and **`Client Secret`**.
4. **Audience / Publishing Status**:
   - **Personal or small invite-only team**: Keep the app in **Testing** and add allowed Gmail addresses under **Test users** (no Google review needed).
   - **Public access for any Google account**: Complete **Branding** (app info, authorized domain, privacy/terms URLs) and publish the app **In Production**. Remote.Command only requests non-sensitive scopes (`openid email profile`).

### 1.3 Prepare Deployment Directory, Secrets & Start Gateway

1. Create a deployment directory on the server, download `remote-command-0.7.0-deploy.tar.gz`, and extract it (includes `compose.yaml`, `deploy/production.env.example`, `deploy/nginx/remote-command.conf`, `scripts/verify-deploy.mjs`, and docs out of the box; alternatively copy those files from the repo). If your GHCR package is private, sign in with `docker login ghcr.io` using a token with `read:packages`:

```sh
mkdir -p remote-command && cd remote-command
curl -fL https://github.com/91270/Remote.Command/releases/download/v0.7.0/remote-command-0.7.0-deploy.tar.gz -o deploy.tar.gz
tar -xzf deploy.tar.gz --strip-components=1
```

2. Copy [deploy/production.env.example](../deploy/production.env.example) to `.env` beside `compose.yaml` and restrict permissions (automatically read by Docker Compose; **never hardcode real secrets into tracked YAML files or commit `.env` to Git**):

```sh
cp deploy/production.env.example .env && chmod 600 .env
```

Edit `.env` with the required production values (keep `GATEWAY_BIND_IP=127.0.0.1` for same-host Nginx or BT/aaPanel):

```dotenv
PUBLIC_ORIGIN=https://mcp.example.com
GOOGLE_CLIENT_ID=your-web-client-id
GOOGLE_CLIENT_SECRET=your-client-secret
ADMIN_GOOGLE_EMAILS=owner@example.com
TRUST_PROXY=1
GATEWAY_BIND_IP=127.0.0.1
```

   - **`ADMIN_GOOGLE_EMAILS` (strongly recommended)**: Comma-separated list of Google emails allowed to claim the initial admin role on an empty database. When set, any other Google account signing in before initialization is rejected with `403`; if left empty, the first Google user to sign in becomes admin.
   - **`TRUST_PROXY=1`**: Enable when running behind Nginx or another trusted reverse proxy so rate limiters inspect `X-Forwarded-For` / `X-Real-IP`.
   - **`GATEWAY_DATA_DIR` (optional)**: Defaults to `./data` beside `compose.yaml`; set an explicit host path (e.g. `GATEWAY_DATA_DIR=/srv/remote-command/data`) if storing SQLite state elsewhere.
   - **Port binding & network layout overrides**:
     - Default `compose.yaml` binds `"${GATEWAY_BIND_IP:-0.0.0.0}:${GATEWAY_PORT:-8787}:8787"` (`0.0.0.0:8787`) so cross-host proxies, hosting panels, and containerized proxies work out of the box. **Ensure your host firewall or cloud security group blocks direct public internet traffic to port `8787`.**
     - **Same-host Nginx / private IP tightening**: Uncomment `GATEWAY_BIND_IP=127.0.0.1` in `.env` (loopback only), or bind to a private/Tailscale IP such as `GATEWAY_BIND_IP=10.0.0.5`.
     - **Containerized reverse proxy (Caddy / Traefik / Nginx Proxy Manager sharing a Docker network)**: Create a `compose.override.yaml` in the deployment directory to drop host port publishing and attach to the proxy network (point the proxy upstream to `http://gateway:8787`):
       ```yaml
       services:
         gateway:
           ports: !reset []
           networks:
             - proxy_net
       networks:
         proxy_net:
           external: true
       ```
   - **OAuth DCR**: ChatGPT and Codex automatically register via `/.well-known/oauth-*` and `/oauth/register`; no static `OAUTH_CLIENT_ID` or `OAUTH_REDIRECT_URIS` are required.

3. Prepare the host data directory. The Gateway container runs as UID/GID `1000:1000` and needs write access (adjust `./data` if you set `GATEWAY_DATA_DIR`):

```sh
sudo install -d -m 0700 -o 1000 -g 1000 ./data
```

4. Start the Gateway container (initializes `data/gateway.sqlite` and internal credential files such as `data/.owner_key` with mode `0600`, preserved across container recreations):

```sh
docker compose up -d --wait
```

   Inspect startup logs to verify environment loading and readiness:

```sh
docker compose logs --tail 50 gateway
```

### 1.4 Configure Host Nginx, BT/aaPanel, or 1Panel

#### Option A: Host Nginx

1. Copy [remote-command.conf](../deploy/nginx/remote-command.conf) into your enabled Nginx site directory (e.g. `/etc/nginx/conf.d/remote-command.conf`) and update `server_name`, `ssl_certificate`, and `ssl_certificate_key` for your domain.
2. Key settings preserved in the template:
   - `client_max_body_size 40m;`: matches the Gateway's 40 MiB sync body limit.
   - `proxy_buffering off;`, `proxy_cache off;`, `proxy_read_timeout 65s;`: prevents buffering MCP streaming responses and keeps 25s `/device/sync` HTTP Long Polling connections from timing out prematurely.
   - Forwards `Host`, `X-Forwarded-Proto`, `X-Forwarded-For`, and `X-Real-IP`.
3. Test and reload Nginx:

```sh
sudo nginx -t && sudo systemctl reload nginx
```

#### Option B: BT Panel / aaPanel

1. **Site & SSL**: Create a static site for `mcp.example.com` (no PHP needed) and enable HTTPS.
2. **Reverse proxy**: Under **Reverse Proxy → Add**, point target URL to `http://127.0.0.1:8787`, then open the proxy rule config and verify these directives inside `location`:

```nginx
client_max_body_size 40m;
proxy_buffering off;
proxy_cache off;
proxy_read_timeout 65s;
```

3. **Forward `/.well-known/oauth-`**: If a generic `location ~ \.well-known` static rule exists, it will intercept OAuth discovery requests with 404. Open the site **Config** and insert these priority prefix blocks above it:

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

#### Option C: 1Panel

1. **Compose stack**: In **Containers → Compose**, create a stack from `compose.yaml` and `.env`, keeping host `./data` owned by UID/GID `1000:1000`.
2. **Reverse proxy site**: Under **Websites → Create → Reverse Proxy**, enter your domain and enable HTTPS:
   - Use `http://127.0.0.1:8787` when containerized OpenResty reaches host loopback.
   - If OpenResty communicates over the Docker network instead, add `compose.override.yaml` to join `1panel-network` (leave `GATEWAY_BIND_IP` unset in `.env`) and set upstream to `http://gateway:8787`:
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
3. **Check proxy source config**: Under **Website Config → Reverse Proxy → Source**, verify `client_max_body_size 40m;`, `proxy_buffering off;`, `proxy_cache off;`, and `proxy_read_timeout 65s;` are set, and ensure no static rule intercepts `/.well-known/oauth-`.

### 1.5 Initial Sign-In & Production Verification

1. **Run the deployment verification script (recommended)**: If Node.js 24+ is available on the host, run [scripts/verify-deploy.mjs](../scripts/verify-deploy.mjs) from the deployment directory to check configuration, port binding, public HTTPS endpoints, OAuth discovery, and Google callback routing with actionable diagnostics on failure:
   ```sh
   node scripts/verify-deploy.mjs
   # If GATEWAY_BIND_IP=127.0.0.1 is set in .env, pass --require-loopback to enforce loopback binding
   node scripts/verify-deploy.mjs --require-loopback
   ```
2. Manual local and public endpoint checks:
   - Host: `curl -fsS http://127.0.0.1:8787/readyz`
   - Public client: `curl -fsS https://mcp.example.com/readyz`
   - Confirm `https://mcp.example.com/.well-known/oauth-protected-resource/mcp` returns `"resource": "https://mcp.example.com/mcp"`.
3. **Claim initial admin account**: Open `https://mcp.example.com/manage` in your browser, click **Continue with Google**, and sign in with an email listed in `ADMIN_GOOGLE_EMAILS` (unlisted accounts receive `403`).
4. **Set registration policy**: Under **Members & Invites**, confirm the new-user registration mode (`invite` by default for invite-code activation, `closed`, or `open`).
5. **Pair Devices & Connect ChatGPT**: Install the matching Agent version on your target machine per [README Quick Start](../README.en.md#install--pair-the-agent) and connect ChatGPT to `https://mcp.example.com/mcp` using OAuth.

---

## 2. Offline Images & Building from Source

### Using an Offline Image Tarball

Load the `linux/amd64` archive and update `image:` in `compose.yaml` to match the loaded tag:

```sh
docker image load -i remote-command-<version>-gateway-linux-amd64.tar.gz
docker compose up -d --pull never --wait
```

### Building Directly from Source

Maintainers can build the Gateway image from the repository root and set `image: remote-command:local` in Compose:

```sh
docker build -t remote-command:local .
docker compose up -d --pull never --wait
```

---

## 3. Upgrades & Rollbacks

1. **Back up first**: Take and verify an online SQLite backup (Section 6), and keep the previous image tag, `compose.yaml`, `.env`, and key files.
2. **Update image**: Bump `image:` in `compose.yaml` while preserving the same `./data` mount and `.env`, then run:

```sh
docker compose pull && docker compose up -d --wait
```

3. **Verify upgrade**: Wait for `/readyz` to return `200`, confirm `/manage` Google sign-in works, and run one read call, one approval-gated call, and one background call from ChatGPT.
4. **Rollback**: Restore the pre-upgrade SQLite snapshot to a new DB path (Section 6) and revert the image tag and Compose configuration.

---

## 4. Packaging Release Artifacts

Building full release bundles requires **Node.js 24–26**, `npm`, and `tar` (plus Docker if passing `--with-image`):

```sh
npm run package:release -- --with-image
cd releases
shasum -a 256 -c remote-command-<version>-SHA256SUMS
```

You can also trigger the **CI & Release** GitHub Actions workflow manually with release publishing enabled to push the Gateway image to GHCR and upload Compose files, Agent packages, offline images, and SHA-256 checksums.

---

## 5. Agent Installation & Background Service

### One-Step Install with Background Persistence (Recommended)

When onboarding a device via the Gateway installer scripts or CLI, pass `--install-service` (or `?service=1` for Windows PowerShell) to automatically pair, register, and start the user-level background service and print copy-ready lifecycle commands:

```sh
# macOS / Linux
curl -fsSL https://mcp.example.com/install.sh | bash -s -- --install-service

# Or directly via an installed CLI
remote-command remote --gateway https://mcp.example.com --install-service
```

```powershell
# Windows: Download and double-click /install/remote-windows.cmd?service=1 from the dashboard (auto-creates a Desktop shortcut), or run PowerShell:
irm 'https://mcp.example.com/install.ps1?service=1' | iex
```

### Manual Tarball Install & Service Registration

Extract the Agent package into a stable user-owned directory, install production dependencies, pair interactively, and register it as a user-level background service:

### macOS / Linux

```sh
rcm_client="$HOME/.remote-command/client"
mkdir -p "$rcm_client"
tar -xzf /path/to/remote-command-<version>.tgz -C "$rcm_client" --strip-components=1
(cd "$rcm_client" && npm ci --omit=dev --ignore-scripts)

# 1. Pair interactively in the foreground (approve via your Google account), then press Ctrl+C
node "$rcm_client/dist/remote-cli.js" remote

# 2. Install and start the user background service
node "$rcm_client/dist/remote-cli.js" service install "$HOME/.remote-command/agent.json"
```

### Windows (PowerShell)

Extract with `tar.exe` into a fixed directory, run `npm ci --omit=dev --ignore-scripts`, and invoke `node dist\remote-cli.js` for pairing and `service install`.

### Service Mechanisms & Lifecycle

| Platform | Service Backend | Requirement |
| --- | --- | --- |
| **macOS** | `LaunchAgent` | Active user login session |
| **Linux** | `systemd` user unit | Working `systemd --user` session |
| **Windows** | Task Scheduler (user logon trigger) | Desktop PowerShell and user task write permission |

- **Subcommands & fixed launcher**: `service` supports `install`, `render`, `status`, `start`, `stop`, and `remove`, taking the config file path as argument. The installers also maintain a stable entrypoint (`~/.remote-command/bin/remote-command` on macOS/Linux, `%USERPROFILE%\.remote-command\bin\remote-command.cmd` on Windows) so you can run `remote-command status` or `--version` anytime. Interrupted installs can be retried with the exact same command while preserving pairing, workspace, and local policy.
- **Safe upgrades & rollback**: Installed clients can run `~/.remote-command/bin/remote-command upgrade` (or `--check` first). Upgrades verify staged startup and post-restart service health, automatically rolling back the installation, fixed launcher, and service definition to the previous running version if startup or health checks fail while keeping pairing, workspace, and local policy intact.
- **Security**: Background Agents run under your OS user account, follow system sleep policy, and stop automatically when unpaired or revoked.

### Local Agent Logs, Preview Opt-In & Cleanup

- **Operational metadata only by default**: While an interactive foreground terminal displays redacted argument and output previews, persistent file logs (`--log-file` or `"logToFile": true`) and background `--service` output (which OS supervisors such as `systemd` journal may persist) **omit command, argument, and result payloads by default**. They retain only troubleshooting metadata—timestamp, `taskId`, tool name, terminal status, duration, and connection/reconnect events—so local logs never outlive the Gateway's 30-minute payload retention window.
- **Reversible preview opt-in**: To include redacted argument and output previews in persistent logs when debugging, pass `--log-task-previews` on the CLI or set `"logTaskPreviews": true` in `agent.json`. To turn previews back off, set `"logTaskPreviews": false`, remove the key, or pass `--no-log-task-previews` (which overrides the config file).
- **Log location & rotation**: File logs are written under `<stateDir>/logs/YYYYMMDD-HHmm.log` (default `~/.remote-command/device/logs/`), created with mode `0600` and rotated at 10 MiB across up to 5 files.
- **Manual cleanup**: To purge historical local log files immediately, stop the Agent and delete `<stateDir>/logs/*.log` (note that `<stateDir>/client-events.jsonl` also stores operational event codes only and never records task payloads).

---

## 6. Online Backup & Restore Drills

Backups contain users, paired devices, audit history, and any recent unpurged tool outputs. By default, the Gateway automatically purges completed task payloads (`args` / `output` / `mcp_result`) after **30 minutes** (`RCM_RESULT_TTL_MINUTES`), minimizing sensitive payload exposure inside snapshots. Restrict backup access to administrators only and keep encrypted off-site copies alongside `.env`, `data/.owner_key`, `compose.yaml`, and Nginx configs.

### Online Backup & Verification

```sh
(
  umask 077
  backup=/private/backups/rcm-$(date +%F).sqlite
  temporary=$(mktemp "$backup.XXXXXX") || exit
  trap 'rm -f -- "$temporary"' EXIT
  docker compose exec -T gateway node dist/admin.js backup > "$temporary" &&
    docker compose exec -T gateway node dist/admin.js verify-backup < "$temporary" &&
    ln -T -- "$temporary" "$backup"
)
```

### Restore Procedure

Restores write to a **new database path** so live data is never overwritten blindly:

```sh
# 1. Restore snapshot into a new path inside /data
docker compose run --rm --no-deps -T -e STATE_DB=/data/gateway-recovered.sqlite gateway \
  node dist/admin.js restore < /private/backups/rcm-YYYY-MM-DD.sqlite
```

2. During maintenance, set `STATE_DB: /data/gateway-recovered.sqlite` under `gateway.environment` in `compose.yaml` and restart:

```sh
docker compose up -d --wait gateway
```

> [!IMPORTANT]
> Restoring preserves user accounts, completed tool results, and audit history, while **clearing all dashboard sessions, OAuth sessions, and pending invites**, marking all devices revoked, and marking in-flight tasks interrupted. Afterward, sign back in to `/manage` via Google, re-pair devices, re-authorize ChatGPT, and ensure no stale Agent processes remain running.

---

## 7. Routine Operations Checklist

| Check | Verification & Notes |
| --- | --- |
| **Health** | `/healthz` (liveness) and `/readyz` (SQLite readiness) return `200`. `/manage` shows a public Gateway health pill on the Devices panel, and admins can inspect event-loop latency (p50/p99), online devices & long-poll waiters, memory usage, SQLite DB/WAL size, and rate-limiter blocked hits via **Admin Console → System Health** or `GET /manage/api/admin/health` (`403` for non-admins). |
| **HTTPS & OAuth** | Verify valid TLS certificates, `/.well-known/oauth-protected-resource/mcp` points to your HTTPS origin, and `/auth/google/start` redirects cleanly to Google. |
| **Logs & Disk** | Run `docker compose logs --tail 100 gateway` to monitor rate-limit or upstream OIDC errors; check Nginx logs and backup disk capacity. |
| **Retention** | Completed task payloads (`args` / `output` / `mcp_result`) default to **30 minutes** (`RCM_RESULT_TTL_MINUTES`, set `0` to disable early purge) while task metadata stays **7 days** (`RCM_TASK_RETENTION_DAYS`); desensitized usage metadata (`usage_events`, excluding arguments and outputs) is retained for **210 days** to power 6-month trends, audit logs default to **90 days** (`RCM_AUDIT_RETENTION_DAYS`), and DCR clients to **30 days** (`RCM_DCR_CLIENT_TTL_DAYS`). |
| **Long Polling & Backpressure** | `/device/sync` uses backward-compatible **HTTP Long Polling** (`RCM_LONG_POLL_MS=25000`), Gateway sync wait defaults to **15s** (`RCM_SYNC_WAIT_MS=15000`), and task leases default to **6 minutes** with automatic Agent renewal (`RCM_TASK_LEASE_MS=360000`). Per-user concurrency and queue caps default to `RCM_MAX_USER_ACTIVE=8` and `RCM_MAX_USER_WAITING=128` (ensure reverse proxies set `proxy_read_timeout 65s;`). |
| **Per-Tenant Limits & Offload** | Gateway enforces per-user per-minute rate limits on `/mcp` (`RCM_MCP_RATE_LIMIT_PER_MIN=600`) and `/manage/api/*` (`RCM_DASHBOARD_RATE_LIMIT_PER_MIN=180`), returning `429 Retry-After` on bursts. Setting `INSTALL_TGZ_URL` redirects `/install/agent.tgz` with `302` to external storage/CDN to save host egress. |
| **Monthly Soft Quota Alert** | Optional `RCM_MONTHLY_SOFT_QUOTA` (positive integer; unset or `0` disables). When monthly usage reaches **80%**, both `/manage` and `who_am_i` emit a non-blocking soft alert without interrupting self-hosted calls. |
| **Free / Pro Plans & Redeem Codes** | Regular users start on **Free (10,000 billable device calls/month, resetting at 00:00 UTC on the 1st)**. Completed device tool/resource executions count as 1 call; control tools and timeouts/cancellations/denials do not count. At 80% a notice is appended; at 100% new device calls are paused while devices remain paired and `who_am_i` / `list_devices` remain available. Users can redeem **Pro codes** (`monthly`/`quarterly`/`yearly`/`lifetime`) in `/manage` → **Plan & billing**, with automatic downgrade to Free upon expiry. |
| **Admin Console Governance** | Accounts with `role = admin` gain an **Admin Console** section in `/manage` (Overview, Users & Plans, Invites & Redeem Codes, Fleet & Audit, System Policy) to enable/disable users, force sign-outs, override plans/quotas, batch-issue or revoke registration invites and Pro redeem codes, perform cross-tenant emergency device revocations, and update live policies (`registration_mode`, `free_monthly_quota`, `result_ttl_minutes`). All `/manage/api/admin/*` endpoints enforce `403 Forbidden` for regular users. |
| **Emergency Revoke & Diagnostics** | `/manage` supports revoking individual/all devices and OAuth sessions per user, plus disabling user accounts. Offline device cards show copyable troubleshooting commands (`remote-command status` and `remote-command remote --report`); running `remote --report` prints a `[PASS]` / `[WARN]` / `[FAIL]` terminal self-check summary with remediation hints while exporting a sanitized diagnostics ZIP. |

Production sign-off should cover: public TLS certificates, Google OIDC admin + invited user login, real ChatGPT MCP connection, one read call, one local-approval call, one background task query, and a backup/restore drill. See [verification.md](verification.md) for recorded verification results.
