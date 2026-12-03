# ipa-web-signer

The signer for the Korridor IPAs: a page where an IPA is uploaded, a job is
sent to GitHub Actions and the signed build is published to Cloudflare R2.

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
| `worker/` | the API (Cloudflare Worker): games, admin, R2 and B2 multipart uploads, the hourly cleanup |
| `public/` | what the `korridor-ipa-signer` Worker serves; it only sends people to the hub |
| `certs/` | the signing certificate and the provisioning profile |
| `scripts/` | the helper scripts the workflow runs on the macOS runner |
| `b2/` | the one-time Backblaze B2 setup (`b2-setup.ps1`) and a read-only health check (`b2-status.ps1`) |
| `.github/workflows/custom-sign.yml` | the signing job |

The certificate lives in `certs/` so a run never has to download it. See
`certs/README.md` - the repository is public, so the certificate and its
password are public too.

## The storage

Only the published builds are kept for good. Everything else is temporary and
is removed by itself:

| Where | What happens to it |
| --- | --- |
| `signed/<id>/` | the published build: kept until an admin rejects it |
| `builds/u...` | the staged upload: deleted by the workflow when the build is published, and by the cleanup job after 2 hours |
| `dylibs/...` | the uploaded dylib: deleted by the workflow when the build is published, and by the bucket rule after 2 days |
| `builds/` | the source IPAs: gone after 2 days |
| `links/` | the install links: gone after 2 days |

The Worker also runs an hourly job that removes the staged uploads and the
unfinished multipart uploads that a browser left behind when it was closed.

### R2 for the games, B2 for the uploads

The two buckets have separate jobs, because a single IPA is 300-600 MB and
two of them filled the 10 GB free tier of R2:

| | **R2** `korridor-private` | **B2** `korridor-uploads` |
| --- | --- | --- |
| Holds | the published games (`signed/`, `builds-registry/`, `admin/`, the hub page) | the user uploads (`uploads/ipas/`, `uploads/dylibs/`) |
| Written by | the workflow (`scripts/upload-to-r2.sh`), the hub publisher, the admin area | the browser, straight to B2 with presigned multipart uploads |
| Read by | the hub page, the install links | the workflow (`aws s3 cp`), the Worker (`/api/b2/object`) |
| Cleaned by | the admin area (rejecting a build deletes it) | the workflow after the build is published, the Worker cron after 24 h, a B2 lifecycle rule after 4 days |

**B2 is only ever talked to through its S3-compatible API** (SigV4,
path-style, `https://s3.<region>.backblazeb2.com`). The Worker, the GitHub
workflow and the browser all use plain S3 semantics against it, so one code
path serves both providers. No `b2sdk`/`boto` in the deployed code.

The B2 key must be able to sign **S3** requests, because that is the API
the browser, the Worker and the workflow all speak. The master key from
`secure.backblaze.com/B2` works, and `b2/b2-setup.ps1` proves it with a
real `ListBuckets` call before it uses the key.

The details (bucket layout, credentials, CORS, the cleanup rules and the
setup scripts in `b2/`) are in [STORAGE.md](STORAGE.md).
