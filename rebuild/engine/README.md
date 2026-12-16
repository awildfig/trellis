# wh-core (rebuild): transport + the `bands` op

A standalone Go module (standard library only) that speaks the decision core's
stdio protocol and implements the `bands` op exactly as `spec/bands.md` describes.
It is a clean-room rebuild: everything here comes from the spec, not from the
vendor's source, and `go.mod` has no dependencies.

```sh
# build the target the harness expects
cd rebuild/engine
GOOS=linux GOARCH=amd64 go build -o wh-core .
```

## Flags

The same shape as the shipped binary, because the harness and the refusal
messages depend on it:

| Flag | Default | Effect |
|---|---|---|
| `-workers` | 4 | concurrent compute goroutines; replies are written in completion order, so `-workers 1` is what a positional diff needs |
| `-queue` | 64 | extra waiting slots; `workers + queue` limits all admitted jobs, including running work |
| `-deadline-ms` | 5000 | a request that sat in the queue past this is refused with the queue-wait `deadline_exceeded` |
| `-shutdown-grace-ms` | 2000 | SIGTERM/SIGINT grace before exiting anyway |
| `-work-delay-ms` | 0 | TEST-ONLY delay after the worker-start deadline checks |
| `-version` | | print `wh-core <build> protocol=1 algorithm=1` and exit 0 |

Admitted requests enter a single first-in, first-out queue. Envelope, deadline
validation, already elapsed caller deadlines and queue overflow can produce
immediate replies ahead of queued work. At worker start the queue budget is
checked before the caller deadline. EOF drains admitted jobs. A shutdown signal
closes admission and gives those jobs up to the configured grace period, even
when stdin stays open.

Run the synthetic scheduler checks from the repository root with
`python harness/worker_scheduling.py path/to/rebuilt-engine scheduling.json`.
On Windows the signal checks send Ctrl+Break to the worker's process group.

## What is and is not implemented

* framing: 4-byte big-endian length, 16 MiB cap (an oversize header closes stdout
  and exits 0, like the original), one handshake frame on start;
* the envelope gates in the order the original applies them: JSON → `expiresAtMs`
  validity → caller deadline → unknown op → protocol version → algorithm version →
  body decode → compute (§2 of the spec);
* `bands`, including the version-2 window delta and the delta cache;
* the six other ops the original serves are refused with `code: "unsupported_op"`
  and a sentence naming the op — the `unknown_op` sentence is reserved for ops the
  original does not know either, so it is not misused here;
* no lease or attestation gate. The rebuild has no licence server (see
  `spec/licence.md`); the analysis copy of the original has those gates
  neutralised, so no differential fixture can tell the difference.

## Verifying against the original

```sh
python3 harness/engine_diff.py compare \
    --ref ~/wh/bin/wh-core-nogates --cand rebuild/engine/wh-core
```

57 fixtures / 62 replies, all identical at the time of writing.
