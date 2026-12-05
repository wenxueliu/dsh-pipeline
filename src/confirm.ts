/**
 * The blocking confirmation in front of a template create.
 *
 * A create is a durable, version-numbered act that every Session on the host can
 * then run, so it is never taken on the model's say-so alone: the tool body
 * pauses on the user-questions seam, presents the rendered draft as a
 * `plan-review` decision, and only the approval label commits. Choosing the
 * other option turns the refusal into the tool's own error, so the model
 * receives "the user asked for changes, here is their feedback" rather than a
 * silent success it might narrate as done.
 *
 * Failing to *ask* is never permission to proceed: a profile without the
 * user-questions service, a caller that is not a live root Agent, or a
 * dismissed panel all refuse the create.
 * @module dsh-pipeline/confirm
 */

import { PipelineError } from './errors.ts'

/** Option label that commits a create. */
export const APPROVE_LABEL = 'Create'
/** Option label that sends a draft back for revision. */
export const REVISE_LABEL = 'Keep editing'
/** Option label that commits an archive. */
export const ARCHIVE_LABEL = 'Archive'
/** Option label that refuses an archive. */
export const CANCEL_LABEL = 'Cancel'

/**
 * The two reviews this module can run.
 *
 * They differ in more than wording: a create offers "go back and edit" because a
 * draft can be improved, while a deletion is irreversible, so its second option
 * is a plain cancel. Keeping the labels per action is what stops one action's
 * answer from being read as the other's consent.
 */
export type ReviewAction = 'create' | 'archive'

/** One question id per action, so an answer can never be matched to the wrong review. */
const REVIEW_ID: Readonly<Record<ReviewAction, string>> = {
  create: 'pipeline-template-review',
  archive: 'pipeline-template-archive',
}

/** One question option, as the seam receives it. */
interface QuestionOption {
  label: string
  description?: string
}

/** One question, as the seam receives it. */
interface Question {
  id: string
  question: string
  detail: string
  header?: string
  options: QuestionOption[]
  intent?: unknown
}

/** One answer item, as the seam returns it. */
interface AnswerItem {
  id: string
  selected: string[]
  custom?: string
}

/** One answer batch, as the seam returns it. */
interface AnswerBatch {
  answers: AnswerItem[]
}

/**
 * The user-questions seam, structurally typed.
 *
 * Declared structurally rather than imported so the bundle composes in profiles
 * that omit the service: an absent service is a resolved `undefined` from
 * `ctx.get`, never a module-load failure.
 */
export interface UserQuestions {
  ask(request: { questions: Question[]; agent?: unknown; signal?: AbortSignal }): Promise<AnswerBatch>
}

/** What one review settled on. */
export interface ReviewOutcome {
  approved: boolean
  /** Free-form text the user typed instead of picking an option. */
  feedback?: string | undefined
}

/** What one review needs to run. */
export interface ReviewRequest {
  /** The draft's rendered summary, as the plan-review markdown body. */
  markdown: string
  /** Pipeline name, for the question text. */
  name: string
  /** What the draft becomes, for the question text: "version 2 of …" or "a new template". */
  target: string
  /** Live agent the review belongs to; the seam requires the exact live root. */
  agent: unknown
  /** Cancellation, so a cancelled turn does not leave a panel behind. */
  signal?: AbortSignal | undefined
}

/** The wording one action's review carries. */
interface ActionCopy {
  header: string
  /** Verb phrase the question opens with, e.g. `Create` or `Archive`. */
  verb: string
  /** Option that commits. */
  approve: string
  /** Option that refuses. */
  refuse: string
  approveDetail: string
  refuseDetail: string
}

