import assert from "node:assert/strict"
import test from "node:test"
import {
  applyDropPadShowHideToggle,
  clampOpenPadPos,
  clampPuckPos,
  PUCK_OFFSET,
  parseDropPadPlace,
} from "./droppad-place.ts"

test("a fresh profile starts with the Drop Pad hidden (nothing on the desk)", () => {
  const fresh = parseDropPadPlace(null)
  assert.equal(fresh.hidden, true)
  assert.equal(fresh.open, true)
  assert.equal(fresh.dock, null)
  assert.equal(fresh.pos, null)
})

test("top bar icon and Ctrl+Alt+D show when hidden, and hide when open or minimised", () => {
  const fresh = parseDropPadPlace(null)
  // Hidden -> click top bar icon -> opens full pad
  const opened = applyDropPadShowHideToggle(fresh)
  assert.equal(opened.hidden, false)
  assert.equal(opened.open, true)

  // Minimise with "–" button on the pad -> leaves minimised puck, still showing
  const minimised = { ...opened, open: false }
  assert.equal(minimised.hidden, false)
  assert.equal(minimised.open, false)

  // Click top bar icon while minimised -> hides everything from the desk
  const hiddenFromMin = applyDropPadShowHideToggle(minimised)
  assert.equal(hiddenFromMin.hidden, true)

  // Click top bar icon again -> reopens the full pad where it was
  const reopened = applyDropPadShowHideToggle(hiddenFromMin)
  assert.equal(reopened.hidden, false)
  assert.equal(reopened.open, true)
})

test("minimised near the bottom-right corner, the pad reopens fully on screen and returns to its anchor on minimise", () => {
  // 1280x768 desk (800px window minus 32px top bar). Puck dragged to bottom-right: (x=1230, y=720).
  // Saved anchorPos stores { x: puckX - PUCK_OFFSET, y: puckY }.
  const anchorPos = { x: 1230 - PUCK_OFFSET, y: 720 }
  const puckBounds = { deskW: 1280, deskH: 768, elW: 42, elH: 34 }
  const openBounds = { deskW: 1280, deskH: 768, elW: 300, elH: 315 } // 199px pad + 116px drawer

  for (let i = 0; i < 5; i++) {
    const puckDrawn = clampPuckPos(anchorPos, puckBounds)
    assert.equal(puckDrawn.x, 1230)
    assert.equal(puckDrawn.y, 720)

    const openDrawn = clampOpenPadPos(anchorPos, openBounds)
    // Entire 300x315 pad + drawer fits inside 1280x768 with 8px margin:
    assert.equal(openDrawn.x + openBounds.elW <= openBounds.deskW - 8, true)
    assert.equal(openDrawn.y + openBounds.elH <= openBounds.deskH - 8, true)
    assert.equal(openDrawn.x, 968)
    assert.equal(openDrawn.y, 445)
  }
})

test("when the window becomes 200px shorter, an open pad near the bottom stays fully on screen", () => {
  const anchorPos = { x: 900, y: 420 }
  const initial = clampOpenPadPos(anchorPos, { deskW: 1280, deskH: 768, elW: 300, elH: 315 })
  assert.equal(initial.y, 420)

  const shorter = clampOpenPadPos(anchorPos, { deskW: 1280, deskH: 568, elW: 300, elH: 315 })
  assert.equal(shorter.y, 568 - 315 - 8)
  assert.equal(shorter.y + 315 <= 568 - 8, true)
})
