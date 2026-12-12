/**
 * Pipeline vocabulary: template definitions, run and task status, and the views the tools return.
 * Ids stay plain strings; they cross a tool-JSON boundary where branding buys no validation.
 * Optional properties admit `undefined` explicitly so zod-derived records and the tool boundary
 * agree under `exactOptionalPropertyTypes`.
 * @module dsh-pipeline/types
 */

import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { FailureEnvelope } from './failure.ts'

/** How many attempts a task may use and how long to wait between them. */
export type RetryPolicyView = {
  /** Total attempts allowed, including the first; 1 (or absent) means no retry. */
  maxAttempts?: number | undefined
  /** Base wait before the first retry, in milliseconds. */
  backoffMs?: number | undefined
  /** Cap on a single wait, in milliseconds. */
  maxBackoffMs?: number | undefined
}

/**
 * A task that is not executed itself: when a run starts, this template version's
 * graph is spliced into the parent graph, and the reference node disappears.
 *
 * A reference carries no execution settings. The tasks it contributes keep their
 * own instructions, retry policies, gates, and owners from the referenced version.
 */
export type SubPipelineRef = {
  /** The template whose graph is spliced in. */
  templateId: string
  /**
   * The version to splice. Absent means "whatever the template serves when the
   * run starts": the expansion records that number, so retries, re-entry, and
   * resume all execute the same graph.
   */
  version?: number | undefined
}

/**
 * One declared failure cause on a model check.
 *
 * The checker classifies into this list; the host routes the answer. `target`
 * is the node the work goes back to, or `null` when this cause means "I cannot
 * attribute this" and the decision belongs to a person.
 */
export type CheckCause = {
  id: string
  /** What this cause means, in the checker's words. It is the classification rubric. */
  when: string
  target: string | null
}

/** A verifier that judges artifacts in its own fresh child Session. */
export type ModelCheckSpec = {
  kind: 'model'
  /** What the checker must judge, beyond the cause list. */
  rubric: string
  causes: CheckCause[]
  /** Subagent provider override; the template default or run override fills the gap. */
  agent?: string | undefined
  model?: string | undefined
  reasoningEffort?: string | undefined
  maxTokens?: number | undefined
  agentPreset?: string | undefined
}

/** A verifier that runs a command and judges by exit status. */
export type ScriptCheckSpec = {
  kind: 'script'
  /** Command run through the host's shell executor, in the run's workspace. */
  run: string
  /** Working directory override; defaults to the owning Session's workspace. */
  workdir?: string | undefined
  /** Deadline for the command; capped by the host. */
  timeoutMs?: number | undefined
  /** Where work goes back when the command exits non-zero. */
  onFail: {
    target: string
    /** What to tell the node that has to redo the work. */
    reason?: string | undefined
  }
}

/** One verifier inside a check node. */
export type CheckSpec = ModelCheckSpec | ScriptCheckSpec

