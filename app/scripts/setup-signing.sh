#!/bin/bash
# One-time setup on the build Mac: a local code-signing identity for Filo Agent.
#
# Ad-hoc builds ("signingIdentity": "-") are identified by macOS only by their
# code hash, so every rebuild looks like a new app and loses Screen Recording and
# Accessibility. Signed with this certificate, every build keeps the same
# designated requirement and the permissions carry over.
#
# The certificate is self-signed and lives in its own keychain with an empty
# password (~/Library/Keychains/filo-signing.keychain-db), so building never asks
# for your login password. It is not an Apple Developer ID: builds signed with it
# are for this Mac, not for distribution. Anyone who can run programs as you can
# sign with it, as with any key codesign may use without asking.
set -euo pipefail

NAME="Filo Agent Local Signing"
KEYCHAIN="${FILO_SIGNING_KEYCHAIN:-$HOME/Library/Keychains/filo-signing.keychain-db}"

work="$(mktemp -d)"
trap 'rm -rf "${work:?}"' EXIT

identity() { security find-identity -p codesigning "$KEYCHAIN" | sed -nE "s/.* ([0-9A-F]{40}) \"${NAME}\".*/\1/p" | head -1; }

if [ ! -f "$KEYCHAIN" ]; then
  security create-keychain -p "" "$KEYCHAIN"
fi
security unlock-keychain -p "" "$KEYCHAIN"
security set-keychain-settings "$KEYCHAIN" # no auto-lock while the Mac is on

if [ -z "$(identity)" ]; then
  cat > "$work/cert.cnf" <<EOF
[req]
distinguished_name=dn
prompt=no
x509_extensions=ext
[dn]
CN=${NAME}
[ext]
basicConstraints=critical,CA:false
keyUsage=critical,digitalSignature
extendedKeyUsage=critical,codeSigning
EOF
  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -config "$work/cert.cnf" \
    -keyout "$work/key.pem" -out "$work/cert.pem" 2>/dev/null
  pass="$(openssl rand -hex 16)"
  # macOS `security` cannot read the OpenSSL 3 default PKCS#12 encryption.
  legacy=(); openssl pkcs12 -help 2>&1 | grep -q -- -legacy && legacy=(-legacy)
  openssl pkcs12 -export "${legacy[@]}" -inkey "$work/key.pem" -in "$work/cert.pem" \
    -name "$NAME" -passout "pass:$pass" -out "$work/id.p12"
  security import "$work/id.p12" -k "$KEYCHAIN" -P "$pass" -T /usr/bin/codesign >/dev/null
fi
# Let Apple's tools (codesign) use the key without a prompt.
security set-key-partition-list -S apple-tool:,apple: -s -k "" "$KEYCHAIN" >/dev/null

# Tauri finds the identity through the keychain search list.
if [ -z "${FILO_SIGNING_KEYCHAIN:-}" ]; then
  list=()
  while IFS= read -r line; do
    line="${line#"${line%%[![:space:]]*}"}"; line="${line%\"}"; line="${line#\"}"
    [ -n "$line" ] && list+=("$line")
  done < <(security list-keychains -d user)
  printf '%s\n' "${list[@]}" | grep -qxF "$KEYCHAIN" || security list-keychains -d user -s "${list[@]}" "$KEYCHAIN"
fi

id="$(identity)"
cp /usr/bin/true "$work/probe"
if ! codesign --force --sign "$id" --keychain "$KEYCHAIN" "$work/probe" 2>"$work/err"; then
  echo "codesign 仍无法使用「${NAME}」：$(tail -1 "$work/err")" >&2
  exit 1
fi
echo "签名身份「${NAME}」可用（${id}）。"
echo "之后重新构建（bun run build:macos 或 bun run tauri dev），并在使用电脑操作前为新版本授权。"
