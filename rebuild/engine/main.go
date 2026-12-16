// Command wh-core is a clean-room rebuild of the Wick Hunter decision core's
// stdio transport. Transport, gates and the op router live here; each op's
// decision logic lives in its own file (bands.go, trigger.go, liqentry.go,
// hedge.go, lifecycle.go).
//
// Everything in this file is written from spec/bands.md, which is itself
// recovered from the shipped binary (ghidra-out/) and confirmed against it
// frame by frame (probes2.txt, probes3.txt, harness/probe-bands.jsonl). The
// wire behaviour deliberately mirrors the original: same framing, same error
// vocabulary, same completion-order replies.
package main

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	// protocolVersion / algorithmVersion this worker speaks.
	protocolVersion  = 1
	algorithmVersion = 1

	// maxFrameBytes is the largest frame body accepted. The original accepts
	// exactly 16 MiB and treats anything longer as fatal (no reply).
	maxFrameBytes = 0x1000000

	// buildString is this rebuild's own build id, not the vendor's.
	buildString = "bands-rebuild/0.1.0"

	// channelName is echoed in the handshake.
	channelName = "production"
)

// capabilities advertised in the handshake, same list and order as the original.
var capabilities = []string{"hedgeClosedDelta/1", "bandsWindowDelta/1"}

// Handshake is the single frame written before any request is read.
type Handshake struct {
	Kind             string   `json:"kind"`
	ProtocolVersion  int      `json:"protocolVersion"`
	AlgorithmVersion int      `json:"algorithmVersion"`
	Build            string   `json:"build"`
	Channel          string   `json:"channel"`
	SessionNonce     string   `json:"sessionNonce"`
	Capabilities     []string `json:"capabilities"`
}

// ErrorFrame is the refusal shape. RequestID is a pointer because a frame that
// never decoded to an envelope answers "requestId": null.
type ErrorFrame struct {
	Kind      string  `json:"kind"`
	RequestID *string `json:"requestId"`
	Code      string  `json:"code"`
	Message   string  `json:"message"`
}

type worker struct {
	out  *writer
	opts options

	admissionMu sync.Mutex // serializes enqueue and shutdown
	jobs        chan job
	slots       chan struct{} // admitted work, both waiting and running
	stopping    chan struct{}

	winMu   sync.Mutex
	windows map[string]*cachedWindow
	seq     uint64
}

type options struct {
	workers       int
	queue         int
	deadlineMs    int
	shutdownGrace int
	workDelayMs   int
	// requireLicence reproduces the shipped gate: every decision op is refused
	// until a lease and an attestation are installed. It is off by default
	// because this fork ships no keyring, so with the gate on no install can
	// ever succeed and the worker would refuse every decision forever. The
	// reference's own frames are reproduced exactly, which is why the option
	// exists at all: parity can be demonstrated, and a licensed build can turn
	// it on. See spec/protocol.md.
	requireLicence bool
}

type job struct {
	body     []byte
	env      MessageEnvelope
	read     time.Time
	envelope bool // body parsed into env
}

func main() {
	var opts options
	showVersion := flag.Bool("version", false, "print the build, protocol and algorithm versions and exit 0")
	flag.IntVar(&opts.deadlineMs, "deadline-ms", 5000, "a request still queued, unstarted, past this many milliseconds since it was read is refused with deadline_exceeded rather than computed late")
	flag.IntVar(&opts.queue, "queue", 64, "capacity of the bounded in-flight queue; a request arriving when it is full is refused with queue_overflow")
	flag.IntVar(&opts.shutdownGrace, "shutdown-grace-ms", 2000, "on SIGTERM/SIGINT, how long to let in-flight and already-queued work finish before exiting anyway")
	flag.IntVar(&opts.workDelayMs, "work-delay-ms", 0, "TEST-ONLY: an artificial delay applied to every job after it is dequeued, before computation begins")
	flag.IntVar(&opts.workers, "workers", 4, "number of concurrent compute goroutines")
	requireLicence := flag.Bool("require-licence", os.Getenv("WH_REQUIRE_LICENCE") == "1",
		"refuse every decision op until lease.install and attest.install succeed, exactly as the shipped worker does; off by default because this build ships no keyring")
	flag.Parse()
	opts.requireLicence = *requireLicence

	if *showVersion {
		fmt.Printf("wh-core %s protocol=%d algorithm=%d\n", buildString, protocolVersion, algorithmVersion)
		return
	}
	if opts.workers < 1 {
		opts.workers = 1
	}
	if opts.queue < 0 {
		opts.queue = 0
	}

	out := &writer{w: os.Stdout}
	w := &worker{
		out:     out,
		opts:    opts,
		windows: make(map[string]*cachedWindow),
	}
	sigs := make(chan os.Signal, 1)
	signal.Notify(sigs, syscall.SIGINT, syscall.SIGTERM)
	defer signal.Stop(sigs)

	w.out.write(Handshake{
		Kind:             "handshake",
		ProtocolVersion:  protocolVersion,
		AlgorithmVersion: algorithmVersion,
		Build:            buildString,
		Channel:          channelName,
		SessionNonce:     nonce(),
		Capabilities:     capabilities,
	})
	w.serve(os.Stdin, sigs)
}

