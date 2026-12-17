# What is ours, and what is not

This rebuild is a clean-room reimplementation from `spec/`: the code in
`rebuild/` is written here, and the behaviour is measured against the shipped
product through two harnesses rather than copied out of it.

That statement is true of the **code**. It was not automatically true of the
**content**, which is why this file exists: two generated files had transcribed
the product's own writing along with its interface. That prose has now been
rewritten (see below), so the tree is consistent again.

## Ours, MIT licensed

| What | Why |
|---|---|
| `rebuild/server/src/**` | written from `spec/`, no import from `vendor/` |
| `rebuild/engine/**` (in progress) | ported maths, written from the specs and proven by differential test |
| `rebuild/install.sh`, `rebuild/install.ps1` | ours, no code taken from `vendor/installer/` |
| the indicator and venue sentences | rewritten for this tree, see below |
| `spec/**`, `harness/**`, `tools/**` | our analysis and our test rig |
| the wire format, the gate chain, the refusal sentences | behaviour, recorded because a rebuild must match it |

Refusal sentences, field names and numeric constants are part of the interface.
Reproducing an interface is what a compatible implementation does; it is not the
same act as copying a work.

## Interface data that came out of the product

Two generated files carry transcribed interface data. They are listed here so the
attribution stays visible even though the writing in them is now ours:

| File | What is transcribed | Status |
|---|---|---|
| `rebuild/server/src/domain/indicators.ts` | 100 indicator definitions: ids, names, categories, parameter names, ranges, defaults, units, ordering | interface, kept verbatim |
| `rebuild/server/src/domain/venues.ts` | the venue registry: seven ids, capability flags, page sizes, nesting and key order | interface, kept verbatim |

Those fields are not authorship. They are the shape a client and the harness
parse, and a rebuild that renamed them would no longer be answering the same
questions. Everything in them that a machine reads is unchanged.

## The prose in those files was rewritten

On **10 December 2026** the writing in both files was replaced with text written
for this rebuild, from the definitions themselves:

- `indicators.ts`: all 100 `edu` blocks (`what`, `settings`, `use`, `caveats`,
  `pairs`). Each was rewritten, not reworded: the descriptions were written from
  what each measure computes and how it is used, without reference to the
  original's sentences.
- `venues.ts`: the seven per-venue `note` sentences, and the three Aster
  credential `where` hints (plus one placeholder), which are instructions to a
  user rather than field names.

What was kept, deliberately, is every field the API returns by key: ids, names,
categories, parameter keys and labels, ranges, defaults, units, thresholds, the
capability flags, the credential slots and their wire names, and the order of
both catalogues. The exported shape of both modules is unchanged, so the payload
of `GET /api/strategy/indicators` and `GET /api/venues` matches the original in
structure while the sentences are ours.

The check used was mechanical as well as editorial: the two files were parsed
before and after the rewrite, the structural fields compared for exact equality
with the prose removed, and the new sentences compared against the old for any
shared seven-word run. There are none.

## Editorial content

Nothing in the tree is transcribed prose at the time of writing. The places where
authored text appears, all of it written here:

- the indicator and venue sentences described above,
- the interface's labels, headings and explanations in
  `rebuild/ui/index.html`, which was written against the API contract,
- the installer's messages,
- the FAQ, which is empty on a fresh install (`spec/support.md` records an empty
  shelf), so there is nothing to rewrite there yet.

If any of those is ever produced by transcribing the original, it belongs in this
file before it is published.

## Not carried over at all

| What | Why |
|---|---|
| the `WHL1` lease, the Ed25519 attestation and every licence route | Currents Desk is free and open source, so there is nothing to license; `rebuild/README.md` records the decision |
| the signed update protocol and the Hub client | it exists to protect a commercial trial; the installer replaces it |
| the trial-gate constant and the release-channel flags | compiled-in enforcement, not configuration |
| the shipped UI assets | ours is written against the API contract |

## This is not legal advice

It is a map of where the risk sits, written by the person who did the work. The
prose rewrite removes the clearest problem, not every question: the interface is
still the original's interface, and this project is still a reimplementation of
somebody else's product. If this is ever published rather than kept for personal
use, have somebody who does this for a living read it.
