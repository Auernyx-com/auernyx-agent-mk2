# Auernyx Mk2 — Top-down regression smoke
# Ordered steps:
#  1) Kill stale daemon + locks
#  2) Start daemon read-only
#  3) Verify HTTP negotiation
#  4) Run CLI read-only checks
#  5) Run controlled ops locally (--no-daemon --apply); asks for the approver
#     identity, and skips the apply step if none is typed
#  6) Assert genesis.json exists
#  7) Exit non-zero on any failure

$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $repoRoot

$base = "http://127.0.0.1:43117"
$script:daemonProc = $null

$logsDir = Join-Path $repoRoot 'logs'
$logPath = Join-Path $logsDir 'smoke-topdown.log'
New-Item -ItemType Directory -Force -Path $logsDir | Out-Null
"[SMOKE] $(Get-Date -Format o)" | Out-File -FilePath $logPath -Encoding utf8

function Log([string]$message) {
  $message | Out-File -FilePath $logPath -Encoding utf8 -Append
  Write-Host $message
}

function RequireCommand([string]$name) {
  if (-not (Get-Command $name -ErrorAction SilentlyContinue)) {
    throw "Required command not found on PATH: $name"
  }
}

function Fail([string]$message) {
  Log "[FAIL] $message"
  $script:failed = $true
  $script:failedThisStep = $true
}

function Ok([string]$message) {
  Log "[ OK ] $message"
}

function Skip([string]$message) {
  Log "[SKIP] $message"
  $script:skipped++
}

function TryStep([string]$label, [scriptblock]$fn) {
  Log "[STEP] $label"
  try {
    & $fn
    if (-not $script:failedThisStep) {
      Ok $label
    }
  }
  catch {
    Fail "$label :: $($_.Exception.Message)"
  }
  finally {
    $script:failedThisStep = $false
  }
}

# Only a node process, and with $startedBefore only one that was running by then: the
# daemon's number, or its port, can belong to another program by now.
function StopNodeProcessById([int]$processId, $startedBefore = $null) {
  try {
    $p = Get-Process -Id $processId -ErrorAction SilentlyContinue
    # By its file: outside Windows, node's process name is its thread's name.
    if ($p -and [IO.Path]::GetFileNameWithoutExtension([string]$p.Path) -ne 'node') {
      Log "[NOTE] pid=$processId is $($p.ProcessName), not the daemon; left running"
    }
    elseif ($p -and $startedBefore -and $p.StartTime.ToUniversalTime() -gt $startedBefore) {
      Log "[NOTE] pid=$processId started after the lock was written, so it is not that daemon; left running"
    }
    elseif ($p) {
      Stop-Process -Id $processId -Force -ErrorAction SilentlyContinue
    }
  }
  catch {
    # best-effort
  }
}

# The lock holds "<pid> <start time>". 0 = no usable number in it.
function ReadLockPid([string]$path) {
  $first = ([string](Get-Content -LiteralPath $path -ErrorAction SilentlyContinue | Select-Object -First 1)).Trim() -split '\s+' | Select-Object -First 1
  $number = 0
  if ([int]::TryParse($first, [ref]$number)) { return $number }
  return 0
}

# When that daemon wrote the lock, in UTC. $null = no usable time in it.
function ReadLockTime([string]$path) {
  $text = ([string](Get-Content -LiteralPath $path -ErrorAction SilentlyContinue | Select-Object -First 1)).Trim() -split '\s+' | Select-Object -Skip 1 -First 1
  $time = [DateTimeOffset]::MinValue
  if ([DateTimeOffset]::TryParse($text, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AssumeUniversal, [ref]$time)) { return $time.UtcDateTime }
  return $null
}

function GetDaemonLockPath([string]$root) {
  $normalized = (Resolve-Path $root).Path.ToLowerInvariant()
  $sha = [System.Security.Cryptography.SHA256]::Create()
  $bytes = [System.Text.Encoding]::UTF8.GetBytes($normalized)
  $hash = ($sha.ComputeHash($bytes) | ForEach-Object { $_.ToString('x2') }) -join ''
  $short = $hash.Substring(0, 16)
  return Join-Path $env:TEMP ("auernyx-mk2-daemon-$short.lock")
}

# Same reading as core/governanceLock.ts: locked unless the file says false. No file
# is locked on a sealed install, unlocked otherwise.
function IsGovernanceLocked([string]$root) {
  $path = Join-Path (Join-Path $root 'logs') 'governance.lock.json'
  if (-not (Test-Path -LiteralPath $path)) {
    $seal = Join-Path (Join-Path $root '.auernyx') 'provenance'
    foreach ($name in @('genesis.json', 'seals', 'sealed')) {
      if (Test-Path -LiteralPath (Join-Path $seal $name)) { return $true }
    }
    return $false
  }
  try {
    $lock = Get-Content -LiteralPath $path -Raw | ConvertFrom-Json
    if ($null -eq $lock -or $lock.locked -isnot [bool]) { return $true }
    return $lock.locked
  }
  catch {
    return $true
  }
}

