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
| `signer/index.html` | the signer on its own (upload, config, jobs) |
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
| `worker/` | the API (Cloudflare Worker): the games from B2, the admin area, the R2 multipart uploads of the signer, the hourly cleanup |
| `public/` | what the `korridor-ipa-signer` Worker serves; it only sends people to the hub |
| `certs/` | the signing certificate and the provisioning profile |
| `scripts/` | the helper scripts the workflow runs on the macOS runner |
| `b2/` | the one-time Backblaze B2 setup (`b2-setup.ps1`) and a read-only health check (`b2-status.ps1`) |
| `.github/workflows/custom-sign.yml` | the signing job |

The certificate lives in `certs/` so a run never has to download it. See
`certs/README.md` - the repository is public, so the certificate and its
password are public too.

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
path-style, `https://s3.<region>.backblazeb2.com`). The Worker, the GitHub
workflow and the browser all use plain S3 semantics against it, so one code
path serves both providers. No `b2sdk`/`boto` in the deployed code.

The B2 key must be able to sign **S3** requests, because that is the API
the Worker and the workflow speak. The master key from
`secure.backblaze.com/B2` works, and `b2/b2-setup.ps1` proves it with a
real `ListBuckets` call before it uses the key.

The details (bucket layout, credentials, CORS, the cleanup rules and the
setup scripts in `b2/`) are in [STORAGE.md](STORAGE.md).
