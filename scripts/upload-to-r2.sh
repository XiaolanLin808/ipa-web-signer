#!/usr/bin/env bash
# Upload the signed IPA (plus an OTA manifest + install page) to Cloudflare R2.
#
# Usage: bash scripts/upload-to-r2.sh <signed-ipa-path>
#
# Required env: R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET
# Optional env: BUNDLE_ID, VERSION, BUILD_NUMBER, R2_PUBLIC_BASE_URL, PRESIGN_EXPIRES

set -euo pipefail

INPUT_IPA="${1:-}"
if [[ -z "$INPUT_IPA" || ! -f "$INPUT_IPA" ]]; then
  echo "Signed IPA not found: '${INPUT_IPA}'" >&2
  exit 1
fi

for name in R2_ACCOUNT_ID R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY R2_BUCKET; do
  if [[ -z "${!name:-}" ]]; then
    echo "Missing required environment variable: $name" >&2
    exit 1
  fi
done

VERSION="${VERSION:-0.0.0}"
BUILD_NUMBER="${BUILD_NUMBER:-0}"
PRESIGN_EXPIRES="${PRESIGN_EXPIRES:-604800}" # 7 days

mkdir -p artifacts

if ! command -v aws >/dev/null 2>&1; then
  if ! command -v brew >/dev/null 2>&1; then
    echo "AWS CLI is missing and Homebrew is unavailable on this runner." >&2
    exit 1
  fi
  brew install awscli
fi

export AWS_ACCESS_KEY_ID="$R2_ACCESS_KEY_ID"
export AWS_SECRET_ACCESS_KEY="$R2_SECRET_ACCESS_KEY"
export AWS_DEFAULT_REGION=auto
ENDPOINT="https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com"

# Signed builds live under signed/<version>-<build>/ so they never collide
# with the unsigned uploads under builds/<version>-<build>-<hash>/.
#
# The prefix carries a per-dispatch id (request id, falling back to the
# GitHub run id) so that two users signing the same version at the same time
# publish to separate objects instead of overwriting each other's IPA,
# manifest and install page.
RUN_TAG="${REQUEST_ID:-}"
if [[ -z "$RUN_TAG" ]]; then
  RUN_TAG="r${GITHUB_RUN_ID:-$$}"
else
  RUN_TAG="q${RUN_TAG}"
fi
# Keep the tag filesystem- and URL-safe.
RUN_TAG="$(printf '%s' "$RUN_TAG" | tr -c 'A-Za-z0-9._-' '-')"
OBJECT_PREFIX="signed/${VERSION}-${BUILD_NUMBER}-${RUN_TAG}"
echo "Publish prefix: ${OBJECT_PREFIX}"

# --- read bundle metadata straight out of the signed IPA --------------------
# The bundle id is taken from the signed Info.plist, not from the requested
# one: the provisioning profile decides the final bundle id, and the object
# name has to match what was actually signed.
META=$(python3 - "$INPUT_IPA" <<'PY'
import plistlib
import sys
import zipfile
from pathlib import Path

ipa = Path(sys.argv[1])
with zipfile.ZipFile(ipa) as archive:
    info_path = next(
        name for name in archive.namelist()
        if name.startswith("Payload/") and name.endswith(".app/Info.plist")
    )
    info = plistlib.loads(archive.read(info_path))
    print("bundle_id=" + str(info.get("CFBundleIdentifier", "")))
    print("version=" + str(info.get("CFBundleShortVersionString", "")))
    print("build=" + str(info.get("CFBundleVersion", "")))
PY
)

BUNDLE_ID="$(printf '%s\n' "$META" | sed -n 's/^bundle_id=//p')"
echo "Signed bundle id: ${BUNDLE_ID}"
if [[ -z "$BUNDLE_ID" ]]; then
  echo "Could not read CFBundleIdentifier from the signed IPA." >&2
  exit 1
fi

IPA_OBJECT="${OBJECT_PREFIX}/${BUNDLE_ID}.ipa"

# --- upload the IPA ---------------------------------------------------------
aws s3 cp "$INPUT_IPA" "s3://${R2_BUCKET}/${IPA_OBJECT}" \
  --endpoint-url "$ENDPOINT" --no-progress \
  --content-type application/octet-stream \
  --cache-control 'public,max-age=31536000,immutable'

