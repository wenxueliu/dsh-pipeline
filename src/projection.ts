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
import { checkRecordSchema, expansionSnapshotSchema, gateRecordSchema, runRecordSchema, runStatusRecordSchema, taskRecordSchema } from './records.ts'
import type { GateView } from './types.ts'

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

const checkVerdictSchema = z.object({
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
  /** The round this result belongs to; absent reads as the task's round. */
  round: z.number().int().positive().optional(),
})

const taskViewSchema = z.object({
  id: z.string().min(1),
  status: z.enum(['pending', 'in_progress', 'awaiting_human', 'done', 'failed', 'skipped']),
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
  /** Rework round this task is on; absent reads as round 1. */
  round: z.number().int().positive().optional(),
  /** Whether the task opens a human gate. */
  human: z.boolean().optional(),
  /** Whether the task is a check node: it judges rather than produces. */
  check: z.boolean().optional(),
  /** Automatic returns this check node has made. */
  returns: z.number().int().nonnegative().optional(),
  /** The latest result of each check the node declared, by declaration index. */
  verdicts: z.array(checkVerdictSchema).optional(),
  /** Who is accountable for this task, as the template declared it. */
  owner: z.string().optional(),
  /** Instance path the task was spliced under; absent for the root template's own tasks. */
  instance: z.string().optional(),
})

/** One gate holding a run, as the wire view reports it. */
const gateViewSchema = z.object({
  taskId: z.string().min(1),
  title: z.string().optional(),
  round: z.number().int().positive(),
  targets: z.array(z.string().min(1)),
})

const instanceViewSchema = z.object({
  path: z.string().min(1),
  templateId: z.string().min(1),
  templateName: z.string().min(1),
  templateVersion: z.number().int().positive(),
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
  /**
   * Every gate currently holding this run. A run whose only outstanding work is
   * a gate stays `running` on the wire — it has not settled — but this is what
   * says why it is not moving.
   */
  gates: z.array(gateViewSchema).optional(),
  /** Template versions spliced into this run, one per instance path. */
  instances: z.array(instanceViewSchema).optional(),
  /** The recorded flat graph; present only when a template was spliced in. */
  expansion: expansionSnapshotSchema.optional(),
})

/** The projected run without its expansion snapshot: everything the browser needs. */
const wireRunSchema = runViewSchema.omit({ expansion: true })
/** The projection's wire view. */
const wireSchema = z.object({ runs: z.array(wireRunSchema) })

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
/** The wire view: exactly the runs, with no Session bookkeeping or expansion snapshot. */
export type PipelineView = z.infer<typeof wireSchema>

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
  // Like the title, the owner only arrives with the initial `pending` row; a
  // later transition that omits it must not blank what the run was started with.
  const owner = data.owner ?? previous?.owner
  const title = data.title ?? previous?.title
  const instance = data.instance ?? previous?.instance
  const check = data.check ?? previous?.check
  const returns = data.returns ?? previous?.returns
  const verdicts = previous?.verdicts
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
    ...data.round === undefined ? {} : { round: data.round },
    ...data.human === undefined ? {} : { human: data.human },
    ...owner === undefined ? {} : { owner },
    ...instance === undefined ? {} : { instance },
    ...check === undefined ? {} : { check },
    ...returns === undefined ? {} : { returns },
    ...verdicts === undefined ? {} : { verdicts },
  }
  if (data.status === 'in_progress' && previousStartedAt === undefined) next.startedAt = time
  if (TERMINAL.has(data.status)) next.endedAt = time
  else if (previousEndedAt !== undefined && !reopened) next.endedAt = previousEndedAt
  return index < 0 ? [...tasks, next] : tasks.map((task, position) => position === index ? next : task)
}

/**
 * The gates a run is holding, derived from its tasks.
 *
 * Derived rather than folded from the gate records: a gate exists exactly while
 * its task reads `awaiting_human`, and an approval or a return moves that task's
 * status, so the two can never disagree because only one of them is stored.
 * @param tasks - the run's projected tasks.
 * @returns one entry per gated task, in task order.
 */
