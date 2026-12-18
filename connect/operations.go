package connect

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"regexp"
	"slices"
	"strconv"
)

// Typed write operations extend a source beyond the single-field Action.
// An operation is declared in the Descriptor, reviewed by name and version,
// and runs only when an app binding with write permission enables it. There
// is no arbitrary HTTP or tool dispatch: the provider callback for each
// reviewed operation is supplied by the host at enable time.

// Operation scopes: an "item" operation targets one record and may carry a
// revision. A "collection" operation (for example create) has no subject.
const (
	ScopeItem       = "item"
	ScopeCollection = "collection"
)

// Operation declares one typed write.
type Operation struct {
	ID      string `json:"id"`
	Version int    `json:"version"`
	// Scope is ScopeItem (default) or ScopeCollection.
	Scope string `json:"scope,omitempty"`
	// Input lists the typed payload fields. The payload is validated here,
	// before the provider callback runs. Unknown fields are refused.
	Input []Column `json:"input,omitempty"`
	// Result lists the columns returned to callers. Empty means the source's
	// own columns. The provider response is projected onto these columns.
	Result []Column `json:"result,omitempty"`
	// Revision names a Result column holding the record revision. When set,
	// every call must carry the revision it was based on.
	Revision string `json:"revision,omitempty"`
	// Idempotent states that the provider deduplicates on IdempotencyKey. Only
	// then may the caller repeat a call whose outcome is unknown.
	Idempotent bool `json:"idempotent,omitempty"`
	// Sensitive names Input fields that are never retained by the SDK
	// beyond the provider call (not in the ledger, errors or diagnostics).
	Sensitive   []string     `json:"sensitive,omitempty"`
	Invalidates Invalidation `json:"invalidates"`
}

// Invalidation names the cached views a write affects. With nothing selected
// the whole source is retired, which is always safe.
type Invalidation struct {
	Detail  bool     `json:"detail,omitempty"` // the subject's detail lookup
	List    bool     `json:"list,omitempty"`   // every list/page query of the source
	Related []string `json:"related,omitempty"`
}

func (o Operation) scope() string {
	if o.Scope == "" {
		return ScopeItem
	}
	return o.Scope
}

func (o Operation) resultColumns(d Descriptor) []Column {
	if len(o.Result) > 0 {
		return o.Result
	}
	return d.Columns
}

func (o Operation) clone() Operation {
	o.Input = slices.Clone(o.Input)
	o.Result = slices.Clone(o.Result)
	o.Sensitive = slices.Clone(o.Sensitive)
	o.Invalidates.Related = slices.Clone(o.Invalidates.Related)
	return o
}

var (
	// ErrWriteDisabled means no write-capable binding enabled the operation.
	ErrWriteDisabled = errors.New("write operation not enabled")
	// ErrConflict means the provider reports the supplied revision is stale.
	ErrConflict = errors.New("stale revision")
	// ErrRejected means the provider definitively refused the change; nothing was applied.
	ErrRejected = errors.New("provider rejected the operation")
	// ErrUnknownOutcome means the change may or may not have been applied.
	ErrUnknownOutcome = errors.New("operation outcome unknown")
	// ErrInFlight means the same idempotency key is still running here.
	ErrInFlight = errors.New("operation already in progress")
)

// ConflictError is the typed stale-revision error. Providers return it (or
// anything matching ErrConflict) from an OperationFunc.
type ConflictError struct{ Current string }

func (e *ConflictError) Error() string   { return ErrConflict.Error() }
func (e *ConflictError) Is(t error) bool { return t == ErrConflict }

// OutcomeError reports that a write may have been applied. The SDK never
// retries it. Reconcile by reading the subject; repeat the call with the same
// key only when Idempotent is true.
type OutcomeError struct {
	Operation     string
	Key           string
	Idempotent    bool
	cause         error
	refusedReplay bool
}

// Error deliberately omits the cause: provider text may carry secrets.
func (e *OutcomeError) Error() string {
	if e.refusedReplay {
		return fmt.Sprintf("%s: %s outcome of key %q is unknown and the provider does not deduplicate; reconcile before retrying", ErrUnknownOutcome, e.Operation, e.Key)
	}
	return fmt.Sprintf("%s: %s with key %q (idempotent provider: %t)", ErrUnknownOutcome, e.Operation, e.Key, e.Idempotent)
}
func (e *OutcomeError) Is(t error) bool { return t == ErrUnknownOutcome }
func (e *OutcomeError) Unwrap() error   { return e.cause }

