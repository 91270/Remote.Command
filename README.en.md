[中文](README.md) · [English](README.en.md)

# Remote.Command

[![Latest release](https://img.shields.io/github/v/release/91270/Remote.Command?label=Release&color=135DCC)](https://github.com/91270/Remote.Command/releases/latest)
[![CI](https://img.shields.io/github/actions/workflow/status/91270/Remote.Command/ci.yml?branch=main&label=CI)](https://github.com/91270/Remote.Command/actions/workflows/ci.yml)
[![Node.js 24–26](https://img.shields.io/badge/Node.js-24%E2%80%9326-287846?logo=nodedotjs&logoColor=white)](package.json)
[![Remote MCP](https://img.shields.io/badge/Remote-MCP-495974)](docs/architecture.en.md)
![Platforms · macOS / Linux / Windows](https://img.shields.io/badge/macOS%20%7C%20Linux%20%7C%20Windows-495974)

Use ChatGPT to find files on a computer, read code or run commands. The computer connects to your self-hosted gateway over HTTPS. It needs no public IP or inbound ports.

<table>
  <tr>
    <td>
      <strong>Live Demo</strong> · <a href="https://remote.mcp.592.la/"><strong>remote.mcp.592.la ↗</strong></a><br>
      Try the web console, device pairing, and connection flow directly without self-hosting.<br><br>
      <a href="https://remote.mcp.592.la/"><img src="https://img.shields.io/badge/Live%20demo-135DCC?style=for-the-badge" alt="Live demo" /></a>
    </td>
  </tr>
</table>

**Already have a console URL?** Start with pairing below. To host the service yourself, follow the [deployment guide](docs/production.en.md). For local testing, use the [development guide](docs/development.en.md).

## Install & Pair Devices

1. Sign in to the console with Google, for example at `https://mcp.example.com/manage`. Ask your administrator for an invitation code if prompted.
2. Under **My Devices**, click **+ Add Device** and choose the operating system. By default, closing the terminal takes the computer offline. To keep it connected, select the background service option before installing.
3. On the computer you want to connect, open a terminal in your project folder and paste the command from the console. Windows users can also download and double-click `remote-windows.cmd`. The installer checks Node.js and downloads a portable runtime if needed.
4. Check the device name, code and working directory on the pairing page. If no browser opens, choose **Enter Pairing Code** in the console and enter the code from the terminal.

**Choose an approval mode before authorizing the device.** The form preselects Full Access, which lets operations run outside the working directory too. Choose Ask Every Time to review each operation during your first session.

| Mode | When you need to approve |
| --- | --- |
| Ask Every Time | Before each file read, write or command |
| Smart | Risk determines whether you need to approve inside the workspace and trusted folders. You can save some decisions there. Other folders require approval every time |
| Full Access | No console approval inside or outside the workspace |

Click **Authorize Device** and wait for **Online**. You can change the mode in the device list and review trusted folders and blocked commands under **Settings → Advanced**.

The workspace is the default working directory. File tools resolve real paths and protect the Agent's own configuration and credentials. Shell commands run with the permissions of the user running the Agent. To limit access to one project, [run the Agent in Docker](docs/agent-isolation.en.md).

## Connect ChatGPT

1. In **My Devices**, find **Connect an AI client** and copy the MCP URL, for example `https://mcp.example.com/mcp`. Everyone on the gateway uses the same URL. The account you authorize determines which devices you can see.
2. Add a custom MCP connection in ChatGPT, paste the URL and select **OAuth**. Leave the client ID and secret blank.
3. Check the account and AI client on the consent screen. Approve the connection if both are correct, or deny it to cancel.
4. Enable Remote.Command in a new conversation and send this request.

> Use Remote.Command to list my online devices. Don't change any files.

Once your computer appears, try reading a file. Name the computer if more than one is online.

> On my laptop, list the top level of the workspace and read the README. Tell me how to start the project without running any commands.

<details>
<summary>Connect Claude, Gemini, or other AI clients</summary>

The gateway permits official Claude and Gemini OAuth callback hosts alongside loopback callbacks out of the box with no extra environment variables. Use the same MCP URL (for example `https://mcp.example.com/mcp`):

- **Claude**: Open **Settings → Connectors**, add a custom remote connector with your MCP URL, and choose **OAuth** (leave Client ID and Secret blank). Approve consent and enable Remote.Command in chat.
- **Gemini**: Add a custom remote MCP connector with your MCP URL and choose **OAuth** (compatible with both consumer Gemini and Gemini Enterprise callback hosts), then ask Gemini to list your online devices.
- **Other clients**: Any MCP client supporting Streamable HTTP and OAuth 2.0 (DCR + PKCE) connects with the same URL.

</details>

## Troubleshooting

| Symptom | First check |
| --- | --- |
| Closing the terminal takes the device offline | Replace `status` with `remote` in the full command below or [install a background service](docs/production.en.md#5-agent-installation--background-service) |
| ChatGPT does not use the tools | Enable Remote.Command in a new conversation and ask for the device list. If it is empty, check the authorized account |
| A call is waiting for approval | Open the call in the console, check the computer and arguments, then approve or deny. After approval, check the original call instead of submitting it again |
| A result is uncertain after a disconnect | Inspect the file or process before retrying. The Agent resends saved results when it reconnects |
| The shell cannot find `remote-command` | Use the full path below. The installer creates a launcher but your shell may not have it on PATH |

**macOS / Linux**

```sh
~/.remote-command/bin/remote-command status
```

**Windows PowerShell**

```powershell
& "$env:USERPROFILE\.remote-command\bin\remote-command.cmd" status
```

`status` shows the local version, pairing and service state. Check the console to see whether the device is online. Replace `status` with `remote --report` to export diagnostics.

## Installation and usage details

<details>
<summary>Install from a terminal or pair a headless computer</summary>

Replace `mcp.example.com` with your gateway domain. Only run scripts from a gateway you trust.

**Windows PowerShell**

```powershell
irm https://mcp.example.com/install.ps1 | iex
```

**macOS / Linux**

```sh
curl -fsSL https://mcp.example.com/install.sh | bash
```

For a first install over SSH, run this from an existing project directory and open the pairing link on another device.

```sh
curl -fsSL https://mcp.example.com/install.sh | bash -s -- --no-browser --workspace "$PWD"
```

Without an explicit workspace, the first run normally uses the current directory. The Agent falls back to `~/RemoteCommand-Workspace` for the home directory, a filesystem root or a location that conflicts with the installation or private files. Later runs use the saved workspace.

</details>

<details>
<summary>Run a release package or download server files</summary>

With Node.js 24–26 and npm installed, download `remote-command-0.9.0.tgz` from [GitHub Releases](https://github.com/91270/Remote.Command/releases/tag/v0.9.0). Run this from the download directory. The first run may need network access to install dependencies.

```sh
npx --yes --ignore-scripts --package=./remote-command-0.9.0.tgz remote-command remote
```

Server administrators can download the [Compose file](https://github.com/91270/Remote.Command/releases/download/v0.9.0/remote-command-0.9.0-compose.yaml) separately. See the [deployment guide](docs/production.en.md) for aaPanel, 1Panel and offline images.

</details>

<details>
<summary>Check background tasks, cancel calls or upgrade the Agent</summary>

- If a call takes longer than expected, ask the AI client to check `get_tool_result`. Use `cancel_tool_call` to cancel queued calls or calls awaiting approval.
- Cancelling a request leaves running processes intact. Use the process ID from `start_process` with `read_process_output` to read output or `force_terminate` to stop the process.
- `review_device_call` only previews the call. Versions with approval cards support in-chat approval and a separate `/approve/<taskId>` page. On v0.8.1 follow the link to the console.
- Run `remote-command upgrade --check` to check for updates, then `remote-command upgrade` to install. If startup or service checks fail, the Agent rolls back.
- Minimal Linux distributions may need `procps`. Markdown-to-PDF conversion requires Chrome or Chromium.

</details>

<details>
<summary>Command-line options and manual configuration</summary>

These examples assume the launcher directory is on PATH. You can also use the full path above.

- `remote-command status` • Displays active version, fixed launcher path, paired device, workspace, and background service state.
- `remote-command upgrade` • Checks for updates from the Gateway and performs atomic upgrades with health verification and automatic rollback.
- `remote-command service <install|render|status|start|stop|remove> <CONFIG_PATH>` • Manages the user-level background service.
- `remote-command --version` • Prints the CLI version.

Options for `remote-command remote`

| Flag | Description |
| --- | --- |
| `--config <PATH>` | Path to config JSON |
| `--gateway <URL>` | Gateway HTTPS origin on first run |
| `--workspace <PATH>` | Workspace directory on first run |
| `-y, --yes` | Accept first-run defaults. A gateway URL is still required |
| `--install-service` | Register and start user background service after pairing |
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

Copy [agent.example.json](agent.example.json) to `agent.local.json` and set the gateway URL and paths. Create the workspace first. Keep the repository, configuration file and private state outside it.

| Field | Description |
| --- | --- |
| `gateway` | Gateway HTTPS origin (e.g. `https://mcp.example.com`) |
| `workspace` | Absolute path to default workspace directory |
| `stateDir` | Private Agent state directory outside the workspace (`0700` on Unix) |
| `allowInsecureLoopback` | Off by default. Enable only for local `http://127.0.0.1` testing |
| `logToFile` | Write rotating logs to `<stateDir>/logs/` (off by default) |
| `logTaskPreviews` | Save redacted previews in logs (off by default) |
| `noSleep` | Keep macOS awake while running (on by default) |
| `ripgrep` | Optional path to local `rg` binary |
| `chromePath` | Optional path to Chrome/Chromium for `write_pdf` |
| `language` | Optional output language override (`zh-CN` or `en`; auto-detects OS locale with `en` fallback when unset) |

Choose the launcher for your system from the repository root.

```sh
# macOS / Linux
./launch.sh agent.local.json
```

```powershell
# Windows PowerShell
.\launch.ps1 agent.local.json
```

To build and start manually, run these commands.

```sh
npm ci --include=dev --ignore-scripts
npm run build
node dist/agent.js connect agent.local.json
```

Check status with `node dist/agent.js status agent.local.json` or export diagnostics with `node dist/agent.js report agent.local.json`. Only run `node dist/agent.js logout agent.local.json` to unpair the device.

Only one Agent instance can use a device identity at a time. If the local tool process exits unexpectedly, the device appears offline while the Agent restarts it.

</details>

## Available tools

<details>
<summary>Find a tool by task</summary>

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

## Further reading

| Task | Guide |
| --- | --- |
| Deploy, back up or restore the gateway | [Production and operations](docs/production.en.md) |
| Limit which folders commands can access | [Run the Agent in Docker](docs/agent-isolation.en.md) · [中文](docs/agent-isolation.md) |
| Test locally | [Development](docs/development.en.md) · [Verification](docs/verification.en.md) |
| Follow a request to the computer | [Architecture](docs/architecture.en.md) |
| Review core attribution and licensing | [MIT license](core/LICENSE) · [Local core notice](core/NOTICE.md) |
