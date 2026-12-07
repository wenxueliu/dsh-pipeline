/**
 * The `pipeline` Session projection: rebuilds run state from `plugin:dsh-pipeline/*`
 * records and exposes it as a client view. Records before a fork cut are ignored:
 * a run belongs to the Session that started it.
 * @module dsh-pipeline/projection
 */

import { z } from 'zod'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import { pluginRecordOf } from '@deepseek-ai/dsh-session'
import { runRecordSchema, runStatusRecordSchema, taskRecordSchema } from './records.ts'

/** Runs retained per Session; older runs fall out of memory-only projection state. */
const MAX_RUNS = 50
const TERMINAL = new Set(['done', 'failed', 'skipped'])

const failureEnvelopeSchema = z.object({
  kind: z.enum(['HARD', 'SILENT', 'CASCADE', 'LOOP']),
  severity: z.enum(['LOW', 'MEDIUM', 'HIGH']),
  retryable: z.boolean(),
  message: z.string(),
  attempt: z.number().int().nonnegative(),
  observedAt: z.number(),
  evidence: z.record(z.string(), z.string()).optional(),
  causedBy: z.array(z.string().min(1)).optional(),
})

const taskViewSchema = z.object({
  id: z.string().min(1),
  status: z.enum(['pending', 'in_progress', 'done', 'failed', 'skipped']),
  /** Display name; absent for runs recorded before it was written. */
  title: z.string().optional(),
  /** Task ids this task waits for; absent in runs recorded before v2. */
  depends_on: z.array(z.string().min(1)).optional(),
  /** Subagent provider this task runs on, when the template overrides the run default. */
  agent: z.string().optional(),
  /** Model this task's child was started with, when it overrode the default. */
  model: z.string().optional(),
  /** Agent preset this task's child was started with, when it selected one. */
  agentPreset: z.string().optional(),
  childSessionId: z.string().min(1).optional(),
  output: z.string().optional(),
  error: z.string().optional(),
  startedAt: z.number().optional(),
  endedAt: z.number().optional(),
  /** Attempts used so far, this one included. */
  attempts: z.number().int().positive().optional(),
  /** The latest failed attempt's classified envelope. */
  failure: failureEnvelopeSchema.optional(),
  /** Set when a resumed run adopted this task's output instead of running it. */
  restored: z.boolean().optional(),
})

const runViewSchema = z.object({
  runId: z.string().min(1),
  templateId: z.string().min(1),
  templateVersion: z.number().int().positive(),
  status: z.enum(['running', 'succeeded', 'failed', 'aborted']),
  startedAt: z.number(),
  endedAt: z.number().optional(),
  params: z.json().optional(),
  /** The earlier run this one continues, when it was started by resume. */
  resumedFrom: z.string().min(1).optional(),
  tasks: z.array(taskViewSchema),
})

/** Projected task state. */
export type ProjectedTask = z.infer<typeof taskViewSchema>
/** Projected run state; its `status` never carries the view-only `interrupted` value. */
export type ProjectedRun = z.infer<typeof runViewSchema>

/** Projection state: the Session identity plus every run it owns. */
export const stateSchema = z.object({
  sessionId: z.string(),
  inherited: z.number().int().nonnegative(),
  runs: z.array(runViewSchema),
})

/** Rebuilt run state for one Session. */
export type PipelineState = z.infer<typeof stateSchema>
/** The wire view: exactly the runs, with no Session bookkeeping. */
export type PipelineView = { runs: ProjectedRun[] }

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    pipeline: PipelineView
  }
}