function gatesOf(tasks: readonly ProjectedTask[]): GateView[] {
  const gated = tasks.filter(task => task.status === 'awaiting_human')
  if (gated.length === 0) return []
  const byId = new Map(tasks.map(task => [task.id, task]))
  return gated.map(task => ({
    taskId: task.id,
    ...task.title === undefined ? {} : { title: task.title },
    round: task.round ?? 1,
    // The person may act on the gated task itself or on anything it was built
    // from; `depends_on` is the only edge a recorded run carries.
    targets: ancestryOf(task.id, byId),
  }))
}

/**
 * A task followed by its ancestors, nearest first.
 * @param taskId - the gated task.
 * @param byId - every task of the run.
 * @returns candidate send-back targets.
 */
function ancestryOf(taskId: string, byId: ReadonlyMap<string, ProjectedTask>): string[] {
  const order: string[] = [taskId]
  const seen = new Set(order)
  for (let index = 0; index < order.length; index += 1) {
    for (const dependency of byId.get(order[index] ?? '')?.depends_on ?? []) {
      if (seen.has(dependency)) continue
      seen.add(dependency)
      order.push(dependency)
    }
  }
  return order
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
      ...record.expansion === undefined ? {} : {
        instances: record.expansion.instances.map(instance => ({
          path: instance.path,
          templateId: instance.templateId,
          templateName: instance.templateName,
          templateVersion: instance.templateVersion,
        })),
        expansion: record.expansion,
      },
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
    const gates = gatesOf(tasks)
    const next: ProjectedRun = { ...run, tasks, ...gates.length === 0 ? {} : { gates } }
    if (gates.length === 0) delete next.gates
    return {
      ...state,
      runs: state.runs.map((item, position) => position === index ? next : item),
    }
  }
  if (type === 'plugin:dsh-pipeline/check') {
    const { data: record } = checkRecordSchema.safeParse(data)
    if (record === undefined) return state
    const index = state.runs.findIndex(run => run.runId === record.runId)
    const run = state.runs[index]
    if (run === undefined) return state
    const verdict = {
      index: record.index,
      kind: record.kind,
      pass: record.pass,
      ...record.cause === undefined ? {} : { cause: record.cause },
      ...record.target === undefined ? {} : { target: record.target },
      ...record.reason === undefined ? {} : { reason: record.reason },
      ...record.evidence === undefined ? {} : { evidence: record.evidence },
      ...record.exitCode === undefined ? {} : { exitCode: record.exitCode },
      ...record.stderrTail === undefined ? {} : { stderrTail: record.stderrTail },
      ...record.mechanical === undefined ? {} : { mechanical: record.mechanical },
      round: record.round,
    }
    const tasks = run.tasks.map(task => {
      if (task.id !== record.taskId) return task
      const verdicts = [...(task.verdicts ?? []).filter(item => item.index !== record.index), verdict]
        .sort((left, right) => left.index - right.index)
      return { ...task, verdicts }
    })
    return {
      ...state,
      runs: state.runs.map((item, position) => position === index ? { ...run, tasks } : item),
    }
  }
  if (type === 'plugin:dsh-pipeline/gate') {
    // Validated so a malformed decision record is dropped rather than trusted;
    // the run's own state already reflects whatever the decision did.
    const { data: record } = gateRecordSchema.safeParse(data)
    if (record === undefined) return state
    return state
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
    // 8: a run may execute an expanded graph, so it carries the spliced versions
    // and (host-side) the recorded snapshot a resume rebuilds from.
    // 7: each task also carries the owner its template declared.
    // 6: a run reports the human gates holding it, and each task its rework round,
    // so a run waiting on a person reads as waiting rather than as unfinished.
    stateVersion: 8,
    stateSchema,
    wire: {
      viewSchema: wireSchema,
      view: state => ({ runs: state.runs.map(({ expansion: _expansion, ...run }) => run) }),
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
