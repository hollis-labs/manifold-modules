/** Normalize current Align wire payloads once for Requests and the full workbench. */
export type ProposalStatus = "draft" | "proposed" | "approved" | "changes_requested" | "parked"

export interface ArchNode {
  id: string
  label: string
  kind: "service" | "store" | "agent" | "client" | "queue" | "decision"
  subtitle?: string
  lane: "client" | "core" | "fabric"
  diff?: "added" | "modified" | "unchanged"
  note?: string
}

export interface ArchEdge {
  id: string
  from: string
  to: string
  label?: string
  style?: "flow" | "async" | "human" | "data"
}

export interface TriageBucket {
  id: string
  title: string
  subtitle?: string
  tone: "cyan" | "emerald" | "amber" | "violet" | "slate"
}

export interface TriageItem {
  id: string
  title: string
  summary?: string
  ref?: string
  bucketId: string
  proposedBucketId?: string
  disposition: "active" | "parked" | "deferred" | "removed" | "done"
  tags?: string[]
}

export interface TimelinePhase {
  id: string
  title: string
  window: string
  subtitle: string
}

export interface TimelineStep {
  id: string
  title: string
  summary: string
  ref?: string
  phaseId: string
  status: "planned" | "in_progress" | "done" | "deferred" | "parked"
  owner?: string
}

export interface AlignProposal {
  id: string
  title: string
  summary: string
  subtype: "architecture" | "triage" | "timeline"
  status: ProposalStatus
  author: string
  revision: number
  updatedAt: string
  archNodes?: ArchNode[]
  archEdges?: ArchEdge[]
  buckets?: TriageBucket[]
  triageItems?: TriageItem[]
  phases?: TimelinePhase[]
  timelineSteps?: TimelineStep[]
}

