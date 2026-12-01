import { classifyPriorResponse } from "@hollis-labs/surface-cards"
import { SendIcon } from "lucide-react"
import { type ComponentType, useEffect, useMemo, useState } from "react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { CardBody, CardFoot, CardFrame, CardStatus } from "@/components/ui/card-frame"
import { Input } from "@/components/ui/input"
import { detectRefs, type RefEntity } from "../cite/core/index"
import { canResolve, registry as citeRegistry, openCite } from "../cite/store"
import { CiteText } from "../cite/ui"
import { runCommand } from "../desk/store"
import type { CardProps } from "../sdk/types"
import { describeEntityCard, type EntityPresentation, entityPresentation, matchEntityKind } from "./entity-registry"
import type { CardRendererProps } from "./renderers"
import { isLive, isStale, lateOpen, loadDraft, saveDraft } from "./store"

export interface ModuleEntitySnapshot {
  id: string
  ref?: string
  entity_kind: string
  title: string
  subtitle?: string
  status?: string
  stage?: string
  summary?: string
  purpose?: string
  latest_activity?: string
  owner?: string
  host?: string
  model?: string
  task_id?: string
  progress?: { done: number; total: number }
  telemetry?: {
    cpu_pct?: number
    mem_pct?: number
    disk_pct?: number
    uptime?: string
    tokens_pct?: number
  }
  tags?: string[]
  relations?: { predicate: string; target: string }[]
  open_command?: { command: string; args?: Record<string, unknown> }
}

interface EntityOption {
  id: string
  label: string
  description?: string
}

function inferEntityKind(raw: Record<string, unknown>, cardKind?: string): string {
  if (typeof raw.entity_kind === "string") return matchEntityKind(raw.entity_kind) ?? raw.entity_kind
  if (cardKind && cardKind !== "entity") return cardKind
  const ref = typeof raw.ref === "string" ? raw.ref : typeof raw.id === "string" ? raw.id : ""
  return (
    matchEntityKind(ref) ??
    detectRefs(ref, citeRegistry, { skipCode: false }).find((hit) => hit.start === 0 && hit.end === ref.length)?.kind ??
    "entity"
  )
}

function normalizeEntityFromPayload(
  raw: Record<string, unknown>,
  fallbackTitle: string,
  cardKind?: string,
): ModuleEntitySnapshot {
  const ref = typeof raw.ref === "string" ? raw.ref : typeof raw.id === "string" ? raw.id : ""
  const eKind = inferEntityKind(raw, cardKind)
  const data = (raw.data && typeof raw.data === "object" ? raw.data : raw) as Record<string, unknown>

  const progressObj =
    data.progress && typeof data.progress === "object" ? (data.progress as Record<string, unknown>) : undefined
  const telemetryObj =
    data.telemetry && typeof data.telemetry === "object" ? (data.telemetry as Record<string, unknown>) : undefined

  return {
    id: typeof data.id === "string" ? data.id : ref,
    ref,
    open_command: raw.open_command as ModuleEntitySnapshot["open_command"],
    entity_kind: eKind,
    title: typeof data.title === "string" ? data.title : typeof data.name === "string" ? data.name : fallbackTitle,
    subtitle:
      typeof data.subtitle === "string" ? data.subtitle : typeof data.schema === "string" ? data.schema : undefined,
    status:
      typeof data.status === "string"
        ? data.status
        : typeof data.lifecycle === "string"
          ? data.lifecycle
          : typeof data.state === "string"
            ? data.state
            : "active",
    stage: typeof data.stage === "string" ? data.stage : undefined,
    summary: typeof data.summary === "string" ? data.summary : undefined,
    purpose: typeof data.purpose === "string" ? data.purpose : undefined,
    latest_activity: typeof data.latest_activity === "string" ? data.latest_activity : undefined,
    owner: typeof data.owner === "string" ? data.owner : undefined,
    host: typeof data.host === "string" ? data.host : undefined,
    model: typeof data.model === "string" ? data.model : undefined,
    task_id: typeof data.task_id === "string" ? data.task_id : undefined,
    progress: progressObj
      ? {
          done: typeof progressObj.done === "number" ? progressObj.done : 0,
          total: typeof progressObj.total === "number" ? progressObj.total : 1,
        }
      : undefined,
    telemetry: telemetryObj
      ? {
          cpu_pct: typeof telemetryObj.cpu_pct === "number" ? telemetryObj.cpu_pct : undefined,
          mem_pct: typeof telemetryObj.mem_pct === "number" ? telemetryObj.mem_pct : undefined,
          disk_pct: typeof telemetryObj.disk_pct === "number" ? telemetryObj.disk_pct : undefined,
          uptime: typeof telemetryObj.uptime === "string" ? telemetryObj.uptime : undefined,
          tokens_pct: typeof telemetryObj.tokens_pct === "number" ? telemetryObj.tokens_pct : undefined,
        }
      : undefined,
    tags: Array.isArray(data.tags) ? data.tags.map(String) : undefined,
    relations: Array.isArray(data.relations) ? (data.relations as { predicate: string; target: string }[]) : undefined,
  }
}

