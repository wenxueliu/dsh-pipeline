/**
 * The failure taxonomy: the four kinds this host can actually observe, and the
 * rule that keeps the list honest (a kind must be something the scheduler sees).
 */
import { describe, expect, it } from 'vitest'
import {
  ABORTED,
  EMPTY_OUTPUT,
  FAILURE_KINDS,
  RUNTIME_UNAVAILABLE,
  TIMEOUT,
  cascadeFailure,
  clampFailure,
  classifyFailure,
  isTaskFailure,
  loopFailure,
} from '../src/failure.ts'

const at = 1_796_000_000_000

describe('the declared taxonomy', () => {
  it('declares only the kinds this host can distinguish', () => {
    // ADR 0006: PARTIAL, CONTRADICTION, and CONTEXT need machinery (fan-out,
    // a second output, a window gate) that does not exist here.
    expect(FAILURE_KINDS).toEqual(['HARD', 'SILENT', 'CASCADE', 'LOOP'])
  })

  it('does not declare a kind the host could only guess at', () => {
    for (const absent of ['PARTIAL', 'CONTRADICTION', 'CONTEXT']) {
      expect(FAILURE_KINDS).not.toContain(absent)
    }
  })
})

describe('classifyFailure', () => {
  it('marks a runtime the host cannot honour as final, not retryable', () => {
    const envelope = classifyFailure({ message: 'no provider "ghost"', reason: RUNTIME_UNAVAILABLE, attempt: 1, at, expectsOutput: true })
    expect(envelope).toMatchObject({ kind: 'HARD', severity: 'HIGH', retryable: false })
    expect(envelope.evidence).toEqual({ reason: RUNTIME_UNAVAILABLE })
  })

  it('marks a timed-out attempt retryable', () => {
    const envelope = classifyFailure({ message: 'timed out', timedOut: true, attempt: 2, at, expectsOutput: true })
    expect(envelope).toMatchObject({ kind: 'HARD', retryable: true })
    expect(envelope.evidence).toEqual({ reason: TIMEOUT })
  })

  it('does not retry an abort: the operator said stop', () => {
    const envelope = classifyFailure({ message: 'run aborted', reason: ABORTED, attempt: 1, at, expectsOutput: true })
    expect(envelope).toMatchObject({ kind: 'HARD', retryable: false })
  })

  it('calls a completed-but-empty child SILENT when the task promised an artifact', () => {
    const envelope = classifyFailure({
      message: 'the child completed without producing any output',
      reason: EMPTY_OUTPUT,
      attempt: 1,
      at,
      expectsOutput: true,
    })
    expect(envelope).toMatchObject({ kind: 'SILENT', severity: 'MEDIUM', retryable: true })
  })

  it('keeps a task with no promised artifact a success when it says nothing', () => {
    // The side-effect task: it wrote a file, so it has nothing to report. Calling
    // that a failure would fail correct runs, so classification never sees it.
    const envelope = classifyFailure({ message: 'empty', reason: EMPTY_OUTPUT, attempt: 1, at, expectsOutput: false })
    expect(envelope.kind).toBe('HARD')
  })

  it('treats a child error as a retryable hard failure', () => {
    const envelope = classifyFailure({ message: 'child stopped with error', attempt: 1, at, expectsOutput: false })
    expect(envelope).toMatchObject({ kind: 'HARD', severity: 'HIGH', retryable: true })
  })

  it('prefers the runtime verdict over a message that merely looks transient', () => {
    // A missing provider that also timed out must not be retried repeatedly.
    const envelope = classifyFailure({ message: 'timeout', reason: RUNTIME_UNAVAILABLE, timedOut: true, attempt: 1, at, expectsOutput: true })
    expect(envelope.retryable).toBe(false)
  })

  it('carries the attempt number and observation time it was given', () => {
    const envelope = classifyFailure({ message: 'boom', attempt: 3, at, expectsOutput: false })
    expect(envelope).toMatchObject({ attempt: 3, observedAt: at, message: 'boom' })
  })
})

describe('cascadeFailure', () => {
  it('names the dependency that caused the skip', () => {
    const envelope = cascadeFailure('dependency "research" failed', 'research', at)
    expect(envelope).toMatchObject({ kind: 'CASCADE', severity: 'LOW', retryable: false, causedBy: ['research'] })
  })

  it('has no cause when the run was aborted rather than a dependency failing', () => {
    expect(cascadeFailure('run aborted', undefined, at).causedBy).toBeUndefined()
  })

  it('is not the task\u2019s own failure', () => {
    expect(isTaskFailure(cascadeFailure('run aborted', undefined, at))).toBe(false)
    expect(isTaskFailure(classifyFailure({ message: 'boom', attempt: 1, at, expectsOutput: false }))).toBe(true)
  })
})

describe('loopFailure', () => {
  it('says the budget ran out, in terms of the last attempt', () => {
    const last = classifyFailure({ message: 'timed out', timedOut: true, attempt: 3, at, expectsOutput: true })
    const loop = loopFailure(last, 3)
    expect(loop).toMatchObject({ kind: 'LOOP', severity: 'HIGH', retryable: false, attempt: 3 })
    expect(loop.message).toContain('3 attempts')
    expect(loop.message).toContain('timed out')
    expect(loop.evidence).toEqual({ reason: 'attempts-exhausted', lastKind: 'HARD' })
  })

  it('says "attempt" for a single attempt', () => {
    const last = classifyFailure({ message: 'boom', attempt: 1, at, expectsOutput: false })
    expect(loopFailure(last, 1).message).toContain('1 attempt')
    expect(loopFailure(last, 1).message).not.toContain('attempts')
  })
})

describe('clampFailure', () => {
  it('bounds the catalog copy and keeps the Session log untouched', () => {
    const envelope = classifyFailure({ message: 'x'.repeat(50), attempt: 1, at, expectsOutput: false })
    expect(clampFailure(envelope, 10).message).toContain('[truncated]')
    expect(envelope.message).toHaveLength(50)
  })

  it('leaves a message that fits as the same reference', () => {
    const envelope = classifyFailure({ message: 'short', attempt: 1, at, expectsOutput: false })
    expect(clampFailure(envelope, 100)).toBe(envelope)
  })
})
