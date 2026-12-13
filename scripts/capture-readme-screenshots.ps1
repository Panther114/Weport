# Capture README screenshots from the user's real Weport configuration without
# exposing personal information. The app runs on a temporary clone of the
# profile in WEPORT_REAL_SCREENSHOT mode:
#   - electron/screenshot/readmeRedaction.ts rewrites names (pseudonyms) and
#     message / Moments / note text (neutral sentences) in the main process
#     before any data reaches the renderer;
#   - the renderer applies an adaptive glass blur to every content image
#     (avatars, chat images, Moments media, stickers, video covers) and sweeps
#     remaining real names, WeChat IDs and the home directory before each frame.
# The window is never shown (hidden + off-screen), background services that
# write to WeChat data or open ports are disabled, and the clone is deleted
# afterwards.
#
# Two steps, so that exactly the reviewed images are published:
#   1. (default) capture into $OutputDir (.readme-shots/, gitignored) for review;
#   2. -Publish: copy the README images from $OutputDir to docs/screenshots
#      without capturing again.
# npm run screenshots:readme / screenshots:readme:publish wrap both steps; the
# first also runs `vite build`, because the redaction code lives in the source
# tree and the default target is the development build.
[CmdletBinding()]
param(
  [string]$Executable = "",
  [string]$ProjectRoot = "",
  [string]$SourceUserDataDir = (Join-Path $env:APPDATA "Weport"),
  [string]$UserDataDir = (Join-Path $env:TEMP ("weport-readme-profile-" + [guid]::NewGuid().ToString('N'))),
  [string]$OutputDir = "",
  [string]$DocsDir = "",
  # Publish the reviewed images in $OutputDir to docs/screenshots; no capture.
  [switch]$Publish
)

$ErrorActionPreference = 'Stop'
# $PSScriptRoot is empty inside a [CmdletBinding()] parameter default under
# `powershell -File`, which used to resolve the root to the drive root.
if (-not $ProjectRoot) { $ProjectRoot = Split-Path -Parent $PSScriptRoot }
if (-not $OutputDir) { $OutputDir = Join-Path $ProjectRoot ".readme-shots" }
if (-not $DocsDir) { $DocsDir = Join-Path $ProjectRoot "docs\screenshots" }

# App capture name -> README asset name. Every entry is referenced by README.md
# (popup.png also by docs/agents/ui-surfaces.md).
$mapping = [ordered]@{
  'reader.png' = 'reader.png'
  'search.png' = 'search.png'
  'export.png' = 'export.png'
  'archive.png' = 'archive.png'
  'poster.png' = 'poster.png'
  'ai.png' = 'ai.png'
  'webot.png' = 'webot.png'
  'webot-notes.png' = 'webot-notes.png'
  'sns.png' = 'sns.png'
  'analytics-hub.png' = 'analytics.png'
  'weclone.png' = 'weclone.png'
  'notifications.png' = 'notifications.png'
  'antirecall.png' = 'antirecall.png'
  'settings.png' = 'settings.png'
  'diagnostics.png' = 'diagnostics.png'
  'settings-storage.png' = 'settings-storage.png'
  'popup.png' = 'popup.png'
}

if ($Publish) {
  $missing = @($mapping.Keys | Where-Object { -not (Test-Path -LiteralPath (Join-Path $OutputDir $_) -PathType Leaf) })
  if ($missing.Count -gt 0) {
    throw "Reviewed captures are missing in ${OutputDir}: $($missing -join ', '). Run: npm run screenshots:readme"
  }
  New-Item -ItemType Directory -Force -Path $DocsDir | Out-Null
  foreach ($entry in $mapping.GetEnumerator()) {
    Copy-Item -LiteralPath (Join-Path $OutputDir $entry.Key) -Destination (Join-Path $DocsDir $entry.Value) -Force
    Write-Output "  $($entry.Key) -> docs/screenshots/$($entry.Value)"
  }
  Write-Output "Published $($mapping.Count) reviewed images to $DocsDir"
  exit 0
}

$ProjectRootArg = $null
if (-not $Executable) {
  # Default: the development build, which always contains the current redaction layer.
  $Executable = Join-Path $ProjectRoot "node_modules\electron\dist\electron.exe"
  $ProjectRootArg = $ProjectRoot
  if (-not (Test-Path -LiteralPath (Join-Path $ProjectRoot "dist-electron\main.js"))) {
    throw "dist-electron\main.js is missing. Run: npx vite build --config vite.config.mts"
  }
}