# Stops only the daemon this script started, and removes only that daemon's lock.
# A forced stop gives the daemon no chance to remove the lock itself.
function StopOwnDaemon($proc) {
  if (-not $proc) { return }
  if (-not $proc.HasExited) {
    Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
    if (-not $proc.WaitForExit(5000)) {
      Fail "Daemon pid=$($proc.Id) is still running"
      return
    }
  }

  $daemonLock = GetDaemonLockPath $repoRoot
  if (Test-Path -LiteralPath $daemonLock) {
    if ((ReadLockPid $daemonLock) -eq $proc.Id) { RemoveIfExists $daemonLock }
  }
}

function KillDaemonOnPort([int]$port) {
  try {
    $conns = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
    foreach ($c in $conns) {
      if ($c.OwningProcess -gt 0) {
        StopNodeProcessById $c.OwningProcess
      }
    }
  }
  catch {
    # Fallback (works on more Windows environments)
    try {
      $lines = netstat -ano | Select-String ":$port\s+.*LISTENING\s+\d+$" | ForEach-Object { $_.Line }
      foreach ($line in $lines) {
        $pidStr = ($line -split '\s+')[-1]
        $processId = 0
        if ([int]::TryParse($pidStr, [ref]$processId) -and $processId -gt 0) {
          StopNodeProcessById $processId
        }
      }
    }
    catch {
      # best-effort
    }
  }
}

function RemoveIfExists([string]$path) {
  if (Test-Path -LiteralPath $path) {
    Remove-Item -Force -LiteralPath $path -ErrorAction SilentlyContinue
  }
}

function WaitForDaemonReady([string]$healthUrl) {
  $ready = $false
  for ($i = 0; $i -lt 30; $i++) {
    try {
      Invoke-WebRequest -Uri $healthUrl -TimeoutSec 1 -UseBasicParsing | Out-Null
      $ready = $true
      break
    }
    catch {
      # Invoke-WebRequest throws on a 503, but /health answers 503 when the
      # daemon is running and needs attention. That is up, not failed.
      # No answer at all leaves Response empty, so the status is 0.
      if ([int]$_.Exception.Response.StatusCode -eq 503) {
        Log "[WARN] Daemon is running but reports a problem in this repo (503): $($_.ErrorDetails.Message)"
        $ready = $true
        break
      }
      Start-Sleep -Milliseconds 250
    }
  }

  if (-not $ready) {
    throw "Daemon did not become ready at $healthUrl"
  }
}

function AssertContentType([string]$url, [string]$accept, [string]$mustContain) {
  $headers = @{}
  if ($accept) { $headers['Accept'] = $accept }

  $r = Invoke-WebRequest -Uri $url -Headers $headers -TimeoutSec 4 -UseBasicParsing
  $ct = [string]$r.Headers['Content-Type']
  if (-not ($ct.ToLowerInvariant().Contains($mustContain.ToLowerInvariant()))) {
    throw "Unexpected content-type for $url (Accept=$accept): $ct (expected contains: $mustContain)"
  }
}

function RunCli([string]$label, [string]$cliArgs, [bool]$local, [bool]$writeEnabled, [string]$expectCapability) {
  $envBefore = $env:AUERNYX_WRITE_ENABLED

  try {
    if ($writeEnabled) {
      $env:AUERNYX_WRITE_ENABLED = '1'
    }
    else {
      if (Test-Path Env:AUERNYX_WRITE_ENABLED) { Remove-Item Env:AUERNYX_WRITE_ENABLED -ErrorAction SilentlyContinue }
    }

    $cmd = "node .\\dist\\clients\\cli\\auernyx.js $cliArgs"
    if ($local) {
      if ($cmd -notmatch "--no-daemon") {
        $cmd = "$cmd --no-daemon"
      }
    }

    Log "[CLI ] $label :: $cmd"
    $output = (Invoke-Expression $cmd 2>&1 | Out-String)
    if ($output.Trim().Length -gt 0) {
      Log "[OUT ] $label :: ${output}".TrimEnd()
    }

    if ($LASTEXITCODE -ne 0) {
      throw "exit $LASTEXITCODE"
    }

    # Exit 0 alone does not prove the intended capability ran.
    if ($expectCapability -and $output -notmatch ('"capability":\s*"' + $expectCapability + '"')) {
      throw "exit 0, but $expectCapability did not run"
    }
  }
  finally {
    if ($null -eq $envBefore) {
      if (Test-Path Env:AUERNYX_WRITE_ENABLED) { Remove-Item Env:AUERNYX_WRITE_ENABLED -ErrorAction SilentlyContinue }
    }
    else {
      $env:AUERNYX_WRITE_ENABLED = $envBefore
    }
  }

  Ok $label
}

