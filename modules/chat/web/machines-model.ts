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
