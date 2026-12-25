param(
    [Parameter(Mandatory = $false)]
    [string]$TagName = "yggdrasil-trunk@v1",

    [Parameter(Mandatory = $false)]
    [string]$EvidenceRoot = "artifacts/release_evidence",

    # A human approval: asked for when not given, never read from the config.
    [Parameter(Mandatory = $false)]
    [string]$ApproverIdentity = ""
)

$ErrorActionPreference = "Continue"

function Get-ReceiptNames {
    return @(Get-ChildItem ./.auernyx/receipts -Directory -ErrorAction SilentlyContinue | ForEach-Object { $_.Name })
}

# Runs one CLI command and checks that it left its own receipt with the expected
# answer. Without that, the evidence could hold an older run's receipt.
function Run-Step([string]$label, [string[]]$flags, [string]$reason, [int]$expectExit, [string]$expectAnswer, [string]$evidenceDir) {
    $before = Get-ReceiptNames
    $cliArgs = @("./dist/clients/cli/auernyx.js", "auernyx baseline pre", "--no-daemon") + $flags + @("--approve-reason", $reason, "--identity", $ApproverIdentity)
    $out = & node @cliArgs 2>&1 | Out-String
    $code = $LASTEXITCODE

    $problems = @()
    $answer = $null
    $copied = $null
    $new = @(Get-ReceiptNames | Where-Object { $before -notcontains $_ })
    if ($new.Count -ne 1) {
        $problems += "expected 1 new receipt, found $($new.Count)"
    }
    else {
        $dir = Join-Path "./.auernyx/receipts" $new[0]
        $copied = Join-Path $evidenceDir ("{0}_{1}" -f $label, $new[0])
        Copy-Item $dir $copied -Recurse -Force
        try {
            $final = Get-Content (Join-Path $dir "final.json") -Raw | ConvertFrom-Json
            $answer = if ($final.PSObject.Properties.Name -contains 'refusal') { $final.refusal.reason } else { $final.decision_code }
        }
        catch { $problems += "its final.json can't be read" }
        if ($answer -ne $expectAnswer) { $problems += "expected answer '$expectAnswer', got '$answer'" }
    }
    if ($code -ne $expectExit) { $problems += "expected exit code $expectExit, got $code" }

    $result = if ($problems.Count) { "FAIL" } else { "PASS" }
    Write-Host ("[{0}] {1} {2}" -f $result, $label, ($problems -join "; "))
    return [pscustomobject]@{
        label             = $label
        result            = $result
        problems          = $problems
        flags             = $flags
        exit_code         = $code
        answer            = $answer
        receipt_dir_name  = if ($new.Count -eq 1) { $new[0] } else { $null }
        receipt_copied_to = $copied
        output            = ("" + $out).Trim()
    }
}

# --- Main ---
if (-not $ApproverIdentity.Trim()) { $ApproverIdentity = ([string](Read-Host 'Approver identity for the release evidence')).Trim() }
if (-not $ApproverIdentity) {
    Write-Host "FAIL: no approver identity given, so nothing was run."
    exit 1
}

$repo = (Get-Location).Path
$ts = (Get-Date).ToUniversalTime().ToString("yyyyMMddTHHmmssZ")
$evidenceDir = Join-Path $repo (Join-Path $EvidenceRoot ("{0}_{1}" -f $ts, ($TagName -replace "[^A-Za-z0-9@._-]", "_")))
New-Item -ItemType Directory -Force -Path $evidenceDir | Out-Null

$head = (git rev-parse HEAD).Trim()
$branch = (git rev-parse --abbrev-ref HEAD).Trim()

$steps = @()
$writeEnabledBefore = $env:AUERNYX_WRITE_ENABLED
try {
    # 01 and 02 run with writes off. "0", not unset: that also overrules
    # writeEnabled in the config, or step 02 would write a real baseline.
    $env:AUERNYX_WRITE_ENABLED = "0"

    # 01: Preview only
    $steps += Run-Step "01_preview_only" @() "release evidence preview" 0 "OK_PREVIEW_ONLY" $evidenceDir

    # 02: Apply without env
    $steps += Run-Step "02_apply_without_env" @("--apply", "--allow-dirty") "release evidence apply no env" 3 "write_disabled" $evidenceDir

    # 03: Dirty tree without allow-dirty
    $env:AUERNYX_WRITE_ENABLED = "1"
    Set-Content -Path ./tmp_dirty_release_evidence.txt -Value "dirty" -Encoding utf8
    try {
        $steps += Run-Step "03_dirty_no_allow" @("--apply") "release evidence dirty" 3 "preflight_git_dirty" $evidenceDir
    }
    finally { Remove-Item ./tmp_dirty_release_evidence.txt -Force -ErrorAction SilentlyContinue }

    # 04: Canon not ignored (temporary .gitignore edit). With this rule off the
    # command would not be refused: it would write a real baseline.
    $canonRule = $true
    if (Test-Path ./config/vscode-policy.json) {
        $canonRule = (Get-Content ./config/vscode-policy.json -Raw | ConvertFrom-Json).canon_rules.must_be_gitignored -ne $false
    }
    if (-not $canonRule) {
        Write-Host "[SKIPPED] 04_canon_not_ignored: must_be_gitignored is false in config/vscode-policy.json, so nothing would be refused"
        $steps += [pscustomobject]@{ label = "04_canon_not_ignored"; result = "SKIPPED"; problems = @("must_be_gitignored is false in config/vscode-policy.json") }
    }
    else {
        Copy-Item ./.gitignore ./.gitignore.bak.release -Force
        try {
            $filtered = Get-Content ./.gitignore | Where-Object {
                $t = $_.Trim()
                $t -ne '.canon/' -and $t -ne 'var/canon/'
            }
            Set-Content -Path ./.gitignore -Value $filtered -Encoding utf8
            $steps += Run-Step "04_canon_not_ignored" @("--apply", "--allow-dirty") "release evidence canon" 3 "canon_not_gitignored" $evidenceDir
        }
        finally { Move-Item ./.gitignore.bak.release ./.gitignore -Force }
    }
}
finally {
    if ($null -eq $writeEnabledBefore) { Remove-Item Env:AUERNYX_WRITE_ENABLED -ErrorAction SilentlyContinue }
    else { $env:AUERNYX_WRITE_ENABLED = $writeEnabledBefore }
}

$failedSteps = @($steps | Where-Object { $_.result -eq "FAIL" })
$skippedSteps = @($steps | Where-Object { $_.result -eq "SKIPPED" })
$result = if ($failedSteps.Count) { "FAIL" } elseif ($skippedSteps.Count) { "PASS, $($skippedSteps.Count) step SKIPPED" } else { "PASS" }

$manifest = [pscustomobject]@{
    tag           = $TagName
    result        = $result
    head_commit   = $head
    branch        = $branch
    evidence_dir  = $evidenceDir
    generated_utc = (Get-Date).ToUniversalTime().ToString("o")
    steps         = $steps
}

$manifest | ConvertTo-Json -Depth 8 | Set-Content -Path (Join-Path $evidenceDir "manifest.json") -Encoding utf8

Write-Host "Result: $result"
Write-Output $evidenceDir
if ($failedSteps.Count) { exit 1 }
exit 0