export interface EntityCardBodyProps {
  entity: ModuleEntitySnapshot
  onOpenEntity?: (entity: ModuleEntitySnapshot, target?: ModuleEntitySnapshot["open_command"]) => void
}

/** Build a module card renderer using the page's entity protocol and module-owned body. */
export function createEntityCardRenderer(presentation: EntityPresentation): ComponentType<CardProps> {
  const Renderer = (props: CardProps) => <EntityCardRenderer {...props} />
  describeEntityCard(Renderer, presentation)
  return Renderer
}

export function ModuleEntityCardBody(props: EntityCardBodyProps) {
  const Body = entityPresentation(props.entity.entity_kind)?.body
  if (Body) return <Body {...props} />
  return (
    <>
      <CardBody>{props.entity.title}</CardBody>
      {props.entity.summary && <CiteText text={props.entity.summary} />}
    </>
  )
}

export function EntityCardRenderer(props: Omit<CardProps, "api" | "desk">) {
  return <EntityCardShell {...(props as CardRendererProps)} />
}

/** Generic entity protocol: hydration, questions, late answers, drafts and dismissal. */
function EntityCardShell({ card, respond: send }: CardRendererProps) {
  const payload = (card.payload ?? {}) as Record<string, unknown>
  const late = lateOpen(card)
  const state = late ? "open" : classifyPriorResponse(card.status).kind
  const open = state === "open" || state === "pending"

  const initial = useMemo(() => {
    const raw = Array.isArray(card.payload?.entities)
      ? (card.payload.entities as Record<string, unknown>[])
      : [card.payload ?? {}]
    return raw.map((item) => normalizeEntityFromPayload(item, card.title || "Module Object", card.kind))
  }, [card.payload, card.title, card.kind])
  const [hydrated, setHydrated] = useState<{
    initial: ModuleEntitySnapshot[]
    entities: ModuleEntitySnapshot[]
  } | null>(null)
  const entities = hydrated?.initial === initial ? hydrated.entities : initial

  useEffect(() => {
    let live = true
    const abort = new AbortController()
    void Promise.all(
      initial.map(async (entity) => {
        if (!entity.ref || entity.summary || entity.purpose || !canResolve(entity.entity_kind)) return entity
        const id =
          detectRefs(entity.ref, citeRegistry, { skipCode: false }).find((hit) => hit.kind === entity.entity_kind)
            ?.canonical ?? entity.ref
        try {
          const response = await fetch(
            `/api/cite/resolve?kind=${encodeURIComponent(entity.entity_kind)}&id=${encodeURIComponent(id)}`,
            { signal: abort.signal },
          )
          if (!response.ok) return entity
          const result = (await response.json()) as { results: Record<string, RefEntity | null> }
          const hit = result.results[id]
          return hit
            ? {
                ...entity,
                title: hit.title || entity.title,
                subtitle: hit.subtitle || entity.subtitle,
                summary: hit.description || entity.summary,
                status: hit.status?.label || entity.status,
                open_command: hit.open ?? entity.open_command,
              }
            : entity
        } catch {
          return entity
        }
      }),
    ).then((next) => {
      if (live) setHydrated({ initial, entities: next })
    })
    return () => {
      live = false
      abort.abort()
    }
  }, [initial])

  const question = typeof payload.question === "string" ? payload.question : undefined
  const options = Array.isArray(payload.options) ? (payload.options as EntityOption[]) : []
  const isAnswerable = Boolean(question || options.length > 0 || card.blocking)
  const [otherText, setOtherText] = useState("")
  const [showOther, setShowOther] = useState(false)

  const handleOpenEntity = (
    e: ModuleEntitySnapshot,
    target = e.open_command ?? entityPresentation(e.entity_kind)?.open?.(e),
  ) => {
    if (target) void runCommand(target.command, target.args)
    else if (e.ref)
      openCite({
        kind: e.entity_kind,
        canonical:
          detectRefs(e.ref, citeRegistry, { skipCode: false }).find((h) => h.kind === e.entity_kind)?.canonical ??
          e.ref,
      })
  }

  return (
    <CardFrame
      data-slot="card-entity"
      title={card.title || entities[0]?.title || "Module Card"}
      meta={
        <>
          <Badge variant="outline" className="font-mono text-[10px]">
            {entities[0]?.entity_kind ?? "entity"}
          </Badge>
          <CardStatus state={state} />
        </>
      }
      footer={
        isAnswerable ? (
          <CardFoot
            state={state}
            stale={isStale(card.id)}
            allowOther={payload.allow_other !== false}
            onRespond={send}
            {...(isLive(card) ? { draft: loadDraft(card.id), onDraft: (d) => saveDraft(card.id, d) } : {})}
          >
            <div className="flex w-full flex-col gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                {(options.length > 0
                  ? options
                  : [
                      { id: "acknowledge", label: "Acknowledge" },
                      { id: "open", label: "Open in Module" },
                    ]
                ).map((opt) => (
                  <Button
                    key={opt.id}
                    size="sm"
                    variant={opt.id === "approve" || opt.id === "acknowledge" ? "default" : "outline"}
                    disabled={!open}
                    onClick={() => {
                      if (opt.id === "open" && entities[0]) handleOpenEntity(entities[0])
                      void send({
                        status: "submitted",
                        answers: [{ questionId: card.id, value: opt.id }],
                      })
                    }}
                  >
                    {opt.label}
                  </Button>
                ))}
                <Button size="sm" variant="ghost" disabled={!open} onClick={() => setShowOther((v) => !v)}>
                  Other…
                </Button>
              </div>
              {showOther && open && (
                <div className="flex items-center gap-1.5">
                  <Input
                    value={otherText}
                    onChange={(e) => setOtherText(e.target.value)}
                    placeholder="Other: tell the agent in your own words…"
                    className="h-7 text-xs"
                  />
                  <Button
                    size="xs"
                    disabled={!otherText.trim()}
                    onClick={() =>
                      void send({
                        status: "submitted",
                        answers: [{ questionId: card.id, value: "other", note: otherText.trim() }],
                      })
                    }
                  >
                    <SendIcon className="size-3" />
                    Send
                  </Button>
                </div>
              )}
            </div>
          </CardFoot>
        ) : open ? (
          // A card that only shows something (card_show) still leaves the Cards window when
          // the owner is done with it.
          <div data-slot="card-entity-done" className="flex w-full items-center justify-end">
            <Button size="xs" variant="ghost" onClick={() => void send({ status: "canceled" })}>
              Dismiss
            </Button>
          </div>
        ) : undefined
      }
    >
      {question && <CardBody className="font-medium text-foreground">{question}</CardBody>}
      <div className="flex flex-col gap-2">
        {entities.map((ent) => (
          <ModuleEntityCardBody key={ent.id} entity={ent} onOpenEntity={handleOpenEntity} />
        ))}
      </div>
    </CardFrame>
  )
}
