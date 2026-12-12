/**
 * Host-level run index: a derived catalog of runs across every Session, so the
 * global Pipelines panel can list them without reading Session logs. The Session
 * log stays the source of truth for one run's detail; this table is a bounded,
 * rebuildable catalog keyed by run id.
 *
 * The row carries the whole recorded graph — each task's dependencies, provider,
 * output and error — because the panel draws the run as a DAG rather than a flat
 * list. Outputs are bounded on write so one runaway task cannot grow the catalog
 * without limit.
 * @module dsh-pipeline/run-index
 */

import { z } from 'zod'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'

/** Run states as the index records them; `interrupted` is computed at read time. */
export const INDEXED_RUN_STATUSES = ['running', 'succeeded', 'failed', 'aborted'] as const
/** Task states as the index records them. */
export const INDEXED_TASK_STATUSES = ['pending', 'in_progress', 'awaiting_human', 'done', 'failed', 'skipped'] as const

/** Output and error text kept per task in the catalog; the full text stays in the Session log. */
export const INDEXED_TEXT_LIMIT = 8_000

/** One task's resolved child configuration, as the catalog carries it. */
export const indexedTaskConfigSchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1).optional(),
  reasoningEffort: z.string().min(1).optional(),
  maxTokens: z.number().int().positive().optional(),
  agentPreset: z.string().min(1).optional(),
}).strict()

/** One task's resolved retry policy, as the catalog carries it. */
export const indexedRetrySchema = z.object({
  maxAttempts: z.number().int().positive(),
  backoffMs: z.number().int().nonnegative(),
  maxBackoffMs: z.number().int().nonnegative(),
}).strict()

/** One task's classified failure, as the catalog carries it. */
export const indexedFailureSchema = z.object({
  kind: z.enum(['HARD', 'SILENT', 'CASCADE', 'LOOP']),
  severity: z.enum(['LOW', 'MEDIUM', 'HIGH']),
  retryable: z.boolean(),
  message: z.string(),
  attempt: z.number().int().nonnegative(),
  observedAt: z.number(),
  evidence: z.record(z.string(), z.string()).optional(),
  causedBy: z.array(z.string().min(1)).optional(),
}).strict()

/** The latest result of one check, as the catalog carries it. */
export const indexedVerdictSchema = z.object({
  index: z.number().int().nonnegative(),
  kind: z.enum(['model', 'script']),
  pass: z.boolean(),
  cause: z.string().optional(),
  target: z.string().nullable().optional(),
  reason: z.string().optional(),
  evidence: z.object({ task: z.string(), quote: z.string() }).optional(),
  exitCode: z.number().int().optional(),
  stderrTail: z.string().optional(),
  mechanical: z.string().optional(),
  round: z.number().int().positive().optional(),
}).strict()

/** One task as the catalog carries it: identity, state, edges, and bounded text. */
export const indexedTaskSchema = z.object({
  id: z.string().min(1),
  status: z.enum(INDEXED_TASK_STATUSES),
  title: z.string().max(120).optional(),
  /** Task ids that must finish before this task starts; absent in rows written before v2. */
  depends_on: z.array(z.string().min(1)).optional(),
  /** Subagent provider this task ran on, when the template overrode the run default. */
  agent: z.string().max(80).optional(),
  /** Model this task's child was started with, when it set one. */
  model: z.string().max(120).optional(),
  /** Agent preset this task's child was started with, when it selected one. */
  agentPreset: z.string().max(80).optional(),
  output: z.string().optional(),
  error: z.string().optional(),
  /** Child Session that ran this task, once its activation published. */
  childSessionId: z.string().min(1).optional(),
  /** Epoch milliseconds the task started; absent in rows written before v4. */
  startedAt: z.number().optional(),
  /** Epoch milliseconds the task reached a terminal state. */
  endedAt: z.number().optional(),
  /** Attempts used so far, this one included; absent in rows written before v6. */
  attempts: z.number().int().positive().optional(),
  /**
   * Child Session of every attempt, in order. A retried task's earlier Sessions
   * still exist and must stay findable (and deletable).
   */
  attemptSessions: z.array(z.string().min(1)).optional(),
  /** The latest failed attempt's classified envelope; absent in rows written before v6. */
  failure: indexedFailureSchema.optional(),
  /** Set when a resumed run adopted this task's output instead of executing it. */
  restored: z.boolean().optional(),
  /** Rework round this task is on; absent in rows written before v8 and reads as round 1. */
  round: z.number().int().positive().optional(),
  /** Whether the template declared a human gate on this task; absent in rows written before v8. */
  human: z.boolean().optional(),
  /** Who the template made accountable for this task; absent in rows written before v9. */
  owner: z.string().max(30).optional(),
  /** Instance path the task was spliced under; absent in rows written before v10. */
  instance: z.string().max(400).optional(),
  /** Whether the task is a check node; absent in rows written before v11. */
  check: z.boolean().optional(),
  /** Automatic returns a check node has made; absent in rows written before v11. */
  returns: z.number().int().nonnegative().optional(),
  /** The latest result of each check; absent in rows written before v11. */
  verdicts: z.array(indexedVerdictSchema).optional(),
}).strict()

