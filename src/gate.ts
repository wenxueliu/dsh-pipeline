/**
 * The question a human gate asks.
 *
 * A gate is settled by a person, never by the model, so the decision goes
 * through the same user-questions seam the template review uses: the run parks,
 * the card appears in the Session that owns the run, and the answer lands
 * directly on the scheduler. The model is not in this loop at all — it may
 * still drive the same two decisions through `pipeline_run` when no card could
 * be shown, which is why "could not ask" must never mean "approved".
 *
 * Two questions, not one: the answer UI replaces a single-select choice with the
 * free-text field when a person types, so asking "which task" and "why" together
 * would lose the chosen task exactly when the reason matters most.
 * @module dsh-pipeline/gate
 */

import type { UserQuestions } from './confirm.ts'
import type { GateDecision, OpenGate } from './run.ts'

/** Option that releases the gated task. */
export const GATE_APPROVE_LABEL = 'Approve and continue'

/** Option that accepts work a check rejected, at an escalation gate. */
export const GATE_ACCEPT_LABEL = 'Accept the rejected work'

/** Question id for the decision itself. */
const DECISION_ID = 'pipeline-gate-decision'
/** Question id for the reason, which only a send-back needs. */
const REASON_ID = 'pipeline-gate-reason'

/** How many send-back targets one card offers; the tool path handles the rest. */
const TARGET_LIMIT = 10

/** What one gate question needs to run. */
export interface GateAskRequest {
  /** The gate the scheduler is holding. */
  gate: OpenGate
  /** Display names of the candidate targets, so the card reads as task titles. */
  titles: ReadonlyMap<string, string>
  /** Live agent that owns the run; the seam requires the exact live root. */
  agent: unknown
  /** Cancellation, so an aborted run does not leave a card behind. */
  signal?: AbortSignal | undefined
}

/**
 * Ask the user to settle one gate.
 *
 * @param questions - the seam, or undefined when the profile omits it.
 * @param request - the gate, its candidate targets, and the agent that owns the run.
 * @returns the decision, or `undefined` when no card could be shown, the person
 *   dismissed it, or a send-back arrived with no reason. An undefined answer
 *   leaves the gate open: the tool path can still settle it, and nothing is
 *   approved by default.
 */
export async function askGateDecision(
  questions: UserQuestions | undefined,
  request: GateAskRequest,
): Promise<GateDecision | undefined> {
  if (questions === undefined) return undefined
  const targets = request.gate.targets.slice(0, TARGET_LIMIT)
  const labelOf = (id: string): string => {
    const title = request.titles.get(id)
    return title === undefined || title.trim() === '' ? id : title
  }
  const sendBackOptions = targets
    .filter(id => id !== request.gate.taskId)
    .map(id => ({
      label: `Send back to “${labelOf(id)}”`,
      description: `Rerun \`${id}\` and everything downstream of it, then come back to this gate.`,
    }))
  const round = request.gate.round > 1 ? ` (round ${String(request.gate.round)})` : ''
  const escalated = request.gate.escalated === true
  const approveLabel = escalated ? GATE_ACCEPT_LABEL : GATE_APPROVE_LABEL
  const answer = await questions.ask({
    questions: [
      {
        id: DECISION_ID,
        header: 'Pipeline gate',
        question: escalated
          ? `The checks on “${labelOf(request.gate.taskId)}” rejected this work and the automatic return budget is spent. Accept it as it stands, or send it back?`
          : `Task “${labelOf(request.gate.taskId)}” is done${round} and the run is waiting for you. Continue, or send the work back?`,
        detail: renderGateDetail(request.gate, request.titles),
        options: [
          {
            label: approveLabel,
            description: escalated
              ? 'Accept the rejected work and release the tasks after this one.'
              : 'Release the tasks after this one; the run continues.',
          },
          ...sendBackOptions,
        ],
      },
      {
        id: REASON_ID,
        header: 'Reason',
        detail: sendBackOptions.length === 0
          ? 'Nothing upstream can take this work back. Approve, or dismiss this card and steer the conversation instead.'
          : 'Sending work back reruns the chosen task and every task after it in that branch, and gives the new attempt your reason.',
        question: sendBackOptions.length === 0
          ? 'There is nothing upstream to send this back to. If you are not approving, say what is missing in your own words.'
          : 'If you are sending the work back, what should change? Leave this empty to approve.',
        options: [{ label: 'Approving', description: 'Nothing to change; this card only asks for a reason when work goes back.' }],
      },
    ],
    ...request.agent === undefined ? {} : { agent: request.agent },
    ...request.signal === undefined ? {} : { signal: request.signal },
  })
  const decision = answer.answers.find(entry => entry.id === DECISION_ID)
  const reason = answer.answers.find(entry => entry.id === REASON_ID)
  if (decision === undefined) return undefined
  // An explicit approval is one exact label; a typed answer that bypasses the
  // options is not an approval, whatever it says.
  if (decision.selected.length === 1 && decision.selected[0] === approveLabel && decision.custom === undefined) {
    return { action: 'approve' }
  }
  const chosen = decision.selected[0]
  const feedback = (reason?.custom ?? '').trim()
  if (chosen === undefined) return undefined
  const target = targets.find(id => `Send back to “${labelOf(id)}”` === chosen)
  // A send-back with no reason is not a decision: the reviewer may still mean to
  // approve, and a reset with an empty brief wastes the rerun it triggers.
  if (target === undefined || feedback === '') return undefined
  return { action: 'return', target, feedback }
}

/**
 * Render the gated task's output as the card body.
 *
 * The person is being asked to judge this text, so it is shown as it was
 * recorded; an empty output says so rather than presenting a blank panel.
 * @param gate - the gate being settled.
 * @param titles - display names of the run's tasks.
 * @returns markdown starting with a `#` heading.
 */
function renderGateDetail(gate: OpenGate, titles: ReadonlyMap<string, string>): string {
  const title = titles.get(gate.taskId) ?? gate.taskId
  const lines = gate.escalated === true
    ? [`# ${title}`, `\`${gate.taskId}\` was rejected by its checks and the automatic return budget is spent. Its dependents have not started.`]
    : [`# ${title}`, `\`${gate.taskId}\` finished${gate.round > 1 ? ` round ${String(gate.round)}` : ''} and its dependents have not started.`]
  // Named before the output: "whose work am I approving" is the first question a
  // reviewer asks, and an unowned node says so rather than staying silent.
  lines.push('', gate.owner === undefined ? '**Owner.** not declared' : `**Owner.** ${gate.owner}`)
  lines.push('')
  if (gate.output.trim() === '') {
    lines.push('_The task recorded no output._')
  } else {
    lines.push(gate.output)
  }
  const upstream = gate.targets.filter(id => id !== gate.taskId)
  if (upstream.length > 0) {
    lines.push('')
    lines.push(`**Can be sent back to:** ${upstream.map(id => `\`${id}\``).join(', ')}. Sending work back reruns that task and every task downstream of it, and gives it your reason.`)
  }
  return lines.join('\n')
}