if (-not (Test-Path -LiteralPath $SourceUserDataDir -PathType Container)) {
  throw "Source Weport profile was not found: $SourceUserDataDir"
}
$sourceConfig = Join-Path $SourceUserDataDir 'Weport-config.json'
if (-not (Test-Path -LiteralPath $sourceConfig -PathType Leaf)) {
  throw "Weport-config.json was not found in the source profile: $SourceUserDataDir"
}

New-Item -ItemType Directory -Force -Path $UserDataDir | Out-Null
New-Item -ItemType Directory -Force -Path $OutputDir | Out-Null
Get-ChildItem -LiteralPath $OutputDir -File -ErrorAction SilentlyContinue |
  ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue }

# Copy only state needed to render the real account. Caches, lock files, logs,
# cookies, and the original profile directory stay out of the clone.
Copy-Item -LiteralPath $sourceConfig -Destination (Join-Path $UserDataDir 'Weport-config.json') -Force
# Chromium keeps the DPAPI-wrapped Safe Storage key in Local State; without it the
# clone cannot decrypt the copied "safe:" values (database key, provider keys).
$sourceLocalState = Join-Path $SourceUserDataDir 'Local State'
if (Test-Path -LiteralPath $sourceLocalState -PathType Leaf) {
  Copy-Item -LiteralPath $sourceLocalState -Destination (Join-Path $UserDataDir 'Local State') -Force
}
foreach ($dataDir in @('webot', 'weclone', 'annotations', 'search-index')) {
  $sourceData = Join-Path $SourceUserDataDir $dataDir
  if (Test-Path -LiteralPath $sourceData -PathType Container) {
    Copy-Item -LiteralPath $sourceData -Destination $UserDataDir -Recurse -Force
  }
}
$sourceConfigBackup = Join-Path $SourceUserDataDir 'Weport-config.json.bak'
if (Test-Path -LiteralPath $sourceConfigBackup -PathType Leaf) {
  Copy-Item -LiteralPath $sourceConfigBackup -Destination (Join-Path $UserDataDir 'Weport-config.json.bak') -Force
}
$sourceAiDir = Join-Path $SourceUserDataDir 'weport-ai'
if (Test-Path -LiteralPath $sourceAiDir -PathType Container) {
  $targetAiDir = Join-Path $UserDataDir 'weport-ai'
  New-Item -ItemType Directory -Force -Path $targetAiDir | Out-Null
  $sourceAiIndex = Join-Path $sourceAiDir 'index.json'
  if (Test-Path -LiteralPath $sourceAiIndex -PathType Leaf) {
    Copy-Item -LiteralPath $sourceAiIndex -Destination (Join-Path $targetAiDir 'index.json') -Force
  }
  $sourceAiSessions = Join-Path $sourceAiDir 'sessions'
  if (Test-Path -LiteralPath $sourceAiSessions -PathType Container) {
    Copy-Item -LiteralPath $sourceAiSessions -Destination $targetAiDir -Recurse -Force
  }
}

Add-Type -AssemblyName System.Drawing
function Assert-ImageHasContent([string]$Path, [string]$Label) {
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
    throw "$Label was not captured: $Path"
  }
  $bmp = New-Object System.Drawing.Bitmap $Path
  try {
    if ($bmp.Width -lt 50 -or $bmp.Height -lt 50) {
      throw "$Label is too small ($($bmp.Width)x$($bmp.Height))"
    }
    $sum = 0.0
    $sumSq = 0.0
    $n = 0
    for ($x = 0; $x -lt $bmp.Width; $x += 4) {
      for ($y = 0; $y -lt $bmp.Height; $y += 4) {
        $c = $bmp.GetPixel($x, $y)
        $v = [int]$c.R * 0.3 + [int]$c.G * 0.59 + [int]$c.B * 0.11
        $sum += $v
        $sumSq += $v * $v
        $n++
      }
    }
    $mean = $sum / [Math]::Max(1, $n)
    $variance = ($sumSq / [Math]::Max(1, $n)) - ($mean * $mean)
    $stddev = [Math]::Sqrt([Math]::Max(0.0, $variance))
    if ($stddev -lt 8.0) {
      throw "$Label appears blank (stddev=$([Math]::Round($stddev, 2)))"
    }
    Write-Output "  [ok] $Label $($bmp.Width)x$($bmp.Height), stddev=$([Math]::Round($stddev, 2))"
  } finally {
    $bmp.Dispose()
  }
}

