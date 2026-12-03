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
         ~/.b2_account_info and ignore this file). The region is read from
         the account info, so it does not have to be guessed.
      3. Creates the private bucket 'korridor-uploads' (allPrivate) if it is
         missing.
      4. Sets the CORS rules of the bucket with the S3 compatible API
         (PutBucketCors). That is the configuration the browser needs,
         because the page PUTs the multipart parts straight to
         s3.<region>.backblazeb2.com:
           PutObject               -> PUT
           GetObject               -> GET
           ListBucket              -> GET on the bucket
           AbortMultipartUpload    -> DELETE
           ListBucketMultipartUploads -> GET on the bucket
         and the ETag header has to be exposed, because the page needs it to
         finish the multipart upload.

         Backblaze keeps ONE set of CORS rules per bucket. A rule that was
         written through the native API cannot be read back with
         GetBucketCors, and PutBucketCors refuses to run while such a rule
         exists ("The bucket contains B2 Native CORS rules"). So the script
         writes the S3 compatible rules and, if the bucket still has native
         rules from an earlier run, it clears them first.
      5. Adds a lifecycle backstop: uploads/ipas/ are hidden after 3 days and
         deleted after 4. The Worker's hourly cron already removes staged
         uploads after 24 h - this only covers a Worker that is down.
      6. Prints the endpoint and the region, plus every value the Worker
         secrets and the GitHub Actions secrets need.
      7. With -ApplySecrets it also sets the Cloudflare Worker secrets and
         the GitHub repository secrets (the key is piped into wrangler and
         gh, it never appears on a command line).

    The key used: one Backblaze application key (the master key from
    secure.backblaze.com/B2 works). It needs
      - listBuckets   (the CLI always needs it, and so does the S3 API),
      - writeBuckets  (create the bucket, set the CORS and lifecycle rules),
      - readBuckets   (read the bucket back in the status check),
      - listFiles / readFiles / writeFiles / deleteFiles (the S3 API calls
        the Worker, the workflow and the browser make).
    The same key is used for the native API and for the S3 compatible API.
    The script checks that with a real S3 call (ListBuckets); if the key is
    not accepted there, an S3 compatible key from the Backblaze console can
    be given with -S3KeyId / -S3Key.

.PARAMETER KeyId
    Backblaze application key ID. Defaults to $env:B2_ACCESS_KEY_ID, else a prompt.
.PARAMETER Key
    Backblaze application key. Defaults to $env:B2_SECRET_ACCESS_KEY, else a prompt.
.PARAMETER Region
    The bucket's B2 region. Read from the account info when it is not given.
.PARAMETER Bucket
    Bucket name. Defaults to korridor-uploads.
.PARAMETER AccountFile
    Where the .b2account.key file is written. Defaults to ~/.b2account.key.
.PARAMETER SkipS3Cors
    Skip the CORS step.
.PARAMETER S3KeyId
    The S3 compatible key id (the "S3 Application Key ID" in the Backblaze
    console). Only needed when the main key cannot sign S3 requests.
.PARAMETER S3Key
    The S3 compatible key secret (the "S3 Application Key" in the Backblaze
    console).
.PARAMETER ApplySecrets
    Also set the secrets of the Cloudflare Worker and of the GitHub repository
    (B2_ACCESS_KEY_ID, B2_SECRET_ACCESS_KEY, B2_BUCKET, B2_REGION,
    B2_S3_ENDPOINT). The key never has to be pasted into a chat: the script
    asks for it locally and pipes it into wrangler and gh.
.PARAMETER WorkerDir
    The worker/ directory of the repository. Found automatically when the
    script sits next to it.
.PARAMETER GitHubRepo
    The GitHub repository that gets the secrets. Defaults to
    XiaolanLin808/ipa-web-signer.
.EXAMPLE
    .\b2-setup.ps1 -KeyId AKIA... -Key <secret>
.EXAMPLE
    # ask for the key locally and set everything (Worker + GitHub) as well
    .\b2-setup.ps1 -ApplySecrets
#>
[CmdletBinding()]
param(
    [string]$KeyId,
    [string]$Key,
    [string]$Region,
    [string]$Bucket = 'korridor-uploads',
    [string]$AccountFile = (Join-Path $HOME '.b2account.key'),
    [switch]$SkipS3Cors,
    [string]$S3KeyId,
    [string]$S3Key,
    [switch]$ApplySecrets,
    [string]$WorkerDir,
    [string]$GitHubRepo = 'XiaolanLin808/ipa-web-signer'
)

