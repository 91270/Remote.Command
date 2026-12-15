[中文](development.md) · [English](development.en.md)

# Run Remote.Command locally

To check a code change, build the project and run `npm test`. To connect ChatGPT to your local gateway, you also need a test domain and Google sign-in. This guide uses Cloudflare Tunnel to forward requests to port `8787` on your computer.

For UI changes, see [UI development and acceptance checks](ui.en.md) for component locations and responsive testing steps.

## Build and test

Install Git, Node.js 24–26 and npm. Run these commands from the repository root.

```bash
npm ci --include=dev --ignore-scripts
npm run build
npm test
```

Run the [extended checks](verification.en.md) when you need real TLS or interactive terminal coverage.

<details>
<summary>Debug on this computer without ChatGPT</summary>

Set `ALLOW_INSECURE_LOOPBACK=1` and `PUBLIC_ORIGIN="http://127.0.0.1:8787"` on the gateway. Add `"allowInsecureLoopback": true` to the Agent config. Google sign-in still needs a matching redirect URI. Use `127.0.0.1` consistently so the browser sends the same login cookies.

Pass `gateway` to the startup script below to run just the gateway.

</details>

## Connect ChatGPT through a test domain

### 1. Route your domain to the local gateway

The [startup helper](../scripts/dev-local.mjs) can install `cloudflared` in `~/.local/bin`. Choose one command.

- macOS / Linux uses `./scripts/dev-local.sh install-tunnel`
- Windows PowerShell uses `.\scripts\dev-local.ps1 install-tunnel`

Create a Cloudflared tunnel in [Cloudflare Zero Trust](https://one.dash.cloudflare.com/) and save the tunnel token. Point `dev-mcp.example.com` at `http://127.0.0.1:8787`. Leave the path empty so the console, sign-in callbacks and device requests all reach the gateway.

### 2. Set up test accounts

Enter an app name and support address in [Google Auth Platform](https://console.cloud.google.com/auth). Choose an external audience, keep the app in testing and add the Google accounts you plan to use.

Create a Web application OAuth client and save the client ID and secret. Use your test domain in this redirect URI with no trailing slash.

```text
https://dev-mcp.example.com/auth/google/callback
```

### 3. Save local settings and start

Copy the [environment template](../local-test.env.example) on first use. If `state/local-test.env` exists, edit it in place. Keep the database and secrets in `state/` and out of Git.

**macOS / Linux**

```bash
install -d -m 0700 state
cp -n local-test.env.example state/local-test.env
chmod 600 state/local-test.env
```

**Windows PowerShell**

```powershell
New-Item -ItemType Directory -Force state | Out-Null
if (-not (Test-Path state\local-test.env)) { Copy-Item local-test.env.example state\local-test.env }
```

Fill in these settings in `state/local-test.env`.

| Variable | Value |
| --- | --- |
| `PUBLIC_ORIGIN` | Test origin, for example `https://dev-mcp.example.com` |
| `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` | Client credentials from the previous step |
| `ADMIN_GOOGLE_EMAILS` | Email for the first administrator |
| `CLOUDFLARED_TUNNEL_TOKEN` | Token from tunnel creation |

Run [`./scripts/dev-local.sh`](../scripts/dev-local.sh) on macOS / Linux or [`.\scripts\dev-local.ps1`](../scripts/dev-local.ps1) in Windows PowerShell. Ctrl+C stops both processes. Pass `gateway` or `tunnel` to run just one.

The helper passes the tunnel token through the environment. It builds automatically if `dist/gateway.js` is missing. After editing source files, run `npm run build` before restarting.

### 4. Check the connection

1. Open `https://dev-mcp.example.com/readyz` and expect `{"ok":true}`. Check that `resource` at `/.well-known/oauth-protected-resource/mcp` points to this site's `/mcp`.
2. Sign in at `/manage` and check for the Admin section. To test account isolation, issue an invitation under Invites & Codes. Register a second test account and confirm that it cannot see the first account's devices.
3. Open another terminal. Use a separate workspace and configuration. Avoid the home directory, filesystem root and repository itself.

**macOS / Linux**

```bash
mkdir -p /tmp/rcm-test-workspace
node dist/remote-cli.js remote \
  --config "$HOME/.remote-command/agent-local-test.json" \
  --gateway "https://dev-mcp.example.com" \
  --workspace "/tmp/rcm-test-workspace"
```

**Windows PowerShell**

```powershell
$workspace = Join-Path $env:TEMP 'rcm-test-workspace'
New-Item -ItemType Directory -Force $workspace | Out-Null
node dist/remote-cli.js remote --config "$HOME\.remote-command\agent-local-test.json" --gateway "https://dev-mcp.example.com" --workspace "$workspace"
```

4. Select Ask Every Time and authorize the device. Add `https://dev-mcp.example.com/mcp` in ChatGPT using OAuth. Deny once to check the redirect, then reconnect and authorize.
5. Ask ChatGPT to run `who_am_i` and `list_devices` to check the account and device, then list the test folder. Confirm that the console requests approval and the result appears after approval.

## Troubleshooting

| Symptom | Likely Cause | Fix |
| --- | --- | --- |
| Google `403 access_denied` | App is in Testing mode and Gmail is not in Test users | Add the Gmail address under Console **Test users** |
| Google `400 redirect_uri_mismatch` | `PUBLIC_ORIGIN` differs from Console redirect URI | Match `https://<domain>/auth/google/callback` with no trailing `/` |
| Callback returns `502` | Gateway cannot reach `accounts.google.com` | Set `NODE_USE_ENV_PROXY="1"` and `HTTPS_PROXY` in `state/local-test.env` |
| OIDC state cookie mismatch | Mixing `localhost` and `127.0.0.1` in loopback mode | Always open `http://127.0.0.1:<port>` consistently |
| Startup aborts missing credentials | Env file not loaded or keys blank | Verify `state/local-test.env` values |
| Agent rejects workspace boundary | Workspace overlaps `$HOME`, `/`, or `stateDir` | Point `--workspace` to an isolated folder like `/tmp/rcm-test-workspace` |
