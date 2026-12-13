[中文](verification.md) · [English](verification.en.md)

# How to verify a release

Automated tests use a mock sign-in service and an MCP client. To confirm that users can reach their computers through ChatGPT, also test the deployed site with a real account.

## Run the tests locally

Use Node.js 24–26 and npm in the repository root.

```sh
npm ci --include=dev --ignore-scripts
npm test
```

On macOS or Linux, install OpenSSL and Python 3 to include real TLS connections and interactive terminal tests.

```sh
RCM_TEST_TLS=1 RCM_TEST_TTY=1 npm test
```

<details>
<summary>Check a locally built Docker image on Linux</summary>

Run this from the repository root with host port 8787 free. The commands create a separate configuration and data directory under a temporary path. The sample values let you test startup only. They cannot sign you in to Google.

```sh
(
  set -eu
  docker build -t remote-command:compose-test .
  test_dir=$(mktemp -d)
  echo "$test_dir"
  sed 's|^    image: .*|    image: remote-command:compose-test|' compose.yaml > "$test_dir/compose.yaml"
  cd "$test_dir"
  sudo install -d -m 0700 -o 1000 -g 1000 ./data
  export GATEWAY_DATA_DIR="$test_dir/data" GATEWAY_BIND_IP=127.0.0.1 GATEWAY_PORT=8787
  export PUBLIC_ORIGIN=https://mcp.example.com
  export GOOGLE_CLIENT_ID=example-only GOOGLE_CLIENT_SECRET=example-only
  export COMPOSE_PROJECT_NAME="rcm-verify-$$"
  docker compose -f compose.yaml config -q
  trap 'docker compose -f compose.yaml down' EXIT
  docker compose -f compose.yaml up -d --pull never --wait --wait-timeout 45
  docker compose -f compose.yaml port gateway 8787
  curl -fsS http://127.0.0.1:8787/readyz
)
```

Expect `127.0.0.1:8787` and `{"ok":true}`. The test stops the container on exit and keeps its data in the temporary directory printed at the start.

</details>

### What GitHub Actions runs

- A push to `dev` skips the fast suite if a release PR already has a check for that commit. The suite runs when there is no record or the lookup fails.
- PRs targeting `dev` select checks by changed file. Changes under `deploy/` trigger Compose checks.
- PRs targeting `main` run the full end-to-end suite on Linux. macOS and Windows cover installation, upgrades, services, pairing, tools, approvals and workspace checks.
- Releases can reuse passing Linux, macOS, Windows and Compose checks only for an identical source tree. Otherwise the tests run again.

## Earlier results

<details>
<summary>Records for 0.2.x through 0.4.1</summary>

On 2026-11-18, 0.2.0 verified 25 Desktop Commander 0.3.3 tools and two UI resources on macOS (Node.js 26.11.0) and Debian bookworm (Node.js 24.22.3). Tests included browser pairing, disconnect recovery and TLS with Compose. See the [pairing data](client-probe-results.json) and [bridge data](client-bridge-probe-results.json).

## Remote.Command 0.3.0

The standalone package was about 895 KiB. Checks covered OAuth, HTTPS, tool calls and subprocess restart. Chrome tests covered the console and call preview on desktop and at 390 pixels wide.

## Remote.Command 0.4.0

Checks covered the npm package, deployment bundle, offline Linux amd64 image and SHA-256 list. The SQLite restore drill preserved the original database, accounts and audit records without replaying interrupted tasks.

## Remote.Command 0.4.1

On loopback, median `read_file` latency fell from 1,609 ms to 810 ms and p95 from 1,816 ms to 1,010 ms. The console supported disabling multiple devices at once.

</details>

### macOS regression results for 0.8.0

With TLS and terminal tests enabled, all 95 unit and browser tests and 13 end-to-end cases passed with no skips. The version check covered 11 files at the time.

- Chrome checks at 1280 × 900 and 390 × 844 covered onboarding, approvals, code redemption, themes and the admin console. Denying consent returned the browser to the AI client.
- Tests covered all three approval modes, symlink and private folder checks and individual approvals outside the workspace and trusted folders.
- Reconnecting delivered saved results without duplicates. Checks also covered retention, account isolation, metering and rate limits.
- Installer tests on all three platforms covered retries, rollback, status and diagnostics. Default logs omitted call arguments and output.

## Remote.Command 0.8.1

### Before signing off

The following checks are pending. Record the deployed version, commit and test date with the corresponding automated test results.

- [ ] Check the public certificate, a successful `/readyz` response and the site's `/mcp` URL in OAuth discovery.
- [ ] Sign in as both an administrator and an invited user. Check each account's device list.
- [ ] Connect ChatGPT to `/mcp`. Deny consent once, then reconnect and authorize. Check the authorization in Account Settings.
- [ ] Pair a second computer while the first stays online. Reload and check that the devices keep separate states and tasks.
- [ ] Find the test computer with `list_devices`. Choose Ask Every Time and use `read_file` on a test file. Confirm that content appears only after approval.
- [ ] Query a background call with `get_tool_result` and compare the result with the call log.
- [ ] Follow the [backup and restore steps](production.en.md#6-online-backup--restore-drills) in a separate environment. Confirm you can sign in and pair again.
