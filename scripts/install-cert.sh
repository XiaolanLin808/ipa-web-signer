#!/usr/bin/env bash
# Import a PKCS#12 certificate + private key into a macOS keychain, ready for codesign.
#
# Usage: bash scripts/install-cert.sh <p12-path> <password> [keychain-name]
#
# Two macOS quirks are handled here:
#
# 1. Some PKCS#12 files (including the ones served by api.sideloading.net) carry a
#    MacData digest algorithm that macOS' `security import` cannot handle. It fails
#    with the misleading error:
#        security: SecKeychainItemImport: MAC verification failed during PKCS12
#        import (wrong password?)
#    even though the password is correct. Splitting the p12 with OpenSSL and
#    importing the PEM parts sidesteps the macOS PKCS#12 MAC check entirely.
#
# 2. A key imported into a fresh keychain keeps a restrictive ACL. `codesign`
#    then blocks on an "allow access?" dialog that a headless CI runner cannot
#    display, so the job hangs until it times out. `security set-key-partition-list`
#    grants codesign access up front, which is why the keychain gets a real
#    (non-empty) password here.

set -euo pipefail

P12="${1:?usage: install-cert.sh <p12-path> <password> [keychain-name]}"
PASS="${2:?usage: install-cert.sh <p12-path> <password> [keychain-name]}"
KEYCHAIN="${3:-build.keychain}"

if [ ! -f "$P12" ]; then
  echo "PKCS#12 file not found: $P12" >&2
  exit 1
fi

# A random password is required for set-key-partition-list to work reliably.
KEYCHAIN_PASSWORD=$(openssl rand -hex 24 2>/dev/null || echo "korridor-ipa-signer-$$")

# --- keychain setup ---------------------------------------------------------
security delete-keychain "$KEYCHAIN" 2>/dev/null || true
security create-keychain -p "$KEYCHAIN_PASSWORD" "$KEYCHAIN"
security set-keychain-settings -lut 21600 "$KEYCHAIN"
security unlock-keychain -p "$KEYCHAIN_PASSWORD" "$KEYCHAIN"

# --- pick an OpenSSL that can read the p12 ----------------------------------
OSSL=""
if command -v openssl >/dev/null 2>&1; then
  OSSL="openssl"
fi

split_with() {
  local ossl="$1"
  "$ossl" pkcs12 -in "$P12" -passin "pass:$PASS" -clcerts -nokeys -out /tmp/cert.crt 2>/dev/null &&
  "$ossl" pkcs12 -in "$P12" -passin "pass:$PASS" -nocerts -nodes -out /tmp/key.pem 2>/dev/null
}

if [ -n "$OSSL" ] && ! split_with "$OSSL"; then
  echo "System openssl could not read the p12, trying Homebrew openssl@3 ..."
  OSSL=""
fi

if [ -z "$OSSL" ]; then
  if ! command -v brew >/dev/null 2>&1; then
    echo "Homebrew is unavailable and the system openssl could not read the p12." >&2
    exit 1
  fi
  brew install openssl@3 >/dev/null 2>&1 || true
  OSSL="$(brew --prefix openssl@3 2>/dev/null || echo /opt/homebrew/opt/openssl@3)/bin/openssl"
  if ! split_with "$OSSL"; then
    echo "Could not split $P12 with $OSSL" >&2
    exit 1
  fi
fi

echo "Split $P12 with $OSSL"

# Strip the PKCS#12 bag attributes so the certificate is a clean PEM.
"$OSSL" x509 -in /tmp/cert.crt -out /tmp/cert.pem

# --- import -----------------------------------------------------------------
security import /tmp/cert.pem -k "$KEYCHAIN" \
  -T /usr/bin/codesign -T /usr/bin/security
security import /tmp/key.pem -k "$KEYCHAIN" \
  -T /usr/bin/codesign -T /usr/bin/security

# Grant codesign access to the key so it never blocks on an ACL prompt.
security set-key-partition-list \
  -S apple-tool:,apple:,codesign: -s -k "$KEYCHAIN_PASSWORD" "$KEYCHAIN"

# codesign only searches the keychain search list.
security list-keychains -d user -s "$KEYCHAIN"
security default-keychain -s "$KEYCHAIN"

echo "--- Identities in $KEYCHAIN ---"
security find-identity -v "$KEYCHAIN"

# Record the identity SHA-1 so codesign can address it unambiguously.
IDENTITY=$(security find-identity -v "$KEYCHAIN" | grep -Eo '[0-9A-F]{40}' | head -1 || true)
if [ -z "$IDENTITY" ]; then
  echo "No usable signing identity was imported." >&2
  exit 1
fi
printf '%s\n' "$IDENTITY" > /tmp/cert-identity-hash
echo "Signing identity: $IDENTITY"