$ErrorActionPreference = 'Stop'

# The browser asks the bucket for permission before it puts a part there. The
# origin it sends is the address the hub page was opened with, and there are
# several of them: the public r2.dev address, the tailnet address
# (http://xlin-1:8080) and the local test servers.
#
# Backblaze will not take the tailnet address ("an allowedOrigin doesn't look
# like an origin" - the host name has no dot in it) and it only accepts the
# wildcard on its own ("'*' in allowedOrigins, but it's not the only value"),
# so the wildcard is used. It exposes nothing: the bucket is private and only
# a signed part URL can write to it.
$allowedOrigin = '*'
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
    # A native command that writes to stderr must not stop the script, even
    # when it fails - the exit code is checked instead.
    $ErrorActionPreference = 'Continue'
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

# Run a python snippet with the environment it needs.
function Invoke-Python([string]$Script, [hashtable]$EnvVars = @{}) {
    $ErrorActionPreference = 'Continue'
    if (-not (Test-Path $tmpDir)) { New-Item -ItemType Directory -Path $tmpDir | Out-Null }
    $file = Join-Path $tmpDir 'b2-step.py'
    Set-Content -Path $file -Encoding ASCII -Value $Script
    foreach ($name in $EnvVars.Keys) { Set-Item -Path "Env:$name" -Value $EnvVars[$name] }
    try {
        $out = & python $file 2>&1
        $code = $LASTEXITCODE
    } finally {
        foreach ($name in $EnvVars.Keys) { Remove-Item "Env:$name" -ErrorAction SilentlyContinue }
    }
    return [pscustomobject]@{ Code = $code; Out = ($out | Out-String) }
}

# --------------------------------------------------------------- 1. tooling
Write-Step '1/7 Checking the tools'

$b2Cmd = Get-Command b2 -ErrorAction SilentlyContinue
if (-not $b2Cmd) { Fail 'the b2 CLI was not found on PATH (install with: python -m pip install b2sdk).' }
$b2Version = (Invoke-B2 @('version')).Out.Trim()
Write-Ok "b2 CLI: $b2Version"

if (-not (Get-Command python -ErrorAction SilentlyContinue)) { Fail 'python was not found on PATH.' }
$pyVersion = (& python --version 2>&1 | Out-String).Trim()
Write-Ok "python: $pyVersion"

$boto = (& python -c "import boto3; print(boto3.__version__)" 2>&1 | Out-String).Trim()
if ($LASTEXITCODE -ne 0) {
    Write-Note 'boto3 is missing - it is needed for the CORS step (pip install boto3)'
} else {
    Write-Ok "boto3: $boto"
}

# --------------------------------------------------------------- credentials
# One application key is enough: the native API and the S3 compatible API
# both accept it (the script proves that with a real S3 call below).
if (-not $KeyId) { $KeyId = $env:B2_ACCESS_KEY_ID }
if (-not $Key)   { $Key   = $env:B2_SECRET_ACCESS_KEY }
if (-not $KeyId) { $KeyId = Read-Host 'Backblaze application key ID' }
if (-not $Key) {
    $secure = Read-Host 'Backblaze application key' -AsSecureString
    $Key = [System.Runtime.InteropServices.Marshal]::PtrToStringBSTR(
        [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))
    $secure.Dispose()
}
if ($Key.Length -lt 30) { Fail 'the key looks too short - re-copy the whole key.' }

# --------------------------------------------- 2. authorize + account file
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
    Fail 'the key was rejected by Backblaze.'
}
Write-Ok 'the CLI is authorized'

$account = (Invoke-B2 @('account', 'get')).Out
$accountId = ''
$s3Endpoint = ''
$authToken = ''
if ($account -match '"accountId"\s*:\s*"([^"]+)"') { $accountId = $Matches[1] }
if ($account -match '"s3endpoint"\s*:\s*"([^"]+)"') { $s3Endpoint = $Matches[1] }
elseif ($account -match '"s3ApiUrl"\s*:\s*"([^"]+)"') { $s3Endpoint = $Matches[1] }
if ($account -match '"accountAuthToken"\s*:\s*"([^"]+)"') { $authToken = $Matches[1] }
$accountIdText = if ($accountId) { $accountId } else { 'unknown' }

