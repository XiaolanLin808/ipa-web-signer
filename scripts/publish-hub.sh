#!/usr/bin/env bash
#
# Publish the hub home page to the root of the R2 bucket.
#
# The bucket root is the object with an empty key, so a request to
# https://<bucket>.r2.dev/ serves it. A copy is also written to "index.html"
# so that /index.html works.
#
# Everything goes through the wrangler CLI; no credentials are read here.
set -euo pipefail

BUCKET="${R2_BUCKET:-korridor-private}"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HUB="${REPO_ROOT}/hub/index.html"

if [[ ! -f "$HUB" ]]; then
  echo "Hub page not found at ${HUB}" >&2
  exit 1
fi

echo "Publishing ${HUB} to ${BUCKET} (bucket root + index.html)"

# The trailing slash makes wrangler use an empty object key, which is what the
# bucket root maps to.
npx wrangler r2 object put "${BUCKET}/" \
  --file="$HUB" \
  --content-type="text/html; charset=utf-8" \
  --cache-control="no-cache,max-age=0,must-revalidate" \
  --remote

npx wrangler r2 object put "${BUCKET}/index.html" \
  --file="$HUB" \
  --content-type="text/html; charset=utf-8" \
  --cache-control="no-cache,max-age=0,must-revalidate" \
  --remote

echo "Hub published."
