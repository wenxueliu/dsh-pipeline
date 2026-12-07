/**
 * In-memory DAG scheduler. Execution, recording, and teardown are callbacks, so the
 * scheduling rules are testable without Cordis, subagents, or a Session.
 *
 * A task may be attempted more than once. An attempt is one execution in a fresh
 * child Session; the task is what eventually settles
 * ([ADR 0004](../../docs/adr/0004-retry-is-a-policy-on-attempts-inside-a-task.md)).
 * The scheduler itself does not decide whether to retry — its caller owns the policy
 * and answers through {@link DagRunOptions.decideRetry} — so the ordering rules stay
 * testable with no policy, no clock, and no provider in sight.
 * @module dsh-pipeline/run
 */

import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { FailureEnvelope } from './failure.ts'
import { renderTaskPrompt } from './prompt.ts'
import type { RunStatus, TaskDefinition, TaskStatus } from './types.ts'

/** A task's settlement after its attempts: the output it published, or why it failed. */
export type TaskOutcome =
  | { readonly output: string }
  | { readonly error: string; readonly failure?: FailureEnvelope | undefined }

/** An adopted output a resumed run did not execute again. */
export interface TaskAdoption {
  readonly output: string
}

/** One transition the service records. */
export type TaskTransition = {
  taskId: string
  status: TaskStatus
  /** Dependency edges, sent with the first transition so the catalog can draw a DAG. */
  dependsOn?: string[]
  /** Subagent provider the task runs on, sent with its activation. */
  agent?: string
  childSessionId?: string
  output?: string
  error?: string
  /** The envelope behind a `failed` transition. */
  failure?: FailureEnvelope | undefined
  /** 1-based attempt this transition belongs to; increments per attempt. */
  attempt?: number | undefined
  /** Why a task was skipped. */
  skippedBy?: string | undefined
  /** Set on a task a resumed run adopted instead of running. */
  restored?: boolean | undefined
}

/** What a retry decision says: wait, or stop. */
export type RetryDecision = { readonly delayMs: number } | undefined

/** Collaborators the scheduler drives. */
export type DagRunOptions = {
  tasks: readonly TaskDefinition[]
  params?: JsonValue
  maxConcurrentTasks: number
  /**
   * Run one task attempt. `started` reports the published child session so the
   * transition record carries it; the signal aborts on run abort and task timeout.
   */
  execute: (
    task: TaskDefinition,
    prompt: string,
    signal: AbortSignal,
    started: (childSessionId: string, provider: string) => void,
    attempt: number,
  ) => Promise<TaskOutcome>
  onChange: (transition: TaskTransition) => void
  /** Called once with a terminal status after every task settled. */
  onFinish: (status: Exclude<RunStatus, 'running'>) => void
  /**
   * Decide whether a failed attempt gets another one. Absent means never retry,
   * which is exactly the behaviour of a template that authors no policy.
   * @param task - the task that failed.
   * @param failure - the classified failure.
   * @param attempt - the attempt that just failed, 1-based.
   * @returns the wait before the next attempt, or `undefined` to settle as failed.
   */
  decideRetry?: (
    task: TaskDefinition,
    failure: FailureEnvelope,
    attempt: number,
  ) => RetryDecision
  /**
   * Wait out a backoff. Injectable so a test can drive the schedule with a fake
   * clock instead of real time; defaults to a real timer that abort rejects.
   * @param ms - the delay.
   * @param signal - aborts on run abort.
   */
  wait?: (ms: number, signal: AbortSignal) => Promise<void>
  /**
   * Outputs a resumed run adopts instead of executing, keyed by task id. An adopted
   * task is recorded as done with `restored: true`.
   */
  adopt?: ReadonlyMap<string, TaskAdoption>
}

type TaskState = {
  readonly task: TaskDefinition
  status: TaskStatus
  output?: string
  attempt: number
}

/** Runs one DAG to settlement with bounded parallelism. */
export class DagRun {
  private readonly states: TaskState[]
  private readonly controller = new AbortController()
  private completion: Promise<Exclude<RunStatus, 'running'>> | undefined

  /**
   * @param options - task list and the callbacks that execute, record, and finalize them.
   */
  constructor(private readonly options: DagRunOptions) {
    this.states = options.tasks.map(task => ({ task, status: 'pending', attempt: 0 }))
  }

  /** Stop scheduling and abort in-flight tasks. */
  abort(): void {
    if (!this.controller.signal.aborted) this.controller.abort()
  }

  /**
   * Start driving the graph. Repeated calls share the one run.
   * @returns the terminal run status after every task settled and `onFinish` returned.
   */
  start(): Promise<Exclude<RunStatus, 'running'>> {
    this.completion ??= this.drive()
    return this.completion
  }

  private async drive(): Promise<Exclude<RunStatus, 'running'>> {
    const active = new Set<Promise<void>>()
    while (true) {
      this.spawnReady(active)
      if (active.size === 0) break
      if (this.controller.signal.aborted) {
        await Promise.allSettled([...active])
        break
      }
      await Promise.race(active)
    }
    if (this.controller.signal.aborted) {
      for (const state of this.states) {
        if (state.status === 'pending') this.transition(state, 'skipped', { error: 'run aborted', skippedBy: 'abort' })
      }
      this.options.onFinish('aborted')
      return 'aborted'
    }
    for (const state of this.states) {
      // A blocked task whose dependency chain was never skipped is a scheduler bug; fail it loudly.
      if (state.status === 'pending') this.transition(state, 'failed', { error: 'task was never runnable' })
    }
    const status = this.states.every(state => state.status === 'done') ? 'succeeded' : 'failed'
    this.options.onFinish(status)
    return status
  }

