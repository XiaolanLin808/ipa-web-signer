# Storage: R2 for the published games, B2 for the uploads

This is the detailed companion to the "storage" section of the
[README](README.md). It explains which bucket holds what, which key talks to
which bucket, and how the two are cleaned up.

Both providers come with a 10 GB free tier, so the split is about *which*
10 GB is used for what:

| | **Cloudflare R2** `korridor-private` | **Backblaze B2** `korridor-uploads` |
| --- | --- | --- |
| Role | The finished product: the signed games that people install | The scratch space: the unsigned IPAs and dylibs people upload |
| Prefixes | `signed/`, `builds-registry/`, `admin/`, hub page at the bucket root | `uploads/ipas/`, `uploads/dylibs/` |
| Visibility | public through the bucket's `r2.dev` URL (`R2_PUBLIC_BASE_URL`) | private - nothing is served from a public URL |
| Written by | `scripts/upload-to-r2.sh` (signed IPA + OTA manifest + install page), `scripts/publish-hub.sh` (hub page), the Worker's admin routes | the browser, straight to B2 with presigned multipart URLs |
| Read by | the hub page, the install / download links | the signing workflow (`aws s3 cp`), the Worker (`/api/b2/object` streams a dylib to the browser) |
| Removed by | the admin area (rejecting a build deletes its objects) | the signing workflow right after it published the signed build; the Worker cron after 24 h if that failed; a B2 lifecycle rule after 4 days as the last resort |

## Why two buckets

A single IPA is 300-600 MB. Two of them in R2 filled the 10 GB free tier in
no time, while the published games are what actually need to stay online. So
the disposable files went to B2 (which has its own 10 GB), and R2 now only
holds the builds that were signed and published.

The browser never sends the IPA through the Worker. It asks the Worker for
presigned part URLs (`/api/b2/multipart/init`, `/api/b2/multipart/presign`)
and then PUTs the parts itself to `https://s3.<region>.backblazeb2.com`.
The Worker only signs the requests, so the file data never touches the
Worker's 100 MB request limit.

## One S3 code path for both

Both buckets are talked to with plain S3 semantics (SigV4, path style):

| | endpoint | region |
| --- | --- | --- |
| R2 | `https://<R2_ACCOUNT_ID>.r2.cloudflarestorage.com` | `auto` |
| B2 | `https://s3.<B2_REGION>.backblazeb2.com` | the real B2 region, e.g. `us-east-005` |

`worker/index.js` has one `s3Request()` / `presignUploadParts()` implementation
and two target objects (`r2Target()`, `b2Target()`). No `b2sdk` or `boto3` is
deployed - only the scripts below use the native tools.

## Credentials

