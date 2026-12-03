#Requires -Version 5.1
<#
.SYNOPSIS
    One-time Backblaze B2 setup for the KORRIDOR IPA signer.

.DESCRIPTION
    Idempotent - safe to re-run. Steps:
      1. Checks that the `b2` CLI (and python) are installed.
      2. Authorizes the CLI with the given key and writes the classic
         ~/.b2account.key account file (the file the b2 CLI has always used
         to cache the account; newer CLI versions keep their own cache in
         ~/.b2_account_info and ignore this file).
      3. Creates the private bucket 'korridor-uploads' (allPrivate) if it is
         missing.
      4. Sets the CORS rules of the bucket:
           - the native B2 rules (b2 bucket update --cors-rules), and
           - the S3 compatible rules (PutBucketCors via boto3), which are the
             ones the browser actually needs, because the page PUTs the
             multipart parts straight to s3.<region>.backblazeb2.com.
         The browser needs these operations:
           PutObject               -> PUT      (s3_put)
           GetObject               -> GET      (s3_get)
           ListBucket              -> GET      (s3_get / bucket request)
           AbortMultipartUpload    -> DELETE   (s3_delete)
           ListBucketMultipartUploads -> GET   (s3_get / bucket request)
         and the ETag header has to be exposed, because the page needs it to
         finish the multipart upload.
      5. Adds a lifecycle backstop: uploads/ipas/ are hidden after 3 days and
         deleted after 4. The Worker's hourly cron already removes staged
         uploads after 24 h - this only covers a Worker that is down.
      6. Prints the endpoint and the region, plus every value the Worker
         secrets and the GitHub Actions secrets need.

    The key used: pass the S3-compatible key pair (the same one the Worker
    and GitHub Actions will use). A master key works too. A key that is not
    S3-compatible will pass steps 1-3 but fail step 4 with an auth error -
    in that case generate an S3-compatible pair in the Backblaze console
    (Buckets > korridor-uploads > application key with S3-compatible access).

.PARAMETER KeyId
    Backblaze application key ID. Defaults to $env:B2_ACCESS_KEY_ID, else a prompt.
.PARAMETER Key
    Backblaze application key. Defaults to $env:B2_SECRET_ACCESS_KEY, else a prompt.
.PARAMETER Region
    The bucket's B2 region. Defaults to us-west-004.
.PARAMETER Bucket
    Bucket name. Defaults to korridor-uploads.
.PARAMETER AccountFile
    Where the .b2account.key file is written. Defaults to ~/.b2account.key.
.PARAMETER SkipS3Cors
    Skip the S3 compatible CORS step (only the native rules are set).
.EXAMPLE
    .\b2-setup.ps1 -KeyId AKIA... -Key <secret>
#>
[CmdletBinding()]
param(
    [string]$KeyId,
    [string]$Key,
    [string]$Region = 'us-west-004',
    [string]$Bucket = 'korridor-uploads',
    [string]$AccountFile = (Join-Path $HOME '.b2account.key'),
    [switch]$SkipS3Cors
)

$ErrorActionPreference = 'Stop'

$pagesOrigin = 'https://korridor-ipa-signer.pages.dev'
$devOrigins  = @('http://localhost:8787', 'http://127.0.0.1:8787')
$expectedS3ApiUrl = "https://s3.$Region.backblazeb2.com"
$tmpDir = Join-Path $env:TEMP "korridor-b2-$PID"

function Write-Step([string]$msg) { Write-Host "`n== $msg" -ForegroundColor Cyan }
function Write-Ok([string]$msg)   { Write-Host "   ok: $msg" -ForegroundColor Green }
function Write-Note([string]$msg) { Write-Host "   note: $msg" -ForegroundColor Yellow }
function Fail([string]$msg)       { Write-Host "`nERROR: $msg" -ForegroundColor Red; exit 1 }

