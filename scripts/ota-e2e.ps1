<#
.SYNOPSIS
  End-to-end test of the over-the-air update on this machine.

.DESCRIPTION
  Builds "OpenVoice OTA Test" twice (90.0.0 and 90.0.1), signed with a throwaway
  key, installs the first under .build\ota-e2e and drives it through:

    1. offline        no server: the background check stays quiet, a manual one reports it
    2. bad signature  the served installer is altered: it must be refused
    3. good update    download, install, restart into 90.0.1

  then uninstalls it. Load your build environment first
  (CARGO_TARGET_DIR set, nothing under C:) and quit OpenVoice.

  The test build shares nothing with a real install: its own product name,
  identifier, binary name and install folder. It does share one thing in the
  code, the data folder name %APPDATA%\OpenVoice, so it is only ever started
  from here, with APPDATA redirected. Never start it by hand.

  Screenshots of the banner and Settings > Updates land in .build\ota-e2e\shots.
  Manual (run with -Pause): look at them, and try Later, Skip this version, and
  Install during a dictation (needs a model).

.PARAMETER SkipBuild
  Reuse the installers from the previous run.

.PARAMETER Pause
  Stop in the good-update case so the UI can be inspected and screenshotted.
#>
[CmdletBinding()]
param(
    [switch]$SkipBuild,
    [switch]$Pause,
    [int]$Port = 18765,
    [int]$CdpPort = 9333
)

$ErrorActionPreference = 'Stop'

$Repo     = Split-Path -Parent $PSScriptRoot
$Work     = Join-Path $Repo '.build\ota-e2e'     # gitignored
$Keys     = Join-Path $Work 'keys'
$Dist     = Join-Path $Work 'dist'
$Serve    = Join-Path $Work 'serve'
$Run      = Join-Path $Work 'run'
$Install  = Join-Path $Work 'install'
$Product  = 'OpenVoice OTA Test'
$Binary   = 'openvoice-otatest'                  # the installer kills processes by this name
$Ident    = 'ai.openvoice.otatest'
$Old      = '90.0.0'
$New      = '90.0.1'
$Exe      = Join-Path $Install "$Binary.exe"
$Driver   = Join-Path $PSScriptRoot 'ota-e2e.mjs'
$Tauri    = Join-Path $Repo 'apps\ui\node_modules\@tauri-apps\cli\tauri.js'
$UninstKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\$Product"
$ProductKey = "HKCU:\Software\openvoice\$Product"
$GoodName = "ota-test_${New}_x64-setup.exe"

function Assert($Condition, [string]$What) {
    if (-not $Condition) { throw "FAILED: $What" }
    Write-Host "  ok  $What"
}

function Wait-Until([scriptblock]$Condition, [int]$Seconds, [string]$What) {
    $deadline = (Get-Date).AddSeconds($Seconds)
    while (-not (& $Condition)) {
        if ((Get-Date) -gt $deadline) { throw "FAILED: timed out after $Seconds s waiting for $What" }
        Start-Sleep -Seconds 2
    }
    Write-Host "  ok  $What"
}

function Invoke-App([string]$Command, [switch]$NoWait) {
    $extra = @(); if ($NoWait) { $extra = @('--nowait') }
    $raw = & node $Driver invoke $CdpPort $Command @extra
    if ($LASTEXITCODE -ne 0) { throw "could not send $Command to the app" }
    $raw | ConvertFrom-Json
}

function Get-State {
    $reply = Invoke-App 'get_update_state'
    if (-not $reply.ok) { throw "get_update_state failed: $($reply.error)" }
    $reply.value
}

