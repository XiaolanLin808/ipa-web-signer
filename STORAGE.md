# Storage: R2 for the IPA signer, B2 for the games collection

This is the detailed companion to the "storage" section of the
[README](README.md). It explains which bucket holds what, which key talks to
which bucket, and how the two are cleaned up.

Both providers come with a 10 GB free tier, but they charge for different
things, so the split follows the money:

| | **Cloudflare R2** | **Backblaze B2** |
| --- | --- | --- |
| Role | The IPA signer: the scratch space for the files people upload | The games collection: the finished product that people install |
| Buckets | `korridor-staging` (private: the user uploads), `korridor-private` (the hub page) | `korridor-games` (private: the approved apps) |
| Prefixes | `uploads/ipas/`, `uploads/dylibs/` in the staging bucket; the hub page at the bucket root | `signed/`, `builds-registry/`, `admin/` |
| Visibility | the staging bucket has no public URL; the hub page is public through its `r2.dev` URL | private - the Worker streams the files out of it (`/games/<key>`) |
| Written by | the browser (multipart uploads with presigned URLs), `scripts/publish-hub.sh` | the workflow (`scripts/upload-to-b2.sh`), the Worker's admin routes |
| Read by | the signing workflow (`aws s3 cp` from the staging bucket), the Worker (`/api/staging/object`) | the Worker (`/games/<key>`, with the Cloudflare edge cache in front of it), the admin area, the hub page (the games list) |
| Removed by | the workflow right after the build was published; the Worker cron after 2 h (the IPAs) and 24 h (the dylibs) | the admin area (rejecting a build deletes its objects) |

## Why the uploads are in R2 and the games in B2

* **R2 has no egress fees.** A download from R2 costs nothing, no matter how
  big it is. The signing runner pulls the unsigned IPA (300-600 MB) out of
  R2 on every run, so that download is free.
* **B2 charges for downloads** (1 GB per day is free, then $0.01/GB, and the
  account is *refused* when the daily cap is used up) but **uploads to B2
  are free** and the storage is cheap ($0.006/GB instead of $0.015/GB).

So the big, disposable files travel through R2 and the collection that is
kept for good lives in B2. The approved apps are downloaded from B2 as well.

### The download cap of B2

The games in B2 are downloaded by the people who install them, and every
download counts against the B2 bandwidth cap: 1 GB per day is free, after
that it costs $0.01/GB, and the daily cap is hard - once it is reached,
Backblaze refuses the downloads until the next day. A single IPA is
300-600 MB, so three or four installs a day are enough to run into it.

The cap is raised in the Backblaze console under
**Caps & Alerts -> Bandwidth Cap**. The Worker serves the files through
`/games/<key>`, so the traffic is B2 -> Worker -> user, and the same cap
applies.

### The edge cache in front of B2

Because every download counts, the Worker keeps a copy of every game in the
Cloudflare edge cache (`caches.default`). The first download comes from B2
and is copied into the cache, every later download of the same file is
served from the edge and does not touch B2 at all:

```
GET /games/signed/<build-id>/<app>.ipa
  first time:  Worker -> B2 -> user      (X-Edge-Cache: MISS)
  later:       edge cache -> user        (X-Edge-Cache: HIT)
```

That is what keeps the repeat installs out of the B2 download cap. The
header `X-Edge-Cache` says where the bytes came from (`HIT`, `MISS` or
`BYPASS`), and `CF-Cache-Status` says the same thing from Cloudflare's side.

**The edge cache does not use any R2 space.** It is the Cloudflare CDN cache,
a storage system of its own: the R2 buckets still hold only the hub page and
the staged uploads, and the R2 usage in the Storage panel does not include
the cache. The cache is part of the CDN and is included in the free plan -
it is not billed like R2 (no stored bytes, no Class A/B operations).

What to know about it:

| | |
| --- | --- |
| Storage | the Cloudflare CDN cache, **not** R2 |
| Biggest file | 512 MB (the limit of the Workers Cache API). A bigger file is streamed from B2 every time (`X-Edge-Cache: BYPASS`) |
| Where it lives | per data centre. An install from another continent is a miss and goes to B2 |
| How long | as long as the `Cache-Control` header says: the games are `immutable`, so they are cached for a year |
| How it is emptied | the admin area deletes the copy of a rejected build (`caches.default.delete()`) |
| Range requests | a part of a file that is in the cache is cut out of the cached copy by Cloudflare, so it does not reach B2 either |

The KORRIDOR build is 619 MB and therefore bigger than the 512 MB limit: it
is downloaded from B2 every time, so the bandwidth cap still has to be
raised for that one. The smaller games are cached and cost nothing after
their first download.