/** One task in a template version. */
export type TaskDefinition = {
  /** Unique within the template version; a reference's id also names its instance. */
  id: string
  /**
   * The work the child agent must perform. Exactly one of `do` and `subPipeline`
   * is declared; a reference task has no instruction of its own.
   */
  do?: string | undefined
  /**
   * Present when this task splices another template version into the graph at
   * run start. Expansion replaces it with the referenced tasks; the run itself is
   * one flat graph and never contains this node.
   */
  subPipeline?: SubPipelineRef | undefined
  /** Task ids that must reach `done` before this task starts. */
  depends_on?: string[] | undefined
  /** Subagent provider override; the template default, run override, or plugin default fills the gap. */
  agent?: string | undefined
  /** Model override for this task's child Session; omitted inherits the template default or caller's model. */
  model?: string | undefined
  /** Adapter-owned reasoning effort for this task's child Session. */
  reasoningEffort?: string | undefined
  /** Per-request output-token cap for this task's child Session. */
  maxTokens?: number | undefined
  /** Agent preset id giving this task's child its own composition; requires a provider that supports it. */
  agentPreset?: string | undefined
  /** Expected artifact, passed to the child as a hint. */
  output?: string | undefined
  /** Retry policy for this task; overrides the version's shared policy. */
  retry?: RetryPolicyView | undefined
  /**
   * Who is accountable for this node, as the author wrote it: a name, a role, a
   * team. Free text, at most 30 characters, never interpreted by the host.
   */
  owner?: string | undefined
  /**
   * Whether this task opens a human gate: its work still runs, but the run does
   * not continue past it until a person approves, or sends the work back to an
   * upstream task. Absent means the node releases its dependents by itself.
   */
  human?: boolean | undefined
  /**
   * Verifiers this node runs in parallel instead of executing a `do`. Exactly one
   * of `do`, `subPipeline`, and `checks` is declared. All checks passing releases
   * the dependents; a failure sends the named target and its downstream back into
   * a new round. The verdicts are never published into a dependent's context.
   */
  checks?: CheckSpec[] | undefined
  /**
   * How many times this check node may send work back automatically, before the
   * decision escalates to a person. Absent reads as the host default; the host
   * ceiling always wins.
   */
  maxReturns?: number | undefined
  /**
   * Public name of each dependency's output, keyed by its qualified id. Set by
   * expansion so a spliced task's prompt keeps the task ids its author wrote,
   * instead of the qualified ids the run records.
   */
  upstreamNames?: Record<string, string> | undefined
  /**
   * Dependencies whose outputs form this task's `input.entry`: the actual data a
   * sub-pipeline instance received. Set by expansion on the tasks that start an
   * instance; absent everywhere else.
   */
  entryFrom?: string[] | undefined
}

/** One spliced template version, as a run view reports it. */
export type RunInstanceView = {
  /** Instance path: the reference task ids leading here, e.g. `check` or `review.deep`. */
  path: string
  templateId: string
  templateName: string
  templateVersion: number
}

/**
 * Task lifecycle; skipped covers tasks whose dependencies failed or whose run was aborted.
 *
 * `awaiting_human` is not a failure and not a wait inside a child Session: the
 * task's work is finished and its output recorded, but the node has not released
 * its dependents. Nothing is executing while it holds, so it costs no slot, no
 * provider call, and no attempt.
 */
export type TaskStatus = 'pending' | 'in_progress' | 'awaiting_human' | 'done' | 'failed' | 'skipped'

/** Terminal or in-flight run state as recorded in the session log. */
export type RunStatus = 'running' | 'succeeded' | 'failed' | 'aborted'

/**
 * Run state as read back. Two view-only stops join the recorded ones:
 * `interrupted` for a run no longer live in this process, and `awaiting_human`
 * for a run whose every unfinished task is a gate waiting on a person.
 */
export type RunViewStatus = RunStatus | 'interrupted' | 'awaiting_human'

/**
 * What a task that was sent back needs to redo its work.
 *
 * A rework is not a retry: the attempt budget is untouched, the round advances,
 * and the task receives the person's reason plus the output of the task that was
 * being reviewed when the decision was made.
 */
export type ReworkBrief = {
  /** Which round of this task the brief belongs to; 2 for the first rework. */
  round: number
  /** The gated task the person was reviewing, which may be this one. */
  sentBackFrom: string
  /** What the person said was wrong. */
  feedback: string
  /** That task's output at the moment of the decision, as the person saw it. */
  finding: string
}

/** One gate holding a run, as the run view reports it. */
export type GateView = {
  /** The gated task: finished, recorded, and not yet released. */
  taskId: string
  /** Display name of the gated task. */
  title?: string | undefined
  /** Which round of that task is under review. */
  round: number
  /** Where the work may be sent back to: the task itself and its ancestors, nearest first. */
  targets: string[]
  /**
   * Whether a decision card is already in front of the person for this gate.
   *
   * A gate is opened by the scheduler, not by the tool call that discovers it, so
   * a `get` can find a gate whose card is already on screen. Without this flag the
   * model has no way to tell "nobody has been asked" from "the person is looking
   * at it right now", and asking again would replace the card it cannot see.
   */
  presented?: boolean | undefined
}

/** One immutable template version. */
export type TemplateVersionView = {
  version: number
  tasks: TaskDefinition[]
  /** Defaults this version's tasks inherit for unset runtime fields. */
  defaults?: TaskDefaultsView | undefined
}

