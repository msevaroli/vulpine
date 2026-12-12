# Vulpine privacy policy

*Last updated: 2026-12-12*

Vulpine is a Firefox add-on plus two small programs that run on your own PC: a native-messaging host and an MCP server. Together they let an AI agent that you run, such as Claude Code, read and operate web pages in your Firefox.

## What Vulpine collects

**Nothing is sent to the developer or to any third party by Vulpine.** The add-on and the local programs have no analytics, no telemetry, no crash reporting and no remote server of their own.

## What Vulpine handles, and where it goes

When your AI agent calls a Vulpine tool, the add-on reads what that tool asks for and passes it over native messaging to the host on your PC. The host hands it to the agent's local MCP server. Depending on the tool, that can be:

- page content: text, an outline of the page, screenshots, form fields (never password values), console messages and the list of network requests of the agent's own tabs;
- tab titles and addresses (`tabs_list`);
- your browsing history, only when the agent calls `history_search`;
- files you or the agent download or upload through the tools.

What happens to that data next is decided by the AI agent you use. For example, Claude Code sends tool results to Anthropic as part of your conversation, under Anthropic's own terms and privacy policy. Vulpine doesn't control that, so only connect agents you trust with what you let them read.

## What stays on your PC

- **Activity log:** the host writes one line per command to `activity.jsonl` in its own folder. Typed text, form values and scripts are recorded by length only, and URLs without their query string. It never leaves your PC, and you can delete it at any time.
- **Settings:** your read-only site list and the `javascript_exec` setting are kept in the add-on's local storage.
- **Pipe token:** a random secret in `%LOCALAPPDATA%\Vulpine\pipe-token`, used only to authenticate the MCP server to the host.
- **Saved recipes and files:** step lists the agent saves (`recipe`) and the files it downloads stay in local folders.

## Your controls

- The toolbar button pauses the agent completely.
- The options page lists sites where the agent may only read, and controls where `javascript_exec` may run.
- Uninstalling (`npx vulpine-mcp uninstall`, then removing the add-on in `about:addons`) stops everything. Delete `%LOCALAPPDATA%\Vulpine` to remove the logs and saved data.

## Contact

Questions or concerns: open an issue at <https://github.com/msevaroli/vulpine/issues>.
