/**
 * Session-log record payloads for runs, task transitions, and run termination.
 * Records live under the ignorable `plugin:` namespace, so a reader that does not
 * know this plugin skips them and a format migration may drop them.
 * @module dsh-pipeline/records
 */

import { z } from 'zod'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { FailureEnvelope } from './failure.ts'
import type { RunStatus, TaskStatus } from './types.ts'

/** Task states in lifecycle order. */
export const TASK_STATUSES = ['pending', 'in_progress', 'awaiting_human', 'done', 'failed', 'skipped'] as const
/** Terminal run states; `running` exists only between the run record and this record. */
export const TERMINAL_RUN_STATUSES = ['succeeded', 'failed', 'aborted'] as const

const taskStatusSchema = z.enum(TASK_STATUSES)
const terminalRunStatusSchema = z.enum(TERMINAL_RUN_STATUSES)

/** One task's resolved child configuration, as a run recorded it. */
export const taskConfigSchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1).optional(),
  reasoningEffort: z.string().min(1).optional(),
  maxTokens: z.number().int().positive().optional(),
  agentPreset: z.string().min(1).optional(),
}).strict()

/**
 * One task's retry policy as the run resolved it, so the run stays reproducible
 * from its own log: a later version could raise, lower, or remove the policy.
 */
export const taskRetrySchema = z.object({
  maxAttempts: z.number().int().positive(),
  backoffMs: z.number().int().nonnegative(),
  maxBackoffMs: z.number().int().nonnegative(),
}).strict()

/**
 * The structural snapshot of one run's expansion: which template versions were
 * spliced in, and the flat graph that resulted.
 *
 * Only structure is stored. Each task's instruction and runtime settings live in
 * the pinned template version named by `origin`, so a resumed or re-entered run
 * rebuilds the exact graph it executed without trusting today's catalog.
 */
export const expansionSnapshotSchema = z.object({
  version: z.literal(1),
  /** Spliced template versions, one per instance path; the root template is not listed. */
  instances: z.array(z.object({
    path: z.string().min(1),
    templateId: z.string().min(1),
    templateName: z.string().min(1),
    templateVersion: z.number().int().positive(),
  }).strict()),
  tasks: z.array(z.object({
    id: z.string().min(1),
    /** Instance path; empty for the root template's own tasks. */
    instance: z.string(),
    origin: z.object({
      templateId: z.string().min(1),
      templateVersion: z.number().int().positive(),
      taskId: z.string().min(1),
    }).strict(),
    dependsOn: z.array(z.string().min(1)),
    upstreamNames: z.record(z.string(), z.string().min(1)).optional(),
    entryFrom: z.array(z.string().min(1)).optional(),
  }).strict()),
}).strict()

/** Run creation: binds a run to the template version it executes. */
export const runRecordSchema = z.object({
  version: z.literal(1),
  runId: z.string().min(1),
  templateId: z.string().min(1),
  templateVersion: z.number().int().positive(),
  params: z.json().optional(),
  /**
   * Resolved per-task configuration, keyed by task id. Absent in runs recorded
   * before the resolver existed; those runs used the provider alone.
   */
  config: z.record(z.string(), taskConfigSchema).optional(),
  /**
   * Resolved retry policy, keyed by task id. Absent in runs recorded before the
   * policy existed, and for a task that declared none; those were tried once.
   */
  retry: z.record(z.string(), taskRetrySchema).optional(),
  /** The terminal run this one continues; written only by a resume. */
  resumedFrom: z.string().min(1).optional(),
  /**
   * The flat graph this run executes, present only when the template referenced
   * another one. Absent runs execute their template version's tasks directly.
   */
  expansion: expansionSnapshotSchema.optional(),
})

/** The classified envelope behind one failed attempt, as the log records it. */
export const failureEnvelopeSchema = z.object({
  kind: z.enum(['HARD', 'SILENT', 'CASCADE', 'LOOP']),
  severity: z.enum(['LOW', 'MEDIUM', 'HIGH']),
  retryable: z.boolean(),
  message: z.string(),
  attempt: z.number().int().nonnegative(),
  observedAt: z.number(),
  evidence: z.record(z.string(), z.string()).optional(),
  causedBy: z.array(z.string().min(1)).optional(),
}).strict()

