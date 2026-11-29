<#
F9: automated part of the release test pass. Run on each test PC, as the
signed-in test user, after installing the release under test:

  powershell -ExecutionPolicy Bypass -File agent-smoke.ps1 -ExpectVersion 1.2.3 -Case W11-ENTRA-150

It checks what a script can see (install, autostart, watchdog, running,
health, diagnose report, version, DPI awareness) and appends a Markdown
result block to agent-smoke-results.md on the desktop. Paste or attach that
file to the release's test pass (docs/test-matrix.md). Manual cases
(sleep, fast user switching, proxy, VPN) are listed in the matrix.
#>
param(
  [Parameter(Mandatory)] [string] $ExpectVersion,
  [Parameter(Mandatory)] [string] $Case,
  [string] $InstallDir = (Join-Path $env:LOCALAPPDATA 'TechlogicProductivity')
)
$ErrorActionPreference = 'Continue'
$results = New-Object System.Collections.Generic.List[object]
function Add-Result($name, $ok, $detail) { $results.Add([pscustomobject]@{ Check = $name; Result = $(if ($ok) { 'PASS' } else { 'FAIL' }); Detail = $detail }) }

# Per-user install (F4) or per-machine MSI (F7).
$exe = Join-Path $InstallDir 'ProductivityAgent.exe'
if (-not (Test-Path $exe)) { $exe = Join-Path ${env:ProgramFiles} 'Techlogic\Productivity\ProductivityAgent.exe' }
Add-Result 'Installed' (Test-Path $exe) $exe

$run = (Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -ErrorAction SilentlyContinue).TechlogicProductivity
$logonTask = $null
try { $logonTask = Get-ScheduledTask -TaskName 'TechlogicProductivity Logon' -ErrorAction Stop } catch {}
Add-Result 'Starts at sign-in' ([bool]$run -or [bool]$logonTask) $(if ($run) { 'HKCU Run key' } elseif ($logonTask) { 'per-machine logon task' } else { 'no Run key or logon task' })

$watchdog = $null
try { $watchdog = Get-ScheduledTask -TaskName 'TechlogicProductivity Watchdog' -ErrorAction Stop } catch {}
Add-Result 'Watchdog task' ([bool]$watchdog) $(if ($watchdog) { "state $($watchdog.State)" } else { 'missing' })

$procs = @(Get-Process -Name ProductivityAgent -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -eq (Get-Process -Id $PID).SessionId })
Add-Result 'One agent running in this session' ($procs.Count -eq 1) "$($procs.Count) process(es)"

$ver = if (Test-Path $exe) { (Get-Item $exe).VersionInfo.ProductVersion } else { '' }
Add-Result 'Version' ($ver -like "$ExpectVersion*") "file $ver, expected $ExpectVersion"

$sig = if (Test-Path $exe) { Get-AuthenticodeSignature $exe } else { $null }
Add-Result 'Signed by Techlogic' ($sig -and $sig.Status -eq 'Valid' -and $sig.SignerCertificate.Subject -match 'Techlogic') $(if ($sig) { "$($sig.Status) $($sig.SignerCertificate.Subject)" } else { 'no file' })

$health = Join-Path $InstallDir 'agent.health.json'
if (Test-Path $health) {
  $age = ((Get-Date) - (Get-Item $health).LastWriteTime).TotalMinutes
  Add-Result 'Health file fresh (< 3 min)' ($age -lt 3) ("{0:N1} min old" -f $age)
} else { Add-Result 'Health file fresh (< 3 min)' $false 'missing' }

if (Test-Path $exe) {
  $p = Start-Process $exe -ArgumentList '--diagnose --no-window' -PassThru -WindowStyle Hidden
  $p.WaitForExit(120000) | Out-Null
  $report = Get-ChildItem $InstallDir, $env:TEMP -Filter 'diagnose-*.txt' -Recurse -Depth 2 -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
  $fails = if ($report) { @(Select-String -Path $report.FullName -Pattern 'FAIL ' ).Count } else { -1 }
  Add-Result 'Diagnose report' ($p.ExitCode -eq 0) "exit $($p.ExitCode); $fails FAIL line(s); $($report.FullName)"
}

$scale = try { (Get-ItemProperty 'HKCU:\Control Panel\Desktop\WindowMetrics' -ErrorAction Stop).AppliedDPI } catch { $null }
$os = (Get-CimInstance Win32_OperatingSystem)
$join = (dsregcmd /status | Select-String 'AzureAdJoined|DomainJoined' | ForEach-Object { ($_ -replace '\s+', ' ').Trim() }) -join ', '
Add-Type -AssemblyName System.Windows.Forms; $screens = [System.Windows.Forms.Screen]::AllScreens.Count
$release = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion').DisplayVersion

$passed = @($results | Where-Object Result -eq 'PASS').Count
$lines = @(
  "### ${Case}: $passed / $($results.Count) passed",
  "",
  "PC $env:COMPUTERNAME | $($os.Caption) $release build $($os.BuildNumber) | $join | DPI $scale | monitors $screens | user admin: $(([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole('Administrators')) | $(Get-Date -Format 'yyyy-MM-dd HH:mm')",
  "",
  "| Check | Result | Detail |",
  "|---|---|---|"
) + ($results | ForEach-Object { "| $($_.Check) | $($_.Result) | $($_.Detail -replace '\|', '/') |" }) + @("")
$out = Join-Path ([Environment]::GetFolderPath('Desktop')) 'agent-smoke-results.md'
Add-Content -Path $out -Value $lines -Encoding utf8
$lines | ForEach-Object { Write-Output $_ }
Write-Output "Appended to $out"
if ($passed -ne $results.Count) { exit 1 }
