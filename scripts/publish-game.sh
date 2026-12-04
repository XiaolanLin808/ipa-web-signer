#!/usr/bin/env bash
# Publish an already-signed IPA to the Games tab.
#
# The Games tab is backed by the Backblaze bucket (B2_BUCKET):
#
#   signed/<id>/<bundleId>.ipa   the app itself
#   signed/<id>/manifest.plist   the OTA manifest, pointing at the permanent URL
#   signed/<id>/index.html       the install page
#   builds-registry/<id>.json    the metadata the Worker reads
#   admin/published.json         which builds are shown in the Games tab
#
# The upload itself (IPA, manifest, install page, registry entry) is done by
# scripts/upload-to-b2.sh, which the signing workflow already uses. This script
# only adds the step the Worker expects from an admin approval: the build is
# added to admin/published.json, which is what puts it on the Games tab.
#
# Usage: bash scripts/publish-game.sh <signed-ipa-path> [unpublish-ids]
#        bash scripts/publish-game.sh --unpublish-only [unpublish-ids]
#
#   unpublish-ids  comma separated build ids to hide from the Games tab. Their
#                  objects are kept, so those builds can be brought back later.
#
# --unpublish-only does not upload anything: it only takes the listed builds
# off the Games tab. Use it to hide a build without publishing a new one.
#
# Required env: B2_ACCESS_KEY_ID, B2_SECRET_ACCESS_KEY, B2_BUCKET
# Optional env: B2_REGION, B2_S3_ENDPOINT, GAMES_PUBLIC_BASE_URL,
#               B2_GAMES_PUBLIC_BASE_URL, REQUEST_ID, GITHUB_RUN_ID,
#               REQUESTER, CERT_ID
#
# The build ends up in the Cloudflare edge cache as long as it is smaller than
# the Worker cache limit (500 MiB): the first download is a MISS and every
# later one is served from the edge, which does not count towards the B2
# download cap.
set -euo pipefail

MODE="publish"
if [[ "${1:-}" == "--unpublish-only" ]]; then
  MODE="unpublish"
  shift
  INPUT_IPA=""
  UNPUBLISH_CSV="${1:-}"
else
  INPUT_IPA="${1:?usage: publish-game.sh <signed-ipa-path> [unpublish-ids]}"
  UNPUBLISH_CSV="${2:-}"
fi

if [[ "$MODE" == "publish" && ! -f "$INPUT_IPA" ]]; then
  echo "IPA not found: ${INPUT_IPA}" >&2
  exit 1
fi
for name in B2_ACCESS_KEY_ID B2_SECRET_ACCESS_KEY B2_BUCKET; do
  if [[ -z "${!name:-}" ]]; then
    echo "Missing required environment variable: ${name}" >&2
    exit 1
  fi
done

export AWS_ACCESS_KEY_ID="$B2_ACCESS_KEY_ID"
export AWS_SECRET_ACCESS_KEY="$B2_SECRET_ACCESS_KEY"
export AWS_DEFAULT_REGION="${B2_REGION:-us-east-005}"
ENDPOINT="${B2_S3_ENDPOINT:-https://s3.${AWS_DEFAULT_REGION}.backblazeb2.com}"
BUCKET="$B2_BUCKET"

if ! command -v aws >/dev/null 2>&1; then
  echo "The AWS CLI is missing." >&2
  exit 1
fi

s3() { aws s3 "$@" --endpoint-url "$ENDPOINT" --no-progress; }

