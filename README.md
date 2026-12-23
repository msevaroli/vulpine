<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/hero-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="assets/hero-light.svg">
  <img alt="Vulpine: let AI agents like Claude Code use your real, signed-in Firefox, in the background, with no network port" src="assets/hero-light.svg" width="100%">
</picture>

<br>

[![License: MIT](https://img.shields.io/badge/license-MIT-f59a3e?style=flat-square)](LICENSE)
[![Firefox 128+](https://img.shields.io/badge/Firefox-128%2B-FF7139?style=flat-square&logo=firefoxbrowser&logoColor=white)](https://www.mozilla.org/firefox/)
[![MCP server](https://img.shields.io/badge/MCP-30%20tools-d9541e?style=flat-square)](https://modelcontextprotocol.io/)
[![Claude Code](https://img.shields.io/badge/works%20with-Claude%20Code-d9541e?style=flat-square)](https://docs.claude.com/en/docs/claude-code/overview)
[![Platform: Windows](https://img.shields.io/badge/platform-Windows%2010%20%7C%2011-5e534c?style=flat-square&logo=windows&logoColor=white)](#requirements)
[![npm](https://img.shields.io/badge/npm-vulpine--mcp-cb3837?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/vulpine-mcp)
[![Node.js 22+](https://img.shields.io/badge/Node.js-22%2B-5fa04e?style=flat-square&logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![Dependencies: 0](https://img.shields.io/badge/dependencies-0-2ea44f?style=flat-square)](#how-it-works)

**Your AI agent gets your real Firefox, with your logins, in a window of its own, while you keep working in yours.**

Vulpine is a **Firefox MCP server**: a Firefox add-on plus a local [Model Context Protocol](https://modelcontextprotocol.io/) server, for Claude Code and other MCP clients.

<a href="#quick-start"><img src="assets/btn-quickstart.svg" alt="Quick start" height="40"></a>&nbsp;
<a href="#tools"><img src="assets/btn-tools.svg" alt="Tools" height="40"></a>&nbsp;
<a href="#security-and-privacy"><img src="assets/btn-security.svg" alt="Security" height="40"></a>&nbsp;
<a href="#troubleshooting"><img src="assets/btn-troubleshooting.svg" alt="Troubleshooting" height="40"></a>

</div>

<p align="center"><img src="assets/demo.gif" alt="Claude Code using Firefox through Vulpine: open Wikipedia in a private window, search, and extract a table" width="90%"></p>
<p align="center"><sub>Real screenshots from one Vulpine session in a background private window.</sub></p>

## Why

Claude Code can browse with a built-in browser or with Claude in Chrome. If Firefox is the browser you actually live in, with your sessions, cookies and history, neither of those helps. Most Firefox MCP add-ons connect through a `localhost` WebSocket or HTTP port, which other local programs and sometimes web pages can reach.

Vulpine takes another route:

- **No network port.** Firefox starts the bridge itself through [native messaging](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/Native_messaging), and Claude reaches it over a Windows named pipe guarded by a per-user secret.
- **It stays out of your way.** Claude opens its own Firefox window behind yours, keeps its tabs in an orange "Claude" tab group and cleans them up when it's idle. The events it sends are built to work in a background window, so you keep the mouse and keyboard.
- **You stay in control.** A toolbar kill switch, a list of sites Claude may only read, a switch for `javascript_exec`, and a log of every command written outside Firefox.
- **No third-party code.** The add-on, the native host and the MCP server are plain JavaScript with no npm dependencies.

## Compared with other browser tools

| | Browser | Your logins and cookies | How the agent connects |
|---|---|---|---|
| **Vulpine** | Firefox, your everyday profile, in a window of its own | Yes | Native messaging and a named pipe; no network port |
| Playwright MCP | Starts its own browser (Chromium, Firefox or WebKit) | Not by default: a fresh profile | Drives the browser it launched |
| Chrome DevTools MCP | Chrome | Not by default: its own profile | Chrome DevTools Protocol |
| Claude in Chrome | Chrome | Yes | Chrome extension, Claude apps only |
| Browser MCP and similar extensions | Mostly Chrome | Yes | A localhost WebSocket or HTTP port |

Pick Vulpine if you live in Firefox and want the agent to work with your real sessions without taking over your screen. For clean, repeatable test runs, a launched browser like Playwright's is the better fit.

## Quick start

1. **Install the add-on** from [addons.mozilla.org](https://addons.mozilla.org/firefox/addon/vulpine/), or drag the signed `.xpi` from the [latest release](https://github.com/msevaroli/vulpine/releases/latest) into Firefox.
2. **Install the local companion** (the native host and the MCP server) in your own PowerShell window:

   ```powershell
   npx vulpine-mcp install
   ```

3. **Start a new Claude Code session** (open sessions don't load new MCP servers) and ask *"list my Firefox tabs"*. The toolbar badge shows **ON** once everything is connected.

**Other MCP clients** (Cursor, VS Code, Codex, Windsurf…): after step 2, add a stdio server that runs `npx vulpine-mcp serve`. For example, in an `mcp.json`:

```json
{ "mcpServers": { "firefox": { "command": "npx", "args": ["-y", "vulpine-mcp", "serve"] } } }
```

Run the command in a normal terminal. If it runs inside a sandboxed shell (some AI tool shells are), its registry entry can land where Firefox can't see it. See [Troubleshooting](#troubleshooting).

## How it works

```mermaid
flowchart TB
    subgraph CC["Claude Code"]
        S1["Session A"]
        S2["Session B"]
    end
    subgraph PC["Your Windows user"]
        M1["mcp/server.js<br/>(one per session)"]
        M2["mcp/server.js"]
        H["host/bridge.js<br/>native host"]
        LOG[("activity.jsonl")]
    end
    subgraph FF["Firefox"]
        X["Add-on<br/>extension/"]
        T["Claude's window<br/>one tab group per session"]
        U["Your windows and tabs"]
    end
    S1 -- "stdio (MCP)" --> M1
    S2 -- "stdio (MCP)" --> M2
    M1 -- "named pipe + token" --> H
    M2 -- "named pipe + token" --> H
    H -- "native messaging" --> X
    H -.-> LOG
    X -- "tabs, content scripts" --> T
    X -. "only when you ask" .-> U
```

| Part | What it does |
|---|---|
| `extension/` | The Vulpine add-on (Manifest V2, persistent background page). Runs every command, enforces the read-only list and the script switch, owns Claude's window and tab groups. |
| `host/bridge.js` | The native-messaging host Firefox starts. Relays between the named pipe `\\.\pipe\firefox-claude-bridge` and the add-on, checks the pipe token and writes the activity log. |
| `host/input.cs` | Optional real mouse and keyboard input (`trusted: true`), compiled on first use with the `csc.exe` that ships with Windows. |
| `mcp/server.js`, `mcp/tools.js` | A dependency-free MCP stdio server, one per Claude Code session, registered as `firefox`. It picks up a new add-on version without restarting the session. |
| `bin/vulpine.js` | The `npx vulpine-mcp` installer: copies the host and MCP server to `%LOCALAPPDATA%\Vulpine\app` and registers them. |
| `scripts/` | MCP registration, an optional permission allowlist for the read-only tools, and a release script for signing on addons.mozilla.org. |
| `test/` | An end-to-end test in a throwaway headless Firefox, and a live benchmark. |

## Tools

Claude sees these as `mcp__firefox__<name>`.

| Group | Tools |
|---|---|
| **Tabs and pages** | `tabs_list` · `tabs_create` (also `private: true` for a signed-out window) · `tabs_close` · `tabs_select` · `navigate` · `read_pages` (several pages at once) |
| **Reading** | `read_page` (outline with `ref_N` handles) · `find` · `get_page_text` (plain text or Markdown; also scrolls feeds and virtualized lists) · `extract` (repeating items as a table) · `screenshot` (viewport, one element, a region or the full page) |
| **Acting** | `click` · `hover` · `type` (key by key, or as a rich paste) · `key` · `scroll` · `drag` · `form_input` · `file_upload` (up to 10 MB) |
| **Files and data** | `download` (with your logins, into `Downloads\Claude downloads`) · `capture_responses` (keeps the JSON or CSV a page loads) · `javascript_exec` · `history_search` |
| **Debugging** | `read_console` · `read_network` (Claude's own tabs only) |
| **Flow** | `wait` (for text, a control, a selector or a URL, not a fixed sleep) · `batch` (up to 30 calls in one) · `for_each` · `recipe` (save and replay step lists) · `request_user` (hand a tab to you for a CAPTCHA, a 2FA code or a payment) |

Some behavior worth knowing:

- **Replies say what changed.** After `click`, `type`, `key`, `hover` and `form_input`, the reply lists dialogs, elements that appeared or went away, new console errors, failed requests and URL changes, which often saves a `read_page`.
- **Works in a background window.** Firefox fires no focus, blur or change events in an inactive window, so apps that save a field on blur would keep the old value. The add-on fires those events itself, in browser order, and finishes CSS transitions that a hidden window never paints.
- **Iframes and shadow roots.** `read_page`, `find` and `get_page_text` look into cross-origin iframes and closed shadow roots, and refs route actions into the right frame. Actions by `name` or `selector` try the page first, then its frames, and a file made in the frame Claude acted in is saved like one from the page.
- **Dialogs never block.** In Claude's tabs, `alert`, `confirm` and `prompt` are answered at once (dismissed by default, or as `dialog` says) and reported in the reply.
- **Actions wait for a condition.** `click`, `type`, `navigate` and the others take `wait_for: {text | gone_text | selector | name + role | url_contains | download}`, so Claude doesn't need fixed sleeps. A wait for a download stops early when the page's own request for it failed.

## Security and privacy

What the add-on can do, and what keeps it in check:

| | |
|---|---|
| **Permissions** | `<all_urls>` and `tabs` (read and act on pages), `history` (`history_search`), `nativeMessaging` (talk to the bridge), `tabGroups`, `webRequest` and `webRequestBlocking` (the network log and catching file downloads in Claude's tabs), `downloads`, `storage` (your settings) and `notifications` (hand-over prompts). |
| **Where data goes** | Page content goes only to the Claude Code session that asked for it on your PC, and from there into that conversation. The add-on and bridge send no telemetry and make no requests of their own. |
| **No network port** | Only this add-on's ID may start the native host. MCP servers connect over a named pipe and must present a random token stored in `%LOCALAPPDATA%\Vulpine\pipe-token`, readable only by your Windows user. The host proves it knows the token too, so a program that grabbed the pipe name first can't pose as the bridge. A program already running as you can still read that file. |
| **Kill switch** | The toolbar button pauses and resumes control. The badge shows **ON**, **OFF** (every command is refused) or **!** (bridge not connected). |
| **Read-only sites** | In the add-on's options you list sites where Claude may only read (outline, text, screenshots, downloads) and never click, type, fill forms, drag, upload or run scripts. `example.com` covers its subdomains. Only that options page can change the list: Claude can't open the add-on's pages or `about:` pages. |
| **Script switch** | `javascript_exec` can be allowed everywhere, only on local development sites (`localhost`, `127.0.0.1`, `*.test`, `*.localhost`), or nowhere. |
| **Your tabs** | Claude works in its own window. Your tabs are listed by `tabs_list`, and Claude is told to leave them alone unless you ask. Console and network capture and dialog handling run only in Claude's tabs. The 15-minute idle cleanup closes only tabs still in Claude's window, never yours. |
| **Passwords** | `type`, `form_input` and `key` refuse password fields, and `read_page` hides their values. |
| **Files** | `file_upload` refuses keys, `.env` files and credential stores. `download` refuses programs and scripts and marks files with the Mark of the Web, like a browser download. |
| **Activity log** | The native host writes one JSON line per command to `activity.jsonl` next to it (`%LOCALAPPDATA%\Vulpine\app\host` for an npx install), outside Firefox where no page can turn it off. Typed text, form values and scripts are logged by length only, and URLs without their query string. It rolls over at 5 MB. |

> [!IMPORTANT]
> A tool that drives your signed-in browser can do anything you can do there. Use the read-only list for sites where a wrong click costs money or can't be undone, and review Claude's action prompts. The installer offers to allowlist only the read-only tools; actions keep asking.

## Requirements

- Windows 10 or 11 (named pipes, the registry and `SendInput` are Windows-only for now)
- Firefox 128 or newer
- [Node.js](https://nodejs.org/) 22 or newer on `PATH`
- [Claude Code](https://docs.claude.com/en/docs/claude-code/overview)
- Optional, for `trusted: true` real input: .NET Framework 4 (`csc.exe`, included with Windows)

<details id="install-details">
<summary><b>Install details</b></summary>

<br>

**What `npx vulpine-mcp install` does** (per user, no admin rights needed):

1. Copies the native host and the MCP server to `%LOCALAPPDATA%\Vulpine\app` (npx's cache can be cleared at any time). Running it again updates them in place and keeps the activity log and saved recipes.
2. Writes the launcher `host\bridge.bat` and the native-messaging manifest, allowing only the add-on ID from `extension\manifest.json`, and registers it under `HKCU\Software\Mozilla\NativeMessagingHosts\firefox_claude_bridge`.
3. Adds the `firefox` MCP server to `~\.claude.json`, after backing it up to `~\.claude.json.bak-vulpine`. Skip with `--skip-mcp`.
4. Offers to add the read-only tools (`tabs_list`, `read_page`, `find`, `get_page_text`, `screenshot`, `read_console`, `read_network`, `wait`, `request_user`) to Claude Code's allowlist, plus a hook that lets a `batch` of only read-only steps run without a prompt. `--allow-read-only` says yes, `--skip-allow` skips the question.

Run it again after updating Node.js. `npx vulpine-mcp uninstall` removes the registry entry, the MCP server and the allowlist rules; it keeps `%LOCALAPPDATA%\Vulpine` (logs, recipes, pipe token). Remove the add-on itself in `about:addons`.

**Other MCP clients.** The server is a plain stdio MCP server: point your client at `node "%LOCALAPPDATA%\Vulpine\app\mcp\server.js"`. The installer's allowlist step is specific to Claude Code.

**From source** (for development: the bridge then runs straight from your clone):

```powershell
git clone https://github.com/msevaroli/vulpine.git
cd vulpine
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

`install.ps1` does the same registration for the clone and also packs the add-on into `dist\vulpine.zip`. `uninstall.ps1` undoes it.

**Other ways to install the add-on.** Release Firefox only keeps add-ons signed by Mozilla.

- *Quick try (gone when Firefox restarts):* open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on…** and pick `extension\manifest.json`.
- *Sign your own build:* an add-on ID belongs to one addons.mozilla.org account, so set your own `browser_specific_settings.gecko.id` in `extension\manifest.json` and re-run the installer. Then upload `dist\vulpine.zip` at <https://addons.mozilla.org/developers/> as an unlisted add-on ("On your own"). `scripts\release.ps1 -Unlisted` automates this with your own AMO API key in `%USERPROFILE%\.amo-api-key.json` (without `-Unlisted` it submits to the public listing).

**Private windows.** For `tabs_create {private: true}`, allow the add-on in private windows: `about:addons` → Vulpine → Run in Private Windows → Allow.

</details>

<details id="troubleshooting">
<summary><b>Troubleshooting</b></summary>

<br>

| Symptom | Fix |
|---|---|
| Badge shows **!**, or `No such native application firefox_claude_bridge` | The native host isn't registered where Firefox looks. Run `reg query HKCU\Software\Mozilla\NativeMessagingHosts /s` in your own terminal. If the key is missing, run `npx vulpine-mcp install` again from a normal PowerShell window, not from a sandboxed tool shell, and restart Firefox. |
| No `firefox` tools in Claude Code | Start a new session. Check that `~\.claude.json` has `mcpServers.firefox`, or run `npx vulpine-mcp install` again. |
| "The Vulpine add-on running in Firefox does not know …" | The MCP server is newer than the installed add-on. Update the add-on (`about:addons` → Check for Updates). |
| `Wrong bridge token` | Two processes see different `%LOCALAPPDATA%` folders (a sandboxed shell, for example). Start Claude Code and Firefox normally. |
| A click does nothing on one site | Some sites check `isTrusted`. Try `click` with `trusted: true`: it sends real OS input after 2 s without mouse or keyboard activity, then gives focus back. |
| Animations crawl in Claude's window | Firefox throttles covered windows. `tabs_select` brings Claude's window forward, or set `widget.windows.window_occlusion_tracking.enabled` to `false` in `about:config`; covered windows then render normally, at some CPU cost. |

</details>

<details>
<summary><b>Limits</b></summary>

<br>

- Windows only.
- Clicks and keys are synthetic DOM events unless you pass `trusted: true`. Most sites accept them, but Firefox blocks pop-ups opened from them; `click` then opens the pop-up's address as a new Claude tab.
- Firefox doesn't let add-ons script `about:` pages, the new-tab page, Mozilla's own sites or the PDF viewer. Screenshots still work there.
- `javascript_exec` runs in the content-script sandbox of the top frame. Reach page globals through `window.wrappedJSObject`.
- The add-on and the companion are versioned together. After an add-on update, run `npx vulpine-mcp install` again to update the companion.

</details>

<details>
<summary><b>Development</b></summary>

<br>

```powershell
node test/e2e.js        # headless Firefox on a throwaway profile, its own pipe: never touches your browser
node test/benchmark.js  # latency and output size per tool, in tabs of its own in your Firefox
```

`FCB_HEADFUL=1 node test/e2e.js` adds the real-input checks; they take over the mouse for a few seconds. Set `FIREFOX` if Firefox isn't in `C:\Program Files\Mozilla Firefox`. Set `BIDI_PORT` if port 9333 is taken (adb uses it).

</details>

## Privacy

Vulpine sends nothing to the developer or any third party. See [PRIVACY.md](PRIVACY.md).

## License

[MIT](LICENSE) © 2026 Matheus Sevaroli

Not affiliated with Mozilla or Anthropic. Firefox is a trademark of the Mozilla Foundation; Claude is a trademark of Anthropic.
