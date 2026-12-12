/**
 * Check semantics: parsing a checker's verdict, validating it against what the
 * host can actually see, and turning a group of checks into one decision.
 *
 * The split is deliberate. The model classifies a failure into one of the causes
 * its check declares; this module is what maps that cause to a target and proves
 * the verdict is grounded in the artifacts. No provider, clock, or shell here, so
 * the rules are testable on their own
 * ([ADR 0009](../../docs/adr/0009-a-check-node-runs-its-checks-in-parallel.md)).
 * @module dsh-pipeline/check
 */

import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { CheckCause, ModelCheckSpec, TaskDefinition } from './types.ts'

/** Automatic returns a check node may make when its template authors none. */
export const CHECK_RETURN_DEFAULTS = {
  maxReturns: 2,
} as const

/** Largest return count a template may even express; the host ceiling lowers it further. */
export const CHECK_RETURN_LIMIT = 5

/** Longest text a verdict may carry into a record or a rerun brief. */
export const CHECK_TEXT_LIMIT = 2_000

/** Shortest quote that counts as evidence; shorter text proves nothing. */
export const CHECK_QUOTE_MIN = 8

/** Longest quote kept from a verdict. */
export const CHECK_QUOTE_LIMIT = 1_000

/** Which verifier a result came from. */
export type CheckKind = 'model' | 'script'

/** One artifact a fault was attributed to, with text copied from it. */
export type CheckEvidence = {
  readonly task: string
  readonly quote: string
}

/** What a model check must answer, once validated. */
export type ValidatedVerdict =
  | { readonly pass: true }
  | {
    readonly pass: false
    /** The declared cause that classified the failure. */
    readonly cause: string
    /** Where the work goes back to; `null` means "a person decides". */
    readonly target: string | null
    readonly reason: string
    readonly evidence: CheckEvidence
  }

/** One check's contribution to the group's decision. */
export type CheckResult =
  | { readonly index: number; readonly kind: CheckKind; readonly pass: true }
  | {
    readonly index: number
    readonly kind: CheckKind
    readonly pass: false
    readonly cause: string | null
    readonly target: string | null
    readonly reason: string
    readonly evidence?: CheckEvidence | undefined
    readonly exitCode?: number | undefined
    readonly stderrTail?: string | undefined
  }
  | {
    readonly index: number
    readonly kind: CheckKind
    /** The check could not deliver a verdict; this is not a rejection of the work. */
    readonly mechanical: string
  }

/** A check that rejected the work. */
export type FailingCheck = Extract<CheckResult, { pass: false }>

/** The group's decision, before the scheduler applies its budget. */
export type AggregateDecision =
  | { readonly kind: 'pass' }
  | { readonly kind: 'mechanical'; readonly problems: string[] }
  | {
    readonly kind: 'return'
    readonly target: string
    readonly feedback: string
    readonly findings: readonly FailingCheck[]
    readonly signature: string
  }
  | {
    readonly kind: 'escalate'
    readonly reason: 'unattributable'
    readonly feedback: string
    readonly findings: readonly FailingCheck[]
    readonly signature: string
  }

/** What a checker may send back, once the group has been aggregated. */
export type BudgetDecision = 'return' | 'budget' | 'repeated'

/** One earlier round, as the next checker reads it. */
export interface CheckHistoryEntry {
  readonly round: number
  /** Which checks failed, by kind and index. */
  readonly failed: readonly string[]
  readonly target: string | null
  readonly feedback: string
}

/** What validation needs to prove a verdict is grounded. */
export interface VerdictContext {
  /** The check being validated: its declared causes are the only legal labels. */
  readonly check: ModelCheckSpec
  /** Outputs the check was given, keyed by the dependency's recorded id. */
  readonly artifacts: ReadonlyMap<string, string>
  /** Every task this check may send work back to. */
  readonly ancestry: readonly string[]
}

/** A verdict before validation: whatever the child's text parsed to. */
export type ParsedVerdict =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly problem: string }

/** A validated verdict, or why it was refused. */
export type VerdictCheck =
  | { readonly ok: true; readonly verdict: ValidatedVerdict }
  | { readonly ok: false; readonly problem: string }

