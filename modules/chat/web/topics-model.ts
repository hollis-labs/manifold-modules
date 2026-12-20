/** Topics as the Topics module serves them, and how the panel orders them. */
export interface TopicItem {
  id: string
  title: string
  note?: string
  done: boolean
  done_by?: string
}

export interface TopicContext {
  revision: number
  narrative?: string
  left_off?: string
  practices?: string
  related?: { kind: string; ref: string; title?: string }[]
  saved_at: string
}

export interface Topic {
  id: string
  seat: string
  title: string
  summary?: string
  focus?: string
  /** The chat that manages it now. */
  session?: string
  settled_at?: string
  items: TopicItem[]
  context?: TopicContext
}

/** The item this chat is on now, if any. */
export function focusOf(topics: Topic[], session: string): { topic: Topic; item: TopicItem } | undefined {
  for (const topic of topics) {
    if (topic.session !== session || !topic.focus) continue
    const item = topic.items.find((i) => i.id === topic.focus && !i.done)
    if (item) return { topic, item }
  }
}

/** The topic this chat is focused on comes first; the rest keep their priority order. */
export function sortTopics(topics: Topic[], session: string): Topic[] {
  const first = focusOf(topics, session)?.topic
  return first ? [first, ...topics.filter((t) => t !== first)] : topics
}

/** The item in focus, then what is open in priority order, then what is done. */
export function sortItems(topic: Topic): TopicItem[] {
  const rank = (i: TopicItem) => (i.done ? 2 : i.id === topic.focus ? 0 : 1)
  return [...topic.items].sort((a, b) => rank(a) - rank(b))
}

/** ids with one moved next to another. The order is the saved one, not the one on screen. */
export function moved(ids: string[], id: string, target: string, after: boolean): string[] {
  if (id === target || !ids.includes(id) || !ids.includes(target)) return ids
  const rest = ids.filter((i) => i !== id)
  rest.splice(rest.indexOf(target) + (after ? 1 : 0), 0, id)
  return rest
}

export const openCount = (t: Topic) => t.items.filter((i) => !i.done).length