func (w *worker) serve(r io.Reader, sigs <-chan os.Signal) {
	capacity := w.opts.workers + w.opts.queue
	w.jobs = make(chan job, capacity)
	w.slots = make(chan struct{}, capacity)
	w.stopping = make(chan struct{})

	var workers sync.WaitGroup
	workers.Add(w.opts.workers)
	for range w.opts.workers {
		go func() {
			defer workers.Done()
			for j := range w.jobs {
				w.runJob(j)
				<-w.slots
			}
		}()
	}
	drained := make(chan struct{})
	go func() {
		workers.Wait()
		close(drained)
	}()
	go func() {
		defer w.stopAdmission()
		w.readLoop(r)
	}()

	select {
	case <-drained:
	case <-sigs:
		// Closing the queue lets admitted work drain even if stdin is blocked.
		w.stopAdmission()
		grace := time.NewTimer(time.Duration(w.opts.shutdownGrace) * time.Millisecond)
		defer grace.Stop()
		select {
		case <-drained:
		case <-grace.C:
		}
	}
}

func (w *worker) stopAdmission() {
	w.admissionMu.Lock()
	defer w.admissionMu.Unlock()
	if !w.admissionStopped() {
		close(w.stopping)
		close(w.jobs)
	}
}

func (w *worker) admissionStopped() bool {
	select {
	case <-w.stopping:
		return true
	default:
		return false
	}
}

func nonce() string {
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		for i := range buf {
			buf[i] = byte(i * 7)
		}
	}
	return base64.RawURLEncoding.EncodeToString(buf)
}

// readLoop frames stdin and hands each request to a worker.
func (w *worker) readLoop(r io.Reader) {
	hdr := make([]byte, 4)
	for !w.admissionStopped() {
		if _, err := io.ReadFull(r, hdr); err != nil || w.admissionStopped() {
			return
		}
		n := binary.BigEndian.Uint32(hdr)
		if n > maxFrameBytes {
			// The original closes stdout and exits 0 without a reply.
			os.Exit(0)
		}
		body := make([]byte, n)
		if _, err := io.ReadFull(r, body); err != nil {
			return
		}
		w.dispatch(job{body: body, read: time.Now()})
	}
}

// requestDecodeError uses the older decoder's field names and struct ownership.
func requestDecodeError[T any](err error) string {
	var typeErr *json.UnmarshalTypeError
	if !errors.As(err, &typeErr) {
		return err.Error()
	}
	owner := typeErr.Struct
	field := typeErr.Field
	if owner == "" && strings.EqualFold(field, "$num") {
		// WireNumber decodes the sentinel through its own anonymous struct.
		field = "$num"
	} else if field != "" {
		owner, field = requestFieldPath(reflect.TypeFor[T](), owner, field)
	}
	typ := strings.Replace(typeErr.Type.String(), "main.", "protocol.", 1)
	if owner == "" && field == "" {
		return "json: cannot unmarshal " + typeErr.Value + " into Go value of type " + typ
	}
	return "json: cannot unmarshal " + typeErr.Value + " into Go struct field " +
		owner + "." + field + " of type " + typ
}

