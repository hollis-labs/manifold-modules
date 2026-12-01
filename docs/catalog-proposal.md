# Collection source metadata (review proposal)

Manifold owns composition and its catalog. Its current `catalog.ModulesFile` contains
`surface` and `modules`; each module has `id`, `package`, and runtime descriptions.
`manifest.SharedTree` discovers `modules/<id>/web/index.tsx`, and Surface's public
generator accepts `ID`, `Import`, `Web`. Neither shape carries registry requirements.

This proposal adds only `web` and `registryItems` to the existing module source
description. `collection.json` is a generated index, not another maintained module
list or a Registry service API. The module packages and their web import graphs
remain the declaration authority. No collection code imports Manifold.

- `modules[].id`: the actual registered Manifest ID, checked against its directory.
- `modules[].package`: the public Go package to blank-import. Its existing `init`
  registers the module; there is no new constructor contract. Frag's existing `New`
  remains available. Other modules retain their private constructors.
- `modules[].web`: source-relative entry, or an empty string for no frontend.
  Manifold maps this to an explicit scoped Vite `moduleSources` entry with the
  application's pinned collection Go module and this `path`.
- `modules[].registryItems`: sorted Surface registry item names drawn by that
  entry's own and relative import graph. This follows Surface's existing npm
  `surface.registryItems` spelling and list semantics. Union it with the selected
  SDK package's `dist/registry-items.json`, then ask Surface UI to install and verify
  the transitive registry closure. It is not a registry version or policy override.
- `surface`: actual Go SDK version used to read the manifests, for provenance.

Consumers read the JSON from the pinned collection source without running its code
or contacting the application Registry service. Manifold can enrich its catalog
from the Go manifests using its existing reader. The index does not duplicate view,
tool, command or setting declarations. `npm run catalog` regenerates it and verifies
the public frontend import boundary; a diff is reviewed alongside source changes.

Root has accepted this additive mapping for Manifold preparation. It does not
establish a new generic schema layer. No Manifold implementation was changed here.
Source/version selection stays with the app/Manifold; registry policy stays with
Surface.

Workflow samples deliberately import Align and Trackers views. Their import graph
therefore contributes those registry requirements when Workflows is selected. The
developer sample app should select the corresponding backend modules too; this
does not make those backends required by the core or every app.
