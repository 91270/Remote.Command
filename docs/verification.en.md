[中文](verification.md) · [English](verification.en.md)

# Verification Records

This document summarizes automated test coverage, reproducible verification commands, CI workflow behavior, and live release checklists for **Remote.Command**. Earlier detailed notes for `0.2.x`–`0.4.1` are archived in the Chinese [verification log](verification.md).

---

## Reproducing Tests

Run the standard automated test suite from a clean checkout:

```sh
npm ci --include=dev --ignore-scripts
npm test
```

Include real TLS and interactive TTY checks on macOS / Linux (requires OpenSSL and Python 3):

```sh
RCM_TEST_TLS=1 RCM_TEST_TTY=1 npm test
```

Validate Docker Compose deployment locally when host port `8787` is free:

```sh
docker build -t remote-command:compose-test .
docker compose -p rcm-verify config -q
docker compose -p rcm-verify up -d --pull never --wait --wait-timeout 45
docker compose -p rcm-verify port gateway 8787
curl --fail http://127.0.0.1:8787/readyz
docker compose -p rcm-verify down
```

### How GitHub Actions Selects Checks

- Pushes to `dev` skip duplicate fast-regression runs when a release PR check already verified the same commit; otherwise the fast suite runs normally.
- PRs to `dev` trigger targeted installer and deployment checks based on changed files (`deploy/` changes trigger Compose checks). PRs to `main` run the full E2E suite on Linux plus installation, upgrade, service, pairing, native tool, approval, and workspace checks on macOS and Windows.
- Automatic releases on `main` or manual retries with verification reuse enabled verify an identical checked-out tree and passing Linux, macOS, Windows, and Compose results, falling back to full test execution if unverified.

---

## Remote.Command 0.8.1

### Automated Verification

| Area | Scope & Outcome |
| --- | --- |
| **Workspace & 3-Mode Approvals** | Default workspace scoping, symlink realpath checks, hard blocks on Agent state/config paths, live `full` / `smart` / `ask` mode switching, and blocking remembered rules outside workspace all verified. |
| **Console UI & Responsive Layout** | Verified in headless Chrome (`1280×900` and `390×844`): floating toasts without layout shift, smart collapse for client guide and templates, streamlined device rows with management actions in drawer footer, aligned button/input heights, 3×2 Admin health grid, OAuth deny flow, pre-paint theme sync, and localized audit labels. |
| **Recovery & Multi-Account Isolation** | `<stateDir>/pending-results` replay deduplication, uncertain task reporting, 30-minute payload purge, Free/Pro metering, and per-user data/rate-limit isolation verified across unit and E2E suites. |
| **Install, Upgrade & Diagnostics** | Staged 3-OS installers, fixed `remote-command status` launcher, atomic `remote-command upgrade` with rollback, `remote --report` diagnostics, and redacted rotating logs verified. |
| **Full macOS Regression Run** | With `RCM_TEST_TLS=1 RCM_TEST_TTY=1`, all 95 unit/browser tests and all 13 isolated E2E tests passed with 0 failures and 0 skips, and `scripts/bump-version.mjs --check` confirmed all 11 versioned files match `0.8.0`. |

### Live Production Acceptance Checklist

> Automated CI uses mock OIDC and standard MCP HTTP clients in isolated environments. Track real public-domain and ChatGPT Web validation below prior to production sign-off:

| Acceptance Item | Criteria | Status | Notes |
| --- | --- | --- | --- |
| **Public HTTPS & TLS** | Valid CA-signed certificate; `/readyz` and `/.well-known/oauth-*` return HTTP `200` | Pending live check | Re-run `scripts/verify-deploy.mjs` on target server |
| **ChatGPT OAuth Flow** | Connect `/mcp` URL in ChatGPT, verify DCR + OAuth approve and deny redirects | Pending live check | Confirm active client appears under Account Settings |
| **Isolated New Device Onboarding** | Pair Device B while Device A is online; track B independently across reloads | Pending live check | Verify no status bleed from Device A |
| **Read & Remote Approval Calls** | Verify read-only `list_devices` / `read_file` and one-click approval under `/manage` | Pending live check | Confirm onboarding Step 3 records tool completion |
