/**
 * Wire-side mirrors of everything the browser half reads: the `pipeline`
 * Session projection, the read-only Host catalog, and one template's versions.
 *
 * Every shape is owned by the Host; this module narrows the JSON that reaches
 * the browser and exposes only the fields the views render, dropping malformed
 * rows instead of failing the whole payload.
 * @module dsh-pipeline/client/wire
 */

/** Task lifecycle, as recorded. */
export type TaskStatus = 'pending' | 'in_progress' | 'awaiting_human' | 'done' | 'failed' | 'skipped'
/**
 * Run state carried by the projection; the view-only `interrupted` and
 * `awaiting_human` never cross the wire — `gates` is what says a run is waiting.
 */
export type RunStatus = 'running' | 'succeeded' | 'failed' | 'aborted'

/** The classified envelope behind one failed attempt, as the Host records it. */
export interface FailureView {
  kind: 'HARD' | 'SILENT' | 'CASCADE' | 'LOOP'
  severity: 'LOW' | 'MEDIUM' | 'HIGH'
  retryable: boolean
  message: string
  /** Which attempt failed, 1-based; 0 for a skip. */
  attempt: number
  observedAt: number
  /** The task id whose failure caused this one, on `CASCADE` and `LOOP`. */
  causedBy?: string[]
}

/** A template reference, as the browser reads it. */
export interface SubPipelineView {
  templateId: string
  /** Pinned version; absent means "whatever the template served when the run started". */
  version?: number
}

/** One spliced template version in a run. */
export interface RunInstanceView {
  path: string
  templateId: string
  templateName: string
  templateVersion: number
}

/** The latest result of one check, as a run records it. */
export interface VerdictView {
  index: number
  kind: 'model' | 'script'
  pass: boolean
  cause?: string
  /** Where a failure was sent; null means a person had to decide. */
  target?: string | null
  reason?: string
  evidence?: { task: string; quote: string }
  exitCode?: number
  stderrTail?: string
  /** Set when the check could not deliver a verdict at all. */
  mechanical?: string
  round?: number
}

/** One task of a projected run. */
export interface TaskView {
  id: string
  status: TaskStatus
  /** Display name; absent for runs recorded before titles were written. */
  title?: string
  /** Task ids this task waits for; empty for a row recorded before edges were written. */
  dependsOn: string[]
  /** Subagent provider this task ran on, when the template overrode the run default. */
  agent?: string
  /** Model this task's child was started with, when it set one. */
  model?: string
  /** Agent preset this task's child was started with, when it selected one. */
  agentPreset?: string
  childSessionId?: string
  output?: string
  error?: string
  startedAt?: number
  endedAt?: number
  /** Attempts used so far, this one included. */
  attempts?: number
  /** The latest failed attempt's classified envelope. */
  failure?: FailureView
  /** Set when a resumed run adopted this task's output instead of running it. */
  restored?: boolean
  /** The rework round this task is on; absent reads as round 1. */
  round?: number
  /** Whether the template declared a human gate on this task. */
  human?: boolean
  /** Whether this task is a check node: it judges rather than produces. */
  check?: boolean
  /** Automatic returns this check node has made. */
  returns?: number
  /** The latest result of each check the node declared, by declaration index. */
  verdicts?: VerdictView[]
  /** Who is accountable for this task, as the template declared it. */
  owner?: string
  /** Instance path the task was spliced under; absent for the root template's own tasks. */
  instance?: string
}

/** One gate holding a run, as the wire view reports it. */
export interface GateView {
  taskId: string
  title?: string
  round: number
  /** Where the work may be sent back to: the task itself and its ancestors. */
  targets: string[]
  /** Whether a decision card is already in front of the person. */
  presented?: boolean
}

/** One projected run. */
export interface RunView {
  runId: string
  templateId: string
  templateVersion: number
  status: RunStatus
  startedAt: number
  endedAt?: number
  /** The earlier run this one continues, when it was started by resume. */
  resumedFrom?: string
  tasks: TaskView[]
  /** Every gate holding the run, in task order; absent when none is open. */
  gates?: GateView[]
  /** Template versions spliced into this run, one per instance path. */
  instances?: RunInstanceView[]
}

/** The projection's wire view. */
export interface PipelineView {
  runs: RunView[]
}

/** One task of a template version: the authored graph, without run state. */
export interface TaskDefinitionView {
  id: string
  /** The work the child agent must perform; absent on a reference task. */
  do?: string
  /** Present when the task splices another template version in at run start. */
  subPipeline?: SubPipelineView
  dependsOn: string[]
  /** Subagent provider override; absent uses the template default, then the plugin default. */
  agent?: string
  /** Model override for this task's child Session. */
  model?: string
  /** Adapter-owned reasoning effort. */
  reasoningEffort?: string
  /** Per-request output-token cap. */
  maxTokens?: number
  /** Agent preset id for this task's child composition. */
  agentPreset?: string
  /** Expected artifact, passed to the child as guidance. */
  output?: string
  /** Retry policy for this task; overrides the version's shared policy. */
  retry?: RetryPolicyView
  /** Whether this task opens a human gate in front of its dependents. */
  human?: boolean
  /** Verifiers this node runs instead of a `do`, when it is a check node. */
  checks?: CheckView[]
  /** Automatic returns a check node may make before a person must decide. */
  maxReturns?: number
  /** Who is accountable for this node, as the author wrote it. */
  owner?: string
}

