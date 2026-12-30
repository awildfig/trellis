# Public Git history cleanup

On 30 December 2026 the owner approved the live rewrite and release migration. The backup was restored and verified before an atomic update of 14 branches and two tags. The rewrite preserved all 103 branch and tag commits and their tip file trees. A fresh GitHub mirror verified no old names reachable through any branch or tag.

The public prereleases keep their original archive bytes and receipts. GitHub now points their tags at the corresponding source trees in cleaned history. Both sets of public downloads were verified again. [Version and source mapping](../../operations/VERSIONING.md)

GitHub controls 78 pre-existing pull-request refs that still reach older history. The first pull-request head contains seven affected entries. GitHub Support is needed to establish whether those refs or cached views can be cleared. See [verification](VERIFICATION.md) and [Next](../../../NEXT.md).