/** One run as the catalog carries it. */
export const runIndexSchema = z.object({
  runId: z.string().min(1),
  sessionId: z.string().min(1),
  templateId: z.string().min(1),
  templateName: z.string().min(1),
  templateVersion: z.number().int().positive(),
  status: z.enum(INDEXED_RUN_STATUSES),
  startedAt: z.number(),
  endedAt: z.number().optional(),
  /** Run-level parameters supplied at start; absent in rows written before v2. */
  params: z.json().optional(),
  /** Resolved per-task configuration; absent in rows written before v3. */
  config: z.record(z.string(), indexedTaskConfigSchema).optional(),
  /**
   * Resolved retry policy, keyed by task id; absent in rows written before v7 and
   * when no task authored a policy. An absent entry means one attempt.
   */
  retry: z.record(z.string(), indexedRetrySchema).optional(),
  /**
   * The Session that parents every task of this run, when the run has more than
   * one task. Absent for a single-task run, whose task hangs off the caller's
   * Session directly, and for rows written before containers existed.
   */
  containerSessionId: z.string().min(1).optional(),
  /** The terminal run this one continues; absent unless it was started by resume. */
  resumedFrom: z.string().min(1).optional(),
  /** Template versions spliced into this run; absent for a hand-written graph. */
  instances: z.array(z.object({
    path: z.string().min(1),
    templateId: z.string().min(1),
    templateName: z.string().min(1),
    templateVersion: z.number().int().positive(),
  }).strict()).optional(),
  tasks: z.array(indexedTaskSchema),
}).strict()

/** Stored run-index row. */
export type RunIndexRecord = z.infer<typeof runIndexSchema>
/** One task inside an indexed run. */
export type IndexedTask = z.infer<typeof indexedTaskSchema>
/** The latest result of one check, as the catalog carries it. */
export type IndexedVerdict = z.infer<typeof indexedVerdictSchema>

/** The run catalog domain; separate from templates so neither needs a migration. */
export const runsDomain = defineDomain({
  name: 'dsh_pipeline_runs',
  version: 11,
  // v1 rows lack the graph fields, v2 the resolved config, v3 per-task timing,
  // v4 the container session, v5 the attempt and failure records, v6 the
  // resolved retry policy, v7 the human gate fields, v8 the task owner, v9 the
  // expanded-graph fields, and v10 the check-node fields; the schema declares
  // all of them optional.
  compatibleVersions: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
  tables: { runs: domainTable<string, RunIndexRecord>(runIndexSchema) },
})

/**
 * Upper bound handed to a caller that asks for "a page of runs" without naming a
 * size. The catalog itself no longer prunes: a run row is what makes its sessions
 * findable, so rows live until someone removes them.
 */
export const DEFAULT_RUN_PAGE = 400

/** One task state change, as the scheduler reports it. */
export interface IndexTaskChange {
  readonly taskId: string
  readonly status: IndexedTask['status']
  readonly error?: string | undefined
  readonly output?: string | undefined
  readonly childSessionId?: string | undefined
  /** 1-based attempt this change belongs to. */
  readonly attempt?: number | undefined
  /** The classified envelope behind a failure. */
  readonly failure?: RunIndexRecord['tasks'][number]['failure'] | undefined
  /** Set when a resumed run adopted the output instead of running the task. */
  readonly restored?: boolean | undefined
  /** The rework round this change belongs to; absent reads as round 1. */
  readonly round?: number | undefined
  /** Automatic returns this check node has made. */
  readonly returns?: number | undefined
  /** Whether the task opens a human gate, published with its first transition. */
  readonly human?: boolean | undefined
  /** Who is accountable for the task, published with its first transition. */
  readonly owner?: string | undefined
  /** Instance path the task was spliced under, published with its first transition. */
  readonly instance?: string | undefined
  /** When the transition happened, used to derive a task's start and end. */
  readonly at: number
}

/**
 * Clamp free text kept in the catalog. The Session log keeps the whole value;
 * the catalog only needs enough for the detail view and an error excerpt.
 * @param text - candidate text.
 * @returns the text, truncated with a marker when it exceeds the limit.
 */
export function clampIndexedText(text: string | undefined): string | undefined {
  if (text === undefined) return undefined
  if (text.length <= INDEXED_TEXT_LIMIT) return text
  return `${text.slice(0, INDEXED_TEXT_LIMIT)}\n… [truncated]`
}

/**
 * Fold one task transition into a catalog row. Pure: the caller owns ordering,
 * so a burst of transitions cannot resurrect an older task list.
 * @param record - the row before the transition.
 * @param change - the task state that just changed.
 * @returns the next row; the same list contents are rebuilt, never mutated.
 */