// WriteRequest is what a provider callback receives. Input is validated and
// holds declared fields only.
type WriteRequest struct {
	Operation        string
	Version          int
	Subject          string
	ExpectedRevision string
	IdempotencyKey   string
	Input            json.RawMessage
}

// OperationFunc performs one reviewed operation and returns the provider's
// resulting row. Return ErrConflict/*ConflictError for a stale revision,
// ErrDenied for an authorization refusal and ErrRejected (or ErrInvalid) when
// nothing was applied. Any other error, including ErrUnavailable, a timeout
// or a cancellation, is treated as an unknown outcome.
type OperationFunc func(context.Context, WriteRequest) (json.RawMessage, error)

// ClientWrite adapts a typed SDK call to an OperationFunc. The payload is
// decoded strictly into In and the result encoded from Out.
func ClientWrite[In, Out any](fn func(context.Context, WriteRequest, In) (Out, error)) OperationFunc {
	return func(ctx context.Context, r WriteRequest) (json.RawMessage, error) {
		var in In
		dec := json.NewDecoder(bytes.NewReader(r.Input))
		dec.DisallowUnknownFields()
		if len(r.Input) > 0 && dec.Decode(&in) != nil {
			return nil, ErrInvalid
		}
		out, err := fn(ctx, r, in)
		if err != nil {
			return nil, err
		}
		return json.Marshal(out)
	}
}

// AppBinding identifies the trusted app profile asking for writes. Write must
// be explicitly true; a read-only binding can never enable an operation.
type AppBinding struct {
	App   string
	Write bool
}

// ReviewedPlan selects, per source, the reviewed operations and the exact
// version of each that was reviewed.
type ReviewedPlan struct {
	Source     string
	Operations map[string]int
}

type enabledOp struct {
	op Operation
	fn OperationFunc
}

const (
	ledgerInflight = iota
	ledgerDone
	ledgerUnknown
	ledgerLimit = 1024
)

type ledgerEntry struct {
	mac   []byte
	state int
	row   json.RawMessage
	rev   string
}

type writeState struct {
	declared []Operation
	enabled  map[string]enabledOp
	ledger   map[string]*ledgerEntry
	order    []string
	macKey   []byte
}

func (s *Source) enabledOperations() []Operation {
	s.mu.Lock()
	defer s.mu.Unlock()
	var ops []Operation
	for _, id := range slices.Sorted(maps.Keys(s.writes.enabled)) {
		ops = append(ops, s.writes.enabled[id].op.clone())
	}
	return ops
}

// EnableOperations opts the source in to the reviewed operations of plan. It
// requires a write-capable app binding, a plan for this source whose versions
// match the declared operations, and exactly one callback per planned
// operation. It replaces any earlier selection. On error nothing changes.
func (s *Source) EnableOperations(app AppBinding, plan ReviewedPlan, impls map[string]OperationFunc) error {
	if app.App == "" || !app.Write {
		return fmt.Errorf("%w: binding is not write-capable", ErrWriteDisabled)
	}
	if plan.Source != s.desc.ID || len(plan.Operations) == 0 {
		return fmt.Errorf("%w: plan does not select operations of %s", ErrInvalid, s.desc.ID)
	}
	d := s.desc
	d.Operations = s.writes.declared
	if err := d.Validate(); err != nil {
		return err
	}
	next := map[string]enabledOp{}
	for id, version := range plan.Operations {
		i := slices.IndexFunc(s.writes.declared, func(o Operation) bool { return o.ID == id })
		if i < 0 || s.writes.declared[i].Version != version {
			return fmt.Errorf("%w: operation %q at version %d was not declared", ErrInvalid, id, version)
		}
		if impls[id] == nil {
			return fmt.Errorf("%w: no implementation for %q", ErrInvalid, id)
		}
		next[id] = enabledOp{s.writes.declared[i].clone(), impls[id]}
	}
	for id := range impls {
		if _, ok := next[id]; !ok {
			return fmt.Errorf("%w: implementation %q is not in the reviewed plan", ErrInvalid, id)
		}
	}
	s.mu.Lock()
	s.writes.enabled = next
	s.mu.Unlock()
	// Write capability changes what cached results mean to callers.
	s.Invalidate()
	return nil
}

