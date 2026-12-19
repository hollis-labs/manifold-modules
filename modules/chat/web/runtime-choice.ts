/** What a host offers for a new session of an agent, and what a session runs with. */

/** One provider an agent can run on. The host lists its default first. */
export interface Runtime {
  id: string
  label: string
  adapter: string
  /** The default model; `models` holds every model that can be chosen. */
  model: string
  models: string[]
  effort?: string
  efforts?: string[]
}

export interface Choice {
  runtime: string
  model?: string
  effort?: string
}

interface Runs {
  adapter: string
  model?: string
  effort?: string
  runtimes?: Runtime[]
}

export const defaults = (r: Runtime): Choice => ({ runtime: r.id, model: r.model, effort: r.effort })

/** Every effort of a runtime, its default first. */
export const effortsOf = (r: Runtime) => [...new Set([r.effort, ...(r.efforts ?? [])])].filter((e): e is string => !!e)

/** Whether there is anything to choose: an older host offers nothing, and one fixed model is no choice. */
export const offersChoice = (seat: Runs) =>
  !!seat.runtimes &&
  (seat.runtimes.length > 1 || seat.runtimes.some((r) => r.models.length > 1 || effortsOf(r).length > 1))

/** "Codex · gpt-6.2-astra · medium" for a session that recorded its choice, else what the agent runs with. */
export function runsWith(seat: Runs, choice?: Choice) {
  const parts = choice
    ? [seat.runtimes?.find((r) => r.id === choice.runtime)?.label ?? choice.runtime, choice.model, choice.effort]
    : [seat.model || seat.adapter, seat.effort]
  return parts.filter(Boolean).join(" · ")
}