/** One task transition, appended for every state change including the initial `pending` rows. */
export const taskRecordSchema = z.object({
  version: z.literal(1),
  runId: z.string().min(1),
  taskId: z.string().min(1),
  status: taskStatusSchema,
  /** Short display name, written with the initial `pending` row. */
  title: z.string().min(1).max(120).optional(),
  /** Task ids this task waits for, written with the initial `pending` row. */
  dependsOn: z.array(z.string().min(1)).max(63).optional(),
  /** Subagent provider this task runs on, written once at activation. */
  agent: z.string().min(1).max(80).optional(),
  /** Model this task's child was started with, when it overrode the run default. */
  model: z.string().min(1).max(120).optional(),
  /** Agent preset this task's child was started with, when it selected one. */
  agentPreset: z.string().min(1).max(80).optional(),
  childSessionId: z.string().min(1).optional(),
  output: z.string().optional(),
  error: z.string().optional(),
  /** 1-based attempt this transition belongs to; absent in records before attempts. */
  attempt: z.number().int().positive().optional(),
  /** The classified failure behind a `failed` transition. */
  failure: failureEnvelopeSchema.optional(),
  /** Why a task was skipped: the failed dependency, or `abort`. */
  skippedBy: z.string().min(1).optional(),
  /** Set when a resumed run adopted this task's output instead of running it. */
  restored: z.boolean().optional(),
  /** The rework round this transition belongs to; absent reads as round 1. */
  round: z.number().int().positive().optional(),
  /** Automatic returns a check node has made; absent reads as 0. */
  returns: z.number().int().nonnegative().optional(),
  /** Whether the task opens a human gate; written with the initial `pending` row. */
  human: z.boolean().optional(),
  /** Whether the task is a check node; written with the initial `pending` row. */
  check: z.boolean().optional(),
  /** Who is accountable for the task; written with the initial `pending` row. */
  owner: z.string().min(1).max(30).optional(),
  /**
   * Instance path the task was spliced under; written with the initial `pending`
   * row and absent for the root template's own tasks.
   */
  instance: z.string().max(400).optional(),
})

/** The artifact a model verdict quoted, as the check record keeps it. */
export const checkEvidenceSchema = z.object({
  task: z.string().min(1),
  quote: z.string().min(1).max(1_000),
}).strict()

/**
 * One check's result in one round.
 *
 * Separate from the task transitions for the same reason gates are: a check
 * result is evidence about the work, not a state of the node. It survives the
 * node being reset into the next round, which is exactly when a reader needs it.
 */
export const checkRecordSchema = z.object({
  version: z.literal(1),
  runId: z.string().min(1),
  taskId: z.string().min(1),
  /** Which round of the check node produced this result. */
  round: z.number().int().positive(),
  /** Position in the node's `checks` array. */
  index: z.number().int().nonnegative(),
  kind: z.enum(['model', 'script']),
  /** Whether this check accepted the work. */
  pass: z.boolean(),
  /** The declared cause the checker picked; absent when it passed or could not judge. */
  cause: z.string().min(1).optional(),
  /** Where a failure sends work; null or absent when a person must decide. */
  target: z.string().min(1).nullable().optional(),
  reason: z.string().max(2_000).optional(),
  evidence: checkEvidenceSchema.optional(),
  /** Script checks: the exit status that decided the verdict. */
  exitCode: z.number().int().optional(),
  /** Script checks: the stderr tail kept as evidence. */
  stderrTail: z.string().max(4_000).optional(),
  durationMs: z.number().int().nonnegative().optional(),
  /** Set when this check could not deliver a verdict at all. */
  mechanical: z.string().max(2_000).optional(),
  /** Child Session of a model check, once it published. */
  childSessionId: z.string().min(1).optional(),
}).strict()