  private spawnReady(active: Set<Promise<void>>): void {
    if (this.controller.signal.aborted) return
    for (const state of this.states) {
      if (active.size >= this.options.maxConcurrentTasks) return
      if (state.status !== 'pending') continue
      if (!(state.task.depends_on ?? []).every(dependency => this.stateOf(dependency)?.status === 'done')) continue
      const task = this.runTask(state)
      active.add(task)
      void task.then(() => { active.delete(task) }, () => { active.delete(task) })
    }
  }

  /**
   * Run one task to settlement, retrying while the policy allows.
   * @param state - the task state to drive.
   */
  private async runTask(state: TaskState): Promise<void> {
    const adoption = this.options.adopt?.get(state.task.id)
    if (adoption !== undefined) {
      // A resumed run still draws the whole graph: publish the edges and the
      // adopted output, and leave the `restored` mark so a reader can tell this
      // output was carried rather than produced.
      state.attempt = 1
      state.output = adoption.output
      this.transition(state, 'done', {
        output: adoption.output,
        dependsOn: [...(state.task.depends_on ?? [])],
        attempt: 1,
        restored: true,
      })
      return
    }

    const upstream = new Map<string, string>()
    for (const dependency of state.task.depends_on ?? []) {
      upstream.set(dependency, this.stateOf(dependency)?.output ?? '')
    }
    const prompt = renderTaskPrompt(state.task, this.options.params, upstream)

    while (true) {
      state.attempt += 1
      const attempt = state.attempt
      // The activation's first transition also publishes the task's dependency
      // edge, so a run recorded from the moment it starts draws the whole graph.
      this.transition(state, 'in_progress', {
        dependsOn: [...(state.task.depends_on ?? [])],
        attempt,
        ...state.task.agent === undefined ? {} : { agent: state.task.agent },
      })
      let outcome: TaskOutcome
      try {
        outcome = await this.options.execute(
          state.task,
          prompt,
          this.controller.signal,
          (childSessionId, provider) => {
            this.transition(state, 'in_progress', {
              childSessionId,
              attempt,
              ...provider === undefined ? {} : { agent: provider },
            })
          },
          attempt,
        )
      } catch (error: unknown) {
        outcome = { error: error instanceof Error ? error.message : String(error) }
      }
      if (!('error' in outcome)) {
        state.output = outcome.output
        this.transition(state, 'done', { output: outcome.output, attempt })
        return
      }

      const failure = outcome.failure
      // A run abort is the operator's stop, not a failure to retry.
      const decision = this.controller.signal.aborted || failure === undefined || this.options.decideRetry === undefined
        ? undefined
        : this.options.decideRetry(state.task, failure, attempt)
      if (decision === undefined) {
        this.transition(state, 'failed', {
          error: outcome.error,
          attempt,
          ...failure === undefined ? {} : { failure },
        })
        this.skipDependents(state.task.id, `dependency "${state.task.id}" failed`)
        return
      }
      const wait = this.options.wait ?? realWait
      try {
        await wait(decision.delayMs, this.controller.signal)
      } catch {
        // The abort rejected the wait; settle failed and let drive() close the run.
        this.transition(state, 'failed', {
          error: outcome.error,
          attempt,
          ...failure === undefined ? {} : { failure },
        })
        return
      }
    }
  }

  private skipDependents(failedId: string, reason: string): void {
    const queue = [failedId]
    while (true) {
      const id = queue.shift()
      if (id === undefined) return
      for (const state of this.states) {
        if (state.status !== 'pending') continue
        if (!(state.task.depends_on ?? []).includes(id)) continue
        this.transition(state, 'skipped', { error: reason, skippedBy: id })
        queue.push(state.task.id)
      }
    }
  }

  private stateOf(id: string): TaskState | undefined {
    return this.states.find(state => state.task.id === id)
  }

  /**
   * Record one state change.
   * @param state - the task that changed.
   * @param status - its new status.
   * @param detail - the fields this transition publishes.
   */
  private transition(
    state: TaskState,
    status: TaskStatus,
    detail: {
      output?: string | undefined
      error?: string | undefined
      childSessionId?: string | undefined
      dependsOn?: string[] | undefined
      agent?: string | undefined
      failure?: FailureEnvelope | undefined
      attempt?: number | undefined
      skippedBy?: string | undefined
      restored?: boolean | undefined
    } = {},
  ): void {
    const { childSessionId, dependsOn } = detail
    if (state.status === status && childSessionId === undefined && dependsOn === undefined) return
    state.status = status
    this.options.onChange({
      taskId: state.task.id,
      status,
      ...dependsOn === undefined ? {} : { dependsOn },
      ...detail.agent === undefined ? {} : { agent: detail.agent },
      ...detail.output === undefined ? {} : { output: detail.output },
      ...detail.error === undefined ? {} : { error: detail.error },
      ...childSessionId === undefined ? {} : { childSessionId },
      ...detail.failure === undefined ? {} : { failure: detail.failure },
      ...detail.attempt === undefined ? {} : { attempt: detail.attempt },
      ...detail.skippedBy === undefined ? {} : { skippedBy: detail.skippedBy },
      ...detail.restored === undefined ? {} : { restored: detail.restored },
    })
  }
}

/**
 * The default backoff: a real timer, rejected by the run's abort.
 * @param ms - the delay.
 * @param signal - aborts on run abort.
 * @returns a promise that resolves after the delay.
 */
function realWait(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason)
      return
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}
