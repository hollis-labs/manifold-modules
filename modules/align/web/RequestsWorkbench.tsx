import { moduleApi, type ViewProps } from "@hollis-labs/surface-page/sdk"
import { AlignWorkbench } from "./AlignWorkbench"

/** Temporary Requests composition until request-source adapters own this binding. */
export function AlignWorkbenchInRequests(props: ViewProps) {
  return <AlignWorkbench {...props} api={moduleApi("align")} />
}
