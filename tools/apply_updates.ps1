# tools/apply_updates.ps1
# Fail-closed update applier for Mk2 update payloads.
# Applies ONE payload from updates/incoming/, logs to NDJSON, moves payload to quarantine.

[CmdletBinding()]
param(
  [string]$RepoRoot = (Get-Location).Path,
  [string]$Incoming = "updates/incoming",
  [string]$QuarantineRoot = "C:\_QUARANTINE_",
  [string]$ActorId = $env:USERNAME,
  [string]$PayloadId = "",  # optional: specify which payload folder to apply
  [switch]$EnforceIntentIdInRepo
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Sha256File($Path) {
  (Get-FileHash -Algorithm SHA256 -LiteralPath $Path).Hash.ToLower()
}

function Fail($Msg) {
  throw "FAIL-CLOSED: $Msg"
}

# What a payload may never replace: git, governance, the core, settings, records,
# built files, and the scripts that check a payload or a pull request.
$ProtectedTop = @(".github", ".auernyx", ".kintsugi", "kintsugi", "config", "core", "governance", "logs", "dist")
$ProtectedAnywhere = @(".git", "node_modules")
$ProtectedFiles = @("tools/apply_updates.ps1", "tools/mk2_momentum.ps1", "tools/ci_gate.py", "tools/bastion_secondary.py")

# Returns why a target is refused, or "" when it is fine.
function TargetProblem([string]$Rel) {
  $parts = @($Rel -split '[\\/]')
  foreach ($part in $parts) {
    # Also refuses the other spellings Windows accepts for a name: ".git.", ".git ",
    # "GIT~1", ".git::$INDEX_ALLOCATION", and "./.git".
    if ($part -eq "" -or $part -match '[. ]$' -or $part -match '[\x00-\x1f:*?"<>|~]') { return "unsafe path" }
    if ($ProtectedAnywhere -contains $part) { return "protected path" }
  }
  if ($ProtectedTop -contains $parts[0]) { return "protected path" }
  if ($ProtectedFiles -contains ($parts -join "/")) { return "protected file" }

  $at = $repo
  for ($i = 0; $i -lt $parts.Count; $i++) {
    $at = Join-Path $at $parts[$i]
    $item = Get-Item -Force -LiteralPath $at -ErrorAction SilentlyContinue
    if (!$item) { return "" }
    if (@("SymbolicLink", "Junction") -contains $item.LinkType) { return "goes through a link" }
    $last = $i -eq $parts.Count - 1
    if ($last -and $item.PSIsContainer) { return "a folder has that name" }
    if (!$last -and !$item.PSIsContainer) { return "a file is in the way" }
  }
  return ""
}

$repo = (Resolve-Path $RepoRoot).Path
$nested = Join-Path $repo "updates\updates"
if (Test-Path $nested) {
  Fail "Nested updates\updates detected. Extract payload zips to repo root, not inside updates\."
}
$incomingPath = Join-Path $repo $Incoming

if (!(Test-Path $incomingPath)) {
  Fail "Incoming folder not found: $incomingPath"
}

$payloadDirs = @(Get-ChildItem -Path $incomingPath -Directory | Sort-Object Name)
if ($PayloadId) {
  $payloadDirs = @($payloadDirs | Where-Object { $_.Name -eq $PayloadId })
  if ($payloadDirs.Count -ne 1) { Fail "PayloadId not found in incoming: $PayloadId" }
} else {
  if ($payloadDirs.Count -eq 0) { Fail "No payload found in updates/incoming." }
  if ($payloadDirs.Count -gt 1) { Fail "Multiple payloads present. Specify -PayloadId to apply one." }
}

$payloadDir = $payloadDirs[0].FullName
$payloadName = $payloadDirs[0].Name

$manifest = Join-Path $payloadDir "manifest.json"
$manifestSha = Join-Path $payloadDir "manifest.sha256"
$filesRoot = Join-Path $payloadDir "files"

if (!(Test-Path $manifest))    { Fail "Missing manifest.json in payload: $payloadDir" }
if (!(Test-Path $manifestSha)) { Fail "Missing manifest.sha256 in payload: $payloadDir" }
if (!(Test-Path $filesRoot))   { Fail "Missing files/ folder in payload: $payloadDir" }

$expectedManifestHash = (Get-Content $manifestSha -Raw).Trim().ToLower()
$actualManifestHash = Sha256File $manifest
if ($expectedManifestHash -ne $actualManifestHash) {
  Fail "manifest.sha256 mismatch. expected=$expectedManifestHash actual=$actualManifestHash"
}

$man = Get-Content $manifest -Raw | ConvertFrom-Json
if (!$man.payloadId) { Fail "manifest.payloadId missing" }
if ($man.payloadId -ne $payloadName) { Fail "payload folder name must equal manifest.payloadId" }
if (!$man.intentId)  { Fail "manifest.intentId missing" }
if (!$man.files)     { Fail "manifest.files missing/empty" }

if ($EnforceIntentIdInRepo) {
  $intentId = [string]$man.intentId
  if ($intentId -eq "0000000000000-deadbeef") {
    Fail "manifest.intentId is placeholder (0000000000000-deadbeef); replace with a real intentId before applying with -EnforceIntentIdInRepo."
  }
  $intentDir = Join-Path $repo "governance\alteration-program\intent"
  if (!(Test-Path $intentDir)) { Fail "Intent directory missing: $intentDir" }
  # The whole ID: part of one, or "*", would match somebody else's intent.
  if ($intentId -notmatch '^[A-Za-z0-9][A-Za-z0-9_-]*$' -or !(Test-Path -LiteralPath (Join-Path $intentDir "$intentId.json") -PathType Leaf)) { Fail "manifest.intentId not found in repo intent directory: $intentId" }
}

# Check every file before the first one is replaced.
$todo = @()
$seen = @{}
foreach ($f in $man.files) {
  if (!$f.relPath -or !$f.sha256 -or ($null -eq $f.bytes)) { Fail "manifest.files entry missing relPath/sha256/bytes" }
  $rel = [string]$f.relPath
  $problem = TargetProblem $rel
  if ($problem) { Fail "Refused relPath in manifest: $rel ($problem)" }
  $key = ($rel -replace '\\', '/').ToLowerInvariant()
  if ($seen.ContainsKey($key)) { Fail "Listed twice in manifest: $rel" }
  $seen[$key] = $true

  $src = Join-Path $filesRoot $rel
  if (!(Test-Path -LiteralPath $src -PathType Leaf)) { Fail "File listed in manifest not found in payload: $rel" }
  if ((Get-Item -Force -LiteralPath $src).Length -ne [int64]$f.bytes) { Fail "Byte length mismatch for $rel" }
  if ((Sha256File $src) -ne ([string]$f.sha256).ToLower()) { Fail "SHA256 mismatch for $rel" }

  $todo += [pscustomobject]@{ rel = $rel; src = $src; dst = (Join-Path $repo $rel); saved = "" }
}

$logPath = Join-Path $repo "governance/alteration-program/logs/update_apply.ndjson"
New-Item -ItemType Directory -Force -Path (Split-Path $logPath -Parent) | Out-Null

$branchName = ""
try { $branchName = (git -C $repo rev-parse --abbrev-ref HEAD) } catch { $branchName = "unknown" }

function LogEvent([string]$Name, [string]$Result, [int]$FilesApplied, [string]$Notes) {
  $event = [ordered]@{
    event          = $Name
    payloadId      = $man.payloadId
    intentId       = $man.intentId
    branch         = $branchName
    appliedAt      = (Get-Date).ToUniversalTime().ToString("o")
    actorId        = $ActorId
    result         = $Result
    filesApplied   = $FilesApplied
    manifestSha256 = $actualManifestHash
    notes          = $Notes
  }
  ($event | ConvertTo-Json -Compress) | Add-Content -LiteralPath $logPath
}

# Anything that can fail comes before the first change: the quarantine folder,
# the log, and a copy of every file that will be replaced.
New-Item -ItemType Directory -Force -Path $QuarantineRoot | Out-Null
$backup = Join-Path ([IO.Path]::GetTempPath()) ("mk2-update-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $backup | Out-Null
for ($n = 0; $n -lt $todo.Count; $n++) {
  if (Test-Path -LiteralPath $todo[$n].dst) {
    $todo[$n].saved = Join-Path $backup $n
    Copy-Item -Force -LiteralPath $todo[$n].dst -Destination $todo[$n].saved
  }
}
LogEvent "update_started" "started" 0 ("replacing: " + (($todo | ForEach-Object { $_.rel }) -join ", "))

$touched = @()
try {
  foreach ($t in $todo) {
    New-Item -ItemType Directory -Force -Path (Split-Path $t.dst -Parent) | Out-Null
    $touched += $t
    Copy-Item -Force -LiteralPath $t.src -Destination $t.dst
  }
} catch {
  $why = $_.Exception.Message
  $stuck = @()
  foreach ($t in $touched) {
    try {
      if ($t.saved) { Copy-Item -Force -LiteralPath $t.saved -Destination $t.dst }
      elseif (Test-Path -LiteralPath $t.dst) { Remove-Item -Force -LiteralPath $t.dst }
    } catch { $stuck += $t.rel }
  }
  if ($stuck.Count -gt 0) {
    $outcome = "NOT put back: $($stuck -join ', '). The old files are in $backup"
  } else {
    $outcome = "the old files were put back"
    Remove-Item -Recurse -Force -LiteralPath $backup -ErrorAction SilentlyContinue
  }
  LogEvent "update_failed" "failed" 0 "$why; $outcome"
  Fail "Copying stopped: $why; $outcome"
}
Remove-Item -Recurse -Force -LiteralPath $backup -ErrorAction SilentlyContinue

LogEvent "update_applied" "success" $todo.Count "payload goes to quarantine"

$stamp = (Get-Date).ToString("yyyyMMdd-HHmmss")
$quarantineTarget = Join-Path $QuarantineRoot ("{0}-updates-{1}" -f $payloadName, $stamp)
Move-Item -Force -LiteralPath $payloadDir -Destination $quarantineTarget
if (Test-Path -LiteralPath $payloadDir) { Fail "Payload is still in updates/incoming after apply: $payloadName" }

Write-Host "APPLY OK: payload=$payloadName filesApplied=$($todo.Count) quarantined=$quarantineTarget"
