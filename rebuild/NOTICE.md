# Notices

## Licence

Trellis source, the Currents name, mark and branding are MIT licensed. See
`rebuild/LICENSE` and the root `LICENSE`. There is no fee, paid tier or licence key.

The local TA-Lib WebAssembly module includes BSD-3-Clause TA-Lib and pieces of
the WASI SDK runtime under their upstream terms. See
[`server/vendor/ta-lib/`](server/vendor/ta-lib/) for the licence texts and the
pinned source and compiler.

## Bybit broker ID

Every request Trellis sends to Bybit carries the header
`X-Referer: Jf000991`, which credits that trading volume to the project's Bybit
broker account. It sends no keys, account data or usage data.
