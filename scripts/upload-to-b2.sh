#!/usr/bin/env bash
# Upload the signed IPA (plus an OTA manifest + install page) to Backblaze B2.
#
# This is the games collection: the approved apps live in the B2 bucket and
# are downloaded from there.
#
# Usage: bash scripts/upload-to-b2.sh <signed-ipa-path>
#
# Required env: B2_ACCESS_KEY_ID, B2_SECRET_ACCESS_KEY, B2_BUCKET, B2_REGION
# Optional env: BUNDLE_ID, VERSION, BUILD_NUMBER, B2_GAMES_PUBLIC_BASE_URL,
#               GAMES_PUBLIC_BASE_URL, REQUEST_ID, GITHUB_RUN_ID,
#               REQUEST_GAMES, REQUESTER, DISPLAY_NAME

set -euo pipefail

INPUT_IPA="${1:-}"
if [[ -z "$INPUT_IPA" || ! -f "$INPUT_IPA" ]]; then
  echo "Signed IPA not found: '${INPUT_IPA}'" >&2
  exit 1
fi

for name in B2_ACCESS_KEY_ID B2_SECRET_ACCESS_KEY B2_BUCKET; do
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

export AWS_ACCESS_KEY_ID="$B2_ACCESS_KEY_ID"
export AWS_SECRET_ACCESS_KEY="$B2_SECRET_ACCESS_KEY"
export AWS_DEFAULT_REGION="${B2_REGION:-us-east-005}"
ENDPOINT="${B2_S3_ENDPOINT:-https://s3.${AWS_DEFAULT_REGION}.backblazeb2.com}"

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
    names = archive.namelist()
    info_path = next(
        name for name in names
        if name.startswith("Payload/") and name.endswith(".app/Info.plist")
    )
    info = plistlib.loads(archive.read(info_path))
    print("bundle_id=" + str(info.get("CFBundleIdentifier", "")))
    print("version=" + str(info.get("CFBundleShortVersionString", "")))
    print("build=" + str(info.get("CFBundleVersion", "")))
    print("display_name=" + str(info.get("CFBundleDisplayName") or info.get("CFBundleName") or ""))
    # Dylibs that are bundled in the app (injected tweaks). UnityFramework is
    # a framework, not a dylib, so it is not listed here.
    dylibs = sorted({
        name.rsplit("/", 1)[-1]
        for name in names
        if name.lower().endswith(".dylib")
    })
    print("dylibs=" + ",".join(dylibs))
PY
)

BUNDLE_ID="$(printf '%s\n' "$META" | sed -n 's/^bundle_id=//p')"
SIGNED_VERSION="$(printf '%s\n' "$META" | sed -n 's/^version=//p')"
SIGNED_BUILD="$(printf '%s\n' "$META" | sed -n 's/^build=//p')"
DISPLAY_NAME="$(printf '%s\n' "$META" | sed -n 's/^display_name=//p')"
DYLIB_LIST="$(printf '%s\n' "$META" | sed -n 's/^dylibs=//p')"
echo "Signed bundle id: ${BUNDLE_ID}"
if [[ -z "$BUNDLE_ID" ]]; then
  echo "Could not read CFBundleIdentifier from the signed IPA." >&2
  exit 1
fi
if [[ -n "$DYLIB_LIST" ]]; then
  echo "Bundled dylibs: ${DYLIB_LIST}"
else
  echo "Bundled dylibs: none"
fi

IPA_OBJECT="${OBJECT_PREFIX}/${BUNDLE_ID}.ipa"

# --- upload the IPA ---------------------------------------------------------
aws s3 cp "$INPUT_IPA" "s3://${B2_BUCKET}/${IPA_OBJECT}" \
  --endpoint-url "$ENDPOINT" --no-progress \
  --content-type application/octet-stream \
  --cache-control 'public,max-age=31536000,immutable'

