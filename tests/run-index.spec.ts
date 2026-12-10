import { describe, expect, it } from 'vitest'
import * as runIndexModule from '../src/run-index.ts'
import { DEFAULT_RUN_PAGE, foldTaskChange, repairLoadedRun, runIndexSchema, runsDomain } from '../src/run-index.ts'
import { readRunCatalog } from '../src/client/wire.ts'

const run = (runId: string, overrides: Record<string, unknown> = {}) => ({
  runId,
  sessionId: 'session-1',
  templateId: 'tpl-1',
  templateName: 'tech-article',
  templateVersion: 1,
  status: 'succeeded',
  startedAt: 1_796_000_000_000,
  tasks: [{ id: 'research', status: 'done', title: 'Research' }],
  ...overrides,
})

describe('runIndexSchema', () => {
  it('accepts a complete catalog row', () => {
    expect(runIndexSchema.parse(run('run-1')).templateName).toBe('tech-article')
  })

  it('rejects a row without a session binding', () => {
    const { sessionId: _omitted, ...withoutSession } = run('run-1')
    expect(runIndexSchema.safeParse(withoutSession).success).toBe(false)
  })

  it('rejects an unknown task status', () => {
    expect(runIndexSchema.safeParse(run('run-1', { tasks: [{ id: 'a', status: 'exploded' }] })).success).toBe(false)
  })

  it('offers a page size without imposing a retention cap', () => {
    // The page default bounds one answer, not the catalog: a row is what keeps its
    // sessions findable, so nothing evicts it implicitly.
    expect(DEFAULT_RUN_PAGE).toBeGreaterThan(0)
    expect(Number.isSafeInteger(DEFAULT_RUN_PAGE)).toBe(true)
    expect('MAX_INDEXED_RUNS' in runIndexModule).toBe(false)
  })
})

describe('readRunCatalog', () => {
  it('narrows a well-formed payload', () => {
    const runs = readRunCatalog({ runs: [run('run-1')] })
    expect(runs).toHaveLength(1)
    expect(runs?.[0]?.tasks[0]?.title).toBe('Research')
  })

  it('defaults a missing template name to the template id', () => {
    const { templateName: _omitted, ...withoutName } = run('run-1')
    expect(readRunCatalog({ runs: [withoutName] })?.[0]?.templateName).toBe('tpl-1')
  })

  it('drops a malformed row but keeps its neighbours', () => {
    const runs = readRunCatalog({ runs: [run('run-1'), { runId: 'broken' }, run('run-2')] })
    expect(runs?.map(item => item.runId)).toEqual(['run-1', 'run-2'])
  })

  it('rejects a payload that is not a catalog', () => {
    expect(readRunCatalog({})).toBeUndefined()
    expect(readRunCatalog(null)).toBeUndefined()
    expect(readRunCatalog({ runs: 'nope' })).toBeUndefined()
  })
})

describe('foldTaskChange', () => {
  const base = runIndexSchema.parse(run('run-1', {
    status: 'running',
    tasks: [
      { id: 'research', status: 'in_progress', title: 'Research' },
      { id: 'draft', status: 'pending', title: 'Draft' },
    ],
  }))

  it('applies a burst of transitions in order without losing an earlier one', () => {
    const afterResearch = foldTaskChange(base, { taskId: 'research', status: 'done', at: 1 })
    const afterDraft = foldTaskChange(afterResearch, { taskId: 'draft', status: 'done', at: 2 })
    expect(afterDraft.tasks.map(task => task.status)).toEqual(['done', 'done'])
  })

  it('keeps a title when the transition carries none', () => {
    const next = foldTaskChange(base, { taskId: 'research', status: 'failed', error: 'boom', at: 1 })
    expect(next.tasks[0]).toMatchObject({ id: 'research', status: 'failed', title: 'Research', error: 'boom' })
  })

  it('leaves tasks the transition does not name untouched', () => {
    const next = foldTaskChange(base, { taskId: 'research', status: 'done', at: 1 })
    expect(next.tasks[1]).toEqual(base.tasks[1])
  })

  it('does not mutate the input row', () => {
    foldTaskChange(base, { taskId: 'research', status: 'done', at: 1 })
    expect(base.tasks[0]?.status).toBe('in_progress')
  })
})

