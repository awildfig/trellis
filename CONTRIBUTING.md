# Contributing

Thank you for helping. Currents Desk is free and open source, and every
feature is for everyone: there is no paid tier and no licence check, and changes
that add one will not be accepted.

## Set up

You need Node 22.13 or newer and Go 1.24 or newer. There is nothing to
`npm install`: the server runs TypeScript directly with Node's built-in type
stripping and uses only Node's standard library; the engine uses only Go's.

```sh
git clone https://github.com/awildfig/trellis.git
cd trellis/rebuild
(cd engine && go build -o currents-engine .)
node --experimental-strip-types server/src/server.ts     # then open http://127.0.0.1:8790
```

## Run the tests

```sh
node rebuild/server/test/run.mjs          # every server test, one process each
(cd rebuild/engine && go vet ./... && go test ./...)
node rebuild/ui/test/smoke.cjs            # opens every screen in Chromium (needs Playwright)
bash rebuild/release.sh --host            # builds the release archive for this computer
```

CI runs all of these on Linux, macOS and Windows for every pull request, and
installs the built archives on all three systems. A pull request needs them
green.

## Adding an exchange

Each exchange is an adapter under `rebuild/server/src` with its own tests. An
exchange is switched on for everyone only when it passes the shared conformance
suite: placing, reading back and cancelling orders, positions, leverage and
margin mode, stop-loss and take-profit, and its error answers. Until then it
stays hidden behind its feature flag (`GET /api/features`). Test against the
exchange's own demo or testnet, never with real funds.

## Writing for the desk

Everything a person reads (screens, errors, installer messages, docs) follows
the Currents Desk voice:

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
  notice.
- Security problems go through `SECURITY.md`, not a public issue or pull request.

By contributing you agree your contribution is released under the MIT licence
in `LICENSE`.