/**
 * One human-gate decision.
 *
 * Gates get their own record rather than another task status because a decision
 * is an act of the person, not a state of the task: the same task keeps its
 * `done`-equivalent output across rounds, while the record says a gate opened, a
 * person approved it, or a person sent work back to a named task.
 */
export const gateRecordSchema = z.object({
  version: z.literal(1),
  runId: z.string().min(1),
  /** The gated task the decision is about. */
  taskId: z.string().min(1),
  /** Which round of that task was under review, 1-based. */
  round: z.number().int().positive(),
  /** `opened` when the gate starts holding, `approved` or `returned` when a person settled it. */
  state: z.enum(['opened', 'approved', 'returned']),
  /** Where the work went back to; written only by `returned`. */
  target: z.string().min(1).optional(),
  /** What the person said was wrong; written only by `returned`. */
  feedback: z.string().max(4000).optional(),
  /**
   * Every task the return reset, in graph order. Recorded so a reader can tell
   * which outputs stopped counting at that moment without replaying the graph.
   */
  resetTasks: z.array(z.string().min(1)).optional(),
})

/** Run termination; the last record a run writes. */
export const runStatusRecordSchema = z.object({
  version: z.literal(1),
  runId: z.string().min(1),
  status: terminalRunStatusSchema,
})

/** One task's resolved configuration as stored. */
export type TaskConfigRecord = z.infer<typeof taskConfigSchema>
/** One task's resolved retry policy as stored. */
export type TaskRetryRecord = z.infer<typeof taskRetrySchema>
/** Validated run record. */
export type RunRecord = z.infer<typeof runRecordSchema>
/** Validated task record. */
export type TaskRecord = z.infer<typeof taskRecordSchema>
/** Validated run-status record. */
export type RunStatusRecord = z.infer<typeof runStatusRecordSchema>
/** Validated gate-decision record. */
export type GateRecord = z.infer<typeof gateRecordSchema>
/** Validated expansion snapshot. */
export type ExpansionSnapshot = z.infer<typeof expansionSnapshotSchema>

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    /** Creation of one pipeline run. */
    'plugin:dsh-pipeline/run': {
      version: 1
      runId: string
      templateId: string
      templateVersion: number
      params?: JsonValue
      config?: Record<string, TaskConfigRecord>
      retry?: Record<string, TaskRetryRecord>
      resumedFrom?: string
      expansion?: ExpansionSnapshot
    }
    /** One task state transition within a run. */
    'plugin:dsh-pipeline/task': {
      version: 1
      runId: string
      taskId: string
      status: TaskStatus
      title?: string
      dependsOn?: string[]
      agent?: string
      model?: string
      agentPreset?: string
      childSessionId?: string
      output?: string
      error?: string
      attempt?: number | undefined
      failure?: FailureEnvelope | undefined
      skippedBy?: string | undefined
      restored?: boolean | undefined
      round?: number | undefined
      returns?: number | undefined
      human?: boolean | undefined
      check?: boolean | undefined
      instance?: string
    }
    /** One check's result within a run, kept across the round it belongs to. */
    'plugin:dsh-pipeline/check': {
      version: 1
      runId: string
      taskId: string
      round: number
      index: number
      kind: 'model' | 'script'
      pass: boolean
      cause?: string
      target?: string | null
      reason?: string
      evidence?: { task: string; quote: string }
      exitCode?: number
      stderrTail?: string
      durationMs?: number
      mechanical?: string
      childSessionId?: string
    }
    /** One human-gate decision within a run. */
    'plugin:dsh-pipeline/gate': {
      version: 1
      runId: string
      taskId: string
      round: number
      state: 'opened' | 'approved' | 'returned'
      target?: string
      feedback?: string
      resetTasks?: string[]
    }
    /** Terminal state of one run. */
    'plugin:dsh-pipeline/status': {
      version: 1
      runId: string
      status: Exclude<RunStatus, 'running'>
    }
  }
}
