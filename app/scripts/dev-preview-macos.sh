#!/bin/sh
# Live-reload development run of the new desktop preview (original UI, Rust host, Bun core,
# Rust agent). Vue and CSS changes show in the window as soon as they are saved; changes to
# core/, agent/ or src-tauri/ take effect after restarting this script.
#
#   app/scripts/dev-preview-macos.sh             the preview's own data (quit other previews first)
#   app/scripts/dev-preview-macos.sh --isolated  a fresh temporary data directory
set -eu

if [ "$(uname -s)" != Darwin ]; then
  printf '%s\n' 'This script runs the development preview on a Mac.' >&2
  exit 2
fi
isolated=false
case "${1:-}" in
  '') ;;
  --isolated) isolated=true ;;
  *) printf '%s\n' 'Usage: dev-preview-macos.sh [--isolated]' >&2; exit 2 ;;
esac

app_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
project_root=$(dirname "$app_root")
port=${FILO_DEV_PORT:-1420}
dev_url="http://127.0.0.1:$port"
# Persistent caches, so a restart only rebuilds what changed.
agent_target=${FILO_DEV_AGENT_TARGET_DIR:-"$project_root/agent/target"}
host_target=${FILO_DEV_HOST_TARGET_DIR:-"$app_root/src-tauri/target-dev-preview"}
bin_dir="$host_target/debug"

# Same window and permissions as the packaged preview (build-preview-macos.sh --original-ui),
# except that the page comes from the Vite dev server, which is allowed to call the host.
config=$(python3 - "$app_root/src-tauri/tauri.preview.conf.json" "$dev_url" <<'PY'
import json
import pathlib
import sys

preview = pathlib.Path(sys.argv[1])
dev_url = sys.argv[2]
config = json.loads(preview.read_text())
desktop = json.loads(preview.with_name("tauri.conf.json").read_text())
config["build"]["frontendDist"] = dev_url
config["productName"] = "Filo Dev Preview"
config["app"]["windows"] = [dict(desktop["app"]["windows"][0], label="preview", title="Filo Dev Preview")]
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
for entry in config["app"]["security"]["capabilities"]:
    entry["remote"] = {"urls": [dev_url + "/*"]}
print(json.dumps(config))
PY
)

printf '%s\n' '[1/3] Building the agent, core and host…'
CARGO_TARGET_DIR="$agent_target" cargo build --locked --manifest-path "$project_root/agent/Cargo.toml" -p filo-agent --bin filo-agent
TAURI_CONFIG="$config" CARGO_TARGET_DIR="$host_target" cargo build --locked \
  --manifest-path "$app_root/src-tauri/Cargo.toml" --features desktop-preview --bin filo-preview
# A minimal app bundle, so macOS treats the window as an app; the host looks for its sidecars
# next to its own executable.
bundle="$host_target/Filo Dev Preview.app"
macos="$bundle/Contents/MacOS"
mkdir -p "$macos" "$bundle/Contents/Resources"
install -m 755 "$bin_dir/filo-preview" "$macos/filo-preview"
install -m 755 "$agent_target/debug/filo-agent" "$macos/filo-agent"
bun build "$project_root/core/main.js" --compile --no-compile-autoload-dotenv --outfile "$macos/filo-core"
install -m 644 "$app_root/src-tauri/icons/icon.icns" "$bundle/Contents/Resources/icon.icns"
cat > "$bundle/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleDisplayName</key><string>Filo Dev Preview</string>
  <key>CFBundleName</key><string>Filo Dev Preview</string>
  <key>CFBundleExecutable</key><string>filo-preview</string>
  <key>CFBundleIconFile</key><string>icon.icns</string>
  <key>CFBundleIdentifier</key><string>com.olav.filo.dispatch-preview</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>0.1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>NSHighResolutionCapable</key><true/>
</dict></plist>
PLIST

printf '%s\n' "[2/3] Starting Vite at $dev_url…"
cd "$app_root"
node_modules/.bin/vite --mode core-desktop --host 127.0.0.1 --port "$port" --strictPort &
vite=$!
data=
cleanup() {
  kill "$vite" 2>/dev/null || true
  if [ -n "$data" ]; then rm -rf -- "$data"; fi
}
trap cleanup EXIT INT TERM
until curl -fs -o /dev/null "$dev_url/"; do
  kill -0 "$vite" 2>/dev/null || { printf '%s\n' 'Vite did not start.' >&2; exit 1; }
  sleep 0.2
done

printf '%s\n' '[3/3] Opening the window. Close it or press Ctrl-C here to stop.'
if [ "$isolated" = true ]; then
  data=$(mktemp -d "${TMPDIR:-/tmp}/filo-dev-preview.XXXXXX")
  printf 'Temporary data: %s\n' "$data"
  FILO_PREVIEW_TEST_DATA="$data" "$macos/filo-preview"
else
  "$macos/filo-preview"
fi