const VERDICT_KEYS = new Set(['pass', 'cause', 'evidence', 'reason'])

/**
 * Extract the one JSON object a model check owes.
 *
 * Raw JSON is the contract; a single fenced block is tolerated because models
 * wrap JSON often enough that refusing it would cost a whole extra round. Prose
 * around the object is refused: a checker that explains instead of answering has
 * not answered.
 * @param text - the child's final message.
 * @returns the parsed value, or why it could not be read.
 */
export function parseVerdict(text: string): ParsedVerdict {
  const trimmed = text.trim()
  if (trimmed === '') return { ok: false, problem: 'the check produced no verdict' }
  const candidates = [trimmed]
  const fenced = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed)
  if (fenced?.[1] !== undefined) candidates.push(fenced[1].trim())
  for (const candidate of candidates) {
    try {
      return { ok: true, value: JSON.parse(candidate) }
    } catch {
      // Try the next spelling; a plain object is still the common case.
    }
  }
  return { ok: false, problem: 'the verdict is not exactly one JSON object' }
}

/**
 * Validate a parsed verdict against the check's declaration and the artifacts.
 *
 * Everything here is something the host can verify for itself: the label is one
 * the author declared, the cited task is one the check was given, and the quote
 * actually occurs in that task's output. A verdict that fails any of these is
 * not a rejection of the work — it is a broken checker.
 * @param raw - the parsed value.
 * @param context - the check, the artifacts it saw, and its allowed targets.
 * @returns the verdict, or the first problem that makes it unusable.
 */
export function validateVerdict(raw: unknown, context: VerdictContext): VerdictCheck {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, problem: 'the verdict must be a JSON object' }
  }
  const object = raw as Record<string, unknown>
  const unknown = Object.keys(object).find(key => !VERDICT_KEYS.has(key))
  if (unknown !== undefined) return { ok: false, problem: `the verdict has an unknown field "${unknown}"` }
  if (typeof object.pass !== 'boolean') return { ok: false, problem: 'the verdict needs a boolean "pass"' }
  if (object.pass) {
    if (object.cause !== undefined) return { ok: false, problem: 'a passing verdict cannot carry a cause' }
    return { ok: true, verdict: { pass: true } }
  }
  if (typeof object.cause !== 'string' || object.cause.trim() === '') {
    return { ok: false, problem: 'a failing verdict needs a "cause" id from the check' }
  }
  const cause = context.check.causes.find(entry => entry.id === object.cause)
  if (cause === undefined) {
    return { ok: false, problem: `cause "${object.cause}" is not declared on this check` }
  }
  const target = cause.target
  if (target !== null && !context.ancestry.includes(target)) {
    return { ok: false, problem: `cause "${cause.id}" points at "${target}", which is not upstream of this check` }
  }
  const evidence = validateEvidence(object.evidence, context)
  if (!evidence.ok) return { ok: false, problem: evidence.problem }
  if (typeof object.reason !== 'string' || object.reason.trim() === '') {
    return { ok: false, problem: 'a failing verdict needs a "reason"' }
  }
  const reason = object.reason.trim()
  if (reason.length > CHECK_TEXT_LIMIT) {
    return { ok: false, problem: `the reason is longer than ${String(CHECK_TEXT_LIMIT)} characters` }
  }
  return {
    ok: true,
    verdict: { pass: false, cause: cause.id, target, reason, evidence: evidence.evidence },
  }
}

/**
 * Check the evidence object: a known artifact and a quote that is really there.
 * @param raw - the verdict's `evidence` field.
 * @param context - the visible artifacts.
 * @returns the normalized evidence, or why it does not ground the verdict.
 */
