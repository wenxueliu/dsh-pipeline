import { describe, expect, it } from 'vitest'
import { DagRun } from '../src/run.ts'
import type { DagRunOptions, TaskOutcome, TaskTransition } from '../src/run.ts'
import type { TaskDefinition, RunStatus } from '../src/types.ts'

const task = (id: string, depends_on?: string[]): TaskDefinition => ({
  id,
  do: `work ${id}`,
  ...depends_on === undefined ? {} : { depends_on },
})

type Executor = DagRunOptions['execute']

/** What a retry-enabled fixture allows: a budget and an optional clock. */
interface RetryFix {
  maxAttempts?: number
  wait?: (ms: number, signal: AbortSignal) => Promise<void>
}

function start(
  tasks: TaskDefinition[],
  execute: Executor,
  maxConcurrentTasks = 3,
  retry: RetryFix | undefined = undefined,
) {
  const transitions: TaskTransition[] = []
  const finished: Exclude<RunStatus, 'running'>[] = []
  const dag = new DagRun({
    tasks,
    maxConcurrentTasks,
    execute,
    onChange: change => { transitions.push(change) },
    onFinish: status => { finished.push(status) },
    // Retry is opt-in, so a fixture enables it explicitly; without one the
    // scheduler behaves exactly as it did before attempts existed.
    ...retry === undefined ? {} : {
      // A fake policy: retry while the outcome says so and the budget remains.
      decideRetry: (_task, failure, attempt) => {
        const budget = retry.maxAttempts ?? 3
        return failure.retryable && attempt < budget ? { delayMs: 0 } : undefined
      },
    },
    ...retry?.wait === undefined ? {} : { wait: retry.wait },
  })
  return { dag, transitions, finished }
}

const settles = (outcome: TaskOutcome, ms = 5, id = ''): Executor =>
  (_task, _prompt, _signal, started) => new Promise(resolve => {
    started(`child-${id}`, 'spawn')
    setTimeout(() => resolve(outcome), ms)
  })

describe('DagRun', () => {
  it('runs dependencies in order and passes upstream output', async () => {
    const order: string[] = []
    const prompts: string[] = []
    const execute: Executor = (item, prompt) => new Promise(resolve => {
      order.push(item.id)
      prompts.push(prompt)
      setTimeout(() => resolve({ output: `out-${item.id}` }), 2)
    })
    const { dag, finished } = start([task('a'), task('b', ['a']), task('c', ['b'])], execute, 2)
    await dag.start()
    expect(order).toEqual(['a', 'b', 'c'])
    expect(JSON.parse(prompts[1] ?? '{}').input.upstream).toEqual({ a: 'out-a' })
    expect(JSON.parse(prompts[2] ?? '{}').input.upstream).toEqual({ b: 'out-b' })
    expect(finished).toEqual(['succeeded'])
  })

  it('bounds concurrent tasks', async () => {
    let active = 0
    let peak = 0
    const execute: Executor = (_task, _prompt, _signal, started) => new Promise(resolve => {
      active += 1
      peak = Math.max(peak, active)
      started('child', 'spawn')
      setTimeout(() => {
        active -= 1
        resolve({ output: 'done' })
      }, 5)
    })
    const tasks = ['a', 'b', 'c', 'd', 'e', 'f'].map(id => task(id))
    const { dag, finished } = start(tasks, execute, 2)
    await dag.start()
    expect(peak).toBe(2)
    expect(finished).toEqual(['succeeded'])
  })

  it('skips transitive dependents of a failed task', async () => {
    const execute: Executor = id => Promise.resolve(
      id.id === 'a' ? { error: 'boom' } : { output: `out-${id.id}` },
    )
    const { dag, transitions, finished } = start(
      [task('a'), task('b', ['a']), task('c', ['b']), task('d')],
      execute,
    )
    await dag.start()
    const statuses = Object.fromEntries(transitions.map(change => [change.taskId, change.status]))
    expect(statuses).toMatchObject({ a: 'failed', b: 'skipped', c: 'skipped', d: 'done' })
    expect(finished).toEqual(['failed'])
  })

  it('aborts in-flight tasks and skips the rest', async () => {
    const execute: Executor = (_task, _prompt, signal, started) => new Promise(resolve => {
      started('child', 'spawn')
      signal.addEventListener('abort', () => resolve({ error: 'run aborted' }), { once: true })
    })
    const { dag, transitions, finished } = start([task('a'), task('b'), task('c')], execute, 1)
    const running = dag.start()
    await new Promise(resolve => setTimeout(resolve, 10))
    dag.abort()
    expect(await running).toBe('aborted')
    expect(finished).toEqual(['aborted'])
    const statuses = Object.fromEntries(transitions.map(change => [change.taskId, change.status]))
    expect(statuses.a).toBe('failed')
    expect(statuses.b).toBe('skipped')
    expect(statuses.c).toBe('skipped')
  })

  it('records the published child session on the transition', async () => {
    const { dag, transitions } = start([task('a')], settles({ output: 'x' }, 4, 'a-id'))
    await dag.start()
    expect(transitions.filter(change => change.status === 'in_progress').at(-1)?.childSessionId).toBe('child-a-id')
  })
})

