import { describe, expect, it } from 'vitest'
import { createProjection, foldRecord } from '../src/projection.ts'
import type { PipelineState } from '../src/projection.ts'
import { runRecordSchema, taskRecordSchema } from '../src/records.ts'

const empty = (): PipelineState => ({ sessionId: 'session-1', inherited: 0, runs: [] })

const runRecord = { version: 1, runId: 'run-1', templateId: 'tpl-1', templateVersion: 1 }
const taskRecord = (taskId: string, status: string, extra: Record<string, unknown> = {}) =>
  ({ version: 1, runId: 'run-1', taskId, status, ...extra })

describe('pipeline projection fold', () => {
  it('rebuilds a completed run from its records', () => {
    let state = foldRecord(empty(), 'plugin:dsh-pipeline/run', runRecord, 100)
    state = foldRecord(state, 'plugin:dsh-pipeline/task', taskRecord('a', 'pending', { title: 'Write the intro' }), 101)
    state = foldRecord(state, 'plugin:dsh-pipeline/task', taskRecord('a', 'in_progress', { childSessionId: 'child-1' }), 102)
    state = foldRecord(state, 'plugin:dsh-pipeline/task', taskRecord('a', 'done', { output: 'result-a' }), 103)
    state = foldRecord(state, 'plugin:dsh-pipeline/status', { version: 1, runId: 'run-1', status: 'succeeded' }, 104)

    const run = state.runs[0]
    expect(run?.status).toBe('succeeded')
    expect(run?.startedAt).toBe(100)
    expect(run?.endedAt).toBe(104)
    expect(run?.tasks).toEqual([{
      id: 'a', status: 'done', title: 'Write the intro', childSessionId: 'child-1', output: 'result-a', startedAt: 102, endedAt: 103,
    }])
  })

  it('ignores unknown record types and invalid payloads', () => {
    const state = empty()
    expect(foldRecord(state, 'plugin:other/thing', { version: 1 }, 1)).toBe(state)
    expect(foldRecord(state, 'plugin:dsh-pipeline/run', { version: 2, runId: 'run-1' }, 1)).toBe(state)
    expect(foldRecord(state, 'plugin:dsh-pipeline/task', { version: 1, runId: 'absent', taskId: 'a', status: 'done' }, 1)).toBe(state)
  })

  it('ignores a duplicated run record', () => {
    const state = foldRecord(empty(), 'plugin:dsh-pipeline/run', runRecord, 100)
    expect(foldRecord(state, 'plugin:dsh-pipeline/run', runRecord, 101)).toBe(state)
  })

  it('does not reopen a terminal run', () => {
    let state = foldRecord(empty(), 'plugin:dsh-pipeline/run', runRecord, 100)
    state = foldRecord(state, 'plugin:dsh-pipeline/status', { version: 1, runId: 'run-1', status: 'failed' }, 101)
    const after = foldRecord(state, 'plugin:dsh-pipeline/status', { version: 1, runId: 'run-1', status: 'aborted' }, 102)
    expect(after.runs[0]?.status).toBe('failed')
  })
})

describe('pipeline projection definition', () => {
  it('bumps the cached state version for attempts, failure, resume, gates, the owner, and expansion', () => {
    expect(createProjection().stateVersion).toBe(8)
  })
})