const COPY: Readonly<Record<ReviewAction, ActionCopy>> = {
  create: {
    header: 'Pipeline review',
    verb: 'Create',
    approve: APPROVE_LABEL,
    refuse: REVISE_LABEL,
    approveDetail: 'Write it to the template catalog; new runs can use it.',
    refuseDetail: 'Nothing is written; the draft goes back for changes.',
  },
  archive: {
    header: 'Archive pipeline',
    verb: 'Archive',
    approve: ARCHIVE_LABEL,
    refuse: CANCEL_LABEL,
    approveDetail: 'Hide it from the catalog and refuse new runs. Nothing is deleted; unarchive restores it.',
    refuseDetail: 'Leave the template in the catalog.',
  },
}

/**
 * Ask the user to approve one durable change.
 * @param questions - the seam, or undefined when the profile omits it.
 * @param action - which review this is; it selects the wording and the id.
 * @param request - the draft's summary and the agent it belongs to.
 * @returns the outcome; `approved` is true only for an unambiguous approval.
 * @throws {@link PipelineError} `PIPELINE_CONFIRMATION_UNAVAILABLE` when no
 *   channel can ask, or the caller is not a live root Agent.
 */
export async function reviewDraft(
  questions: UserQuestions | undefined,
  action: ReviewAction,
  request: ReviewRequest,
): Promise<ReviewOutcome> {
  const copy = COPY[action]
  if (questions === undefined) {
    throw new PipelineError(
      `${copy.verb.toLowerCase()}ing a pipeline template needs the user's approval, but this profile has no user-questions channel to ask through. `
      + 'Ask the user to confirm in the conversation first.',
      'PIPELINE_CONFIRMATION_UNAVAILABLE',
    )
  }
  const id = REVIEW_ID[action]
  let answer: AnswerBatch
  try {
    answer = await questions.ask({
      questions: [{
        id,
        header: copy.header,
        question: `${copy.verb} ${request.target} “${request.name}”?`,
        detail: request.markdown,
        options: [
          { label: copy.approve, description: copy.approveDetail },
          { label: copy.refuse, description: copy.refuseDetail },
        ],
        // Presentation only: a capable UI draws this as a review decision instead
        // of a plain option list, and still answers with one of the labels above.
        intent: { kind: 'plan-review', approve: copy.approve },
      }],
      ...request.agent === undefined ? {} : { agent: request.agent },
      ...request.signal === undefined ? {} : { signal: request.signal },
    })
  } catch (cause: unknown) {
    throw new PipelineError(
      `the template change could not be shown for approval: ${messageOf(cause)}. `
      + 'Nothing was changed. Fix the cause, or ask the user in the conversation and retry.',
      'PIPELINE_CONFIRMATION_UNAVAILABLE',
      { cause },
    )
  }
  const item = answer.answers.find(entry => entry.id === id)
  if (item === undefined) {
    throw new PipelineError(
      'the template review returned no answer; nothing was changed.',
      'PIPELINE_CONFIRMATION_UNAVAILABLE',
    )
  }
  // Approval is one exact label and nothing else: a typed reply, a multi-select,
  // or the refusing option all mean "not now".
  const approved = item.custom === undefined && item.selected.length === 1 && item.selected[0] === copy.approve
  if (approved) return { approved: true }
  const feedback = item.custom ?? ''
  return { approved: false, ...feedback === '' ? {} : { feedback } }
}

/**
 * Turn a declined review into the tool failure the model must see.
 * @param feedback - free-form text the user typed instead of picking an option.
 * @returns the error to throw.
 */
export function declinedError(feedback: string | undefined): PipelineError {
  const reason = feedback === undefined || feedback === ''
    ? 'The user chose to keep editing; nothing was written. Revise the draft with what they asked for, preview it again, and create it once it is approved.'
    : `The user chose to keep editing and sent this feedback: ${feedback}\nNothing was written. Revise the draft accordingly, preview it again, and create it once it is approved.`
  return new PipelineError(reason, 'PIPELINE_CONFIRMATION_DECLINED')
}

/**
 * @param error - any thrown value.
 * @returns its message, never an empty string.
 */
function messageOf(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.trim() === '' ? 'no reason was reported' : message.trim()
}
