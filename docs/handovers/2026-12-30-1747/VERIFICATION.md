# Verification

- The source scan covered 431 tracked files and OCR of 56 images. No retired names were found. The two published release sets were inspected and all 22 public files matched the original files after retagging.
- The local rehearsal removed 23 matching historical blobs from the writable ref graph. It preserved 103 commits and every branch and tag tip tree. The restored backup and rewritten mirror passed Git integrity checks.
- The rewritten main at f5303dab0ccc980f07c39eb140ad1320480994b0 passed engine vet, tests and build and 73 server test files. The Chromium crawl passed 20 screens. A strict rerun passed with zero warnings.
- A fresh post-push GitHub mirror showed zero matches in branches or tags. The pre-existing 78 GitHub pull-request refs still reach the 23 old blobs.
- [v1.3.1](https://github.com/awildfig/trellis/releases/tag/v1.3.1) points at 79af6a2abd07bbc8e0d98f508141c5a2bdf1d1bb. Its build receipt retains the original source commit. Native installers and live Demo verification remain pending.