$appOut = Join-Path $OutputDir 'app.stdout.log'
$appErr = Join-Path $OutputDir 'app.stderr.log'
$fatalLog = Join-Path $OutputDir 'fatal.log'
$process = $null
$cloneCreated = $true
try {
  $env:WEPORT_SCREENSHOT_POPUP = '1'
  $env:WEPORT_REAL_SCREENSHOT = '1'
  $env:WEPORT_SCREENSHOT_OUT = $OutputDir
  $env:WEPORT_PROBE_OFFSCREEN = '1'
  $env:WEPORT_FATAL_LOG = $fatalLog
  Remove-Item Env:ELECTRON_NO_ATTACH_CONSOLE -ErrorAction SilentlyContinue

  Write-Output "Launching real-profile screenshot capture with $Executable"
  Write-Output "Using isolated profile clone: $UserDataDir"
  $processArgs = if ($ProjectRootArg) { @($ProjectRootArg, "--user-data-dir=$UserDataDir") } else { @("--user-data-dir=$UserDataDir") }
  $process = Start-Process -FilePath $Executable -ArgumentList $processArgs `
    -WindowStyle Hidden -PassThru -RedirectStandardOutput $appOut -RedirectStandardError $appErr
  if (-not $process.WaitForExit(900000)) {
    Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue
    throw "Real-profile screenshot capture timed out after 900 seconds. See $OutputDir"
  }
  $exitCode = $process.ExitCode
  if ($null -eq $exitCode) {
    # Electron can force-exit after app.exit while PowerShell still reports a
    # null Process.ExitCode. The completion marker is emitted only after all
    # captures and service shutdown have finished.
    $stdout = Get-Content -LiteralPath $appOut -Raw -ErrorAction SilentlyContinue
    $exitCode = if ($stdout -match 'forcing process\.exit') { 0 } else { -1 }
  }
  if ($exitCode -ne 0) {
    $stdoutTail = (Get-Content -LiteralPath $appOut -ErrorAction SilentlyContinue | Select-Object -Last 40) -join "`n"
    $stderrTail = (Get-Content -LiteralPath $appErr -ErrorAction SilentlyContinue | Select-Object -Last 20) -join "`n"
    Write-Output '--- app.stdout.log (tail) ---'
    Write-Output $stdoutTail
    Write-Output '--- app.stderr.log (tail) ---'
    Write-Output $stderrTail
    throw "Real-profile screenshot capture exited with code $exitCode."
  }

  $privacyLines = Select-String -LiteralPath $appOut -Pattern '^\[privacy\]' -ErrorAction SilentlyContinue
  if ($privacyLines) { $privacyLines | ForEach-Object { Write-Output "  $($_.Line)" } }
  $missing = @()
  foreach ($entry in $mapping.GetEnumerator()) {
    $source = Join-Path $OutputDir $entry.Key
    if (-not (Test-Path -LiteralPath $source -PathType Leaf)) { $missing += $entry.Key; continue }
    Assert-ImageHasContent $source $entry.Key
  }
  if ($missing.Count -gt 0) { Write-Warning "Not captured: $($missing -join ', ')" }
  Write-Output "Captures for review: $OutputDir"
  Write-Output "Review every image, then run: npm run screenshots:readme:publish"
} finally {
  Remove-Item Env:WEPORT_SCREENSHOT_POPUP -ErrorAction SilentlyContinue
  Remove-Item Env:WEPORT_REAL_SCREENSHOT -ErrorAction SilentlyContinue
  Remove-Item Env:WEPORT_SCREENSHOT_OUT -ErrorAction SilentlyContinue
  Remove-Item Env:WEPORT_PROBE_OFFSCREEN -ErrorAction SilentlyContinue
  Remove-Item Env:WEPORT_FATAL_LOG -ErrorAction SilentlyContinue

  if ($cloneCreated -and (Test-Path -LiteralPath $UserDataDir)) {
    $tempRoot = ([IO.Path]::GetFullPath($env:TEMP)).TrimEnd('\') + '\'
    $cloneFull = [IO.Path]::GetFullPath($UserDataDir)
    if ($cloneFull.StartsWith($tempRoot, [StringComparison]::OrdinalIgnoreCase)) {
      Remove-Item -LiteralPath $cloneFull -Recurse -Force -ErrorAction SilentlyContinue
    } else {
      Write-Warning "Refusing to remove profile clone outside TEMP: $cloneFull"
    }
  }
}
