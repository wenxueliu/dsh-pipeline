/**
 * The scheduler's half of check gates: a group's verdict releases, returns, or
 * parks the run, and the return budget is what keeps a failing checker from
 * spending indefinitely.
 */
import { describe, expect, it } from 'vitest'
import { DagRun } from '../src/run.ts'
import type { CheckHistoryEntry, CheckResult } from '../src/check.ts'
import type { DagRunOptions, TaskTransition } from '../src/run.ts'
import type { ModelCheckSpec, RunStatus, TaskDefinition } from '../src/types.ts'

const spec = (target: string | null): ModelCheckSpec => ({
  kind: 'model',
  rubric: 'judge the work',
  causes: [{ id: 'gap', when: 'something is missing', target }],
})

const task = (id: string, depends_on?: string[], overrides: Partial<TaskDefinition> = {}): TaskDefinition => ({
  id,
  do: `work ${id}`,
  ...depends_on === undefined ? {} : { depends_on },
  ...overrides,
})

const checkNode = (id: string, depends_on: string[], overrides: Partial<TaskDefinition> = {}): TaskDefinition => ({
  id,
  depends_on,
  checks: [spec('a')],
  ...overrides,
})

const fail = (index = 0, target: string | null = 'a'): CheckResult => ({
  index,
  kind: 'model',
  pass: false,
  cause: 'gap',
  target,
  reason: `check ${String(index)} rejected the work`,
  evidence: { task: 'a', quote: 'work a' },
})

const pass = (index = 0): CheckResult => ({ index, kind: 'model', pass: true })

interface Fixture {
  dag: DagRun
  transitions: TaskTransition[]
  finished: Exclude<RunStatus, 'running'>[]
  artifacts: (readonly string[])[]
  history: (readonly CheckHistoryEntry[])[]
}

interface Options {
  tasks: TaskDefinition[]
  groups: readonly (readonly CheckResult[])[]
  maxReturns?: number
  maxConcurrentTasks?: number
  execute?: DagRunOptions['execute']
  decideRetry?: DagRunOptions['decideRetry']
  executeChecks?: DagRunOptions['executeChecks']
}

function start(options: Options): Fixture {
  const transitions: TaskTransition[] = []
  const finished: Exclude<RunStatus, 'running'>[] = []
  const artifacts: (readonly string[])[] = []
  const history: (readonly CheckHistoryEntry[])[] = []
  let group = 0
  const dag = new DagRun({
    tasks: options.tasks,
    maxConcurrentTasks: options.maxConcurrentTasks ?? 3,
    maxCheckReturns: options.maxReturns ?? 3,
    execute: options.execute ?? (item => Promise.resolve({ output: `work ${item.id}` })),
    executeChecks: options.executeChecks ?? (async (_task, seen, past) => {
      artifacts.push([...seen.keys()])
      history.push([...past])
      const results = options.groups[group] ?? []
      group += 1
      return results
    }),
    ...options.decideRetry === undefined ? {} : { decideRetry: options.decideRetry },
    onChange: change => { transitions.push(change) },
    onFinish: status => { finished.push(status) },
  })
  return { dag, transitions, finished, artifacts, history }
}

