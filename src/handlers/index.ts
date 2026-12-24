// The request handlers of the review, the risk analysis and the editor, registered by worker.ts's activate().
import type { OrcaWorkerApi } from 'orca/worker'
import { createHandlerKit, type HandlerContext } from './context.ts'
import { registerEditorHandlers } from './editor.ts'
import { registerReviewHandlers } from './review.ts'
import { registerRiskHandlers } from './risk.ts'

export type { HandlerContext } from './context.ts'

/** Registers the review, risk and editor handlers on `orca.panels`. */
export function registerRequestHandlers(orca: OrcaWorkerApi, context: HandlerContext): void {
  const kit = createHandlerKit(orca, context)
  registerReviewHandlers(orca, kit)
  registerRiskHandlers(orca, context, kit)
  registerEditorHandlers(orca, context, kit)
}
