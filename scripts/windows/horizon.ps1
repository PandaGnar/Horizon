<#
.SYNOPSIS
  Runs Horizon on this PC for your own devices, over Tailscale with HTTPS.

.DESCRIPTION
  Serves the deployed app and sync server (release\, put there by `npm run deploy`) on 127.0.0.1 (nothing else on your network can reach it), and asks Tailscale
  to publish it at https://<this-pc>.<your-tailnet>.ts.net to your devices only. Restarts the server if it stops
  unexpectedly. Output goes to data\logs\horizon.log.

  Run it by hand, or let install-startup.ps1 start it whenever you sign in to Windows.

.PARAMETER Port
  Local port for the server. Default 4320, the same as `npm start`.

.PARAMETER DataDir
  Folder for the database and backups. Default: the project's data folder, which is where `npm run dev` and
  `npm start` keep your data too. Don't run this and the dev server at the same time.

.PARAMETER NoTailscale
  Serve on 127.0.0.1 only and leave Tailscale alone.

.PARAMETER DryRun
  Print what would happen and stop.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\windows\horizon.ps1 -DryRun
#>
param(
  [int]$Port = 4320,
  [string]$DataDir = "",
  [switch]$NoTailscale,
  [switch]$DryRun
)

$ErrorActionPreference = "Stop"
$Root = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
if (-not $DataDir) { $DataDir = Join-Path $Root "data" }
$LogDir = Join-Path $DataDir "logs"
$Log = Join-Path $LogDir "horizon.log"

function Say([string]$Message) {
  $line = "[{0:yyyy-MM-dd HH:mm:ss}] {1}" -f (Get-Date), $Message
  Write-Host $line
  if (-not $DryRun) { Write-Log $line }
}
function Stop-With([string]$Message) { Say $Message; exit 1 }
# Appends one line, opening the file only for that moment, so the log can be read while the server runs.
function Write-Log([string]$Line) { [System.IO.File]::AppendAllText($Log, "$Line`r`n") }
# Runs a program with its output appended to the log as UTF-8; returns its exit code. (Windows PowerShell's own
# redirection writes UTF-16 and turns stderr lines into errors.)
function Invoke-Logged([string]$Exe, [string[]]$Arguments) {
  $ErrorActionPreference = "Continue"
  & $Exe @Arguments 2>&1 | ForEach-Object { Write-Log "$_" }
  return $LASTEXITCODE
}

if (-not $DryRun) { New-Item -ItemType Directory -Force -Path $LogDir | Out-Null }

# Node 22.18 or newer (built-in SQLite).
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) { Stop-With "Node.js isn't installed or isn't on PATH. Install Node 22.18 or newer." }
$version = [version]((& node --version).TrimStart("v"))
if ($version -lt [version]"22.18.0") { Stop-With "Node $version is too old; Horizon needs 22.18 or newer." }

# The deployed app (release\). Only `npm run deploy` changes it, so work in this folder doesn't go live by itself.
# Deploy once if it's missing (needs `npm install` once).
if (-not (Test-Path (Join-Path $Root "release\server\server.mjs"))) {
  if ($DryRun) { Say "Would deploy the app first (release\ is missing)." }
  else {
    Say "Deploying the app..."
    Push-Location $Root
    try { if ((Invoke-Logged "node" @("scripts\deploy.mjs", "--no-restart")) -ne 0) { Stop-With "The deploy failed; see $Log." } }
    finally { Pop-Location }
  }
}

# One server per database: a second one (or the dev server) on the same port means it's already running.
$busy = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
if ($busy) {
  $owner = (Get-Process -Id $busy[0].OwningProcess -ErrorAction SilentlyContinue).ProcessName
  $why = "Port $Port is already in use (by $owner). If that's the dev server (npm run dev), stop it first: both would use the same database."
  if ($DryRun) { Say "Warning: $why" } else { Stop-With $why }
}

# Tailscale: this PC's name on the tailnet, which becomes the only public host name the server answers to.
$publicHost = ""
if (-not $NoTailscale) {
  $ts = Get-Command tailscale -ErrorAction SilentlyContinue
  if (-not $ts -and (Test-Path "$env:ProgramFiles\Tailscale\tailscale.exe")) { $ts = Get-Item "$env:ProgramFiles\Tailscale\tailscale.exe" }
  if (-not $ts) { Stop-With "Tailscale isn't installed. Install it from tailscale.com/download, or use -NoTailscale." }
  $tsExe = if ($ts -is [System.Management.Automation.CommandInfo]) { $ts.Source } else { $ts.FullName }
  try { $status = & $tsExe status --json | ConvertFrom-Json } catch { Stop-With "Couldn't ask Tailscale for its status. Is it running and signed in?" }
  if ($status.BackendState -ne "Running") { Stop-With "Tailscale isn't connected (state: $($status.BackendState)). Sign in from the Tailscale tray icon." }
  $publicHost = ([string]$status.Self.DNSName).TrimEnd(".")
  if (-not $publicHost) { Stop-With "Tailscale has no DNS name for this PC. Turn on MagicDNS in the Tailscale admin console." }
}

$env:HOST = "127.0.0.1"
$env:PORT = "$Port"
$env:DB_PATH = Join-Path $DataDir "horizon.db"
$env:BACKUP_DIR = Join-Path $DataDir "backups"
$env:PUBLIC_HOSTS = $publicHost
$env:TRUST_PROXY = if ($publicHost) { "1" } else { "" }
# Claude chats start in the project folder (which Claude Code trusts), not in release\.
if (-not $env:CLAUDE_CHATS_DIR) { $env:CLAUDE_CHATS_DIR = $Root }

Say "Database: $env:DB_PATH"
Say "Backups:  $env:BACKUP_DIR"
if ($publicHost) { Say "Address:  https://$publicHost (your Tailscale devices only)" } else { Say "Address:  http://127.0.0.1:$Port (this PC only)" }

if ($DryRun) {
  if ($publicHost) { Say "Would run: tailscale serve --bg $Port" }
  Say "Would start: node release\server\server.mjs (restarting it if it stops)"
  exit 0
}

if ($publicHost) {
  # Idempotent: points https://<this-pc>/ at the local server, and keeps doing so after restarts.
  if ((Invoke-Logged $tsExe @("serve", "--bg", "$Port")) -ne 0) { Stop-With "tailscale serve failed; see $Log. HTTPS certificates may need turning on in the Tailscale admin console (DNS page)." }
}

Push-Location $Root
try {
  while ($true) {
    Say "Starting the server."
    # .env.local stays in the project folder; the server in release\ reads it from there.
    $code = Invoke-Logged "node" @("--env-file-if-exists=$(Join-Path $Root '.env.local')", "release\server\server.mjs")
    # Exit code 1 is a settings error the server already explained; restarting wouldn't help.
    if ($code -eq 1) { Stop-With "The server stopped because of a settings problem; see $Log." }
    Say "The server stopped (exit code $code). Restarting in 5 seconds."
    Start-Sleep -Seconds 5
  }
} finally { Pop-Location }
