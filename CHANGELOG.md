# Changelog

## [0.3.2] - 2026-12-13

- Released from `maint/v0.3` as v0.3.0 plus the Drafts icon fix below (#7) only. It retracts v0.3.1.

## [0.3.1] - 2026-12-13 (retracted)

- Drafts: the **New** button shows its icon again. It used `file-plus-2`, a lucide alias that is no longer in the icon set; it now uses `file-plus-corner`, as Diagram does (#7).
- Tagged from main by mistake, so it also carries the Chat roster work (#6): a personal roster across apps, services and paired machines, a new Chat module store (migrations 0001-0005), and Exo, Tether and machine integrations. That work is not documented here yet and will be released separately. Use v0.3.2 for the icon fix alone.

## [0.3.0] - 2026-12-12

- Chat: owners can **Settle** an approval in the approval overlay (one row, or **Settle all**). It leaves the attention queue while the decision itself is untouched, and it can be found and restored in Requests. This needs a host with Surface's settlement interface (Surface v0.31.0 or later); older hosts keep **Dismiss all** (#3).
- Move to Surface v0.32.0 and Substrate `70c58ddc26e8` (Substrate's opt-in service discovery and telemetry modules).

## [0.2.0] - 2026-12-03

- Adopt Surface v0.30.0 shared headers, sidebars, activity timelines, cards and navigation across the module views. Apps can read the updated registry requirements for their selected modules from `collection.json`.
- Update Chat with a hierarchical seat roster, dock context, and a contained Activity overlay. New rosters use the shared sidebar width, and saved widths remain effective.
- Update Operations board lanes and detail peeks, Files breadcrumbs and sortable rows, Registry record headers, Drafts review actions, and the Usage overview.
- Apply compact cards in Usage, distinguish current and prior chart series using theme colors, and show contextual status and risk colors in Chat requests and Operations details.

## [0.1.0] - 2026-12-01

- Extract reusable Go/web modules from Surface into an independently released collection, preserving filtered history, original license and partial pre-move ancestors.
- Generate collection package/web/registry metadata from registrations and actual frontend imports; consume the app's selected Surface SDK and registry closure.
- Reuse canonical pinned-SDK style policy and retain the reviewed module-only legacy baseline with no new-debt allowance.
- Verify public contract seams, module concurrency, frontend/browser behavior and external-source production builds with app-owned edit and missing-entry probes.
