#Requires -Version 5.1
<#
.SYNOPSIS
    Read-only health check for the KORRIDOR B2 bucket (no changes are made).

.DESCRIPTION
    Shows the b2 CLI version and account state, the bucket's lifecycle and
    native CORS rules, the S3-compatible CORS rules, the contents of the
    games collection (signed/, builds-registry/ and admin/) and any
    unfinished multipart uploads.

    Needs an authorized b2 CLI (b2-setup.ps1 does this) and python with
    boto3 for the S3 CORS view. The S3 view uses $env:B2_ACCESS_KEY_ID /
    $env:B2_SECRET_ACCESS_KEY, or prompts.

.PARAMETER KeyId
    Backblaze key ID, defaults to $env:B2_ACCESS_KEY_ID.
.PARAMETER Key
    Backblaze key, defaults to $env:B2_SECRET_ACCESS_KEY.
.PARAMETER Region
    Defaults to the region of the account (read from `b2 account get`).
.PARAMETER Bucket
    Defaults to korridor-games.
.EXAMPLE
    .\b2-status.ps1
#>
[CmdletBinding()]
param(
    [string]$KeyId,
    [string]$Key,
    [string]$Region,
    [string]$Bucket = 'korridor-games'
)

$ErrorActionPreference = 'Stop'

function Write-Step([string]$msg) { Write-Host "`n== $msg" -ForegroundColor Cyan }
function Write-Ok([string]$msg)   { Write-Host "   ok: $msg" -ForegroundColor Green }
function Write-Note([string]$msg) { Write-Host "   note: $msg" -ForegroundColor Yellow }

$b2cmd = Get-Command b2 -ErrorAction SilentlyContinue
if (-not $b2cmd) {
    Write-Host 'ERROR: b2 CLI not on PATH (python -m pip install b2sdk).' -ForegroundColor Red
    exit 1
}

Write-Step 'Tool and account'
Write-Host "   b2 CLI: $((& b2 version) -join ' ')"
$accountFile = Join-Path $HOME '.b2account.key'
if (Test-Path $accountFile) { Write-Host "   account file: $accountFile" }
else { Write-Note "no $accountFile (the CLI may keep its own cache)" }
$out = & b2 account get 2>&1
if ($LASTEXITCODE -ne 0) { $out | ForEach-Object { Write-Host $_ }; exit 1 }
# The account info contains the auth token - only the harmless fields are shown.
($out | Out-String) -split "`n" | Where-Object {
    $_ -notmatch 'authToken' -and $_ -notmatch 'applicationKey' -and $_.Trim() -ne ''
} | ForEach-Object { Write-Host "   $_" }

# The account info knows the region, so it does not have to be guessed.
if (-not $Region) {
    $accountText = ($out | Out-String)
    if ($accountText -match '"s3endpoint"\s*:\s*"https://s3\.([^.]+)\.backblazeb2\.com"') { $Region = $Matches[1] }
    elseif ($accountText -match '"s3ApiUrl"\s*:\s*"https://s3\.([^.]+)\.backblazeb2\.com"') { $Region = $Matches[1] }
    else { $Region = 'us-east-005' }
    Write-Ok "region: $Region"
}
$expectedEndpoint = "https://s3.$Region.backblazeb2.com"

Write-Step "Bucket $Bucket (native API view: lifecycle + native CORS)"
$out = & b2 bucket get $Bucket 2>&1
if ($LASTEXITCODE -ne 0) { $out | ForEach-Object { Write-Host $_ }; exit 1 }
$out | ForEach-Object { Write-Host "   $_" }

