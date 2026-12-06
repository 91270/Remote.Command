[中文](architecture.md) · [English](architecture.en.md)

# System Architecture & Core Integration

This document outlines the architecture of **Remote.Command**, its layered responsibilities, security boundaries, and how it builds on the upstream Desktop Commander MIT core. Historical 2026-11 notes on upstream `0.3.3`/`0.3.4` are archived in [Client Analysis](client-analysis.md) and [Official Architecture](official-architecture.md).

---

## Architecture Overview

```mermaid
flowchart LR
    User["ChatGPT / AI Clients"] -->|OAuth S256 & Streamable HTTP| Nginx["Reverse Proxy Nginx (Domain / TLS)"]
    Owner["Web Console (/manage)"] -->|Google Sign-In & Device Control| Nginx
    Agent["Device Agent"] -->|Outbound HTTPS Long Polling (/device/sync)| Nginx
    Nginx -->|Reverse Proxy :8787| Gateway["Gateway Container"]
    Gateway --> Storage["SQLite (Users / Devices / Tasks / Quotas / Audit)"]
    Agent -->|stdio| Core["Desktop Commander 0.3.3 Core"]
```

---

## Layered Responsibilities

| Layer | Responsibility |
| --- | --- |
| **MCP Gateway** | Serves Streamable HTTP (`/mcp`), OAuth 2.0 PKCE + Dynamic Client Registration (`/oauth/register`), device routing, task queues, and result lookups. |
| **Accounts & Quotas** | `/manage` uses Google Sign-In to isolate each user's devices, tasks, and authorized clients, with invite-only/open registration, Free 10,000 monthly quotas, Pro redeem codes, and admin governance. |
| **Device Pairing & Sync** | Supports browser short-code pairing and 10-minute invite tokens; only credential hashes are stored server-side. The Agent maintains a 25-second `/device/sync` HTTP long poll for dispatches, cancellations, and policy sync. |
| **Execution & Recovery** | The Agent announces availability only after its local stdio core responds ready. Completed results buffer under `<stateDir>/pending-results` before gateway ack; interrupted calls report explicit certainty metadata without blind replay. |
| **Console & Diagnostics** | Regular users manage devices, usage trends, plans, and localized activity logs; Gateway/Agent health metrics, fleet version tracking, and system policies are isolated in the Admin section. |

---

## Security Boundaries & Approvals

- **Workspace & path checks**: Each Agent binds a default workspace directory and resolves real paths (including symlinks) before allowing file tools outside the workspace or local trusted directories. The Agent's own state and config directories remain strictly off-limits.
- **Unified Approval Modes**: Every device is governed in `/manage` by a single real-time **Approval Mode**:
  - **Full Access**: Executes requests inside and outside the workspace without console pauses.
  - **Smart**: Evaluates risk inside the workspace and trusted directories (with optional remembered rules), while always requiring console approval—without remembering rules—for paths outside them.
  - **Ask Every Time**: Pauses every read, write, and shell command for explicit console approval.
- **OS-level container isolation**: Approved shell commands run under the Agent's OS user permissions. When strict filesystem isolation for shell execution is needed, run the Agent via the non-root Docker template in [Agent Docker Hard Isolation](agent-isolation.en.md).
- **Queue limits & retention**: Per-device limits are 4 concurrent running calls and 64 queued calls (8 concurrent and 128 queued per user; queued calls expire after 15 minutes). Call arguments and outputs purge automatically after 30 minutes while summary records remain.

---

## Bundled Core Baseline

- **Upstream baseline**: [@wonderwhy-er/desktop-commander@0.3.3](https://www.npmjs.com/package/@wonderwhy-er/desktop-commander/v/0.3.3) (MIT, commit `bce370e9395f5bc74eda34913e5ae1dee48df8f8`).
- **Local adapter**: `src/dc-core.ts` spawns the local MIT core with local adapters replacing upstream telemetry, rollouts, feedback submission, and welcome pages, keeping core config inside the private state directory.
- **Exposed surface**: 25 file, search, and terminal tools plus 2 MCP App HTML resources, preserving text, images, and structured outputs.
- **License & manifest**: [MIT License](../vendor/desktop-commander-full/LICENSE) · [Local Notice](../vendor/desktop-commander-full/NOTICE.md) · [Manifest](../vendor/desktop-commander-full/manifest.json) · [Build Script](../scripts/prepare-dc-core.mjs)

---

## Comparison With Earlier Upstream Hosted Design

| Aspect | Upstream Hosted Design (0.3.3/0.3.4) | Remote.Command Self-Hosted |
| --- | --- | --- |
| **Auth & Accounts** | Hosted accounts & OAuth | Google Sign-In isolation + OAuth 2.0 DCR / PKCE |
| **Task Channel** | Supabase Broadcast + PostgREST + MQTT | Single outbound HTTPS long poll (`/device/sync`) + SQLite task leases |
| **Access Control** | Client flags & preview review | Unified workspace realpath checks + 3-mode dashboard approval |
| **Operations & Privacy** | Managed dashboard & hosted retention | Self-hosted `/manage`, 30-minute payload purge, online backups, redacted diagnostics |
