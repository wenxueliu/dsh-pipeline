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
import type { ReworkBrief, RunStatus, TaskDefinition, TaskStatus } from './types.ts'

/** A task's settlement after its attempts: the output it published, or why it failed. */
export type TaskOutcome =
  | { readonly output: string }
  | { readonly error: string; readonly failure?: FailureEnvelope | undefined }

/** An adopted output a resumed run did not execute again. */
export interface TaskAdoption {
  readonly output: string
  /**
   * Whether the output was carried from an earlier run. Only a resume carries
   * work, so adoption marks itself `restored` unless a caller says otherwise: a
   * re-entry into the same run replays its own steps and passes `false`.
   */
  readonly restored?: boolean | undefined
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
  /** 1-based rework round; absent reads as round 1. */
  round?: number | undefined
}

/** A task's state as a re-entry restores it, before the graph is driven again. */
export interface TaskSeed {
  readonly status: TaskStatus
  readonly output?: string | undefined
  /** Attempts the task already used, 1-based. */
  readonly attempt?: number | undefined
  /** Rework round the task is on. */
  readonly round?: number | undefined
}

/**
 * What the scheduler may do with a gated task.
 *
 * A gate is settled by a person, so the scheduler never decides on its own: the
 * service answers this request through whoever can ask, and an unanswered gate
 * simply stays closed.
 */
export type GateDecision =
  /** Release the task: its dependents may start. */
  | { readonly action: 'approve' }
  /** Reset the named task and everything downstream of it into a new round. */
  | { readonly action: 'return'; readonly target: string; readonly feedback: string }

/** A gate the scheduler is holding, as it reports one. */
export interface OpenGate {
  readonly taskId: string
  readonly round: number
  readonly output: string
  /** Where the work may be sent back to: the task itself and its ancestors, nearest first. */
  readonly targets: string[]
  /**
   * Who the template made accountable for this node, when it said.
   *
   * On the gate rather than only in the graph: a review is a decision about
   * someone's work, and the person approving may not be that person.
   */
  readonly owner?: string | undefined
}

/**
 * How a gate is settled.
 *
 * `ask` runs while the run is parked and may wait for hours; `undefined` means
 * nothing can ask right now, which leaves the gate open for {@link DagRun.settle}
 * to settle later rather than resolving it by default.
 */
export type GateHandler = (gate: OpenGate) => Promise<GateDecision | undefined>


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
   * task is recorded as done with `restored` set, which is what an adoption
   * carries; a re-entry's replay is adopted too, and marks itself as not restored.
   */
  adopt?: ReadonlyMap<string, TaskAdoption>
  /**
   * States a re-entry starts from, keyed by task id.
   *
   * A re-entry rebuilds a parked run after a restart: everything the recorded
   * run had already settled is seeded as it was, so driving the graph again
   * resumes at the gate instead of redoing the whole run.
   */
  initial?: ReadonlyMap<string, TaskSeed>
  /**
   * Settle a gate this scheduler is holding. Absent means no gate can be settled
   * from inside the run: a gated task then parks the run until {@link DagRun.settle}
   * is called from outside, which is the path the tools take.
   */
  askGate?: GateHandler
  /**
   * Report a settled gate, whichever path settled it: the card, or a tool call.
   * The scheduler does not record anything itself, so this is where a decision
   * becomes history.
   * @param gate - the gate that was holding, as it was reported.
   * @param decision - what was decided.
   * @param resetTasks - the tasks a return reset, in graph order.
   */
  onGateSettled?: (gate: OpenGate, decision: GateDecision, resetTasks: readonly string[]) => void
}

type TaskState = {
  readonly task: TaskDefinition
  status: TaskStatus
  output: string | undefined
  attempt: number
  /** 1-based rework round; advances when a person sends this task back. */
  round: number
}

