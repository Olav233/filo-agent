#!/bin/sh
set -eu

if [ "$#" -ne 2 ]; then
  printf '%s\n' "Usage: sh build.sh /path/to/wasi-sdk-34 /path/to/quickjs-2026-06-04" >&2
  exit 2
fi
guest_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
sdk=$(CDPATH= cd -- "$1" && pwd)
quickjs=$(CDPATH= cd -- "$2" && pwd)
build_dir=$(mktemp -d)
trap 'rm -rf -- "$build_dir"' EXIT

python3 - "$guest_dir/driver.js" "$build_dir/driver.inc" <<'PY'
from pathlib import Path
import json
import sys

lines = Path(sys.argv[1]).read_text(encoding="ascii").splitlines(keepends=True)
parts = "\n".join(json.dumps(line) for line in lines)
Path(sys.argv[2]).write_text("static const char ptc_driver[] =\n" + parts + ";\n", encoding="ascii")
PY

# dtoa does not use setjmp. wasi-libc gates even the header behind Wasm exception handling.
sed '/^#include <setjmp.h>$/d' "$quickjs/dtoa.c" > "$build_dir/dtoa.c"

"$sdk/bin/clang" --target=wasm32-wasip1 -mexec-model=reactor -mno-simd128 -mno-bulk-memory-opt \
  -O2 -DNDEBUG -D_GNU_SOURCE -DCONFIG_VERSION='"2026-06-04"' \
  -ffunction-sections -fdata-sections -Wl,--no-entry -Wl,--strip-all -Wl,--gc-sections \
  -Wl,--export=ptc_input -Wl,--export=ptc_output -Wl,--export=ptc_step \
  -Wl,-z,stack-size=524288 -Wl,--max-memory=16777216 \
  -include malloc.h -I"$quickjs" -I"$build_dir" "$guest_dir/guest.c" \
  "$quickjs/quickjs.c" "$quickjs/libregexp.c" "$quickjs/libunicode.c" "$build_dir/dtoa.c" "$quickjs/cutils.c" \
  -o "$build_dir/quickjs.wasm"
cp "$build_dir/quickjs.wasm" "$guest_dir/quickjs.wasm"
