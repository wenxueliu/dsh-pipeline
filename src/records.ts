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
export const TASK_STATUSES = ['pending', 'in_progress', 'done', 'failed', 'skipped'] as const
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
    }
    /** Terminal state of one run. */
    'plugin:dsh-pipeline/status': {
      version: 1
      runId: string
      status: Exclude<RunStatus, 'running'>
    }
  }
}
