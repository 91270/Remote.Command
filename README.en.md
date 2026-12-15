<div align="center">

<img src="web/icon.svg" width="56" height="56" alt="Remote.Command" />

<h1>Remote.Command</h1>

<p><a href="README.md">简体中文</a> · <strong>English</strong></p>

<p>
  <a href="https://github.com/91270/Remote.Command/releases/latest"><img src="https://img.shields.io/github/v/release/91270/Remote.Command?label=Release&color=135DCC&style=flat-square" alt="Latest release" /></a>
  <a href="https://github.com/91270/Remote.Command/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/91270/Remote.Command/ci.yml?branch=main&label=CI&style=flat-square" alt="CI" /></a>
  <a href="package.json"><img src="https://img.shields.io/badge/Node.js-24%E2%80%9326-287846?logo=nodedotjs&logoColor=white&style=flat-square" alt="Node.js 24–26" /></a>
  <a href="docs/architecture.en.md"><img src="https://img.shields.io/badge/Remote-MCP-495974?style=flat-square" alt="Remote MCP" /></a>
  <img src="https://img.shields.io/badge/macOS%20%7C%20Linux%20%7C%20Windows-495974?style=flat-square" alt="Platforms · macOS / Linux / Windows" />
</p>

<p>
  <a href="#install--pair-devices">Install &amp; Pair</a> ·
  <a href="#connect-chatgpt">Connect ChatGPT</a> ·
  <a href="#troubleshooting">Troubleshooting</a> ·
  <a href="#available-tools">Tools</a> ·
  <a href="#further-reading">Docs</a>
</p>

</div>

<br />

Use ChatGPT to find files on a computer, read code or run commands.

The computer connects to your self-hosted gateway over HTTPS. It needs no public IP or inbound ports.

<br />

### Choose Your Starting Point

