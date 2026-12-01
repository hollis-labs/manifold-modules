# Releasing the module collection

The collection has its own Go tags; it does not share Manifold's management-tool
release number. Follow the applicable commit, push and release skills within the
assigned authorization. Never move or reuse a published tag.

## Producer and operating checks

1. Resolve the exact Surface requirement in `go.mod` from real published source.
   Load the effective graph; do not silently trust a lower lazy/direct pin or a
   local replacement. Download the six npm packages of that SDK line and use the
   registry from the same verified Surface tag. Their actual manifests, integrity
   data and tag identity are evidence; `--artifact-kind published` is a caller
   claim, not a verifier.
2. Run module race tests, vet, vulnerability scan, canonical style checks,
   frontend behavioral checks and public source/history scan. Regenerate the
   collection index and review it with the module changes. Reconcile acted-on
   documentation and changelog against the release diff. Preserve all unrelated
   dependency pins and the independent SDK boundary.
3. Run `scripts/check-consumer.mjs` with actual SDK tarballs and registry for both
   all-module external-source production builds and copied-fixture frontend tests.
   They prove different things: production resolution/typechecking/bundling versus
   module fixture behavior. Review identities, the loaded Vite graph and app-owned
   edit/missing-entry probes. Do not claim a rendered-browser or Tailwind proof
   merely from a successful bundle.

Normal style checks use the PR merge base or previous main revision. The original
filtered import `28bdbc47cc3fb956a3fb2fdf2fbbe38476c2c249` is only the first
bootstrap review base. CI permits it solely for the initial all-zero push
predecessor; it must not become the floor for later debt changes.

## Publication and fresh consumer

4. Review and commit the exact release tree. Land through the normal repository
   workflow, with clean checks. The approved initially empty repository needs one
   reviewed bootstrap push; no force push is required. Wait for its CI before
   tagging.
5. Before the first stable tag, prepare a fresh Go consumer at that immutable
   candidate commit. Import selected collection modules, build/test the app, and
   load its full graph without replacement directives or a workspace. Run the
   external consumer script with `--go-app` against that app and the verified SDK
   artifacts. The recorded collection directory must be downloaded Go-cache
   source, with the intended immutable version/origin and no Replace. Exercise
   selected and all-module web selections. Owned-checkout or local-replacement
   experiments are useful preparation, not this publication gate.
6. Tag the clean, verified main commit with the independent collection version
   (the first release is `v0.1.0`) and push the tag. Resolve that exact tag from a
   fresh consumer and verify it identifies the tested commit. App adoption and
   live deployment remain separately verified consumer changes.

Consumer scripts keep installs, edits, local replacement experiments, locks and
browser homes under ignored disposable paths. Preserve review evidence outside
source, then remove the temporary directories. No committed replacement,
workspace, local tarball lock or fake producer version is acceptable.

## Initial import provenance

The first collection imports Surface commit
`558269456baf3217db9e7aa8fdd5d70280543fe1`, with its original license and module-only
style baseline. The actual producer tag `v0.29.0` identifies
`2fb05b28c6f4f19b61ce9ec5898764d2bf7bdef5`; its module tree and license match that
immutable import. The two collection portability changes are documented in
[provenance](provenance.md). No provider, schema, wire ID or UI redesign is part of
this release. Existing published Surface versions keep their old packages;
Surface harness isolation and legacy-source removal are subsequent framework work.
