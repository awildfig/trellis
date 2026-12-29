# Contributing

Thank you for helping. Trellis is free and open source, and every
feature is for everyone: there is no paid tier and no licence check, and changes
that add one will not be accepted.

## Set up

You need Node 22.13 or newer and Go 1.24 or newer. There is nothing to
`npm install`: the server runs TypeScript directly with Node's built-in type
stripping and uses only Node's standard library; the engine uses only Go's.

```sh
git clone https://github.com/awildfig/trellis.git
cd trellis/rebuild
(cd engine && go build -o trellis-engine .)
node --experimental-strip-types server/src/server.ts     # then open http://127.0.0.1:8790
```

## Run the tests

```sh
node rebuild/server/test/run.mjs          # every server test, one process each
(cd rebuild/engine && go vet ./... && go test ./...)
node rebuild/ui/test/smoke.cjs            # opens every screen in Chromium (needs Playwright)
bash rebuild/release.sh --host            # builds the release archive for this computer
```

`bash scripts/verify-local.sh` runs the first three in one go (add `--release`
to build every archive too), and that is what a pull request needs to pass: the
project has no GitHub-hosted runners, so say in the pull request which of these
you ran, and on which system.

## Adding an exchange

Each exchange is an adapter under `rebuild/server/src` with its own tests. An
exchange is listed as "Preview" once it passes the shared conformance suite
(placing, reading back and cancelling orders, positions, leverage and margin
mode, stop-loss and take-profit, and its error answers), and loses that label
only after a check with a key on the real exchange
(`rebuild/server/src/domain/readiness.ts`). Test against the
exchange's own demo or testnet, never with real funds.

## Writing for the desk

Everything a person reads (screens, errors, installer messages, docs) follows
the Trellis voice:

- Plain words and full sentences. Say what happened and what to do next.
- Be honest about state: if something is not wired, say so; never show a number
  that was not measured.
- Use the names on screen (Dashboard, My bots, Terminal, Accounts), not code
  names.
- Colours, type and motion come from the Currents design system already in
  `rebuild/ui/index.html`; reuse its variables rather than adding new values.
  Keep screens dense, with no dead space.

## Pull requests

- One change per pull request, with a sentence on why.
- Add or update a test for any behaviour you change.
- Add a line under "Unreleased" in `CHANGELOG.md` for anything a user would
  notice. Leave the version number alone: it changes when a build is made for
  people ([how versions work](docs/operations/VERSIONING.md)).
- Security problems go through `SECURITY.md`, not a public issue or pull request.

By contributing you agree your contribution is released under the MIT licence
in `LICENSE`.
