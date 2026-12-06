[中文](development.md) · [English](development.en.md)

# Remote.Command Local Development Guide

This guide walks developers through setting up a complete local **Gateway + Google Sign-In + Local Agent + ChatGPT Remote MCP** testing environment.

> [!NOTE]
> Keep local test databases and secrets inside the git-ignored `state/` directory. Never commit `GOOGLE_CLIENT_SECRET`, tunnel tokens, or local SQLite files.

---

## 1. Prerequisites

Confirm Node.js 24–26, npm, and Git are installed, then install dev dependencies and build:

```bash
npm ci --include=dev --ignore-scripts
npm run build
```

Run the automated test suite:

```bash
# Standard unit, browser, and E2E suite
npm test

# Include real TLS and interactive TTY tests on macOS / Linux (requires OpenSSL & Python 3)
RCM_TEST_TLS=1 RCM_TEST_TTY=1 npm test
```

---

## 2. Local Access Options (HTTPS Tunnel Recommended)

The Gateway rejects non-`https://` public origins by default (see [protocol.ts](../src/protocol.ts)), and Google Web OAuth clients generally require a domain name rather than a raw IP address. Using **Cloudflare Tunnel** with one test subdomain (for example `https://dev-mcp.example.com`) routes `/manage`, Google callbacks, ChatGPT `/mcp`, and Agent sync traffic cleanly over HTTPS.

<details>
<summary>Alternative: Local loopback-only debugging (http://127.0.0.1:8787 without ChatGPT)</summary>

Set `ALLOW_INSECURE_LOOPBACK=1` and `PUBLIC_ORIGIN="http://127.0.0.1:8787"` (always browse `127.0.0.1`, never `localhost`, so OIDC state cookies match), and add `"allowInsecureLoopback": true` to your local Agent config.

</details>

---

## 3. Step-by-Step Setup

### Step 1: Install `cloudflared` & Create a Tunnel

1. Use the bundled cross-platform helper ([dev-local.mjs](../scripts/dev-local.mjs), wrapped by [dev-local.sh](../scripts/dev-local.sh) and [dev-local.ps1](../scripts/dev-local.ps1)) to download `cloudflared` into `~/.local/bin`:
   - macOS / Linux: `./scripts/dev-local.sh install-tunnel`
   - Windows PowerShell: `.\scripts\dev-local.ps1 install-tunnel`
2. Open [Cloudflare Zero Trust Dashboard](https://one.dash.cloudflare.com/) → **Networks → Tunnels → Create a tunnel** (`Cloudflared`), and copy the Tunnel Token.
3. Under **Public Hostname**, add one route mapping your test subdomain (such as `dev-mcp.example.com`, empty **Path**) to `HTTP` → `127.0.0.1:8787`.

### Step 2: Configure Google Cloud OAuth Client

1. Open [Google Auth Platform](https://console.cloud.google.com/auth) in Google Cloud Console.
2. Complete app info and set **Audience** to External in **Testing** mode.
3. Under **Audience → Test users**, add the Gmail addresses used for development testing.
4. Under **Clients → Create client (Web application)**, add the exact Authorized redirect URI (no trailing slash):
   ```text
   https://dev-mcp.example.com/auth/google/callback
   ```
5. Copy the resulting `Client ID` and `Client Secret`.

### Step 3: Configure Local Env & Launch

1. Copy [local-test.env.example](../local-test.env.example) into `state/local-test.env`:
   - macOS / Linux:
     ```bash
     install -d -m 0700 state
     cp local-test.env.example state/local-test.env
     chmod 600 state/local-test.env
     ```
   - Windows PowerShell:
     ```powershell
     New-Item -ItemType Directory -Force state | Out-Null
     Copy-Item local-test.env.example state\local-test.env
     ```
2. Edit `state/local-test.env` with `PUBLIC_ORIGIN`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `ADMIN_GOOGLE_EMAILS`, and `CLOUDFLARED_TUNNEL_TOKEN` (uncomment `NODE_USE_ENV_PROXY="1"` and `HTTPS_PROXY` if reaching Google requires a local proxy).
3. Start both tunnel and Gateway together (press `Ctrl+C` to stop):
   - macOS / Linux: `./scripts/dev-local.sh`
   - Windows PowerShell: `.\scripts\dev-local.ps1`

> [!NOTE]
> The helper passes `TUNNEL_TOKEN` via environment variables rather than CLI flags and rebuilds `dist/` automatically when needed. Pass `tunnel` or `gateway` to start either service independently.

### Step 4: Verify End-to-End

1. **Gateway health**: Verify `https://dev-mcp.example.com/readyz` returns `200` and `/.well-known/oauth-protected-resource/mcp` reports the matching origin.
2. **Admin sign-in**: Open `https://dev-mcp.example.com/manage`, sign in with Google, and confirm the **Admin** navigation group appears.
3. **Registration policy (optional)**: Under **System Settings**, switch registration policy (`invite_only`, `open`, `closed`), create a registration invite under **Invites & Codes**, and verify a second test Gmail sees an isolated empty device list.
4. **Pair local Agent**: Launch against a dedicated test workspace (never `$HOME`, `/`, or the repo checkout):
   ```bash
   mkdir -p /tmp/rcm-test-workspace
   node dist/remote-cli.js remote \
     --config "$HOME/.remote-command/agent-local-test.json" \
     --gateway "https://dev-mcp.example.com" \
     --workspace "/tmp/rcm-test-workspace"
   ```
   Select the desired **Approval Mode** in the browser confirmation modal and click **"Authorize Device"**.
5. **Connect ChatGPT**: Add `https://dev-mcp.example.com/mcp` in ChatGPT with OAuth authentication, verify both **Approve** and **Deny** consent behaviors, and run `who_am_i`, `list_devices`, and an approval-gated tool call.

---

## 4. Troubleshooting

| Symptom | Likely Cause | Fix |
| --- | --- | --- |
| Google `403 access_denied` | App is in Testing mode and Gmail is not in Test users | Add the Gmail address under Console **Test users** |
| Google `400 redirect_uri_mismatch` | `PUBLIC_ORIGIN` differs from Console redirect URI | Match `https://<domain>/auth/google/callback` with no trailing `/` |
| Callback returns `502` | Gateway cannot reach `accounts.google.com` | Set `NODE_USE_ENV_PROXY="1"` and `HTTPS_PROXY` in `state/local-test.env` |
| OIDC state cookie mismatch | Mixing `localhost` and `127.0.0.1` in loopback mode | Always open `http://127.0.0.1:<port>` consistently |
| Startup aborts missing credentials | Env file not loaded or keys blank | Verify `state/local-test.env` values |
| Agent rejects workspace boundary | Workspace overlaps `$HOME`, `/`, or `stateDir` | Point `--workspace` to an isolated folder like `/tmp/rcm-test-workspace` |
