/**
 * What the Connections view decides, without drawing: a connection's state, whether Activate may be
 * pressed, and what a management error code means to the owner. Keys and pairing codes never pass
 * through here.
 */

export interface Plan {
  target: string
  sources?: string[]
  ttl?: string
}

/** A connection as the Connect management API returns it. */
export interface Connection {
  name: string
  revision: string
  draft: Plan
  active?: Plan
  restore_pending?: Plan
  restore_error?: string
  key_staged?: boolean
}

export interface Target {
  name: string
  provider: string
  sources?: string[]
}

/** The last test of a connection, tied to the revision it tested and whether a key was staged. */
export interface Check {
  revision: string
  /** A refused activation discards the staged key without a new revision; the test no longer applies. */
  staged: boolean
  ok: boolean
  /** The error code, when the test failed. */
  error?: string
  /** The sources the provider answered for, when it passed. */
  sources?: string[]
}

export type Status = "active" | "restore_pending" | "draft"
export type Tone = "success" | "warning" | "neutral"

export function statusOf(c: Connection): Status {
  if (c.restore_pending) return "restore_pending"
  if (c.active) return "active"
  return "draft"
}

export const STATUS: Record<Status, { label: string; tone: Tone }> = {
  active: { label: "Active", tone: "success" },
  restore_pending: { label: "Restore pending", tone: "warning" },
  draft: { label: "Not active", tone: "neutral" },
}

/** What the owner is told about the key: only ever its state, never the key. */
export function keyLine(c: Connection): string {
  if (c.key_staged) return "A new key is staged (hidden). Test it, then activate to start using it."
  if (c.active) return "Using the stored key."
  if (c.restore_pending) return "The stored key is kept. Restore retries the last activation."
  return "Not in use. Test and activate it, or pair with a code or stage a key to replace its stored key."
}

/** A check describes the connection only while its revision and staged key are unchanged. */
export function currentCheck(c: Connection, check: Check | undefined): Check | undefined {
  return check && check.revision === c.revision && check.staged === Boolean(c.key_staged) ? check : undefined
}

/** Activate is offered only after a passing test of exactly what would be activated. */
export function canActivate(c: Connection, check: Check | undefined): boolean {
  return Boolean(currentCheck(c, check)?.ok)
}

const ERRORS: Record<string, string> = {
  provider_denied: "The provider refused the key.",
  provider_failed: "The provider could not be reached or failed.",
  provider_schema: "The provider answered in an unexpected form.",
  timeout: "The provider took too long to answer.",
  pairing_refused: "The provider refused the pairing code. It may be wrong, already used or expired.",
  pairing_unsaved:
    "The provider issued a key, but the connection changed before it could be kept. Revoke that key at the provider and pair again.",
  invalid_configuration: "The key or the settings are not valid.",
  invalid_key: "The key is not valid.",
  invalid_code: "The pairing code is not valid.",
  revision_changed: "This connection changed elsewhere. It has been reloaded; try again.",
  revision_required: "This connection changed elsewhere. It has been reloaded; try again.",
  not_found: "That connection or provider no longer exists.",
  deactivate_first: "Deactivate the connection before removing it.",
  inactive: "That connection is not active.",
  settings_unavailable: "The app could not save its connection settings.",
  not_mounted: "Connections are not set up in this app.",
  forbidden: "Only the app's owner or an admin can manage connections.",
  invalid_request: "The request was not valid.",
  invalid_name: "Use letters, digits, dots, dashes or underscores, starting with a letter or digit.",
}

/** The owner's sentence for a management error code. Unknown codes are named as they are. */
export function errorText(code: string): string {
  return ERRORS[code] ?? `The request failed (${code}).`
}

/** Said after a refused activation: what is still in use. */
export function refusedText(c: Connection, code: string): string {
  const why = errorText(code)
  return c.active
    ? `Not activated. ${why} The last working key is still in use.`
    : `Not activated. ${why} Nothing was changed.`
}

const NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/

export function validName(name: string): boolean {
  return NAME.test(name)
}

/** A provider issued credential, as a refused pairing names it for revocation. */
export function issuedCredential(data: unknown): { id: string; name: string } | undefined {
  const c = (data as { credential?: { id?: unknown; name?: unknown } } | null)?.credential
  return c && typeof c.id === "string" && c.id ? { id: c.id, name: String(c.name ?? "") } : undefined
}
