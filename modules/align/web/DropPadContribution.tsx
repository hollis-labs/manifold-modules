import type { DesktopContributionProps } from "@hollis-labs/surface-page/sdk"
import { useCallback, useState } from "react"
import { createPortal } from "react-dom"
import {
  DropPadBarButton,
  type DropPadDock,
  DropPadOverlay,
  type DropPadStatus,
  loadDropPadPlace,
} from "./DropPadOverlay"

/** Align owns the pad, its toolbar status, persisted placement and strip dimensions. */
export function DropPadContribution({ toolbar, canvas, reserveInsets, ...props }: DesktopContributionProps) {
  const [status, setStatus] = useState<DropPadStatus>(() => {
    const place = loadDropPadPlace()
    return {
      hidden: place.hidden,
      open: !place.hidden && place.open,
      showing: !place.hidden,
      count: 0,
      title: "Scratch",
    }
  })
  const dock = useCallback(
    (edge: DropPadDock) => {
      reserveInsets(edge ? { [edge]: edge === "bottom" ? 202 : 312 } : {})
    },
    [reserveInsets],
  )
  return (
    <>
      {createPortal(<DropPadBarButton status={status} />, toolbar)}
      {createPortal(
        <DropPadOverlay {...props} canvas={canvas} onDockStripChange={dock} onStatusChange={setStatus} />,
        canvas,
      )}
    </>
  )
}