# The account info knows the region - no need to guess it.
if ($s3Endpoint -match 's3\.([^.]+)\.backblazeb2\.com') {
    $detectedRegion = $Matches[1]
} else {
    $detectedRegion = ''
}
if (-not $Region) {
    if (-not $detectedRegion) { Fail 'the region could not be detected - pass it with -Region.' }
    $Region = $detectedRegion
}
$expectedS3ApiUrl = "https://s3.$Region.backblazeb2.com"
Write-Ok "account $accountIdText, region $Region, endpoint $expectedS3ApiUrl"

# The account file the b2 CLI has always used. It holds the account id, the
# application key and the S3 endpoint.
$accountJson = [ordered]@{
    accountId       = $accountId
    applicationKeyId = $KeyId
    applicationKey  = $Key
    allowed         = [ordered]@{ 'b2 api *' = $true; 's3 *' = $true }
    s3ApiUrl        = $expectedS3ApiUrl
    s3AccessKeyId   = $(if ($S3KeyId) { $S3KeyId } else { $KeyId })
    s3SecretAccessKey = $(if ($S3Key) { $S3Key } else { $Key })
}
$accountJson | ConvertTo-Json -Depth 5 | Set-Content -Path $AccountFile -Encoding ASCII
try {
    # The account key holds the credentials - keep it readable by this user only.
    & icacls $AccountFile /inheritance:r /grant:r "$($env:USERNAME):(R,W)" | Out-Null
} catch {
    Write-Note 'could not tighten the permissions of the account file'
}
Write-Ok "the account file was written to $AccountFile"

# --------------------------------------------------- the key for the S3 API
# The browser, the Worker and the workflow all speak S3. The same key usually
# works for both APIs - it is checked here with a real S3 call.
$s3KeyId = $S3KeyId
$s3KeySecret = $S3Key
if (-not $s3KeyId -or -not $s3KeySecret) {
    $probe = Invoke-Python -Script @'
import os
import sys

import boto3
from botocore.exceptions import ClientError

try:
    c = boto3.client(
        "s3",
        aws_access_key_id=os.environ["B2_KEY_ID"],
        aws_secret_access_key=os.environ["B2_KEY_SECRET"],
        region_name=os.environ["B2_REGION"],
        endpoint_url=os.environ["B2_ENDPOINT"],
    )
    c.list_buckets()
    print("OK")
except ClientError as e:
    print("FAIL %s %s" % (e.response["Error"]["Code"], e.response["Error"].get("Message")))
    sys.exit(2)
except Exception as e:
    print("FAIL %s" % e)
    sys.exit(3)
'@ -EnvVars @{
        B2_KEY_ID     = $KeyId
        B2_KEY_SECRET = $Key
        B2_REGION     = $Region
        B2_ENDPOINT   = $expectedS3ApiUrl
    }
    if ($probe.Code -eq 0) {
        $s3KeyId = $KeyId
        $s3KeySecret = $Key
        Write-Ok 'the key works with the S3 compatible API too - one key is enough'
    } else {
        $probe.Out | ForEach-Object { Write-Host "   $_" }
        Write-Note 'the key cannot sign S3 requests. Create an S3 compatible key in the Backblaze console (Buckets > App Keys > Add a New Application Key, All Buckets, read/write files + list buckets, with the S3 Compatibility option) and give it to the script with -S3KeyId / -S3Key.'
    }
} else {
    Write-Ok 'the S3 key was given, no test needed'
}

# ---------------------------------------------------------------- 3. bucket
Write-Step '3/7 The bucket'

$bucketList = (Invoke-B2 @('bucket', 'list')).Out
if ($bucketList -match [regex]::Escape($Bucket)) {
    Write-Ok "the bucket $Bucket exists"
} else {
    $created = Invoke-B2 @('bucket', 'create', $Bucket, 'allPrivate')
    if ($created.Code -ne 0) {
        $created.Out | ForEach-Object { Write-Host "   $_" }
        Fail "could not create the bucket $Bucket."
    }
    $created.Out | ForEach-Object { Write-Host "   $_" }
    Write-Ok "created bucket $Bucket (allPrivate)"
}

