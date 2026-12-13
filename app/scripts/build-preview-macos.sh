#!/bin/sh
set -eu

if [ "$(uname -s)" != Darwin ]; then
  printf '%s\n' 'This script builds the macOS preview on a Mac.' >&2
  exit 2
fi

app_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
project_root=$(dirname "$app_root")
preview_kind=dispatch
product_name='Filo Dispatch Preview'
cargo_profile=dev
target_profile=debug
case "${1:-}" in
  --original-ui)
    preview_kind=original
    product_name='Filo Core Preview'
    shift
    ;;
  --cutover)
    preview_kind=cutover
    product_name='Filo Agent'
    cargo_profile=release
    target_profile=release
    shift
    ;;
esac
universal=false
if [ "${1:-}" = --universal ]; then
  universal=true
  shift
  case "$(uname -m)" in
    arm64) other_target=x86_64-apple-darwin ;;
    x86_64) other_target=aarch64-apple-darwin ;;
    *) printf '%s\n' 'Unsupported macOS build architecture.' >&2; exit 2 ;;
  esac
fi
if [ "$#" -gt 1 ] || { [ "$#" -gt 0 ] && [ "$1" != "${1#--}" ]; }; then
  printf '%s\n' 'Usage: build-preview-macos.sh [--original-ui | --cutover] [--universal] [destination]' >&2
  exit 2