/** A template version's shared runtime defaults. */
export type TaskDefaultsView = {
  provider?: string | undefined
  model?: string | undefined
  reasoningEffort?: string | undefined
  maxTokens?: number | undefined
  agentPreset?: string | undefined
  /** Retry policy every task without its own inherits. */
  retry?: RetryPolicyView | undefined
}

/** One template with every version ever created. */
export type TemplateView = {
  id: string
  name: string
  description?: string | undefined
  currentVersion: number
  versions: TemplateVersionView[]
  /** Whether the template is retired: it refuses new runs and can be unarchived. */
  archived?: boolean | undefined
}

/** Which templates a listing returns. */
export type TemplateFilter = {
  /** Include archived templates; they are hidden by default. */
  includeArchived?: boolean | undefined
  /** Case-insensitive substring matched against name, description, and id. */
  query?: string | undefined
}

/** One task as read back from the session log. */
export type TaskView = {
  id: string
  status: TaskStatus
  /** Short display name derived from the task instruction. */
  title?: string | undefined
  /** Task ids this task waits for; absent in runs recorded before edges were written. */
  depends_on?: string[] | undefined
  /** Subagent provider this task ran on, when the template overrode the run default. */
  agent?: string | undefined
  /** Child session that executed the task, once its activation published. */
  childSessionId?: string | undefined
  output?: string | undefined
  error?: string | undefined
  startedAt?: number | undefined
  endedAt?: number | undefined
  /** Attempts used so far, this one included; a task with no retry policy reports 1. */
  attempts?: number | undefined
  /** The latest failed attempt's classified envelope. */
  failure?: FailureEnvelope | undefined
  /** Set when the run adopted this task's output instead of executing it. */
  restored?: boolean | undefined
  /** The rework round this task is on; absent reads as round 1. */
  round?: number | undefined
  /** Whether this task opens a human gate. */
  human?: boolean | undefined
  /** Who is accountable for this task, as the template declared it. */
  owner?: string | undefined
  /** Instance path the task was spliced under; absent for the root template's own tasks. */
  instance?: string | undefined
}

/** One run as read back from the session log. */
export type RunView = {
  runId: string
  templateId: string
  templateVersion: number
  status: RunViewStatus
  startedAt: number
  endedAt?: number | undefined
  params?: JsonValue | undefined
  /** The earlier run this one continues, when it is a resume. */
  resumedFrom?: string | undefined
  tasks: TaskView[]
  /** Every gate currently holding the run, in task order; empty when none is open. */
  gates?: GateView[] | undefined
  /** Template versions spliced into this run, one per instance path. */
  instances?: RunInstanceView[] | undefined
}

/** Input for {@link PipelineService.createTemplate}. With `templateId`, the call appends a version. */
export type CreateTemplateInput = {
  templateId?: string | undefined
  name: string
  description?: string | undefined
  tasks: TaskDefinition[]
  /** Runtime defaults every task without its own value inherits. */
  defaults?: TaskDefaultsView | undefined
}

/** Input for {@link PipelineService.startRun}. */
export type StartRunRequest = {
  templateId: string
  /** Defaults to the template's current version. */
  templateVersion?: number | undefined
  params?: JsonValue | undefined
  /** Run-level subagent provider override for tasks without their own `agent`. */
  agent?: string | undefined
}

/** Input for {@link PipelineService.resumeRun}. */
export type ResumeRunRequest = {
  /** The terminal run to continue. */
  runId: string
  /** Parameters for the new run; must match the predecessor exactly. */
  params?: JsonValue | undefined
  /** Run-level provider override, as for a fresh start. */
  agent?: string | undefined
}

/**
 * Input for the two gate decisions.
 *
 * `taskId` names the gate when a run holds more than one; with a single open gate
 * it may be omitted. Sending work back also names where to, and says why.
 */
export type GateDecisionRequest = {
  runId: string
  /** The gated task to settle; omit when exactly one gate is open. */
  taskId?: string | undefined
  /** Where the work goes back to: the gated task itself or one of its ancestors. */
  target?: string | undefined
  /** Why the work is being sent back; required by {@link PipelineService.reworkTask}. */
  feedback?: string | undefined
}