# --- object URLs ------------------------------------------------------------
# The published links must never expire. Two ways to build them:
#
#   B2_GAMES_PUBLIC_BASE_URL  the public download host of the bucket
#                             (https://f005.backblazeb2.com/file/<bucket>).
#                             Backblaze only hands that out once the account
#                             has a payment history.
#   GAMES_PUBLIC_BASE_URL     the Worker route that streams the file out of
#                             the private bucket. This is the default.
object_url() {
  local key="$1"
  if [[ -n "${B2_GAMES_PUBLIC_BASE_URL:-}" ]]; then
    printf '%s/%s' "${B2_GAMES_PUBLIC_BASE_URL%/}" "$key"
  elif [[ -n "${GAMES_PUBLIC_BASE_URL:-}" ]]; then
    printf '%s/%s' "${GAMES_PUBLIC_BASE_URL%/}" "$key"
  else
    aws s3 presign "s3://${B2_BUCKET}/${key}" \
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

aws s3 cp artifacts/manifest.plist "s3://${B2_BUCKET}/${MANIFEST_OBJECT}" \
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

aws s3 cp artifacts/index.html "s3://${B2_BUCKET}/${PAGE_OBJECT}" \
  --endpoint-url "$ENDPOINT" --no-progress --content-type text/html \
  --cache-control 'no-cache,max-age=0,must-revalidate'

# --- install link -----------------------------------------------------------
INSTALL_LINK="itms-services://?action=download-manifest&url=${MANIFEST_URL}"
printf '%s\n' "$INSTALL_LINK" > artifacts/install-link.txt
printf '%s\n' "$IPA_URL" > artifacts/ipa-url.txt
printf '%s\n' "$IPA_OBJECT" > artifacts/ipa-object-name

# --- build registry ---------------------------------------------------------
# Every signed build is recorded so the admin can review it later. The entry
# holds the requester, the bundle id, whether the build bundles a dylib and
# whether the user asked for it to be shown on the Games tab.
BUILD_ID="$(basename "$OBJECT_PREFIX")"
REQUEST_GAMES="${REQUEST_GAMES:-false}"
case "$REQUEST_GAMES" in
  true|TRUE|True|1) REQUEST_GAMES_JSON="true" ;;
  *) REQUEST_GAMES_JSON="false" ;;
esac

python3 - "$BUILD_ID" "$BUNDLE_ID" "$SIGNED_VERSION" "$SIGNED_BUILD" "$DISPLAY_NAME" \
  "$DYLIB_LIST" "$REQUEST_GAMES_JSON" "${REQUESTER:-}" "${REQUEST_ID:-}" \
  "${GITHUB_RUN_ID:-}" "$OBJECT_PREFIX" "$IPA_OBJECT" "$MANIFEST_OBJECT" \
  "$PAGE_OBJECT" "$INPUT_IPA" "${CERT_ID:-}" <<'PY'
import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path

(build_id, bundle_id, version, build_number, display_name, dylib_csv,
 request_games, requester, request_id, run_id, prefix, ipa_key, manifest_key,
 page_key, ipa_path, cert_id) = sys.argv[1:17]

dylibs = [d for d in dylib_csv.split(",") if d]

record = {
    "id": build_id,
    "prefix": prefix,
    "bundleId": bundle_id,
    "version": version,
    "buildNumber": build_number,
    "displayName": display_name or build_id,
    "requester": requester,
    "requestId": request_id,
    "runId": run_id,
    "requestGames": request_games == "true",
    "hasDylib": bool(dylibs),
    "dylibs": dylibs,
    "size": os.path.getsize(ipa_path),
    "signedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ"),
    "ipaKey": ipa_key,
    "manifestKey": manifest_key,
    "pageKey": page_key,
    "certId": cert_id,
}

Path("artifacts/build.json").write_text(json.dumps(record, indent=2), encoding="utf-8")
PY

aws s3 cp artifacts/build.json "s3://${B2_BUCKET}/builds-registry/${BUILD_ID}.json" \
  --endpoint-url "$ENDPOINT" --no-progress --content-type application/json \
  --cache-control 'no-cache,max-age=0,must-revalidate'

echo "Registered build: ${BUILD_ID} (requestGames=${REQUEST_GAMES_JSON})"

# The staged upload (the unsigned IPA in the R2 staging bucket) is removed
# by the workflow itself, right after this script published the build.

echo "Uploaded signed IPA to s3://${B2_BUCKET}/${IPA_OBJECT}"
echo "Install link: ${INSTALL_LINK}"
echo "Install page: ${PAGE_URL}"
