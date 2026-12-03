import { formatHumanObjectName, humanizePredicate } from "./overlay"
import type { Brief, Edge } from "./types"
import { getKindMeta } from "./types"

/**
 * Interactive SVG Knowledge Graph Constellation visualizer for the active record and its 1-hop / 2-hop neighborhood.
 */
export function KnowledgeGraphCanvas({
  center,
  outgoing,
  incoming,
  catalogById,
  onSelectId,
}: {
  center: Brief
  outgoing: Edge[]
  incoming: Edge[]
  catalogById: Map<string, Brief>
  onSelectId: (id: string) => void
}) {
  // Build unique neighbor nodes around the center node
  const neighbors: {
    slot: string
    id: string
    name: string
    kind: string
    predicate: string
    direction: "out" | "in" | "both"
    status?: string
    angle: number
    radius: number
  }[] = []

  const seen = new Map<string, { predicate: string; direction: "out" | "in" | "both"; status?: string }>()
  for (const e of outgoing) {
    const targetId = e.relation.to.id
    if (targetId === center.id) continue
    seen.set(targetId, { predicate: e.relation.type, direction: "out", status: e.relation.status })
  }
  for (const e of incoming) {
    const sourceId = e.relation.from.id
    if (sourceId === center.id) continue
    const prev = seen.get(sourceId)
    if (prev) {
      seen.set(sourceId, {
        predicate: `${prev.predicate} / ${e.inverse || e.relation.type}`,
        direction: "both",
        status: prev.status || e.relation.status,
      })
    } else {
      seen.set(sourceId, {
        predicate: e.inverse || `${e.relation.type} (in)`,
        direction: "in",
        status: e.relation.status,
      })
    }
  }

  const entries = [...seen.entries()].slice(0, 14)
  const total = Math.max(entries.length, 1)
  entries.forEach(([nodeId, info], idx) => {
    const b = catalogById.get(nodeId)
    const kind = b?.kind ?? (nodeId.includes(":") ? nodeId.split(":")[0] : "record")
    const name = formatHumanObjectName(nodeId, catalogById)
    const angle = (idx / total) * Math.PI * 2 - Math.PI / 2
    const radius = entries.length > 7 ? (idx % 2 === 0 ? 155 : 215) : 175
    neighbors.push({
      slot: `node-${nodeId}`,
      id: nodeId,
      name,
      kind,
      predicate: humanizePredicate(info.predicate),
      direction: info.direction,
      status: info.status,
      angle,
      radius,
    })
  })

  const cx = 360
  const cy = 230

  const colorForKind = (k: string) => {
    if (k === "agency" || k === "project") return "text-chart-2"
    if (k === "workstream" || k === "correlation" || k === "config") return "text-chart-4"
    if (k === "service" || k === "host" || k === "mcp_server") return "text-chart-5"
    return "text-chart-3"
  }

  const centerColor = colorForKind(center.kind)

  return (
    <div className="relative flex flex-col overflow-hidden rounded-lg border border-border bg-background">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/20 px-4 py-2">
        <div className="flex items-center gap-2">
          <span className="size-2 rounded-full bg-chart-2" />
          <span className="type-chrome tracking-wider text-foreground uppercase">
            Knowledge Graph Constellation · {center.name}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-3 type-label text-muted-foreground">
          <span className="inline-flex items-center gap-1">
            <span className="size-2 rounded-full bg-chart-2" /> Portfolio
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="size-2 rounded-full bg-chart-4" /> Execution & Correlation
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="size-2 rounded-full bg-chart-5" /> Infrastructure
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="size-2 rounded-full bg-chart-3" /> Agent Fabric & Docs
          </span>
        </div>
      </div>

      <div className="relative flex items-center justify-center p-2">
        <svg viewBox="0 0 720 460" className="h-[26rem] w-full max-w-4xl select-none" aria-hidden="true">
          <defs>
            <radialGradient className={centerColor} id="regGraphGlow" cx="50%" cy="50%" r="50%">
              <stop offset="0%" stopColor="currentColor" stopOpacity="0.16" />
              <stop offset="70%" stopColor="currentColor" stopOpacity="0.03" />
              <stop offset="100%" stopColor="currentColor" stopOpacity="0" />
            </radialGradient>
          </defs>

          {/* Subtle orbital rings */}
          <circle cx={cx} cy={cy} r="235" fill="url(#regGraphGlow)" />
          <circle
            cx={cx}
            cy={cy}
            r="175"
            fill="none"
            className="stroke-border-raised"
            strokeWidth="1"
            strokeDasharray="3 5"
            strokeOpacity="0.55"
          />
          <circle
            cx={cx}
            cy={cy}
            r="105"
            fill="none"
            className="stroke-border-raised"
            strokeWidth="1"
            strokeDasharray="2 4"
            strokeOpacity="0.35"
          />

          {/* Edges from center to neighbors */}
          {neighbors.map((n) => {
            const nx = cx + Math.cos(n.angle) * n.radius
            const ny = cy + Math.sin(n.angle) * n.radius
            const mx = (cx + nx) / 2
            const my = (cy + ny) / 2
            const col = colorForKind(n.kind)
            return (
              <g key={`edge-${n.slot}`} className={col}>
                <line
                  x1={cx}
                  y1={cy}
                  x2={nx}
                  y2={ny}
                  stroke="currentColor"
                  strokeWidth={n.status === "proposed" ? "1.2" : "1.6"}
                  strokeOpacity={n.status === "proposed" ? "0.45" : "0.65"}
                  strokeDasharray={n.status === "proposed" ? "4 3" : undefined}
                />
                <rect
                  x={mx - 42}
                  y={my - 9}
                  width="84"
                  height="17"
                  rx="4"
                  className="fill-card"
                  fillOpacity="0.9"
                  stroke="currentColor"
                  strokeWidth="0.7"
                  strokeOpacity="0.45"
                />
                <text x={mx} y={my + 3} textAnchor="middle" className="fill-muted-foreground type-meta">
                  {n.predicate.length > 14 ? `${n.predicate.slice(0, 13)}…` : n.predicate}
                </text>
              </g>
            )
          })}

          {/* Neighbor nodes */}
          {neighbors.map((n) => {
            const nx = cx + Math.cos(n.angle) * n.radius
            const ny = cy + Math.sin(n.angle) * n.radius
            const col = colorForKind(n.kind)
            const meta = getKindMeta(n.kind)
            return (
              <g
                key={n.slot}
                className={`cursor-pointer transition-opacity hover:opacity-90 ${col}`}
                onClick={() => onSelectId(n.id)}
              >
                <circle cx={nx} cy={ny} r="24" className="fill-well" stroke="currentColor" strokeWidth="1.6" />
                <circle cx={nx} cy={ny} r="19" fill="currentColor" fillOpacity="0.12" />
                <text x={nx} y={ny - 2} textAnchor="middle" fill="currentColor" className="type-meta">
                  {meta.label.toUpperCase()}
                </text>
                <text x={nx} y={ny + 8} textAnchor="middle" className="fill-foreground type-meta">
                  {n.direction === "out" ? "→ out" : n.direction === "in" ? "← in" : "↔ bi"}
                </text>
                <rect
                  x={nx - 62}
                  y={ny + 27}
                  width="124"
                  height="18"
                  rx="4"
                  className="fill-card"
                  fillOpacity="0.88"
                  stroke="currentColor"
                  strokeWidth="0.7"
                  strokeOpacity="0.4"
                />
                <text x={nx} y={ny + 39} textAnchor="middle" className="fill-foreground type-meta">
                  {n.name.length > 18 ? `${n.name.slice(0, 17)}…` : n.name}
                </text>
              </g>
            )
          })}

          {/* Center active node */}
          <g className={centerColor}>
            <circle cx={cx} cy={cy} r="44" className="fill-card" stroke="currentColor" strokeWidth="2.2" />
            <circle cx={cx} cy={cy} r="37" fill="currentColor" fillOpacity="0.15" />
            <text x={cx} y={cy - 10} textAnchor="middle" fill="currentColor" className="type-meta">
              {center.kind.toUpperCase()}
            </text>
            <text x={cx} y={cy + 5} textAnchor="middle" className="fill-foreground type-meta">
              {center.name.length > 14 ? `${center.name.slice(0, 13)}…` : center.name}
            </text>
            <text x={cx} y={cy + 19} textAnchor="middle" className="fill-muted-foreground type-meta">
              {neighbors.length} linked
            </text>
          </g>
        </svg>
      </div>
    </div>
  )
}