// DisableOperations removes every enabled operation.
func (s *Source) DisableOperations() {
	s.mu.Lock()
	s.writes.enabled = nil
	s.mu.Unlock()
}

var safeKey = regexp.MustCompile(`^[A-Za-z0-9._:-]{8,128}$`)
var safeRevision = regexp.MustCompile(`^[A-Za-z0-9._:+/=-]{1,128}$`)

func (d Descriptor) validateOperations(actions map[string]bool) error {
	seen := map[string]bool{}
	for _, o := range d.Operations {
		bad := func(why string) error {
			return fmt.Errorf("%w: operation %q on %s: %s", ErrSchema, o.ID, d.ID, why)
		}
		if !safeName.MatchString(o.ID) || seen[o.ID] || actions[o.ID] {
			return bad("invalid, duplicate or clashes with an action")
		}
		seen[o.ID] = true
		if o.Version < 1 {
			return bad("version must be at least 1")
		}
		if o.Scope != "" && o.Scope != ScopeItem && o.Scope != ScopeCollection {
			return bad("unknown scope")
		}
		input := map[string]bool{}
		for _, c := range o.Input {
			if !safeName.MatchString(c.Name) || c.Type == "" || input[c.Name] {
				return bad("invalid or duplicate input field")
			}
			input[c.Name] = true
		}
		results := map[string]bool{}
		for _, c := range o.resultColumns(d) {
			if !safeName.MatchString(c.Name) || c.Type == "" || results[c.Name] {
				return bad("invalid or duplicate result column")
			}
			results[c.Name] = true
		}
		if len(results) == 0 {
			return bad("no result columns")
		}
		for _, f := range o.Sensitive {
			if !input[f] {
				return bad("sensitive field is not an input field")
			}
		}
		if o.Revision != "" {
			if !results[o.Revision] || o.scope() != ScopeItem {
				return bad("revision must be a result column of an item operation")
			}
			for _, c := range o.resultColumns(d) {
				if c.Name == o.Revision && (c.Nullable || c.Optional) {
					return bad("revision column must be present")
				}
			}
		}
		for _, rel := range o.Invalidates.Related {
			if rel == "" || rel == d.ID {
				return bad("invalid related source")
			}
		}
	}
	return nil
}

type opChange struct {
	text     string
	breaking bool
}

func columnsByName(cols []Column) map[string]Column {
	m := make(map[string]Column, len(cols))
	for _, c := range cols {
		m[c.Name] = c
	}
	return m
}

