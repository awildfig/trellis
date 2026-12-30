# Trellis 1.3.1 archive release

The audit fixes were versioned in [PR #76](https://github.com/awildfig/trellis/pull/76). Build and test source is `652e7749811e8368aab261fbcbfa40d5909f5ccb`. Trellis 1.3.0 remains the current public prerelease. The v1.3.1 draft targets the verified commit.

The five Linux, macOS and Windows archives, two Debian packages, both install scripts, a build receipt and `SHA256SUMS.txt` were verified locally. GitHub returned HTTP 401 on asset upload from the Cloud session. The owner account needs to attach the eleven files to the existing draft. Verify downloaded files against the local asset set before publishing as a prerelease, then verify the public tag and files.

Follow [Next](../../../NEXT.md) and the [release procedure](../../operations/INFRASTRUCTURE.md#releases-without-github-runners). Native Mac disk images, Windows setup and live Demo remain stable release gates.
