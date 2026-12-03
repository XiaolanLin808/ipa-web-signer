# ipa-web-signer

The signer for the Korridor IPAs: a page where an IPA is uploaded, a job is
sent to GitHub Actions and the signed build is published to Backblaze B2,
where the games collection lives.

## The page

`hub/index.html` is the page that is published: the games, the IPA signer and
the admin panel live on it, with one language picker and one dictionary for
English and Chinese.

The page is built from two sources:

| File | What it is |
| --- | --- |
| `hub/hub-only.html` | the hub without the signer (games, admin, header, tabs) |
| `signer/index.html` | the signer on its own (upload, config, signing status) |
| `tools/build-hub.py` | folds both into `hub/index.html` |

After changing one of the two sources, rebuild the page:

```sh
python tools/build-hub.py
```

`tools/check-translations.mjs` checks that every text on the page is
translated in both languages, and `tools/gen-sign-script.mjs` writes the
macOS signing script that is sent to the runner (it reads the page too, so
the script can never drift from the UI).

```sh
node tools/check-translations.mjs
node tools/gen-sign-script.mjs --check
```

## The parts

| Path | What it does |
| --- | --- |
| `worker/` | the API (Cloudflare Worker): the games from B2, the admin area, the signing certificates, the R2 multipart uploads of the signer, the hourly cleanup |
| `public/` | what the `korridor-ipa-signer` Worker serves; it only sends people to the hub |
| `certs/` | the signing certificate and the provisioning profile |
| `scripts/` | the helper scripts the workflow runs on the macOS runner |
| `b2/` | the one-time Backblaze B2 setup (`b2-setup.ps1`) and a read-only health check (`b2-status.ps1`) |
| `.github/workflows/custom-sign.yml` | the signing job |

The certificate lives in `certs/` so a run never has to download it. See
`certs/README.md` - the repository is public, so the certificate and its
password are public too.

## The certificates

A provisioning profile allows exactly **one** bundle id. Two apps with the
same bundle id replace each other on the phone, so every game needs its own
certificate. The page does not choose one - the Worker does:

* the certificate service (`sideloading.net`) publishes the certificates it
  has, together with the state that Apple gives them (`❌ Revoked` /
  `✅ Signed`);
* the Worker keeps that list in B2 (`admin/certs.json`), refreshes it every
  hour and picks the certificate whose bundle id no build uses yet
  (`admin/cert.json` is the one the admin picked);
* the page sends that certificate to the signing runner, which downloads the
  p12 and the profile from the service (the copy in `certs/` is the fallback
  for the certificate that is in the repository);
* the header of the page shows the state of the certificate that the next
  build uses, so it is visible at any time.

The admin area has a **Use another certificate** button: it moves to the
next certificate with a free bundle id.

### The admin area is only on the local server

The Admin tab is only shown when the page is served from `localhost:8080`
(or `127.0.0.1:8080`, `xlin-1:8080`). The Worker checks the `Origin` of
every `/api/admin/*` request as well, so the public page cannot use the admin
API even with the right password.

## The API

| Route | What it does |
| --- | --- |
| `GET /api/games` | the builds that an admin published (the Games tab) |
| `GET /api/certs` | the certificate catalogue and the certificate for the next build |
| `GET /api/cert/status` | the same, but only what the badge in the header needs |
| `GET /api/storage` | how full the two buckets are |
| `POST /api/admin/login` | the admin password in, the token out |
| `GET /api/admin/builds` | every build that was signed |
| `POST /api/admin/review` | approve, reject or unpublish a build |
| `POST /api/admin/rotate-cert` | use another signing certificate |
| `POST /api/github/workflow/dispatch` | starts a signing run |
| `GET /api/github/workflow/runs` | the runs (the page follows its own run) |
| `POST /api/staging/multipart/init` | starts a multipart upload |
| `POST /api/staging/multipart/presign` | the presigned URLs for the parts |
| `POST /api/staging/multipart/complete` | finishes a multipart upload |
| `GET /api/staging/object` | streams a staged upload to the runner |

## The storage

Two providers, two jobs:

| | **R2** (Cloudflare) | **B2** (Backblaze) |
| --- | --- | --- |
| Role | the IPA signer | the games collection |
| Buckets | `korridor-staging` (private: the user uploads), `korridor-private` (the hub page) | `korridor-games` (private: the approved apps) |
| Holds | `uploads/ipas/`, `uploads/dylibs/` in the staging bucket, the hub page at the bucket root | `signed/`, `builds-registry/`, `admin/` |
| Written by | the browser (multipart uploads with presigned URLs), the hub publisher | the workflow (`scripts/upload-to-b2.sh`), the admin area |
| Read by | the workflow (`aws s3 cp` from the staging bucket), the Worker (`/api/staging/object`) | the Worker (`/games/<key>`), the admin area, the workflow (uploads only) |
| Cleaned by | the workflow after the build is published, the Worker cron after 2 h (the IPAs) and 24 h (the dylibs) | the admin area (rejecting a build deletes it) |

### Why the uploads are in R2 and the games in B2

The free tiers are the reason, and they pull in opposite directions:

* **R2 has no egress fees.** A download from R2 costs nothing, no matter how
  big it is. The signing runner pulls the unsigned IPA (300-600 MB) out of
  R2 on every run, so that download is free.
* **B2 charges for downloads** (1 GB per day is free, then $0.01/GB, and the
  account is *refused* when the daily cap is used up) but **uploads to B2
  are free** and the storage is cheap ($0.006/GB instead of $0.015/GB).

So the big, disposable files travel through R2 and the collection that is
kept for good lives in B2. The approved apps are downloaded from B2 as well
(through the Worker, because Backblaze only hands out a public bucket once
the account has a payment history).

**B2 is only ever talked to through its S3-compatible API** (SigV4,
path-style, `https://s3.<region>.backblazeb2.com`). The Worker and the GitHub
workflow use plain S3 semantics against it, so one code path serves both
providers. No `b2sdk`/`boto` in the deployed code.

The B2 key must be able to sign **S3** requests, because that is the API
the Worker and the workflow speak. The master key from
`secure.backblaze.com/B2` works, and `b2/b2-setup.ps1` proves it with a
real `ListBuckets` call before it uses the key.

### The edge cache

Every game that is downloaded is copied into the Cloudflare edge cache
(`caches.default` in `worker/index.js`). The first download comes from B2,
every later download of the same file is served from the edge and does not
touch B2 - so a repeat install does not use the B2 download cap.

```
GET /games/signed/<build-id>/<app>.ipa
  first time:  Worker -> B2 -> user      (X-Edge-Cache: MISS)
  later:       edge cache -> user        (X-Edge-Cache: HIT)
```

The edge cache is **not** R2: it is the Cloudflare CDN cache, it does not use
any R2 space and it is not billed like R2. The R2 buckets keep holding only
the hub page and the staged uploads.

Two limits are worth knowing: the Cache API refuses files bigger than
**512 MB** (a bigger file is streamed from B2 every time, `X-Edge-Cache:
BYPASS`), and the cache lives per data centre, so an install from another
continent is a miss that goes to B2.

The details (bucket layout, credentials, CORS, the cleanup rules and the
setup scripts in `b2/`) are in [STORAGE.md](STORAGE.md).
