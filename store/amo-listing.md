# addons.mozilla.org listing

Listing text for addons.mozilla.org. `scripts\release.ps1 -Listed` sends it through AMO's API from `store/amo-metadata.json` (summary, description, category, links, license, reviewer notes); keep the two files in sync. Paste by hand in the developer hub only what the API doesn't take: the privacy policy and screenshots.

## Name

Vulpine – AI agent bridge

## Summary (max 250 characters)

Lets AI agents like Claude Code use your real Firefox, with your logins, in a window of their own while you keep working. Talks to a small local program over native messaging: no network port. Windows only.

## Category

Web Development

## Description

AMO renders a limited Markdown here (bold, inline code, lists; bare URLs become links) and escapes HTML.

Vulpine connects Firefox to AI agents that run on your PC, such as Claude Code, through the Model Context Protocol (MCP). The agent can open tabs, read pages, click, type, fill forms, take screenshots, download files with your logins and hand a tab back to you for a CAPTCHA or a payment, all inside its own Firefox window that stays behind yours.

**This add-on needs its local companion.** After installing it, run this once in PowerShell (Node.js 22+ required):

`npx vulpine-mcp install`

That registers a small native-messaging host and the MCP server for your user, with no admin rights. Source code and docs: https://github.com/msevaroli/vulpine

**Built to stay out of your way**

- The agent works in its own window and tab group, and its idle tabs are closed after 15 minutes. Your own tabs are never closed.
- Its clicks and typing are built to work in a background window, so you keep your mouse and keyboard.
- Page dialogs in the agent's tabs never freeze it.

**You stay in control**

- The toolbar button pauses the agent completely (the badge shows ON or OFF).
- The options page lists sites where the agent may only read, and decides where it may run scripts: everywhere, only on local development sites, or nowhere.
- Password fields are refused, and their values are hidden from page reads.
- Every command is written to a local activity log outside Firefox.

**Private by design**

- No network port: Firefox starts the companion itself, and agents authenticate to it with a per-user secret.
- No telemetry and no servers of its own. Page data goes only to the agent you run on your PC. What that agent does with it is up to the agent (Claude Code sends it to Anthropic as part of your conversation). Privacy policy: https://github.com/msevaroli/vulpine/blob/main/PRIVACY.md

**Requirements:** Windows 10 or 11, Firefox 128+, Node.js 22+, and an MCP client such as Claude Code.

Not affiliated with Anthropic or Mozilla.

## Privacy policy

Paste the contents of `PRIVACY.md`.

## Notes to reviewer

Vulpine is the client half of a local automation bridge for AI agents. It does nothing without its native-messaging host (`firefox_claude_bridge`), which the user installs with `npx vulpine-mcp install`. The full source of the host and the MCP server is in the repository above and in the npm package `vulpine-mcp`.

Why each permission is needed:
- `<all_urls>`, `tabs`: read and operate the pages the agent works on (content scripts are injected only when a tool runs).
- `nativeMessaging`: the only channel to the local host.
- `history`: the `history_search` tool, called only when the user asks the agent about their history.
- `webRequest`, `webRequestBlocking`: the per-tab network log of the agent's own tabs, and cancelling file downloads in the agent's tabs so no Save dialog opens on the user's screen (the host saves the file instead).
- `downloads`: taking downloads that a click starts in the agent's tabs out of Firefox's download manager.
- `tabGroups`: keeping the agent's tabs in their own group.
- `storage`: the user's settings (read-only sites, script switch).
- `notifications`: telling the user when the agent hands them a tab (CAPTCHA, 2FA, payment).

No code is minified or generated; the files in the package are the source. `data_collection_permissions` declares `browsingActivity` and `websiteContent` because page content and addresses are passed to the user's local AI agent.

To test: on Windows with Node.js 22+, run `npx vulpine-mcp install --skip-allow`, start Claude Code (or any MCP client pointed at the registered `firefox` server) and ask it to list the open tabs. The toolbar badge shows ON once the host is connected.
