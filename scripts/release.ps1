# One-command release of the Vulpine add-on:
#  1. raises the patch version in extension\manifest.json (0.1.1 -> 0.1.2),
#     or sets -Version x.y.z, or keeps it with -NoBump
#  2. checks the add-on with Mozilla's linter and rebuilds dist\vulpine.zip
#  3. submits it to the public listing on addons.mozilla.org (with the listing text from
#     store\amo-metadata.json), waits for Mozilla's approval and downloads the signed .xpi
#     into dist\ (-Unlisted signs a private version instead, which AMO users never get)
#  4. opens the .xpi in Firefox, which asks you to confirm the update
#  package.json and server.json get the same version (then "npm publish", and "mcp-publisher publish" for the MCP Registry).
#
# Needs an addons.mozilla.org API key in %USERPROFILE%\.amo-api-key.json:
#   { "issuer": "user:12345:67", "secret": "..." }
# Create it at https://addons.mozilla.org/en-US/developers/addon/api/key/ and keep it
# private: it can publish add-ons under your account.
#
#   scripts\release.ps1              bump, check, submit to the public listing, install
#   scripts\release.ps1 -Notes "..."  release notes shown on AMO (default: a link to the GitHub release)
#   scripts\release.ps1 -Unlisted    sign a private (unlisted) version instead: only for direct .xpi installs
#                                    (the public listing is the default from 0.1.49 on; -Listed is still accepted)
#   scripts\release.ps1 -NoBump      sign the current version again (after a failed run)
#   scripts\release.ps1 -SkipSign    bump nothing, only check and build the zip
#   scripts\release.ps1 -Resume      upload nothing: ask Mozilla whether the current version is approved
#                                    and, if so, download the signed .xpi and install it (after
#                                    "Approval: timeout exceeded"; -NoBump would upload the same version
#                                    again, which Mozilla refuses)

param(
  [string]$Version,
  [switch]$NoBump,
  [switch]$SkipSign,
  [switch]$Resume,
  [switch]$NoInstall,
  [switch]$Listed,     # the default now; kept so old commands still work
  [switch]$Unlisted,
  [string]$Notes,
  [int]$WaitMinutes = 30
)
$ErrorActionPreference = 'Stop'

$root = Split-Path $PSScriptRoot -Parent
$ext = Join-Path $root 'extension'
$dist = Join-Path $root 'dist'
$manifestPath = Join-Path $ext 'manifest.json'
$credPath = Join-Path $env:USERPROFILE '.amo-api-key.json'
$webExt = 'web-ext@10.8.0'   # Mozilla's tool, pinned
$firefox = 'C:\Program Files\Mozilla Firefox\firefox.exe'

function Step($msg) { Write-Host "`n== $msg" -ForegroundColor Cyan }

