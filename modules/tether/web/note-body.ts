/**
 * A Tesseract note's body as its card and record show it. The note's title is drawn above the
 * body, so a first line that is a Markdown heading saying the same thing is not drawn again. Only
 * that: a first line that is ordinary text stays, even when the title was taken from it, and a
 * line indented four spaces is code, never a heading. Indentation and trailing spaces are kept
 * everywhere (code, line breaks); only blank lines around the text are dropped.
 */

/** The text of a Markdown ATX heading ("# Title", "## Title ##"), or null for any other line. */
export function headingText(line: string | undefined): string | null {
  const m = /^ {0,3}#{1,6}[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/.exec(line ?? "")
  return m ? m[1].trim() : null
}

/** The lines without a first line that is a heading equal to the title. */
export function withoutTitleHeading(lines: readonly string[], title: string | undefined): string[] {
  const out = [...lines]
  const t = title?.trim()
  if (t && headingText(out[0]) === t) out.shift()
  return out
}

/** The lines without the blank lines before and after the text; each line as it is. */
export function blankTrimmed(lines: readonly string[]): string[] {
  let start = 0
  let end = lines.length
  while (start < end && lines[start].trim() === "") start++
  while (end > start && lines[end - 1].trim() === "") end--
  return lines.slice(start, end)
}

/** A note's text below its title: from its lines, a first heading equal to the title dropped. */
export function noteText(lines: readonly string[], title: string | undefined): string {
  return blankTrimmed(withoutTitleHeading(blankTrimmed(lines), title)).join("\n")
}

/** The note's own tab in its record: always there, named by its kind, its body below the title. */
export function noteTab(body: string | undefined, title: string | undefined, kind: string | undefined) {
  const text = noteText((body ?? "").replace(/\r\n/g, "\n").split("\n"), title)
  return {
    id: "note",
    title: kind || "Note",
    visual: { type: "markdown" as const, text: text || "_This note has no text beyond its title._" },
  }
}