/** One declared failure cause on a model check. */
export interface CheckCauseView {
  id: string
  when: string
  /** Where the work goes back to; null means a person must decide. */
  target?: string | null
}

/** A verifier that judges artifacts in its own fresh child Session. */
export interface ModelCheckView {
  kind: 'model'
  rubric: string
  causes: CheckCauseView[]
  agent?: string
  model?: string
  reasoningEffort?: string
  maxTokens?: number
  agentPreset?: string
}

/** A verifier that runs a command and judges by its exit status. */
export interface ScriptCheckView {
  kind: 'script'
  run: string
  workdir?: string
  timeoutMs?: number
  onFail: { target: string; reason?: string }
}

/** One verifier inside a check node. */
export type CheckView = ModelCheckView | ScriptCheckView

/** A retry policy, as the browser reads it. */
export interface RetryPolicyView {
  maxAttempts?: number
  backoffMs?: number
  maxBackoffMs?: number
}

/** A template version's shared runtime defaults, as the browser reads them. */
export interface TaskDefaultsView {
  provider?: string
  model?: string
  reasoningEffort?: string
  maxTokens?: number
  agentPreset?: string
  /** Retry policy every task without its own inherits. */
  retry?: RetryPolicyView
}

/** One immutable template version. */
export interface TemplateVersionView {
  version: number
  tasks: TaskDefinitionView[]
  /** Defaults this version's tasks inherit for unset runtime fields. */
  defaults?: TaskDefaultsView
  /** Epoch milliseconds the version was committed, when the Host reports it. */
  createdAt?: number
}

/** One template with every version ever created. */
export interface TemplateSummaryView {
  id: string
  name: string
  description?: string
  currentVersion: number
  versions: TemplateVersionView[]
  /** Whether the template is retired: it refuses new runs until unarchived. */
  archived?: boolean
}

/** One task's resolved child configuration, as a run recorded it. */
export interface TaskConfigView {
  provider: string
  model?: string
  reasoningEffort?: string
  maxTokens?: number
  agentPreset?: string
}

/** One catalog row of the host-wide run index. */
export interface IndexedTaskView {
  id: string
  status: TaskStatus
  title?: string
  dependsOn: string[]
  agent?: string
  model?: string
  agentPreset?: string
  output?: string
  error?: string
  /** Child session that ran this task, once its activation published. */
  childSessionId?: string
  /** Epoch milliseconds the task started; absent for rows written before v4. */
  startedAt?: number
  /** Epoch milliseconds the task reached a terminal state. */
  endedAt?: number
  /** Attempts used so far, this one included; absent for rows written before v6. */
  attempts?: number
  /** The child Session of every attempt, oldest first. */
  attemptSessions?: string[]
  /** The latest failed attempt's classified envelope. */
  failure?: FailureView
  /** Set when a resumed run adopted this task's output instead of executing it. */
  restored?: boolean
  /** The rework round this task is on; absent reads as round 1. */
  round?: number
  /** Whether the template declared a human gate on this task. */
  human?: boolean
  /** Whether this task is a check node: it judges rather than produces. */
  check?: boolean
  /** Automatic returns this check node has made. */
  returns?: number
  /** The latest result of each check the node declared, by declaration index. */
  verdicts?: VerdictView[]
  /** Who is accountable for this task, as the template declared it. */
  owner?: string
  /** Instance path the task was spliced under; absent for the root template's own tasks. */
  instance?: string
}

/** One run of the host-wide catalog. */
export interface IndexedRunView {
  runId: string
  sessionId: string
  templateId: string
  templateName: string
  templateVersion: number
  status: RunStatus
  startedAt: number
  endedAt?: number
  params?: unknown
  /** Resolved per-task configuration, keyed by task id; absent in older rows. */
  config?: Record<string, TaskConfigView>
  /** Resolved retry policy, keyed by task id; absent when no task authored one. */
  retry?: Record<string, RetryPolicyView>
  /** The Session parenting every task, for a run of more than one task. */
  containerSessionId?: string
  /** The terminal run this one continues; absent unless it was started by resume. */
  resumedFrom?: string
  /** Template versions spliced into this run; absent for a hand-written graph. */
  instances?: RunInstanceView[]
  tasks: IndexedTaskView[]
}

/** One template detail payload: the template plus its runs. */
export interface TemplateDetailView {
  template: TemplateSummaryView
  runs: IndexedRunView[]
  /** The plugin's own defaults: the bottom layer of the configuration cascade. */
  defaults: {
    defaultProvider: string
    /** The host's ceiling on a template's retry policy. */
    maxTaskAttempts: number
    /** The host's cap on a single backoff, in milliseconds. */
    maxRetryBackoffMs: number
  }
}