# Run the b2 CLI with an exact argument list.
#
# The JSON arguments (--cors-rules, --lifecycle-rule) are passed through the
# environment, because Windows PowerShell mangles the double quotes of a
# native command line argument. The helper replaces the placeholder {JSON}
# with the content of $env:B2_SETUP_JSON before it calls the CLI.
function Invoke-B2([string[]]$Arguments, [string]$Json = $null) {
    $b2 = (Get-Command b2 -ErrorAction SilentlyContinue).Source
    if (-not $b2) { Fail 'the b2 CLI was not found on PATH (install with: python -m pip install b2sdk).' }

    if ($null -eq $Json) {
        $out = & $b2 @Arguments 2>&1
        return [pscustomobject]@{ Code = $LASTEXITCODE; Out = ($out | Out-String) }
    }

    if (-not (Test-Path $tmpDir)) { New-Item -ItemType Directory -Path $tmpDir | Out-Null }
    $helper = Join-Path $tmpDir 'b2-run.py'
    if (-not (Test-Path $helper)) {
        Set-Content -Path $helper -Encoding ASCII -Value @'
import os
import subprocess
import sys

args = sys.argv[1:]
payload = os.environ.get("B2_SETUP_JSON", "")
args = [payload if a == "{JSON}" else a for a in args]
proc = subprocess.run(["b2"] + args, capture_output=True, text=True,
                      encoding="utf-8", errors="replace")
sys.stdout.write(proc.stdout or "")
sys.stderr.write(proc.stderr or "")
sys.exit(proc.returncode)
'@
    }
    $env:B2_SETUP_JSON = $Json
    try {
        $out = & python $helper @Arguments 2>&1
        $code = $LASTEXITCODE
    } finally {
        Remove-Item Env:\B2_SETUP_JSON -ErrorAction SilentlyContinue
    }
    return [pscustomobject]@{ Code = $code; Out = ($out | Out-String) }
}

# ---------------------------------------------------------------- pre-flight
Write-Step '1/7 Checking the tools'
$b2cmd = Get-Command b2 -ErrorAction SilentlyContinue
if (-not $b2cmd) {
    Fail 'the b2 CLI was not found on PATH (install with: python -m pip install b2sdk).'
}
$b2Version = (Invoke-B2 @('version')).Out.Trim()
Write-Ok "b2 CLI: $b2Version"
$pythonCmd = Get-Command python -ErrorAction SilentlyContinue
if (-not $pythonCmd) {
    Fail 'python was not found on PATH (needed for the S3 CORS step).'
}
Write-Ok "python: $((& python --version) -join ' ')"

# --------------------------------------------------------------- credentials
if (-not $KeyId) { $KeyId = $env:B2_ACCESS_KEY_ID }
if (-not $Key)   { $Key   = $env:B2_SECRET_ACCESS_KEY }
if (-not $KeyId) { $KeyId = Read-Host 'Backblaze application key ID' }
if (-not $Key) {
    $secure = Read-Host 'Backblaze application key' -AsSecureString
    $Key = [System.Runtime.InteropServices.Marshal]::PtrToStringB(
        [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))
    $secure.Dispose()
}
if ($Key.Length -lt 30) { Fail 'the key looks too short - re-copy the whole key.' }

# ------------------------------------------------------------ authorize + key file
Write-Step '2/7 Authorizing the b2 CLI and writing the account file'

# `b2 account authorize` is the current command, `b2 authorize-account` is
# the old name that older CLI versions use. Try both.
$auth = Invoke-B2 @('account', 'authorize', $KeyId, $Key)
if ($auth.Code -ne 0) {
    Write-Note "'b2 account authorize' failed, trying the old 'b2 authorize-account'..."
    $auth = Invoke-B2 @('authorize-account', $KeyId, $Key)
}
if ($auth.Code -ne 0) {
    $auth.Out | ForEach-Object { Write-Host "   $_" }
    Fail 'b2 authorize-account failed. The key must at least be able to list buckets (listBuckets). Try the master key from secure.backblaze.com/B2 or an app key with writeBuckets.'
}
$auth.Out | ForEach-Object { Write-Host "   $_" }

$account = (Invoke-B2 @('account', 'get')).Out
$accountId = ''
$s3ApiUrl = ''
if ($account -match '"accountId"\s*:\s*"([^"]+)"') { $accountId = $Matches[1] }
elseif ($account -match 'accountId[:\s]+(\S+)')    { $accountId = $Matches[1] }
if ($account -match '"s3ApiUrl"\s*:\s*"([^"]+)"') { $s3ApiUrl = $Matches[1] }
elseif ($account -match 's3ApiUrl[:\s]+(\S+)')    { $s3ApiUrl = $Matches[1] }
Write-Ok "account ${accountId:-unknown} (s3ApiUrl: ${s3ApiUrl:-unknown})"
if ($s3ApiUrl -and ($s3ApiUrl.TrimEnd('/') -ne $expectedS3ApiUrl.TrimEnd('/'))) {
    Write-Note "your key's S3 URL is $s3ApiUrl but $Region was requested - check the bucket's region on the Backblaze console (Buckets > $Bucket)."
    $Region = ($s3ApiUrl -replace '^https://s3\.', '' -replace '\.backblazeb2\.com/?$', '')
}

# The account file the b2 CLI has always used. It holds the account id, the
# application key and the S3 endpoint.
$accountJson = [ordered]@{
    accountId       = $accountId
    applicationKeyId = $KeyId
    applicationKey  = $Key
    allowed         = [ordered]@{ 'b2 api *' = $true; 's3 *' = $true }
    s3ApiUrl        = $expectedS3ApiUrl
}
$accountJson | ConvertTo-Json -Depth 5 | Set-Content -Path $AccountFile -Encoding ASCII
# Only the current user may read the key file.
if (Get-Command icacls -ErrorAction SilentlyContinue) {
    & icacls $AccountFile /inheritance:r /grant:r "$($env:USERNAME):(R,W)" | Out-Null
}
Write-Ok "account file written: $AccountFile"