describe('repairLoadedRun', () => {
  it('closes a run a previous process left running', () => {
    const stored = runIndexSchema.parse(run('run-1', {
      status: 'running',
      tasks: [
        { id: 'a', status: 'done' },
        { id: 'b', status: 'in_progress' },
        { id: 'c', status: 'pending' },
      ],
    }))
    const repaired = repairLoadedRun(stored, 1_796_400_000_000)
    expect(repaired.status).toBe('aborted')
    expect(repaired.endedAt).toBe(1_796_400_000_000)
    expect(repaired.tasks.map(task => task.status)).toEqual(['done', 'skipped', 'skipped'])
  })

  it('leaves a terminal row as the same reference', () => {
    const stored = runIndexSchema.parse(run('run-1'))
    expect(repairLoadedRun(stored, Date.now())).toBe(stored)
  })
})

describe('task timing and child session in the catalog', () => {
  const base = runIndexSchema.parse(run('run-1', {
    status: 'running',
    tasks: [{ id: 'a', status: 'pending' }, { id: 'b', status: 'pending' }],
  }))

  it('stamps the start when a task turns in_progress', () => {
    const next = foldTaskChange(base, { taskId: 'a', status: 'in_progress', at: 1_000 })
    expect(next.tasks[0]).toMatchObject({ status: 'in_progress', startedAt: 1_000 })
    expect(next.tasks[0]?.endedAt).toBeUndefined()
  })

  it('keeps the first start across later transitions', () => {
    const started = foldTaskChange(base, { taskId: 'a', status: 'in_progress', at: 1_000 })
    const done = foldTaskChange(started, { taskId: 'a', status: 'done', at: 5_000 })
    expect(done.tasks[0]).toMatchObject({ startedAt: 1_000, endedAt: 5_000 })
  })

  it('records the end for every terminal status', () => {
    for (const status of ['done', 'failed', 'skipped'] as const) {
      const next = foldTaskChange(base, { taskId: 'a', status, at: 2_000 })
      expect(next.tasks[0]?.endedAt).toBe(2_000)
    }
  })

  it('stores the child session the activation published', () => {
    const next = foldTaskChange(base, {
      taskId: 'a',
      status: 'in_progress',
      at: 1_000,
      childSessionId: 'session-child',
    })
    expect(next.tasks[0]?.childSessionId).toBe('session-child')
  })

  it('leaves other tasks timing untouched', () => {
    const next = foldTaskChange(base, { taskId: 'a', status: 'in_progress', at: 1_000 })
    expect(next.tasks[1]).toEqual(base.tasks[1])
  })

  it('reads a row written before timing existed', () => {
    const legacy = runIndexSchema.parse(run('run-2', { tasks: [{ id: 'a', status: 'done' }] }))
    expect(legacy.tasks[0]?.startedAt).toBeUndefined()
    expect(legacy.tasks[0]?.childSessionId).toBeUndefined()
  })
})

describe('container session in the catalog', () => {
  it('carries the container session when the run has one', () => {
    const row = runIndexSchema.parse(run('run-1', { containerSessionId: 'session-c' }))
    expect(row.containerSessionId).toBe('session-c')
  })

  it('reads a row written before containers existed', () => {
    expect(runIndexSchema.parse(run('run-1')).containerSessionId).toBeUndefined()
  })

  it('accepts every earlier row through the compatible window', () => {
    // v10 adds the spliced instances and each task's instance path; every
    // earlier generation still reads.
    expect(runsDomain.compatibleVersions).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9])
    expect(runsDomain.version).toBe(10)
  })
})