/** One run detail payload: the run the catalog recorded. */
export interface RunDetailView {
  run: IndexedRunView
}

/** The draft one Session's blocking confirmation is showing. */
export interface StagedPreviewView {
  previewId: string
  /** Epoch milliseconds the draft was staged. */
  stagedAt: number
  draft: {
    name: string
    description?: string
    tasks: TaskDefinitionView[]
  }
  target: {
    /** Version the draft would be committed as. */
    version: number
    /** Template the draft appends to; absent for a new template. */
    templateId?: string
    /** Version the catalog currently serves; absent for a new template. */
    currentVersion?: number
  }
}

/**
 * Narrow an owner: a trimmed non-empty string, or nothing.
 *
 * Blank is absent rather than an empty name. The domain schema already refuses it
 * on the way in, so this only guards the wire — but a view that drew an empty
 * label would look like a failed load instead of an unowned node.
 * @param value - the raw field.
 * @returns the owner, or `undefined` when it is absent or blank.
 */
function ownerText(value: unknown): string | undefined {
  const text = typeof value === 'string' ? value.trim() : undefined
  return text === undefined || text === '' ? undefined : text
}

const TASK_STATUSES: ReadonlySet<string> = new Set(['pending', 'in_progress', 'awaiting_human', 'done', 'failed', 'skipped'])
const RUN_STATUSES: ReadonlySet<string> = new Set(['running', 'succeeded', 'failed', 'aborted'])
const FAILURE_KINDS: ReadonlySet<string> = new Set(['HARD', 'SILENT', 'CASCADE', 'LOOP'])
const FAILURE_SEVERITIES: ReadonlySet<string> = new Set(['LOW', 'MEDIUM', 'HIGH'])

/**
 * Run state as the views draw it: the recorded states plus the two the client
 * derives — `interrupted` for a run no process owns, `awaiting_human` for one
 * that is holding at a gate.
 *
 * Both are facts about the process rather than the log, so neither crosses the
 * wire; a recorded run parked at a gate still says `running` in its own record.
 */
export type RunDisplayStatus = RunStatus | 'interrupted' | 'awaiting_human'

/** The minimum a task must expose for the derived run state to be readable. */
export interface GatingTask {
  id: string
  status: TaskStatus
  title?: string | undefined
  dependsOn: readonly string[]
  round?: number | undefined
}

/**
 * The gates a run is holding, derived from its tasks.
 *
 * The projection derives the same thing on the Host; this is the catalog's copy
 * of the rule, so the Pipelines page can say "waiting for you" about a run it
 * only knows from a `running` row. A gate exists exactly while its task reads
 * `awaiting_human`, which is why nothing extra has to be carried across.
 * @param tasks - the run's tasks.
 * @returns one entry per gated task, in task order.
 */
export function gatesOf(tasks: readonly GatingTask[]): GateView[] {
  const gated = tasks.filter(task => task.status === 'awaiting_human')
  if (gated.length === 0) return []
  const byId = new Map(tasks.map(task => [task.id, task]))
  return gated.map(task => ({
    taskId: task.id,
    ...task.title === undefined ? {} : { title: task.title },
    round: task.round ?? 1,
    // The person may act on the gated task itself or on anything it was built
    // from; `dependsOn` is the only edge a recorded run carries.
    targets: ancestryOf(task.id, byId),
  }))
}

/**
 * A task followed by its ancestors, nearest first.
 * @param taskId - the gated task.
 * @param byId - every task of the run.
 * @returns candidate send-back targets.
 */
function ancestryOf(taskId: string, byId: ReadonlyMap<string, GatingTask>): string[] {
  const order: string[] = [taskId]
  const seen = new Set([taskId])
  for (let index = 0; index < order.length; index += 1) {
    for (const dependency of byId.get(order[index] ?? '')?.dependsOn ?? []) {
      if (seen.has(dependency)) continue
      seen.add(dependency)
      order.push(dependency)
    }
  }
  return order
}

/**
 * The state a run should be shown in.
 *
 * A gate outranks liveness on purpose: a parked run has nothing executing, and
 * one a restart dropped is rebuilt the moment someone decides, so calling it
 * "interrupted" would describe work that stopped as work that broke and hide the
 * decision it is asking for. `pending` does not count as working here — a task
 * blocked by a gate is exactly what "waiting" means.
 * @param status - the recorded run status.
 * @param tasks - the run's tasks.
 * @returns the status to draw.
 */
export function displayRunStatus(status: RunStatus, tasks: readonly GatingTask[]): RunDisplayStatus {
  if (status !== 'running') return status
  const waiting = tasks.some(task => task.status === 'awaiting_human')
  const working = tasks.some(task => task.status === 'in_progress')
  return waiting && !working ? 'awaiting_human' : status
}

/**
 * Read the projection value delivered by `useProjection('pipeline')`.
 * @param value - the projection value, `undefined` until the Session's first frame.
 * @returns the runs, or `undefined` when the value is absent or not the expected view.
 */
