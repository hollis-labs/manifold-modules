# Extraction provenance

Source: `hollis-labs/surface`, immutable commit
`558269456baf3217db9e7aa8fdd5d70280543fe1` (reviewed PR 149 implementation).
The licensed source is MIT; `LICENSE` is preserved unchanged, including copyright.
Its Git blob is `36ff75bd48ed0130040858898e8cbe2f77622edd`.

The initial filtered head is `28bdbc47cc3fb956a3fb2fdf2fbbe38476c2c249`.
The history-only cleanup head is `cdf6287f82d4582652931c1a71585d500951656e`.
The [full commit map](provenance/commit-map.txt) records all 873 source commits
examined: 352 survive, with author/committer identities and timestamps preserved;
empty commits and degenerate merges are pruned by git-filter-repo. The cleanup
adds one local commit. No Surface tags or unrelated source refs remain.
The graph retains meaningful merges; this is not a flattened snapshot import.

The selected paths and exact filter invocation are recorded in
[filter-command.json](provenance/filter-command.json) and
[the baseline callback](provenance/filter-baseline.py). Before filtering, all refs
other than the owned collection branch were removed. git-filter-repo removed the
remote; only `git@github.com:hollis-labs/manifold-modules.git` was restored. Nothing
was pushed. Source hashes inside commit messages were deliberately preserved.

Path mapping:

| Original source | Filtered history |
| --- | --- |
| `modules/**`, `LICENSE` | Same paths |
| `style-baseline.json` | Same path; `files` contains module entries only at every revision |
| Selected `web/src/**` ancestors | `history/surface-page/**` |
| `core/internal/kernel/builtin.go` | `history/core/internal/kernel/builtin.go` |
| `core/internal/cards/kinds.go` | `history/core/internal/cards/kinds.go` |

Selected page ancestors include AlignWorkbench, TrackersWorkbench, DropPadOverlay,
align-contract and droppad-place files; gallery workflows/cards/Specimen; cards
EntityCard/renderers; cite templates and the named optional kind implementations;
sdk/objectActions; agent/SmallPieces; and desk/commands. Their residual files are
removed at the cleanup head. Read those paths through the commit map and history.
Splits and partial moves do not guarantee automatic `git log --follow` traversal.

The immutable source module tree is
`2c3495bfa49f9e42985fd8b8754be622311464e4`: all 422 module files matched byte for
byte immediately after filtering. The local Surface release candidate
`7af63cf26406b81245fd1f36c8eeb0fc1c60de44` has that same tree and license blob;
this is candidate evidence, not validation against a published 0.29.0 tag.
Authored changes after import are the terminal shell self-import prefix and the
chat queue test's import of already-public chat exports. Runtime/frontend module
implementation is otherwise unchanged. No data or wire migrations are introduced.

The baseline exactly inherits the source snapshot's module entries: 50 paths,
948 findings under the unchanged source checker. There is no new allowance or
relocation ledger. First publication must review the filtered import and this
equality proof, then run the checker with that immutable head as base. The normal
PR merge base governs future no-growth checks. Missing/invalid refs fail closed.

The source public scan's pre-existing owner-reviewed allowances are carried over
only for retained paths. Historical commit pins are translated using the map
(12-character hashes match the scanner's history representation). Raw findings
include historical demo/default values and synthetic SSRF/content-hash fixtures;
they are not silently deleted or newly exempted. Root must review that inherited
publication surface. Gitleaks availability is reported separately from the
canonical scanner's result.