/** Fold one validated task record into the run's task list. */
function foldTask(tasks: ProjectedTask[], data: z.infer<typeof taskRecordSchema>, time: number): ProjectedTask[] {
  const index = tasks.findIndex(task => task.id === data.taskId)
  const previous = index < 0 ? undefined : tasks[index]
  const previousStartedAt = previous?.startedAt
  const previousEndedAt = previous?.endedAt
  // The child session id arrives once, with the activation's first transition;
  // the title only with the initial `pending` row.
  const childSessionId = data.childSessionId ?? previous?.childSessionId
  const dependsOn = data.dependsOn ?? previous?.depends_on
  const agent = data.agent ?? previous?.agent
  const model = data.model ?? previous?.model
  const agentPreset = data.agentPreset ?? previous?.agentPreset
  const title = data.title ?? previous?.title
  const attempts = data.attempt ?? previous?.attempts
  const failure = data.failure ?? previous?.failure
  // A later attempt reopens a task an earlier one settled, so the failure it
  // carries is history rather than its current state.
  const reopened = data.status === 'in_progress' && (data.attempt ?? 0) > 1
  const next: ProjectedTask = {
    id: data.taskId,
    status: data.status,
    ...title === undefined ? {} : { title },
    ...dependsOn === undefined ? {} : { depends_on: dependsOn },
    ...agent === undefined ? {} : { agent },
    ...model === undefined ? {} : { model },
    ...agentPreset === undefined ? {} : { agentPreset },
    ...childSessionId === undefined ? {} : { childSessionId },
    ...data.output === undefined ? {} : { output: data.output },
    ...data.error === undefined || reopened ? {} : { error: data.error },
    ...previousStartedAt === undefined ? {} : { startedAt: previousStartedAt },
    ...attempts === undefined ? {} : { attempts },
    ...failure === undefined ? {} : { failure },
    ...data.restored === undefined ? {} : { restored: data.restored },
  }
  if (data.status === 'in_progress' && previousStartedAt === undefined) next.startedAt = time
  if (TERMINAL.has(data.status)) next.endedAt = time
  else if (previousEndedAt !== undefined && !reopened) next.endedAt = previousEndedAt
  return index < 0 ? [...tasks, next] : tasks.map((task, position) => position === index ? next : task)
}

/**
 * Apply one plugin record to the run table.
 * @param state - current projection state.
 * @param type - the record type.
 * @param data - raw record payload.
 * @param time - event time, used as the run and task timestamp.
 * @returns updated state, or the original reference for an unknown or invalid record.
 */
export function foldRecord(state: PipelineState, type: string, data: unknown, time: number): PipelineState {
  if (type === 'plugin:dsh-pipeline/run') {
    const { data: record } = runRecordSchema.safeParse(data)
    if (record === undefined || state.runs.some(run => run.runId === record.runId)) return state
    const runs: ProjectedRun[] = [...state.runs, {
      runId: record.runId,
      templateId: record.templateId,
      templateVersion: record.templateVersion,
      status: 'running',
      startedAt: time,
      tasks: [],
      ...record.params === undefined ? {} : { params: record.params },
      ...record.resumedFrom === undefined ? {} : { resumedFrom: record.resumedFrom },
    }]
    return { ...state, runs: runs.slice(-MAX_RUNS) }
  }
  if (type === 'plugin:dsh-pipeline/task') {
    const { data: record } = taskRecordSchema.safeParse(data)
    if (record === undefined) return state
    const index = state.runs.findIndex(run => run.runId === record.runId)
    const run = state.runs[index]
    if (run === undefined) return state
    const tasks = foldTask(run.tasks, record, time)
    return {
      ...state,
      runs: state.runs.map((item, position) => position === index ? { ...run, tasks } : item),
    }
  }
  if (type === 'plugin:dsh-pipeline/status') {
    const { data: record } = runStatusRecordSchema.safeParse(data)
    if (record === undefined) return state
    const index = state.runs.findIndex(run => run.runId === record.runId)
    const run = state.runs[index]
    if (run === undefined || run.status !== 'running') return state
    return {
      ...state,
      runs: state.runs.map((item, position) =>
        position === index ? { ...run, status: record.status, endedAt: time } : item),
    }
  }
  return state
}

/**
 * Build the `pipeline` projection.
 * @returns the projection definition registered by the service.
 */
export function createProjection(): ProjectionDefinition<'pipeline', PipelineState> & {
  wire: NonNullable<ProjectionDefinition<'pipeline', PipelineState>['wire']>
} {
  return {
    key: 'pipeline',
    // 5: task views carry attempts and the classified failure, and a run its
    // `resumedFrom`, so a retried or adopted node reads as what it is.
    stateVersion: 5,
    stateSchema,
    wire: {
      viewSchema: stateSchema.omit({ sessionId: true, inherited: true }),
      view: state => ({ runs: state.runs }),
      summary: false,
    },
    init: (header: SessionHeader, inherited: number) => ({ sessionId: header.id, inherited, runs: [] }),
    apply: (state, event: SessionEvent) => {
      if (event.seq < state.inherited) return state
      const record = pluginRecordOf(event)
      if (record === undefined) return state
      return foldRecord(state, record.type, record.data, event.time)
    },
  }
}