describe('attempts and failures in the catalog', () => {
  const base = runIndexSchema.parse(run('run-1', {
    status: 'running',
    tasks: [{ id: 'a', status: 'pending' }, { id: 'b', status: 'pending' }],
  }))

  it('counts attempts and keeps every attempt session', () => {
    const first = foldTaskChange(base, { taskId: 'a', status: 'in_progress', at: 1, attempt: 1, childSessionId: 's-1' })
    const retry = foldTaskChange(first, { taskId: 'a', status: 'in_progress', at: 2, attempt: 2, childSessionId: 's-2' })
    expect(retry.tasks[0]).toMatchObject({ attempts: 2, attemptSessions: ['s-1', 's-2'] })
  })

  it('reopens a task when a later attempt starts, so it does not read as settled', () => {
    const failed = foldTaskChange(base, {
      taskId: 'a',
      status: 'failed',
      at: 5,
      attempt: 1,
      error: 'boom',
      failure: {
        kind: 'HARD',
        severity: 'HIGH',
        retryable: true,
        message: 'boom',
        attempt: 1,
        observedAt: 5,
      },
    })
    expect(failed.tasks[0]?.endedAt).toBe(5)
    const retried = foldTaskChange(failed, { taskId: 'a', status: 'in_progress', at: 9, attempt: 2 })
    expect(retried.tasks[0]?.status).toBe('in_progress')
    expect(retried.tasks[0]?.endedAt).toBeUndefined()
    expect(retried.tasks[0]?.error).toBeUndefined()
  })

  it('records the classified envelope the run reported', () => {
    const failure = {
      kind: 'LOOP' as const,
      severity: 'HIGH' as const,
      retryable: false,
      message: 'gave up after 2 attempts',
      attempt: 2,
      observedAt: 7,
    }
    const next = foldTaskChange(base, { taskId: 'a', status: 'failed', at: 7, attempt: 2, error: 'boom', failure })
    expect(next.tasks[0]?.failure).toEqual(failure)
  })

  it('accepts a failure kind the schema knows and rejects one it does not', () => {
    const withFailure = run('run-1', {
      tasks: [{
        id: 'a',
        status: 'failed',
        failure: { kind: 'PARTIAL', severity: 'LOW', retryable: false, message: 'x', attempt: 1, observedAt: 1 },
      }],
    })
    // PARTIAL is not a kind this host can observe, so the catalog must not accept
    // it as one — ADR 0006's whole point.
    expect(runIndexSchema.safeParse(withFailure).success).toBe(false)
  })

  it('marks a restored task and its adopted output', () => {
    const next = foldTaskChange(base, {
      taskId: 'a',
      status: 'done',
      at: 3,
      attempt: 1,
      output: 'carried over',
      restored: true,
    })
    expect(next.tasks[0]).toMatchObject({ status: 'done', output: 'carried over', restored: true })
  })

  it('carries the predecessor id on a resumed run', () => {
    expect(runIndexSchema.parse(run('run-2', { resumedFrom: 'run-1' })).resumedFrom).toBe('run-1')
  })

  it('reads a row written before attempts existed without inventing a count', () => {
    const legacy = runIndexSchema.parse(run('run-3', { tasks: [{ id: 'a', status: 'done' }] }))
    expect(legacy.tasks[0]?.attempts).toBeUndefined()
    expect(legacy.tasks[0]?.failure).toBeUndefined()
    expect(legacy.tasks[0]?.restored).toBeUndefined()
  })
})

describe('startup repair and the failure vocabulary', () => {
  it('classifies the tasks a dead process left behind, the way an abort does', () => {
    const stored = runIndexSchema.parse(run('run-1', {
      status: 'running',
      tasks: [
        { id: 'done-one', status: 'done' },
        { id: 'was-running', status: 'in_progress' },
      ],
    }))
    const repaired = repairLoadedRun(stored, 1_796_400_000_000)
    // The same situation an abort writes, so a reader sees one vocabulary for
    // "this task never ran" instead of an unexplained skip.
    expect(repaired.tasks[1]?.failure).toMatchObject({
      kind: 'CASCADE',
      severity: 'LOW',
      retryable: false,
      message: 'process stopped before the run finished',
    })
    // A task that already settled keeps whatever it had.
    expect(repaired.tasks[0]?.failure).toBeUndefined()
  })
})

describe('a run waiting at a human gate', () => {
  const gated = () => runIndexSchema.parse(run('run-gate', {
    status: 'running',
    tasks: [
      { id: 'design', status: 'done', output: 'the design' },
      { id: 'sign-off', status: 'awaiting_human', output: 'the plan', human: true, round: 1 },
      { id: 'build', status: 'pending', depends_on: ['sign-off'] },
    ],
  }))

  it('is left alone by the startup repair, because it is waiting rather than dead', () => {
    const stored = gated()
    // The one way a run can stop without anything being wrong: closing it here
    // would report "the process stopped" about a person who simply has not read
    // it yet, and would drop a still-answerable gate.
    expect(repairLoadedRun(stored, 1_796_400_000_000)).toBe(stored)
  })

  it('records the gate and the round on the task row', () => {
    const stored = gated()
    expect(stored.tasks[1]).toMatchObject({ status: 'awaiting_human', human: true, round: 1 })
    expect(stored.tasks[0]?.human).toBeUndefined()
  })

  it('clears the earlier round when a return resets the task', () => {
    const stored = gated()
    const reset = foldTaskChange(stored, {
      taskId: 'design',
      status: 'pending',
      round: 2,
      at: 1_796_400_000_500,
    })
    const design = reset.tasks[0]
    expect(design).toMatchObject({ status: 'pending', round: 2 })
    // The output of the round that no longer counts stops being displayed as this
    // task's output, and its span is not the span of the new round.
    expect(design?.output).toBeUndefined()
    expect(design?.startedAt).toBeUndefined()
    expect(design?.endedAt).toBeUndefined()
  })
})
