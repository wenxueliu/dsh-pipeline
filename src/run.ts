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
import { aggregateResults, budgetDecision, resolveReturnBudget } from './check.ts'
import type { CheckHistoryEntry, CheckResult, FailingCheck } from './check.ts'
import { computeLevels } from './dag.ts'
import { classifyFailure } from './failure.ts'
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
  /** Automatic returns this check node has made; absent reads as 0. */
  returns?: number | undefined
}

/** A task's state as a re-entry restores it, before the graph is driven again. */
export interface TaskSeed {
  readonly status: TaskStatus
  readonly output?: string | undefined
  /** Attempts the task already used, 1-based. */
  readonly attempt?: number | undefined
  /** Rework round the task is on. */
  readonly round?: number | undefined
  /** Automatic returns a check node already made; carried across a resume. */
  readonly returns?: number | undefined
  /** The failure signature of its last automatic return, when one was recorded. */
  readonly lastSignature?: string | undefined
  /** Earlier rounds of a check node, as its next checker reads them. */
  readonly history?: readonly CheckHistoryEntry[] | undefined
  /** Whether this gate is a check escalation rather than a person's review. */
  readonly escalated?: boolean | undefined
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
  /**
   * Set when a check node, not a person's review, put the run here: its automatic
   * return budget is spent, or its checks could not attribute the failure.
   */
  readonly escalated?: boolean | undefined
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
  /**
   * Run a check node's verifiers and report one result per check, in declaration
   * order. The scheduler aggregates them and applies the return; it never talks
   * to a provider or a shell itself.
   * @param task - the check node.
   * @param artifacts - outputs under review, keyed by their recorded ids.
   * @param signal - aborts on run abort or the group's deadline.
   * @param started - reports a check's child Session as soon as it publishes.
   * @param attempt - 1-based attempt of the whole group.
   * @returns one result per check; absent entries are treated as mechanical failures.
   */
  executeChecks?: (
    task: TaskDefinition,
    artifacts: ReadonlyMap<string, string>,
    history: readonly CheckHistoryEntry[],
    signal: AbortSignal,
    started: (index: number, childSessionId: string, provider: string) => void,
    attempt: number,
  ) => Promise<readonly CheckResult[]>
  /**
   * Report one check's result, before the group's decision is applied, so the
   * service can record what each verifier said.
   * @param taskId - the check node.
   * @param round - the round the result belongs to.
   * @param result - what that check found.
   */
  onCheckResult?: (taskId: string, round: number, result: CheckResult) => void
  /**
   * The operator's ceiling on a check node's automatic returns. A template may
   * ask for fewer; the ceiling wins.
   */
  maxCheckReturns?: number
  /**
   * How many child sessions one check node may run at once. The scheduler
   * reserves this many concurrency slots for the group, so a check node cannot
   * exceed `maxConcurrentTasks` by starting its verifiers in parallel.
   */
  maxCheckParallelism?: number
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
  /** Automatic returns this check node has made, across rounds and resumes. */
  returns: number
  /** The failure signature its last automatic return carried, when it made one. */
  lastSignature: string | undefined
  /** Set while a check node is parked for a person rather than for a review. */
  escalated: boolean
  /** Earlier rounds of a check node; what lets a checker notice a repeat. */
  history: CheckHistoryEntry[]
}