/** Runs one DAG to settlement with bounded parallelism. */
export class DagRun {
  private readonly states: TaskState[]
  private readonly controller = new AbortController()
  private completion: Promise<Exclude<RunStatus, 'running'>> | undefined
  /** Resolves when a parked run has something new to consider; replaced per park. */
  private wake: (() => void) | undefined
  /** Gates currently holding the run, in task order. */
  private readonly gates = new Map<string, OpenGate>()
  /** `taskId:round` of every gate already offered to whoever can settle it. */
  private readonly asked = new Set<string>()
  /**
   * Gates with a question currently in flight, keyed the same way as {@link asked}.
   *
   * Distinct from `asked` on purpose. `asked` is "do not offer this gate again",
   * which has to survive the answer. This is "someone is looking at a card right
   * now", which stops being true the moment the card is answered or dismissed —
   * and a gate nobody is looking at is exactly the one a tool call may settle.
   */
  private readonly presenting = new Set<string>()
  /** Feedback a returned task has not yet been given, keyed by the task to redo. */
  private readonly briefs = new Map<string, ReworkBrief>()

  /**
   * @param options - task list and the callbacks that execute, record, and finalize them.
   */
  constructor(private readonly options: DagRunOptions) {
    this.states = options.tasks.map(task => {
      const seed = options.initial?.get(task.id)
      return {
        task,
        // A scheduler can never *start* mid-flight: a seed that says a task was
        // running describes work a dead process was doing, and only re-dispatching
        // it makes the run whole again.
        status: seed === undefined || seed.status === 'in_progress' ? 'pending' : seed.status,
        output: seed?.output,
        attempt: seed?.attempt ?? 0,
        round: seed?.round ?? 1,
      }
    })
    // A gate the seed restored is holding from the moment the run is live, so a
    // decision that arrives before the first drive() still finds it.
    for (const state of this.states) {
      if (state.status === 'awaiting_human') this.gates.set(state.task.id, this.gateOf(state))
    }
  }

  /** Stop scheduling and abort in-flight tasks. */
  abort(): void {
    if (!this.controller.signal.aborted) this.controller.abort()
    // A parked run holds no task to race, so its own wake is the only thing
    // that lets drive() notice the abort.
    this.wake?.()
  }

  /**
   * The gates holding this run right now.
   * @returns one entry per gated task, in task order.
   */
  openGates(): OpenGate[] {
    return this.states.filter(state => state.status === 'awaiting_human').map(state => this.gateOf(state))
  }

  /**
   * Which of this run's gates are already on screen.
   *
   * `asked` is the scheduler's own record of "a card was opened for this gate in
   * this round", which is the only place that fact exists: the ask is fired from
   * here, so a tool call reading the projection afterwards cannot know it.
   * @returns the `taskId:round` keys that have been presented.
   */
  presentedGates(): ReadonlySet<string> {
    return this.presenting
  }

