[中文](verification.md) · [English](verification.en.md)

# Verification Records

This document summarizes automated test coverage, reproducible verification commands, and release-level checks. Earlier detailed probes for `0.2.x`–`0.4.1` are preserved in the Chinese [verification log](verification.md).

---

## Reproducing Tests

From a clean checkout:

```sh
npm ci --include=dev --ignore-scripts
npm test
```

Include real TLS and interactive TTY approval checks on macOS/Linux (requires OpenSSL and Python 3):

```sh
RCM_TEST_TLS=1 RCM_TEST_TTY=1 npm test
```

Validate Docker Compose deployment locally (when host port `8787` is free):

```sh
docker build -t remote-command:compose-test .
docker compose -p rcm-verify config -q
docker compose -p rcm-verify up -d --pull never --wait --wait-timeout 45
docker compose -p rcm-verify port gateway 8787
curl --fail http://127.0.0.1:8787/readyz
docker compose -p rcm-verify down
```

### How GitHub Actions selects tests

- A push to `dev` skips its fast regression run when there is a release PR check for the same commit. The push still runs the fast suite if no matching check exists or the GitHub API is unavailable.
- PRs targeting `dev` select installation and deployment checks based on the changed files. Changes anywhere under `deploy/` trigger Compose verification. PRs targeting `main` run the full E2E suite on Linux. macOS and Windows cover installation, upgrades, services, pairing, native tools, approvals, and workspace paths. macOS also covers HTTPS and interactive terminal confirmation.
- Run **CI & Release** manually to exercise the full E2E suite on all three platforms. An automatic release from `main` or a manual retry with verification reuse enabled requires the same checked-out source tree and successful Linux, macOS, Windows, and Compose checks. If the workflow cannot verify those conditions, it runs the tests again.

---

## Remote.Command 0.8.0

| Check | Result |
| --- | --- |
| **Release bundle & deploy self-check (#34)** | `scripts/package-release.mjs` and `scripts/verify-deploy.mjs` verified by automated tests; `compose.yaml` default `0.0.0.0:8787` binding (optional `GATEWAY_BIND_IP=127.0.0.1`) and `ADMIN_GOOGLE_EMAILS` / `GATEWAY_DATA_DIR` wiring verified. |
| **Multi-tenant hardening (#42)** | SQLite WAL pragmas, hot query indexes, lightweight `recentTaskSummaries` (skipping large payloads), and instant wakeups during `awaiting_approval` verified across `store`, `sync-hub`, and `e2e` suites. |
| **Edit-safe console & remote approvals (#37 / #33)** | Modular dashboard UI, poll-safe form editing, live task detail sync, 3-tier remote approval modes (`full`/`smart`/`ask`), 1-click `/manage?approve=<taskId>` links, and headless Chrome CDP tests all pass. |
| **Disconnect result recovery & outcome (#38)** | `<stateDir>/pending-results` persistence, reconnect replay deduplication, and `describeTaskOutcome` (executed / not executed / uncertain reasons) verified across `store`, `dashboard`, and `e2e` suites. |
| **Persistent log redaction boundary (#39)** | Persistent file logs and background service mode omit task arguments and outputs by default; `--log-task-previews` / `--no-log-task-previews` and `logTaskPreviews` verified by `agent-ui`, `service`, and `e2e` suites. |
| **Install retry & upgrade rollback (#35)** | Staged installation, `.install-complete`, fixed launchers (`~/.remote-command/bin/remote-command` and `remote-command.cmd`), `remote-command status`, and automatic rollback verified in `install-recovery` and `agent-upgrade` tests. |
| **Exact device tracking & first-call guide (#36)** | Pre-assigned `deviceId`, Device A/B isolation, skippable live onboarding verification card, and browser-reload persistence verified by `store`, `dashboard`, and headless Chrome CDP tests. |
| **`dev` / Release CI & bundle E2E (#40)** | `.github/workflows/ci.yml` runs fast regression checks on `dev`, path-triggered `RCM_TEST_TLS=1 RCM_TEST_TTY=1` and 3-OS installer checks (Ubuntu / macOS / Windows), plus `scripts/verify-release-bundle.mjs` inside `compose` to extract `.tgz`, pair a packaged Agent over TLS, authorize via OAuth DCR/PKCE, and complete a read-only `read_file` call. |
| **Terminal self-check & system health panel (#17)** | Structured `[PASS]` / `[WARN]` / `[FAIL]` `remote --report` checks and sanitized ZIP export, `SyncHub` / `RateLimiter` / `Store` runtime stats, event-loop delay telemetry, `GET /manage/api/admin/health` (`403` for non-admins), dashboard health pill, offline troubleshoot hints, and admin health card verified across `service`, `sync-hub`, `rate-limit`, `store`, `dashboard`, and headless Chrome CDP suites. |
| **macOS regression suite** | On macOS (Node.js 24+) with `RCM_TEST_TLS=1 RCM_TEST_TTY=1`, all 95 tests across the test suites excluding `dc-core.test.mjs` (which depends on system `rg`) passed with 0 failures and 0 skipped. |
| **Pending live checks** | Real ChatGPT Web account setup, public production domain TLS, and full native Windows end-to-end validation are tracked separately per target environment. |

### Independent Real ChatGPT Login & Read-Only Call Acceptance Record

> **Note**: The automated `CI & Release` pipeline validates protocol and packaged release artifacts using mock OIDC and standard MCP HTTP clients in isolated environments. The table below is reserved for recording **independent live acceptance tests with a real public HTTPS domain and a real ChatGPT Web account** prior to merging `dev` into `main` for release.

| Acceptance Item | Scope & Criteria | Status | Date / Operator | Evidence / Notes |
| --- | --- | --- | --- | --- |
| Public HTTPS Gateway TLS | Production domain serves valid CA-signed TLS; `/readyz` and `/.well-known/oauth-*` return HTTP 200 | Pending live check | — | Re-run `scripts/verify-deploy.mjs` after deploying to public domain |
| Real ChatGPT OAuth DCR Sign-In | Add Remote MCP URL in ChatGPT settings and complete DCR + Google OAuth callback | Pending live check | — | Confirm active client session appears under Console Settings → Authorized OAuth Clients |
| Isolated New Device B Pairing & Online (#36) | Add Device B while Device A is already online; verify wizard & onboarding card track only B accurately across page reloads | Pending live check | — | Confirm no premature completion while A reconnects/calls |
| First ChatGPT Read-Only Call & Approval (#33 / #36) | ChatGPT executes `list_devices` and `read_file` read-only against workspace while write/exec stay gated | Pending live check | — | Confirm onboarding Step 3 transitions to Succeeded with tool name recorded |