export function readPipelineView(value: unknown): PipelineView | undefined {
  if (!isRecord(value) || !Array.isArray(value.runs)) return undefined
  const runs: RunView[] = []
  for (const item of value.runs) {
    const run = readRun(item)
    if (run !== undefined) runs.push(run)
  }
  return { runs }
}

/**
 * Narrow one spliced template version.
 * @param value - the raw `instances` entry.
 * @returns the instance, or `undefined` when it lacks a path or template.
 */
function readInstance(value: unknown): RunInstanceView | undefined {
  if (!isRecord(value)) return undefined
  const path = text(value.path)
  const templateId = text(value.templateId)
  const templateVersion = count(value.templateVersion)
  if (path === undefined || templateId === undefined || templateVersion === undefined) return undefined
  return {
    path,
    templateId,
    templateName: text(value.templateName) ?? templateId,
    templateVersion,
  }
}

/**
 * Narrow a run's spliced versions.
 * @param value - the raw `instances` array.
 * @returns the usable entries; empty when the run is a hand-written graph.
 */
function readInstances(value: unknown): RunInstanceView[] {
  if (!Array.isArray(value)) return []
  const instances: RunInstanceView[] = []
  for (const entry of value) {
    const instance = readInstance(entry)
    if (instance !== undefined) instances.push(instance)
  }
  return instances
}

function readRun(value: unknown): RunView | undefined {
  if (!isRecord(value)) return undefined
  const runId = text(value.runId)
  const templateId = text(value.templateId)
  const templateVersion = count(value.templateVersion)
  const status = text(value.status)
  const startedAt = count(value.startedAt)
  if (runId === undefined || templateId === undefined || templateVersion === undefined
    || status === undefined || startedAt === undefined || !RUN_STATUSES.has(status)) return undefined
  const endedAt = count(value.endedAt)
  const resumedFrom = text(value.resumedFrom)
  const tasks: TaskView[] = []
  if (Array.isArray(value.tasks)) {
    for (const item of value.tasks) {
      const task = readTask(item)
      if (task !== undefined) tasks.push(task)
    }
  }
  const gates = readGates(value.gates)
  const instances = readInstances(value.instances)
  return {
    runId,
    templateId,
    templateVersion,
    status: status as RunStatus,
    startedAt,
    ...endedAt === undefined ? {} : { endedAt },
    ...resumedFrom === undefined ? {} : { resumedFrom },
    tasks,
    ...gates.length === 0 ? {} : { gates },
    ...instances.length === 0 ? {} : { instances },
  }
}

/**
 * Narrow the gates holding a run.
 * @param value - the raw `gates` array.
 * @returns the gates with a usable task and round; empty when there are none.
 */
function readGates(value: unknown): GateView[] {
  if (!Array.isArray(value)) return []
  const gates: GateView[] = []
  for (const entry of value) {
    if (!isRecord(entry)) continue
    const taskId = text(entry.taskId)
    const round = count(entry.round)
    if (taskId === undefined || round === undefined) continue
    const title = text(entry.title)
    gates.push({
      taskId,
      round,
      targets: strings(entry.targets),
      ...title === undefined ? {} : { title },
      // Only ever `true`: the field means "a card is showing", and an absent one
      // means "it is not", so nothing has to be spelled out for the common case.
      ...entry.presented === true ? { presented: true } : {},
    })
  }
  return gates
}

/**
 * Narrow one classified failure envelope.
 * @param value - the raw `failure` object.
 * @returns the envelope, or `undefined` when it is not one the Host could have written.
 */
function readFailure(value: unknown): FailureView | undefined {
  if (!isRecord(value)) return undefined
  const kind = text(value.kind)
  const severity = text(value.severity)
  const message = text(value.message)
  const attempt = count(value.attempt)
  const observedAt = count(value.observedAt)
  if (kind === undefined || !FAILURE_KINDS.has(kind)) return undefined
  if (severity === undefined || !FAILURE_SEVERITIES.has(severity)) return undefined
  if (message === undefined || attempt === undefined || observedAt === undefined) return undefined
  const causedBy = strings(value.causedBy)
  return {
    kind: kind as FailureView['kind'],
    severity: severity as FailureView['severity'],
    retryable: value.retryable === true,
    message,
    attempt,
    observedAt,
    ...causedBy.length === 0 ? {} : { causedBy },
  }
}

/**
 * Narrow one check verdict.
 * @param value - one entry of a task's `verdicts`.
 * @returns the verdict, or `undefined` when it is unusable.
 */
function readVerdict(value: unknown): VerdictView | undefined {
  if (!isRecord(value)) return undefined
  const index = count(value.index)
  const kind = text(value.kind)
  const round = count(value.round)
  if (index === undefined || (kind !== 'model' && kind !== 'script') || typeof value.pass !== 'boolean') return undefined
  const cause = text(value.cause)
  const target = value.target === null || value.target === undefined ? undefined : text(value.target)
  const reason = text(value.reason)
  const exitCode = count(value.exitCode)
  const stderrTail = text(value.stderrTail)
  const mechanical = text(value.mechanical)
  const evidence = readEvidence(value.evidence)
  return {
    index,
    kind,
    pass: value.pass,
    ...cause === undefined ? {} : { cause },
    ...target === undefined ? {} : { target },
    ...reason === undefined ? {} : { reason },
    ...evidence === undefined ? {} : { evidence },
    ...exitCode === undefined ? {} : { exitCode },
    ...stderrTail === undefined ? {} : { stderrTail },
    ...mechanical === undefined ? {} : { mechanical },
    ...round === undefined ? {} : { round },
  }
}

