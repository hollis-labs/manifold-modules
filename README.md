# Manifold modules

Reusable modules in the independently versioned Go module
`github.com/hollis-labs/manifold-modules`, with packages under `modules/<id>`.
An app pins a collection release and blank-imports only the modules it selects.
Their existing registration functions provide the runtime manifests; web entries
use Surface's public SDK and the app's installed registry components.

The collection owns module behavior and tests. Surface owns the module/Host
contract, page shell, theme and registry policy. Manifold owns composition,
generation, catalogs, Folio and application management. App-specific modules stay
in their app repositories. Provider integrations remain explicit app choices;
using this collection requires no running Registry service.

## Use from an app

Collection v0.10.0 requires at least Surface v0.39.0. Pin the collection and Surface in the
app's `go.mod`, match all six Surface npm packages to that SDK and install registry
items from the same Surface tag. For example, importing
`github.com/hollis-labs/manifold-modules/modules/notes` registers Notes. When upgrading Notes, sync the registry's `item` component for link rows and rebuild the page. Unselected
modules are not imported into the app binary. Preserve app-local modules and
settings when adopting shared modules.

Use `collection.json` from that app-pinned Go source for package names, web entries
and required registry items. The index is generated from module registrations and
frontend import graphs; do not maintain a second module list. Manifold's explicit
source declarations consume this data. The app resolves web entries through
Surface's public `moduleSources` interface and installs the union of its selected
module requirements, page SDK requirements and shell theme. Surface UI computes
registry closure; installing the entire registry is unnecessary.

The Go requirement records the collection's minimum Surface API. Each app owns
its coherent Go, npm and copied-registry pins and may select a compatible newer
SDK. Do not substitute a management tool's build-time dependencies for app pins.
External TypeScript sources also need normal app-root SDK/declaration resolution;
see [external consumer proof](docs/external-proof.md) for the exercised mapping.

Workflow developer samples intentionally compose Align/Trackers views. Select
those backends in a developer sample app. They are optional composition, not a
core dependency. Module extraction preserves existing behavior and provider
defaults; it does not change runtime/schema protocols.

### Display a diagram in another view

For a read-only diagram, install the Surface [`diagram` registry item](https://github.com/hollis-labs/surface/blob/v0.38.0/registry/README.md#embedding-a-diagram) and pass the saved v1 body to `DiagramView`. The host supplies the body. This path works independently of the module and its storage.

### Reuse the Diagram editor

Select `diagram` from the collection. Its Go import is
`github.com/hollis-labs/manifold-modules/modules/diagram` and its web view
is `diagram/main`. Install the components listed in the catalog, including `diagram`, sync
`sidebar` from the matching registry and rebuild the app. The editor can
compare revisions and export SVG or PNG.

An agent with access to the module can call `diagram_put` with this input.
Omit coordinates to let the editor lay out the drawing.

```json
{
  "title": "Request path",
  "body": {
    "diagram": "v1",
    "nodes": [
      {"id": "api", "label": "API", "kind": "service"},
      {"id": "db", "label": "Store", "kind": "store"}
    ],
    "edges": [{"from": "api", "to": "db", "label": "reads"}],
    "groups": []
  }
}
```

Pass the returned `id` to `diagram_open`. To revise an existing drawing,
find it with `diagram_list`, read it with `diagram_get`, then call
`diagram_put` with its `id`, title, complete updated body and current revision
as `base_rev`. If the revision has changed, read again before editing.

Drawings are local by default. To share an editable drawing across apps,
configure each app's Diagram settings with access to the same Caster through
`tether_command` or `tether_url`. In the creating app set `new_in` to `caster`
before creating the drawing. This leaves existing local drawings in place.
Keep the returned `diagram.<name>` ID for future edits.

## Connect to remote providers

Select `connections` for the setup UI and supply the management handler in the host.
For Go provider access add the independent dependency
`go get github.com/hollis-labs/manifold-modules/connect@v0.2.0`.
Use Go 1.26.12 or newer. A collection upgrade alone does not install the SDK. The [Connect guide](connect/README.md)
and [control example](connect/examples/control/README.md) are in the repository checkout.
Nested modules are omitted from the parent Go download.

## Develop a module

Add or change the package and optional `web/index.tsx` under `modules/<id>`, using
Surface's public `module` contract and SDK. Read the GUI guidance in the exact
Surface source selected by this repository's Go dependency before styling. Reuse
installed registry components; app registry copies and SDK implementation do not
belong in this collection.

```sh
go test -race ./...
go vet ./...
npm ci
npm run catalog
npm run style:check -- --base "$(git merge-base HEAD origin/main)"
node_modules/.bin/biome check modules
node --test scripts/consumer-source.test.mjs
node scripts/scan.mjs
```

Review and commit the regenerated index with the module change. The canonical
style checker comes unchanged from the pinned Surface source. Existing style debt
cannot grow; do not reset the baseline or import the old Surface relocation
ledger. The immutable import base is only the initial bootstrap provenance, not
a permanent allowance floor for later changes.

CI downloads the six published npm packages matching the pinned SDK, installs only
declared registry closure, and builds/typechecks actual external module sources.
A separate copied-fixture run executes genuine module frontend/browser tests.
These are distinct proofs. Consumer installs, edits and locks stay in ignored
`.prep/` directories; remove them after reviewing evidence. No local replacement,
workspace or tarball lock belongs in published setup.

See [provenance](docs/provenance.md) for retained history/license and the initial
style baseline, [catalog mapping](docs/catalog-proposal.md) for source metadata,
and [release procedure](docs/release-preparation.md) for publication gates.
Existing published Surface versions retain their old module packages; this
collection adds no compatibility aliases at those paths.