# Only ever processes that run from the test install folder.
function Get-TestProcess {
    Get-Process -Name $Binary -ErrorAction SilentlyContinue |
        Where-Object { $_.Path -and $_.Path.StartsWith("$Install\", [StringComparison]::OrdinalIgnoreCase) }
}

function Stop-TestApp {
    Get-TestProcess | Stop-Process -Force -ErrorAction SilentlyContinue
    Wait-Until { -not (Get-TestProcess) } 30 'test app stopped'
}

function Start-TestApp {
    Start-Process -FilePath $Exe -WorkingDirectory $Install | Out-Null
    # The first call waits for the Hub page; "state not managed" cannot happen after it.
    Get-State | Out-Null
}

function Get-InstalledVersion {
    (Get-ItemProperty -LiteralPath $UninstKey -ErrorAction SilentlyContinue).DisplayVersion
}

# Size and write time of everything the real install owns.
function Get-Snapshot([string[]]$Paths) {
    foreach ($path in $Paths) {
        "root $path $(Test-Path -LiteralPath $path)"
        if (Test-Path -LiteralPath $path) {
            Get-ChildItem -LiteralPath $path -Recurse -Force -File |
                ForEach-Object { "$($_.FullName)|$($_.Length)|$($_.LastWriteTimeUtc.Ticks)" }
        }
    }
}

# --------------------------------------------------------------------- preflight
# Elevated, the installer restarts the app with a fresh environment (NSIS
# RunAsUser), which would drop the APPDATA redirect and open the real data.
$principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Run this from a normal (not elevated) PowerShell.'
}
if ($Repo -like 'C:*') { throw 'Refusing to write build output to C:.' }
if (Get-Process -Name 'openvoice', $Binary -ErrorAction SilentlyContinue) {
    throw 'Quit OpenVoice (and any test copy) first: the data check below needs it closed.'
}
if (Test-Path -LiteralPath $UninstKey) {
    throw "A previous test install is still registered. Run its uninstaller, then delete $UninstKey."
}
foreach ($p in $Port, $CdpPort) {
    if (Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue) {
        throw "Port $p is already in use."
    }
}
if (-not (Test-Path -LiteralPath $Tauri)) { throw 'Run: npm --prefix apps/ui ci' }
$Shots = Join-Path $Work 'shots'
New-Item -ItemType Directory -Force -Path $Keys, $Dist, $Shots | Out-Null

# ------------------------------------------------------------------------- build
if (-not $SkipBuild) {
    if (-not $env:CARGO_TARGET_DIR -or $env:LOCALAPPDATA -like 'C:*' -or $env:TEMP -like 'C:*') {
        throw 'Load your build environment first: CARGO_TARGET_DIR set, LOCALAPPDATA and TEMP off C:.'
    }
    $key = Join-Path $Keys 'dev.key'
    if (-not (Test-Path -LiteralPath $key)) {
        # A password, because PowerShell cannot set an empty environment variable
        # and the signer would sit at a prompt. The key protects nothing.
        & node $Tauri signer generate --ci -p otatest -w $key
        if ($LASTEXITCODE -ne 0) { throw 'key generation failed' }
    }
    $pubkey = (Get-Content -LiteralPath "$key.pub" -Raw).Trim()

    $saved = @{}
    foreach ($n in 'TAURI_SIGNING_PRIVATE_KEY', 'TAURI_SIGNING_PRIVATE_KEY_PASSWORD', 'MODEL_SOURCE_DIR') {
        $saved[$n] = [Environment]::GetEnvironmentVariable($n)
    }
    try {
        # Always the throwaway key, whatever the shell had.
        $env:TAURI_SIGNING_PRIVATE_KEY = $key
        $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = 'otatest'
        # No speech model: the test is about updating, and builds stay small.
        $env:MODEL_SOURCE_DIR = Join-Path $Work 'no-model'

        foreach ($version in $Old, $New) {
            $config = Join-Path $Work "tauri.$version.json"
            $json = @{
                productName    = $Product
                mainBinaryName = $Binary
                identifier     = $Ident
                version        = $version
                plugins        = @{ updater = @{
                    endpoints = @("http://127.0.0.1:$Port/latest.json")
                    pubkey    = $pubkey
                    # Local test server only. Never in tauri.conf.json.
                    dangerousInsecureTransportProtocol = $true
                } }
            } | ConvertTo-Json -Depth 6
            [IO.File]::WriteAllText($config, $json)

            Push-Location (Join-Path $Repo 'crates\ov-app')
            try { & node $Tauri build --config $config; $code = $LASTEXITCODE }
            finally { Pop-Location }
            if ($code -ne 0) { throw "build of $version failed" }

            $built = Join-Path $env:CARGO_TARGET_DIR "release\bundle\nsis\${Product}_${version}_x64-setup.exe"
            $name = "ota-test_${version}_x64-setup.exe"
            Copy-Item -LiteralPath $built -Destination (Join-Path $Dist $name) -Force
            Copy-Item -LiteralPath "$built.sig" -Destination (Join-Path $Dist "$name.sig") -Force
        }
    }
    finally {
        foreach ($n in $saved.Keys) { [Environment]::SetEnvironmentVariable($n, $saved[$n]) }
    }
}

# ---------------------------------------------------------------------- manifest
foreach ($dir in $Serve, $Run) {
    if (Test-Path -LiteralPath $dir) { Remove-Item -LiteralPath $dir -Recurse -Force }
}
New-Item -ItemType Directory -Force -Path $Serve, "$Run\appdata", "$Run\localappdata", "$Run\webview2", "$Run\temp" | Out-Null

$notes = Join-Path $Work 'CHANGELOG.md'
[IO.File]::WriteAllText($notes, "## [$New]`n`n### Added`n`n- Test release notes for the update harness.`n")
$manifest = Join-Path $Serve 'latest.json'
# The same generator the release workflow uses, then pointed at this machine.
& node (Join-Path $PSScriptRoot 'update-manifest.mjs') --tag "v$New" --repo 'local/ota-test' `
    --installer (Join-Path $Dist $GoodName) --out $manifest --changelog $notes
if ($LASTEXITCODE -ne 0) { throw 'no update manifest' }
$m = Get-Content -LiteralPath $manifest -Raw | ConvertFrom-Json
$m.platforms.'windows-x86_64'.url = "http://127.0.0.1:$Port/$GoodName"
[IO.File]::WriteAllText($manifest, ($m | ConvertTo-Json -Depth 5))

# --------------------------------------------------------------------- isolation
$real = @(Join-Path ([Environment]::GetFolderPath('ApplicationData')) 'OpenVoice')
$installed = (Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\OpenVoice' -ErrorAction SilentlyContinue).InstallLocation
if ($installed) {
    $installed = $installed.Trim('"')
    if ($Install.StartsWith("$installed\", [StringComparison]::OrdinalIgnoreCase)) { throw 'The test folder is inside the real install.' }
    $real += "$installed\data", "$installed\models", "$installed\openvoice.exe"
}
$before = @(Get-Snapshot $real)

$runtime = @{
    APPDATA                               = "$Run\appdata"
    LOCALAPPDATA                          = "$Run\localappdata"
    WEBVIEW2_USER_DATA_FOLDER             = "$Run\webview2"
    TEMP                                  = "$Run\temp"   # the updater downloads here
    TMP                                   = "$Run\temp"
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=$CdpPort"
    OPENVOICE_MODEL_DIR                   = $null
}
$savedRuntime = @{}
foreach ($n in $runtime.Keys) { $savedRuntime[$n] = [Environment]::GetEnvironmentVariable($n) }
# Tauri asks Windows, not the environment, for these, so it may create them on C:.
$strays = foreach ($folder in 'ApplicationData', 'LocalApplicationData') {
    Join-Path ([Environment]::GetFolderPath($folder)) $Ident
}

$server = $null
$failed = $true
try {
    foreach ($n in $runtime.Keys) { [Environment]::SetEnvironmentVariable($n, $runtime[$n]) }

    Write-Host "Installing $Old"
    # /NS: no shortcuts. /D must be last and unquoted.
    Start-Process -FilePath (Join-Path $Dist "ota-test_${Old}_x64-setup.exe") -ArgumentList "/S /NS /D=$Install" -Wait
    Assert (Test-Path -LiteralPath $Exe) "installed to $Install"
    Assert ((Get-InstalledVersion) -eq $Old) "Windows lists version $Old"

    Write-Host "`n[1/3] offline"
    Start-TestApp
    Start-Sleep -Seconds 45    # the background check is due 30 s after launch
    $s = Get-State
    Assert ($s.phase -eq 'idle' -and -not $s.error -and -not $s.version) "background failure shows nothing (phase $($s.phase))"
    $r = Invoke-App 'check_for_update'
    $message = @($r.error, $r.value.error, (Get-State).error) | Where-Object { $_ } | Select-Object -First 1
    Assert $message "a manual check says what went wrong: $message"
    Stop-TestApp

    Write-Host "`n[2/3] bad signature"
    $bytes = [IO.File]::ReadAllBytes((Join-Path $Dist $GoodName))
    $i = [int]($bytes.Length / 2)
    $bytes[$i] = $bytes[$i] -bxor 1
    [IO.File]::WriteAllBytes((Join-Path $Serve $GoodName), $bytes)
    $log = Join-Path $Run 'server.log'
    $server = Start-Process node -ArgumentList "`"$Driver`" serve `"$Serve`" $Port" -PassThru -WindowStyle Hidden -RedirectStandardOutput $log
    Start-TestApp
    Wait-Until { (Get-State).phase -eq 'available' } 90 'the background check found the update by itself'
    $s = Get-State
    Assert ($s.version -eq $New) "offered version is $New"
    Assert ($s.notes -like '*Test release notes*') 'release notes came through'
    $r = Invoke-App 'download_update'
    Wait-Until { (Get-State).phase -ne 'downloading' } 300 'download finished'
    $s = Get-State
    $message = @($r.error, $s.error) | Where-Object { $_ } | Select-Object -First 1
    Assert (Select-String -LiteralPath $log -SimpleMatch $GoodName -Quiet) 'the altered installer was downloaded'
    Assert ($s.phase -ne 'ready') "it is not offered for install (phase $($s.phase))"
    Assert $message "refused with: $message"
    Invoke-App 'install_update_and_restart' -NoWait | Out-Null
    Start-Sleep -Seconds 20
    Assert ((Get-InstalledVersion) -eq $Old -and (Get-TestProcess)) "still running $Old after asking to install it"
    Stop-TestApp

    Write-Host "`n[3/3] good update"
    Copy-Item -LiteralPath (Join-Path $Dist $GoodName) -Destination (Join-Path $Serve $GoodName) -Force
    Start-TestApp
    $r = Invoke-App 'check_for_update'
    Assert ($r.ok -and $r.value.version -eq $New) "manual check offers $New"
    & node $Driver shot $CdpPort (Join-Path $Shots 'banner.png')
    & node $Driver shot $CdpPort (Join-Path $Shots 'settings-available.png') 'What'
    if ($Pause) { Read-Host 'Update available. Look at Settings > Updates, then press Enter' | Out-Null }
    $r = Invoke-App 'download_update'
    Assert $r.ok "download accepted $($r.error)"
    Wait-Until { (Get-State).phase -eq 'ready' } 300 'downloaded and verified'
    & node $Driver shot $CdpPort (Join-Path $Shots 'settings-ready.png')
    if ($Pause) { Read-Host 'Update ready. Do not click Install, then press Enter' | Out-Null }
    $oldIds = @(Get-TestProcess | ForEach-Object Id)
    $restarted = Get-Date
    Invoke-App 'install_update_and_restart' -NoWait | Out-Null
    Wait-Until { (Get-InstalledVersion) -eq $New } 180 "installer upgraded to $New"
    Wait-Until { Get-TestProcess | Where-Object { $oldIds -notcontains $_.Id } } 90 'the app restarted by itself'
    # Answering on the debugging port also shows the restart kept the environment.
    $r = Invoke-App 'plugin:app|version'
    Assert ($r.value -eq $New) "running version is $($r.value)"
    Assert ((Get-State).phase -ne 'available') 'no update offered any more'
    $appLog = Join-Path $Run 'appdata\OpenVoice\openvoice.log'
    Assert ((Test-Path -LiteralPath $appLog) -and (Get-Item -LiteralPath $appLog).LastWriteTime -ge $restarted) 'the restarted app logs to the test APPDATA'
    $failed = $false
}
finally {
    Write-Host "`nCleaning up"
    try {
        Stop-TestApp
        if ($server -and -not $server.HasExited) { Stop-Process -Id $server.Id -Force }
        $uninstall = Join-Path $Install 'uninstall.exe'
        if (Test-Path -LiteralPath $uninstall) {
            # _?= keeps it in the foreground; it then cannot delete itself.
            Start-Process -FilePath $uninstall -ArgumentList "/S _?=$Install" -Wait
        }
        if (Test-Path -LiteralPath $Install) { Remove-Item -LiteralPath $Install -Recurse -Force }
        # The exact test keys and folders, never their parents.
        foreach ($item in @($ProductKey) + $strays) {
            if (Test-Path -LiteralPath $item) { Remove-Item -LiteralPath $item -Recurse -Force }
        }
    }
    finally {
        foreach ($n in $savedRuntime.Keys) { [Environment]::SetEnvironmentVariable($n, $savedRuntime[$n]) }
        $changed = Compare-Object $before @(Get-Snapshot $real)
        if ($changed) {
            $changed | Out-String | Write-Host
            throw "FAILED: the real OpenVoice files changed during the test: $($real -join ', ')"
        }
        Write-Host "  ok  real OpenVoice files unchanged"
        if ($failed) { Write-Host "Logs are in $Run" }
    }
}
Write-Host "`nOTA end-to-end passed."