/** Runs one DAG to settlement with bounded parallelism. */
export class DagRun {
  private readonly states: TaskState[]
  private readonly controller = new AbortController()
  private completion: Promise<Exclude<RunStatus, 'running'>> | undefined
  /** Resolves when a parked run has something new to consider; replaced per park. */
  private wake: (() => void) | undefined
  /** Concurrency slots currently reserved, counting a check group as several. */
  private slots = 0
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
  /** Topological level per task id, computed once: a return ranks its candidates by it. */
  private readonly levels: Record<string, number>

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
        returns: seed?.returns ?? 0,
        lastSignature: seed?.lastSignature,
        history: [...seed?.history ?? []],
        escalated: seed?.escalated ?? false,
      }
    })
    this.levels = computeLevels(options.tasks)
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
    // A person taking over is a fresh start: the repeated-signature guard must not
    // immediately escalate the next automatic round because the previous one
    // looked the same. The budget itself still stands.
    if (decision.action === 'return') state.lastSignature = undefined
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
    state.escalated = false
    this.transition(state, 'done', {
      output: state.output,
      attempt: state.attempt,
      round: state.round,
      ...state.returns === 0 ? {} : { returns: state.returns },
    })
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
      state.escalated = false
      reset.push(id)
      this.transition(state, 'pending', {
        round: state.round,
        ...state.returns === 0 ? {} : { returns: state.returns },
      })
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
      ...state.escalated ? { escalated: true } : {},
    }
  }

  private spawnReady(active: Set<Promise<void>>): void {
    if (this.controller.signal.aborted) return
    for (const state of this.states) {
      if (state.status !== 'pending') continue
      if (!(state.task.depends_on ?? []).every(dependency => this.stateOf(dependency)?.status === 'done')) continue
      const cost = this.concurrencyCost(state)
      // A check group is several children behind one promise, so counting
      // promises would let it exceed the host's budget. A cheaper task later in
      // the list may still fit, so skip rather than stop.
      if (this.slots + cost > this.options.maxConcurrentTasks) continue
      this.slots += cost
      const task = this.runTask(state)
      active.add(task)
      const release = (): void => {
        this.slots -= cost
        active.delete(task)
      }
      void task.then(release, release)
    }
  }

  /**
   * How many concurrency slots one task occupies while it runs.
   *
   * A plain task is one child Session. A check node is a group: it reserves as
   * many slots as it may run verifiers at once, capped by the group's own limit
   * and by the run's budget.
   * @param state - the task about to start.
   * @returns the slots to reserve, at least one.
   */
  private concurrencyCost(state: TaskState): number {
    const checks = state.task.checks
    if (checks === undefined || checks.length === 0) return 1
    const limit = this.options.maxCheckParallelism ?? 4
    return Math.max(1, Math.min(checks.length, limit, this.options.maxConcurrentTasks))
  }

  /**
   * Run one task to settlement, retrying while the policy allows.
   *
   * A plain task runs one child Session per attempt. A check node runs its
   * verifiers instead and settles through the same gate vocabulary: passing is
   * `done`, rejecting the work is a return into a new round, and a budget that is
   * spent parks the run for a person.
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
        ...state.returns === 0 ? {} : { returns: state.returns },
        ...restored ? { restored: true } : {},
      })
      return
    }

    // A returned task carries what the person said was wrong; the brief is
    // consumed here so a later round does not inherit an older explanation.
    const brief = this.briefs.get(state.task.id)
    this.briefs.delete(state.task.id)

    // Expansion publishes a dependency under the name its own template author
    // wrote; a hand-written graph has no aliases and keys by the task id itself.
    const upstream = this.artifactsOf(state)
    const prompt = renderTaskPrompt(state.task, this.options.params, upstream, brief)
    const checks = state.task.checks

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

      if (checks !== undefined && checks.length > 0) {
        const outcome = await this.attemptChecks(state, upstream, attempt)
        if (outcome.kind === 'settled') return
        if (!(await this.retryOrFail(state, outcome.error, outcome.failure, attempt))) return
        continue
      }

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
      if (!(await this.retryOrFail(state, outcome.error, outcome.failure, attempt))) return
    }
  }

  /**
   * Collect the outputs a task's dependencies published, keyed the way the task's
   * own template author named them.
   * @param state - the task whose dependencies are read.
   * @returns the upstream outputs; a missing dependency contributes an empty string.
   */
  private artifactsOf(state: TaskState): Map<string, string> {
    const artifacts = new Map<string, string>()
    const names = state.task.upstreamNames
    for (const dependency of state.task.depends_on ?? []) {
      const source = this.stateOf(dependency)
      // A check publishes a verdict, not an artifact: depending on it buys
      // ordering only, so its output never reaches a downstream prompt.
      if (source?.task.checks !== undefined) continue
      artifacts.set(names?.[dependency] ?? dependency, source?.output ?? '')
    }
    return artifacts
  }

  /**
   * Run a check node's group once and apply its decision.
   *
   * The service executes the verifiers; everything here is routing: aggregate the
   * verdicts, consult the return budget, then release, return, or escalate.
   * @param state - the check node.
   * @param artifacts - the outputs under review.
   * @param attempt - the group's 1-based attempt.
   * @returns `settled` when the node moved, or the failure that may still retry.
   */
  private async attemptChecks(
    state: TaskState,
    artifacts: ReadonlyMap<string, string>,
    attempt: number,
  ): Promise<{ kind: 'settled' } | { kind: 'failed'; error: string; failure: FailureEnvelope }> {
    const checks = state.task.checks ?? []
    const execute = this.options.executeChecks
    if (execute === undefined) {
      return this.checkFailure(state, 'this host cannot run checks', attempt)
    }
    let results: readonly CheckResult[]
    let reportedSession = false
    try {
      results = await execute(
        state.task,
        artifacts,
        state.history,
        this.controller.signal,
        (_index, childSessionId, provider) => {
          if (reportedSession) return
          reportedSession = true
          this.transition(state, 'in_progress', {
            childSessionId,
            attempt,
            ...provider === '' ? {} : { agent: provider },
          })
        },
        attempt,
      )
    } catch (error: unknown) {
      results = [{
        index: 0,
        kind: checks[0]?.kind ?? 'model',
        mechanical: error instanceof Error ? error.message : String(error),
      }]
    }
    // A service that answers for only some checks leaves a hole in the group, and
    // a missing answer is not a pass.
    const settled = checks.map((check, index) => results.find(result => result.index === index) ?? {
      index,
      kind: check.kind,
      mechanical: 'the check produced no result',
    })
    for (const result of settled) this.options.onCheckResult?.(state.task.id, state.round, result)

    const decision = aggregateResults(settled, this.levels)
    if (decision.kind === 'mechanical') {
      return this.checkFailure(state, decision.problems.join('; '), attempt)
    }
    if (decision.kind === 'pass') {
      state.output = `${String(settled.length)} check${settled.length === 1 ? '' : 's'} passed`
      this.transition(state, 'done', {
        output: state.output,
        attempt,
        round: state.round,
        ...state.returns === 0 ? {} : { returns: state.returns },
      })
      return { kind: 'settled' }
    }
    if (decision.kind === 'escalate') {
      this.remember(state, null, decision.findings, decision.feedback)
      this.escalate(state, decision.feedback, attempt, 'no check could attribute the failure')
      return { kind: 'settled' }
    }
    if (!this.ancestryOf(state.task.id).includes(decision.target)) {
      return this.checkFailure(
        state,
        `check returned work to "${decision.target}", which is not upstream of "${state.task.id}"`,
        attempt,
      )
    }
    const budget = resolveReturnBudget(state.task.maxReturns, this.options.maxCheckReturns ?? 3)
    const action = budgetDecision(state.returns, budget, decision.signature, state.lastSignature)
    if (action !== 'return') {
      this.remember(state, decision.target, decision.findings, decision.feedback)
      this.escalate(
        state,
        decision.feedback,
        attempt,
        action === 'repeated'
          ? 'the same checks failed again after a rerun'
          : `the automatic return budget of ${String(budget)} is spent`,
      )
      return { kind: 'settled' }
    }
    state.returns += 1
    state.lastSignature = decision.signature
    this.remember(state, decision.target, decision.findings, decision.feedback)
    state.output = decision.feedback
    const reset: string[] = []
    this.returnGate(state, decision.target, decision.feedback, reset)
    return { kind: 'settled' }
  }

  /**
   * Keep one failed round for the next checker to read.
   *
   * Without it a checker cannot tell "the same defect survived the rerun" from
   * "a new defect appeared", which is the difference between escalating early
   * and spending another round.
   * @param state - the check node.
   * @param target - where the round sent work, or null when it escalated.
   * @param findings - the failing checks.
   * @param feedback - the composed brief.
   */
  private remember(
    state: TaskState,
    target: string | null,
    findings: readonly FailingCheck[],
    feedback: string,
  ): void {
    state.history.push({
      round: state.round,
      failed: findings.map(finding => `${finding.kind} #${String(finding.index)}`),
      target,
      feedback,
    })
  }

  /**
   * Classify a mechanical check failure, which may still be retried.
   * @param state - the check node.
   * @param message - what the host observed.
   * @param attempt - the 1-based attempt.
   * @returns the failure a caller hands back to {@link retryOrFail}.
   */
  private checkFailure(
    _state: TaskState,
    message: string,
    attempt: number,
  ): { kind: 'failed'; error: string; failure: FailureEnvelope } {
    return {
      kind: 'failed',
      error: message,
      failure: classifyFailure({ message, attempt, at: Date.now(), expectsOutput: false }),
    }
  }

  /**
   * Park a check node for a person, with everything the checkers said.
   * @param state - the check node.
   * @param feedback - the composed failures.
   * @param attempt - the 1-based attempt that failed.
   * @param reason - why the automatic path stopped.
   */
  private escalate(state: TaskState, feedback: string, attempt: number, reason: string): void {
    state.escalated = true
    state.output = `${feedback}\n\nescalated to a person: ${reason}`
    this.transition(state, 'awaiting_human', {
      output: state.output,
      attempt,
      round: state.round,
      ...state.returns === 0 ? {} : { returns: state.returns },
    })
    this.openGate(state)
  }

  /**
   * Settle one failed attempt: wait and retry when the policy allows, otherwise
   * fail the task and skip its downstream closure.
   * @param state - the task.
   * @param error - the failure message.
   * @param failure - the classified envelope, when there is one.
   * @param attempt - the 1-based attempt that failed.
   * @returns whether the task will be attempted again.
   */
  private async retryOrFail(
    state: TaskState,
    error: string,
    failure: FailureEnvelope | undefined,
    attempt: number,
  ): Promise<boolean> {
    // A run abort is the operator's stop, not a failure to retry.
    const decision = this.controller.signal.aborted || failure === undefined || this.options.decideRetry === undefined
      ? undefined
      : this.options.decideRetry(state.task, failure, attempt)
    if (decision === undefined) {
      this.transition(state, 'failed', {
        error,
        attempt,
        ...failure === undefined ? {} : { failure },
      })
      this.skipDependents(state.task.id, `dependency "${state.task.id}" failed`)
      return false
    }
    const wait = this.options.wait ?? realWait
    try {
      await wait(decision.delayMs, this.controller.signal)
    } catch {
      // The abort rejected the wait; settle failed and let drive() close the run.
      this.transition(state, 'failed', {
        error,
        attempt,
        ...failure === undefined ? {} : { failure },
      })
      return false
    }
    return true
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
      returns?: number | undefined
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
      ...detail.returns === undefined ? {} : { returns: detail.returns },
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