export function fromServerProposal(raw: Record<string, unknown>): AlignProposal {
  const payload =
    typeof raw.payload === "object" && raw.payload !== null ? (raw.payload as Record<string, unknown>) : raw
  const subtype: AlignProposal["subtype"] =
    raw.subtype === "triage" || raw.subtype === "timeline" ? raw.subtype : "architecture"
  const status: ProposalStatus =
    raw.status === "draft" ||
    raw.status === "proposed" ||
    raw.status === "approved" ||
    raw.status === "changes_requested" ||
    raw.status === "parked"
      ? raw.status
      : "proposed"

  const rawNodes = Array.isArray(payload.nodes)
    ? payload.nodes
    : Array.isArray(payload.archNodes)
      ? payload.archNodes
      : Array.isArray(raw.archNodes)
        ? raw.archNodes
        : []
  const archNodes: ArchNode[] = rawNodes.map((n: Record<string, unknown>, idx: number) => ({
    id: String(n.id ?? `node-${idx + 1}`),
    label: String(n.label ?? n.title ?? `Node ${idx + 1}`),
    kind: (n.kind as ArchNode["kind"]) || "service",
    subtitle: typeof n.subtitle === "string" ? n.subtitle : undefined,
    lane: n.lane === "client" || n.lane === "core" || n.lane === "fabric" ? n.lane : "core",
    diff: n.diff === "added" || n.diff === "modified" || n.diff === "unchanged" ? n.diff : "unchanged",
    note: typeof n.note === "string" ? n.note : undefined,
  }))

  const rawEdges = Array.isArray(payload.edges)
    ? payload.edges
    : Array.isArray(payload.archEdges)
      ? payload.archEdges
      : Array.isArray(raw.archEdges)
        ? raw.archEdges
        : []
  const archEdges: ArchEdge[] = rawEdges.map((e: Record<string, unknown>, idx: number) => ({
    id: String(e.id ?? `e-${idx + 1}`),
    from: String(e.from ?? ""),
    to: String(e.to ?? ""),
    label: typeof e.label === "string" ? e.label : undefined,
    style: (e.style as ArchEdge["style"]) || "flow",
  }))

  const rawBuckets = Array.isArray(payload.buckets)
    ? payload.buckets
    : Array.isArray(payload.triageBuckets)
      ? payload.triageBuckets
      : Array.isArray(raw.buckets)
        ? raw.buckets
        : []
  const buckets: TriageBucket[] = rawBuckets.map((b: Record<string, unknown>, idx: number) => ({
    id: String(b.id ?? `bucket-${idx + 1}`),
    title: String(b.title ?? `Bucket ${idx + 1}`),
    subtitle: typeof b.subtitle === "string" ? b.subtitle : undefined,
    tone: (b.tone as TriageBucket["tone"]) || "cyan",
  }))

  const rawTriageItems =
    Array.isArray(payload.items) && subtype === "triage"
      ? payload.items
      : Array.isArray(payload.triageItems)
        ? payload.triageItems
        : Array.isArray(raw.triageItems)
          ? raw.triageItems
          : []
  const triageItems: TriageItem[] = rawTriageItems.map((it: Record<string, unknown>, idx: number) => {
    const disp = it.disposition ?? it.status
    return {
      id: String(it.id ?? `ti-${idx + 1}`),
      title: String(it.title ?? `Item ${idx + 1}`),
      summary: typeof it.summary === "string" ? it.summary : undefined,
      ref: typeof it.ref === "string" ? it.ref : undefined,
      bucketId: String(
        it.bucket_id ?? it.bucketId ?? it.bucket ?? it.proposed_bucket_id ?? it.proposedBucketId ?? "unassigned",
      ),
      proposedBucketId:
        typeof (it.proposed_bucket_id ?? it.proposedBucketId) === "string"
          ? String(it.proposed_bucket_id ?? it.proposedBucketId)
          : undefined,
      disposition:
        disp === "active" || disp === "parked" || disp === "deferred" || disp === "removed" || disp === "done"
          ? disp
          : "active",
      tags: Array.isArray(it.tags) ? (it.tags as string[]) : undefined,
    }
  })

  const rawPhases = Array.isArray(payload.phases) ? payload.phases : Array.isArray(raw.phases) ? raw.phases : []
  const phases: TimelinePhase[] = rawPhases.map((ph: Record<string, unknown>, idx: number) => ({
    id: String(ph.id ?? `phase-${idx + 1}`),
    title: String(ph.title ?? `Phase ${idx + 1}`),
    window: String(ph.window ?? ""),
    subtitle: String(ph.subtitle ?? ""),
  }))

  const rawSteps =
    Array.isArray(payload.items) && subtype === "timeline"
      ? payload.items
      : Array.isArray(payload.steps)
        ? payload.steps
        : Array.isArray(payload.timelineSteps)
          ? payload.timelineSteps
          : Array.isArray(raw.timelineSteps)
            ? raw.timelineSteps
            : []
  const timelineSteps: TimelineStep[] = rawSteps.map((st: Record<string, unknown>, idx: number) => ({
    id: String(st.id ?? `ts-${idx + 1}`),
    title: String(st.title ?? `Step ${idx + 1}`),
    summary: String(st.summary ?? ""),
    ref: typeof st.ref === "string" ? st.ref : undefined,
    phaseId: String(st.phase_id ?? st.phaseId ?? st.phase ?? phases[0]?.id ?? "phase-1"),
    status:
      st.status === "planned" ||
      st.status === "in_progress" ||
      st.status === "done" ||
      st.status === "deferred" ||
      st.status === "parked"
        ? st.status
        : "planned",
    owner: typeof st.owner === "string" ? st.owner : undefined,
  }))

  // Keep unclassified items visible without moving them into a declared group.
  for (const item of triageItems) {
    if (!buckets.some((bucket) => bucket.id === item.bucketId))
      buckets.push({
        id: item.bucketId,
        title: item.bucketId === "unassigned" ? "Unassigned" : item.bucketId,
        tone: "cyan",
      })
  }
  for (const step of timelineSteps) {
    if (!phases.some((phase) => phase.id === step.phaseId))
      phases.push({
        id: step.phaseId,
        title: step.phaseId === "phase-1" ? "Unassigned" : step.phaseId,
        window: "",
        subtitle: "",
      })
  }
  return {
    id: String(raw.id ?? ""),
    title: String(raw.title ?? "Untitled Proposal"),
    summary: String(raw.summary ?? ""),
    subtype,
    status,
    author: String(raw.proposed_by ?? raw.author ?? "agent"),
    revision: Number(raw.rev ?? raw.revision ?? 1),
    updatedAt: String(raw.updated_at ?? raw.updatedAt ?? new Date().toISOString()),
    archNodes,
    archEdges,
    buckets,
    triageItems,
    phases,
    timelineSteps,
  }
}