# ---------------------------------------------------------------- bucket
Write-Step "3/7 Bucket $Bucket"
$bucketList = (Invoke-B2 @('bucket', 'list', '--json')).Out
$hasBucket = $bucketList -match ('"bucketName"\s*:\s*"' + [regex]::Escape($Bucket) + '"')
if (-not $hasBucket) {
    # `b2 bucket list --json` prints one object per bucket in the newer CLI
    # versions, so also look for the plain name.
    $hasBucket = $bucketList -match ('\b' + [regex]::Escape($Bucket) + '\b')
}
if ($hasBucket) {
    Write-Ok "bucket $Bucket already exists"
} else {
    $created = Invoke-B2 @('bucket', 'create', $Bucket, 'allPrivate')
    if ($created.Code -ne 0) {
        $created.Out | ForEach-Object { Write-Host "   $_" }
        Fail 'bucket create failed.'
    }
    $created.Out | ForEach-Object { Write-Host "   $_" }
    Write-Ok "created bucket $Bucket (allPrivate)"
}

# ---------------------------------------------------------- native B2 CORS
Write-Step '4/7 Native B2 CORS rules'
# The native API only knows these operation names (the S3 compatible ones
# map to the HTTP methods of the S3 CORS rule):
#   s3_put  -> PutObject          s3_get  -> GetObject / ListBucket
#   s3_delete -> AbortMultipartUpload / DeleteObject
#   s3_head -> HeadObject
#   b2_upload_file / b2_upload_part / b2_download_file_by_name -> native API
$corsRules = @(
    [ordered]@{
        corsRuleName    = 'korridor-pages'
        allowedOrigins = @($pagesOrigin) + $devOrigins
        allowedOperations = @(
            's3_put',
            's3_get',
            's3_head',
            's3_delete',
            'b2_upload_file',
            'b2_upload_part',
            'b2_download_file_by_name'
        )
        allowedHeaders = @('*')
        exposeHeaders  = @('ETag')
        maxAgeSeconds  = 3600
    }
)
$corsJson = ConvertTo-Json -InputObject $corsRules -Depth 6 -Compress
$corsUpdate = Invoke-B2 @('bucket', 'update', '--cors-rules', '{JSON}', $Bucket, 'allPrivate') $corsJson
if ($corsUpdate.Code -ne 0) {
    $corsUpdate.Out | ForEach-Object { Write-Host "   $_" }
    Fail 'could not set the native CORS rules.'
}
Write-Ok 'native CORS rules set (PutObject / GetObject / ListBucket / AbortMultipartUpload, ETag exposed)'