  /**
   * Settle a gate from outside the run.
   *
   * This is the path a tool call takes: the model carries the person's decision
   * here. It is idempotent in the sense that matters — settling a task that is no
   * longer gated is a no-op, so a retried call cannot replay a return.
   * @param taskId - the gated task to settle.
   * @param decision - approve it, or send work back to a named task.
   * @returns whether the decision applied; false when that task was not gated.
   */
  settle(taskId: string, decision: GateDecision): boolean {
    const state = this.stateOf(taskId)
    if (state === undefined || state.status !== 'awaiting_human') return false
    const gate = this.gateOf(state)
    const reset: string[] = []
    const applied = decision.action === 'approve'
      ? this.approveGate(state)
      : this.returnGate(state, decision.target, decision.feedback, reset)
    if (!applied) return false
    this.options.onGateSettled?.(gate, decision, reset)
    this.wake?.()
    return true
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
      if (this.controller.signal.aborted) {
        await Promise.allSettled([...active])
        break
      }
      // Park before concluding anything: a run whose only outstanding work is a
      // gate is not finished, it is waiting, and a person may still send work back.
      if (active.size === 0) {
        if (this.gates.size > 0) {
          // Ask once the graph has nothing else to do, so a resumed gate and a
          // freshly opened one take exactly the same path.
          this.askOpenGates()
          await this.park()
          continue
        }
        break
      }
      await Promise.race(active)
    }
    if (this.controller.signal.aborted) {
      for (const state of this.states) {
        if (state.status === 'pending') this.transition(state, 'skipped', { error: 'run aborted', skippedBy: 'abort' })
        // A gate has no in-flight work, so an abort reaches it only here: the
        // person never decided, and the run is being stopped regardless.
        else if (state.status === 'awaiting_human') {
          this.gates.delete(state.task.id)
          this.transition(state, 'skipped', { error: 'run aborted', skippedBy: 'abort', round: state.round })
        }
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

  /**
   * Wait while the run holds at least one gate.
   *
   * Parking is not a spin: nothing here is scheduled, so the wait costs no
   * concurrency slot, no provider call, and no attempt. Whoever settles a gate
   * through {@link settle}, or aborts the run, resolves the same wait.
   */
  private park(): Promise<void> {
    return new Promise<void>(resolve => {
      const done = (): void => {
        this.wake = undefined
        resolve()
      }
      this.wake = done
      // An abort arriving between the loop's own check and this assignment would
      // otherwise leave the run parked forever.
      if (this.controller.signal.aborted) done()
    })
  }

  /**
   * Ask whoever can settle this gate, when the scheduler is allowed to ask.
   *
   * The answer is applied directly rather than queued: the caller here is the
   * person's channel, and a gate it approves should release dependents at once.
   * A refusal or a failure leaves the gate open — never approved by default.
   * @param state - the task that just reached its gate.
   */
  private openGate(state: TaskState): void {
    this.gates.set(state.task.id, this.gateOf(state))
  }

  /**
   * Offer every gate that has not been offered yet to whoever can settle it.
   *
   * One attempt per gate per round: a card that was shown and dismissed must not
   * be shown again in a loop, because the tool path can always settle the same
   * gate, and a gate nobody can settle stays open rather than resolving itself.
   */
  private askOpenGates(): void {
    const ask = this.options.askGate
    if (ask === undefined) return
    for (const gate of this.gates.values()) {
      const key = `${gate.taskId}:${String(gate.round)}`
      if (this.asked.has(key)) continue
      this.asked.add(key)
      this.presenting.add(key)
      void ask(gate).then(decision => {
        // The card is gone now, whatever the answer was: an unanswered one leaves
        // the gate open for the tool path rather than claiming a reader is there.
        this.presenting.delete(key)
        // The gate may have been settled from the outside (or aborted) while the
        // question was open; `settle` is what makes that harmless.
        if (decision === undefined) return
        if (decision.action === 'approve') this.settle(gate.taskId, decision)
        else this.settle(gate.taskId, { action: 'return', target: decision.target, feedback: decision.feedback })
      }, error => {
        this.presenting.delete(key)
        throw error
      })
    }
  }

  /**
   * Release one gated task: its dependents may start now.
   * @param state - the gated task.
   * @returns whether the gate was open.
   */
  private approveGate(state: TaskState): boolean {
    this.gates.delete(state.task.id)
    this.transition(state, 'done', { output: state.output, attempt: state.attempt, round: state.round })
    return true
  }

  /**
   * Send work back: reset the target and everything downstream into a new round.
   *
   * The reset set is closed under dependents on purpose. A task's output is read
   * by every dependent, so once the target's output stops counting, anything
   * already derived from it is stale too; keeping those outputs would let a stale
   * artifact satisfy a later gate.
   * @param gate - the gated task being settled.
   * @param target - where the work goes back to; must be the gate or an ancestor.
   * @param feedback - what the person said was wrong.
   * @param reset - filled with the tasks the reset touched, in graph order.
   * @returns whether the return applied.
   */
  private returnGate(gate: TaskState, target: string, feedback: string, reset: string[]): boolean {
    const ancestry = this.ancestryOf(gate.task.id)
    if (!ancestry.includes(target)) return false
    const finding = gate.output ?? ''
    const descendants = this.descendantsOf(target)
    if (!descendants.includes(gate.task.id)) descendants.push(gate.task.id)
    // The brief belongs to whatever the person actually sent back, and to the
    // gate whose output made the problem visible.
    this.briefs.set(target, {
      round: this.roundOf(target) + 1,
      sentBackFrom: gate.task.id,
      feedback,
      finding,
    })
    for (const id of descendants) {
      const state = this.stateOf(id)
      if (state === undefined) continue
      // A task that never started has no output to invalidate and no round to
      // close; advancing it would claim work it never did.
      if (state.status === 'pending') continue
      this.gates.delete(id)
      state.round += 1
      state.attempt = 0
      state.output = undefined
      reset.push(id)
      this.transition(state, 'pending', { round: state.round })
    }
    return true
  }

  /**
   * The tasks a return resets: the target and every task that reads it, directly
   * or through a chain.
   * @param target - the task the person sent work back to.
   * @returns task ids in graph order.
   */
  private descendantsOf(target: string): string[] {
    const reached = new Set([target])
    let grew = true
    while (grew) {
      grew = false
      for (const state of this.states) {
        if (reached.has(state.task.id)) continue
        if (!(state.task.depends_on ?? []).some(dependency => reached.has(dependency))) continue
        reached.add(state.task.id)
        grew = true
      }
    }
    return this.states.filter(state => reached.has(state.task.id)).map(state => state.task.id)
  }

  /**
   * The places a gated task may be sent back to: itself first, then its
   * ancestors, nearest first.
   *
   * A person reviewing a task can act on that task or on anything it was built
   * from; sending work "back" to a sibling or a dependent would not be a return.
   * @param taskId - the gated task.
   * @returns candidate target ids.
   */
  private ancestryOf(taskId: string): string[] {
    const order: string[] = [taskId]
    const seen = new Set(order)
    for (let index = 0; index < order.length; index += 1) {
      for (const dependency of this.stateOf(order[index] ?? '')?.task.depends_on ?? []) {
        if (seen.has(dependency)) continue
        seen.add(dependency)
        order.push(dependency)
      }
    }
    return order
  }

  private roundOf(id: string): number {
    return this.stateOf(id)?.round ?? 1
  }

  /**
   * Describe one gated task for the person who has to settle it.
   * @param state - the gated task.
   * @returns its identity, round, reviewable output, and possible targets.
   */
  private gateOf(state: TaskState): OpenGate {
    return {
      taskId: state.task.id,
      round: state.round,
      output: state.output ?? '',
      targets: this.ancestryOf(state.task.id),
      ...state.task.owner === undefined ? {} : { owner: state.task.owner },
    }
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
      // output was carried rather than produced. A re-entry adopts its own past
      // work, so it passes the mark through as absent.
      state.attempt = 1
      state.output = adoption.output
      // Adoption means "carried from somewhere else" unless the caller says
      // otherwise; only a re-entry passes `false`, because there it is the same
      // run replaying its own earlier steps.
      const restored = adoption.restored !== false
      this.transition(state, 'done', {
        output: adoption.output,
        dependsOn: [...(state.task.depends_on ?? [])],
        attempt: 1,
        round: state.round,
        ...restored ? { restored: true } : {},
      })
      return
    }

    // A returned task carries what the person said was wrong; the brief is
    // consumed here so a later round does not inherit an older explanation.
    const brief = this.briefs.get(state.task.id)
    this.briefs.delete(state.task.id)

    const upstream = new Map<string, string>()
    // Expansion publishes a dependency under the name its own template author
    // wrote; a hand-written graph has no aliases and keys by the task id itself.
    const names = state.task.upstreamNames
    for (const dependency of state.task.depends_on ?? []) {
      upstream.set(names?.[dependency] ?? dependency, this.stateOf(dependency)?.output ?? '')
    }
    const prompt = renderTaskPrompt(state.task, this.options.params, upstream, brief)

    while (true) {
      state.attempt += 1
      const attempt = state.attempt
      // The activation's first transition also publishes the task's dependency
      // edge, so a run recorded from the moment it starts draws the whole graph.
      this.transition(state, 'in_progress', {
        dependsOn: [...(state.task.depends_on ?? [])],
        attempt,
        round: state.round,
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
        // A gated task releases its dependents only once a person says so. The
        // work is already recorded, so the gate holds the graph, not the task,
        // and the task stops occupying a concurrency slot while it waits.
        if (state.task.human === true && !this.controller.signal.aborted) {
          this.transition(state, 'awaiting_human', { output: outcome.output, attempt, round: state.round })
          this.openGate(state)
          return
        }
        this.transition(state, 'done', { output: outcome.output, attempt, round: state.round })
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
      round?: number | undefined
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
      ...detail.round === undefined ? {} : { round: detail.round },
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