describe('attempt and failure records', () => {
  it('accepts a task record carrying an attempt and an envelope', () => {
    const parsed = taskRecordSchema.safeParse({
      version: 1,
      runId: 'run-1',
      taskId: 'a',
      status: 'failed',
      attempt: 2,
      failure: {
        kind: 'LOOP',
        severity: 'HIGH',
        retryable: false,
        message: 'gave up',
        attempt: 2,
        observedAt: 1,
      },
    })
    expect(parsed.success).toBe(true)
  })

  it('rejects an unknown failure kind so the log cannot invent one', () => {
    const parsed = taskRecordSchema.safeParse({
      version: 1,
      runId: 'run-1',
      taskId: 'a',
      status: 'failed',
      failure: { kind: 'PARTIAL', severity: 'LOW', retryable: false, message: 'x', attempt: 1, observedAt: 1 },
    })
    expect(parsed.success).toBe(false)
  })

  it('reads a record written before attempts existed', () => {
    const parsed = taskRecordSchema.parse({ version: 1, runId: 'run-1', taskId: 'a', status: 'done' })
    expect(parsed.attempt).toBeUndefined()
    expect(parsed.failure).toBeUndefined()
    expect(parsed.restored).toBeUndefined()
  })

  it('carries resumedFrom on a run record', () => {
    const parsed = runRecordSchema.parse({
      version: 1,
      runId: 'run-2',
      templateId: 'tpl-1',
      templateVersion: 1,
      resumedFrom: 'run-1',
    })
    expect(parsed.resumedFrom).toBe('run-1')
  })
})

describe('attempts and failures in the projection', () => {
  it('keeps the retry count and reopens the task when a later attempt starts', () => {
    let state = foldRecord(empty(), 'plugin:dsh-pipeline/run', runRecord, 100)
    state = foldRecord(state, 'plugin:dsh-pipeline/task', taskRecord('a', 'in_progress', { attempt: 1 }), 101)
    state = foldRecord(state, 'plugin:dsh-pipeline/task', taskRecord('a', 'failed', {
      attempt: 1,
      error: 'boom',
      failure: { kind: 'HARD', severity: 'HIGH', retryable: true, message: 'boom', attempt: 1, observedAt: 102 },
    }), 102)
    expect(state.runs[0]?.tasks[0]).toMatchObject({ status: 'failed', attempts: 1, endedAt: 102 })
    state = foldRecord(state, 'plugin:dsh-pipeline/task', taskRecord('a', 'in_progress', { attempt: 2 }), 105)
    const task = state.runs[0]?.tasks[0]
    expect(task?.status).toBe('in_progress')
    // The earlier attempt's end and message belong to that attempt, not to the
    // task's current state.
    expect(task?.endedAt).toBeUndefined()
    expect(task?.error).toBeUndefined()
    expect(task?.attempts).toBe(2)
  })

  it('marks a task a resumed run adopted', () => {
    let state = foldRecord(empty(), 'plugin:dsh-pipeline/run', runRecord, 100)
    state = foldRecord(state, 'plugin:dsh-pipeline/task', taskRecord('a', 'done', { output: 'carried', restored: true }), 101)
    expect(state.runs[0]?.tasks[0]).toMatchObject({ status: 'done', output: 'carried', restored: true })
  })

  it('carries the predecessor id from the run record', () => {
    const state = foldRecord(empty(), 'plugin:dsh-pipeline/run', { ...runRecord, resumedFrom: 'run-0' }, 100)
    expect(state.runs[0]?.resumedFrom).toBe('run-0')
  })

  it('does not invent attempts for records written before them', () => {
    let state = foldRecord(empty(), 'plugin:dsh-pipeline/run', runRecord, 100)
    state = foldRecord(state, 'plugin:dsh-pipeline/task', taskRecord('a', 'done', { output: 'x' }), 101)
    expect(state.runs[0]?.tasks[0]?.attempts).toBeUndefined()
    expect(state.runs[0]?.tasks[0]?.failure).toBeUndefined()
  })
})