function validateEvidence(
  raw: unknown,
  context: VerdictContext,
): { readonly ok: true; readonly evidence: CheckEvidence } | { readonly ok: false; readonly problem: string } {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, problem: 'a failing verdict needs "evidence": { "task", "quote" }' }
  }
  const object = raw as Record<string, unknown>
  if (typeof object.task !== 'string' || object.task.trim() === '') {
    return { ok: false, problem: 'the evidence needs the id of the task it came from' }
  }
  const task = object.task.trim()
  const artifact = context.artifacts.get(task)
  if (artifact === undefined) {
    return { ok: false, problem: `the evidence cites "${task}", which this check was not given` }
  }
  if (typeof object.quote !== 'string' || object.quote.trim() === '') {
    return { ok: false, problem: 'the evidence needs a quote' }
  }
  const quote = collapse(object.quote)
  if (quote.length < CHECK_QUOTE_MIN) {
    return { ok: false, problem: `the quote is shorter than ${String(CHECK_QUOTE_MIN)} characters` }
  }
  if (quote.length > CHECK_QUOTE_LIMIT) {
    return { ok: false, problem: `the quote is longer than ${String(CHECK_QUOTE_LIMIT)} characters` }
  }
  if (!collapse(artifact).includes(quote)) {
    return { ok: false, problem: `the quote does not occur in "${task}"` }
  }
  return { ok: true, evidence: { task, quote } }
}

/**
 * Collapse whitespace so a quote matches the artifact it was copied from even
 * when the model re-wrapped the lines. Character content still has to match.
 * @param text - arbitrary text.
 * @returns the text with runs of whitespace reduced to one space.
 */
function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/**
 * Turn one group's results into a decision.
 *
 * Mechanical failures outrank everything: a group that could not judge has not
 * judged, and no amount of reading the other answers fixes that. A passing group
 * releases. Otherwise every failure is considered, not just the first: the target
 * is the one earliest in the graph, because fixing a root cause invalidates what
 * was derived from it anyway, and the rerun passes every other check again.
 * @param results - one entry per check, in declaration order.
 * @param levels - topological level of each task id; lower is earlier.
 * @returns the group's decision, before the budget is consulted.
 */
export function aggregateResults(
  results: readonly CheckResult[],
  levels: Readonly<Record<string, number>>,
): AggregateDecision {
  const mechanical = results.filter(result => 'mechanical' in result)
  if (mechanical.length > 0) {
    return {
      kind: 'mechanical',
      problems: mechanical.map(result => `check #${String(result.index)}: ${'mechanical' in result ? result.mechanical : ''}`),
    }
  }
  const failing = results.filter((result): result is FailingCheck => !('mechanical' in result) && !result.pass)
  if (failing.length === 0) return { kind: 'pass' }
  const unattributable = failing.filter(result => result.target === null)
  const signature = signatureOf(results)
  if (unattributable.length > 0) {
    return { kind: 'escalate', reason: 'unattributable', feedback: feedbackOf(failing), findings: failing, signature }
  }
  const ranked = [...failing].sort((left, right) => rank(left, levels) - rank(right, levels))
  const winner = ranked[0]
  if (winner === undefined || winner.target === null) {
    return { kind: 'escalate', reason: 'unattributable', feedback: feedbackOf(failing), findings: failing, signature }
  }
  return { kind: 'return', target: winner.target, feedback: feedbackOf(failing), findings: failing, signature }
}

/**
 * Order failing checks by how early their target sits in the graph, then by
 * declaration order so the answer never depends on completion order.
 * @param result - one failing check.
 * @param levels - topological level per task id.
 * @returns a comparable rank.
 */
function rank(result: FailingCheck, levels: Readonly<Record<string, number>>): number {
  const level = result.target === null ? Number.MAX_SAFE_INTEGER : levels[result.target] ?? Number.MAX_SAFE_INTEGER
  // Levels are small integers; declaration order breaks a tie without a second sort key.
  return level * 1_000 + result.index
}

/**
 * A stable description of a round's failures, used to notice that a rerun
 * changed nothing: the same checks failed against the same targets again.
 * @param results - the group's results.
 * @returns the signature, or an empty string when nothing failed.
 */
export function signatureOf(results: readonly CheckResult[]): string {
  return results
    .filter((result): result is FailingCheck => !('mechanical' in result) && !result.pass)
    .map(result => `${String(result.index)}:${result.target ?? 'null'}`)
    .sort()
    .join('|')
}

/**
 * Compose what the returned node is told went wrong.
 *
 * Every failing check contributes, not only the winner: the target may have to
 * satisfy more than one verifier, and hiding the others would send it back into
 * the same wall.
 * @param failing - the checks that rejected the work.
 * @returns one line per failure, with the grounded evidence when there is some.
 */
