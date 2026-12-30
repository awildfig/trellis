# Verification

- Offline local verification passed engine vet, tests and build, 73 server test files and 20 Chromium screens with zero warnings. The merged build source matched the verified version branch.
- Each platform archive and Debian package matched its embedded version, source commit and architecture. Linux x64 booted offline on Node 22.13.1 and 24.22.3 and refused a second server on the same data folder.
- All 11 draft files and public downloads matched byte for byte. `SHA256SUMS.txt` covers the nine payloads and build receipt. The public tag resolves to `652e7749811e8368aab261fbcbfa40d5909f5ccb`. [Trellis 1.3.1](https://github.com/awildfig/trellis/releases/tag/v1.3.1)
- Native Mac and Windows installer checks and live Demo verification remain pending.
