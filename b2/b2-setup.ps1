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
      7. With -ApplySecrets it also sets the Cloudflare Worker secrets and
         the GitHub repository secrets (the key is piped into wrangler and
         gh, it never appears on a command line).

    The key used: a NATIVE application key (the master key from
    secure.backblaze.com/B2 works). It needs listBuckets (the CLI always
    needs it), writeBuckets (create the bucket, set the CORS and the
    lifecycle rules) and - to create the S3 key - writeKeys.

    The S3 compatible key is a DIFFERENT key: the master key cannot be used
    with the S3 API ("The master app key that is automatically created by
    the system is not supported in the S3-Compatible API"), and the browser,
    the Worker and the workflow all speak S3. So the script creates an S3
    compatible application key itself (b2_create_key with
    keyType=s3_compatible, capabilities: listBuckets, readBuckets,
    writeBuckets, listFiles, readFiles, writeFiles, deleteFiles) and uses it
    for the S3 CORS rules and for the Worker and GitHub secrets. The secret
    of that key is only shown once - the script keeps it in the account file
    (~/.b2account.key).

    An S3 key that was made in the Backblaze console can be used instead
    (-S3KeyId / -S3Key).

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
.PARAMETER S3KeyId
    The S3 compatible key id (the "S3 Application Key ID" in the Backblaze
    console). When it is not given, the script creates an S3 compatible
    application key itself.
.PARAMETER S3Key
    The S3 compatible key secret (the "S3 Application Key" in the Backblaze
    console).
.PARAMETER S3KeyName
    The name of the S3 compatible key that the script creates. Defaults to
    korridor-ipa-signer-s3.
.PARAMETER KeepOldS3Keys
    Do not delete an older key with the same name before the new one is
    created.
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
    [string]$Region = 'us-west-004',
    [string]$Bucket = 'korridor-uploads',
    [string]$AccountFile = (Join-Path $HOME '.b2account.key'),
    [switch]$SkipS3Cors,
    [string]$S3KeyId,
    [string]$S3Key,
    [string]$S3KeyName = 'korridor-ipa-signer-s3',
    [switch]$KeepOldS3Keys,
    [switch]$ApplySecrets,
    [string]$WorkerDir,
    [string]$GitHubRepo = 'XiaolanLin808/ipa-web-signer'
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
# The key that authorizes the b2 CLI (the native API). The master key from
# secure.backblaze.com/B2 works, or an app key with listBuckets, writeBuckets
# and (to create the S3 key) writeKeys.
#
# The S3 compatible key is a DIFFERENT key: the master key cannot be used
# with the S3 API ("The master app key that is automatically created by the
# system is not supported in the S3-Compatible API"), so an S3 compatible app
# key is created here (or taken from the parameters).
if (-not $KeyId) { $KeyId = $env:B2_ACCESS_KEY_ID }
if (-not $Key)   { $Key   = $env:B2_SECRET_ACCESS_KEY }
if (-not $KeyId) { $KeyId = Read-Host 'Backblaze application key ID (the master key works)' }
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
$authToken = ''
$allowed = ''
if ($account -match '"accountId"\s*:\s*"([^"]+)"') { $accountId = $Matches[1] }
elseif ($account -match 'accountId[:\s]+(\S+)')    { $accountId = $Matches[1] }
if ($account -match '"s3ApiUrl"\s*:\s*"([^"]+)"') { $s3ApiUrl = $Matches[1] }
elseif ($account -match 's3ApiUrl[:\s]+(\S+)')    { $s3ApiUrl = $Matches[1] }
if ($account -match '"authToken"\s*:\s*"([^"]+)"') { $authToken = $Matches[1] }
elseif ($account -match 'authToken[:\s]+(\S+)')    { $authToken = $Matches[1] }
if ($account -match '"allowed"\s*:\s*(\{[\s\S]*?\})') { $allowed = $Matches[1] }
Write-Ok "account ${accountId:-unknown} (s3ApiUrl: ${s3ApiUrl:-unknown})"
if ($s3ApiUrl -and ($s3ApiUrl.TrimEnd('/') -ne $expectedS3ApiUrl.TrimEnd('/'))) {
    Write-Note "your key's S3 URL is $s3ApiUrl but $Region was requested - check the bucket's region on the Backblaze console (Buckets > $Bucket)."
    $Region = ($s3ApiUrl -replace '^https://s3\.', '' -replace '\.backblazeb2\.com/?$', '')
}

# ------------------------------------------------- the S3 compatible key
# The browser, the Worker and the workflow talk to B2 through the S3 API,
# and the S3 API needs its own key. It is created here with the native API
# (b2_create_key with keyType=s3_compatible), so the secret never has to be
# copied out of the Backblaze console.
$s3KeyId = $S3KeyId
$s3KeySecret = $S3Key
if ($s3KeyId -and $s3KeySecret) {
    Write-Ok 'the S3 key was given, no new key is created'
} elseif ($authToken) {
    Write-Step '2b/8 Creating the S3 compatible application key'

    # An old key with the same name (from an earlier run of this script) is
    # removed first: the secret of a key is only shown once, so a new one has
    # to be created anyway.
    if (-not $KeepOldS3Keys) {
        $keyList = (Invoke-B2 @('key', 'list', '--long')).Out
        foreach ($line in ($keyList -split "`n")) {
            $parts = ($line.Trim() -split '\s+')
            if ($parts.Count -lt 2) { continue }
            if ($parts[0] -notmatch '^[A-Za-z0-9]{10,}$') { continue }   # the header
            if ($parts[1] -ne $S3KeyName) { continue }
            $del = Invoke-B2 @('key', 'delete', $parts[0])
            if ($del.Code -eq 0) { Write-Ok "removed the old S3 key $($parts[0])" }
        }
    }

    $pyKey = Join-Path $tmpDir 'b2-create-s3-key.py'
    if (-not (Test-Path $tmpDir)) { New-Item -ItemType Directory -Path $tmpDir | Out-Null }
    Set-Content -Path $pyKey -Encoding ASCII -Value @'
import json
import os
import urllib.error
import urllib.request

token = os.environ["B2_AUTH_TOKEN"]
name = os.environ["B2_KEY_NAME"]
caps = [c for c in os.environ["B2_KEY_CAPABILITIES"].split(",") if c]

def call(payload):
    req = urllib.request.Request(
        "https://api.backblazeb2.com/b2api/v3/b2_create_key",
        data=json.dumps(payload).encode("utf-8"),
        headers={"Authorization": token, "Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", "replace")
        raise SystemExit("b2_create_key failed (%s): %s" % (e.code, body))

res = call({"keyName": name, "capabilities": caps, "keyType": "s3_compatible"})
s3 = res.get("s3Compatibility") or {}
access = s3.get("accessKeyId") or res.get("accessKeyId")
secret = s3.get("secretAccessKey") or res.get("secretAccessKey")
if not access or not secret:
    raise SystemExit("the API did not return an S3 key pair: " + json.dumps(res))
print(json.dumps({
    "applicationKeyId": res.get("applicationKeyId"),
    "s3AccessKeyId": access,
    "s3SecretAccessKey": secret,
}))
'@
    $env:B2_AUTH_TOKEN = $authToken
    $env:B2_KEY_NAME = $S3KeyName
    $env:B2_KEY_CAPABILITIES = 'listBuckets,readBuckets,writeBuckets,listFiles,readFiles,writeFiles,deleteFiles'
    try {
        $keyOut = (& python $pyKey 2>&1 | Out-String)
        $keyCode = $LASTEXITCODE
    } finally {
        Remove-Item Env:\B2_AUTH_TOKEN, Env:\B2_KEY_NAME, Env:\B2_KEY_CAPABILITIES -ErrorAction SilentlyContinue
    }
    if ($keyCode -ne 0) {
        $keyOut | ForEach-Object { Write-Host "   $_" }
        Write-Note 'could not create an S3 compatible key - create one in the Backblaze console (Buckets > App Keys > Add a New Application Key, with the S3 option) and give it to the script with -S3KeyId/-S3Key'
        $s3KeyId = ''
        $s3KeySecret = ''
    } else {
        $keyJson = $keyOut | ConvertFrom-Json
        $s3KeyId = $keyJson.s3AccessKeyId
        $s3KeySecret = $keyJson.s3SecretAccessKey
        Write-Ok "S3 key created: $s3KeyId (it is only shown once - it is stored in $AccountFile)"
    }
} else {
    Write-Note 'the account info has no auth token, so no S3 key could be created'
}

# The account file the b2 CLI has always used. It holds the account id, the
# application key and the S3 endpoint.
$accountJson = [ordered]@{
    accountId       = $accountId
    applicationKeyId = $KeyId
    applicationKey  = $Key
    allowed         = [ordered]@{ 'b2 api *' = $true; 's3 *' = $true }
    s3ApiUrl        = $expectedS3ApiUrl
    s3AccessKeyId   = $s3KeyId
    s3SecretAccessKey = $s3KeySecret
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
} elseif (-not $s3KeyId -or -not $s3KeySecret) {
    Write-Note 'skipped: there is no S3 compatible key yet. The browser needs one - run the script again (it creates one) or give one with -S3KeyId/-S3Key.'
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

    $env:B2_S3_KEY_ID     = $s3KeyId
    $env:B2_S3_KEY_SECRET = $s3KeySecret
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
        Fail ("the S3 CORS step failed:`n" + $corsOut + "`nThe S3 key needs the writeBuckets capability (it may not be restricted to one bucket).")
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
        Write-Note 'there is no S3 compatible key, so the Worker secrets were not set'
    } else {
        Write-Host "   worker: $WorkerDir"
        if (Set-WorkerSecret 'B2_ACCESS_KEY_ID' $s3KeyId) { Write-Ok 'Worker secret B2_ACCESS_KEY_ID' }
        if (Set-WorkerSecret 'B2_SECRET_ACCESS_KEY' $s3KeySecret) { Write-Ok 'Worker secret B2_SECRET_ACCESS_KEY' }
    }

    if (-not $s3KeyId -or -not $s3KeySecret) {
        Write-Note 'there is no S3 compatible key, so the GitHub secrets were not set'
    } else {
        if (Set-GitHubSecret 'B2_ACCESS_KEY_ID' $s3KeyId) { Write-Ok 'GitHub secret B2_ACCESS_KEY_ID' }
        if (Set-GitHubSecret 'B2_SECRET_ACCESS_KEY' $s3KeySecret) { Write-Ok 'GitHub secret B2_SECRET_ACCESS_KEY' }
        if (Set-GitHubSecret 'B2_BUCKET' $Bucket) { Write-Ok 'GitHub secret B2_BUCKET' }
        if (Set-GitHubSecret 'B2_REGION' $Region) { Write-Ok 'GitHub secret B2_REGION' }
        if (Set-GitHubSecret 'B2_S3_ENDPOINT' $expectedS3ApiUrl) { Write-Ok 'GitHub secret B2_S3_ENDPOINT' }
    }
}

# ---------------------------------------------------------------- summary
Write-Step '7/7 Bucket info'
(Invoke-B2 @('bucket', 'get', $Bucket)).Out | ForEach-Object { Write-Host "   $_" }

$summary = @"

All done. The values the rest of the setup needs:

  B2_ACCESS_KEY_ID      $(if ($s3KeyId) { $s3KeyId } else { '<no S3 key yet>' })
  B2_SECRET_ACCESS_KEY  <the S3 key - it is stored in $AccountFile>
  B2_BUCKET             $Bucket
  B2_REGION             $Region
  B2_S3_ENDPOINT        $expectedS3ApiUrl
  S3 endpoint           https://s3.$Region.backblazeb2.com
  account id            ${accountId:-unknown}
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

  gh secret set B2_ACCESS_KEY_ID     --repo $GitHubRepo --body "<the S3 key id>"
  gh secret set B2_SECRET_ACCESS_KEY --repo $GitHubRepo --body "<the S3 key>"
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
