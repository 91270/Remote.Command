[中文](architecture.md) · [English](architecture.en.md)

# System Architecture & Core Reuse

This document describes the architecture, task synchronization, recovery semantics, and Desktop Commander core reuse in **Remote.Command**. Historical notes on the upstream 0.3.3/0.3.4 hosted service are kept in [Official Architecture](official-architecture.md) and [Client Analysis](client-analysis.md) (in Chinese).

---

## Overview

```mermaid
flowchart LR
    User["ChatGPT / Codex / MCP Client"] -->|OAuth S256 & Streamable HTTP| Nginx["Host Nginx (Domain / TLS)"]
    Owner["Web Dashboard (/manage)"] -->|Google OIDC & Device Mgmt| Nginx
    Agent["Device Agent"] -->|Outbound HTTPS Long Polling (/device/sync)| Nginx
    Nginx -->|Reverse Proxy :8787| Gateway["Gateway Container"]
    Gateway --> Storage["SQLite (Users / Devices / Tasks / Quotas / Audit)"]
    Agent -->|stdio| Core["Desktop Commander 0.3.3 Core"]
    Operator["Local Terminal Approval (Optional)"] --> Agent
```

---

## Core Reuse Baseline

- **Upstream baseline**: [@wonderwhy-er/desktop-commander@0.3.3](https://www.npmjs.com/package/@wonderwhy-er/desktop-commander/v/0.3.3) (Git commit `bce370e9395f5bc74eda34913e5ae1dee48df8f8`).
- **Adapter layer**: `src/dc-core.ts` boots the MIT local core and swaps out upstream telemetry, rollouts, feedback submission, and welcome pages for local adapters; tool config and history are stored inside each device's private state directory.
- **Exposed surface**: 25 Desktop Commander tools and 2 MCP App resources, preserving text, image payloads, `structuredContent`, and `_meta`.
- **License & manifest**: [MIT License](../vendor/desktop-commander-full/LICENSE) · [Local Changes](../vendor/desktop-commander-full/NOTICE.md) · [File Manifest](../vendor/desktop-commander-full/manifest.json) · [Regeneration Script](../scripts/prepare-dc-core.mjs)

---

## Component Responsibilities

| Component | Implementation Details |
| --- | --- |
| **MCP Gateway** | Serves Streamable HTTP (`/mcp`), OAuth 2.0 S256 with Dynamic Client Registration (`/oauth/register`), device routing, task queue, and result queries. The Docker image packages only Gateway runtime dependencies, tool schemas, and the web dashboard. |
| **Multi-Tenancy & Accounts** | `/manage` authenticates via Google OIDC and isolates devices, tasks, and OAuth grants by `user_id`. Supports admin allowlist (`ADMIN_GOOGLE_EMAILS`), registration modes (`invite_only` / `open` / `closed`), invite codes, Free (10,000 billable device calls/month) and Pro redeem codes, plus an admin panel. |
| **Device Pairing & Sync** | Supports S256 browser short-code pairing and 10-minute one-time pairing codes; device credentials are generated locally by the Agent and stored hashed on the server. The Agent connects outbound via `/device/sync` with 25s HTTP Long Polling (backed by `SyncHub`, compatible with short-polling Agents) to receive tasks, cancellations, and policy/permission updates. |
| **Local Executor** | The Agent marks itself online only after stdio `listTools` succeeds. If the child process exits unexpectedly, it withdraws online status, restarts with backoff, and the Gateway pauses dispatch until healthy. |
| **Recovery & Outcome Certainty** | SQLite persists task states and leases (6 minutes default, renewed during execution). Completed local results are written to `<stateDir>/pending-results` before reporting and deleted only after Gateway acknowledgment, allowing automatic replay and deduplication on reconnect or restart. Unconfirmed interrupts include a structured `outcome` reason. |
| **Security & Approvals** | Capabilities (`read` / `write` / `exec`) and 3-tier remote approval modes (`full` / `smart` / `ask`, with 1-click `/manage?approve=<taskId>` links and remembered allow rules) are configured independently in `/manage`, alongside orthogonal local terminal `y/n` confirmation (`approvalMode`: `client` / `exec-only` / `strict`). File tools validate `workspace` and `allowedDirectories` after path resolution. Executed commands inherit the OS permissions of the Agent user; for OS-level sandboxing, use the [Agent Docker Isolation Guide](agent-isolation.en.md). |
| **Retention & Queue Limits** | Per-device limits: **4 concurrent active tasks** and **64 queued tasks** (per-user: 8 active, 128 queued; queued tasks expire after 15 minutes). Task payloads purge **30 minutes** after completion by default (`RCM_RESULT_TTL_MINUTES`), metadata is kept for **7 days**, redacted usage events for **210 days**, and audit logs for **90 days**. |
| **Deployment & Diagnostics** | The Gateway container binds `0.0.0.0:8787` by default (restrict to `127.0.0.1` via `GATEWAY_BIND_IP`) behind host Nginx TLS. The Agent supports user-level background services (`service`), self-upgrades (`upgrade`), and `--report` structured `[PASS]`/`[WARN]`/`[FAIL]` terminal self-checks with redacted diagnostics ZIP export; `/manage` surfaces offline device troubleshooting hints and an admin system health snapshot (`GET /manage/api/admin/health`). Persistent file logs omit task payloads by default. |

---

## Comparison with Upstream Hosted Architecture

| Area | Upstream Hosted Service (0.3.3/0.3.4 notes) | Self-Hosted Remote.Command |
| --- | --- | --- |
| **Auth & Onboarding** | Upstream OAuth + DCR and hosted accounts | Google OIDC multi-tenancy + self-hosted OAuth S256 / DCR |
| **Task Transport** | Supabase Realtime Broadcast + PostgREST claim + optional MQTT hints | Single outbound HTTPS long-polling channel (`/device/sync`) + SQLite lease transactions |
| **Tools & Resources** | 25 local tools + 2 MCP App resources | Same 25 local tools and 2 MCP App resources |
| **Queries & Review** | `get_tool_result`, `list_remote_tool_calls`, `review_device_call` | Compatible tools plus `cancel_tool_call`, 3-tier remote approval (`full` / `smart` / `ask`), and orthogonal `client` / `exec-only` / `strict` local confirmation |
| **Operations & Privacy** | Upstream dashboard and managed cleanup | Self-hosted `/manage` dashboard, online SQLite backup/restore, 30-min payload TTL, local diagnostics ZIP |
