<#
.SYNOPSIS
  Starts Horizon (horizon.ps1) in the background whenever you sign in to Windows.

.DESCRIPTION
  Registers a scheduled task named "Horizon" for your Windows account. It runs hidden, needs no admin rights, and
  keeps running while the PC is awake. Use -Uninstall to remove it; -Now to also start it right away.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\windows\install-startup.ps1 -Now
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\windows\install-startup.ps1 -Uninstall
#>
param(
  [switch]$Uninstall,
  [switch]$Now,
  [string]$TaskName = "Horizon"
)

$ErrorActionPreference = "Stop"
$script = Join-Path $PSScriptRoot "horizon.ps1"

if ($Uninstall) {
  if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Host "Removed the '$TaskName' startup task. The Tailscale address stays set up; 'tailscale serve reset' removes it."
  } else {
    Write-Host "There's no '$TaskName' startup task."
  }
  exit 0
}

# Check the settings first, so a problem shows up now rather than silently at the next sign-in.
& powershell -NoProfile -ExecutionPolicy Bypass -File $script -DryRun
if ($LASTEXITCODE -ne 0) { Write-Host "Fix the problem above, then run this again."; exit 1 }

$user = "$env:USERDOMAIN\$env:USERNAME"
$action = New-ScheduledTaskAction -Execute "powershell.exe" `
  -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$script`"" `
  -WorkingDirectory (Split-Path $PSScriptRoot -Parent)
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
# No time limit, and don't stop on battery: it's a server.
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal `
  -Description "Horizon task manager: sync server and app, published over Tailscale." -Force | Out-Null
Write-Host "Installed: Horizon starts in the background when you sign in."

if ($Now) {
  Start-ScheduledTask -TaskName $TaskName
  Write-Host "Started it. The log is data\logs\horizon.log."
}