// Resolve the path against the request schema. The older decoder includes
// promoted envelope names and omits array indices.
func requestFieldPath(request reflect.Type, owner, field string) (string, string) {
	path := strings.Split(strings.TrimPrefix(field, "Envelope."), ".")
	names := make([]string, 0, len(path))
	declaringStruct := request
	for i, key := range path {
		if request.Kind() == reflect.Slice || request.Kind() == reflect.Array {
			request = request.Elem()
			if _, err := strconv.ParseUint(key, 10, 64); err == nil {
				if i == len(path)-1 {
					return declaringStruct.Name(), strings.Join(names, ".")
				}
				continue
			}
		}
		if request.Kind() == reflect.Pointer {
			request = request.Elem()
		}
		if request.Kind() != reflect.Struct {
			return owner, field
		}
		member, name := requestJSONField(request, key)
		if name == "" {
			return owner, field
		}
		if len(member.Index) > 1 {
			name = request.Field(member.Index[0]).Name + "." + name
		}
		names = append(names, name)
		if i == len(path)-1 {
			return request.Name(), strings.Join(names, ".")
		}
		declaringStruct = request
		request = member.Type
	}
	return owner, field
}

func requestJSONField(request reflect.Type, key string) (reflect.StructField, string) {
	var foldedMember reflect.StructField
	var foldedName string
	for _, member := range reflect.VisibleFields(request) {
		name, _, _ := strings.Cut(member.Tag.Get("json"), ",")
		if !member.IsExported() || name == "" || name == "-" {
			continue
		}
		if name == key {
			return member, name
		}
		if foldedName == "" && strings.EqualFold(name, key) {
			foldedMember, foldedName = member, name
		}
	}
	return foldedMember, foldedName
}

// dispatch applies the cheap envelope checks in the reader and queues the rest.
func (w *worker) dispatch(j job) {
	if w.admissionStopped() {
		return
	}
	var env MessageEnvelope
	if err := json.Unmarshal(j.body, &env); err != nil {
		// Not even an envelope: requestId is unknown, so it is null.
		w.out.errorFrame(nil, "malformed_request", "request is not valid JSON: "+requestDecodeError[MessageEnvelope](err))
		return
	}
	j.env = env
	j.envelope = true

	if env.ExpiresAtMs != nil && !validDeadline(*env.ExpiresAtMs) {
		w.out.errorFrame(&env.RequestID, "malformed_request",
			"expiresAtMs must be a positive safe-integer Unix epoch in milliseconds")
		return
	}
	if w.rejectExpired(env, time.Now()) {
		return
	}

	w.admissionMu.Lock()
	if w.admissionStopped() {
		w.admissionMu.Unlock()
		return
	}

	select {
	case w.slots <- struct{}{}:
		// Each queued job owns a slot, so a newly admitted job always fits.
		w.jobs <- j
		w.admissionMu.Unlock()
	default:
		w.admissionMu.Unlock()
		w.out.errorFrame(&env.RequestID, "queue_overflow",
			fmt.Sprintf("the in-flight queue is full (capacity %d) — refused rather than queued", w.opts.queue))
	}
}

func (w *worker) runJob(j job) {
	started := time.Now()
	if waited := started.Sub(j.read); waited.Milliseconds() > int64(w.opts.deadlineMs) {
		w.out.errorFrame(&j.env.RequestID, "deadline_exceeded",
			fmt.Sprintf("this request sat %s in the queue, past the %s deadline, before it could be processed — refused rather than answered late",
				formatDuration(waited), formatDuration(time.Duration(w.opts.deadlineMs)*time.Millisecond)))
		return
	}
	if w.rejectExpired(j.env, started) {
		return
	}
	if w.opts.workDelayMs > 0 {
		time.Sleep(time.Duration(w.opts.workDelayMs) * time.Millisecond)
	}
	w.handle(j)
}

func (w *worker) rejectExpired(env MessageEnvelope, now time.Time) bool {
	if env.ExpiresAtMs == nil || float64(now.UnixMilli()) <= *env.ExpiresAtMs {
		return false
	}
	w.out.errorFrame(&env.RequestID, "deadline_exceeded",
		fmt.Sprintf("the caller-declared useful deadline (%s) elapsed before this request could be processed",
			formatMs(*env.ExpiresAtMs)))
	return true
}

