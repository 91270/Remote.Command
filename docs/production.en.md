[中文](production.md) · [English](production.en.md)

# Deploy and maintain Remote.Command

If you already have console access, [connect your computer](../README.en.md#install--pair-devices). This guide is for server administrators.

[Setup](#1-initial-deployment) · [Offline images](#2-offline-images--source-builds) · [Upgrades](#3-upgrades--rollbacks) · [Releases](#4-packaging-version-bumps--releases) · [Services](#5-agent-installation--background-service) · [Backups](#6-online-backup--restore-drills) · [Health checks](#7-routine-operations-checklist)

## 1. Initial Deployment

Start with a Linux server running Docker Compose. Point your domain at the server and configure an HTTPS certificate. Replace `mcp.example.com` throughout this guide with your domain.

Only the reverse proxy needs to accept public web traffic. The following setup binds the gateway to `127.0.0.1:8787` on the host. Omitting `GATEWAY_BIND_IP` makes Compose publish the port on all interfaces.

### Configure Google sign-in

1. Open [Google Auth Platform](https://console.cloud.google.com/auth) and create a Web application OAuth client for this site.
2. Set the redirect URI to `https://mcp.example.com/auth/google/callback` with no trailing slash. Save the client ID and secret.
3. Add test accounts while the app is in testing. Review the audience, branding and domain settings before opening registration. The gateway requests `openid email profile`.

### Prepare the deployment directory

Nginx, aaPanel and 1Panel use the same Compose file. If the server cannot pull an image, start with [offline deployment](#2-offline-images--source-builds).

```sh
mkdir -p remote-command && cd remote-command
curl -fL https://github.com/91270/Remote.Command/releases/download/v0.8.1/remote-command-0.8.1-compose.yaml -o compose.yaml
sudo install -d -m 0700 -o 1000 -g 1000 ./data
```

The container runs as `1000:1000` and needs write access to `./data`. For another disk, set `GATEWAY_DATA_DIR` to the actual directory and give it the same permissions. For private images, run `docker login ghcr.io` first.

### Configure the site

Create `.env` in the deployment directory with permissions `600`. Replace the example values below. If the file exists, edit only the settings you need.

**Set an administrator email.** On a fresh database, only a listed Google account can claim the first administrator role. Separate multiple addresses with commas. If the list is empty, the first person to sign in becomes administrator.

```dotenv
PUBLIC_ORIGIN=https://mcp.example.com
GOOGLE_CLIENT_ID=your_web_client_id
GOOGLE_CLIENT_SECRET=your_web_client_secret
ADMIN_GOOGLE_EMAILS=owner@example.com
TRUST_PROXY=1
GATEWAY_BIND_IP=127.0.0.1
```

Use `TRUST_PROXY=1` behind a trusted proxy on this host. See the [environment template](../deploy/production.env.example) for other settings. The default image follows `:latest`. To pin a release, change the tag on the `image:` line to `:0.8.1`.

### Start the gateway

Run these commands in the deployment directory. Skip this step if you start the container using an offline image or the panel's Compose interface.

```sh
docker compose up -d --wait
docker compose logs --tail 50 gateway
```

The gateway creates `gateway.sqlite` and `.owner_key` in the data directory. Choose one reverse proxy below.

### Nginx

Download the [site template](../deploy/nginx/remote-command.conf). Back up any existing file at the destination first.

```sh
sudo curl -fL https://raw.githubusercontent.com/91270/Remote.Command/v0.8.1/deploy/nginx/remote-command.conf -o /etc/nginx/conf.d/remote-command.conf
```

Edit the domain and certificate paths in the site file before checking and reloading Nginx.

```sh
sudo nginx -t && sudo systemctl reload nginx
```

For a custom proxy, forward `Host`, `X-Forwarded-Proto`, `X-Forwarded-For` and `X-Real-IP`. Keep these directives in `location /` so the proxy does not cache responses or interrupt long polls.

```nginx
client_max_body_size 40m;
proxy_buffering off;
proxy_cache off;
proxy_read_timeout 65s;
```

<details>
<summary>BT / aaPanel</summary>

1. Import `compose.yaml` and `.env` in Docker → Compose. Check that the data directory points to the location you prepared.
2. Create a static site with HTTPS. Point the proxy to `http://127.0.0.1:8787` and include the proxy settings above.
3. If the panel treats `.well-known` as static files, forward OAuth requests to the gateway and keep the certificate challenge path. Use TLS 1.2 or 1.3 and disable `ssl_early_data`.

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

</details>

<details>
<summary>1Panel or another containerized proxy</summary>

Import the deployment directory in Containers → Compose. If OpenResty can reach the host loopback address, use `http://127.0.0.1:8787`.

For a proxy in a separate container, put both containers on the same network. Save the following as `compose.override.yaml` and replace `1panel-network` with your existing network. Check that the panel includes the override before starting the service.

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

Use `http://gateway:8787` as the upstream. Enable HTTPS for the site, check the proxy directives and allow paths starting with `/.well-known/oauth-` to reach the gateway.

</details>

### Check sign-in and discovery

Run these checks on the server. Expect `{"ok":true}` from the first request and `https://mcp.example.com/mcp` in the second response's `resource` field.

```sh
curl -fsS https://mcp.example.com/readyz
curl -fsS https://mcp.example.com/.well-known/oauth-protected-resource/mcp
```

Open `https://mcp.example.com/manage` and sign in with the administrator account. Registration requires an invitation by default. Issue a code under Invites & Codes or change registration under System Settings. Then [pair a device](../README.en.md#install--pair-devices).

## 2. Offline Images & Source Builds

Transfer the files manually if the server cannot reach GitHub or GHCR. Sign-in still requires access to Google, and ChatGPT needs an HTTPS route to the gateway.

Download `remote-command-0.8.1-deploy.tar.gz` and `remote-command-0.8.1-gateway-linux-amd64.tar.gz` from [GitHub Releases](https://github.com/91270/Remote.Command/releases/tag/v0.8.1) on a connected computer. This example targets Linux amd64. Upload both files to one directory and run the following commands there.

```sh
mkdir -p remote-command && cd remote-command
tar -xzf ../remote-command-0.8.1-deploy.tar.gz --strip-components=1
sudo install -d -m 0700 -o 1000 -g 1000 ./data
cp -n deploy/production.env.example .env && chmod 600 .env
docker image load -i ../remote-command-0.8.1-gateway-linux-amd64.tar.gz
```

Fill in `.env` as in section 1. For a proxy on the host, uncomment `GATEWAY_BIND_IP=127.0.0.1`. **Set `image:` in `compose.yaml` to the exact name printed by the import command**, in the form `remote-command:VERSION`. The default GHCR tag will not select the imported image.

To build from source, skip the image import. Run `docker build -t remote-command:local .` in the checkout or bundle directory and set `image:` to `remote-command:local`. The build needs access to base images and npm dependencies.

Start the service after confirming the image name.

```sh
docker compose up -d --pull never --wait
```

Use the bundled `deploy/nginx/remote-command.conf`. Edit the domain and certificate paths, install it and check sign-in as in section 1. With Node.js 24–26 and a loopback port, run `node scripts/verify-deploy.mjs --require-loopback` for additional checks.

## 3. Upgrades & Rollbacks

Back up and verify the database as described in section 6. Record the running image version and save `compose.yaml` and `.env`. For registry images, check the target tag before pulling.

```sh
docker compose pull && docker compose up -d --wait
```

Check `/readyz`, sign in, then read a file and check a background task through ChatGPT. To roll back, restore the previous image and configuration. If you also need earlier data, restore the snapshot to a new path and keep the current database.

## 4. Packaging, Version Bumps & Releases

Use Node.js 24–26, npm and tar in the source checkout. Including an image also requires Docker. Enter the target version to update version references in manifests and both languages. Verify test results separately.

```sh
printf 'Version: '
read -r version && npm run version:bump -- "$version" && npm run version:bump -- --check
```

To reuse a built image, append `--prebuilt-image` and the image name to the packaging command.

```sh
version=$(node -p 'require("./package.json").version')
npm run package:release -- --with-image &&
  (cd releases && shasum -a 256 -c "remote-command-$version-SHA256SUMS")
```

When a new version reaches `main` without a matching tag, **CI & Release** verifies and publishes it. Stable builds update the version tag and `:latest`. Prereleases update only the version tag. You can also run the workflow manually to test packaging or retry publication.

On `dev`, run the workflow with `publish_beta=true` to publish `ghcr.io/91270/remote.command:beta` and its prerelease tag. Test computers get the matching Agent through the installer or `remote-command upgrade`.

Gateways supporting plugin export show a download link under the ChatGPT connection instructions. `/install/plugin-package.zip` uses `PUBLIC_ORIGIN` to create a standalone Agent Plugins 1.0 package for OpenAI Developer Portal submission. This endpoint is absent in v0.8.1. Regular OAuth connections need no plugin download.

## 5. Agent Installation & Background Service

To stay online after closing the terminal, select the background service option under Add Device. Alternatively, run the command for your operating system on the target computer. Stop any foreground instance with Ctrl+C first.

```sh
# macOS / Linux
curl -fsSL https://mcp.example.com/install.sh | bash -s -- --install-service
```

```powershell
irm 'https://mcp.example.com/install.ps1?service=1' | iex
```

If you have already paired the device and `remote-command` is on PATH, run `remote-command remote --install-service` to switch to a background service. The service runs as the current user. Reconnection after reboot depends on the user session.

| Platform | Service Backend | Requirement |
| --- | --- | --- |
| **macOS** | `LaunchAgent` | Active user login session |
| **Linux** | `systemd` user unit | Working `systemd --user` session |
| **Windows** | Task Scheduler (user logon trigger) | PowerShell and user task permissions |

`remote-command status` shows pairing and service state. Use `remote-command service` followed by `install`, `render`, `status`, `start`, `stop` or `remove` and the config path. See [troubleshooting](../README.en.md#troubleshooting) for full launcher paths.

Retry an interrupted installation with the same command to keep your pairing. Check for updates with `remote-command upgrade --check` and install with `remote-command upgrade`. Failed startup or service checks trigger a rollback.

<details>
<summary>Install a background service from a client archive</summary>

On macOS or Linux with Node.js 24–26 and npm, run these commands from the download directory.

```sh
rcm_client="$HOME/.remote-command/client"
mkdir -p "$rcm_client"
tar -xzf ./remote-command-0.8.1.tgz -C "$rcm_client" --strip-components=1
(cd "$rcm_client" && npm ci --omit=dev --ignore-scripts)
node "$rcm_client/dist/remote-cli.js" remote --install-service
```

On Windows, extract with `tar.exe` to a permanent directory. From the folder containing `package.json` run `npm ci --omit=dev --ignore-scripts`, then `node dist\remote-cli.js remote --install-service`.

</details>

### Local logs

The foreground display masks sensitive fields. By default, the background service and `--log-file` record operational details such as time, tool name and status. Enable previews with `--log-task-previews` or `"logTaskPreviews": true`. Turn them off with `--no-log-task-previews` or `false`.

Logs use `<stateDir>/logs/YYYYMMDD-HHmm.log` under `~/.remote-command/device/logs/` by default. The Agent keeps up to five 10 MiB files with permissions `0600`. Stop the Agent before deleting old logs.

## 6. Online Backup & Restore Drills

Snapshots contain accounts, device pairings, audit logs and any call content still retained. Prepare an administrator-only `/private/backups` directory. Keep protected off-site copies of the snapshot, `.env`, `data/.owner_key`, Compose and Nginx configuration.

### Back up a running gateway

Run from the deployment directory. The dated backup appears only after verification and cannot overwrite an existing file with the same name.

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

Restoring preserves accounts, completed calls and audit logs. It clears sessions, AI client authorizations and unused invites, disables paired devices and marks active tasks interrupted.

1. Replace `YYYY-MM-DD` with the backup date and restore to an unused database path.

```sh
# 1. Import snapshot into a new file inside /data
docker compose run --rm --no-deps -T -e STATE_DB=/data/gateway-recovered.sqlite gateway \
  node dist/admin.js restore < /private/backups/rcm-YYYY-MM-DD.sqlite
```

2. During maintenance, add `STATE_DB: /data/gateway-recovered.sqlite` under `gateway.environment` in `compose.yaml` and restart.

```sh
docker compose up -d --wait gateway
```

3. Confirm the old Agent processes have stopped. Sign back in at `/manage`, pair devices again and reauthorize AI clients.

## 7. Routine Operations Checklist

| Check | Target State | Where to Inspect |
| --- | --- | --- |
| **Service Health** | `/healthz` and `/readyz` return HTTP `200` | Admin **Overview** / `GET /manage/api/admin/health` |
| **Devices & Versions** | Paired devices report online without errors | Admin **Fleet Monitor** |
| **HTTPS & OAuth** | Valid TLS cert; OAuth metadata resolves cleanly | `/.well-known/oauth-protected-resource/mcp` |
| **Logs & Disk** | No upstream OIDC or quota failures; free disk space | `docker compose logs --tail 100 gateway` |
| **Local Agent Check** | No workspace or connectivity errors | Device **Settings → Advanced** / `remote-command remote --report` |

### Retention & Rate-Limit Defaults

| Setting | Default | Environment variable |
| --- | --- | --- |
| Call arguments | Cleared immediately when a task ends (completion, cancellation, recovery) | None (fixed) |
| Result bodies | Purged periodically after 30 minutes; 0 disables automatic purging | `RCM_RESULT_TTL_MINUTES` |
| Call summaries | 7 days | `RCM_TASK_RETENTION_DAYS` |
| Audit log | 90 days | `RCM_AUDIT_RETENTION_DAYS` |
| Usage trends | 210 days (monthly totals retained) | None |
| Dynamically registered clients | 30 days | `RCM_DCR_CLIENT_TTL_DAYS` |
| Session device selection | 24 hours | `RCM_MCP_SESSION_TTL_MINUTES` |
| Device long poll | 25 seconds | `RCM_LONG_POLL_MS` |
| Synchronous wait | 15 seconds | `RCM_SYNC_WAIT_MS` |
| Renewable task lease | 6 minutes | `RCM_TASK_LEASE_MS` |
| Running / queued per account | 8 / 128 | `RCM_MAX_USER_ACTIVE` / `RCM_MAX_USER_WAITING` |
| MCP per account | 600/min | `RCM_MCP_RATE_LIMIT_PER_MIN` |
| Console per account | 180/min | `RCM_DASHBOARD_RATE_LIMIT_PER_MIN` |
| Debug logging | Off (startup, shutdown, and errors only) | `RCM_DEBUG` |

Use the time unit in each variable name. Setting `RCM_RESULT_TTL_MINUTES` to `0` only disables automatic periodic purging of result bodies (kept until the 7-day call summary expires), while original arguments are always cleared immediately upon task completion, cancellation, or recovery. Session device selection is a development feature and the Compose template does not forward its variable. Use `MCP_ICON_URL` for a custom icon and `INSTALL_TGZ_URL` to redirect package downloads to external storage.

### Accounts and quotas

Free defaults to 10,000 billable device calls per month, resetting at midnight UTC on the first. Users get a warning at 80%. New calls pause at 100%. Redeem a Pro code under Plan & Quota for unlimited calls. `RCM_MONTHLY_SOFT_QUOTA` only sends warnings.

| Call type / terminal status | Counts toward monthly quota | Notes |
| --- | --- | --- |
| Device call succeeded (`succeeded`) | Yes (1 call) | Device tool call or resource read completed; billed to UTC completion month |
| Device call failed (`failed`) | Yes (1 call) | Executed on device and returned failure; billed to UTC completion month |
| Recovered after interruption (`succeeded` / `failed`) | Yes (1 call) | Billed once on recovery confirmation to UTC recovery month; duplicate reports are ignored |
| Denied (`denied`) | No | Rejected by approval or approval expired |
| Cancelled (`cancelled`) | No | Cancelled before dispatch or mid-flight |
| Timed out (`timed_out`) | No | Expired in queue before reaching the device |
| Unrecovered interruption (`interrupted`) | No | Disconnected, restarted, or lease expired without confirmed recovery |
| Control tools | No | Gateway control operations such as device listing/selection, result polling, cancellation, and disconnect |

Administrators manage accounts and sessions, issue or invalidate invitation and redemption codes, and disable devices. System Settings controls registration, the default Free quota and result retention.

<details>
<summary>Server commands and their scope</summary>

Run the following command in the deployment directory to list devices. Replace `devices` with one of the other subcommands when needed.

```sh
docker compose exec gateway node dist/admin.js devices
```

| Subcommand | Effect |
| --- | --- |
| `devices` / `audit` | List devices or recent audit events |
| `invite-user 5` | Create a five-use registration code |
| `pair laptop read,write,exec` | Issue a single-use pairing token with read, write and command permissions |
| `revoke DEVICE_ID` | Disable one device after replacing the ID |
| `oauth-revoke` | **Revoke OAuth access across all accounts** |

</details>

Before release, use the [verification checklist](verification.en.md) to test sign-in, approvals and recovery.
