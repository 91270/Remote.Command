[中文](agent-isolation.md) · [English](agent-isolation.en.md)

# Give the Agent access to one project

Run the Agent in Docker when you want even shell commands to see only the host project you choose. For code review, mount the project read-only.

On a regular installation, file tools check paths and shell commands run with your operating system permissions. A container lets you choose which host folders the commands can see. The container also has its own application files, temporary directory and device state volume.

## Choose the project folder

On a computer with Docker Compose, open the repository root. Copy the template on first use. If `deploy/agent/.env` already exists, edit it in place.

```sh
cp -n deploy/agent/agent.env.example deploy/agent/.env
chmod 600 deploy/agent/.env
```

Edit `deploy/agent/.env`. Replace the domain and path with your gateway and an existing project folder. Never mount your entire home directory or a filesystem root.

```dotenv
RCM_GATEWAY=https://mcp.example.com
AGENT_WORKSPACE_DIR=/path/to/your/isolated-workspace
AGENT_WORKSPACE_MODE=ro
AGENT_DEVICE_NAME=rcm-docker-agent
```

The template defaults to read-write (`rw`). This example selects read-only (`ro`) for the first inspection. To allow edits, switch back to `rw` and rerun the startup command below.

## Start and pair

Run these commands from the repository root. The first builds and starts the container. The second displays pairing information.

```sh
docker compose -f deploy/agent/compose.yaml --env-file deploy/agent/.env up -d --build
docker compose -f deploy/agent/compose.yaml --env-file deploy/agent/.env logs -f agent
```

The [entrypoint](../deploy/agent/entrypoint.sh) uses `--no-browser`. The log shows a pairing link and a ten-character code. Your values will differ from this example.

```text
Pair this device in your browser: https://mcp.example.com/manage?user_code=ABCDE12345
Verify the device code: ABCDE-12345
```

1. Open the link in your browser or choose Enter Pairing Code in the console. Match the code on the page to the one in the log.
2. Pairing preselects Full Access. Choose Ask Every Time for individual reviews or Smart for risk-based approval. Click Authorize Device.
3. Wait for Online, then press Ctrl+C to stop following the logs. The container keeps running. Check for `/workspace` under Settings → Advanced.

## Verify the mount and user

Ask ChatGPT to list the top level of `/workspace` and compare it with your project. Then run these checks on the host.

```sh
docker compose -f deploy/agent/compose.yaml --env-file deploy/agent/.env exec agent id
docker compose -f deploy/agent/compose.yaml --env-file deploy/agent/.env exec agent cat /proc/mounts
```

Expect `uid=1000(node)` from the first command. In the second output, look for `ro` on the root mount `/` and the selected `ro` or `rw` on `/workspace`. Approving a write in the console cannot change a read-only mount.

<details>
<summary>What else lives in the container?</summary>

The [Dockerfile](../deploy/agent/Dockerfile) and [Compose file](../deploy/agent/compose.yaml) mount the project at `/workspace`. A separate `agent-state` volume at `/state` holds `agent.json`, pairing credentials and results awaiting delivery. These survive a restart.

The container uses a non-root user, a read-only root filesystem and memory-backed `/tmp`. The template drops Linux capabilities, prevents privilege escalation, limits memory and processes and leaves the Docker socket unmounted.

</details>

## Day-to-day use

**Check status and export diagnostics**

The first command shows device status. For troubleshooting, the second prints the path to a diagnostic archive inside the container.

```sh
docker compose -f deploy/agent/compose.yaml --env-file deploy/agent/.env exec agent node /app/dist/agent.js status /state/agent.json
docker compose -f deploy/agent/compose.yaml --env-file deploy/agent/.env exec agent node /app/dist/remote-cli.js remote --config /state/agent.json --report
```

- Check the mount mode first if writes fail. For `EACCES` on Linux with `rw`, verify that UID/GID `1000:1000` can write to the project.
- Markdown-to-PDF conversion needs Chrome or Chromium. The base image has no browser. Install Chromium in the Dockerfile and set `chromePath` in the Agent config if needed.
- After updating the source, repeat the build and startup command.

**Stop temporarily or unpair**

Compose defaults to `restart: on-failure`: unexpected crashes restart automatically, while an intentional remote `shutdown` or the stop command below keeps the container stopped. Run `start agent` when you want it back online.

```sh
docker compose -f deploy/agent/compose.yaml --env-file deploy/agent/.env stop agent
```

To remove the pairing, run the following after stopping the container. `down` keeps the state volume by default. Only add `-v` if you intend to delete all the data in it.

```sh
docker compose -f deploy/agent/compose.yaml --env-file deploy/agent/.env run --rm --no-deps agent --logout
docker compose -f deploy/agent/compose.yaml --env-file deploy/agent/.env down
```