/**
 * Retry, from the scheduler's side.
 *
 * The scheduler owns ordering, not policy: these tests drive it with an explicit
 * decision function and a fake clock, so they pin down "when does a second attempt
 * start, and when does the graph give up" without a provider or a real wait.
 */
describe('DagRun retry', () => {
  const failureAt = (attempt: number, retryable: boolean) => ({
    kind: 'HARD' as const,
    severity: 'HIGH' as const,
    retryable,
    message: `attempt ${attempt} failed`,
    attempt,
    observedAt: 0,
  })

  it('retries a failed task and keeps the last attempt\u2019s output', async () => {
    const attempts: number[] = []
    const { dag, transitions, finished } = start(
      [task('a')],
      (_task, _prompt, _signal, started, attempt) => {
        attempts.push(attempt)
        started(`child-${attempt}`, 'spawn')
        return Promise.resolve(attempt === 1 ? { error: 'boom', failure: failureAt(1, true) } : { output: 'ok' })
      },
      3,
      { maxAttempts: 2 },
    )
    await dag.start()
    expect(attempts).toEqual([1, 2])
    expect(finished).toEqual(['succeeded'])
    const last = transitions.filter(change => change.taskId === 'a').at(-1)
    expect(last).toMatchObject({ status: 'done', output: 'ok', attempt: 2 })
  })

  it('does not skip dependents while an attempt could still succeed', async () => {
    const { dag, transitions } = start(
      [task('a'), task('b', ['a'])],
      (_task, _prompt, _signal, _started, attempt) => Promise.resolve(
        attempt === 1 ? { error: 'flaky', failure: failureAt(1, true) } : { output: 'out-a' },
      ),
      3,
      { maxAttempts: 2 },
    )
    await dag.start()
    const statuses = transitions.filter(change => change.taskId === 'b').map(change => change.status)
    expect(statuses).not.toContain('skipped')
    expect(statuses.at(-1)).toBe('done')
  })

  it('skips dependents once the retry budget is spent', async () => {
    const { dag, transitions, finished } = start(
      [task('a'), task('b', ['a']), task('c', ['b'])],
      id => Promise.resolve(id.id === 'a' ? { error: 'always', failure: failureAt(1, true) } : { output: 'x' }),
      3,
      { maxAttempts: 2 },
    )
    await dag.start()
    const statuses = Object.fromEntries(transitions.map(change => [change.taskId, change.status]))
    expect(statuses).toMatchObject({ a: 'failed', b: 'skipped', c: 'skipped' })
    expect(finished).toEqual(['failed'])
  })

  it('does not retry a failure the policy calls terminal', async () => {
    let calls = 0
    const { dag, transitions } = start(
      [task('a')],
      () => {
        calls += 1
        return Promise.resolve({ error: 'no provider', failure: failureAt(1, false) })
      },
      3,
      { maxAttempts: 3 },
    )
    await dag.start()
    expect(calls).toBe(1)
    expect(transitions.at(-1)).toMatchObject({ status: 'failed' })
  })

  it('waits the decided delay before the next attempt, without real time passing', async () => {
    const clock: number[] = []
    const waits: number[] = []
    // An injectable clock: the delay is recorded, never slept, so the test pins
    // down the schedule instead of waiting for it.
    const instrumented = new DagRun({
      tasks: [task('a')],
      maxConcurrentTasks: 1,
      execute: (_item, _prompt, _signal, _started, attempt) => {
        clock.push(attempt)
        return Promise.resolve(attempt === 1 ? { error: 'flaky', failure: failureAt(1, true) } : { output: 'ok' })
      },
      onChange: () => undefined,
      onFinish: () => undefined,
      decideRetry: () => ({ delayMs: 250 }),
      wait: async ms => { waits.push(ms) },
    })
    await instrumented.start()
    expect(waits).toEqual([250])
    expect(clock).toEqual([1, 2])
  })

  it('reports the attempt number on each transition so a reader can count tries', async () => {
    const { dag, transitions } = start(
      [task('a')],
      (_task, _prompt, _signal, _started, attempt) => Promise.resolve(
        attempt < 3 ? { error: 'flaky', failure: failureAt(attempt, true) } : { output: 'ok' },
      ),
      3,
      { maxAttempts: 3 },
    )
    await dag.start()
    const startedAttempts = transitions.filter(change => change.status === 'in_progress').map(change => change.attempt)
    expect(startedAttempts).toEqual([1, 2, 3])
  })

  it('records every attempt\u2019s child session, so none is orphaned', async () => {
    const { dag, transitions } = start(
      [task('a')],
      (_task, _prompt, _signal, started, attempt) => {
        started(`child-${attempt}`, 'spawn')
        return Promise.resolve(attempt === 1 ? { error: 'flaky', failure: failureAt(1, true) } : { output: 'ok' })
      },
      3,
      { maxAttempts: 2 },
    )
    await dag.start()
    const sessions = transitions.map(change => change.childSessionId).filter(value => value !== undefined)
    expect(sessions).toEqual(['child-1', 'child-2'])
  })

  it('does not retry once the run is aborted', async () => {
    let calls = 0
    const { dag, finished } = start(
      [task('a')],
      (_task, _prompt, signal) => {
        calls += 1
        return new Promise(resolve => {
          signal.addEventListener('abort', () => resolve({ error: 'run aborted', failure: failureAt(1, true) }), { once: true })
        })
      },
      3,
      { maxAttempts: 4 },
    )
    const running = dag.start()
    await new Promise(resolve => setTimeout(resolve, 10))
    dag.abort()
    expect(await running).toBe('aborted')
    expect(calls).toBe(1)
    expect(finished).toEqual(['aborted'])
  })
})

