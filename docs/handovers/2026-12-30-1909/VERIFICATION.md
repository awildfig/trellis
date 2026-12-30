# Verification

- `bash scripts/verify-local.sh` passed with Go vet, tests and build, 75 server test files and 20 Chromium screens with zero warnings. The route surface matches 133 recorded responses.
- Practice tests cover BloFin Demo position identity, user protection, uncertain order replies and restart. Bybit tests cover split exits, break-even, trailing, ATR, funding evidence and automatic hedging of the verified position. Grid tests cover shifts, partial-fill loss limits and restart. Signal tests cover retries, scoped exits and reversal after confirmed close.
- The screen pass checked desktop and phone widths. The practice gallery was regenerated across 56 images. OCR and tracked text found no retired-name matches.
- This checkpoint updates source and documentation. The v1.3.0 and v1.3.1 prerelease files are the previously verified archives. Native Mac and Windows installers and real exchange Demo checks are pending.