// handle runs the op gates and the op itself.
func (w *worker) handle(j job) {
	env := j.env
	reqID := &env.RequestID

	// The op set is checked before the version gates (see spec §2).
	switch env.Op {
	case "bands", "trigger", "liqEntry", "hedgeTick", "hedgeTickFinish",
		"lifecycle.tick.decision", "lease.install", "attest.install":
	default:
		w.out.errorFrame(reqID, "unknown_op", fmt.Sprintf(
			"unknown op %q — this worker answers \"bands\", \"trigger\", \"liqEntry\", \"hedgeTick\", "+
				"\"hedgeTickFinish\", \"lifecycle.tick.decision\", \"lease.install\" and \"attest.install\" only",
			env.Op))
		return
	}

	// protocolVersion 2 is not a superset: it is a different body, and only
	// these three ops accept it (spec/protocol.md §3).
	v2op := env.Op == "bands" || env.Op == "hedgeTick" || env.Op == "hedgeTickFinish"
	if env.ProtocolVersion != 1 && !(env.ProtocolVersion == 2 && v2op) {
		w.out.errorFrame(reqID, "unsupported_protocol_version",
			fmt.Sprintf("this worker speaks protocol version %d; the request carries %d",
				protocolVersion, env.ProtocolVersion))
		return
	}
	if env.AlgorithmVersion != algorithmVersion {
		w.out.errorFrame(reqID, "unsupported_algorithm_version",
			fmt.Sprintf("this worker runs algorithm version %d; the request carries %d",
				algorithmVersion, env.AlgorithmVersion))
		return
	}

	// The licence gate sits after both version gates and before the op itself
	// (measured: harness/probe_gate_order.py). Off unless asked for; see options.
	if w.opts.requireLicence {
		if refusal := licence.decisionRefusal(env.Op, reqID); refusal != nil {
			w.out.write(*refusal)
			return
		}
	}

	switch env.Op {
	case "bands":
		w.handleBands(j)
	case "trigger":
		w.handleTrigger(j)
	case "liqEntry":
		w.handleLiqEntry(j)
	case "hedgeTick":
		w.handleHedgeTick(j)
	case "hedgeTickFinish":
		w.handleHedgeTickFinish(j)
	case "lifecycle.tick.decision":
		w.handleLifecycleTick(j)
	case "lease.install":
		w.handleLeaseInstall(j)
	case "attest.install":
		w.handleAttestInstall(j)
	}
}

func validDeadline(v float64) bool {
	if v != v || v <= 0 {
		return false
	}
	if v > 9007199254740991 { // not a safe integer any more
		return false
	}
	if v != float64(int64(v)) {
		return false
	}
	return true
}

// formatMs renders a deadline the way fmt's %d on an integer does.
func formatMs(v float64) string {
	return fmt.Sprintf("%d", int64(v))
}

// formatDuration renders a duration like %v does for the original's message.
func formatDuration(d time.Duration) string {
	return d.String()
}

// writer serialises frame writes; replies therefore land in completion order.
type writer struct {
	mu sync.Mutex
	w  io.Writer
}

func (o *writer) write(v any) {
	o.writeWithFallbackID(nil, v)
}

func (o *writer) writeWithFallbackID(requestID *string, v any) {
	body, err := json.Marshal(v)
	if err != nil {
		body, _ = json.Marshal(makeErrorFrame(requestID, "internal_error", "the reply could not be encoded: "+err.Error()))
	}
	var hdr [4]byte
	binary.BigEndian.PutUint32(hdr[:], uint32(len(body)))
	o.mu.Lock()
	defer o.mu.Unlock()
	_, _ = o.w.Write(hdr[:])
	_, _ = o.w.Write(body)
}

func (o *writer) errorFrame(requestID *string, code, message string) {
	o.write(makeErrorFrame(requestID, code, message))
}

func makeErrorFrame(requestID *string, code, message string) ErrorFrame {
	// An empty requestId is reported as null, not as "". The reference does this
	// for a body with no requestId, a JSON null, and an explicit "" (measured:
	// harness/probe_envelope.py), so the rule lives here rather than at each call
	// site, where one omission would be a silent difference.
	if requestID != nil && *requestID == "" {
		requestID = nil
	}
	return ErrorFrame{Kind: "error", RequestID: requestID, Code: code, Message: message}
}
