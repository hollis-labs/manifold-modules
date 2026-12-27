/** A catalog profile as the machine lists it. `adapter` (default: the id) says which provider runs it. */
export interface ProfileInfo {
  id: string
  adapter?: string
}

const providers: Record<string, string> = { codex: "Codex", claude: "Claude", agy: "Agy" }

/**
 * What the install and change dialogs say about a profile's provider. Local models get text only;
 * every other profile runs under the machine's signed-in account for its provider, named from the
 * profile's adapter (so "codex-work" is a Codex account) and falling back to the id.
 */
export function providerNote(profile: ProfileInfo | undefined): string {
  const adapter = profile?.adapter || profile?.id || ""
  if (adapter === "local") return "Recent text only. No tools or file access."
  const name = providers[adapter]
  return name
    ? `Uses the machine’s signed-in ${name} account and available integrations. Provider charges may apply.`
    : "Uses the machine’s signed-in account for this provider and its available integrations. Provider charges may apply."
}

/** The same, for the sentence in the switch-profile dialog. */
export function switchNote(profile: ProfileInfo | undefined): string {
  return (profile?.adapter || profile?.id) === "local"
    ? "Local models receive text only and have no tools."
    : providerNote(profile)
}

/** A paired machine as the server lists it; `source` is its connection id once connected. */
export interface PairedMachine {
  name: string
  source: string
}

/** Paired machines not yet connected, in the order the pairing file lists them. */
export function unconnected<T extends PairedMachine>(hosts: readonly T[]): T[] {
  return hosts.filter((h) => !h.source)
}

/**
 * The paired list as the page knows it: the newest server read, plus connects and disconnects made here
 * that a later read has not confirmed yet. Reads are numbered in the order they were issued; a read only
 * applies if it is newer than the last one applied, and it settles every local change made before it was
 * issued. Local changes outlive any dialog, so a machine never shows as both online and not connected.
 */
export interface PairedState {
  hosts: PairedMachine[]
  applied: number
  local: ReadonlyMap<string, { source: string; after: number }>
}

export const emptyPaired: PairedState = { hosts: [], applied: 0, local: new Map() }

/** Apply a server read issued as number `seq`; stale reads are ignored. */
export function applyRead(state: PairedState, seq: number, hosts: PairedMachine[]): PairedState {
  if (seq <= state.applied) return state
  const local = new Map([...state.local].filter(([, v]) => v.after >= seq))
  return { hosts, applied: seq, local }
}

/** Record a connect (`source` set) or disconnect (`source` empty) made here, before read `issued + 1`. */
export function markSource(state: PairedState, name: string, source: string, issued: number): PairedState {
  return { ...state, local: new Map(state.local).set(name, { source, after: issued }) }
}

/** The paired machines with local changes applied. */
export function pairedView(state: PairedState): PairedMachine[] {
  return state.hosts.map((h) => {
    const change = state.local.get(h.name)
    return change ? { ...h, source: change.source } : h
  })
}
