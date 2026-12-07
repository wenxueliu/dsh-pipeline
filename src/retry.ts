/**
 * Retry policy: how many attempts a task may use, and how long to wait between them.
 *
 * The policy is authored data — it lives on the template version's `defaults` or on
 * the task itself — because "this node flakes and should be tried twice" is a
 * property of the SOP, not of one run. It is **opt-in**: an absent policy means one
 * attempt, which is exactly what every template written before this existed expects
 * ([ADR 0004](../../docs/adr/0004-retry-is-a-policy-on-attempts-inside-a-task.md)).
 *
 * The plugin config only caps it. A template may ask for more attempts than the
 * operator allows; the operator's ceiling wins, so a durable template cannot spend
 * more of this host's budget than its owner permitted.
 *
 * Pure: no clock, no waiting. The caller injects both.
 * @module dsh-pipeline/retry
 */

import type { FailureEnvelope } from './failure.ts'

/**
 * The retry knobs as authored. Every field is optional: a version that only wants
 * "try twice" leaves the waiting to the host's defaults, which keeps the authoring
 * surface small and the host's ceiling in charge of the rest.
 */
export interface RetryPolicy {
  /** Total attempts allowed, including the first; 1 means no retry. */
  maxAttempts?: number | undefined
  /** Base wait before attempt N (N ≥ 2), doubled each time up to {@link maxBackoffMs}. */
  backoffMs?: number | undefined
  /** Cap on any single wait. */
  maxBackoffMs?: number | undefined
}

/** The operator's ceiling on every template's policy. */
export interface RetryCeiling {
  /** Hard cap on `maxAttempts`, whatever the template asks for. */
  maxAttempts: number
  /** Hard cap on a single wait. */
  maxBackoffMs: number
}

/** Defaults for anything the author left unset. */
export const RETRY_DEFAULTS = {
  /** No retry unless asked for. */
  maxAttempts: 1,
  /** A short pause first: most transient failures are gone by the next attempt. */
  backoffMs: 1_000,
  maxBackoffMs: 30_000,
} as const

/** Largest attempt count a template may even express; the ceiling lowers it further. */
export const RETRY_ATTEMPT_LIMIT = 5

/** A resolved policy plus where its attempt count came from. */
export interface ResolvedRetry {
  maxAttempts: number
  /** Which layer supplied `maxAttempts`, for the config view. */
  layer: 'task' | 'template' | 'default'
  backoffMs: number
  maxBackoffMs: number
}

/**
 * Resolve one task's retry policy.
 *
 * The task's own value beats the template's, which beats "no retry". The ceiling
 * clamps the result, and a clamped value reports the layer that set it so the config
 * view can say the operator shortened it.
 * @param task - the task's own policy, if any.
 * @param template - the version's shared policy, if any.
 * @param ceiling - the operator's caps.
 * @returns the effective policy.
 */
export function resolveRetry(
  task: RetryPolicy | undefined,
  template: RetryPolicy | undefined,
  ceiling: RetryCeiling,
): ResolvedRetry {
  const source = task?.maxAttempts !== undefined
    ? { value: task.maxAttempts, layer: 'task' as const, policy: task }
    : template?.maxAttempts !== undefined
      ? { value: template.maxAttempts, layer: 'template' as const, policy: template }
      : { value: RETRY_DEFAULTS.maxAttempts, layer: 'default' as const, policy: undefined }
  const maxAttempts = Math.max(1, Math.min(Math.trunc(source.value), ceiling.maxAttempts, RETRY_ATTEMPT_LIMIT))
  const maxBackoffMs = Math.max(0, Math.min(
    Math.trunc(source.policy?.maxBackoffMs ?? ceiling.maxBackoffMs),
    ceiling.maxBackoffMs,
    RETRY_DEFAULTS.maxBackoffMs * 10,
  ))
  return {
    maxAttempts,
    layer: source.layer,
    backoffMs: Math.max(0, Math.min(Math.trunc(source.policy?.backoffMs ?? RETRY_DEFAULTS.backoffMs), maxBackoffMs)),
    maxBackoffMs,
  }
}

/**
 * Whether another attempt is worth making.
 * @param policy - the resolved policy.
 * @param failure - the failed attempt's envelope.
 * @param attemptsUsed - how many attempts have completed, this one included.
 * @returns true when one attempt remains and the failure is not terminal.
 */
export function shouldRetry(policy: ResolvedRetry, failure: FailureEnvelope, attemptsUsed: number): boolean {
  if (attemptsUsed >= policy.maxAttempts) return false
  return failure.retryable
}

/**
 * The wait before a given attempt.
 *
 * Exponential from `backoffMs`, doubled per attempt already spent, never above
 * `maxBackoffMs`. Deterministic: no jitter, so a test can pin the schedule and an
 * operator can predict the cost of a flaky node.
 * @param policy - the resolved policy.
 * @param nextAttempt - the attempt about to start, 2 for the first retry.
 * @returns the delay in milliseconds.
 */
export function backoffFor(policy: ResolvedRetry, nextAttempt: number): number {
  if (nextAttempt <= 1) return 0
  const doublings = Math.min(nextAttempt - 2, 30)
  const wait = policy.backoffMs * 2 ** doublings
  return Math.min(wait, policy.maxBackoffMs)
}