// diffOperations compares the operations that consumers may rely on.
func diffOperations(before, now Descriptor) []opChange {
	var out []opChange
	add := func(text string, breaking bool) { out = append(out, opChange{text, breaking}) }
	after := map[string]Operation{}
	for _, o := range now.Operations {
		after[o.ID] = o
	}
	for _, b := range before.Operations {
		n, ok := after[b.ID]
		delete(after, b.ID)
		if !ok {
			add("operation removed: "+b.ID, true)
			continue
		}
		if b.Version != n.Version {
			add(fmt.Sprintf("operation version changed: %s from %d to %d", b.ID, b.Version, n.Version), true)
		}
		if b.scope() != n.scope() {
			add("operation scope changed: "+b.ID, true)
		}
		if b.Revision != n.Revision {
			add("operation revision field changed: "+b.ID, true)
		}
		if b.Idempotent && !n.Idempotent {
			add("operation no longer idempotent: "+b.ID, true)
		} else if b.Idempotent != n.Idempotent {
			add("operation became idempotent: "+b.ID, false)
		}
		// Callers send input fields: a field the server dropped or newly requires breaks them.
		in := columnsByName(n.Input)
		for _, c := range b.Input {
			v, ok := in[c.Name]
			delete(in, c.Name)
			switch {
			case !ok:
				add(fmt.Sprintf("operation input removed: %s.%s", b.ID, c.Name), true)
			case v.Type != c.Type:
				add(fmt.Sprintf("operation input type changed: %s.%s", b.ID, c.Name), true)
			case c.Nullable && !v.Nullable, c.Optional && !v.Optional:
				add(fmt.Sprintf("operation input tightened: %s.%s", b.ID, c.Name), true)
			}
		}
		for _, name := range slices.Sorted(maps.Keys(in)) {
			add(fmt.Sprintf("operation input added: %s.%s", b.ID, name), !in[name].Optional)
		}
		// Callers read result columns: removal, retyping and new nullability break them.
		res := columnsByName(n.resultColumns(now))
		for _, c := range b.resultColumns(before) {
			v, ok := res[c.Name]
			delete(res, c.Name)
			switch {
			case !ok:
				add(fmt.Sprintf("operation result removed: %s.%s", b.ID, c.Name), true)
			case v.Type != c.Type:
				add(fmt.Sprintf("operation result type changed: %s.%s", b.ID, c.Name), true)
			case !c.Nullable && v.Nullable, !c.Optional && v.Optional:
				add(fmt.Sprintf("operation result loosened: %s.%s", b.ID, c.Name), true)
			}
		}
		for _, name := range slices.Sorted(maps.Keys(res)) {
			add(fmt.Sprintf("operation result added: %s.%s", b.ID, name), false)
		}
		for _, f := range b.Sensitive {
			if !slices.Contains(n.Sensitive, f) {
				add(fmt.Sprintf("operation redaction removed: %s.%s", b.ID, f), true)
			}
		}
		// Narrowing invalidation can leave a consumer's cache stale.
		bi, ni := b.Invalidates, n.Invalidates
		if bi.Detail && !ni.Detail || bi.List && !ni.List ||
			slices.ContainsFunc(bi.Related, func(r string) bool { return !slices.Contains(ni.Related, r) }) {
			add("operation invalidation narrowed: "+b.ID, true)
		} else if !slices.Equal(bi.Related, ni.Related) || bi.Detail != ni.Detail || bi.List != ni.List {
			add("operation invalidation widened: "+b.ID, false)
		}
	}
	for _, id := range slices.Sorted(maps.Keys(after)) {
		add("operation added: "+id, false)
	}
	return out
}

// Outcome is the result of a completed write.
type Outcome struct {
	Row      json.RawMessage `json:"row"`
	Revision string          `json:"revision,omitempty"`
	// Replayed is true when the answer came from this process's record of the
	// same key and no provider call was made.
	Replayed bool `json:"replayed,omitempty"`
}

// Command is one request to run a reviewed operation.
type Command struct {
	Operation        string
	Subject          string
	ExpectedRevision string
	// IdempotencyKey identifies this intent, 8–128 characters of [A-Za-z0-9._:-].
	// Reuse it only to repeat the same call; a different payload is refused.
	IdempotencyKey string
	Input          json.RawMessage
}

func controlFree(s string) bool {
	for _, r := range s {
		if r < 0x20 || r == 0x7f {
			return false
		}
	}
	return true
}

func invalid(why string) error { return fmt.Errorf("%w: %s", ErrInvalid, why) }