describe('check nodes', () => {
  it('releases dependents when every check passes, without leaking the verdict', async () => {
    const fixture = start({
      tasks: [task('a'), checkNode('verify', ['a']), task('b', ['a', 'verify'])],
      groups: [[pass()]],
    })
    const status = await fixture.dag.start()
    expect(status).toBe('succeeded')
    expect(fixture.transitions.filter(change => change.taskId === 'verify').map(change => change.status))
      .toEqual(['in_progress', 'done'])
  })

  it('gives the group its artifacts and nothing else', async () => {
    const fixture = start({
      tasks: [task('a'), checkNode('verify', ['a'])],
      groups: [[pass()]],
    })
    await fixture.dag.start()
    expect(fixture.artifacts).toEqual([['a']])
  })

  it('returns work to the declared target and reruns the group', async () => {
    const fixture = start({
      tasks: [task('a'), checkNode('verify', ['a']), task('b', ['a', 'verify'])],
      groups: [[fail()], [pass()]],
      maxReturns: 2,
    })
    const status = await fixture.dag.start()
    expect(status).toBe('succeeded')
    const rounds = fixture.transitions.filter(change => change.taskId === 'a' && change.round !== undefined).map(change => change.round)
    expect(rounds).toContain(2)
    // The group re-ran once with the first round recorded as history.
    expect(fixture.history).toHaveLength(2)
    expect(fixture.history[1]?.[0]).toMatchObject({ round: 1, target: 'a', failed: ['model #0'] })
  })

  it('escalates when the return budget is spent', async () => {
    // Two different targets so the repeated-signature guard does not fire first.
    const fixture = start({
      tasks: [task('a'), task('a2'), checkNode('verify', ['a', 'a2'], { maxReturns: 1 })],
      groups: [[fail(0, 'a')], [fail(0, 'a2')]],
      maxReturns: 1,
    })
    const running = fixture.dag.start()
    await waitFor(() => fixture.dag.openGates().length > 0)
    const gate = fixture.dag.openGates()[0]
    expect(gate).toMatchObject({ taskId: 'verify', escalated: true })
    expect(gate?.output).toContain('automatic return budget')
    expect(fixture.dag.settle('verify', { action: 'approve' })).toBe(true)
    expect(await running).toBe('succeeded')
  })

  it('escalates immediately when the same failures repeat', async () => {
    const fixture = start({
      tasks: [task('a'), checkNode('verify', ['a'], { maxReturns: 5 })],
      groups: [[fail()], [fail()]],
      maxReturns: 5,
    })
    const running = fixture.dag.start()
    await waitFor(() => fixture.dag.openGates().length > 0)
    expect(fixture.dag.openGates()[0]?.escalated).toBe(true)
    expect(fixture.dag.openGates()[0]?.output).toContain('same checks failed again')
    fixture.dag.settle('verify', { action: 'approve' })
    await running
  })

  it('escalates when no check can attribute the failure', async () => {
    const fixture = start({
      tasks: [task('a'), checkNode('verify', ['a'])],
      groups: [[fail(0, null)]],
    })
    const running = fixture.dag.start()
    await waitFor(() => fixture.dag.openGates().length > 0)
    expect(fixture.dag.openGates()[0]?.output).toContain('could attribute')
    fixture.dag.settle('verify', { action: 'approve' })
    await running
  })

  it('treats a mechanical check failure as a failed attempt, never a return', async () => {
    const fixture = start({
      tasks: [task('a'), checkNode('verify', ['a']), task('b', ['a', 'verify'])],
      groups: [],
      executeChecks: async () => [{ index: 0, kind: 'model', mechanical: 'the verdict was not JSON' }],
      decideRetry: () => undefined,
    })
    const status = await fixture.dag.start()
    expect(status).toBe('failed')
    expect(fixture.transitions.find(change => change.taskId === 'verify' && change.status === 'failed')?.failure)
      .toMatchObject({ kind: 'HARD' })
    expect(fixture.transitions.find(change => change.taskId === 'b')?.status).toBe('skipped')
  })

  it('retries a mechanical check failure while the policy allows', async () => {
    let calls = 0
    const fixture = start({
      tasks: [task('a'), checkNode('verify', ['a'])],
      groups: [],
      executeChecks: async () => {
        calls += 1
        return calls === 1
          ? [{ index: 0, kind: 'model', mechanical: 'the verdict was not JSON' }]
          : [pass()]
      },
      decideRetry: (_task, failure) => failure.retryable ? { delayMs: 0 } : undefined,
    })
    expect(await fixture.dag.start()).toBe('succeeded')
    expect(calls).toBe(2)
  })

  it('reserves one slot per running check so a group cannot exceed the budget', async () => {
    let running = 0
    let peak = 0
    const fixture = start({
      tasks: [task('a'), checkNode('verify', ['a'], { checks: [spec('a'), spec('a')] }), task('x', ['a'])],
      groups: [],
      maxConcurrentTasks: 2,
      execute: () => new Promise(resolve => {
        running += 1
        peak = Math.max(peak, running)
        setTimeout(() => {
          running -= 1
          resolve({ output: 'out' })
        }, 5)
      }),
      executeChecks: async () => {
        running += 2
        peak = Math.max(peak, running)
        await new Promise(resolve => setTimeout(resolve, 10))
        running -= 2
        return [pass(0), pass(1)]
      },
    })
    // Two slots are all there are: the independent task must wait for the group.
    const status = await fixture.dag.start()
    expect(status).toBe('succeeded')
    expect(peak).toBeLessThanOrEqual(2)
  })

  it('lets a person send escalated work back without spending the automatic budget', async () => {
    const fixture = start({
      tasks: [task('a'), checkNode('verify', ['a']), task('b', ['a', 'verify'])],
      groups: [[fail(0, null)], [pass()]],
      maxReturns: 2,
    })
    const running = fixture.dag.start()
    await waitFor(() => fixture.dag.openGates().length > 0)
    expect(fixture.dag.settle('verify', { action: 'return', target: 'a', feedback: 'attribute it' })).toBe(true)
    expect(await running).toBe('succeeded')
  })
})

/**
 * Wait until a predicate holds, without depending on a specific timing.
 * @param predicate - the condition to wait for.
 * @returns a promise that resolves once it is true.
 */
async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 1))
  }
  throw new Error('condition did not become true')
}
