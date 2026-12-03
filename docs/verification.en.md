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

---

## Remote.Command 0.6.0

| Check | Result |
| --- | --- |
| **Release bundle & deploy self-check (#34)** | `scripts/package-release.mjs` and `scripts/verify-deploy.mjs` verified by automated tests; `compose.yaml` default `0.0.0.0:8787` binding (optional `GATEWAY_BIND_IP=127.0.0.1`) and `ADMIN_GOOGLE_EMAILS` / `GATEWAY_DATA_DIR` wiring verified. |
| **Disconnect result recovery & outcome (#38)** | `<stateDir>/pending-results` persistence, reconnect replay deduplication, and `describeTaskOutcome` (executed / not executed / uncertain reasons) verified across `store`, `dashboard`, and `e2e` suites. |
| **Persistent log redaction boundary (#39)** | Persistent file logs and background service mode omit task arguments and outputs by default; `--log-task-previews` / `--no-log-task-previews` and `logTaskPreviews` verified by `agent-ui`, `service`, and `e2e` suites. |
| **Multi-tenancy, long polling & isolation** | Google OIDC login, `invite_only` / `open` / `closed` registration, Free/Pro quotas & redeem codes, 25s HTTP Long Polling, and non-root Agent Docker isolation template merged on `dev` with passing test suites. |
| **macOS regression suite** | 18 test suites (79 cases) in `test/*.test.mjs` pass on macOS (Node.js 24+); `dc-core.test.mjs` requires `rg` in `PATH`. |
| **External environments pending** | Live ChatGPT Web installation, production public-domain TLS, and full Windows bare-metal end-to-end verification remain environment-specific checks. |
