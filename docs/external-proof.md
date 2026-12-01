# External collection consumer proof

`scripts/check-consumer.mjs` supports two distinct proofs. Both install only the
selected modules' generated registry requirements, the SDK page requirements and
the app shell's theme, then let Surface UI resolve and verify closure. Neither
mode uses an all-registry install or a handwritten module list.

## Copied fixtures

Without an external source option, the script copies `modules/` into a disposable
app. It checks local composition and a Scratch edit, and runs genuine module
frontend/browser tests when `--modules all` is selected. This mode does not prove
external production resolution. The browser helper is materialized only in this
fixture workspace from the pinned SDK source.

## External production source

```sh
node scripts/check-consumer.mjs \
  --external-source <read-only-collection-directory> \
  --tarballs <six-sdk-tarball-directory> \
  --registry <matching-registry-directory> \
  --registry-ref <source-commit-or-tag-description> \
  --artifact-kind candidate \
  --modules scratch,notes,align,trackers,workflows
```

Repeat with `--modules all` for all entries in that source's generated
`collection.json`. The directory must be outside the disposable consumer. It may
be an owned uncommitted checkout for provisional proof, or an immutable downloaded
Go module for the final gate. The script does not modify it or change its file
permissions. No collection implementation is copied into the external consumer.

Vite receives only the normal app-owned `@/` registry alias and the shipped
`surfacePage({ moduleSources })` plugin. Each explicit source has the real external
directory and the index's relative web entry. There is no custom runtime source
resolver, source alias, symlink or fallback to a copied implementation.

An observer examines the actual Vite module graph. Selected entries must be loaded
from their real paths, npm dependencies must resolve within the disposable app,
and external production bundles must not load copied modules. Registry files also
come from the app. A missing external entry must fail through the SDK resolver.
These are resolution behavior checks, not static source/count/doc assertions.

External mode adds a separate app-owned frontend module using the public SDK and
registry Button. Its initial marker must appear in the production bundle; editing
that app module must replace the marker on rebuild. Dependency module files stay
unchanged. External mode does not run the module browser suite against a copied
tree; run copied-fixture mode separately for those tests.

TypeScript does not execute Vite plugins. The disposable tsconfig therefore maps
the same selected specifiers to the actual external entries for typechecking,
maps the public SDK type exports from installed package metadata, and resolves
other declarations from the app's npm/@types directories. These type-only mappings
are never passed to Vite. They cannot satisfy the independent production-resolution
observer or hide a broken SDK runtime resolver.

## Resolve from the application's Go graph

For an app with a prepared `go.mod`, sums and imports:

```sh
node scripts/check-consumer.mjs \
  --go-app <app-go-module-directory> \
  --tarballs <six-sdk-tarball-directory> \
  --registry <matching-registry-directory> \
  --artifact-kind published \
  --registry-ref <published-surface-tag> \
  --modules all
```

The script first runs `go list -mod=readonly -deps ./...` from the app. It then
reads `go list -mod=readonly -m -json all`, which loads the complete module graph,
and selects the collection and Surface records from that result. Their actual
`Dir`, `Version`, `Replace` and available origin information are preserved. No
directory is inferred from sibling layout, no app manifest is repaired, and no
Manifold management package is imported. Supplying `--external-source` alongside
`--go-app` asserts that it matches the selected directory; a mismatch fails.

The resolved directory is passed to the public Vite directory-source interface.
This checks the same external files the Go app selected, without requiring this
frontend fixture to copy or rewrite the app's go.mod. It does not independently
exercise the Vite plugin's `goModule` option or assemble/start a Go app. A local
Go replacement remains visible as provisional evidence, not a published-cache pass.

## Evidence and limits

`evidence.json` records the mode, selected IDs, collection Git commit/tree/dirty
state when available, module-source/index/go.mod content digests, Go graph source
records when supplied, selected Surface Go version, actual installed npm SDK
versions, tarball digests, registry directory/digest and caller-supplied ref,
registry closure, resolved Vite paths, edit probe and negative-entry result.
The collection content digests must remain unchanged across the run.

Artifacts default to `candidate`. `--artifact-kind published` is an explicit
caller claim, recorded as such; the script never infers publication or coherence
from package version strings. Likewise `--registry-ref` is a provenance label,
not tag verification. Root must supply and verify real published artifacts for
the final gate. No stable-version polling is part of this tool.

The owned-checkout proof against exact source-commit SDK tarballs is provisional.
Final selected/all builds from the real published collection Go-cache directory,
with the coherent published Surface SDK and registry, remain root's post-bootstrap
gate. All fixture locks, generated absolute paths, app edits, homes and evidence
live under ignored `.prep/`; archive needed evidence outside the repository and
discard the workspace after review. No production runtime coupling is introduced.

Run the source-lookup/observer behavior tests with:

```sh
node --test scripts/consumer-source.test.mjs
```
