#!/usr/bin/env bash
# Rebuild the portable TA-Lib assets. Source and SDK must already be unpacked
# and verified against the checksums documented in vendor/ta-lib/README.md.
set -euo pipefail
ta=$(cd "${1:?Path to verified ta-lib-0.8.4}" && pwd)
sdk=$(cd "${2:?Path to verified wasi-sdk-35.0}" && pwd)
here=$(cd "$(dirname "$0")" && pwd)
out=${3:?Temporary output directory for the wasm, catalogue and native generator}
mkdir -p "$out"
includes=(-I"$ta/include" -I"$ta/src/ta_abstract" -I"$ta/src/ta_abstract/frames" -I"$ta/src/ta_common" -I"$ta/src/ta_func")
sources=("$ta"/src/ta_common/*.c "$ta"/src/ta_func/*.c "$ta"/src/ta_abstract/*.c "$ta"/src/ta_abstract/frames/*.c "$ta"/src/ta_abstract/tables/*.c)
flags=(-std=c11 -O2 -DNDEBUG -ffp-contract=off "${includes[@]}")

"$sdk/bin/clang" "${flags[@]}" -mexec-model=reactor -Wl,--strip-all -Wl,--max-memory=67108864 \
  -Wl,--export=TA_Initialize -Wl,--export=malloc -Wl,--export=free \
  -Wl,--export=trellis_ta_series -Wl,--export=trellis_ta_lookback \
  "${sources[@]}" "$here/bridge.c" -o "$out/ta-lib.wasm"
cc "${flags[@]}" "${sources[@]}" "$here/catalogue.c" -lm -o "$out/catalogue-generator"
"$out/catalogue-generator" > "$out/catalogue.json"
# Keep the native generator in temporary build output, outside the runtime.
