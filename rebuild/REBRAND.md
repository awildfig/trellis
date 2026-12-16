# Rebranding: the Currents Desk surface

The rebrand is deliberately shallow. The original keeps the `LIQHUNTER` prefix
internally even though the product is called WickHunter, so the internal names
are the codename and the visible names are the brand. This rebuild keeps those
internal names where they are part of the contract and uses Currents Desk for the
visible product.

## Where this stands

**Brand decision, 16 December 2026:** the product is **Currents Desk**. The name,
palette, typography and mark come from the Currents Trading Desk Brand and Design
Guide v1.0 dated 11 December 2026. The supplied mark is used as supplied and is
stored at `rebuild/ui/assets/current-mark.svg`. The Currents name, mark and
Currents Desk branding are not covered by MIT; see `rebuild/ui/assets/NOTICE.md`.

The interface and the brand-facing documentation are done in this pass:

- `rebuild/ui/index.html` and `rebuild/ui/login.html` use the guide tokens,
  Fraunces and Bricolage Grotesque, square corners, token-only colour, a single
  focal card pattern and the Currents Desk lock-up and favicon.
- Static UI copy has been reviewed for sentence case, plain wording and the
  guide's punctuation and banned-word rules. Server refusal sentences, recorded
  error messages, protocol keys, engine strings and vendor-facing wording were
  not edited.
- `README.md`, `rebuild/README.md`, `rebuild/server/package.json` and the
  installer and release defaults now use Currents Desk and the `currents-desk`
  slug, unit and task name.
- The code stays MIT licensed. The brand assets are excluded from that licence.

This pass did not change parity, live-trading approval, wire format, gate chain,
refusal sentences, numeric constants or state document keys.

## Final decisions

| Setting | Value | Where it is read |
|---|---|---|
| product name | `Currents Desk` | page titles, lock-up, installer banners, unit and task descriptions, README headings |
| package name | `currents-desk-server` | `rebuild/server/package.json` |
| brand and slug | `currents-desk` | `WH_BRAND` default in `rebuild/install.sh`, `rebuild/install.ps1`, `rebuild/release.sh`, `rebuild/release.ps1` |
| service and task | `currents-desk.service`, logon task `currents-desk` | both installers |
| env prefix | `LIQHUNTER_` | `rebuild/server/src/env.ts`, both installers |
| data file | `./data/liqhunter.json` | the `LIQHUNTER_DATA` default |
| mark | `rebuild/ui/assets/current-mark.svg` | favicon data URI and inline mark in both HTML pages |

`WH_BRAND` and `WH_DISPLAY_NAME` can still override the defaults for a local
install. The default paths are `~/.local/share/currents-desk` on Linux and
`%LOCALAPPDATA%\currents-desk` on Windows.

## Internal strings kept on purpose

These are contract or compatibility names, not visible branding:

- **`LIQHUNTER_` environment names**, including `LIQHUNTER_DATA`, stay for
  compatibility with existing installs and documented configuration. No
  compatibility shim was added in this pass.
- **`./data/liqhunter.json`**, the seeded data filename and the state document
  keys, stay unchanged so saved data and clients keep working. No migration to a
  new filename was added.
- **Wire, lease and integrity strings**, route paths such as `/api/state`, and
  server refusal sentences stay unchanged. They are the recorded interface
  contract and the recorded answers in tests.
- **Engine constants, engine binary names and `WH_*` runtime variables** stay
  unchanged. They are internal compatibility names, not product branding.
- **Historical reference names** in `NOTICE.md`, provenance notes and tests stay
  where they identify the product being reimplemented or the original corpus.
- **Local storage keys and request identifiers** stay unchanged; renaming them
  would break existing saves or wire compatibility.

## Checklist

- [x] **Name and slug.** Currents Desk is the product name, `currents-desk-server`
      is the package name and `currents-desk` is the default slug in all four
      installer and release scripts.
- [x] **Service and task names.** The default systemd unit is
      `currents-desk.service`; the default Windows logon task is `currents-desk`.
      Their descriptions name Currents Desk.
- [x] **Colours.** Both HTML pages use the guide token block: warm paper, white
      working surfaces, dark ink, sky guidance, gold attention, navy gain, rust
      loss, green healthy and red danger. No raw colours remain outside the token
      block and the supplied mark.
- [x] **Typography.** Both pages load Fraunces and Bricolage Grotesque from the
      guide's Google Fonts URL. Fraunces is limited to headings of 18px or more;
      all figures use tabular Bricolage and nothing visible is below 13px.
- [x] **Shape, depth and motion.** Corners are square, borders are 1px, there
      are no gradients, blur filters or soft shadows, and only the focal card has
      the flat offset shadow. Motion uses only transform and opacity and is
      disabled for reduced-motion preferences.
- [x] **Logo and icons.** The supplied Currents mark is the page mark and the
      favicon in `index.html` and `login.html`. The mark and brand licence are
      recorded in `rebuild/ui/assets/NOTICE.md`.
- [x] **Installer and release strings.** Banners, help text, unit and task
      descriptions and release README files use Currents Desk. `LIQHUNTER_DATA`
      and other `LIQHUNTER_` variables remain for compatibility.
- [x] **UI copy.** Static wording in `index.html` and `login.html` was reviewed
      for sentence case, plain wording, no em or en dashes, no middle dot and no
      banned visible words. Server-supplied refusals are left as received.
- [x] **Docs and metadata.** The root README, `rebuild/README.md`,
      `rebuild/REBRAND.md` and `rebuild/server/package.json` name Currents Desk,
      keep the honest limits and point to the non-MIT brand notice.
- [ ] **Env prefix rename.** Deliberately not done in this pass. Renaming every
      `LIQHUNTER_` variable needs a compatibility shim and more tests; it is not
      required for the visible rebrand.
- [ ] **Data file rename and migration.** Deliberately not done in this pass.
      Keep `./data/liqhunter.json` so existing installs do not start empty.
- [ ] **Version string.** `rebuild/server/package.json` stays at `0.1.1` and the
      server's `WH_VERSION` default stays at `0.1.0` in this pass.
- [ ] **Webhook and notification wire shapes.** Left unchanged because they are
      part of the API contract, not visible chrome.

## What the rebrand must not change

The wire format, the gate chain order, the refusal sentences, the numeric
constants and the state document keys. Those are the contract with the harness,
and changing them turns a measured rebuild into a rewrite that only looks right.

The same applies to the structure of the two generated data files: ids, parameter
names, ranges, defaults, units, capability flags and catalogue order stay exactly
as they are. Only the sentences were ours to replace, and they have been.