// validateInput applies the declared payload shape. Messages name fields but
// never echo values.
func validateInput(o Operation, raw json.RawMessage) (json.RawMessage, error) {
	if len(raw) > 64<<10 {
		return nil, invalid("payload too large")
	}
	if len(bytes.TrimSpace(raw)) == 0 || string(bytes.TrimSpace(raw)) == "null" {
		raw = json.RawMessage("{}")
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal(raw, &fields) != nil || fields == nil {
		return nil, invalid("payload must be an object")
	}
	known := columnsByName(o.Input)
	for name := range fields {
		if _, ok := known[name]; !ok {
			return nil, invalid("unknown payload field " + strconv.Quote(name))
		}
	}
	if len(o.Input) == 0 {
		return json.RawMessage("{}"), nil
	}
	out, err := Descriptor{Columns: o.Input}.project(raw)
	if err != nil {
		return nil, invalid("payload does not match the operation")
	}
	return out, nil
}

func canonical(raw json.RawMessage) []byte {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var v any
	if dec.Decode(&v) != nil {
		return raw
	}
	b, _ := json.Marshal(v)
	return b
}

func (s *Source) fingerprint(parts ...[]byte) []byte {
	m := hmac.New(sha256.New, s.writes.macKey)
	for _, p := range parts {
		binary.Write(m, binary.BigEndian, uint32(len(p)))
		m.Write(p)
	}
	return m.Sum(nil)
}

// Execute runs an enabled operation. It validates the payload and revision
// before any provider call, classifies the provider's answer, retires the
// cached views the operation declares and never retries on its own.
func (s *Source) Execute(ctx context.Context, c Command) (Outcome, error) {
	out, _, err := s.execute(ctx, c)
	return out, err
}

func (s *Source) execute(ctx context.Context, c Command) (Outcome, *Operation, error) {
	if err := ctx.Err(); err != nil {
		return Outcome{}, nil, err
	}
	s.mu.Lock()
	e, ok := s.writes.enabled[c.Operation]
	s.mu.Unlock()
	if !ok {
		return Outcome{}, nil, fmt.Errorf("%w: %q", ErrWriteDisabled, c.Operation)
	}
	op := e.op
	if !safeKey.MatchString(c.IdempotencyKey) {
		return Outcome{}, nil, invalid("idempotency key must be 8–128 characters of A-Z a-z 0-9 . _ : -")
	}
	if op.scope() == ScopeItem {
		if c.Subject == "" || len(c.Subject) > 256 || !controlFree(c.Subject) {
			return Outcome{}, nil, invalid("subject required")
		}
	} else if c.Subject != "" || c.ExpectedRevision != "" {
		return Outcome{}, nil, invalid("collection operations take no subject or revision")
	}
	if op.Revision != "" && !safeRevision.MatchString(c.ExpectedRevision) {
		return Outcome{}, nil, invalid("expected revision required")
	}
	if op.Revision == "" && c.ExpectedRevision != "" {
		return Outcome{}, nil, invalid("operation takes no revision")
	}
	input, err := validateInput(op, c.Input)
	if err != nil {
		return Outcome{}, nil, err
	}

	ledgerKey := op.ID + "\x00" + c.IdempotencyKey
	s.mu.Lock()
	if s.writes.macKey == nil {
		s.writes.macKey = make([]byte, 32)
		rand.Read(s.writes.macKey)
		s.writes.ledger = map[string]*ledgerEntry{}
	}
	mac := s.fingerprint([]byte(op.ID), []byte(strconv.Itoa(op.Version)), []byte(c.Subject), []byte(c.ExpectedRevision), canonical(input))
	if prev := s.writes.ledger[ledgerKey]; prev != nil {
		switch {
		case !hmac.Equal(prev.mac, mac):
			s.mu.Unlock()
			return Outcome{}, nil, invalid("idempotency key was used for a different request")
		case prev.state == ledgerInflight:
			s.mu.Unlock()
			return Outcome{}, nil, ErrInFlight
		case prev.state == ledgerDone:
			row := append(json.RawMessage(nil), prev.row...)
			rev := prev.rev
			s.mu.Unlock()
			return Outcome{Row: row, Revision: rev, Replayed: true}, nil, nil
		case !op.Idempotent:
			s.mu.Unlock()
			return Outcome{}, &op, &OutcomeError{Operation: op.ID, Key: c.IdempotencyKey, refusedReplay: true}
		}
		prev.state = ledgerInflight // an explicit repeat of an idempotent call
	} else {
		s.writes.ledger[ledgerKey] = &ledgerEntry{mac: mac, state: ledgerInflight}
		s.writes.order = append(s.writes.order, ledgerKey)
		s.trimLedger()
	}
	s.mu.Unlock()
	forget := func() {
		s.mu.Lock()
		delete(s.writes.ledger, ledgerKey)
		s.writes.order = slices.DeleteFunc(s.writes.order, func(k string) bool { return k == ledgerKey })
		s.mu.Unlock()
	}

	ctx, cancel := context.WithTimeout(ctx, s.policy.Timeout)
	defer cancel()
	select {
	case s.slots <- struct{}{}:
		defer func() { <-s.slots }()
	case <-ctx.Done():
		forget() // never sent
		return Outcome{}, nil, ctx.Err()
	}
	if err := ctx.Err(); err != nil {
		forget()
		return Outcome{}, nil, err
	}

	row, err := e.fn(ctx, WriteRequest{Operation: op.ID, Version: op.Version, Subject: c.Subject, ExpectedRevision: c.ExpectedRevision, IdempotencyKey: c.IdempotencyKey, Input: input})
	unknown := func(cause error) (Outcome, *Operation, error) {
		s.mu.Lock()
		if p := s.writes.ledger[ledgerKey]; p != nil {
			p.state = ledgerUnknown
		}
		s.mu.Unlock()
		s.retire(op, c.Subject, true)
		return Outcome{}, &op, &OutcomeError{Operation: op.ID, Key: c.IdempotencyKey, Idempotent: op.Idempotent, cause: cause}
	}
	if err != nil {
		var conflict *ConflictError
		switch {
		case errors.As(err, &conflict):
			forget()
			s.retire(op, c.Subject, false)
			cur := ""
			if safeRevision.MatchString(conflict.Current) {
				cur = conflict.Current
			}
			return Outcome{}, &op, &ConflictError{Current: cur}
		case errors.Is(err, ErrConflict):
			forget()
			s.retire(op, c.Subject, false)
			return Outcome{}, &op, &ConflictError{}
		case errors.Is(err, ErrDenied):
			forget()
			s.retire(op, c.Subject, true)
			return Outcome{}, &op, ErrDenied
		case errors.Is(err, ErrRejected), errors.Is(err, ErrInvalid):
			forget()
			return Outcome{}, nil, ErrRejected
		}
		return unknown(err)
	}
	// A response we cannot use after the call was sent does not prove the write failed.
	if ctx.Err() != nil {
		return unknown(ctx.Err())
	}
	projected, err := Descriptor{Columns: op.resultColumns(s.desc)}.project(row)
	if err != nil {
		return unknown(err)
	}
	rev := ""
	if op.Revision != "" {
		rev = revisionOf(projected, op.Revision)
		if !safeRevision.MatchString(rev) {
			return unknown(ErrSchema)
		}
	}
	s.mu.Lock()
	if p := s.writes.ledger[ledgerKey]; p != nil {
		p.state, p.row, p.rev = ledgerDone, append(json.RawMessage(nil), projected...), rev
	}
	s.mu.Unlock()
	s.retire(op, c.Subject, false)
	return Outcome{Row: projected, Revision: rev}, &op, nil
}

func revisionOf(row json.RawMessage, field string) string {
	var f map[string]json.RawMessage
	if json.Unmarshal(row, &f) != nil {
		return ""
	}
	raw := f[field]
	var str string
	if json.Unmarshal(raw, &str) == nil {
		return str
	}
	var n json.Number
	if json.Unmarshal(raw, &n) == nil {
		return n.String()
	}
	return ""
}

// trimLedger bounds the in-memory record, preferring to drop completed entries.
// Callers hold s.mu.
func (s *Source) trimLedger() {
	for len(s.writes.order) > ledgerLimit {
		drop := -1
		for _, want := range []int{ledgerDone, ledgerUnknown} {
			drop = slices.IndexFunc(s.writes.order, func(k string) bool { return s.writes.ledger[k].state == want })
			if drop >= 0 {
				break
			}
		}
		if drop < 0 {
			return
		}
		delete(s.writes.ledger, s.writes.order[drop])
		s.writes.order = slices.Delete(s.writes.order, drop, drop+1)
	}
}

// retire drops affected cached views of this source and detaches in-flight
// reads that began before the write finished, so a stale response cannot
// repopulate the cache. everything widens the scope to the whole source.
func (s *Source) retire(op Operation, subject string, everything bool) {
	inv := op.Invalidates
	if everything || !inv.Detail && !inv.List {
		s.Invalidate()
		return
	}
	match := func(q Query) bool {
		if q.ID != "" {
			return inv.Detail && q.ID == subject
		}
		return inv.List
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for q := range s.entries {
		if match(q) {
			delete(s.entries, q)
		}
	}
	for q := range s.running {
		if match(q) {
			delete(s.running, q)
		}
	}
}

// Execute runs a source's operation and also retires the related sources the
// operation declares, even after an unknown outcome.
func (r *Registry) Execute(ctx context.Context, source string, c Command) (Outcome, error) {
	s, err := r.Lookup(source)
	if err != nil {
		return Outcome{}, err
	}
	out, op, err := s.execute(ctx, c)
	if op != nil {
		for _, rel := range op.Invalidates.Related {
			if t := r.byID[rel]; t != nil {
				t.Invalidate()
			}
		}
	}
	return out, err
}
