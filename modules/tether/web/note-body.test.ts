import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { headingText, noteTab, noteText, withoutTitleHeading } from "./note-body.ts"

describe("a note's body below its title", () => {
  it("a one-paragraph note keeps its paragraph and its tab, though its title is that line", () => {
    const tab = noteTab("Keep this paragraph.", "Keep this paragraph.", "Note")
    assert.deepEqual(tab, { id: "note", title: "Note", visual: { type: "markdown", text: "Keep this paragraph." } })
  })
  it("a two-paragraph note keeps its first instruction", () => {
    const body = "Run the first step before anything else.\n\nThen check the result."
    const tab = noteTab(body, "Run the first step before anything else.", "Handoff")
    assert.equal(tab.title, "Handoff")
    assert.equal(tab.visual.text, body)
  })
  it("a first heading equal to the title is not drawn twice", () => {
    assert.equal(noteTab("# Sample note\n\n- point", "Sample note", "Handoff").visual.text, "- point")
    assert.equal(noteTab("## Sample note ##\n\nText", "Sample note", undefined).visual.text, "Text")
  })
  it("a heading that says something else stays", () => {
    assert.equal(noteTab("# Background\n\nText", "Sample note", "Note").visual.text, "# Background\n\nText")
  })
  it("a note that is only its title heading still has its tab", () => {
    const tab = noteTab("# Sample note", "Sample note", "Design")
    assert.equal(tab.title, "Design")
    assert.match(tab.visual.text, /no text beyond its title/)
    assert.equal(noteTab(undefined, "Sample note", "").title, "Note")
  })
  it("the card's preview lines follow the same rule", () => {
    assert.deepEqual(withoutTitleHeading(["Keep this paragraph.", ""], "Keep this paragraph."), [
      "Keep this paragraph.",
      "",
    ])
    assert.deepEqual(withoutTitleHeading(["# Sample note", "", "- point"], "Sample note"), ["", "- point"])
  })
  it("reads only Markdown headings", () => {
    assert.equal(headingText("# Title"), "Title")
    assert.equal(headingText("   ### Title  ###  "), "Title")
    for (const line of ["Title", "#Title", "    # indented code", "#hashtag text", undefined])
      assert.equal(headingText(line), null, String(line))
  })
  it("an indented code line is never a heading, and keeps its indentation", () => {
    // As the Go producer titles it now: the code line itself, "#" and all.
    const one = noteTab("    # Keep this code", "# Keep this code", "Handoff")
    assert.equal(one.visual.text, "    # Keep this code")
    const two = noteTab("    # Keep this code\n    more code", "# Keep this code", "Handoff")
    assert.equal(two.visual.text, "    # Keep this code\n    more code")
    // Even were the title the heading's text, code is not stripped.
    assert.equal(
      noteTab("    # Keep this code\n    more code", "Keep this code", "").visual.text,
      "    # Keep this code\n    more code",
    )
  })
  it("blank lines around the text go; indentation and line-break spaces stay", () => {
    assert.equal(noteText(["", "  ", "    code", "line  ", "", ""], undefined), "    code\nline  ")
    assert.equal(noteText(["# Sample note", "", "    code"], "Sample note"), "    code")
    assert.equal(noteTab("\r\n# Sample note\r\n\r\n    code\r\n", "Sample note", "").visual.text, "    code")
  })
})
