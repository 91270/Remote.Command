[中文](plugin-marketplace.md) · [English](plugin-marketplace.en.md)

# OpenAI / Codex Plugin Marketplace Guide

`Remote.Command` ships a standard OpenAI Agent Plugin and marketplace layout (`.agents/plugins/marketplace.json` + `plugins/remote-command/`) that keeps version metadata aligned with the Gateway and bundles built-in operator skills.

---

## 1. Add Directly from Gateway Git URL (Recommended)

Every running Gateway exposes a read-only Git Smart HTTP marketplace at `/plugin.git` with your server's `PUBLIC_ORIGIN` and current version automatically populated:

1. In your client, open **Add marketplace -> Add from Git URL**.
2. Enter your Gateway marketplace URL:

```text
https://your-gateway-domain/plugin.git
```

3. Install `remote-command` and complete the OAuth 2.0 authorization prompt.
4. Whenever you upgrade the Gateway, refresh the marketplace in your client to pick up the updated version and skills (or use `codex plugin marketplace add https://your-gateway-domain/plugin.git` in Codex CLI).

---

## 2. Import from Local Folder (One-Click `.zip` Export)

1. Sign in to `/manage`, expand **其他远程接入**, and click **下载本地插件包** (or fetch `https://<your-domain>/install/plugin.zip`).
2. Extract `remote-command-plugin-<version>.zip` to obtain the `remote-command-plugin` folder.
3. Open **Add marketplace -> Add from local folder** and select the extracted `remote-command-plugin` folder.

---

## 3. Import from a GitHub Repository

To distribute through your own GitHub fork, update the placeholder URL in `plugins/remote-command/.mcp.json` to your Gateway endpoint and add the repository via GitHub URL (or run `codex plugin marketplace add <owner/repo>`).

---

## 4. Package Layout and Security Boundaries

| Path | Purpose |
| --- | --- |
| `.agents/plugins/marketplace.json` | Marketplace index and install/auth policy metadata |
| `plugins/remote-command/.codex-plugin/plugin.json` | Plugin manifest with synchronized `version`, icons, and UI presentation fields |
| `plugins/remote-command/.mcp.json` | Streamable HTTP remote MCP endpoint definition |
| `plugins/remote-command/skills/remote-command/SKILL.md` | Built-in operator skill covering read-first triage, change plans, approval cards, and untrusted output handling |

- **Zero secrets exposed**: Both `/plugin.git` and `/install/plugin.zip` expose only public manifests, icons, skill instructions, and your public `/mcp` URL—**never OAuth tokens, device credentials, or local state**.
- **Enforcement stays unchanged**: First connection still requires OAuth 2.0 + PKCE authentication, and workspace boundaries and approval gates remain strictly enforced by the local Agent.