# ---- credentials (checked first, before anything changes)
if (-not $SkipSign) {
  if (-not (Test-Path $credPath)) {
    throw "No API key file at $credPath. Create a key at https://addons.mozilla.org/en-US/developers/addon/api/key/ and save it there as { `"issuer`": `"...`", `"secret`": `"...`" }."
  }
  $cred = Get-Content $credPath -Raw | ConvertFrom-Json
  if (-not $cred.issuer -or -not $cred.secret -or $cred.issuer -like 'PASTE*' -or $cred.secret -like 'PASTE*') {
    throw "Fill in issuer and secret in $credPath (from https://addons.mozilla.org/en-US/developers/addon/api/key/)."
  }
}

# ---- version
$text = [IO.File]::ReadAllText($manifestPath)
$m = [regex]::Match($text, '"version":\s*"(\d+)\.(\d+)\.(\d+)"')
if (-not $m.Success) { throw "No x.y.z version found in $manifestPath" }
$old = '{0}.{1}.{2}' -f $m.Groups[1].Value, $m.Groups[2].Value, $m.Groups[3].Value
if ($Listed -and $Unlisted) { throw 'Pass -Listed or -Unlisted, not both.' }
if ($Resume -and $Version) { throw '-Resume works on the version in the manifest; do not pass -Version with it.' }
if ($Version) { $new = $Version }
elseif ($NoBump -or $SkipSign -or $Resume) { $new = $old }
else { $new = '{0}.{1}.{2}' -f $m.Groups[1].Value, $m.Groups[2].Value, ([int]$m.Groups[3].Value + 1) }
if ($new -ne $old) {
  $text = $text.Replace($m.Value, '"version": "' + $new + '"')
  [IO.File]::WriteAllText($manifestPath, $text, (New-Object System.Text.UTF8Encoding $false))
  # package.json (the npm installer) carries the same version
  $pkgPath = Join-Path $root 'package.json'
  if (Test-Path $pkgPath) {
    $pkg = [IO.File]::ReadAllText($pkgPath)
    $pkg = ([regex]'"version":\s*"[^"]+"').Replace($pkg, '"version": "' + $new + '"', 1)
    [IO.File]::WriteAllText($pkgPath, $pkg, (New-Object System.Text.UTF8Encoding $false))
  }
  # server.json (the MCP Registry entry) too: its own version and the npm package's
  $srvPath = Join-Path $root 'server.json'
  if (Test-Path $srvPath) {
    $srv = ([regex]'"version":\s*"[^"]+"').Replace([IO.File]::ReadAllText($srvPath), '"version": "' + $new + '"')
    [IO.File]::WriteAllText($srvPath, $srv, (New-Object System.Text.UTF8Encoding $false))
  }
  Write-Host "Version $old -> $new"
} else {
  Write-Host "Version $new"
}

# ---- resume: the version is already on addons.mozilla.org, only fetch it
if ($Resume) {
  $idm = [regex]::Match($text, '"id":\s*"([^"]+)"')
  if (-not $idm.Success) { throw "No add-on id found in $manifestPath" }
  $b64 = { param([byte[]]$b) [Convert]::ToBase64String($b).TrimEnd('=').Replace('+', '-').Replace('/', '_') }
  $utf8 = [Text.Encoding]::UTF8
  $now = [int][Math]::Floor(([DateTime]::UtcNow - [DateTime]'1970-01-01').TotalSeconds)
  $head = & $b64 $utf8.GetBytes('{"alg":"HS256","typ":"JWT"}')
  $body = & $b64 $utf8.GetBytes((@{ iss = $cred.issuer; jti = [guid]::NewGuid().ToString(); iat = $now; exp = $now + 240 } | ConvertTo-Json -Compress))
  $hmac = New-Object System.Security.Cryptography.HMACSHA256 (, $utf8.GetBytes($cred.secret))
  $auth = @{ Authorization = "JWT $head.$body." + (& $b64 $hmac.ComputeHash($utf8.GetBytes("$head.$body"))) }
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  Step "Asking addons.mozilla.org about version $new"
  $api = 'https://addons.mozilla.org/api/v5/addons/addon/' + [uri]::EscapeDataString($idm.Groups[1].Value) + "/versions/v$new/"
  try { $v = Invoke-RestMethod -Uri $api -Headers $auth }
  catch { throw "Mozilla did not return version $new ($($_.Exception.Message)). If it was never uploaded, run scripts\release.ps1 -NoBump." }
  Write-Host "Status: $($v.file.status)"
  if ($v.file.status -ne 'public') {
    Write-Host 'Not approved yet ("unreviewed" means it is waiting for review). Nothing was downloaded; run scripts\release.ps1 -Resume again later.' -ForegroundColor Yellow
    return
  }
  New-Item -ItemType Directory -Force $dist | Out-Null
  $xpiPath = Join-Path $dist "vulpine-$new.xpi"
  Invoke-WebRequest -Uri $v.file.url -Headers $auth -OutFile $xpiPath -UseBasicParsing
  Write-Host "Signed: $xpiPath"
  if ($NoInstall) { return }
  Step 'Opening it in Firefox: click Add (or Update) in the prompt'
  & $firefox $xpiPath
  return
}

# ---- check + zip
Step 'Checking the add-on with Mozilla''s linter'
& npx --yes $webExt lint --source-dir $ext
if ($LASTEXITCODE -ne 0) { throw 'The linter found errors (see above). Nothing was signed.' }

Step 'Building dist\vulpine.zip'
New-Item -ItemType Directory -Force $dist | Out-Null
$zip = Join-Path $dist 'vulpine.zip'
if (Test-Path $zip) { Remove-Item $zip -Force }
& tar.exe -a -c -f $zip -C $ext @(Get-ChildItem $ext -Name | Where-Object { $_ -notlike '.*' })  # every file of the add-on
Write-Host $zip
if ($SkipSign) { Write-Host "`nSkipped signing (-SkipSign)."; return }

# ---- sign (the key goes to web-ext through environment variables only for this call)
Step "Signing version $new on addons.mozilla.org (waits up to $WaitMinutes min for approval)"
$started = Get-Date
$env:WEB_EXT_API_KEY = $cred.issuer
$env:WEB_EXT_API_SECRET = $cred.secret
try {
  if ($Unlisted) { $channelArgs = @('--channel', 'unlisted') }
  else {
    # the listing text, plus this version's release notes, in a copy under dist\ (git-ignored)
    $meta = [IO.File]::ReadAllText((Join-Path $root 'store\amo-metadata.json')) | ConvertFrom-Json
    $text = if ($Notes) { $Notes } else { "Changes: https://github.com/msevaroli/vulpine/releases/tag/v$new" }
    $meta.version | Add-Member -NotePropertyName release_notes -NotePropertyValue ([pscustomobject]@{ 'en-US' = $text }) -Force
    $metaPath = Join-Path $dist "amo-metadata-$new.json"
    [IO.File]::WriteAllText($metaPath, ($meta | ConvertTo-Json -Depth 8), (New-Object System.Text.UTF8Encoding $false))
    $channelArgs = @('--channel', 'listed', '--amo-metadata', $metaPath)
  }
  & npx --yes $webExt sign --source-dir $ext --artifacts-dir $dist @channelArgs --approval-timeout ($WaitMinutes * 60000)
  $code = $LASTEXITCODE
} finally {
  Remove-Item Env:WEB_EXT_API_KEY, Env:WEB_EXT_API_SECRET -ErrorAction SilentlyContinue
}
if ($code -ne 0) {
  throw "Signing failed (see above). The manifest now says $new. If the message is 'Approval: timeout exceeded', the upload worked: run scripts\release.ps1 -Resume later. Otherwise fix the problem and run scripts\release.ps1 -NoBump."
}
$xpi = Get-ChildItem $dist -Filter *.xpi | Where-Object { $_.LastWriteTime -ge $started } | Sort-Object LastWriteTime | Select-Object -Last 1
if (-not $xpi) { throw 'Signing reported success but no new .xpi appeared in dist\.' }
Write-Host "Signed: $($xpi.FullName)"

# ---- install
if ($NoInstall) { return }
Step 'Opening it in Firefox: click Add (or Update) in the prompt'
& $firefox $xpi.FullName
Write-Host ("`nClaude sessions that are already open pick up the new tools on their next Firefox call once the update is installed " +
  "(their MCP server reloads mcp\tools.js; servers from 0.1.21 on). Sessions started before 0.1.21 need /mcp reconnect or a restart.")