describe('the resolved retry policy a run records', () => {
  it('carries the policy so a later version cannot rewrite what this run did', () => {
    const parsed = runRecordSchema.parse({
      version: 1,
      runId: 'run-1',
      templateId: 'tpl-1',
      templateVersion: 1,
      retry: { fetch: { maxAttempts: 3, backoffMs: 2_000, maxBackoffMs: 30_000 } },
    })
    expect(parsed.retry?.fetch).toEqual({ maxAttempts: 3, backoffMs: 2_000, maxBackoffMs: 30_000 })
  })

  it('omits the policy for a run recorded before it existed', () => {
    expect(runRecordSchema.parse({ version: 1, runId: 'run-1', templateId: 'tpl-1', templateVersion: 1 }).retry)
      .toBeUndefined()
  })

  it('rejects a policy that reaches outside the schema', () => {
    expect(runRecordSchema.safeParse({
      version: 1,
      runId: 'run-1',
      templateId: 'tpl-1',
      templateVersion: 1,
      retry: { fetch: { maxAttempts: 0, backoffMs: 1, maxBackoffMs: 1 } },
    }).success).toBe(false)
  })
})

describe('human gates in the projection', () => {
  /** A run with a three-node chain ending in a gate. */
  const gatedRun = (): PipelineState => {
    let state = foldRecord(empty(), 'plugin:dsh-pipeline/run', runRecord, 100)
    state = foldRecord(state, 'plugin:dsh-pipeline/task', taskRecord('a', 'pending', { title: 'Design' }), 101)
    state = foldRecord(state, 'plugin:dsh-pipeline/task', taskRecord('b', 'pending', { title: 'Review', dependsOn: ['a'] }), 102)
    state = foldRecord(state, 'plugin:dsh-pipeline/task', taskRecord('c', 'pending', { title: 'Ship', dependsOn: ['b'], human: true }), 103)
    return state
  }

  it('reports the gate a run is holding, with the tasks it can send work back to', () => {
    let state = gatedRun()
    state = foldRecord(state, 'plugin:dsh-pipeline/task', taskRecord('a', 'done', { output: 'design' }), 110)
    state = foldRecord(state, 'plugin:dsh-pipeline/task', taskRecord('b', 'done', { output: 'review' }), 111)
    state = foldRecord(state, 'plugin:dsh-pipeline/task', taskRecord('c', 'awaiting_human', { output: 'plan', round: 1 }), 112)
    expect(state.runs[0]?.gates).toEqual([{
      taskId: 'c',
      title: 'Ship',
      round: 1,
      targets: ['c', 'b', 'a'],
    }])
  })

  it('drops the gate once its task is released', () => {
    let state = gatedRun()
    state = foldRecord(state, 'plugin:dsh-pipeline/task', taskRecord('c', 'awaiting_human', { output: 'plan' }), 110)
    expect(state.runs[0]?.gates).toHaveLength(1)
    state = foldRecord(state, 'plugin:dsh-pipeline/task', taskRecord('c', 'done', { output: 'plan' }), 111)
    // Derived from the task state, so the two can never disagree.
    expect(state.runs[0]?.gates).toBeUndefined()
  })

  it('carries the rework round through to the task view', () => {
    let state = gatedRun()
    state = foldRecord(state, 'plugin:dsh-pipeline/task', taskRecord('a', 'pending', { round: 2 }), 120)
    expect(state.runs[0]?.tasks.find(task => task.id === 'a')?.round).toBe(2)
    // An absent round reads as the first, so old rows need no migration.
    expect(state.runs[0]?.tasks.find(task => task.id === 'b')?.round).toBeUndefined()
  })

  it('keeps a gate decision record from disturbing the projected run', () => {
    let state = gatedRun()
    state = foldRecord(state, 'plugin:dsh-pipeline/task', taskRecord('c', 'awaiting_human', { output: 'plan' }), 110)
    const before = state.runs[0]
    // The decision record is history; the task rows are what the views draw.
    state = foldRecord(state, 'plugin:dsh-pipeline/gate', {
      version: 1,
      runId: 'run-1',
      taskId: 'c',
      round: 1,
      state: 'opened',
    }, 111)
    expect(state.runs[0]).toEqual(before)
  })

  it('ignores a malformed gate record rather than trusting it', () => {
    const state = gatedRun()
    expect(foldRecord(state, 'plugin:dsh-pipeline/gate', { version: 1, runId: 'run-1' }, 110)).toBe(state)
  })
})
