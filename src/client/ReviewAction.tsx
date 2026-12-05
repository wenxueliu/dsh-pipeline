/**
 * The extra action the pipeline review adds beside the plan-review decision.
 *
 * The composer's review card renders the draft as markdown: a task table reads
 * well there, but a task *graph* does not. This entry adds one button that
 * opens the graph of the same draft in the right sidebar, and it stays out of
 * the way on reviews that are not pipeline drafts — the plan-mode review also
 * occupies this slot, and its plan has no staged graph to draw.
 * @module dsh-pipeline/client/ReviewAction
 */

import { IconChecklistOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PlanReviewActionInjected } from './contract.ts'

/** The value of a `plan-review` question id that this bundle asked for. */
const REVIEW_ID = 'pipeline-template-review'

/** What the slot owner passes for one review. */
interface ReviewProps {
  /** The narrowed review: the reviewed question's id, text, and markdown body. */
  review: { id: string; question: string; plan: string }
  /** Stable identity of the pending request, for keys and DOM attributes. */
  requestKey: string
  /** This bundle's translator. */
  t: (key: 'preview.openGraph') => string
}

/** Props the slot runtime composes for this entry. */
export type ReviewActionProps = ReviewProps & PlanReviewActionInjected

/**
 * Render the graph opener, or nothing for a review this bundle did not ask for.
 * @param props - the review under display and this bundle's navigation.
 * @returns the button, or null.
 */
export function ReviewAction({ review, requestKey, openPreview, t }: ReviewActionProps) {
  // Another domain's review (plan mode's own) shares this slot; only the pipeline
  // draft has a staged graph behind it, and offering the button for anything else
  // would open an empty tab.
  if (review.id !== REVIEW_ID) return null
  return (
    <button
      type="button"
      className="dsh-pipeline-reviewAction"
      data-pipeline-review={requestKey}
      onClick={openPreview}
    >
      <IconChecklistOutlineRegular size={14} aria-hidden />
      {t('preview.openGraph')}
    </button>
  )
}
