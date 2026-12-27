import type { ModuleAPI } from "@hollis-labs/surface-page/sdk"
import { useCallback, useEffect, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import type { Seat } from "./sources"

const choices = {
  owner: "Ask me",
  clarify: "Request options",
  digest: "Hold for digest",
}
type Choice = keyof typeof choices
type Sample = {
  id: number
  thread: string
  message: string
  observed: string
  excerpt: string
  position: number
  total: number
  proposal: Choice | "review"
  correction: Choice | ""
}
interface Review {
  revision: number
  origin: string
  since: string
  warning?: string
  samples: Sample[] | null
}

export function useShadow(api: ModuleAPI, enabled: boolean, agents: Seat[]) {
  const [target, open] = useState<Seat | null>(null)
  const [review, setReview] = useState<Review>()
  const [error, setError] = useState("")
  const [pending, setPending] = useState(false)
  const sequence = useRef(0)
  const run = useCallback(async (request: Promise<Review>, interactive = false) => {
    const id = ++sequence.current
    if (interactive) setPending(true)
    try {
      const data = await request
      if (sequence.current === id) {
        setReview(data)
        setError("")
      }
    } catch {
      if (sequence.current === id)
        setError("Could not refresh the pilot. Check the original thread. Direct delivery continues.")
    } finally {
      if (interactive) setPending(false)
    }
  }, [])
  const reload = useCallback(() => run(api.get<Review>("shadow")), [api, run])
  useEffect(() => {
    if (!enabled) {
      setReview(undefined)
      open(null)
      return
    }
    void reload()
    return () => {
      sequence.current++
    }
  }, [enabled, reload])
  const revision = review?.revision
  const active = review?.origin
  const name = agents.find((a) => a.seat === active)?.name ?? "Unavailable agent"
  useEffect(() => {
    if (!enabled || pending || revision === undefined) return
    const refresh = () =>
      active
        ? run(
            api.post<Review>("shadow/check", { revision }).catch(async () => {
              const latest = await api.get<Review>("shadow")
              if (latest.revision === revision) throw new Error("Source unavailable")
              return latest
            }),
          )
        : reload()
    const timer = window.setInterval(refresh, 30000)
    return () => window.clearInterval(timer)
  }, [active, revision, api, enabled, pending, run, reload])

  const change = (origin: string) => run(api.put<Review>("shadow", { revision, origin }), true)
  const correct = (id: number, correction: string) =>
    run(api.post<Review>("shadow/review", { revision, id, correction }), true)
  const content = target && (
    <Dialog
      open
      onOpenChange={(value) => {
        if (!value) open(null)
      }}
    >
      <DialogContent width="lg">
        <DialogHeader>
          <DialogTitle>Front desk · {target.name}</DialogTitle>
          <DialogDescription>
            Shadow checks {target.source.kind === "mail" ? "incoming mail" : "completed chat messages"} while Chat is
            open. It saves excerpts and suggestions privately. Nothing is sent or marked read.
          </DialogDescription>
        </DialogHeader>
        {error && <div role="alert">{error}</div>}
        {review && (
          <>
            <div className="flex flex-wrap items-center gap-2">
              {active ? (
                <>
                  <span className="min-w-0 flex-1 break-all type-label">Shadow · {name}</span>
                  <Button size="sm" variant="outline" disabled={pending} onClick={() => void change("")}>
                    Return to Direct
                  </Button>
                </>
              ) : (
                <Button size="sm" disabled={pending} onClick={() => void change(target.seat)}>
                  Start shadow
                </Button>
              )}
              <Button
                variant="ghost"
                size="sm"
                disabled={pending}
                onClick={() =>
                  void run(active ? api.post<Review>("shadow/check", { revision }) : api.get<Review>("shadow"), true)
                }
              >
                Refresh
              </Button>
            </div>
            <p className="type-meta text-muted-foreground">
              One agent at a time. Relay is unavailable during this trial.
            </p>
            {active === target.seat && (
              <>
                {review.warning && <p role="status">{review.warning}</p>}
                <p className="type-label">Latest proposals · {review.samples?.length ?? 0}</p>
                {!review.samples?.length && (
                  <p>Waiting for new messages. Earlier messages stay in their original thread.</p>
                )}
                {review.samples?.map((item) => (
                  <section key={item.id} className="flex flex-col gap-2 border-t pt-3">
                    <div className="break-all type-meta text-muted-foreground">
                      {new Date(item.observed).toLocaleString()} · {item.thread} · {item.message} · #{item.id}
                      {item.total > 1 && ` · Part ${item.position} of ${item.total}`}
                    </div>
                    <p className="whitespace-pre-wrap break-words">{item.excerpt}</p>
                    <p className="type-label">
                      Proposed ·{" "}
                      {item.proposal === "review"
                        ? "Check the complete request in the original thread"
                        : choices[item.proposal]}
                    </p>
                    {item.proposal === "clarify" && (
                      <p>What are the options, your recommendation and the main trade-off?</p>
                    )}
                    <fieldset className="flex flex-wrap gap-1" aria-label="Correct proposal">
                      {(Object.keys(choices) as Choice[]).map((choice) => (
                        <Button
                          key={choice}
                          variant="outline"
                          size="xs"
                          disabled={pending}
                          aria-pressed={item.correction === choice}
                          onClick={() => void correct(item.id, item.correction === choice ? "" : choice)}
                        >
                          {choices[choice]}
                        </Button>
                      ))}
                    </fieldset>
                    {item.correction && <p className="type-meta">Your choice · {choices[item.correction]}</p>}
                  </section>
                ))}
              </>
            )}
          </>
        )}
        {!review && <Button onClick={() => void reload()}>Retry</Button>}
      </DialogContent>
    </Dialog>
  )
  return { open, active, content, error, pending, name, stop: () => void change("") }
}
