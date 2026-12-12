# Sets up the Vulpine for the current Windows user.
#  1. writes host\bridge.bat and the native-messaging manifest
#  2. registers the manifest under HKCU so Firefox can start the bridge
#  3. registers the "firefox" MCP server in Claude Code's user config (skip with -SkipMcp)
#  4. offers to allow the read-only tools without approval prompts (-AllowReadOnly: yes, -SkipAllow: no)
#  5. packs the extension into dist\vulpine.zip (for AMO signing)
# Re-run it after moving the folder or updating Node.

param([switch]$SkipMcp, [switch]$AllowReadOnly, [switch]$SkipAllow)
$ErrorActionPreference = 'Stop'

$root = $PSScriptRoot
$hostDir = Join-Path $root 'host'
$node = (Get-Command node -ErrorAction Stop).Source
$utf8 = New-Object System.Text.UTF8Encoding $false

# 1. launcher + manifest
$bat = Join-Path $hostDir 'bridge.bat'
[IO.File]::WriteAllText($bat, "@echo off`r`n`"$node`" `"%~dp0bridge.js`" %*`r`n", [Text.Encoding]::ASCII)

# Only the add-on with the ID in extension\manifest.json may start the bridge.
# To sign your own build, change that ID (an AMO add-on ID belongs to one account) and re-run this.
$extId = (Get-Content (Join-Path $root 'extension\manifest.json') -Raw | ConvertFrom-Json).browser_specific_settings.gecko.id
$manifestPath = Join-Path $hostDir 'firefox_claude_bridge.json'
$manifest = [ordered]@{
  name               = 'firefox_claude_bridge'
  description        = 'Bridge between Claude Code and Firefox'
  path               = $bat
  type               = 'stdio'
  allowed_extensions = @($extId)
}
[IO.File]::WriteAllText($manifestPath, ($manifest | ConvertTo-Json), $utf8)
Write-Host "Native host manifest: $manifestPath"

# 2. registry (per user, no admin needed)
$key = 'HKCU:\Software\Mozilla\NativeMessagingHosts\firefox_claude_bridge'
New-Item -Path $key -Value $manifestPath -Force | Out-Null
Write-Host "Registered native host in $key"

# 3. Claude Code MCP server
if (-not $SkipMcp) {
  & $node (Join-Path $root 'scripts\register-mcp.js')
}

# 4. permission allowlist for the read-only tools (asks first)
$allowJs = Join-Path $root 'scripts\allow-tools.js'
if (-not $SkipMcp -and -not $SkipAllow) {
  & $node $allowJs --check | Out-Null
  if ($LASTEXITCODE -eq 1) {
    $yes = $AllowReadOnly
    if (-not $yes -and [Environment]::UserInteractive) {
      Write-Host ''
      Write-Host 'Claude Code asks before every Firefox tool call that is not allowlisted, and those prompts'
      Write-Host 'are most of the wait in practice. Allow the read-only ones without asking?'
      Write-Host '  tabs_list, read_page, find, get_page_text, screenshot, read_console, read_network, wait, request_user'
      Write-Host '  (clicks, typing, navigation, javascript_exec, uploads and history_search keep asking)'
      $answer = Read-Host 'Allow them? [y/N]'
      $yes = $answer -match '^(y|yes|s|sim)$'
    }
    if ($yes) { & $node $allowJs } else { Write-Host "Left the allowlist as it is (later: node `"$allowJs`")." }
  }
}

# 5. extension zip (forward-slash paths, as AMO requires)
$dist = Join-Path $root 'dist'
New-Item -ItemType Directory -Force $dist | Out-Null
$zip = Join-Path $dist 'vulpine.zip'
if (Test-Path $zip) { Remove-Item $zip -Force }
& tar.exe -a -c -f $zip -C (Join-Path $root 'extension') @(Get-ChildItem (Join-Path $root 'extension') -Name | Where-Object { $_ -notlike '.*' })
Write-Host "Extension package: $zip"

Write-Host ''
Write-Host 'Next: load the extension in Firefox (see README.md), then restart Claude Code sessions to get the firefox tools.'