describe('DagRun adoption', () => {
  it('adopts a finished task without executing it, and marks it restored', async () => {
    let calls = 0
    const transitions: TaskTransition[] = []
    const dag = new DagRun({
      tasks: [task('a'), task('b', ['a'])],
      maxConcurrentTasks: 2,
      adopt: new Map([['a', { output: 'from the earlier run' }]]),
      execute: item => {
        calls += 1
        return Promise.resolve({ output: `out-${item.id}` })
      },
      onChange: change => { transitions.push(change) },
      onFinish: () => undefined,
    })
    await dag.start()
    expect(calls).toBe(1)
    expect(transitions.find(change => change.taskId === 'a' && change.status === 'done'))
      .toMatchObject({ output: 'from the earlier run', restored: true })
  })

  it('feeds an adopted output to the dependents the run does execute', async () => {
    const prompts: string[] = []
    const dag = new DagRun({
      tasks: [task('a'), task('b', ['a'])],
      maxConcurrentTasks: 2,
      adopt: new Map([['a', { output: 'adopted' }]]),
      execute: (_item, prompt) => {
        prompts.push(prompt)
        return Promise.resolve({ output: 'fresh' })
      },
      onChange: () => undefined,
      onFinish: () => undefined,
    })
    await dag.start()
    expect(JSON.parse(prompts[0] ?? '{}').input.upstream).toEqual({ a: 'adopted' })
  })
})

describe('backoff and the concurrency bound', () => {
  it('holds the slot while a task waits out its backoff', async () => {
    // A task in backoff must not free its concurrency slot, or a burst of retries
    // would overrun maxConcurrentTasks once their timers fire together. The
    // observable is the settled-order: with one slot and four tasks that each fail
    // once, no task may start before the previous one settles — a freed slot
    // during backoff would let the next task start early.
    const settled: string[] = []
    const started: string[] = []
    const dag = new DagRun({
      tasks: [task('a'), task('b'), task('c'), task('d')],
      maxConcurrentTasks: 1,
      execute: (_item, _prompt, _signal, _started, attempt) => {
        return Promise.resolve(attempt === 1
          ? { error: 'flaky', failure: { kind: 'HARD', severity: 'HIGH', retryable: true, message: 'x', attempt, observedAt: 0 } }
          : { output: 'ok' })
      },
      onChange: change => {
        if (change.status === 'in_progress') started.push(change.taskId)
        if (change.status === 'done') settled.push(change.taskId)
      },
      onFinish: () => undefined,
      decideRetry: () => ({ delayMs: 5 }),
      // A real wait, so a task genuinely sits in backoff while the bound applies.
      wait: ms => new Promise(resolve => setTimeout(resolve, ms)),
    })
    await dag.start()
    // A retried task reports `in_progress` again instead of settling, so the
    // interleaving proves the slot was never released by a backoff: each task's
    // second attempt appears before the next task's first one.
    expect(started).toEqual(['a', 'a', 'b', 'b', 'c', 'c', 'd', 'd'])
    expect(settled).toEqual(['a', 'b', 'c', 'd'])
  })
})
