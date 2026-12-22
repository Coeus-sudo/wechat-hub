# hub-supervisor.ps1 -- keep the WeChat hub stack alive while Orca is up.
#
# Contract (do not break):
#   * watchdog.mjs owns the hub. Only IT starts wechat-hub.mjs, through `orca terminal create`,
#     because only an Orca terminal provides ORCA_TERMINAL_HANDLE (needed for dispatch --from).
#   * this supervisor never starts the hub directly.
#   * this supervisor never starts Orca either: the hub lives in an Orca terminal, so when Orca is
#     closed the hub is meant to be down with it. Orca has to start by itself (at logon; see
#     docs/deployment-orca-windows.md). Closing Orca must really close it, not bounce back.
#   * while Orca is ready it only ensures: watchdog.mjs runs (+ optional mailbox-direct.mjs).
#   * Optional mailbox-direct.mjs is started only when MAILBOX_DIRECT_SESSION_ID or
#     MAILBOX_DIRECT_NATIVE_ID is set in the environment.
#
# ASCII only on purpose: Windows PowerShell 5.1 mis-decodes non-BOM UTF-8 .ps1 files.
# NOTE: PowerShell variable names are case-INsensitive ($wd and $WD are the same variable),
#       so the process collections below must not be named $wd/$mb (that silently blanked
#       the $WD/$MB paths in testing).
param([switch]$DryRun)

$HUB     = $PSScriptRoot
if ([string]::IsNullOrWhiteSpace($HUB)) { $HUB = Split-Path -Parent $MyInvocation.MyCommand.Path }
$LOGP    = Join-Path $HUB 'supervisor-log.jsonl'
$PAUSE   = Join-Path $HUB 'supervisor.pause'
$WDPAUSE = Join-Path $HUB 'watchdog.pause'
$WD      = Join-Path $HUB 'watchdog.mjs'
$MB      = Join-Path $HUB 'mailbox-direct.mjs'
$STATE   = Join-Path $HUB 'hub-state.json'
$LOCKF   = Join-Path $HUB 'supervisor.lock'
$MAXLOGB = 512 * 1024