### Public bucket or Worker?

Backblaze only hands out a public bucket (`allPublic`) once the account has
a payment history; without one the account refuses to create it
(`no_payment_history`). The bucket therefore stays private and the Worker
streams the files out of it:

```
GET /games/signed/<build-id>/<app>.ipa
  -> Worker -> https://s3.us-east-005.backblazeb2.com/korridor-games/...
```

The links never expire. As soon as the account has a payment history, the
bucket can be made public and the links can point straight at Backblaze:
set `B2_GAMES_PUBLIC_BASE_URL` (Worker variable and GitHub variable) to
`https://f005.backblazeb2.com/file/korridor-games` and change the bucket to
`allPublic`. The code picks the direct Backblaze URL first and falls back
to the Worker route.

## One S3 code path for both

Both buckets are talked to with plain S3 semantics (SigV4, path style):

| | endpoint | region |
| --- | --- | --- |
| R2 | `https://<R2_ACCOUNT_ID>.r2.cloudflarestorage.com` | `auto` |
| B2 | `https://s3.<B2_REGION>.backblazeb2.com` | the real B2 region, e.g. `us-east-005` |

`worker/index.js` has one `s3Request()` / `presignUploadParts()` implementation
and the target objects `r2Target()`, `r2StagingTarget()` and
`b2GamesTarget()`. No `b2sdk` or `boto3` is deployed - only the scripts below
use the native tools.

The browser never sends the IPA through the Worker. It asks the Worker for
presigned part URLs (`/api/staging/multipart/init`,
`/api/staging/multipart/presign`) and then PUTs the parts itself to
`https://<R2_ACCOUNT_ID>.r2.cloudflarestorage.com`. The Worker only signs the
requests, so the file data never touches the Worker's 100 MB request limit.

## The bucket layout

### `korridor-staging` (R2, private) - the user uploads

| Key | What | Removed |
| --- | --- | --- |
| `uploads/ipas/<id>.ipa` | the unsigned IPA | by the workflow right after the build was published, by the Worker cron after 2 h |
| `uploads/dylibs/<name>.dylib` | the dylib / tweak | by the Worker cron after 24 h |

The bucket has no public URL: everything is read through the Worker
(`/api/staging/object`) or with presigned URLs.

### `korridor-games` (B2, private) - the games collection

| Key | What | Removed |
| --- | --- | --- |
| `signed/<build-id>/<app>.ipa` | the signed IPA | only when an admin rejects the build |
| `signed/<build-id>/manifest.plist` | the OTA manifest | only when an admin rejects the build |
| `signed/<build-id>/index.html` | the install page | only when an admin rejects the build |
| `builds-registry/<build-id>.json` | the metadata of the build | only when an admin rejects the build |
| `admin/published.json` | the publish state (which builds are on the Games tab) | never |
| `admin/certs.json` | the certificate catalogue of the signing service (refreshed every hour) | never |
| `admin/cert.json` | the certificate the admin picked | never |

The bucket has **no lifecycle rule**: the approved apps are the product and
must not disappear on their own.

### `korridor-private` (R2, public) - the hub page

The web UI itself: `index.html` (and the same file at the bucket root, so
the `r2.dev` address shows the page). It is written by
`scripts/publish-hub.sh`.

## Credentials

| Where | R2 | B2 |
| --- | --- | --- |
| Worker variables (`worker/wrangler.toml`) | `R2_STAGING_BUCKET_NAME`, `R2_BUCKET_NAME`, `R2_PUBLIC_BASE_URL` | `B2_GAMES_BUCKET_NAME`, `B2_REGION`, `B2_S3_ENDPOINT`, `GAMES_PUBLIC_BASE_URL`, `B2_GAMES_PUBLIC_BASE_URL` |
| Worker secrets (`npx wrangler secret put`) | `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | `B2_ACCESS_KEY_ID`, `B2_SECRET_ACCESS_KEY` |
| GitHub repository secrets | `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_STAGING_BUCKET` | `B2_ACCESS_KEY_ID`, `B2_SECRET_ACCESS_KEY`, `B2_GAMES_BUCKET`, `B2_REGION`, `B2_S3_ENDPOINT` |
| GitHub repository variables | - | `GAMES_PUBLIC_BASE_URL`, `B2_GAMES_PUBLIC_BASE_URL` |

The B2 key must be able to sign **S3** requests, because that is the API
the Worker and the workflow speak. The master key from
`secure.backblaze.com/B2` works, and the setup script proves it with a real
`ListBuckets` call before it uses the key.

## The setup scripts (`b2/`)

```
b2\b2-setup.ps1     one-time setup: authorize, bucket, CORS, secrets
b2\b2-status.ps1    read-only health check
```

They live in this repository (`b2/`) and are mirrored in the local working
folder `C:\port\korridor\b2\`.

### Setup

```powershell
cd C:\port\korridor\b2
.\b2-setup.ps1 -KeyId <KEY_ID> -Key <KEY> -Bucket korridor-games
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
3. creates `korridor-games` as `allPrivate` if it does not exist,
4. sets the **CORS rules** with the S3-compatible API (`PutBucketCors`,
   through boto3),