export function foldTaskChange(record: RunIndexRecord, change: IndexTaskChange): RunIndexRecord {
  const output = clampIndexedText(change.output)
  return {
    ...record,
    tasks: record.tasks.map(task => {
      if (task.id !== change.taskId) return task
      // Back to `pending` in a later round is a rework reset, not the initial
      // row: what an earlier round produced stops counting, so it is cleared
      // rather than kept next to the round that no longer owns it.
      const reset = change.status === 'pending' && (change.round ?? 1) > (task.round ?? 1)
      // Time is derived from the transitions rather than reported by the
      // scheduler, so a task's span is whatever its own records say.
      const startedAt = reset ? undefined : task.startedAt ?? (change.status === 'in_progress' ? change.at : undefined)
      const settled = change.status === 'done' || change.status === 'failed' || change.status === 'skipped'
      // A new attempt reopens a task that a failed attempt had settled: its end
      // time and its error belong to the attempt that failed, and keeping them
      // would draw a running task as if it had already finished.
      const reopened = change.status === 'in_progress' && (change.attempt ?? 0) > 1
      const endedAt = reset ? undefined : settled ? change.at : reopened ? undefined : task.endedAt
      const attempts = reset ? undefined : change.attempt ?? task.attempts
      const sessions = reset
        ? undefined
        : change.childSessionId === undefined
          ? task.attemptSessions
          : [...(task.attemptSessions ?? []), change.childSessionId]
      const childSessionId = reset ? undefined : change.childSessionId ?? task.childSessionId
      const next: IndexedTask = {
        ...task,
        status: change.status,
        ...output === undefined ? {} : { output },
        ...change.error === undefined || reopened ? {} : { error: change.error },
        ...childSessionId === undefined ? {} : { childSessionId },
        ...startedAt === undefined ? {} : { startedAt },
        ...attempts === undefined ? {} : { attempts },
        ...sessions === undefined || sessions.length === 0 ? {} : { attemptSessions: sessions },
        ...change.failure === undefined ? {} : { failure: change.failure },
        ...change.restored === undefined ? {} : { restored: change.restored },
        ...change.round === undefined ? {} : { round: change.round },
        ...change.human === undefined ? {} : { human: change.human },
        ...change.owner === undefined ? {} : { owner: change.owner },
        ...change.instance === undefined ? {} : { instance: change.instance },
        ...change.returns === undefined ? {} : { returns: change.returns },
      }
      // `exactOptionalPropertyTypes` forbids writing `endedAt: undefined`, so a
      // cleared end is removed rather than blanked.
      if (endedAt === undefined) {
        delete next.endedAt
        delete next.error
      } else {
        next.endedAt = endedAt
      }
      // A reset round has no output yet: keeping the previous round's text would
      // show work that no longer counts as this task's result.
      if (reset && change.output === undefined) delete next.output
      return next
    }),
  }
}

/**
 * Fold one check result into the catalog's per-task verdict list.
 *
 * The list is "the latest result of each check", not a history: the session log
 * keeps every round, and the panel needs to say what the node last reported
 * without replaying a run.
 * @param record - the run row.
 * @param taskId - the check node.
 * @param verdict - the latest result for one check.
 * @returns the row with that verdict replaced.
 */
export function foldCheckResult(
  record: RunIndexRecord,
  taskId: string,
  verdict: IndexedVerdict,
): RunIndexRecord {
  return {
    ...record,
    tasks: record.tasks.map(task => {
      if (task.id !== taskId) return task
      const verdicts = [...(task.verdicts ?? []).filter(item => item.index !== verdict.index), verdict]
        .sort((left, right) => left.index - right.index)
      return { ...task, verdicts }
    }),
  }
}

/**
 * Seed a row from storage, closing one a previous process left `running`: no
 * scheduler in this process can revive it, and the detail stays in the Session log.
 *
 * The unfinished tasks get the same `CASCADE` envelope an abort writes, because
 * these two are the same situation seen from different sides — the task never ran
 * and nothing it did caused that. Without it, the one case where a run stops for
 * reasons outside the graph would be the only one with no classified failure.
 * @param record - the stored row.
 * @param now - current epoch milliseconds, used when the row has no end.
 * @returns the repaired row, or the input reference when it needs no repair.
 */
export function repairLoadedRun(record: RunIndexRecord, now: number): RunIndexRecord {
  if (record.status !== 'running') return record
  // A gate is the one way a run stops without anything being wrong: no scheduler
  // is executing, but a person can still settle it. Closing it here would report
  // "the process stopped" about a run that is only waiting to be read.
  if (record.tasks.some(task => task.status === 'awaiting_human')) return record
  const reason = 'process stopped before the run finished'
  return {
    ...record,
    status: 'aborted',
    endedAt: record.endedAt ?? now,
    tasks: record.tasks.map(task => task.status === 'done' || task.status === 'failed' || task.status === 'skipped'
      ? task
      : {
        ...task,
        status: 'skipped',
        error: reason,
        failure: { kind: 'CASCADE', severity: 'LOW', retryable: false, message: reason, attempt: 0, observedAt: now },
      }),
  }
}
