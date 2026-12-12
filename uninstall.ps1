# Removes the native-messaging registration and the "firefox" MCP server entry.
# Remove the add-on itself from Firefox at about:addons.
$ErrorActionPreference = 'Stop'
$key = 'HKCU:\Software\Mozilla\NativeMessagingHosts\firefox_claude_bridge'
if (Test-Path $key) { Remove-Item $key -Force; Write-Host "Removed $key" }
& (Get-Command node).Source (Join-Path $PSScriptRoot 'scripts\register-mcp.js') --remove