/**
 * Narrow a verdict's evidence pair.
 * @param value - the raw `evidence` field.
 * @returns the pair, or `undefined` when either half is missing.
 */
function readEvidence(value: unknown): { task: string; quote: string } | undefined {
  if (!isRecord(value)) return undefined
  const task = text(value.task)
  const quote = text(value.quote)
  return task === undefined || quote === undefined ? undefined : { task, quote }
}

/**
 * Narrow a task's recorded verdict list.
 * @param value - the raw `verdicts` array.
 * @returns the verdicts, or `undefined` when none is usable.
 */
function readVerdicts(value: unknown): VerdictView[] | undefined {
  if (!Array.isArray(value)) return undefined
  const verdicts: VerdictView[] = []
  for (const entry of value) {
    const verdict = readVerdict(entry)
    if (verdict !== undefined) verdicts.push(verdict)
  }
  return verdicts.length === 0 ? undefined : verdicts
}

/**
 * Narrow a task's or template's check list.
 * @param value - the raw `checks` array.
 * @returns the checks, or `undefined` when none is usable.
 */
function readChecks(value: unknown): CheckView[] | undefined {
  if (!Array.isArray(value)) return undefined
  const checks: CheckView[] = []
  for (const entry of value) {
    if (!isRecord(entry)) continue
    const kind = text(entry.kind)
    if (kind === 'script') {
      const run = text(entry.run)
      const onFail = isRecord(entry.onFail) ? entry.onFail : undefined
      const target = onFail === undefined ? undefined : text(onFail.target)
      if (run === undefined || target === undefined) continue
      const reason = onFail === undefined ? undefined : text(onFail.reason)
      const workdir = text(entry.workdir)
      const timeoutMs = count(entry.timeoutMs)
      checks.push({
        kind: 'script',
        run,
        onFail: { target, ...reason === undefined ? {} : { reason } },
        ...workdir === undefined ? {} : { workdir },
        ...timeoutMs === undefined ? {} : { timeoutMs },
      })
      continue
    }
    if (kind !== 'model') continue
    const rubric = text(entry.rubric)
    const causes = readCauses(entry.causes)
    if (rubric === undefined || causes === undefined) continue
    const agent = text(entry.agent)
    const model = text(entry.model)
    const reasoningEffort = text(entry.reasoningEffort)
    const maxTokens = count(entry.maxTokens)
    const agentPreset = text(entry.agentPreset)
    checks.push({
      kind: 'model',
      rubric,
      causes,
      ...agent === undefined ? {} : { agent },
      ...model === undefined ? {} : { model },
      ...reasoningEffort === undefined ? {} : { reasoningEffort },
      ...maxTokens === undefined ? {} : { maxTokens },
      ...agentPreset === undefined ? {} : { agentPreset },
    })
  }
  return checks.length === 0 ? undefined : checks
}

/**
 * Narrow a model check's declared causes.
 * @param value - the raw `causes` array.
 * @returns the causes, or `undefined` when none is usable.
 */
function readCauses(value: unknown): CheckCauseView[] | undefined {
  if (!Array.isArray(value)) return undefined
  const causes: CheckCauseView[] = []
  for (const entry of value) {
    if (!isRecord(entry)) continue
    const id = text(entry.id)
    const when = text(entry.when)
    if (id === undefined || when === undefined) continue
    const target = entry.target === null || entry.target === undefined ? undefined : text(entry.target)
    causes.push({ id, when, ...target === undefined ? {} : { target } })
  }
  return causes.length === 0 ? undefined : causes
}

function readTask(value: unknown): TaskView | undefined {
  if (!isRecord(value)) return undefined
  const id = text(value.id)
  const status = text(value.status)
  if (id === undefined || status === undefined || !TASK_STATUSES.has(status)) return undefined
  const title = text(value.title)
  const agent = text(value.agent)
  const childSessionId = text(value.childSessionId)
  const output = text(value.output)
  const error = text(value.error)
  const startedAt = count(value.startedAt)
  const endedAt = count(value.endedAt)
  const attempts = count(value.attempts)
  const failure = readFailure(value.failure)
  const round = count(value.round)
  const owner = ownerText(value.owner)
  const instance = text(value.instance)
  const returns = count(value.returns)
  const verdicts = readVerdicts(value.verdicts)
  return {
    id,
    status: status as TaskStatus,
    dependsOn: strings(value.depends_on),
    ...title === undefined ? {} : { title },
    ...agent === undefined ? {} : { agent },
    ...childSessionId === undefined ? {} : { childSessionId },
    ...output === undefined ? {} : { output },
    ...error === undefined ? {} : { error },
    ...startedAt === undefined ? {} : { startedAt },
    ...endedAt === undefined ? {} : { endedAt },
    ...attempts === undefined ? {} : { attempts },
    ...failure === undefined ? {} : { failure },
    ...value.restored === true ? { restored: true } : {},
    ...round === undefined ? {} : { round },
    ...value.human === true ? { human: true } : {},
    ...value.check === true ? { check: true } : {},
    ...returns === undefined ? {} : { returns },
    ...verdicts === undefined ? {} : { verdicts },
    ...owner === undefined ? {} : { owner },
    ...instance === undefined ? {} : { instance },
  }
}

