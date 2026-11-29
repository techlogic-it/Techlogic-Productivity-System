<#
D8: activity generator for the canary VM. Keeps the signed-in canary user
"working" around the clock so the agent always has activity to upload:
  - every 20 s: a 1 px mouse nudge (real input, so the PC never goes idle)
  - every 2 min: switches the foreground app between Notepad and Calculator
    and types a timestamp into Notepad (keyboard input, a changing title)
Run at sign-in by a scheduled task on the canary VM only (see docs/canary.md).
Never run this on a real user's PC.
#>
param([int]$NudgeSeconds = 20, [int]$SwitchMinutes = 2)
$ErrorActionPreference = 'Continue'

Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class CanaryInput {
  [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx, dy; public uint mouseData, dwFlags, time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)] struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public long pad1; [FieldOffset(8)] public long pad2; [FieldOffset(16)] public long pad3; }
  [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public INPUTUNION u; }
  [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint n, INPUT[] inputs, int size);
  public static void Nudge(int dx) {
    var i = new INPUT { type = 0 };
    i.u.mi = new MOUSEINPUT { dx = dx, dy = 0, dwFlags = 0x0001 };
    SendInput(1, new[] { i }, Marshal.SizeOf(typeof(INPUT)));
  }
}
"@
$shell = New-Object -ComObject WScript.Shell
$log = Join-Path $env:LOCALAPPDATA 'TechlogicProductivity\canary-activity.log'
New-Item -ItemType Directory -Force (Split-Path $log) | Out-Null
function Write-CanaryLog($m) { Add-Content -Path $log -Value "$(Get-Date -Format s) $m" }
function Start-IfMissing($name, $exe) { if (-not (Get-Process -Name $name -ErrorAction SilentlyContinue)) { Start-Process $exe | Out-Null; Start-Sleep 2 } }

Write-CanaryLog "generator started (nudge ${NudgeSeconds}s, switch ${SwitchMinutes}min)"
$dir = 1; $tick = 0; $useNotepad = $true
$perSwitch = [Math]::Max(1, [int](($SwitchMinutes * 60) / $NudgeSeconds))
while ($true) {
  try {
    [CanaryInput]::Nudge($dir); $dir = -$dir
    if ($tick % $perSwitch -eq 0) {
      if ($useNotepad) {
        Start-IfMissing 'notepad' 'notepad.exe'
        if ($shell.AppActivate('Notepad')) { Start-Sleep -Milliseconds 300; $shell.SendKeys("canary $(Get-Date -Format 'HH:mm:ss'){ENTER}") }
      } else {
        Start-IfMissing 'CalculatorApp' 'calc.exe'
        [void]$shell.AppActivate('Calculator')
      }
      $useNotepad = -not $useNotepad
    }
    if ($tick % 180 -eq 0) { Write-CanaryLog 'alive' } # about hourly
  } catch { Write-CanaryLog "error: $($_.Exception.Message)" }
  $tick++
  Start-Sleep -Seconds $NudgeSeconds
}
