import { type ModuleAPI, useEvent, useSetting } from "@hollis-labs/surface-page/sdk"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { parsePins, personalRoster, type RosterChange, type RosterView } from "./roster"

const path = "roster/preferences"
const empty: Record<string, string> = {}

// Private settings are deliberately outside the app-wide settings stream.
// The legacy settings seed the original owner only, until the first save.
export function useRosterPreferences(api: ModuleAPI) {
  const aliases = useSetting<Record<string, string>>("chat.seat_names") ?? empty
  const pinned = useSetting<string>("chat.pinned_seats")
  const hidden = useSetting<string>("chat.hidden_seats")
  const scope = useSetting<string>("chat.roster_scope") ?? "all"
  const hiddenKinds = useSetting<string>("chat.hidden_kinds") ?? "worker"
  const url = useSetting<string>("chat.url")
  const [view, setView] = useState<RosterView | null>(null)
  const generation = useRef(0)
  const reload = useCallback(async () => {
    const n = ++generation.current
    try {
      const current = await api.get<RosterView>(path)
      if (n === generation.current) setView((prev) => (prev?.tag === current.tag ? prev : current))
    } catch {
      if (n === generation.current) setView(null)
    }
  }, [api])
  // A change of connection invalidates names even if agent IDs are identical.
  useEffect(() => {
    setView(null)
    void reload()
    return () => {
      generation.current++
    }
  }, [reload, url])
  useEvent("chat.roster.changed", () => void reload())
  const roster = useMemo(
    () =>
      personalRoster(view, {
        aliases,
        pinned: parsePins(pinned),
        hidden: parsePins(hidden),
        filter: { scope, hiddenKinds },
      }),
    [view, aliases, pinned, hidden, scope, hiddenKinds],
  )
  const save = async (change: RosterChange) => {
    if (!view) {
      await reload()
      throw new Error("Your roster preferences were unavailable. Try again.")
    }
    try {
      const current = await api.put<RosterView>(path, { tag: view.tag, preferences: roster.update(change) })
      setView((prev) => (prev?.tag === view.tag ? current : prev))
    } catch (err) {
      await reload()
      throw err
    }
  }
  return { ...roster, save, reload }
}