/**
 * Narrow a catalog task row.
 * @param value - one entry of a run's `tasks`.
 * @returns the task, or `undefined` when it lacks a usable id or status.
 */
function readIndexedTask(value: unknown): IndexedTaskView | undefined {
  if (!isRecord(value)) return undefined
  const id = text(value.id)
  const status = text(value.status)
  if (id === undefined || status === undefined || !TASK_STATUSES.has(status)) return undefined
  const title = text(value.title)
  const agent = text(value.agent)
  const model = text(value.model)
  const agentPreset = text(value.agentPreset)
  const output = text(value.output)
  const error = text(value.error)
  const childSessionId = text(value.childSessionId)
  const startedAt = count(value.startedAt)
  const endedAt = count(value.endedAt)
  const attempts = count(value.attempts)
  const attemptSessions = strings(value.attemptSessions)
  const failure = readFailure(value.failure)
  const round = count(value.round)
  const owner = ownerText(value.owner)
  const instance = text(value.instance)
  const returns = count(value.returns)
  const verdicts = readVerdicts(value.verdicts)
  return {
    id,
    status: status as TaskStatus,
    dependsOn: strings(value.depends_on),
    ...title === undefined ? {} : { title },
    ...agent === undefined ? {} : { agent },
    ...model === undefined ? {} : { model },
    ...agentPreset === undefined ? {} : { agentPreset },
    ...output === undefined ? {} : { output },
    ...error === undefined ? {} : { error },
    ...childSessionId === undefined ? {} : { childSessionId },
    ...startedAt === undefined ? {} : { startedAt },
    ...endedAt === undefined ? {} : { endedAt },
    ...attempts === undefined ? {} : { attempts },
    ...attemptSessions.length === 0 ? {} : { attemptSessions },
    ...failure === undefined ? {} : { failure },
    ...value.restored === true ? { restored: true } : {},
    ...round === undefined ? {} : { round },
    ...value.human === true ? { human: true } : {},
    ...value.check === true ? { check: true } : {},
    ...returns === undefined ? {} : { returns },
    ...verdicts === undefined ? {} : { verdicts },
    ...owner === undefined ? {} : { owner },
    ...instance === undefined ? {} : { instance },
  }
}

/**
 * Narrow one catalog run row. Every field is re-checked because the views index
 * into the result; one malformed row drops only itself.
 * @param value - one entry of a catalog payload.
 * @returns the row, or `undefined` when it is not a usable run.
 */
export function readIndexedRun(value: unknown): IndexedRunView | undefined {
  if (!isRecord(value)) return undefined
  const runId = text(value.runId)
  const sessionId = text(value.sessionId)
  const templateId = text(value.templateId)
  const templateVersion = count(value.templateVersion)
  const startedAt = count(value.startedAt)
  const status = text(value.status)
  if (runId === undefined || sessionId === undefined || templateId === undefined) return undefined
  if (templateVersion === undefined || startedAt === undefined || status === undefined) return undefined
  if (!RUN_STATUSES.has(status)) return undefined
  const tasks: IndexedTaskView[] = []
  for (const task of Array.isArray(value.tasks) ? value.tasks : []) {
    const parsed = readIndexedTask(task)
    if (parsed !== undefined) tasks.push(parsed)
  }
  const templateName = text(value.templateName)
  const endedAt = count(value.endedAt)
  const config = readTaskConfigMap(value.config)
  const retry = readRetryMap(value.retry)
  const containerSessionId = text(value.containerSessionId)
  const resumedFrom = text(value.resumedFrom)
  const instances = readInstances(value.instances)
  return {
    runId,
    sessionId,
    templateId,
    templateName: templateName ?? templateId,
    templateVersion,
    status: status as RunStatus,
    startedAt,
    ...endedAt === undefined ? {} : { endedAt },
    ...value.params === undefined ? {} : { params: value.params },
    ...config === undefined ? {} : { config },
    ...retry === undefined ? {} : { retry },
    ...containerSessionId === undefined ? {} : { containerSessionId },
    ...resumedFrom === undefined ? {} : { resumedFrom },
    ...instances.length === 0 ? {} : { instances },
    tasks,
  }
}

/**
 * Narrow a run's resolved per-task configuration.
 * @param value - the raw `config` object.
 * @returns the entries with a usable provider, or `undefined` when none is usable.
 */
