import { describe, expect, it } from 'vitest'
import { foldTaskChange, MAX_INDEXED_RUNS, repairLoadedRun, runIndexSchema } from '../src/run-index.ts'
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

  it('retains a bounded window', () => {
    expect(MAX_INDEXED_RUNS).toBeGreaterThan(0)
    expect(Number.isSafeInteger(MAX_INDEXED_RUNS)).toBe(true)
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
    const afterResearch = foldTaskChange(base, { taskId: 'research', status: 'done' })
    const afterDraft = foldTaskChange(afterResearch, { taskId: 'draft', status: 'done' })
    expect(afterDraft.tasks.map(task => task.status)).toEqual(['done', 'done'])
  })

  it('keeps a title when the transition carries none', () => {
    const next = foldTaskChange(base, { taskId: 'research', status: 'failed', error: 'boom' })
    expect(next.tasks[0]).toMatchObject({ id: 'research', status: 'failed', title: 'Research', error: 'boom' })
  })

  it('leaves tasks the transition does not name untouched', () => {
    const next = foldTaskChange(base, { taskId: 'research', status: 'done' })
    expect(next.tasks[1]).toEqual(base.tasks[1])
  })

  it('does not mutate the input row', () => {
    foldTaskChange(base, { taskId: 'research', status: 'done' })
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
