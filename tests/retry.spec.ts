/**
 * Retry policy resolution and scheduling arithmetic.
 *
 * The behaviour these pin down is the promise that made retry safe to add: a
 * template that authors nothing is not retried, and the host's ceiling — not the
 * template — decides how much of the operator's money a flaky node may spend.
 */
import { describe, expect, it } from 'vitest'
import { classifyFailure } from '../src/failure.ts'
import { RETRY_ATTEMPT_LIMIT, RETRY_DEFAULTS, backoffFor, resolveRetry, shouldRetry } from '../src/retry.ts'

const ceiling = { maxAttempts: 5, maxBackoffMs: 30_000 }
const at = 1_796_000_000_000
const retryable = classifyFailure({ message: 'boom', attempt: 1, at, expectsOutput: false })
const terminal = classifyFailure({ message: 'no provider', reason: 'runtime-unavailable', attempt: 1, at, expectsOutput: true })

describe('resolveRetry', () => {
  it('does not retry when nothing authored a policy', () => {
    const policy = resolveRetry(undefined, undefined, ceiling)
    expect(policy).toMatchObject({ maxAttempts: 1, layer: 'default' })
    expect(policy.backoffMs).toBe(RETRY_DEFAULTS.backoffMs)
  })

  it('takes the task policy over the template policy', () => {
    expect(resolveRetry({ maxAttempts: 4 }, { maxAttempts: 2 }, ceiling))
      .toMatchObject({ maxAttempts: 4, layer: 'task' })
  })

  it('falls back to the template policy, and names that layer', () => {
    expect(resolveRetry(undefined, { maxAttempts: 3 }, ceiling))
      .toMatchObject({ maxAttempts: 3, layer: 'template' })
  })

  it('lets the host shorten a template that asks for more', () => {
    const policy = resolveRetry({ maxAttempts: RETRY_ATTEMPT_LIMIT }, undefined, { maxAttempts: 2, maxBackoffMs: 30_000 })
    expect(policy.maxAttempts).toBe(2)
  })

  it('cannot be pushed past the host ceiling by a large authored value', () => {
    // The schema caps authoring at 5; the ceiling still wins when it is lower.
    const policy = resolveRetry({ maxAttempts: 5 }, undefined, { maxAttempts: 1, maxBackoffMs: 30_000 })
    expect(policy.maxAttempts).toBe(1)
  })

  it('never resolves below one attempt', () => {
    expect(resolveRetry({ maxAttempts: 0 }, undefined, ceiling).maxAttempts).toBe(1)
  })

  it('clamps a backoff the host considers too long, keeping the wait under the cap', () => {
    const policy = resolveRetry({ maxAttempts: 3, backoffMs: 60_000, maxBackoffMs: 600_000 }, undefined, ceiling)
    expect(policy.maxBackoffMs).toBe(30_000)
    expect(policy.backoffMs).toBeLessThanOrEqual(policy.maxBackoffMs)
  })
})

describe('shouldRetry', () => {
  const twoAttempts = resolveRetry({ maxAttempts: 2 }, undefined, ceiling)

  it('retries a transient failure while attempts remain', () => {
    expect(shouldRetry(twoAttempts, retryable, 1)).toBe(true)
  })

  it('stops when the budget is spent', () => {
    expect(shouldRetry(twoAttempts, retryable, 2)).toBe(false)
  })

  it('does not retry a failure the policy already judged terminal', () => {
    expect(shouldRetry(resolveRetry({ maxAttempts: 5 }, undefined, ceiling), terminal, 1)).toBe(false)
  })

  it('does not retry when the task authored no policy', () => {
    expect(shouldRetry(resolveRetry(undefined, undefined, ceiling), retryable, 1)).toBe(false)
  })
})

describe('backoffFor', () => {
  const policy = resolveRetry({ maxAttempts: 5, backoffMs: 1_000 }, undefined, ceiling)

  it('waits before the first retry and nothing before the first attempt', () => {
    expect(backoffFor(policy, 1)).toBe(0)
    expect(backoffFor(policy, 2)).toBe(1_000)
  })

  it('doubles per attempt', () => {
    expect([2, 3, 4].map(attempt => backoffFor(policy, attempt))).toEqual([1_000, 2_000, 4_000])
  })

  it('never exceeds the cap', () => {
    const capped = resolveRetry({ maxAttempts: 5, backoffMs: 20_000, maxBackoffMs: 25_000 }, undefined, ceiling)
    expect(backoffFor(capped, 5)).toBe(25_000)
  })

  it('is deterministic, so an operator can predict the cost of a flaky node', () => {
    expect(backoffFor(policy, 3)).toBe(backoffFor(policy, 3))
  })
})
