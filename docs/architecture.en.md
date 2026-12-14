[中文](architecture.md) · [English](architecture.en.md)

# How a request reaches your computer

Suppose you ask ChatGPT to read a project's README. ChatGPT sends a request to the gateway. A program on your computer, the Agent, picks up the task, reads the file and returns the result. The computer initiates the connection, so it needs no inbound port.

```mermaid
flowchart LR
    User["ChatGPT / AI Clients"] -->|OAuth + Streamable HTTP| Nginx["Reverse Proxy Nginx (Domain / TLS)"]
    Owner["Web Console (/manage)"] -->|Google Sign-In & Device Control| Nginx
    Agent["Device Agent"] -->|"HTTPS long poll /device/sync"| Nginx
    Nginx -->|Reverse Proxy :8787| Gateway["Gateway Container"]
    Gateway --> Storage["SQLite (Users / Devices / Tasks / Quotas / Audit)"]
    Agent -->|stdio| Core["Local Execution Core (core/)"]
```

## Who can use a device

1. Sign in with Google at `/manage`. Pair a device with a browser code or a single-use token valid for ten minutes. The gateway stores only a hash of the device credential.
2. The AI client registers at `/oauth/register`, obtains authorization with OAuth 2.0 and PKCE and sends requests to `/mcp`. Each account has its own devices, calls and authorizations.
3. The gateway can pick a single online computer automatically. For multiple devices, specify one in the request or call `select_device`. Development builds remember that choice per MCP session, falling back to the authorized connection when there is no session ID.

Users see their usage and plan in the console. Free includes 10,000 billable calls a month by default. Pro has unlimited calls. Only administrators see site health and device version distribution.

## Which operations need approval

Pairing preselects Full Access. You can change the mode in the device list.

| Mode | Workspace and trusted folders | Other folders |
| --- | --- | --- |
| Full Access | No console approval | No console approval |
| Smart | Depends on risk. Some approvals can be remembered | Approve every time. No saved rules |
| Ask Every Time | Approve each read, write or command | Same requirement |

File tools resolve symlinks and check real paths. The Agent protects its private state and configuration. Shell commands inherit the operating system permissions of the Agent user. To limit the host folders they can reach, [mount a single project in Docker](agent-isolation.en.md).

## What happens after a disconnect

The Agent comes online once its local tools are ready. It polls `/device/sync` for up to 25 seconds at a time by default for new tasks, cancellations and policy changes.

- If a saved result has not reached the gateway, the Agent keeps it in `<stateDir>/pending-results` and resends it after reconnecting. The gateway filters duplicates and acknowledges receipt before the Agent removes its copy.
- If the outcome is uncertain, the console says so. Inspect the file or process before retrying to avoid writing twice.

By default each device can run 4 tasks and queue 64. The per-account limits are 8 running and 128 queued. Queued calls expire after 15 minutes. The gateway clears original call arguments immediately when a task ends. Result bodies are purged periodically after 30 minutes by default (setting retention to 0 disables automatic purging), while call summaries, usage stats, and audit logs follow their own retention windows.

## Where local tools come from

`src/dc-core.ts` connects over stdio to the first-party local execution core under `core/`, providing 24 file, search, PDF, and terminal tools alongside two MCP App UI resources (`ui://remote-command/file-preview` and `ui://remote-command/config-editor`). Configuration, command history, and UI resources are maintained independently by `Remote.Command`, with config persisted under the Agent private `RCM_CORE_STATE` directory.

- Initial tool implementations and UI widgets were historically derived from MIT-licensed software; original copyright notices and the full license text remain preserved in [MIT License](../core/LICENSE) and [Local Core Notice](../core/NOTICE.md).
- Authentication isolation, outbound HTTPS long-polling sync, three-tier approval modes, workspace symlink checks, and the `/manage` console are implemented natively in `Remote.Command` with no external hosted dependencies.