| Your setup | Start here | Details |
| --- | --- | --- |
| **Want to try it first** | [Live Demo (`remote.mcp.592.la` ↗)](https://remote.mcp.592.la/) | Try the web console, device pairing, and connection flow without self-hosting |
| **Already have a console URL** | [Install &amp; Pair Devices](#install--pair-devices) | Install the Agent, pair your computer, and connect an AI client |
| **Hosting your own gateway** | [Production Deployment](docs/production.en.md) | Set up a domain, Google OAuth, and Docker Compose |
| **Developing or testing locally** | [Development Guide](docs/development.en.md) | Run the gateway, Agent, and test suite on your machine |

<br />

---

## Install & Pair Devices

1. **Sign in to the console**: Open your gateway console (for example `https://mcp.example.com/manage`) and sign in with Google. Ask your administrator for an invitation code if registration is invite-only.

2. **Generate an install command**: Under **My Devices**, click **+ Add Device** and select the computer's OS. Closing the terminal takes the computer offline by default; enable the background service option first to keep it online.

3. **Run the installer**: Open a terminal in your project folder on the target computer and paste the command from the console (Windows users can also download and double-click `remote-windows.cmd`). The installer checks Node.js and downloads a portable runtime if needed.

4. **Verify device details**: Confirm the device name, pairing code, and workspace path on the pairing screen. If the browser does not open automatically, choose **Enter Pairing Code** in the console and paste the short code shown in the terminal.

<br />

> [!IMPORTANT]
> **Choose an approval mode before authorizing the device.** Pairing preselects Full Access, which runs operations inside and outside the workspace without console confirmation. Select **Ask Every Time** if you want to review every action first.

<br />

| Mode | When console approval is required |
| --- | --- |
| **Ask Every Time** | Before every file read, write, or command execution |
| **Smart** | Risk determines approval inside the workspace and trusted folders (supports remembered rules); other folders always require confirmation without saving rules |
| **Full Access** | No console approval inside or outside the workspace |

<br />

Click **Authorize Device** and wait for **Online**.

You can switch modes later on any device row and inspect trusted folders or blocked commands under **Settings → Advanced**.

<br />

> [!NOTE]
> **Workspace & boundaries**: The workspace is the default working directory. File tools resolve real paths and protect the Agent's own configuration and credentials. Shell commands run under the OS user running the Agent. To isolate access to a single project directory, [run the Agent in Docker](docs/agent-isolation.en.md).

<br />

---

## Connect ChatGPT

1. **Copy the MCP URL**: In **My Devices**, find **Connect an AI client** and copy the MCP URL (for example `https://mcp.example.com/mcp`). Everyone on the gateway shares this URL; the signed-in Google account determines accessible devices.

2. **Create a custom connector**: Add a custom MCP connection in ChatGPT, paste the URL, and choose **OAuth**. Leave Client ID and Client Secret blank.

3. **Approve OAuth consent**: Verify the signed-in account and AI client name on the consent screen, then click **Approve** (or **Deny** if anything looks wrong).

4. **Verify devices and file reads**: Enable Remote.Command in a new conversation and check your device list first:

> Use Remote.Command to list my online devices. Don't change any files.

Once your computer appears, verify reading files in your workspace (include the device name when multiple computers are online):

> On my laptop, list the top level of the workspace and read the README. Tell me how to start the project without running any commands.

<br />

<details>
<summary><strong>Connect Claude, Gemini, or other AI clients</strong></summary>

The gateway permits official Claude and Gemini OAuth callback hosts alongside loopback callbacks out of the box with no extra environment variables. Reuse the same MCP URL (for example `https://mcp.example.com/mcp`):

| Client | Setup |
| --- | --- |
| **Claude** | Open **Settings → Connectors**, add a custom remote connector with your MCP URL, and choose **OAuth** (leave Client ID and Secret blank). Complete Google consent and enable Remote.Command in chat |
| **Gemini** | For personal accounts, use **Gemini CLI** and add your MCP URL with OAuth under `mcpServers` in `~/.gemini/settings.json`; for enterprise workspaces, an administrator registers it under **Google Cloud Console → Gemini Enterprise → Data stores → Custom MCP Server** (consumer `gemini.google.com` web does not currently offer a custom remote MCP URL setting) |
| **Other clients** | Any MCP client supporting Streamable HTTP and OAuth 2.0 (DCR + PKCE) connects with the same URL |

</details>

<br />

---

## Troubleshooting

| Symptom | First check |
| --- | --- |
| **Closing the terminal takes the device offline** | Replace `status` with `remote` in the full command below, or [install a background service](docs/production.en.md#5-agent-installation--background-service) |
| **Device is online, but ChatGPT does not call tools** | Enable Remote.Command in a new chat and ask for the device list; if empty, check that the authorized Google account matches |
| **A call is waiting for approval** | Open the call in the console, inspect the device and arguments, then approve or deny. After approving, check the original call rather than re-running it |
| **Result is uncertain after a disconnect** | Inspect the target file or process before retrying; the Agent automatically uploads saved results on reconnect |
| **Shell cannot find `remote-command`** | Run using the full path below; the installer writes a fixed launcher even if your shell `PATH` has not reloaded |

<br />

### Check local status & diagnostics

**macOS / Linux**

```sh
~/.remote-command/bin/remote-command status
```

**Windows PowerShell**

```powershell
& "$env:USERPROFILE\.remote-command\bin\remote-command.cmd" status
```

`status` shows the active version, pairing state, and background service health. Check the console for live online state.

Replace `status` with `remote --report` to export a redacted diagnostic bundle.

<br />

---

## Advanced Usage & Configuration

<details>
<summary><strong>Install from a terminal or pair a headless computer</strong></summary>

Replace `mcp.example.com` with your gateway domain. Only run install scripts from a gateway you trust.

**Windows PowerShell**

```powershell
irm https://mcp.example.com/install.ps1 | iex
```

**macOS / Linux**

```sh
curl -fsSL https://mcp.example.com/install.sh | bash
```

For a first install over SSH, specify an existing workspace directory and open the printed pairing link in another browser:

```sh
curl -fsSL https://mcp.example.com/install.sh | bash -s -- --no-browser --workspace "$PWD"
```

Without `--workspace`, the first run uses the current directory, falling back to `~/RemoteCommand-Workspace` for a home directory, filesystem root, or conflicting installation/private paths.

Subsequent runs reuse the saved workspace.

</details>

<br />

<details>
<summary><strong>Run a release package or download server files</strong></summary>

With Node.js 24–26 and npm installed, download `remote-command-0.9.0.tgz` from [GitHub Releases](https://github.com/91270/Remote.Command/releases/tag/v0.9.0) and run it from the download directory:

```sh
npx --yes --ignore-scripts --package=./remote-command-0.9.0.tgz remote-command remote
```

Server administrators can download the [Compose template](https://github.com/91270/Remote.Command/releases/download/v0.9.0/remote-command-0.9.0-compose.yaml) separately. See [Production and operations](docs/production.en.md) for aaPanel, 1Panel, and offline images.

</details>

<br />

<details>
<summary><strong>Check background tasks, cancel calls, or upgrade the Agent</strong></summary>

- **Query & cancel**: If a call takes longer than expected, ask the AI client to inspect `get_tool_result`. Use `cancel_tool_call` to cancel queued calls or calls awaiting approval.

- **Manage running processes**: Cancelling a call leaves running processes intact. Use the process ID from `start_process` with `read_process_output` to read output or `force_terminate` to stop it.

- **Approval compatibility**: `review_device_call` previews a call only. Card-enabled releases support in-chat approval and `/approve/<taskId>`; on v0.8.1, follow the console link.

- **Check & upgrade**: Run `remote-command upgrade --check`, then `remote-command upgrade`. Startup or service health failures automatically roll back to the previous version while preserving configuration.

- **Linux dependencies**: Minimal Linux distributions may require `procps`. Markdown-to-PDF rendering requires Chrome or Chromium.

</details>

<br />

<details>
<summary><strong>Command-line options and configuration reference</strong></summary>

If the launcher directory is on `PATH`, run these commands directly; otherwise use the full path above:

| Command | Description |
| --- | --- |
| `remote-command status` | Display active version, launcher path, paired device, workspace, and background service state |
| `remote-command upgrade` | Download and apply updates atomically with health verification and automatic rollback |
| `remote-command service <install\|render\|status\|start\|stop\|remove> <CONFIG_PATH>` | Manage the user-level background service |
| `remote-command --version` | Print the Agent CLI version |

Flags for `remote-command remote`:

| Flag | Description |
| --- | --- |
| `--config <PATH>` | Path to config JSON |
| `--gateway <URL>` | Gateway HTTPS origin on first run |
| `--workspace <PATH>` | Workspace directory on first run |
| `-y, --yes` | Accept first-run defaults (a gateway URL is still required) |
| `--install-service` | Register and start the user background service after pairing |
| `--no-browser` | Print verification URL and pairing code without launching a browser |
| `--no-persist-session` | Keep credentials in memory and revoke pairing on clean exit |
| `--disable-no-sleep` | Disable macOS `caffeinate` while running |
| `-v, --verbose` | Print expanded arguments and output previews in foreground terminal |
| `--log-file` | Write rotating operational logs under `<stateDir>/logs/` (no payloads by default) |
| `--log-task-previews` / `--no-log-task-previews` | Opt in or out of redacted task previews in persistent logs (off by default) |
| `--debug` | Print local MCP subprocess recovery debug logs |
| `--logout` | Revoke device pairing on the Gateway and delete local credentials |
| `--report` | Print `[PASS]` / `[WARN]` / `[FAIL]` self-check summary and export a redacted diagnostic ZIP |
| `--lang <en\|zh-CN>` | Override Agent output language (`--lang` > `RCM_LANG` > `agent.json` `language` > OS locale) |
| `-h, --help` | Show CLI help |

**Run from source**

Copy [agent.example.json](agent.example.json) to `agent.local.json` and set your gateway URL and directories.

Create the workspace first and keep the repository, config file, and private state outside it.

| Field | Description |
| --- | --- |
| `gateway` | Gateway HTTPS origin (e.g. `https://mcp.example.com`) |
| `workspace` | Absolute path to default workspace directory |
| `stateDir` | Private Agent state directory outside the workspace (`0700` on Unix) |
| `allowInsecureLoopback` | Off by default; enable only for local `http://127.0.0.1` testing |
| `logToFile` | Write rotating operational logs to `<stateDir>/logs/` (off by default) |
| `logTaskPreviews` | Save redacted task previews in logs (off by default) |
| `noSleep` | Keep macOS awake while running (on by default) |
| `ripgrep` | Optional path to local `rg` binary |
| `chromePath` | Optional path to Chrome/Chromium for `write_pdf` |
| `language` | Optional output language override (`zh-CN` or `en`; auto-detects OS locale with `en` fallback when unset) |

Launch from the repository root:

```sh
# macOS / Linux
./launch.sh agent.local.json
```

```powershell
# Windows PowerShell
.\launch.ps1 agent.local.json
```

Or build and start manually:

```sh
npm ci --include=dev --ignore-scripts
npm run build
node dist/agent.js connect agent.local.json
```

Check status with `node dist/agent.js status agent.local.json` or export diagnostics with `node dist/agent.js report agent.local.json`. Only run `node dist/agent.js logout agent.local.json` to unpair the device.

Only one Agent instance can hold a device identity at once; if a local tool process exits unexpectedly, the device briefly shows offline while the Agent recovers it.

</details>

<br />

---

## Available Tools

<details>
<summary><strong>Find a tool by task</strong></summary>

| Category | Tools |
| --- | --- |
| **File Reading** | `read_file`, `read_multiple_files`, `get_file_info` (text, images, URLs, Excel, PDF, DOCX) |
| **Files & Directories** | `write_file`, `create_directory`, `list_directory`, `move_file`, `edit_block` |
| **PDF Tools** | `write_pdf` (create, edit, merge) |
| **Terminal & Processes** | `start_process`, `interact_with_process`, `read_process_output`, `list_sessions`, `list_processes`, `kill_process`, `force_terminate` |
| **Search Sessions** | `start_search`, `get_more_search_results`, `stop_search`, `list_searches` |
| **Config & Stats** | `get_config`, `set_config_value`, `get_usage_stats`, `get_recent_tool_calls` |
| **Remote Devices & Tasks** | `list_devices`, `select_device`, `who_am_i`, `get_tool_result`, `cancel_tool_call`, `list_remote_tool_calls`, `review_device_call`, `show_approval_card`, `shutdown` |

</details>

<br />

---

## Further Reading

| Task | Guide |
| --- | --- |
| Deploy, back up or restore the gateway | [Production and operations](docs/production.en.md) · [中文](docs/production.md) |
| Limit which folders commands can access | [Run the Agent in Docker](docs/agent-isolation.en.md) · [中文](docs/agent-isolation.md) |
| Follow how requests reach the computer | [Architecture](docs/architecture.en.md) · [中文](docs/architecture.md) |
| Review Web UI conventions & acceptance | [UI development](docs/ui.en.md) · [中文](docs/ui.md) |
| Test or debug locally | [Development](docs/development.en.md) · [Verification](docs/verification.en.md) |
| Review core attribution and licensing | [MIT license](core/LICENSE) · [Local core notice](core/NOTICE.md) |