# ------------------------------------------------------------------ 4. CORS
Write-Step '4/7 The CORS rules (the path the browser uses)'
if ($SkipS3Cors) {
    Write-Note 'skipped because -SkipS3Cors was given'
} elseif (-not $s3KeyId -or -not $s3KeySecret) {
    Write-Note 'skipped: there is no key that can sign S3 requests (see step 2).'
} else {
    $corsScript = @'
import json
import os
import subprocess
import sys

import boto3
from botocore.exceptions import ClientError

bucket = os.environ["B2_BUCKET"]
origins = os.environ["B2_ORIGINS"].split("|")
key_id = os.environ["B2_S3_KEY_ID"]
secret = os.environ["B2_S3_KEY_SECRET"]
region = os.environ["B2_REGION"]
endpoint = os.environ["B2_ENDPOINT"]

config = {"CORSRules": [{
    "AllowedOrigins": origins,
    "AllowedMethods": ["GET", "PUT", "POST", "DELETE", "HEAD"],
    "AllowedHeaders": ["*"],
    "ExposeHeaders": ["ETag"],
    "MaxAgeSeconds": 3600,
}]}

c = boto3.client("s3", aws_access_key_id=key_id, aws_secret_access_key=secret,
                 region_name=region, endpoint_url=endpoint)

try:
    c.put_bucket_cors(Bucket=bucket, CORSConfiguration=config)
except ClientError as e:
    message = e.response["Error"].get("Message", "")
    if "Native CORS" not in message:
        print("FAIL %s %s" % (e.response["Error"]["Code"], message))
        sys.exit(2)
    # The bucket still has CORS rules that were written through the native
    # API. Backblaze keeps only one set of rules per bucket and refuses to
    # mix the two, so the old rules are cleared first.
    print("the bucket has native CORS rules - they are replaced by the S3 compatible ones")
    subprocess.run(["b2", "bucket", "update", "--cors-rules", "[]", bucket, "allPrivate"],
                   check=True, capture_output=True, text=True)
    c.put_bucket_cors(Bucket=bucket, CORSConfiguration=config)

rules = c.get_bucket_cors(Bucket=bucket).get("CORSRules", [])
print(json.dumps(rules))
if not rules:
    print("FAIL no CORS rules were stored")
    sys.exit(3)
'@
    $cors = Invoke-Python -Script $corsScript -EnvVars @{
        B2_BUCKET        = $Bucket
        B2_ORIGINS       = $allowedOrigin
        B2_S3_KEY_ID     = $s3KeyId
        B2_S3_KEY_SECRET = $s3KeySecret
        B2_REGION        = $Region
        B2_ENDPOINT      = $expectedS3ApiUrl
    }
    $cors.Out | ForEach-Object { Write-Host "   $_" }
    if ($cors.Code -ne 0) { Fail 'the CORS step failed.' }
    Write-Ok "the CORS rules are set for every origin (ETag is exposed)"
}

# ------------------------------------------------------------- 5. lifecycle
Write-Step '5/7 The lifecycle rule'
# The rule is a backstop for a Worker that is down. The Worker itself removes
# a staged upload 24 hours after it was uploaded.
$lifecycleRule = '{"fileNamePrefix":"uploads/ipas/","daysFromUploadingToHiding":3,"daysFromHidingToDeleting":1}'
$lifeUpdate = Invoke-B2 @('bucket', 'update', '--lifecycle-rule', '{JSON}', $Bucket, 'allPrivate') $lifecycleRule
if ($lifeUpdate.Code -ne 0) {
    $lifeUpdate.Out | ForEach-Object { Write-Host "   $_" }
    Fail 'could not set the lifecycle rule.'
}
Write-Ok 'uploads/ipas/ is hidden after 3 days and deleted after 4 (the Worker cron removes staged uploads after 24 h anyway)'

