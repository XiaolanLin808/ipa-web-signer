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
| `worker/` | the API (Cloudflare Worker): games, admin, R2 multipart uploads, the hourly cleanup |
| `public/` | what the `korridor-ipa-signer` Worker serves; it only sends people to the hub |
| `certs/` | the signing certificate and the provisioning profile |
| `scripts/` | the helper scripts the workflow runs on the macOS runner |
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