$script:failed = $false
$script:failedThisStep = $false
$script:skipped = 0
$script:approverIdentity = ''

# Never test over an active lock, and never remove it: only governanceUnlock may.
if (IsGovernanceLocked $repoRoot) {
  Fail 'This repo is governance-locked, so nothing was tested and the lock was left alone. Run governanceUnlock first.'
  Log "[SMOKE] FAIL (see $logPath)"
  exit 2
}

try {
  RequireCommand 'node'

  # Ensure build output exists.
  if (-not (Test-Path -LiteralPath (Join-Path $repoRoot 'dist\\core\\server.js'))) {
    RequireCommand 'npm'
    TryStep 'Build (npm run compile)' {
      & npm run compile | Out-Null
      if ($LASTEXITCODE -ne 0) { throw "exit $LASTEXITCODE" }
    }
  }

  # 1) Kill stale daemon + locks
  TryStep 'Kill stale daemon + locks' {
    $daemonLock = GetDaemonLockPath $repoRoot
    if (Test-Path -LiteralPath $daemonLock) {
      $daemonPid = ReadLockPid $daemonLock
      $lockTime = ReadLockTime $daemonLock
      if ($daemonPid -gt 0 -and $lockTime) { StopNodeProcessById $daemonPid $lockTime }
      RemoveIfExists $daemonLock
    }

    KillDaemonOnPort 43117

    RemoveIfExists (Join-Path $repoRoot 'logs\\ledger.ndjson.lock')
  }

  # 2) Start daemon read-only
  TryStep 'Start daemon read-only' {
    if (Test-Path Env:AUERNYX_WRITE_ENABLED) { Remove-Item Env:AUERNYX_WRITE_ENABLED -ErrorAction SilentlyContinue }

    # TryStep runs this block in a child scope. Without $script: the finally
    # below never sees the process, and the daemon is left running.
    $script:daemonProc = Start-Process -FilePath node -ArgumentList @('dist\\core\\server.js') -WorkingDirectory $repoRoot -PassThru -WindowStyle Hidden
    Log "[DAEMON] started pid=$($script:daemonProc.Id)"
    WaitForDaemonReady "$base/health"
  }

  # 3) Verify HTTP negotiation
  TryStep 'Verify HTTP negotiation' {
    # Default: should render HTML (browser-friendly)
    AssertContentType "$base/" $null 'text/html'

    # Explicit negotiation
    AssertContentType "$base/" 'application/json' 'application/json'
    AssertContentType "$base/" 'text/html' 'text/html'

    AssertContentType "$base/ui" $null 'text/html'
    AssertContentType "$base/ui" 'text/html' 'text/html'
  }

  # 4) Run CLI read-only checks
  TryStep 'Run CLI read-only checks' {
    RunCli 'scan' 'scan --reason "smoke-topdown"' $false $false
    RunCli 'memory' 'memory --reason "smoke-topdown"' $false $false
  }

  # 5) Run controlled ops locally (--no-daemon --apply)
  TryStep 'Run controlled ops locally' {
    RunCli 'baseline post (local)' 'baseline post --reason "smoke-topdown"' $true $false
  }

  # The identity is a human approval: it is typed each run, never read from the config.
  TryStep 'Ask for approver identity' {
    $script:approverIdentity = ([string](Read-Host 'Approver identity for baseline pre --apply (Enter to skip that step)')).Trim()
  }

  if ($script:approverIdentity) {
    TryStep 'Run baseline pre with apply' {
      # Single quotes: RunCli's Invoke-Expression expands the variable, so the
      # typed text is passed as one argument and never parsed as code.
      RunCli 'baseline pre (local, apply, allow-dirty)' 'baseline pre --reason "smoke-topdown" --identity $script:approverIdentity --apply --allow-dirty' $true $true 'baselinePre'
    }
  }
  else {
    Skip 'Run baseline pre with apply :: no approver identity was given, so this was NOT tested'
  }

  # 6) Assert genesis.json exists
  TryStep 'Assert genesis.json exists' {
    $genesis = Join-Path $repoRoot '.auernyx\\provenance\\genesis.json'
    if (-not (Test-Path -LiteralPath $genesis)) {
      throw "Missing genesis.json at $genesis"
    }
  }
}
catch {
  Fail "Unhandled exception: $($_.Exception.Message)"
}
finally {
  try { StopOwnDaemon $script:daemonProc }
  catch { Fail "Stopping the daemon :: $($_.Exception.Message)" }
}

# 7) Exit non-zero on any failure
if ($script:failed) {
  Log "[SMOKE] FAIL (see $logPath)"
  exit 2
}

if ($script:skipped -gt 0) {
  Log "[SMOKE] PASS, $($script:skipped) step SKIPPED (see $logPath)"
  exit 0
}

Log "[SMOKE] PASS"
exit 0