function Write-Log([hashtable]$f) {
  try {
    $o = [ordered]@{ at = (Get-Date).ToString('yyyy-MM-ddTHH:mm:sszzz') }
    foreach ($k in $f.Keys) { $o[$k] = $f[$k] }
    $line = ($o | ConvertTo-Json -Compress -Depth 4)
    [System.IO.File]::AppendAllText($LOGP, $line + "`r`n", (New-Object System.Text.UTF8Encoding($false)))
  } catch { }
}
function Trim-Log {
  try { if ((Test-Path $LOGP) -and (Get-Item $LOGP).Length -gt $MAXLOGB) { Move-Item $LOGP "$LOGP.1" -Force } } catch { }
}
function Find-Orca {
  $c = @()
  if ($env:ORCA_BIN) { $c += $env:ORCA_BIN }
  if ($env:ORCA_CLI_COMMAND) { $c += $env:ORCA_CLI_COMMAND }
  $c += 'D:\Program Files\Orca\resources\bin\orca.exe'
  foreach ($p in $c) { if ($p -and (Test-Path $p)) { return $p } }
  $g = Get-Command orca.exe -ErrorAction SilentlyContinue
  if ($g) { return $g.Source }
  return $null
}
function Find-Node {
  if ($env:NODE_BIN -and (Test-Path $env:NODE_BIN)) { return $env:NODE_BIN }
  $p = 'C:\Program Files\nodejs\node.exe'
  if (Test-Path $p) { return $p }
  $g = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($g) { return $g.Source }
  return $null
}
function Test-OrcaReady([string]$orca) {
  try {
    $raw = (& $orca status --json 2>$null | Out-String)
    if (-not $raw.Trim()) { return $false }
    $r = ($raw | ConvertFrom-Json).result
    return ([bool]$r.app.running -and [bool]$r.runtime.reachable -and ($r.runtime.state -eq 'ready'))
  } catch { return $false }
}
function Get-NodeProcs { @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue) }
function Select-Match([object[]]$procs, [string]$needle) {
  @($procs | Where-Object { $_.CommandLine -and ((($_.CommandLine) -replace '/', '\') -like "*$needle*") })
}

function Invoke-Tick {
  if (Test-Path $PAUSE) { Write-Log @{ event = 'paused' }; return 0 }
  Trim-Log

  $orca = Find-Orca
  $node = Find-Node
  if (-not $orca -or -not $node) { Write-Log @{ event = 'tool_missing'; orca = "$orca"; node = "$node" }; return 3 }

  # ---- 1) follow Orca's lifecycle: never start it ----
  # The hub needs an Orca terminal handle, so it is supposed to be down while Orca is down.
  # Orca is expected to start at logon; this tick only waits for it (same idea as the
  # watchdog's wait_orca: no alarm, no retry, next tick looks again).
  if (-not (Test-OrcaReady $orca)) {
    Write-Log @{ event = 'wait_orca'; orca = $orca }
    return 0
  }

  $procs   = Get-NodeProcs
  $wdProcs = @(Select-Match $procs 'watchdog.mjs')
  $mbProcs = @(Select-Match $procs 'mailbox-direct.mjs')

  # ---- 2) watchdog: no single-instance protection of its own, so only start when absent ----
  if ($wdProcs.Count -eq 0) {
    if (Test-Path $WDPAUSE) {
      Write-Log @{ event = 'watchdog_paused_skip' }
    } elseif ($DryRun) {
      Write-Log @{ event = 'would_start_watchdog' }
    } else {
      try {
        $pr = Start-Process -FilePath $node -ArgumentList @("`"$WD`"") -WindowStyle Hidden -PassThru -ErrorAction Stop
        Write-Log @{ event = 'start_watchdog'; pid = $pr.Id; script = "$WD" }
      } catch {
        Write-Log @{ event = 'start_watchdog_failed'; msg = "$($_.Exception.Message)"; script = "$WD" }
      }
    }
  } elseif ($wdProcs.Count -gt 1) {
    Write-Log @{ event = 'watchdog_multiple'; count = $wdProcs.Count; pids = (($wdProcs | ForEach-Object { $_.ProcessId }) -join ',') }
  }

  # ---- 3) mailbox-direct (optional): only when a tail target is configured ----
  $mailboxWanted = [bool]($env:MAILBOX_DIRECT_SESSION_ID -or $env:MAILBOX_DIRECT_NATIVE_ID)
  if (-not $mailboxWanted) {
    # not configured -> leave it alone
  } elseif ($mbProcs.Count -eq 0) {
    if ($DryRun) {
      Write-Log @{ event = 'would_start_mailbox' }
    } else {
      try {
        $pr2 = Start-Process -FilePath $node -ArgumentList @("`"$MB`"") -WindowStyle Hidden -PassThru -ErrorAction Stop
        Write-Log @{ event = 'start_mailbox'; pid = $pr2.Id; script = "$MB" }
      } catch {
        Write-Log @{ event = 'start_mailbox_failed'; msg = "$($_.Exception.Message)"; script = "$MB" }
      }
    }
  }

  # ---- 4) read-only snapshot of hub health (watchdog owns the hub) ----
  $hubPid = ''; $hubHandle = ''; $hubHb = ''
  try {
    $hs = (Get-Content $STATE -Raw -Encoding UTF8 -ErrorAction SilentlyContinue | ConvertFrom-Json)
    $hubPid = $hs.pid; $hubHandle = $hs.handle; $hubHb = $hs.heartbeatAt
  } catch { }
  Write-Log @{ event = 'tick_ok'; watchdog = $wdProcs.Count; mailbox = $(if ($mailboxWanted) { $mbProcs.Count } else { 'disabled' });
               hubPid = $hubPid; hubHandle = $hubHandle; hubHeartbeat = $hubHb }
  return 0
}

# ---- single instance: a logon run and a periodic run must not overlap ----
$lock = $null
for ($i = 0; $i -lt 2; $i++) {
  try { $lock = [System.IO.File]::Open($LOCKF, 'CreateNew', 'Write', 'None'); break }
  catch {
    $stale = $false
    try { $stale = ((Get-Item $LOCKF).LastWriteTime -lt (Get-Date).AddMinutes(-5)) } catch { $stale = $true }
    if ($stale) { try { Remove-Item $LOCKF -Force } catch { }; continue }
    exit 0                                   # another run is still working
  }
}
$rc = 1
try {
  if ($lock) { $lock.Write([Text.Encoding]::ASCII.GetBytes("$PID"), 0, "$PID".Length); $rc = Invoke-Tick }
  else { $rc = 0 }
} catch {
  Write-Log @{ event = 'error'; msg = "$($_.Exception.Message)" }
  $rc = 4
} finally {
  try { if ($lock) { $lock.Dispose() } } catch { }
  try { Remove-Item $LOCKF -Force } catch { }
}
exit $rc
