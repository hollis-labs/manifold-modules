/** Starting, restarting and stopping an agent's sessions from the roster. */
export type Lifecycle = "start" | "restart" | "stop"

interface Held {
  id: string
  state: string
  maintenance_hold?: boolean
}

/** The sessions each action applies to. A session held for maintenance is left alone. */
export function lifecycleTargets(sessions: Held[]): Record<Lifecycle, string[]> {
  const free = sessions.filter((s) => !s.maintenance_hold)
  const down = free.filter((s) => s.state === "stopped" || s.state === "crashed").map((s) => s.id)
  const up = free.filter((s) => !down.includes(s.id)).map((s) => s.id)
  return { start: down, restart: up, stop: up }
}