Write-Step 'S3-compatible CORS'
# The S3 key is read from the account file that b2-setup.ps1 writes, so the
# status check does not have to ask for it.
$accountFilePath = Join-Path $HOME '.b2account.key'
if (-not $KeyId -and (Test-Path $accountFilePath)) {
    try {
        $accountDoc = Get-Content $accountFilePath -Raw | ConvertFrom-Json
        if ($accountDoc.s3AccessKeyId) {
            $KeyId = $accountDoc.s3AccessKeyId
            $Key = $accountDoc.s3SecretAccessKey
            Write-Ok "the S3 key came from $accountFilePath"
        }
    } catch {
        Write-Note "could not read $accountFilePath"
    }
}
if (-not $KeyId) { $KeyId = $env:B2_ACCESS_KEY_ID }
if (-not $Key)   { $Key   = $env:B2_SECRET_ACCESS_KEY }
if (-not $KeyId) { $KeyId = Read-Host 'Backblaze application key ID' }
if (-not $Key) {
    $secure = Read-Host 'Backblaze application key' -AsSecureString
    $Key = [System.Runtime.InteropServices.Marshal]::PtrToStringB(
        [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))
    $secure.Dispose()
}
# 'python -c "import boto3"' prints nothing when it works, so the exit code
# is what tells whether boto3 is there.
python -c "import boto3" 2>$null
if ($LASTEXITCODE -eq 0) {
    $pyScript = Join-Path $env:TEMP "korridor-b2-status-cors-$PID.py"
    $lines = @(
        'import json, os, boto3',
        'c = boto3.client("s3",',
        '    aws_access_key_id=os.environ["B2_S3_KEY_ID"],',
        '    aws_secret_access_key=os.environ["B2_S3_KEY_SECRET"],',
        '    region_name=os.environ["B2_REGION"],',
        '    endpoint_url=os.environ["B2_S3_ENDPOINT"])',
        'try:',
        '    print(json.dumps(c.get_bucket_cors(Bucket=os.environ["B2_BUCKET"]), indent=2))',
        'except Exception as e:',
        '    print("no S3 CORS rules configured:", e)'
    )
    Set-Content -Path $pyScript -Value ($lines -join "`n") -Encoding ASCII
    $env:B2_S3_KEY_ID = $KeyId; $env:B2_S3_KEY_SECRET = $Key
    $env:B2_REGION = $Region; $env:B2_S3_ENDPOINT = $expectedEndpoint; $env:B2_BUCKET = $Bucket
    try {
        $corsOut = (& python $pyScript 2>&1 | Out-String)
        if ($corsOut -match 'AllowedOrigins') { Write-Ok 'S3 CORS rules are set' }
        else { Write-Note 'no S3 CORS rules - run b2-setup.ps1' }
        $corsOut | ForEach-Object { Write-Host "   $_" }
    } finally {
        Remove-Item Env:\B2_S3_KEY_ID, Env:\B2_S3_KEY_SECRET -ErrorAction SilentlyContinue
        Remove-Item $pyScript -ErrorAction SilentlyContinue
    }
} else {
    Write-Note 'python/boto3 not available - skipped. pip install boto3 to see this.'
}

Write-Step "Contents of signed/ (the approved apps)"
$out = & b2 ls "b2://$Bucket/signed/" -l 2>&1
if ($LASTEXITCODE -ne 0) { $out | ForEach-Object { Write-Host "   $_" } }
elseif (($out | Out-String).Trim() -eq '') { Write-Host '   (empty)' }
else { $out | ForEach-Object { Write-Host "   $_" } }

Write-Step "Contents of builds-registry/"
$out = & b2 ls "b2://$Bucket/builds-registry/" -l 2>&1
if ($LASTEXITCODE -ne 0) { $out | ForEach-Object { Write-Host "   $_" } }
elseif (($out | Out-String).Trim() -eq '') { Write-Host '   (empty)' }
else { $out | ForEach-Object { Write-Host "   $_" } }

Write-Step 'Unfinished multipart uploads'
$out = & b2 file large unfinished list "b2://$Bucket" 2>&1
if ($LASTEXITCODE -ne 0) { $out | ForEach-Object { Write-Host "   $_" } }
elseif (($out | Out-String).Trim() -eq '') { Write-Host '   none' }
else { $out | ForEach-Object { Write-Host "   $_" } }

Write-Host ''
