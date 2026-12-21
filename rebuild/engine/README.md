# trellis-engine: the Trellis decision core

A standalone Go module (standard library only) that speaks the decision core's
stdio frame protocol and answers the ops the control plane asks. `go.mod` has
no dependencies.

```sh
cd rebuild/engine
CGO_ENABLED=0 go build -o trellis-engine .   # on Windows: -o trellis-engine.exe
```

## Flags

The control plane passes these through `TRELLIS_ENGINE_ARGS`:

| Flag | Default | Effect |
|---|---|---|
| `-workers` | 4 | concurrent compute goroutines; replies are written in completion order, so `-workers 1` is what a positional diff needs |
| `-queue` | 64 | extra waiting slots; `workers + queue` limits all admitted jobs, including running work |
| `-deadline-ms` | 5000 | a request that sat in the queue past this is refused with the queue-wait `deadline_exceeded` |
| `-shutdown-grace-ms` | 2000 | SIGTERM/SIGINT grace before exiting anyway |
| `-work-delay-ms` | 0 | TEST-ONLY delay after the worker-start deadline checks |
| `-version` | | print `trellis-engine <build> protocol=1 algorithm=1` and exit 0 |

Admitted requests enter a single first-in, first-out queue. Envelope, deadline
validation, already elapsed caller deadlines and queue overflow can produce
immediate replies ahead of queued work. At worker start the queue budget is
checked before the caller deadline. EOF drains admitted jobs. A shutdown signal
closes admission and gives those jobs up to the configured grace period, even
when stdin stays open.

Run the tests with `go test ./...` from this directory.

## What is and is not implemented

* framing: 4-byte big-endian length, 16 MiB cap (an oversize header closes stdout
  and exits 0), one handshake frame on start;
* the envelope gates, in this order: JSON → `expiresAtMs` validity → caller
  deadline → unknown op → protocol version → algorithm version → body decode →
  compute;
* `bands`, including the version-2 window delta and the delta cache;
* `trigger`, `liqEntry`, `hedgeTick`, `hedgeTickFinish` and
  `lifecycle.tick.decision`;
* any other op is refused with `code: "unknown_op"` and a sentence naming it;
* no lease or attestation gate, and no licence ops at all. Trellis is
  free and open source; `lease.install` and `attest.install` answer
  `unknown_op`.