# --- object URLs ------------------------------------------------------------
# R2_PUBLIC_BASE_URL points at the bucket's public r2.dev URL. When it is set we
# use it for the published links so they never expire (presigned URLs are only
# valid for PRESIGN_EXPIRES seconds).
object_url() {
  local key="$1"
  if [[ -n "${R2_PUBLIC_BASE_URL:-}" ]]; then
    printf '%s/%s' "${R2_PUBLIC_BASE_URL%/}" "$key"
  else
    aws s3 presign "s3://${R2_BUCKET}/${key}" \
      --endpoint-url "$ENDPOINT" --expires-in "$PRESIGN_EXPIRES"
  fi
}

IPA_URL=$(object_url "$IPA_OBJECT")
MANIFEST_OBJECT="${OBJECT_PREFIX}/manifest.plist"
MANIFEST_URL=$(object_url "$MANIFEST_OBJECT")
PAGE_OBJECT="${OBJECT_PREFIX}/index.html"
PAGE_URL=$(object_url "$PAGE_OBJECT")

python3 - "$INPUT_IPA" "$IPA_URL" <<'PY'
import plistlib
import sys
import zipfile
from pathlib import Path

ipa_path, ipa_url = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(ipa_path) as archive:
    info_path = next(
        name for name in archive.namelist()
        if name.startswith("Payload/") and name.endswith(".app/Info.plist")
    )
    info = plistlib.loads(archive.read(info_path))

manifest = {
    "items": [{
        "assets": [{"kind": "software-package", "url": ipa_url}],
        "metadata": {
            "bundle-identifier": str(info.get("CFBundleIdentifier", "")),
            "bundle-version": str(info.get("CFBundleVersion", "")),
            "kind": "software",
            "title": str(info.get("CFBundleDisplayName") or info.get("CFBundleName") or "KORRIDOR"),
        },
    }]
}
Path("artifacts/manifest.plist").write_bytes(plistlib.dumps(manifest, fmt=plistlib.FMT_XML, sort_keys=False))
PY

aws s3 cp artifacts/manifest.plist "s3://${R2_BUCKET}/${MANIFEST_OBJECT}" \
  --endpoint-url "$ENDPOINT" --no-progress --content-type application/xml \
  --cache-control 'no-cache,max-age=0,must-revalidate'

python3 - "$MANIFEST_URL" <<'PY'
import html
import sys
from pathlib import Path

manifest_url = sys.argv[1]
page = f'''<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>KORRIDOR iPhone install</title>
<style>:root{{color-scheme:dark;font:17px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#111;color:#eee}}body{{margin:0;min-height:100vh;display:grid;place-items:center}}main{{width:min(88vw,420px);padding:32px;border:1px solid #383838;border-radius:20px;background:#1b1b1b;text-align:center}}p{{color:#bbb;line-height:1.5}}a{{display:block;margin-top:24px;padding:16px 20px;border-radius:12px;background:#2878ff;color:white;text-decoration:none;font-weight:700}}</style></head>
<body><main><h1>KORRIDOR</h1><p>Tap below to install this signed build on your iPhone.</p>
<a href="itms-services://?action=download-manifest&url={html.escape(manifest_url)}">Install on iPhone</a></main></body></html>'''
Path("artifacts/index.html").write_text(page, encoding="utf-8")
PY

aws s3 cp artifacts/index.html "s3://${R2_BUCKET}/${PAGE_OBJECT}" \
  --endpoint-url "$ENDPOINT" --no-progress --content-type text/html \
  --cache-control 'no-cache,max-age=0,must-revalidate'

# --- install link -----------------------------------------------------------
INSTALL_LINK="itms-services://?action=download-manifest&url=${MANIFEST_URL}"
printf '%s\n' "$INSTALL_LINK" > artifacts/install-link.txt
printf '%s\n' "$IPA_URL" > artifacts/ipa-url.txt
printf '%s\n' "$IPA_OBJECT" > artifacts/ipa-object-name

echo "Uploaded signed IPA to s3://${R2_BUCKET}/${IPA_OBJECT}"
echo "Install link: ${INSTALL_LINK}"
echo "Install page: ${PAGE_URL}"
