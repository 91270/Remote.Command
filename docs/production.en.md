[中文](production.md) · [English](production.en.md)

# Remote.Command Production & Operations Guide

This guide covers production deployment and day-to-day operations: initial Gateway setup (Google Sign-In, Docker Compose, and HTTPS reverse proxies), offline bundles and source builds, upgrades and rollbacks, release packaging, Agent background services, online SQLite backups, and operational checklists. For local development with Cloudflare Tunnel, see [Local Development Guide](development.en.md).

> [!NOTE]
> A reverse proxy (Nginx, BT/aaPanel, or 1Panel) handles the public domain and HTTPS TLS termination. The Gateway container listens on port `8787`, storing SQLite state and logs in the mounted host volume (default `./data`).

**Quick Links**: [Initial Setup](#1-initial-deployment) · [Offline & Source Builds](#2-offline-images--source-builds) · [Upgrades](#3-upgrades--rollbacks) · [Releases](#4-packaging-version-bumps--releases) · [Agent Services](#5-agent-installation--background-service) · [Backups](#6-online-backup--restore-drills) · [Checklist](#7-routine-operations-checklist)

---

## 1. Initial Deployment

Pick the deployment option that fits your server. The first three pull the official GHCR image using only a single `compose.yaml` file (~2.6 KB) without a source checkout; choose Section 2 for air-gapped environments, local builds, or bundled verification scripts.

| Method | Required Files | Notes |
| --- | --- | --- |
| **Docker Compose + Nginx** | `compose.yaml` + Nginx site config | Standard CLI workflow for Linux VPS hosts |
| **BT / aaPanel · 1Panel** | `compose.yaml` | Paste or import Compose inside the hosting panel |
| **Offline Image / Source Build** | `deploy.tar.gz` + image tarball | Air-gapped servers or custom image builds |
| **Local Development** | Source repo + Cloudflare Tunnel | See [Local Development Guide](development.en.md) |

### 1.1 Prerequisites

Provision a Linux host with **Docker Compose** and **Nginx** (or an equivalent HTTPS reverse proxy):

- Point a dedicated production domain (such as `mcp.example.com`, separate from development subdomains) to the host.
- Provision trusted TLS certificates so all public traffic enters over HTTPS port `443`.

### 1.2 Configure Google Sign-In

The management console authenticates via Google OAuth. Prepare a Web application OAuth client before starting the Gateway:

1. Open **Google Auth Platform** (`https://console.cloud.google.com/auth`) in [Google Cloud Console](https://console.cloud.google.com/).
   - Create a dedicated OAuth client for production rather than sharing one with development.
2. Under **Clients → Create client (Web application)**, set the exact Authorized redirect URI (no trailing slash):
   ```text
   https://mcp.example.com/auth/google/callback
   ```
3. Save the generated **`Client ID`** and **`Client Secret`**.
4. Configure **Audience**:
   - **Personal or invite-only team**: Keep the app in **Testing** and add allowed Gmail addresses under **Test users** (no Google verification review required).
   - **Open public access**: Complete **Branding** (app info, domain verification, privacy policy link) and publish to **In Production** (only basic `openid email profile` scopes are requested).

### 1.3 Docker Compose + Nginx

1. Create a deployment directory, download `remote-command-0.8.1-compose.yaml`, and prepare `./data` owned by UID/GID `1000:1000` (if using a private GHCR image, run `docker login ghcr.io` first):

```sh
mkdir -p remote-command && cd remote-command
curl -fL https://github.com/91270/Remote.Command/releases/download/v0.8.1/remote-command-0.8.1-compose.yaml -o compose.yaml
sudo install -d -m 0700 -o 1000 -g 1000 ./data
```

2. Create a protected `.env` file (see [1.6 Environment Variables & Post-Login Setup](#16-environment-variables--post-login-setup) and [deploy/production.env.example](../deploy/production.env.example) for all options):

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

3. Start the Gateway and confirm healthy startup (the container initializes `gateway.sqlite` and `.owner_key` inside `./data`):

```sh
docker compose up -d --wait
docker compose logs --tail 50 gateway
```

4. Download the [Nginx site template](../deploy/nginx/remote-command.conf), update `mcp.example.com` and certificate paths, and reload Nginx:

```sh
sudo curl -fL https://raw.githubusercontent.com/91270/Remote.Command/v0.8.1/deploy/nginx/remote-command.conf -o /etc/nginx/conf.d/remote-command.conf
sudo nginx -t && sudo systemctl reload nginx
```

Any custom Nginx config must include `client_max_body_size 40m;`, `proxy_buffering off;`, `proxy_cache off;`, and `proxy_read_timeout 65s;` (so 25-second `/device/sync` long polls are not closed prematurely), and forward `Host`, `X-Forwarded-Proto`, `X-Forwarded-For`, and `X-Real-IP`.

5. Verify `curl -fsS http://127.0.0.1:8787/readyz` and `curl -fsS https://mcp.example.com/readyz` return `200`, verify `https://mcp.example.com/.well-known/oauth-protected-resource/mcp` reports `https://mcp.example.com/mcp`, then open `https://mcp.example.com/manage` and sign in with an admin Google account listed in `ADMIN_GOOGLE_EMAILS`.

### 1.4 BT / aaPanel

1. Prepare the deployment folder, `./data` permissions, and `.env`:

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

2. Download `compose.yaml` and start the container (or paste [compose.yaml](../compose.yaml) in **Docker → Compose** referencing this `.env`):

```sh
curl -fL https://github.com/91270/Remote.Command/releases/download/v0.8.1/remote-command-0.8.1-compose.yaml -o compose.yaml
docker compose up -d --wait
docker compose logs --tail 50 gateway
```

3. Create a static website for `mcp.example.com` (no PHP) and enable SSL.
4. Add a reverse proxy pointing to `http://127.0.0.1:8787`, then open the rule's **Config** and add these four directives inside `location`:

```nginx
client_max_body_size 40m;
proxy_buffering off;
proxy_cache off;
proxy_read_timeout 65s;
```

5. Replace BT/aaPanel's default `.well-known` static rule in the site **Config** so OAuth discovery reaches the Gateway, and ensure `ssl_protocols TLSv1.2 TLSv1.3;` and `ssl_early_data off;`:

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

6. Verify `https://mcp.example.com/readyz` returns `200`, then sign in at `https://mcp.example.com/manage`.

### 1.5 1Panel

1. Prepare the deployment folder, `./data`, `compose.yaml`, and `.env`:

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

2. Import this folder in **Containers → Compose → Create**. If OpenResty communicates over Docker networking instead of host loopback, remove `GATEWAY_BIND_IP` from `.env` and add `compose.override.yaml`:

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

3. Under **Websites → Create → Reverse Proxy**, enter `mcp.example.com`, enable HTTPS, and point upstream to `http://127.0.0.1:8787` (loopback) or `http://gateway:8787` (`1panel-network`).
4. In **Website Config → Reverse Proxy → Source**, verify `client_max_body_size 40m;`, `proxy_buffering off;`, `proxy_cache off;`, and `proxy_read_timeout 65s;` are inside `location /`, and ensure `/.well-known/oauth-` is not blocked.
5. Verify `https://mcp.example.com/readyz` returns `200`, then sign in at `https://mcp.example.com/manage`.

### 1.6 Environment Variables & Post-Login Setup

- **`ADMIN_GOOGLE_EMAILS` (strongly recommended)**: Comma-separated list of Google emails allowed to claim the initial admin role on a fresh database. If set, all other emails get `403` before initialization; if unset, the first Google user becomes admin.
- **`TRUST_PROXY=1`**: Enable when running behind Nginx, BT/aaPanel, or 1Panel so rate limiters inspect forwarded IP headers accurately.
- **`GATEWAY_DATA_DIR` (optional)**: Defaults to `./data` beside `compose.yaml`; override to a custom host directory owned by UID/GID `1000:1000`.
- **Port binding & containerized proxy overrides**:
  - Default `compose.yaml` binds `0.0.0.0:8787`; set `GATEWAY_BIND_IP=127.0.0.1` for same-host proxies.
  - For Caddy, Traefik, or Nginx Proxy Manager sharing a Docker network, create `compose.override.yaml` to remove host port mappings and point upstream to `http://gateway:8787`:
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
- **`MCP_ICON_URL` (optional)**: Gateway serves built-in brand icons (`/icon.png`, `/favicon.svg`, `/favicon.ico`) and advertises them in `serverInfo.icons`. Set `MCP_ICON_URL` to override with a custom HTTPS icon URL.
- **OAuth dynamic registration**: ChatGPT and standard MCP clients register dynamically via `/.well-known/oauth-*` and `/oauth/register` with no static Client ID configuration required.
- **Registration policy & device onboarding**: After signing in to `/manage`, open **System Settings** (Admin) to configure registration mode (`invite_only` by default, `open`, or `closed`) and issue registration codes under **Invites & Codes**. Then follow [Install & Pair Devices](../README.en.md#install--pair-devices) to connect computers and ChatGPT.

---

## 2. Offline Images & Source Builds

### Using the Bundle & Offline Image Archive

1. On a connected machine, download `remote-command-0.8.1-deploy.tar.gz` and `remote-command-0.8.1-gateway-linux-amd64.tar.gz` from [GitHub Releases](https://github.com/91270/Remote.Command/releases/tag/v0.8.1), copy them to the server, extract the bundle, and prepare `./data`:

```sh
mkdir -p remote-command && cd remote-command
tar -xzf /path/to/remote-command-0.8.1-deploy.tar.gz --strip-components=1
sudo install -d -m 0700 -o 1000 -g 1000 ./data
```

2. Copy `.env` from the template and populate required variables:

```sh
cp deploy/production.env.example .env && chmod 600 .env
```

3. Load the `linux/amd64` tarball (tag must match `compose.yaml`) and start with `--pull never`:

```sh
docker image load -i /path/to/remote-command-0.8.1-gateway-linux-amd64.tar.gz
docker compose up -d --pull never --wait
```

4. Copy and reload the bundled [Nginx template](../deploy/nginx/remote-command.conf):

```sh
sudo cp deploy/nginx/remote-command.conf /etc/nginx/conf.d/remote-command.conf
sudo nginx -t && sudo systemctl reload nginx
```

5. If Node.js 24+ is installed, run `node scripts/verify-deploy.mjs --require-loopback` (or `curl -fsS https://mcp.example.com/readyz`), then open `https://mcp.example.com/manage` to claim the initial admin account.

### Building Directly from Source

Build locally from the repository or extracted bundle directory, update `image: remote-command:local` in `compose.yaml`, and start:

```sh
docker build -t remote-command:local .
docker compose up -d --pull never --wait
```

---

## 3. Upgrades & Rollbacks

1. **Back up first**: Run and verify an online SQLite backup (Section 6) and keep copies of `compose.yaml`, `.env`, and the current image tag.
2. **Pull & recreate**: Default `compose.yaml` tracks `:latest`; keep the same `./data` mount and `.env` (or pin a version such as `:0.8.1` in `compose.yaml` to lock or roll back):

```sh
docker compose pull && docker compose up -d --wait
```

3. **Verify upgrade**: Confirm `/readyz` returns `200` and Google sign-in succeeds on `/manage`, then verify a read tool call and background status check in ChatGPT.
4. **Rollback**: Restore the pre-upgrade SQLite snapshot to a new database path (Section 6) and revert the image tag.

---

## 4. Packaging, Version Bumps & Releases

Use the version helper to keep manifests, lockfiles, and bilingual docs aligned (`--check` validates without modifying files):

```sh
npm run version:bump -- <version>
npm run version:bump -- --check
```

Building complete release bundles requires Node.js 24–26, `npm`, and `tar` (plus Docker for `--with-image`, or pass `--prebuilt-image <tag>` to export an existing build):

```sh
npm run package:release -- --with-image
cd releases
shasum -a 256 -c remote-command-<version>-SHA256SUMS
```

When a version bump is merged into `main` without an existing `refs/tags/v<version>`, **CI & Release** automatically verifies PR coverage (re-running tests if needed), pushes the Gateway image to GHCR (both `:<version>` and `:latest` for stable `X.Y.Z`, or `:<version>` only for pre-releases), and publishes the GitHub Release assets and SHA-256 checksums. You can also trigger the workflow manually for dry runs or retries.

- **Beta test image publishing**: Manually triggering **CI & Release** on `dev` with `publish_beta=true` builds and pushes `ghcr.io/91270/remote.command:beta` alongside the exact pre-release version tag. The Gateway image bundles the matching beta Agent tarball, so running the install script or `remote-command upgrade` against a `:beta` deployment upgrades clients in lockstep.
- **ChatGPT plugin package export**: Gateway exposes a rate-limited `GET /install/plugin-package.zip` endpoint that injects the current `PUBLIC_ORIGIN` into an Agent Plugins 1.0 standalone ZIP bundle for importing into the OpenAI Developer Portal.

---

## 5. Agent Installation & Background Service

### One-Step Service Setup (Recommended)

Pass `--install-service` (`?service=1` on Windows PowerShell) during device setup to pair, install, and start a user-level background service automatically:

```sh
# macOS / Linux
curl -fsSL https://mcp.example.com/install.sh | bash -s -- --install-service

# Or with an installed CLI
remote-command remote --gateway https://mcp.example.com --install-service
```

```powershell
# Windows: or download remote-windows.cmd directly from "+ Add Device" in /manage
irm 'https://mcp.example.com/install.ps1?service=1' | iex
```

### Manual Tarball Install & Service Registration

#### macOS / Linux

```sh
rcm_client="$HOME/.remote-command/client"
mkdir -p "$rcm_client"
tar -xzf /path/to/remote-command-<version>.tgz -C "$rcm_client" --strip-components=1
(cd "$rcm_client" && npm ci --omit=dev --ignore-scripts)

# 1. Pair interactively in foreground, then exit with Ctrl+C
node "$rcm_client/dist/remote-cli.js" remote

# 2. Register and start the background service
node "$rcm_client/dist/remote-cli.js" service install "$HOME/.remote-command/agent.json"
```

#### Windows (PowerShell)

Extract with `tar.exe` into a fixed folder, run `npm ci --omit=dev --ignore-scripts`, then invoke `node dist\remote-cli.js` to pair and run `service install`.

### Service Backends & Client Maintenance

| Platform | Service Backend | Requirement |
| --- | --- | --- |
| **macOS** | `LaunchAgent` | Active user login session |
| **Linux** | `systemd` user unit | Working `systemd --user` session |
| **Windows** | Task Scheduler (user logon trigger) | PowerShell and user task permissions |

- **Lifecycle commands & fixed launcher**: `service` supports `install`, `render`, `status`, `start`, `stop`, and `remove`, accepting the config path. The installer maintains a fixed launcher (`~/.remote-command/bin/remote-command` on macOS/Linux; `%USERPROFILE%\.remote-command\bin\remote-command.cmd` on Windows) so `remote-command status` always reports the active version, paired device, and service state. Interrupted installs recover safely on retry without losing credentials.
- **Safe upgrades & rollback**: Run `remote-command upgrade` (or `--check` first) to perform atomic updates with pre-activation startup checks and post-restart service health verification, rolling back automatically on failure.

### Local Logs & Privacy Controls

- **No payloads persisted by default**: Foreground terminals display redacted previews, while `--log-file` and background `--service` logs omit tool arguments and outputs by default—recording only operational metrics (timestamps, `taskId`, tool name, terminal status, duration, and reconnect events) so local logs never retain sensitive data longer than the Gateway's 30-minute cleanup window.
- **Opt-in previews**: Pass `--log-task-previews` or set `"logTaskPreviews": true` in `agent.json` to enable redacted previews when troubleshooting; disable via `--no-log-task-previews` or `"logTaskPreviews": false`.
- **Rotation & cleanup**: File logs live under `<stateDir>/logs/YYYYMMDD-HHmm.log` (`0600`, 10 MiB × 5 files). Stop the Agent and remove `<stateDir>/logs/*.log` to clear local history immediately.

---

## 6. Online Backup & Restore Drills

Snapshots include user accounts, paired devices, security logs, and unpurged recent call payloads (which default to a 30-minute TTL via `RCM_RESULT_TTL_MINUTES`). Restrict backup directory permissions to administrators and keep encrypted off-site copies alongside `.env`, `data/.owner_key`, `compose.yaml`, and Nginx configs.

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

Restores write to a **new database path** so live data is never overwritten:

```sh
# 1. Import snapshot into a new file inside /data
docker compose run --rm --no-deps -T -e STATE_DB=/data/gateway-recovered.sqlite gateway \
  node dist/admin.js restore < /private/backups/rcm-YYYY-MM-DD.sqlite
```

2. During maintenance, add `STATE_DB: /data/gateway-recovered.sqlite` under `gateway.environment` in `compose.yaml` and restart:

```sh
docker compose up -d --wait gateway
```

> [!IMPORTANT]
> Restoring preserves user accounts, completed tool records, and audit history while **clearing dashboard sessions, OAuth client sessions, and unused invites**, marking all devices revoked, and marking active calls interrupted. Sign back in via Google, re-pair devices, re-authorize AI clients, and confirm old Agent processes are stopped.

---

## 7. Routine Operations Checklist

### Core Health Checks

| Check | Target State | Where to Inspect |
| --- | --- | --- |
| **Service Health** | `/healthz` and `/readyz` return HTTP `200` | Admin **Overview** / `GET /manage/api/admin/health` |
| **Devices & Versions** | Paired devices report online without errors | Admin **Fleet Monitor** |
| **HTTPS & OAuth** | Valid TLS cert; OAuth metadata resolves cleanly | `/.well-known/oauth-protected-resource/mcp` |
| **Logs & Disk** | No upstream OIDC or quota failures; free disk space | `docker compose logs --tail 100 gateway` |
| **Local Agent Check** | No workspace or connectivity errors | Device **Settings → Advanced** / `remote-command remote --report` |

### Retention & Rate-Limit Defaults

- **Data retention**: Completed call arguments and outputs purge after **30 minutes** (`RCM_RESULT_TTL_MINUTES`, `0` disables); task metadata remains **7 days** (`RCM_TASK_RETENTION_DAYS`); usage trend records stay **210 days**; security logs stay **90 days** (`RCM_AUDIT_RETENTION_DAYS`); DCR clients stay **30 days** (`RCM_DCR_CLIENT_TTL_DAYS`); MCP session device selections stay **24 hours** (`RCM_MCP_SESSION_TTL_MINUTES`).
- **Long polling & concurrency**: `/device/sync` uses 25-second long polling (`RCM_LONG_POLL_MS=25000`) with a 15-second sync wait window (`RCM_SYNC_WAIT_MS=15000`) and 6-minute renewable task leases (`RCM_TASK_LEASE_MS=360000`). Default per-user limits: 8 concurrent active calls and 128 queued calls.
- **Rate limits & offload**: Per-user rate limits protect `/mcp` (`RCM_MCP_RATE_LIMIT_PER_MIN=600`) and `/manage/api/*` (`RCM_DASHBOARD_RATE_LIMIT_PER_MIN=180`). Set `INSTALL_TGZ_URL` to offload `/install/agent.tgz` via `302` redirect.

### Plans & Admin Governance

- **Free / Pro plans**: Accounts start on **Free (10,000 billable device calls/month, resetting 00:00 UTC on the 1st)**; control tools and failed calls do not bill. Alerts fire at 80% and device calls pause at 100% while devices remain online; users redeem Pro codes under **Plan & Quota** for unlimited calls. Optional `RCM_MONTHLY_SOFT_QUOTA` emits non-blocking soft alerts at 80%.
- **Admin console**: Admins use **Users**, **Invites & Codes**, **Fleet Monitor**, and **System Settings** (plus `GET /manage/api/admin/*`, returning `403` for non-admins) to manage accounts, revoke sessions, customize quotas, issue/revoke codes, revoke fleet devices, and update registration policy, default Free quota, and result retention TTL live.

Production sign-off should cover valid TLS certificates, admin and invited user Google sign-ins, real ChatGPT OAuth approval and denial flows, read-only and approval-gated calls, background result tracking, and a backup/restore drill. See [Verification Records](verification.en.md) for historical and current checks.