export function feedbackOf(failing: readonly FailingCheck[]): string {
  return failing.map(result => {
    const lines = [`check #${String(result.index)} (${result.kind}) failed: ${clip(result.reason)}`]
    if (result.cause !== null && result.cause !== undefined) lines.push(`cause: ${result.cause}`)
    if (result.evidence !== undefined) lines.push(`evidence in ${result.evidence.task}: "${clip(result.evidence.quote)}"`)
    if (result.exitCode !== undefined) lines.push(`exit code: ${String(result.exitCode)}`)
    if (result.stderrTail !== undefined && result.stderrTail.trim() !== '') lines.push(`stderr: ${clip(result.stderrTail)}`)
    return lines.join('\n')
  }).join('\n\n')
}

/**
 * Keep one field of a brief bounded.
 * @param text - arbitrary text.
 * @returns the text, shortened when it exceeds the catalog's limit.
 */
function clip(text: string): string {
  const trimmed = text.trim()
  return trimmed.length <= CHECK_TEXT_LIMIT ? trimmed : `${trimmed.slice(0, CHECK_TEXT_LIMIT)}… [truncated]`
}

/**
 * Decide whether a failing group may return work, or has to escalate.
 *
 * Repetition is checked before the budget on purpose: a round that would replay
 * the previous one exactly is not worth spending, even when budget remains.
 * @param returns - automatic returns this check node already made.
 * @param maxReturns - its resolved budget.
 * @param signature - this round's failure signature.
 * @param previous - the previous round's signature, when one was recorded.
 * @returns what to do next.
 */
export function budgetDecision(
  returns: number,
  maxReturns: number,
  signature: string,
  previous: string | undefined,
): BudgetDecision {
  if (previous !== undefined && previous !== '' && signature !== '' && signature === previous) return 'repeated'
  if (returns >= maxReturns) return 'budget'
  return 'return'
}

/**
 * Resolve a check node's return budget: the node's value, the host's ceiling, and
 * the largest count the schema can express.
 * @param authored - the node's `maxReturns`, when it declared one.
 * @param ceiling - the operator's cap.
 * @returns the effective budget.
 */
export function resolveReturnBudget(authored: number | undefined, ceiling: number): number {
  const value = authored ?? CHECK_RETURN_DEFAULTS.maxReturns
  return Math.max(0, Math.min(Math.trunc(value), ceiling, CHECK_RETURN_LIMIT))
}

/**
 * Render the message a model check's child receives.
 *
 * One JSON document, like a task prompt: the rubric, the cause list without its
 * targets (the checker classifies, the template routes), the artifacts under
 * review, and the exact answer shape. The history is what lets a checker say
 * "the same defect is still here" instead of repeating the previous round.
 * @param task - the check node.
 * @param check - the model check being run.
 * @param artifacts - outputs under review, keyed by their recorded ids.
 * @param history - earlier rounds of this check node.
 * @param params - the run's parameters.
 * @returns the prompt text.
 */
export function renderCheckPrompt(
  task: TaskDefinition,
  check: ModelCheckSpec,
  artifacts: ReadonlyMap<string, string>,
  history: readonly CheckHistoryEntry[],
  params?: JsonValue,
): string {
  return JSON.stringify({
    task: task.id,
    check: {
      rubric: check.rubric,
      causes: check.causes.map(cause => ({ id: cause.id, when: cause.when })),
    },
    input: {
      ...params === undefined ? {} : { params },
      artifacts: Object.fromEntries(artifacts),
    },
    ...history.length === 0 ? {} : { history },
    answer: {
      format: 'Reply with exactly one JSON object and nothing else.',
      shape: {
        pass: 'boolean',
        cause: 'string — required when pass is false; exactly one id from check.causes',
        evidence: {
          task: 'string — the artifact id the fault is in',
          quote: 'string — text copied verbatim from that artifact',
        },
        reason: 'string — what is wrong, in one or two sentences',
      },
    },
  }, null, 2)
}

/**
 * Look up a declared cause by id.
 * @param check - the check.
 * @param id - the cause id a verdict named.
 * @returns the cause, when declared.
 */
export function causeOf(check: ModelCheckSpec, id: string): CheckCause | undefined {
  return check.causes.find(cause => cause.id === id)
}