5. makes sure the bucket has **no lifecycle rule** (a rule would delete the
   approved apps),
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
rules:

| Browser operation | S3 method |
| --- | --- |
| GetObject (the games, the install pages) | `GET` |
| HeadObject | `HEAD` |

`ExposeHeaders: ["ETag"]` is exposed, so a page on another address can read
the ETag of a file.

Allowed origin: `*` (every origin). The page is opened with several
addresses - the public `r2.dev` address, the tailnet address
`http://xlin-1:8080` and the local test servers - and the browser sends the
address it was opened with as the origin. Backblaze will not take the tailnet
address ("an allowedOrigin doesn't look like an origin", because the host
name has no dot in it) and it only accepts the wildcard on its own ("'*' in
allowedOrigins, but it's not the only value"), so the wildcard is the only
rule that covers all of them.

The native API view of the same rules (`b2 bucket get`) shows them with the
`s3_get` / `s3_head` operations, which is Backblaze's own naming for the
S3 methods above.

### Status

```powershell
.\b2-status.ps1
```

Prints the account, the bucket (lifecycle + native CORS), the S3-compatible
CORS rules, the contents of `signed/`, `builds-registry/` and `admin/`, and
the unfinished multipart uploads.

## Cleanup

| What | When | By what |
| --- | --- | --- |
| The staged upload after a successful signing run | right after the signed build was published | the workflow: `aws s3 rm` against the R2 staging bucket |
| A staged upload whose run never finished | after 2 h | the Worker's hourly cron (`STAGING_IPA_MAX_AGE_MS`) |
| The uploaded dylibs | after 24 h | the Worker's hourly cron (`STAGING_DYLIB_MAX_AGE_MS`) |
| An unfinished multipart upload | after 1 h | the Worker's hourly cron aborts it (`OPEN_UPLOAD_MAX_AGE_MS`) |
| A published game | on demand | the admin area (Reject deletes every object of the build) |
| The edge copy of a rejected game | on demand | the admin area (Reject deletes it from the Cloudflare edge cache as well) |
| The certificate catalogue | every hour | the Worker's hourly cron fetches the list from the signing service again (`CERT_CATALOGUE_MAX_AGE_MS`) |

## The Storage panel in the UI

`GET /api/storage` returns the usage of both providers:

```json
{
  "r2": { "configured": true, "bytes": 123, "objects": 4, "ipas": 1, "dylibs": 1 },
  "b2": { "configured": true, "bucket": "korridor-games", "region": "us-east-005",
          "bytes": 456, "objects": 3, "games": 1, "gamesBytes": 100 },
  "freeTierBytes": 10737418240
}
```

The UI shows it as two bars against the 10 GB free tier: **R2 - IPA signer**
and **B2 - games collection**. The markup lives in `signer/index.html` (the
Storage section, with the English and Chinese texts in `SIGNER_I18N`) and is
folded into the hub page by `python tools/build-hub.py`.

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| The upload fails with a CORS error in the browser console | the CORS rules of the R2 staging bucket are missing or have the wrong origin | set them on the bucket in the Cloudflare dashboard (or with the S3 API: `PutBucketCors` with `PUT`/`GET`/`POST`/`HEAD` and the ETag exposed) |
| `aws s3 cp` returns `SignatureDoesNotMatch` | wrong region (`auto` is R2-only) or the key is not S3-compatible | set `B2_REGION` to the bucket's real region and use an S3-compatible key |
| The Worker answers `B2 is not configured` | the Worker secrets are missing | `npx wrangler secret put B2_ACCESS_KEY_ID` / `B2_SECRET_ACCESS_KEY` in `worker/` |
| `/api/storage` shows `b2.configured = false` | same as above | after setting the secrets, redeploy is not needed - secrets take effect on the next request |
| `b2 bucket create` fails with `no_payment_history` | Backblaze only allows a public bucket after the first payment | keep the bucket private - the Worker streams the files out of it |
| A game is served from an old copy | the edge cache still has the file | the admin area (Reject) removes the copy from the cache as well; otherwise wait for the cache lifetime to end |
