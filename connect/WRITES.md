# Typed write operations

Connect's `Action` / `Mutation` pair changes one text field. It stays as it is, including the Torque `rename` and `transition` actions. **Operations** add typed writes beyond one field. They are opt-in, scoped to one source, and reviewed by name and version. There is no arbitrary HTTP or tool dispatch: the SDK only calls a callback the host supplied for an operation that was declared and reviewed.

## Declare

An operation is part of the source `Descriptor`:

```go
connect.Operation{
	ID: "relabel", Version: 1,
	Scope:      connect.ScopeItem,                    // or ScopeCollection (create); item is the default
	Input:      []connect.Column{{Name: "label", Type: "text"}},
	Result:     nil,                                  // empty = the source columns
	Revision:   "revision",                           // result column; callers must send the revision they read
	Idempotent: true,                                 // the provider deduplicates on the idempotency key
	Sensitive:  nil,                                  // input fields the SDK never retains
	Invalidates: connect.Invalidation{Detail: true, List: true, Related: []string{"example.summary"}},
}
```

Declared operations are **not published** by `Describe`, the catalog or generated clients until enabled.

## Enable (opt-in)

```go
err := source.EnableOperations(
	connect.AppBinding{App: "my-app", Write: true},                    // a write-capable app binding
	connect.ReviewedPlan{Source: "example.notes", Operations: map[string]int{"relabel": 1}},
	map[string]connect.OperationFunc{"relabel": myProviderCall},
)
```

It fails, and changes nothing, when the binding is not write-capable, the plan names another source, an operation or version was not declared, or the callbacks do not match the plan exactly. Call `DisableOperations` to withdraw them. Build `ReviewedPlan` from a reviewed, checked-in list, not from provider or request data. Profile files do not enable writes; the host does.

`OperationFunc` is the extension point. Wrap an existing generated or bespoke SDK call with `connect.ClientWrite(func(ctx, WriteRequest, In) (Out, error))` to get strict typed decoding of the payload and encoding of the result.

## Execute

```go
out, err := source.Execute(ctx, connect.Command{
	Operation: "relabel", Subject: "n1", ExpectedRevision: "3",
	IdempotencyKey: "relabel-n1-2026-12-18-a", Input: json.RawMessage(`{"label":"x"}`),
})
```

Before any provider call: the operation must be enabled; the key must be 8–128 characters of `A-Za-z0-9._:-`; item operations need a subject and, when a `Revision` is declared, `ExpectedRevision`; the payload must be an object with exactly the declared typed fields (unknown fields, wrong types and missing fields are `ErrInvalid`, without echoing values). The provider's row is projected onto the declared result columns, so undeclared fields never reach callers. `Outcome.Revision` is the new revision.

Use `Registry.Execute(ctx, sourceID, cmd)` to also retire `Related` sources.

### Outcomes

| Provider returns | Caller sees | Cache |
| --- | --- | --- |
| success | `Outcome` | declared views retired |
| `ErrConflict` / `*ConflictError{Current}` | `*ConflictError` (`errors.Is(err, ErrConflict)`) | declared views retired (the caller's view is stale) |
| `ErrDenied` | `ErrDenied` | whole source retired |
| `ErrRejected`, `ErrInvalid` | `ErrRejected` | untouched (nothing applied) |
| anything else, a timeout, cancellation, `ErrUnavailable`, or an unusable success response | `*OutcomeError` (`errors.Is(err, ErrUnknownOutcome)`) | whole source and related sources retired |

**No blind retry.** The SDK never repeats a write, whatever `Policy.Retries` says. After an unknown outcome, read the subject to reconcile. A caller may repeat the same call with the **same key** only when the error's `Idempotent` is true, because the provider then deduplicates. For a non-idempotent operation, a repeat of that key is refused locally with the same unknown-outcome error and no provider call. A key reused with a different payload is `ErrInvalid`. A repeat of a completed key is answered from a bounded in-memory record (1,024 keys, `Outcome.Replayed`) without calling the provider; a repeat while the first is running is `ErrInFlight`. The record is process-local and holds result rows and a keyed fingerprint of the request, not payloads. Durable deduplication is the provider's job.

**Redaction.** `OutcomeError`, `ConflictError` and the other write errors never include provider error text, payload values or endpoints. The wrapped cause is available through `errors.Is`/`Unwrap` for the host's own diagnostics; do not render it to end users or logs without review. Fields listed in `Sensitive` are not stored by the SDK beyond the provider call.

**Invalidation.** `Detail` retires the subject's `Query{ID}` entry, `List` retires list and page queries, and nothing selected retires the whole source. Retirement also detaches reads already in flight, so a response fetched before the write finished cannot repopulate the cache. `Related` sources are retired through `Registry.Execute`; `NewRegistry` refuses an enabled operation whose related source is not registered.

## Catalog and generated clients

`Operations` are part of the catalog (`manifold.connect/v1`; the field is additive). `Catalog.Diff` and `Source.Require` treat these as breaking: removing an operation, a version or scope change, a new required input, a removed or retyped input or result column, a result column becoming nullable, losing idempotency or redaction, a changed revision field, and narrowed invalidation. Optional inputs, added result columns and widened invalidation are compatible.

`Generate` emits, for each operation, `<Op>Input`, `<Op>Result` and a `Client.<Op>(ctx, subject, expectedRevision, key, input)` method. A client built from a descriptor with operations only accepts a source that offers them (`New` fails with `ErrSchema` otherwise). Clients for read-only apps should be generated from a descriptor without `Operations`. See `examples/writes` for a generated client exercised by `examples/writes_test.go`; regenerate it with `go test ./examples -run Generated -update` after changing the example descriptor.

## For Surface apps

1. Bind the source as usual (`Bind` or `BindClient`), declaring operations in its descriptor.
2. In the app's startup, after reviewing the operation list, call `EnableOperations` with an `AppBinding{Write: true}` only for apps and profiles trusted to write.
3. Expose a module action that builds a `Command` from the UI, keeping the `Revision` last read and a fresh idempotency key per user intent (reuse the key only when repeating after an unknown outcome).
4. Show `ErrConflict` as "changed elsewhere, reload", `ErrDenied` as a permissions message and `ErrUnknownOutcome` as "may have applied; check before trying again".
5. Re-read through the same source; it has already retired the affected views.

## Limits

Provider adapters enable operations only on request: Fleet (`EnableFleetWrites`, [FLEET.md](FLEET.md)) and Pipeline (`EnablePipelineWrites`, [PIPELINE.md](PIPELINE.md)). Torque's write path stays on `Action`. Operations are not exposed over the demo CLI or the control example's HTTP API, and provider profiles cannot select operations. Those are follow-ups for the provider work.
