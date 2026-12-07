/**
 * Failure classification: the small taxonomy of ways one attempt can fail that
 * this host can actually observe.
 *
 * A kind is only declared when the scheduler can see it for itself. harness_framework's
 * six-kind taxonomy assumes a control plane that watches fan-outs and evaluators;
 * this host has neither, so three of its kinds would be guesses
 * ([ADR 0006](../../docs/adr/0006-classify-only-observable-failures.md)). Everything
 * here is pure: the caller owns the retry policy, which reads {@link FailureEnvelope.retryable}
 * instead of parsing messages.
 * @module dsh-pipeline/failure
 */

/** Every failure kind this host can distinguish. */
export const FAILURE_KINDS = ['HARD', 'SILENT', 'CASCADE', 'LOOP'] as const

/** One failure kind. */
export type FailureKind = typeof FAILURE_KINDS[number]

/** How badly the run was hurt, loosest to worst. */
export const FAILURE_SEVERITIES = ['LOW', 'MEDIUM', 'HIGH'] as const

/** One failure severity. */
export type FailureSeverity = typeof FAILURE_SEVERITIES[number]

/** The classified record of one failed attempt. */
export interface FailureEnvelope {
  kind: FailureKind
  severity: FailureSeverity
  /** Whether another attempt could plausibly succeed. */
  retryable: boolean
  /** Human-readable reason, as the provider or the scheduler reported it. */
  message: string
  /** Which attempt failed, 1-based. */
  attempt: number
  /** Epoch milliseconds the failure was observed. */
  observedAt: number
  /** Structured evidence the scheduler could see, never free text it invented. */
  evidence?: Record<string, string> | undefined
  /** Task ids whose failure caused this one, for `CASCADE` and `LOOP`. */
  causedBy?: string[] | undefined
}

/** A runtime this host cannot honour: the task must not be retried as it stands. */
export const RUNTIME_UNAVAILABLE = 'runtime-unavailable'
/** The attempt's own wall-clock deadline expired. */
export const TIMEOUT = 'timeout'
/** The run was aborted while the attempt was in flight. */
export const ABORTED = 'aborted'
/** The child Session settled without any text on a task that declared an output. */
export const EMPTY_OUTPUT = 'empty-output'
/** The activation or the child stopped with an error. */
export const CHILD_ERROR = 'child-error'

/** What the scheduler knows about one attempt that did not produce an output. */
export interface AttemptFailureInput {
  /** The reason the attempt produced no output, as the executor reported it. */
  readonly message: string
  /** Stable evidence code, when the executor could name one. */
  readonly reason?: string | undefined
  /** Whether the task declared an expected output. */
  readonly expectsOutput: boolean
  /** 1-based attempt number. */
  readonly attempt: number
  /** Clock at observation. */
  readonly at: number
  /** Whether the attempt's own timeout fired rather than the run's abort. */
  readonly timedOut?: boolean | undefined
}

/**
 * Classify one failed attempt.
 *
 * The order matters: a runtime the host cannot honour outranks a timeout, because
 * no amount of retrying fixes a missing provider, and a timeout outranks the child's
 * own message, because a timed-out child may have reported an unrelated mid-stream
 * error before the deadline fired.
 * @param input - what the scheduler observed about the attempt.
 * @returns the envelope the run records and the retry policy reads.
 */
export function classifyFailure(input: AttemptFailureInput): FailureEnvelope {
  const base = { message: input.message, attempt: input.attempt, observedAt: input.at }

  if (input.reason === RUNTIME_UNAVAILABLE) {
    return { ...base, kind: 'HARD', severity: 'HIGH', retryable: false, evidence: { reason: RUNTIME_UNAVAILABLE } }
  }
  if (input.timedOut === true || input.reason === TIMEOUT) {
    return { ...base, kind: 'HARD', severity: 'HIGH', retryable: true, evidence: { reason: TIMEOUT } }
  }
  // An abort is not this task's failure; retrying it would fight the operator.
  if (input.reason === ABORTED) {
    return { ...base, kind: 'HARD', severity: 'HIGH', retryable: false, evidence: { reason: ABORTED } }
  }
  // Only a task that promised an artifact is wrong to say nothing.
  if (input.reason === EMPTY_OUTPUT && input.expectsOutput) {
    return { ...base, kind: 'SILENT', severity: 'MEDIUM', retryable: true, evidence: { reason: EMPTY_OUTPUT } }
  }
  return {
    ...base,
    kind: 'HARD',
    severity: 'HIGH',
    retryable: true,
    ...input.reason === undefined ? {} : { evidence: { reason: input.reason } },
  }
}

/**
 * Classify a task that never ran because a dependency failed (or the run was aborted).
 * @param message - the skip reason recorded for the task.
 * @param failedTaskId - the dependency whose failure caused it, absent on an abort.
 * @param at - clock at observation.
 * @returns the envelope, which is never retryable: the task itself did nothing wrong.
 */
export function cascadeFailure(message: string, failedTaskId: string | undefined, at: number): FailureEnvelope {
  return {
    kind: 'CASCADE',
    severity: 'LOW',
    retryable: false,
    message,
    attempt: 0,
    observedAt: at,
    ...failedTaskId === undefined ? {} : { causedBy: [failedTaskId] },
  }
}

/**
 * Summarize the end of a retried task: the attempts are spent.
 * @param last - the final attempt's envelope.
 * @param attempts - how many attempts were used.
 * @returns a `LOOP` envelope that points back at the failure that ended the loop.
 */
export function loopFailure(last: FailureEnvelope, attempts: number): FailureEnvelope {
  return {
    kind: 'LOOP',
    severity: 'HIGH',
    retryable: false,
    message: `gave up after ${String(attempts)} attempt${attempts === 1 ? '' : 's'}: ${last.message}`,
    attempt: attempts,
    observedAt: last.observedAt,
    evidence: { reason: 'attempts-exhausted', lastKind: last.kind },
  }
}

/**
 * Whether an envelope's kind means the task's own work failed, as opposed to the
 * task never getting a chance to run.
 * @param envelope - the envelope.
 * @returns true for `HARD`, `SILENT`, and `LOOP`.
 */
export function isTaskFailure(envelope: FailureEnvelope): boolean {
  return envelope.kind !== 'CASCADE'
}

/**
 * Clamp an envelope's message to the catalog's per-task text limit.
 * @param envelope - the envelope to bound.
 * @returns the envelope with a shortened message, or the input when it already fits.
 */
export function clampFailure(envelope: FailureEnvelope, limit: number): FailureEnvelope {
  if (envelope.message.length <= limit) return envelope
  return { ...envelope, message: `${envelope.message.slice(0, limit)}\n… [truncated]` }
}