# ------------------------------------------------------- secrets (optional)
if ($ApplySecrets) {
    Write-Step 'Extra: setting the Worker and GitHub secrets'

    # The key never goes onto a command line: both tools read it from stdin.
    function Set-WorkerSecret([string]$Name, [string]$Value) {
        $wrangler = (Get-Command npx -ErrorAction SilentlyContinue)
        if (-not $wrangler) { Write-Note 'npx was not found - the Worker secret was not set'; return $false }
        Push-Location $WorkerDir
        try {
            $Value | & npx wrangler secret put $Name 2>&1 | ForEach-Object { Write-Host "   $_" }
            return ($LASTEXITCODE -eq 0)
        } finally { Pop-Location }
    }
    function Set-GitHubSecret([string]$Name, [string]$Value) {
        $gh = (Get-Command gh -ErrorAction SilentlyContinue)
        if (-not $gh) { Write-Note 'gh was not found - the GitHub secret was not set'; return $false }
        $Value | & gh secret set $Name --repo $GitHubRepo 2>&1 | ForEach-Object { Write-Host "   $_" }
        return ($LASTEXITCODE -eq 0)
    }

    if (-not $WorkerDir) {
        $candidates = @(
            (Join-Path $PSScriptRoot '..\worker'),
            (Join-Path $PSScriptRoot '..\ipa-web-signer\worker')
        )
        foreach ($candidate in $candidates) {
            $full = [System.IO.Path]::GetFullPath($candidate)
            if (Test-Path (Join-Path $full 'wrangler.toml')) { $WorkerDir = $full; break }
        }
    }
    if (-not $WorkerDir -or -not (Test-Path (Join-Path $WorkerDir 'wrangler.toml'))) {
        Write-Note 'the worker/ directory was not found - the Worker secrets were not set (use -WorkerDir)'
    } elseif (-not $s3KeyId -or -not $s3KeySecret) {
        Write-Note 'there is no key that can sign S3 requests, so the Worker secrets were not set'
    } else {
        Write-Host "   worker: $WorkerDir"
        if (Set-WorkerSecret 'B2_ACCESS_KEY_ID' $s3KeyId) { Write-Ok 'Worker secret B2_ACCESS_KEY_ID' }
        if (Set-WorkerSecret 'B2_SECRET_ACCESS_KEY' $s3KeySecret) { Write-Ok 'Worker secret B2_SECRET_ACCESS_KEY' }
    }

    if (-not $s3KeyId -or -not $s3KeySecret) {
        Write-Note 'there is no key that can sign S3 requests, so the GitHub secrets were not set'
    } else {
        if (Set-GitHubSecret 'B2_ACCESS_KEY_ID' $s3KeyId) { Write-Ok 'GitHub secret B2_ACCESS_KEY_ID' }
        if (Set-GitHubSecret 'B2_SECRET_ACCESS_KEY' $s3KeySecret) { Write-Ok 'GitHub secret B2_SECRET_ACCESS_KEY' }
        if (Set-GitHubSecret 'B2_BUCKET' $Bucket) { Write-Ok 'GitHub secret B2_BUCKET' }
        if (Set-GitHubSecret 'B2_REGION' $Region) { Write-Ok 'GitHub secret B2_REGION' }
        if (Set-GitHubSecret 'B2_S3_ENDPOINT' $expectedS3ApiUrl) { Write-Ok 'GitHub secret B2_S3_ENDPOINT' }
    }
}

# ---------------------------------------------------------------- summary
Write-Step '6/7 Bucket info'
(Invoke-B2 @('bucket', 'get', $Bucket)).Out | ForEach-Object { Write-Host "   $_" }

$summary = @"

All done. The values the rest of the setup needs:

  B2_ACCESS_KEY_ID      $(if ($s3KeyId) { $s3KeyId } else { '<no S3 key yet>' })
  B2_SECRET_ACCESS_KEY  <the key - it is stored in $AccountFile>
  B2_BUCKET             $Bucket
  B2_REGION             $Region
  B2_S3_ENDPOINT        $expectedS3ApiUrl
  S3 endpoint           https://s3.$Region.backblazeb2.com
  account id            $accountIdText
  account file          $AccountFile
"@
if ($ApplySecrets) {
    $summary += @"

The Worker and the GitHub repository were set as well (the key was piped
into wrangler and gh, it never appeared on a command line).
"@
} else {
    $summary += @"

Set the Cloudflare Worker secrets (in the repo's worker/ directory):

  npx wrangler secret put B2_ACCESS_KEY_ID
  npx wrangler secret put B2_SECRET_ACCESS_KEY

Set the GitHub repository secrets (repo: $GitHubRepo):

  gh secret set B2_ACCESS_KEY_ID     --repo $GitHubRepo --body "<the key id>"
  gh secret set B2_SECRET_ACCESS_KEY --repo $GitHubRepo --body "<the key>"
  gh secret set B2_BUCKET            --repo $GitHubRepo --body "$Bucket"
  gh secret set B2_REGION            --repo $GitHubRepo --body "$Region"
  gh secret set B2_S3_ENDPOINT       --repo $GitHubRepo --body "$expectedS3ApiUrl"

(or simply run the script again with -ApplySecrets, it does all of it)
"@
}
$summary += @"

Then deploy (worker/ directory):  npx wrangler deploy
Verify any time:                  .\b2-status.ps1
"@
Write-Host $summary -ForegroundColor Green

if (Test-Path $tmpDir) { Remove-Item $tmpDir -Recurse -Force -ErrorAction SilentlyContinue }