fi
destination=${1:-"$project_root/artifacts/$product_name.app"}
case "$destination" in
  /*) ;;
  *) destination="$PWD/$destination" ;;
esac
if [ -e "$destination" ]; then
  printf 'Preview already exists at %s\n' "$destination" >&2
  exit 2
fi

out_dir=$(dirname "$destination")
mkdir -p "$out_dir"
build_dir=$(mktemp -d "$out_dir/.filo-preview.XXXXXX")
trap 'rm -rf -- "$build_dir"' EXIT
agent_target=${FILO_PREVIEW_AGENT_TARGET_DIR:-"$build_dir/agent-target"}
host_target=${FILO_PREVIEW_HOST_TARGET_DIR:-"$build_dir/host-target"}

cd "$app_root"
if [ "$preview_kind" != dispatch ]; then
  node_modules/.bin/vite build --mode core-desktop --outDir "$build_dir/web" --base ./
else
  node_modules/.bin/vite build preview --config vite.config.js --outDir "$build_dir/web" --base ./
fi
bundle="$build_dir/$product_name.app"
macos="$bundle/Contents/MacOS"
mkdir -p "$macos" "$bundle/Contents/Resources"

# Reuse the native development cache. Cross-compile the other slice only on request.
build_rust_binary() {
  binary=$1
  target_dir=$2
  shift 2
  set -- --locked --profile "$cargo_profile" --bin "$binary" "$@"
  CARGO_TARGET_DIR="$target_dir" cargo build "$@"
  native="$target_dir/$target_profile/$binary"
  if [ "$universal" = true ]; then
    MACOSX_DEPLOYMENT_TARGET=13.0 CARGO_TARGET_DIR="$target_dir" cargo build "$@" --target "$other_target"
    lipo -create "$native" "$target_dir/$other_target/$target_profile/$binary" -output "$macos/$binary"
  else
    install -m 755 "$native" "$macos/$binary"
  fi
}

build_rust_binary filo-agent "$agent_target" --manifest-path "$project_root/agent/Cargo.toml" -p filo-agent
if [ "$universal" = true ]; then
  for cpu in arm64 x64; do
    bun build "$project_root/core/main.js" --compile --no-compile-autoload-dotenv \
      --target="bun-darwin-$cpu" --outfile "$build_dir/core-$cpu"
  done
  lipo -create "$build_dir/core-arm64" "$build_dir/core-x64" -output "$macos/filo-core"
else
  bun build "$project_root/core/main.js" --compile --no-compile-autoload-dotenv --outfile "$macos/filo-core"
fi
cua_binary=
if [ "$preview_kind" != dispatch ]; then
  install -m 644 "$app_root/src-tauri/notices/pi-LICENSE.txt" "$bundle/Contents/Resources/pi-LICENSE.txt"
  cua_source=${FILO_PREVIEW_CUA_DRIVER:-"$app_root/src-tauri/.cua-runtime/0.73.1/darwin-universal/cua-driver"}
  if [ ! -f "$cua_source" ] && [ -z "${FILO_PREVIEW_CUA_DRIVER:-}" ]; then
    bun "$app_root/scripts/prepare-cua.js"
  fi
  cua_dir="$bundle/Contents/Resources/cua-runtime/darwin-universal"
  mkdir -p "$cua_dir"
  cua_binary="$cua_dir/cua-driver"
  install -m 755 "$cua_source" "$cua_binary"
  install -m 644 "$app_root/src-tauri/notices/cua-driver-LICENSE.txt" "$cua_dir/LICENSE.txt"
fi

config=$(python3 - "$app_root/src-tauri/tauri.preview.conf.json" "$build_dir/web" "$preview_kind" "$product_name" <<'PY'
import json
import pathlib
import sys

preview = pathlib.Path(sys.argv[1])
config = json.loads(preview.read_text())
config["build"]["frontendDist"] = str(pathlib.Path(sys.argv[2]).resolve())
if sys.argv[3] != "dispatch":
    desktop = json.loads(preview.with_name("tauri.conf.json").read_text())
    window = dict(desktop["app"]["windows"][0], label="preview", title=sys.argv[4])
    config["app"]["windows"] = [window]
    capability = config["app"]["security"]["capabilities"][0]
    original = json.loads(preview.with_name("capabilities").joinpath("default.json").read_text())
    capability["permissions"].extend([
        "core:window:allow-start-dragging",
        *[entry for entry in original["permissions"] if
            entry == "opener:default" or (isinstance(entry, dict) and entry["identifier"] in
                {"opener:allow-open-url", "opener:allow-open-path"})],
    ])
    monitor = json.loads(preview.with_name("capabilities").joinpath("window-monitor.json").read_text())
    config["app"]["security"]["capabilities"].append(monitor)
    config["productName"] = sys.argv[4]
    if sys.argv[3] == "cutover":
        config["identifier"] = desktop["identifier"]
        config["version"] = "0.2.0"
print(json.dumps(config))
PY
)
TAURI_CONFIG="$config" build_rust_binary filo-preview "$host_target" \
  --manifest-path "$app_root/src-tauri/Cargo.toml" --features desktop-preview

install -m 644 "$app_root/src-tauri/icons/icon.icns" "$bundle/Contents/Resources/icon.icns"
strip -x "$macos/filo-agent" "$macos/filo-preview"
python3 - "$bundle/Contents/Info.plist" "$config" <<'PY'
from pathlib import Path
import json
import plistlib
import sys

info = Path(sys.argv[1])
config = json.loads(sys.argv[2])
with info.open("wb") as stream:
    plistlib.dump({
        "CFBundleDevelopmentRegion": "zh-Hans",
        "CFBundleDisplayName": config["productName"],
        "CFBundleExecutable": "filo-preview",
        "CFBundleIconFile": "icon.icns",
        "CFBundleIdentifier": config["identifier"],
        "CFBundleInfoDictionaryVersion": "6.0",
        "CFBundleName": config["productName"],
        "CFBundlePackageType": "APPL",
        "CFBundleShortVersionString": config.get("version", "0.1.0"),
        "CFBundleVersion": "2" if config["identifier"] == "com.olav.pidesk" else "1",
        "LSMinimumSystemVersion": "13.0",
        "NSHighResolutionCapable": True,
    }, stream)
PY

if [ "$universal" = true ]; then
  for executable in "$macos/filo-agent" "$macos/filo-core" "$macos/filo-preview" "$cua_binary"; do
    [ -n "$executable" ] || continue
    for cpu in arm64 x86_64; do
      lipo "$executable" -verify_arch "$cpu"
    done
  done
fi
for executable in "$macos/filo-agent" "$macos/filo-core"; do
  codesign --force --sign - "$executable"
done
if [ -n "$cua_binary" ]; then
  codesign --force --sign - "$cua_binary"
fi
codesign --force --sign - "$bundle"
codesign --verify --all-architectures --deep --strict "$bundle"

python3 - "$bundle" "$destination" <<'PY'
import os
import sys

os.rename(sys.argv[1], sys.argv[2])
PY
printf 'Built %s\n' "$destination"