# ------------------------------------------------------- S3 compatible CORS
Write-Step '5/7 S3 compatible CORS rules (the path the browser uses)'
if ($SkipS3Cors) {
    Write-Note 'skipped because -SkipS3Cors was given'
} else {
    if (-not (python -c "import boto3" 2>$null)) {
        Write-Note 'installing boto3 ...'
        $pipOut = & python -m pip install --quiet --disable-pip-version-check boto3 2>&1
        if ($LASTEXITCODE -ne 0) {
            $pipOut | ForEach-Object { Write-Host "   $_" }
            Fail 'pip install boto3 failed.'
        }
    }
    $pyScript = Join-Path $tmpDir 'b2-s3-cors.py'
    if (-not (Test-Path $tmpDir)) { New-Item -ItemType Directory -Path $tmpDir | Out-Null }
    $originList = @($pagesOrigin) + $devOrigins
    $pyLines = @(
        'import json, os',
        'import boto3',
        'key_id   = os.environ["B2_S3_KEY_ID"]',
        'secret   = os.environ["B2_S3_KEY_SECRET"]',
        'region   = os.environ["B2_REGION"]',
        'endpoint = os.environ["B2_S3_ENDPOINT"]',
        'bucket   = os.environ["B2_BUCKET"]',
        'origins  = json.loads(os.environ["B2_CORS_ORIGINS"])',
        '# The HTTP methods cover the S3 operations the page needs:',
        '#   PUT   -> PutObject (the multipart parts)',
        '#   GET   -> GetObject / ListBucket / ListBucketMultipartUploads',
        '#   DELETE-> AbortMultipartUpload',
        'config   = {"CORSRules": [{',
        '    "AllowedOrigins": origins,',
        '    "AllowedMethods": ["GET", "PUT", "POST", "DELETE", "HEAD"],',
        '    "AllowedHeaders": ["*"],',
        '    "ExposeHeaders": ["ETag"],',
        '    "MaxAgeSeconds": 3600,',
        '}]}',
        'c = boto3.client("s3", aws_access_key_id=key_id, aws_secret_access_key=secret,',
        '                  region_name=region, endpoint_url=endpoint)',
        'c.put_bucket_cors(Bucket=bucket, CORSConfiguration=config)',
        'print(json.dumps(c.get_bucket_cors(Bucket=bucket), indent=2))'
    )
    Set-Content -Path $pyScript -Value ($pyLines -join "`n") -Encoding ASCII

    $env:B2_S3_KEY_ID     = $KeyId
    $env:B2_S3_KEY_SECRET = $Key
    $env:B2_REGION        = $Region
    $env:B2_S3_ENDPOINT   = $expectedS3ApiUrl
    $env:B2_BUCKET        = $Bucket
    $env:B2_CORS_ORIGINS  = ($originList | ConvertTo-Json -Compress)
    try {
        $corsOut = (& python $pyScript 2>&1 | Out-String)
        $corsCode = $LASTEXITCODE
    } finally {
        Remove-Item Env:\B2_S3_KEY_ID, Env:\B2_S3_KEY_SECRET, Env:\B2_REGION,
                            Env:\B2_S3_ENDPOINT, Env:\B2_BUCKET, Env:\B2_CORS_ORIGINS `
                            -ErrorAction SilentlyContinue
    }
    if ($corsCode -ne 0 -or $corsOut -notmatch 'AllowedOrigins') {
        $corsOut | ForEach-Object { Write-Host "   $_" }
        Fail ("the S3 CORS step failed:`n" + $corsOut + "`nThe key is probably not S3 compatible - create one in the Backblaze console (Buckets > $Bucket > application key with S3-compatible access).")
    }
    $corsOut | ForEach-Object { Write-Host "   $_" }
    Write-Ok 'S3 CORS rules set (the browser may PUT the parts and read the ETag)'
}

# ------------------------------------------------------------ lifecycle
Write-Step '6/7 Lifecycle: delete uploads/ipas/ after 4 days'
# The rule is a backstop for a Worker that is down. The Worker itself removes
# a staged upload 24 hours after it was uploaded.
$lifecycleRule = '{"fileNamePrefix":"uploads/ipas/","daysFromUploadingToHiding":3,"daysFromHidingToDeleting":1}'
$lifeUpdate = Invoke-B2 @('bucket', 'update', '--lifecycle-rule', '{JSON}', $Bucket, 'allPrivate') $lifecycleRule
if ($lifeUpdate.Code -ne 0) {
    $lifeUpdate.Out | ForEach-Object { Write-Host "   $_" }
    Fail 'could not set the lifecycle rule.'
}
Write-Ok 'uploads/ipas/ is hidden after 3 days and deleted after 4 (the Worker cron removes staged uploads after 24 h anyway)'

# ---------------------------------------------------------------- summary
Write-Step '7/7 Bucket info'
(Invoke-B2 @('bucket', 'get', $Bucket)).Out | ForEach-Object { Write-Host "   $_" }

$summary = @"

All done. The values the rest of the setup needs:

  B2_ACCESS_KEY_ID      $KeyId
  B2_SECRET_ACCESS_KEY  <the key used above>
  B2_BUCKET             $Bucket
  B2_REGION             $Region
  B2_S3_ENDPOINT        $expectedS3ApiUrl
  S3 endpoint           https://s3.$Region.backblazeb2.com
  account id            ${accountId:-unknown}
  account file          $AccountFile

Set the Cloudflare Worker secrets (in the repo's worker/ directory):

  npx wrangler secret put B2_ACCESS_KEY_ID
  npx wrangler secret put B2_SECRET_ACCESS_KEY

Set the GitHub repository secrets (repo: XiaolanLin808/ipa-web-signer):

  gh secret set B2_ACCESS_KEY_ID     --repo XiaolanLin808/ipa-web-signer --body "$KeyId"
  gh secret set B2_SECRET_ACCESS_KEY --repo XiaolanLin808/ipa-web-signer --body "<the key>"
  gh secret set B2_BUCKET            --repo XiaolanLin808/ipa-web-signer --body "$Bucket"
  gh secret set B2_REGION            --repo XiaolanLin808/ipa-web-signer --body "$Region"
  gh secret set B2_S3_ENDPOINT       --repo XiaolanLin808/ipa-web-signer --body "$expectedS3ApiUrl"

Then deploy (worker/ directory):  npx wrangler deploy
Verify any time:                  .\b2-status.ps1
"@
Write-Host $summary -ForegroundColor Green

if (Test-Path $tmpDir) { Remove-Item $tmpDir -Recurse -Force -ErrorAction SilentlyContinue }
