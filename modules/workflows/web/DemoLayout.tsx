import type { ReactNode } from "react"

export function Section({ title, about, children }: { title: string; about?: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-3">
      <header>
        <h2 className="type-title">{title}</h2>
        {about && <p className="type-body text-muted-foreground">{about}</p>}
      </header>
      <div className="grid grid-cols-1 gap-3 @2xl:grid-cols-2">{children}</div>
    </section>
  )
}

/**
 * A module demonstration retaining its address for developer inspection. These are not
 * registry component specimens and do not participate in Surface's gallery catalogue.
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
