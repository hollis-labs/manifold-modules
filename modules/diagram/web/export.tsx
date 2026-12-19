/**
 * Export: the diagram as a standalone SVG (the same drawing as on screen, its colours written
 * in) or as a PNG drawn from that SVG at 1, 2 or 3 times. Framed around what is drawn, with
 * room for an optional title and the legend; the background and the grid can be left out
 * (a transparent background for slides and documents).
 */
import { renderToStaticMarkup } from "react-dom/server"
import {
  type Diagram,
  type DiagramFrameOptions,
  DiagramGraphic,
  diagramFrame,
  type Palette,
} from "@/components/ui/diagram"

export type ExportOptions = DiagramFrameOptions

/** The drawing as SVG text, and its size in plane units. */
export function buildSvg(dia: Diagram, pal: Palette, o: ExportOptions): { svg: string; w: number; h: number } {
  const frame = diagramFrame(dia, o)
  const { w, h } = frame
  const body = renderToStaticMarkup(
    <DiagramGraphic dia={dia} pal={pal} frame={frame} uid="x" label={o.title || "Diagram"} />,
  )
  return { svg: `<?xml version="1.0" encoding="UTF-8"?>\n${body}\n`, w, h }
}

/** A PNG of the SVG at a scale (drawn by the browser from the SVG text). */
export function svgToPng(svg: string, w: number, h: number, scale: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => {
      const c = document.createElement("canvas")
      c.width = Math.round(w * scale)
      c.height = Math.round(h * scale)
      const g = c.getContext("2d")
      if (!g) return reject(new Error("No canvas to draw on."))
      g.scale(scale, scale)
      g.drawImage(img, 0, 0, w, h)
      c.toBlob((b) => (b ? resolve(b) : reject(new Error("The picture could not be made."))), "image/png")
    }
    img.onerror = () => reject(new Error("The drawing could not be read as a picture."))
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
  })
}

/** Hand the bytes to the browser as a download (the browser asks where, or puts it in Downloads). */
export function download(name: string, body: Blob | string, type: string) {
  const blob = typeof body === "string" ? new Blob([body], { type }) : body
  const url = URL.createObjectURL(blob)
  const a = document.createElement("a")
  a.href = url
  a.download = name
  document.body.appendChild(a)
  a.click()
  a.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000)
}
