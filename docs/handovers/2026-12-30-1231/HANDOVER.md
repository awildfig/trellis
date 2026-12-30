# Trellis responsive page dropdown

The owner found the sideways tab strip difficult to browse. The sticky header now uses a grouped dropdown whenever the full tab row would overflow. It names the current page and highlights the active link inside the menu. Direct tabs appear together where they fit. [Phone screenshot](../../screenshots/page-menu-phone.png)

The commit that added this [manifest](MANIFEST.json) is the source checkpoint. The [verification](VERIFICATION.md) covers the short-phone menu, keyboard focus and resizing between navigation forms. The dropdown and the previous copy passes are Unreleased. The 1.2.1 installer bundle remains tied to `2ef5bb2814170099acbaebbe54801a83e2033dc1`.

Follow [NEXT.md](../../../NEXT.md). Cut and verify a patch before making new installers, then test the native installers and run the isolated Bybit Demo matrix. Release publication requires the owner’s approval.