# The object prefix carries the version and the build number, so they are read
# out of the signed IPA instead of being taken on the command line: the
# registry has to match what was actually signed.
META=""
if [[ "$MODE" == "publish" ]]; then
  META=$(python3 - "$INPUT_IPA" <<'PY'
import plistlib
import sys
import zipfile

with zipfile.ZipFile(sys.argv[1]) as archive:
    path = next(n for n in archive.namelist()
                if n.startswith("Payload/") and n.endswith(".app/Info.plist"))
    info = plistlib.loads(archive.read(path))
print("version=" + str(info.get("CFBundleShortVersionString", "")))
print("build=" + str(info.get("CFBundleVersion", "")))
print("name=" + str(info.get("CFBundleDisplayName") or info.get("CFBundleName") or ""))
PY
)
  VERSION="$(printf '%s\n' "$META" | sed -n 's/^version=//p')"
  BUILD_NUMBER="$(printf '%s\n' "$META" | sed -n 's/^build=//p')"
  DISPLAY_NAME="$(printf '%s\n' "$META" | sed -n 's/^name=//p')"
  if [[ -z "$VERSION" || -z "$BUILD_NUMBER" ]]; then
    echo "Could not read the version or the build number from the IPA." >&2
    exit 1
  fi
  export VERSION BUILD_NUMBER

  # The build asks to be shown on the Games tab: this is what the admin review
  # screen shows, and the publish state below is what actually puts it there.
  export REQUEST_GAMES="${REQUEST_GAMES:-true}"
  export REQUESTER="${REQUESTER:-Xiaolan}"
  export CERT_ID="${CERT_ID:-24}"

  echo "Publishing ${DISPLAY_NAME} ${VERSION} (${BUILD_NUMBER}) to the Games tab"
  bash "$(dirname "$0")/upload-to-b2.sh" "$INPUT_IPA"
  BUILD_ID="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["id"])' artifacts/build.json)"
else
  BUILD_ID=""
  DISPLAY_NAME=""
  echo "Only changing the publish state (no upload)"
fi

# --- the publish state -------------------------------------------------------
# admin/published.json must never be lost or truncated: the Worker reads it to
# decide which builds are shown. The old file is merged into, not replaced.
STATE_KEY="admin/published.json"
STATE_FILE="artifacts/published.json"
if s3 cp "s3://${BUCKET}/${STATE_KEY}" "$STATE_FILE" 2>/dev/null; then
  echo "Merging into the existing ${STATE_KEY}"
else
  echo "No ${STATE_KEY} yet, creating it"
  echo '{}' > "$STATE_FILE"
fi

BUILD_ID=""
if [[ "$MODE" == "publish" ]]; then
  BUILD_ID="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["id"])' artifacts/build.json)"
fi

python3 - "$STATE_FILE" "$BUILD_ID" "$DISPLAY_NAME" "$UNPUBLISH_CSV" <<'PY'
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

path, build_id, display_name, unpublish_csv = sys.argv[1:5]
unpublish = [a.strip() for a in unpublish_csv.split(",") if a.strip()]

doc = json.loads(Path(path).read_text(encoding="utf-8"))
if not isinstance(doc, dict):
    raise SystemExit("admin/published.json is not a JSON object - refusing to touch it")

for old in unpublish:
    if old in doc:
        del doc[old]
        print(f"Unpublished {old}")
    else:
        print(f"{old} was not published")
if build_id:
    doc[build_id] = {"publishedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ"),
                     "name": display_name}
    print(f"Published {build_id}")
Path(path).write_text(json.dumps(doc, indent=2, sort_keys=True), encoding="utf-8")
print("Games tab now shows: " + ", ".join(sorted(doc)))
PY

s3 cp "$STATE_FILE" "s3://${BUCKET}/${STATE_KEY}" \
  --content-type application/json \
  --cache-control 'no-cache,max-age=0,must-revalidate'

# --- read it back and prove the result ---------------------------------------
echo "--- verifying ---"
s3 cp "s3://${BUCKET}/${STATE_KEY}" artifacts/published-check.json >/dev/null
python3 - artifacts/published-check.json "$BUILD_ID" "$UNPUBLISH_CSV" <<'PY'
import json
import sys
from pathlib import Path

doc = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
build_id = sys.argv[2]
unpublish = [a.strip() for a in sys.argv[3].split(",") if a.strip()]

if build_id and build_id not in doc:
    raise SystemExit("the new build is NOT in admin/published.json")
for old in unpublish:
    if old in doc:
        raise SystemExit(f"{old} is still in admin/published.json")
print("admin/published.json contains:", ", ".join(sorted(doc)))
PY

if [[ "$MODE" == "publish" ]]; then
  IPA_KEY="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["ipaKey"])' artifacts/build.json)"
  aws s3api head-object --bucket "$BUCKET" --key "$IPA_KEY" \
    --endpoint-url "$ENDPOINT" >/dev/null
  echo "IPA is on the bucket: ${IPA_KEY}"
  echo "Games tab entry: ${BUILD_ID}"
  echo "Install link:    $(cat artifacts/install-link.txt)"
else
  echo "Publish state updated (nothing was uploaded)"
fi
