# Rebranding: the complete surface

The rebrand is deliberately shallow. The original keeps the `LIQHUNTER` prefix
internally even though the product is called WickHunter, so the internal names
are the codename and the visible names are the brand. A rebuild gets to pick both
once and then stop thinking about it.

## Where this stands

The licence-critical part is finished. The prose that came out of the shipped
product has been rewritten in this tree's own words: the 100 indicator
explanations in `rebuild/server/src/domain/indicators.ts` and the venue notes and
credential help in `rebuild/server/src/domain/venues.ts`. Every structural field
in those files (identifiers, parameters, ranges, defaults, capability flags,
catalogue order) is untouched, because those are the interface. `rebuild/NOTICE.md`
records the split and the date.

**Step 10 of the original checklist, the legal one, is done** (10 December 2026):
the prose is rewritten, `rebuild/LICENSE` is MIT for this code, and
`rebuild/NOTICE.md` states what is not ours and what was replaced.

What is left is naming and appearance, and none of it blocks anything: the
product runs, answers and tests correctly while still carrying working-title
strings. Nothing below has to be decided before the code is read or run.

## The decisions that come first

Pick the name, the slug, and the data directory. Everything else follows.

| Setting | Placeholder in the tree | Where it is read |
|---|---|---|
| product name | `wickhunter` | service name, installer banner, page title |
| env prefix | `LIQHUNTER_` | `rebuild/server/src/env.ts`, both installers |
| data directory | `data/` | the `LIQHUNTER_DATA` default |

The env prefix is the one genuinely awkward choice. Renaming it changes every
documented variable (`LIQHUNTER_DATA`, `_PUBLIC_ORIGIN`, `_LOGIN_PASSWORD`,
`_LOGIN_PASSWORD_HASH`, `_LOGIN_USERNAME`, `_TLS_CERT`, `_TLS_KEY`,
`_ALLOW_INSECURE_HTTP`, `_GRID_CREATE_TEST`, `_HUB_URL`, `_HUB_ORIGIN`,
`_HUB_KEY`). Keep it and nobody can tell the rebuild from a leaked build; change
it and every guide the original published stops applying. The middle way, and the
recommendation: change it, and keep a small compatibility shim that reads the old
names when the new ones are absent, for one release.

## Remaining, as a checklist

- [ ] **Name and slug.** Set the package name (`rebuild/server/package.json`) and
      the `WH_BRAND` default in `rebuild/install.sh` and `rebuild/install.ps1`.
      Then check the result:
      `git grep -n -i -e liqhunter -e wickhunter -e "wick hunter" -- rebuild/`
- [ ] **Env prefix.** Rename in `rebuild/server/src/env.ts`, add the compatibility
      shim if the old names should keep working for a release, and update the
      `Environment=` lines in the installer unit alongside it.
- [ ] **Data file and directory.** `./data/liqhunter.json` becomes
      `<slug>/state.json`. First boot must migrate an existing file rather than
      start empty, or an upgrade silently loses settings.
- [ ] **Service and task names.** The installer writes `<brand>.service` on Linux
      and a logon task of the same name on Windows; check the `Description=`
      line and the task description too.
- [ ] **Colours.** `rebuild/ui/index.html` already holds a dark palette as custom
      properties in one `:root` block (`--ground`, `--raised`, `--ink`, `--accent`,
      `--long`, `--short`, `--warn`). Keep the structure and replace the values, or
      keep the values and treat the palette as decided.
- [ ] **Logo and icons.** None exist: the page declares an empty data-URI favicon
      and the header is a wordmark. Needed when the name is fixed: one mark, a
      favicon, and the manifest sizes the UI will ask for.
- [ ] **Installer strings.** Banner, health-check messages and failure sentences
      in `install.sh` and `install.ps1` are neutral already but say
      `wickhunter`; they follow the name.
- [ ] **Version string.** `WH_VERSION` currently defaults to `0.1.0` in
      `rebuild/server/src/env.ts`. Decide the first public version and whether it
      should echo the original's numbering at all; the harness compares shape,
      not value, so any string works.
- [ ] **Repository URLs.** None are written into the tree yet. Add the real ones
      to `package.json`, `README.md` and any documentation that links to the
      source, and check that no guide still points at the original's pages.
- [ ] **Webhook and notification prefixes.** `/api/webhook-recorder/` keeps its
      shape. The user-visible notification titles (`BOT ·`, `DEAL EDIT ·`,
      `MANUAL CLOSE ·`) are renamed once, deliberately, when the interface copy is
      finalised.
- [ ] **UI copy.** The screens exist and their copy is ours, written against the
      API contract. Three places carry the name literally: the `<title>`, the
      header wordmark and the document title suffix in `rebuild/ui/index.html`.

## Files that carry the brand

```
rebuild/server/src/env.ts                env prefix, data file default, version default
rebuild/install.sh                       brand default, unit name, banner text
rebuild/install.ps1                      brand default, task name, banner text
rebuild/server/package.json              name and description
rebuild/server/src/domain/venues.ts      venue labels and notes
rebuild/server/src/domain/indicators.ts  indicator prose
rebuild/ui/index.html                    page title, header wordmark, palette
rebuild/README.md                        the product description
```

## What the rebrand must not change

The wire format, the gate chain order, the refusal sentences, the numeric
constants and the state document keys. Those are the contract with the harness,
and changing them turns a measured rebuild into a rewrite that only looks right.

The same applies to the structure of the two generated data files: ids, parameter
names, ranges, defaults, units, capability flags and catalogue order stay exactly
as they are. Only the sentences were ours to replace, and they have been.
