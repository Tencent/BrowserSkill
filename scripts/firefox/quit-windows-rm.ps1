# Restart Manager helper for the Firefox M0 harness (validation item V11).
#   -Mode list      report the processes holding the profile lock (RmGetList)
#   -Mode shutdown  ask them to shut down without forcing (RmShutdown, flags = 0), which sends
#                   WM_QUERYENDSESSION / WM_ENDSESSION like a system restart does
# Prints one JSON object on stdout.

param(
  [Parameter(Mandatory = $true)][string]$LockFile,
  [ValidateSet("list", "shutdown")][string]$Mode = "list"
)

$ErrorActionPreference = "Stop"

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class BskRm {
  [StructLayout(LayoutKind.Sequential)]
  public struct RM_UNIQUE_PROCESS {
    public int dwProcessId;
    public System.Runtime.InteropServices.ComTypes.FILETIME ProcessStartTime;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct RM_PROCESS_INFO {
    public RM_UNIQUE_PROCESS Process;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string strAppName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string strServiceShortName;
    public int ApplicationType;
    public uint AppStatus;
    public uint TSSessionId;
    [MarshalAs(UnmanagedType.Bool)] public bool bRestartable;
  }

  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
  public static extern int RmStartSession(out uint pSessionHandle, int dwSessionFlags, string strSessionKey);

  [DllImport("rstrtmgr.dll")]
  public static extern int RmEndSession(uint pSessionHandle);

  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
  public static extern int RmRegisterResources(uint pSessionHandle, uint nFiles, string[] rgsFilenames,
    uint nApplications, IntPtr rgApplications, uint nServices, string[] rgsServiceNames);

  [DllImport("rstrtmgr.dll")]
  public static extern int RmGetList(uint dwSessionHandle, out uint pnProcInfoNeeded, ref uint pnProcInfo,
    [In, Out] RM_PROCESS_INFO[] rgAffectedApps, ref uint lpdwRebootReasons);

  [DllImport("rstrtmgr.dll")]
  public static extern int RmShutdown(uint dwSessionHandle, uint lActionFlags, IntPtr fnStatus);
}
"@

function Get-LockHolders([uint32]$session) {
  $needed = [uint32]0
  $count = [uint32]0
  $reasons = [uint32]0
  $rc = [BskRm]::RmGetList($session, [ref]$needed, [ref]$count, $null, [ref]$reasons)
  if ($rc -ne 0 -and $rc -ne 234) { throw "RmGetList failed: $rc" }
  if ($needed -eq 0) { return @() }
  $infos = New-Object BskRm+RM_PROCESS_INFO[] $needed
  $count = $needed
  $rc = [BskRm]::RmGetList($session, [ref]$needed, [ref]$count, $infos, [ref]$reasons)
  if ($rc -ne 0) { throw "RmGetList failed: $rc" }
  return $infos[0..($count - 1)] | ForEach-Object {
    [pscustomobject]@{
      pid = $_.Process.dwProcessId
      app = $_.strAppName
      applicationType = $_.ApplicationType
      restartable = $_.bRestartable
    }
  }
}

$session = [uint32]0
$key = [guid]::NewGuid().ToString()
$rc = [BskRm]::RmStartSession([ref]$session, 0, $key)
if ($rc -ne 0) { throw "RmStartSession failed: $rc" }
try {
  $rc = [BskRm]::RmRegisterResources($session, 1, @($LockFile), 0, [IntPtr]::Zero, 0, $null)
  if ($rc -ne 0) { throw "RmRegisterResources failed: $rc" }
  $holders = @(Get-LockHolders $session)
  $result = [ordered]@{ mode = $Mode; processes = $holders }
  if ($Mode -eq "shutdown") {
    $started = Get-Date
    $rc = [BskRm]::RmShutdown($session, 0, [IntPtr]::Zero)
    $result.rmShutdown = $rc
    $result.elapsedMs = [int]((Get-Date) - $started).TotalMilliseconds
  }
  $result | ConvertTo-Json -Compress -Depth 4
}
finally {
  [void][BskRm]::RmEndSession($session)
}
