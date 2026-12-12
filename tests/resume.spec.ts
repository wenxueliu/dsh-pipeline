/**
 * Resume planning: which tasks a continued run adopts and which it re-executes.
 *
 * The refusals matter as much as the plan. A resume adopts outputs that were
 * produced under particular inputs and a particular version, so anything that
 * changed those inputs has to be refused rather than silently paired with stale
 * work.
 */
import { describe, expect, it } from 'vitest'
import { planResume, sameParams } from '../src/resume.ts'
import type { ResumeSource } from '../src/resume.ts'
import type { TaskDefinition } from '../src/types.ts'

const template: TaskDefinition[] = [
  { id: 'research', do: 'research' },
  { id: 'draft', do: 'draft', depends_on: ['research'] },
  { id: 'review', do: 'review', depends_on: ['draft'] },
]

const source = (overrides: Partial<ResumeSource> = {}): ResumeSource => ({
  runId: 'run-1',
  templateId: 'tpl-1',
  templateVersion: 2,
  tasks: [
    { id: 'research', status: 'done', output: 'notes' },
    { id: 'draft', status: 'failed' },
    { id: 'review', status: 'skipped' },
  ],
  ...overrides,
})

const plan = (overrides: Partial<ResumeSource> = {}, params: unknown = undefined) =>
  planResume(source(overrides), template, params, overrides.templateVersion ?? 2)

describe('planResume', () => {
  it('carries a check node\'s spent return budget into the new run', () => {
    const decision = plan({
      tasks: [
        { id: 'research', status: 'done', output: 'notes' },
        { id: 'draft', status: 'failed', returns: 2 },
        { id: 'review', status: 'skipped' },
      ],
    })
    expect(decision.ok).toBe(true)
    if (!decision.ok) return
    expect(decision.plan.tasks[1]).toEqual({ id: 'draft', adopt: false, returns: 2 })
  })

  it('adopts the finished tasks and re-runs the rest', () => {
    const decision = plan()
    expect(decision.ok).toBe(true)
    if (!decision.ok) return
    expect(decision.plan.tasks).toEqual([
      { id: 'research', adopt: true, output: 'notes' },
      { id: 'draft', adopt: false },
      { id: 'review', adopt: false },
    ])
  })

  it('adopts a task from an aborted run that had already finished', () => {
    const decision = plan({
      tasks: [
        { id: 'research', status: 'done', output: 'notes' },
        { id: 'draft', status: 'skipped' },
        { id: 'review', status: 'skipped' },
      ],
    })
    expect(decision.ok && decision.plan.tasks[0]).toEqual({ id: 'research', adopt: true, output: 'notes' })
  })

  it('adopts every finished task of a partially failed fan-in', () => {
    const decision = plan({
      tasks: [
        { id: 'research', status: 'done', output: 'notes' },
        { id: 'draft', status: 'done', output: 'article' },
        { id: 'review', status: 'failed' },
      ],
    })
    expect(decision.ok && decision.plan.tasks.filter(task => task.adopt)).toHaveLength(2)
  })
})

describe('planResume refusals', () => {
  it('refuses an unknown run', () => {
    const decision = planResume(undefined, template, undefined, 1)
    expect(decision).toMatchObject({ ok: false, reason: 'not-found' })
  })

  it('refuses a run that is still executing', () => {
    const decision = plan({ tasks: [{ id: 'research', status: 'in_progress' }] })
    expect(decision).toMatchObject({ ok: false, reason: 'still-running' })
  })

  it('refuses a run that already succeeded: that is start, not resume', () => {
    const decision = plan({
      tasks: [
        { id: 'research', status: 'done', output: 'notes' },
        { id: 'draft', status: 'done', output: 'article' },
        { id: 'review', status: 'done', output: 'ok' },
      ],
    })
    expect(decision).toMatchObject({ ok: false, reason: 'succeeded' })
  })

  it('refuses a different template version, because the graph may have moved', () => {
    const decision = planResume(source(), template, undefined, 3)
    expect(decision).toMatchObject({ ok: false, reason: 'version-changed' })
  })

  it('refuses a task that the pinned version no longer contains', () => {
    const shrunk = template.filter(task => task.id !== 'review')
    const decision = planResume(source(), shrunk, undefined, 2)
    expect(decision).toMatchObject({ ok: false, reason: 'version-changed' })
  })

  it('refuses changed parameters rather than adopting stale outputs', () => {
    const withParams = source({ params: { topic: 'cooling' } })
    const decision = planResume(withParams, template, { topic: 'storage' }, 2)
    expect(decision).toMatchObject({ ok: false, reason: 'params-changed' })
    expect(decision.ok ? '' : decision.message).toContain('must match')
  })

  it('refuses a finished task whose output was never recorded', () => {
    // Without the output there is nothing to feed the dependents, so adopting it
    // would leave a hole the run cannot detect later.
    const decision = plan({
      tasks: [
        { id: 'research', status: 'done' },
        { id: 'draft', status: 'failed' },
        { id: 'review', status: 'skipped' },
      ],
    })
    expect(decision).toMatchObject({ ok: false, reason: 'not-found' })
  })

  it('explains every refusal in a sentence the model can relay', () => {
    for (const decision of [
      planResume(undefined, template, undefined, 1),
      plan({ tasks: [{ id: 'research', status: 'in_progress' }] }),
      plan({ tasks: [{ id: 'research', status: 'done', output: 'x' }] }),
    ]) {
      expect(decision.ok).toBe(false)
      if (!decision.ok) expect(decision.message.trim().length).toBeGreaterThan(0)
    }
  })
})

describe('sameParams', () => {
  it('treats two absent parameter sets as equal', () => {
    expect(sameParams(undefined, undefined)).toBe(true)
  })

  it('treats an absent set and an empty object as different', () => {
    expect(sameParams(undefined, {})).toBe(false)
  })

  it('ignores key order', () => {
    expect(sameParams({ a: 1, b: [2, 3] }, { b: [2, 3], a: 1 })).toBe(true)
  })

  it('notices a changed value nested inside an array', () => {
    expect(sameParams({ list: [1, 2] }, { list: [1, 3] })).toBe(false)
  })
})
