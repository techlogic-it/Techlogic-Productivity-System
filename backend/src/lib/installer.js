// Per-company Windows installer (story F3). One .bat file that is also a
// PowerShell script: the batch header starts Windows PowerShell on the file
// itself, so the install logic gets proper error handling while staying a
// single double-clickable file. It uses only built-in cmdlets (works under
// PowerShell Constrained Language Mode) and never Windows Script Host, which
// many application control policies block (see the note in orgs.js history).
//
// What it does, and reports to the server (POST /api/monitoring/install-report):
//  1. refuses to run elevated as a different user than the one at the PC
//     (HKCU and %LOCALAPPDATA% would belong to the wrong account)
//  2. downloads the agent, verifies its SHA-256 (served next to the download)
//     and its Authenticode signature
//  3. installs to %LOCALAPPDATA%\TechlogicProductivity, sets the HKCU Run key
//  4. starts the agent and waits up to 30 s for its health file; spots
//     "blocked by application control" and crashes
//  5. writes install.log and shows a clear success or failure message
// Pass /quiet (RMM / Intune) to skip the final "press a key".

export const INSTALLER_VERSION = 2;

const psQuote = (s) => `'${String(s).replace(/'/g, "''")}'`;

export function buildInstallerBat({ serverUrl, key, exeUrl, shaUrl }) {
  const ps = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$Server = ${psQuote(serverUrl)}
$Key = ${psQuote(key)}
$ExeUrl = ${psQuote(exeUrl)}
$ShaUrl = ${psQuote(shaUrl)}
$InstallerVersion = '${INSTALLER_VERSION}'
$Publisher = ${psQuote(process.env.AGENT_SIGNING_PUBLISHER || 'Techlogic')}
$Dir = Join-Path $env:LOCALAPPDATA 'TechlogicProductivity'
$Exe = Join-Path $Dir 'ProductivityAgent.exe'
$Tmp = Join-Path $Dir 'ProductivityAgent.download'
$Health = Join-Path $Dir 'agent.health.json'
$Log = Join-Path $Dir 'install.log'
$Warnings = @()

New-Item -ItemType Directory -Force -Path $Dir | Out-Null

function Write-Log($m) {
  "$(Get-Date -Format 'yyyy-MM-ddTHH:mm:ssK') $m" | Add-Content -Path $Log
  Write-Host $m
}

function Send-Report($result, $code, $detail) {
  $body = @{ enrollmentKey = $Key; deviceName = $env:COMPUTERNAME; userName = $env:USERNAME; domain = $env:USERDOMAIN;
             result = $result; errorCode = $code; error = $detail; warnings = ($Warnings -join '; '); installerVersion = $InstallerVersion } | ConvertTo-Json
  try { Invoke-RestMethod -Method Post -Uri "$Server/api/monitoring/install-report" -ContentType 'application/json' -Body $body -TimeoutSec 20 | Out-Null }
  catch { Write-Log "Could not send the install report to the server: $($_.Exception.Message)" }
}

function Stop-Install($code, $message) {
  Write-Log "FAILED ($code): $message"
  Send-Report 'failed' $code $message
  Write-Host ''
  Write-Host "Installation failed: $message" -ForegroundColor Red
  Write-Host "Details are in $Log. Send that file to Techlogic support if you need help."
  exit 1
}

Write-Log "Techlogic Productivity installer v$InstallerVersion for $env:USERDOMAIN\$env:USERNAME on $env:COMPUTERNAME"

# 1. Elevated as someone else? Everything would install for the wrong account.
$elevated = (whoami /groups) -match 'S-1-16-12288'
if ($elevated) {
  $console = $null
  try { $console = (Get-CimInstance -ClassName Win32_ComputerSystem).UserName } catch { }
  if ($console -and ($console -notlike "*\$env:USERNAME")) {
    Stop-Install 'ELEVATED_OTHER_USER' "This installer was run as administrator under a different account ($env:USERNAME) from the person signed in ($console). Run it as the person who uses this PC, without 'Run as administrator'."
  }
  $Warnings += 'run elevated (same user)'
}

# 2. Download, then verify checksum and signature.
$downloaded = $false
try {
  Invoke-WebRequest -Uri $ExeUrl -OutFile $Tmp -UseBasicParsing -TimeoutSec 300
  $downloaded = $true
  Write-Log 'Downloaded the agent.'
} catch {
  if (Test-Path $Exe) {
    $Warnings += "download failed, kept the installed version: $($_.Exception.Message)"
    Write-Log "WARNING: could not download the agent ($($_.Exception.Message)). Keeping the version already installed."
  } else {
    Stop-Install 'DOWNLOAD_FAILED' "Could not download the agent: $($_.Exception.Message). Check this PC can reach $Server."
  }
}

if ($downloaded) {
  $expected = $null
  try { $expected = ((Invoke-WebRequest -Uri $ShaUrl -UseBasicParsing -TimeoutSec 30).Content -split '\s+')[0].Trim().ToLower() } catch { }
  $actual = (Get-FileHash -Path $Tmp -Algorithm SHA256).Hash.ToLower()
  if ($expected -and $expected.Length -eq 64) {
    if ($expected -ne $actual) {
      Remove-Item $Tmp -Force -ErrorAction SilentlyContinue
      Stop-Install 'CHECKSUM_MISMATCH' 'The downloaded agent is damaged or has been tampered with (checksum does not match). Nothing was installed. Try again; if it repeats, contact support.'
    }
    Write-Log 'Checksum verified.'
  } else {
    $Warnings += 'no checksum published'
    Write-Log 'WARNING: the server did not publish a checksum, so the download could not be verified.'
  }
  $sig = Get-AuthenticodeSignature -FilePath $Tmp
  if ($sig.Status -eq 'Valid') {
    # F1: a valid signature from someone else is as bad as a broken one.
    if ($sig.SignerCertificate.Subject -notlike "*$Publisher*") {
      Remove-Item $Tmp -Force -ErrorAction SilentlyContinue
      Stop-Install 'WRONG_PUBLISHER' "The downloaded agent is signed by '$($sig.SignerCertificate.Subject)', not by $Publisher. Nothing was installed."
    }
    Write-Log "Signature valid: $($sig.SignerCertificate.Subject)"
  }
  elseif ($sig.Status -eq 'NotSigned') { $Warnings += 'agent not signed'; Write-Log 'WARNING: the agent is not code-signed yet.' }
  else {
    Remove-Item $Tmp -Force -ErrorAction SilentlyContinue
    Stop-Install 'BAD_SIGNATURE' "The downloaded agent has an invalid signature ($($sig.Status)). Nothing was installed."
  }

  Get-Process -Name ProductivityAgent -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 1
  try { Move-Item -Path $Tmp -Destination $Exe -Force }
  catch { Stop-Install 'FILE_LOCKED' "Could not replace the agent file: $($_.Exception.Message). Sign out and back in, then run the installer again." }
}

# 3. Autostart and restart (F4, D3).
#    - Sign-in: the HKCU Run key. A standard user may not create logon-
#      triggered scheduled tasks (Access is denied without elevation), but
#      may always set the Run key.
#    - Restart after a crash or freeze: a per-user scheduled task that runs
#      "ProductivityAgent.exe --watchdog" every minute while the user is
#      signed in (time-triggered tasks are allowed without admin). It does
#      nothing when the agent is healthy, starts it when it is gone, and
#      restarts it when frozen. Runs on battery, no time limit issues.
#    The per-machine MSI (F7) registers a real at-logon task instead.
Remove-Item -Path (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Startup\TechlogicProductivity.vbs') -Force -ErrorAction SilentlyContinue
# H2: the key is not on these command lines. The first start below passes
# --key once; the agent stores it DPAPI-encrypted (H1) and uses it from then on.
$agentArgs = "--server $Server"
Set-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name 'TechlogicProductivity' -Value ('"' + $Exe + '" ' + $agentArgs)
$xmlEsc = { param($v) $v -replace '&', '&amp;' -replace '<', '&lt;' -replace '>', '&gt;' }
$watchdogXml = @"
<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>Restarts the Techlogic Productivity agent if it stops or freezes (installed by the company installer)</Description></RegistrationInfo>
  <Principals><Principal id="Author"><LogonType>InteractiveToken</LogonType></Principal></Principals>
  <Settings>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <StartWhenAvailable>true</StartWhenAvailable>
    <IdleSettings><StopOnIdleEnd>false</StopOnIdleEnd><RestartOnIdle>false</RestartOnIdle></IdleSettings>
    <ExecutionTimeLimit>PT2M</ExecutionTimeLimit>
  </Settings>
  <Triggers><TimeTrigger><StartBoundary>$((Get-Date).ToString('s'))</StartBoundary><Repetition><Interval>PT1M</Interval></Repetition></TimeTrigger></Triggers>
  <Actions Context="Author"><Exec><Command>$(& $xmlEsc $Exe)</Command><Arguments>$(& $xmlEsc ('--watchdog ' + $agentArgs))</Arguments></Exec></Actions>
</Task>
"@
$xmlFile = Join-Path $Dir 'watchdog-task.xml'
$watchdogXml | Set-Content -Path $xmlFile -Encoding Unicode
$taskOut = ''
try { $taskOut = (schtasks /Create /TN 'TechlogicProductivity Watchdog' /XML $xmlFile /F 2>&1 | Out-String) } catch { $taskOut = $_.Exception.Message }
if ($LASTEXITCODE -eq 0) { Write-Log 'Registered the watchdog scheduled task (restarts the agent within about 2 minutes if it stops).' }
else { $Warnings += 'watchdog task not registered'; Write-Log "WARNING: could not register the watchdog scheduled task: $($taskOut.Trim())" }
Remove-Item $xmlFile -Force -ErrorAction SilentlyContinue

# 4. Start it and wait for its health file.
$started = Get-Date
$proc = $null
try {
  $proc = Start-Process -FilePath $Exe -ArgumentList @('--server', $Server, '--key', $Key) -PassThru
} catch {
  $msg = $_.Exception.Message
  if ($msg -match 'application control|blocked by|group policy|1260|800711C7|4551') {
    Stop-Install 'BLOCKED_BY_POLICY' "Blocked by your organisation's application control policy. Ask your IT team to allow ProductivityAgent.exe (publisher Techlogic) in AppLocker / WDAC."
  }
  Stop-Install 'START_FAILED' "The agent could not start: $msg"
}

$ok = $false
for ($i = 0; $i -lt 30; $i++) {
  Start-Sleep -Seconds 1
  if ((Test-Path $Health) -and ((Get-Item $Health).LastWriteTime -ge $started.AddSeconds(-2))) { $ok = $true; break }
  if ($proc.HasExited) { break }
}
if (-not $ok) {
  if ($proc.HasExited) {
    $code = $proc.ExitCode
    if ($code -eq 0 -and (Get-Process -Name ProductivityAgent -ErrorAction SilentlyContinue)) { $ok = $true }  # another copy was already running
    else { Stop-Install 'AGENT_EXITED' "The agent started but stopped straight away (exit code $code). Its log is in $Dir\logs." }
  } else {
    Stop-Install 'NO_HEALTH' "The agent did not confirm it is running within 30 seconds. It may be blocked by security software. Its log is in $Dir\logs."
  }
}

Send-Report 'success' $null $null
Write-Log 'Installed and running.'
Write-Host ''
Write-Host 'Techlogic Productivity is installed and running. This PC will appear in the portal within a few minutes.' -ForegroundColor Green
exit 0
`;

  const header = [
    '<# : Techlogic Productivity System - agent installer (batch + PowerShell in one file)',
    '@echo off',
    'setlocal',
    'set "TPS_INSTALLER=%~f0"',
    'set "TPS_QUIET="',
    'if /i "%~1"=="/quiet" set "TPS_QUIET=1"',
    'powershell -NoProfile -ExecutionPolicy Bypass -Command "Invoke-Expression (Get-Content -LiteralPath $env:TPS_INSTALLER -Raw)"',
    'set "TPS_RC=%ERRORLEVEL%"',
    'if not defined TPS_QUIET pause',
    'exit /b %TPS_RC%',
    '#>',
  ];
  return [...header, ...ps.split('\n')].join('\r\n') + '\r\n';
}

// PT-118: the admin installer. One file, run as administrator (it asks for
// elevation itself) or pushed silently by RMM/Intune with /quiet. It installs
// the per-machine MSI (agent for every Windows user, logon and watchdog
// tasks, and the TechlogicProductivity service that applies blocked websites
// and signed updates), then removes any per-user copies so only the
// protected one runs. Each user's data and device identity are kept.
export function buildAdminInstallerBat({ serverUrl, key, msiUrl }) {
  const ps = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$Server = ${psQuote(serverUrl)}
$Key = ${psQuote(key)}
$MsiUrl = ${psQuote(msiUrl)}
$Work = Join-Path $env:ProgramData 'TechlogicProductivity'
New-Item -ItemType Directory -Force -Path $Work | Out-Null
$Log = Join-Path $Work 'admin-install.log'
$Msi = Join-Path $Work 'TechlogicProductivity.msi'

function Write-Log($m) { "$(Get-Date -Format 'yyyy-MM-ddTHH:mm:ssK') $m" | Add-Content -Path $Log; Write-Host $m }
function Send-Report($result, $code, $detail) {
  $body = @{ enrollmentKey = $Key; deviceName = $env:COMPUTERNAME; userName = $env:USERNAME; domain = $env:USERDOMAIN;
             result = $result; errorCode = $code; error = $detail; installerVersion = 'admin-1' } | ConvertTo-Json
  try { Invoke-RestMethod -Method Post -Uri "$Server/api/monitoring/install-report" -ContentType 'application/json' -Body $body -TimeoutSec 20 | Out-Null } catch { }
}
function Stop-Install($code, $message) {
  Write-Log "FAILED ($code): $message"; Send-Report 'failed' $code $message
  Write-Host "Installation failed: $message" -ForegroundColor Red
  Write-Host "Details are in $Log."
  exit 1
}

$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) { Write-Host 'Please run this installer as administrator (right-click, Run as administrator), or push it with your RMM tool.' -ForegroundColor Red; exit 5 }

Write-Log "Admin install on $env:COMPUTERNAME"
try { Invoke-WebRequest -Uri $MsiUrl -OutFile $Msi -UseBasicParsing -TimeoutSec 300 }
catch { Stop-Install 'DOWNLOAD_FAILED' "Could not download the installer package: $($_.Exception.Message)" }

# Stop per-user copies first so their files can be removed.
Get-Process -Name ProductivityAgent -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path -notlike "$env:ProgramFiles*" } | ForEach-Object { try { $_.Kill() } catch { } }

$msiLog = Join-Path $Work 'msi.log'
$p = Start-Process -FilePath msiexec.exe -ArgumentList @('/i', ('"' + $Msi + '"'), "SERVER=$Server", "KEY=$Key", '/qn', '/norestart', '/l*v', ('"' + $msiLog + '"')) -Wait -PassThru
if ($p.ExitCode -ne 0 -and $p.ExitCode -ne 3010) { Stop-Install 'MSI_FAILED' "The package did not install (code $($p.ExitCode)). See $msiLog." }

# Remove per-user copies of the agent (data and identity stay).
Get-ChildItem 'C:\Users' -Directory -ErrorAction SilentlyContinue | ForEach-Object {
  $old = Join-Path $_.FullName 'AppData\Local\TechlogicProductivity\ProductivityAgent.exe'
  if (Test-Path $old) { try { Remove-Item $old -Force; Write-Log "Removed the per-user copy for $($_.Name)" } catch { Write-Log "Could not remove $old (removed at next sign-in)" } }
}

$svc = Get-Service -Name TechlogicProductivity -ErrorAction SilentlyContinue
if (-not $svc -or $svc.Status -ne 'Running') { Stop-Install 'SERVICE_NOT_RUNNING' 'The Techlogic Productivity service is not running after install.' }

# Start the agent for the signed-in user now (otherwise it starts at next sign-in).
try { schtasks /Run /TN 'TechlogicProductivity Logon' | Out-Null } catch { }

Send-Report 'success' $null $null
Write-Log 'Installed for all users, service running.'
Write-Host 'Techlogic Productivity is installed for every user on this PC. It will appear in the portal within a few minutes.' -ForegroundColor Green
exit 0
`;
  const header = [
    '<# : Techlogic Productivity System - admin installer, all users (batch + PowerShell in one file)',
    '@echo off',
    'setlocal',
    'net session >nul 2>&1',
    'if errorlevel 1 (',
    '  if "%~1"=="" (powershell -NoProfile -Command "Start-Process -FilePath \'%~f0\' -Verb RunAs") else (powershell -NoProfile -Command "Start-Process -FilePath \'%~f0\' -ArgumentList \'%*\' -Verb RunAs")',
    '  exit /b',
    ')',
    'set "TPS_INSTALLER=%~f0"',
    'set "TPS_QUIET="',
    'if /i "%~1"=="/quiet" set "TPS_QUIET=1"',
    'powershell -NoProfile -ExecutionPolicy Bypass -Command "Invoke-Expression (Get-Content -LiteralPath $env:TPS_INSTALLER -Raw)"',
    'set "TPS_RC=%ERRORLEVEL%"',
    'if not defined TPS_QUIET pause',
    'exit /b %TPS_RC%',
    '#>',
  ];
  return [...header, ...ps.split('\n')].join('\r\n') + '\r\n';
}