function readTaskConfigMap(value: unknown): Record<string, TaskConfigView> | undefined {
  if (!isRecord(value)) return undefined
  const config: Record<string, TaskConfigView> = {}
  for (const [taskId, entry] of Object.entries(value)) {
    if (!isRecord(entry)) continue
    const provider = text(entry.provider)
    if (provider === undefined) continue
    const model = text(entry.model)
    const reasoningEffort = text(entry.reasoningEffort)
    const maxTokens = count(entry.maxTokens)
    const agentPreset = text(entry.agentPreset)
    config[taskId] = {
      provider,
      ...model === undefined ? {} : { model },
      ...reasoningEffort === undefined ? {} : { reasoningEffort },
      ...maxTokens === undefined ? {} : { maxTokens },
      ...agentPreset === undefined ? {} : { agentPreset },
    }
  }
  return Object.keys(config).length === 0 ? undefined : config
}

/**
 * Narrow a run's resolved retry policies.
 * @param value - the raw `retry` object.
 * @returns the entries with a usable attempt count, or `undefined` when there are none.
 */
function readRetryMap(value: unknown): Record<string, RetryPolicyView> | undefined {
  if (!isRecord(value)) return undefined
  const retry: Record<string, RetryPolicyView> = {}
  for (const [taskId, entry] of Object.entries(value)) {
    const policy = readRetryPolicy(entry)
    if (policy === undefined) continue
    retry[taskId] = policy
  }
  return Object.keys(retry).length === 0 ? undefined : retry
}

/**
 * Narrow the `/api/dsh-pipeline/runs` payload.
 * @param value - parsed JSON from the Host route.
 * @returns the catalog rows, or `undefined` when the payload is not a catalog.
 */
export function readRunCatalog(value: unknown): IndexedRunView[] | undefined {
  if (!isRecord(value) || !Array.isArray(value.runs)) return undefined
  const runs: IndexedRunView[] = []
  for (const entry of value.runs) {
    const run = readIndexedRun(entry)
    if (run !== undefined) runs.push(run)
  }
  return runs
}

/**
 * Narrow a template reference.
 * @param value - the raw `subPipeline` object.
 * @returns the reference, or `undefined` when it names no template.
 */
function readSubPipeline(value: unknown): SubPipelineView | undefined {
  if (!isRecord(value)) return undefined
  const templateId = text(value.templateId)
  if (templateId === undefined) return undefined
  const version = count(value.version)
  return { templateId, ...version === undefined ? {} : { version } }
}

/**
 * Narrow one authored task: an instruction, a template reference, or both (which
 * the Host would have refused, so the parser keeps the instruction).
 * @param value - one task of a template version or a staged draft.
 * @returns the task, or `undefined` when it has no id or no work at all.
 */
export function readTaskDefinition(value: unknown): TaskDefinitionView | undefined {
  if (!isRecord(value)) return undefined
  const id = text(value.id)
  if (id === undefined) return undefined
  const instruction = text(value.do)
  const subPipeline = readSubPipeline(value.subPipeline)
  const checks = readChecks(value.checks)
  const maxReturns = count(value.maxReturns)
  if (instruction === undefined && subPipeline === undefined && checks === undefined) return undefined
  const agent = text(value.agent)
  const model = text(value.model)
  const reasoningEffort = text(value.reasoningEffort)
  const maxTokens = count(value.maxTokens)
  const agentPreset = text(value.agentPreset)
  const output = text(value.output)
  const retry = readRetryPolicy(value.retry)
  const taskOwner = ownerText(value.owner)
  return {
    id,
    ...instruction === undefined ? {} : { do: instruction },
    ...subPipeline === undefined ? {} : { subPipeline },
    dependsOn: strings(value.depends_on),
    ...agent === undefined ? {} : { agent },
    ...model === undefined ? {} : { model },
    ...reasoningEffort === undefined ? {} : { reasoningEffort },
    ...maxTokens === undefined ? {} : { maxTokens },
    ...agentPreset === undefined ? {} : { agentPreset },
    ...output === undefined ? {} : { output },
    ...retry === undefined ? {} : { retry },
    ...value.human === true ? { human: true } : {},
    ...checks === undefined ? {} : { checks },
    ...maxReturns === undefined ? {} : { maxReturns },
    // Empty is absent: an owner left blank is not a person named "".
    ...taskOwner === undefined ? {} : { owner: taskOwner },
  }
}

/**
 * Narrow one template version.
 * @param value - one entry of a template's `versions`.
 * @returns the version, or `undefined` when it has no usable task list.
 */
function readTemplateVersion(value: unknown): TemplateVersionView | undefined {
  if (!isRecord(value)) return undefined
  const version = count(value.version)
  if (version === undefined || !Array.isArray(value.tasks)) return undefined
  const tasks: TaskDefinitionView[] = []
  for (const entry of value.tasks) {
    const task = readTaskDefinition(entry)
    if (task !== undefined) tasks.push(task)
  }
  if (tasks.length === 0) return undefined
  const createdAt = count(value.createdAt)
  const defaults = readDefaults(value.defaults)
  return {
    version,
    tasks,
    ...defaults === undefined ? {} : { defaults },
    ...createdAt === undefined ? {} : { createdAt },
  }
}