| Where | R2 | B2 |
| --- | --- | --- |
| Worker variables (`worker/wrangler.toml`) | `R2_BUCKET_NAME`, `R2_PUBLIC_BASE_URL` | `B2_BUCKET_NAME`, `B2_REGION`, `B2_S3_ENDPOINT` |
| Worker secrets (`npx wrangler secret put`) | `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | `B2_ACCESS_KEY_ID`, `B2_SECRET_ACCESS_KEY` |
| GitHub repository secrets | `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET` | `B2_ACCESS_KEY_ID`, `B2_SECRET_ACCESS_KEY`, `B2_BUCKET`, `B2_REGION`, `B2_S3_ENDPOINT` |

The B2 key must be able to sign **S3** requests, because that is the API
the browser, the Worker and the workflow all speak. The master key from
`secure.backblaze.com/B2` works, and the setup script proves it with a real
`ListBuckets` call before it uses the key.

## The setup scripts (`b2/`)

```
b2\b2-setup.ps1     one-time setup: authorize, bucket, CORS, lifecycle
b2\b2-status.ps1    read-only health check
```

They live in this repository (`b2/`) and are mirrored in the local working
folder `C:\port\korridor\b2\`.

### Setup

```powershell
cd C:\port\korridor\b2
.\b2-setup.ps1 -KeyId <KEY_ID> -Key <KEY> -Bucket korridor-uploads
```

The region is not needed - the script reads it from the account info
(`b2 account get` -> `s3endpoint`).

The script is idempotent and does the following:

1. checks that the `b2` CLI (`python -m pip install b2sdk`), python and
   boto3 are installed,
2. authorizes the CLI (`b2 account authorize`, falling back to the old
   `b2 authorize-account`) and writes the classic `~/.b2account.key` account
   file (the CLI's own cache lives in `~/.b2_account_info` on the current
   versions),
3. creates `korridor-uploads` as `allPrivate` if it does not exist,
4. sets the **CORS rules** with the S3-compatible API (`PutBucketCors`,
   through boto3) - the ones the browser needs,
5. sets the lifecycle rule that deletes `uploads/ipas/` after 4 days,
6. prints the endpoint, the region and the exact `wrangler secret put` /
   `gh secret set` commands for the values above,
7. with `-ApplySecrets` it also sets the Cloudflare Worker secrets and the
   GitHub repository secrets (the key is piped into `wrangler` and `gh`, so
   it never appears on a command line).

### CORS

Backblaze keeps **one** set of CORS rules per bucket. A rule that was
written through the native API cannot be read back with `GetBucketCors`, and
`PutBucketCors` refuses to run while such a rule exists ("The bucket
contains B2 Native CORS rules"). So the script writes the **S3-compatible**
rules, because that is what the browser needs - the parts are PUT to
`s3.<region>.backblazeb2.com`:

| Browser operation | S3 method |
| --- | --- |
| PutObject (the multipart parts) | `PUT` |
| GetObject | `GET` |
| ListBucket | `GET` on the bucket |
| AbortMultipartUpload | `DELETE` |
| ListBucketMultipartUploads | `GET` on the bucket |

`ExposeHeaders: ["ETag"]` is required: the browser reads the ETag of every
part and needs it to complete the multipart upload.

Allowed origin: `*` (every origin). The page is opened with several
addresses - the public `r2.dev` address, the tailnet address
`http://xlin-1:8080` and the local test servers - and the browser sends the
address it was opened with as the origin. Backblaze will not take the tailnet
address ("an allowedOrigin doesn't look like an origin", because the host
name has no dot in it) and it only accepts the wildcard on its own ("'*' in
allowedOrigins, but it's not the only value"), so the wildcard is the only
rule that covers all of them. It exposes nothing: the bucket is private and
only a signed part URL can write to it.

The native API view of the same rules (`b2 bucket get`) shows them with the
`s3_put` / `s3_get` / `s3_head` / `s3_delete` / `s3_post` operations, which
is Backblaze's own naming for the S3 methods above.

### Status

```powershell
.\b2-status.ps1
```

Prints the account, the bucket (lifecycle + native CORS), the S3-compatible
CORS rules, the contents of `uploads/ipas/` and `uploads/dylibs/`, and the
unfinished multipart uploads.

## Cleanup

| What | When | By what |
| --- | --- | --- |
| The staged upload after a successful signing run | right after the signed build was published | the workflow: `aws s3 rm` against B2, with `/api/b2/delete` as a fallback |
| The uploaded dylibs | right after the signed build was published | the same workflow step |
| A staged upload whose run never finished | after 24 h | the Worker's hourly cron (`B2_STAGED_UPLOAD_MAX_AGE_MS`) |
| An unfinished multipart upload | after 1 h | the Worker's hourly cron aborts it (`OPEN_UPLOAD_MAX_AGE_MS`) |
| Any `uploads/ipas/` object | hidden after 3 days, deleted after 4 | the B2 lifecycle rule (the backstop for a Worker that is down) |
| The dylibs | never | they are small and are reused by later runs |
| A published game | on demand | the admin area (Reject deletes every object of the build) |

## The Storage panel in the UI

`GET /api/storage` returns the usage of both buckets:

```json
{
  "r2": { "configured": true, "bytes": 123, "objects": 4, "games": 1, "gamesBytes": 100 },
  "b2": { "configured": true, "bytes": 456, "objects": 2, "ipas": 1, "dylibs": 1 },
  "freeTierBytes": 10737418240
}
```

The UI shows it as two bars against the 10 GB free tier. The markup lives in
`signer/index.html` (the Storage section, with the English and Chinese
texts in `SIGNER_I18N`) and is folded into the hub page by
`python tools/build-hub.py`.

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| The upload fails with a CORS error in the browser console | the S3-compatible CORS rules are missing or have the wrong origin | `b2\b2-setup.ps1` (step 5), then check `b2\b2-status.ps1` |
| `aws s3 cp` returns `SignatureDoesNotMatch` | wrong region (`auto` is R2-only) or the key is not S3-compatible | set `B2_REGION` to the bucket's real region and use an S3-compatible key |
| The Worker answers `B2 is not configured` | the Worker secrets are missing | `npx wrangler secret put B2_ACCESS_KEY_ID` / `B2_SECRET_ACCESS_KEY` in `worker/` |
| `/api/storage` shows `b2.configured = false` | same as above | after setting the secrets, redeploy is not needed - secrets take effect on the next request |
