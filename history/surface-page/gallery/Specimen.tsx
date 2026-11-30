/** The gallery's two layout pieces: a section with a title, and one labelled specimen. */
import { createContext, type ReactNode, useContext } from "react"
import { createPortal } from "react-dom"

/**
 * Which sections draw. In the Draft tab only the sections marked as a design job's draft
 * draw: those whose `draft` is the job given (or any marked one when no job is given).
 */
export const DraftFilter = createContext<{ only: boolean; job?: string }>({ only: false })

/**
 * One specimen on its own (SpecimenView): only the specimen with this id draws, into `target`.
 * Its section's other specimens draw nothing, and whatever else the section draws stays in a
 * hidden tree, so the specimen is alone on the page while keeping its section's state and context.
 */
export const SpecimenFocus = createContext<{ id: string; target: HTMLElement | null } | null>(null)

export function Section({
  title,
  about,
  draft,
  children,
}: {
  title: string
  about?: string
  /** The design job this section is the draft of (its id, e.g. "d_d065599e"): it shows in the Draft tab. */
  draft?: string
  children: ReactNode
}) {
  const filter = useContext(DraftFilter)
  const focus = useContext(SpecimenFocus)
  if (focus) return <>{children}</>
  if (filter.only && (!draft || (filter.job && draft !== filter.job))) return null
  return (
    <section className="flex flex-col gap-3" data-gallery-draft={draft}>
      <header>
        <h2 className="type-title">{title}</h2>
        {about && <p className="type-body text-muted-foreground">{about}</p>}
      </header>
      <div className="grid grid-cols-1 gap-3 @2xl:grid-cols-2">{children}</div>
    </section>
  )
}

/**
 * One specimen. `id` is its address, `<section>/<name>`, listed in the catalogue (catalogue.ts)
 * and written to the DOM as `data-gallery-specimen`; tools and SpecimenView find it by that.
 */
export function Specimen({
  id,
  label,
  wide,
  children,
}: {
  id: string
  label: string
  wide?: boolean
  children: ReactNode
}) {
  const focus = useContext(SpecimenFocus)
  if (focus) {
    if (focus.id !== id || !focus.target) return null
    return createPortal(
      <div data-gallery-specimen={id} className="flex min-w-0 flex-wrap items-center gap-2">
        {children}
      </div>,
      focus.target,
    )
  }
  return (
    <div
      data-gallery-specimen={id}
      className={`flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-background p-3 ${wide ? "@2xl:col-span-2" : ""}`}
    >
      <span className="type-label text-muted-foreground">{label}</span>
      <div className="flex min-w-0 flex-wrap items-center gap-2">{children}</div>
    </div>
  )
}