/**
 * Narrow a version's shared runtime defaults.
 * @param value - the raw `defaults` object.
 * @returns the defaults with only usable fields, or `undefined` when it declares none.
 */
function readDefaults(value: unknown): TaskDefaultsView | undefined {
  if (!isRecord(value)) return undefined
  const provider = text(value.provider)
  const model = text(value.model)
  const reasoningEffort = text(value.reasoningEffort)
  const maxTokens = count(value.maxTokens)
  const agentPreset = text(value.agentPreset)
  const retry = readRetryPolicy(value.retry)
  if (provider === undefined && model === undefined && reasoningEffort === undefined
    && maxTokens === undefined && agentPreset === undefined && retry === undefined) return undefined
  return {
    ...provider === undefined ? {} : { provider },
    ...model === undefined ? {} : { model },
    ...reasoningEffort === undefined ? {} : { reasoningEffort },
    ...maxTokens === undefined ? {} : { maxTokens },
    ...agentPreset === undefined ? {} : { agentPreset },
    ...retry === undefined ? {} : { retry },
  }
}

/**
 * Narrow one retry policy.
 * @param value - the raw `retry` object.
 * @returns the policy with only usable fields, or `undefined` when it sets none.
 */
function readRetryPolicy(value: unknown): RetryPolicyView | undefined {
  if (!isRecord(value)) return undefined
  const maxAttempts = count(value.maxAttempts)
  const backoffMs = count(value.backoffMs)
  const maxBackoffMs = count(value.maxBackoffMs)
  if (maxAttempts === undefined && backoffMs === undefined && maxBackoffMs === undefined) return undefined
  return {
    ...maxAttempts === undefined ? {} : { maxAttempts },
    ...backoffMs === undefined ? {} : { backoffMs },
    ...maxBackoffMs === undefined ? {} : { maxBackoffMs },
  }
}

/**
 * Narrow one template.
 * @param value - one entry of a template payload.
 * @returns the template, or `undefined` when it has no usable version.
 */
export function readTemplate(value: unknown): TemplateSummaryView | undefined {
  if (!isRecord(value)) return undefined
  const id = text(value.id)
  const name = text(value.name)
  const currentVersion = count(value.currentVersion)
  if (id === undefined || name === undefined || currentVersion === undefined) return undefined
  const versions: TemplateVersionView[] = []
  for (const entry of Array.isArray(value.versions) ? value.versions : []) {
    const version = readTemplateVersion(entry)
    if (version !== undefined) versions.push(version)
  }
  if (versions.length === 0) return undefined
  const description = text(value.description)
  return {
    id,
    name,
    currentVersion,
    versions,
    ...description === undefined ? {} : { description },
    ...value.archived === true ? { archived: true } : {},
  }
}

/**
 * Narrow the `/api/dsh-pipeline/templates` payload.
 * @param value - parsed JSON from the Host route.
 * @returns the templates, or `undefined` when the payload is not a catalog.
 */
export function readTemplateCatalog(value: unknown): TemplateSummaryView[] | undefined {
  if (!isRecord(value) || !Array.isArray(value.templates)) return undefined
  const templates: TemplateSummaryView[] = []
  for (const entry of value.templates) {
    const template = readTemplate(entry)
    if (template !== undefined) templates.push(template)
  }
  return templates
}

/**
 * Narrow one template detail payload.
 * @param value - parsed JSON from the Host route.
 * @returns the detail, or `undefined` when the payload is malformed.
 */
export function readTemplateDetail(value: unknown): TemplateDetailView | undefined {
  if (!isRecord(value)) return undefined
  const template = readTemplate(value.template)
  if (template === undefined) return undefined
  const runs: IndexedRunView[] = []
  for (const entry of Array.isArray(value.runs) ? value.runs : []) {
    const run = readIndexedRun(entry)
    if (run !== undefined) runs.push(run)
  }
  const defaults = isRecord(value.defaults) ? value.defaults : {}
  const defaultProvider = text(defaults['defaultProvider'])
  const maxTaskAttempts = count(defaults['maxTaskAttempts'])
  const maxRetryBackoffMs = count(defaults['maxRetryBackoffMs'])
  return {
    template,
    runs,
    // A Host that speaks an older payload cannot name its default; `spawn` is the
    // plugin's own documented default, so the view stays useful either way. The
    // retry ceiling falls back to the plugin's schema defaults (5 attempts, 30s).
    defaults: {
      defaultProvider: defaultProvider ?? 'spawn',
      maxTaskAttempts: maxTaskAttempts ?? 5,
      maxRetryBackoffMs: maxRetryBackoffMs ?? 30_000,
    },
  }
}

/**
 * Narrow one run detail payload.
 * @param value - parsed JSON from the Host route.
 * @returns the detail, or `undefined` when the run itself is malformed.
 */
export function readRunDetail(value: unknown): RunDetailView | undefined {
  if (!isRecord(value)) return undefined
  const run = readIndexedRun(value.run)
  return run === undefined ? undefined : { run }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function strings(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const entry of value) {
    const item = text(entry)
    if (item !== undefined) out.push(item)
  }
  return out
}
