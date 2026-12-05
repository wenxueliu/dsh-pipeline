/**
 * `ctx.pipelines`: the template catalog and the run scheduler. Templates live in a
 * storage domain; runs are bound to the Session that started them and are rebuilt
 * from its log by the `pipeline` projection.
 * @module dsh-pipeline
 */

import { randomUUID } from 'node:crypto'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { z as zod } from 'zod'
import type { Agent } from '@deepseek-ai/dsh-agent'
// Registers the `ctx.subagents` Context member; imported for its declaration merge only.
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SubagentActivation } from '@deepseek-ai/dsh-subagent'
import type { Session } from '@deepseek-ai/dsh-session'
import { appendPluginRecord, SessionId } from '@deepseek-ai/dsh-session'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { PipelineError } from './errors.ts'
import { agentOptionsOf, resolveTaskConfig, toTaskRuntimeConfig } from './config.ts'
import type { ResolvedTaskConfig, TaskRuntimeConfig } from './config.ts'
import { registerRoutes } from './http.ts'
import { createProjection } from './projection.ts'
import type { PipelineState, ProjectedRun } from './projection.ts'
import { DagRun } from './run.ts'
import type { TaskOutcome, TaskTransition } from './run.ts'
import { DEFAULT_RUN_PAGE, foldTaskChange, repairLoadedRun, runsDomain } from './run-index.ts'
import type { RunIndexRecord } from './run-index.ts'
import { taskDefinitionSchema, templateDefaultsSchema, templatesDomain, validateTemplate } from './templates.ts'
import type { TemplateRecord } from './templates.ts'
import type {
  CreateTemplateInput,
  RunStatus,
  RunView,
  StartRunRequest,
  TaskDefinition,
  TemplateView,
} from './types.ts'

export { PipelineError } from './errors.ts'
export type { PipelineErrorCode } from './errors.ts'
export { DagRun } from './run.ts'
export type { TaskOutcome, TaskTransition, DagRunOptions } from './run.ts'
export { renderTaskPrompt } from './prompt.ts'
export { validateTemplate } from './templates.ts'
export * from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    pipelines: PipelineService
  }
}

/** Plugin configuration. */
export interface Config {
  /** Subagent provider for tasks without a per-task `agent`. */
  defaultProvider: string
  /** Maximum tasks executing at once. */
  maxConcurrentTasks: number
  /** Per-task wall-clock limit in milliseconds. */
  taskTimeoutMs: number
}

const TASK_LIST_LIMIT = 64
const createInputSchema = zod.object({
  templateId: zod.string().min(1).max(80).optional(),
  name: zod.string().trim().min(1).max(120),
  description: zod.string().max(320).optional(),
  tasks: zod.array(taskDefinitionSchema).min(1).max(TASK_LIST_LIMIT),
  defaults: templateDefaultsSchema.optional(),
})

/** The pipeline service. */
export class PipelineService extends Service {
  static inject = ['agents', 'sessionProjections', 'sessions', 'subagents', 'storageDomain']

  /** Loader schema; defaults match the constructor's fallbacks. */
  static Config: z<Config> = z.object({
    defaultProvider: z.string().default('spawn'),
    maxConcurrentTasks: z.number().default(4),
    taskTimeoutMs: z.number().default(7_200_000),
  })

  private readonly resolved: Config
  private domain!: Domain<typeof templatesDomain>
  private runs!: Domain<typeof runsDomain>
  private projection!: ProjectionHandle<PipelineState>
  private readonly live = new Map<string, { session: Session; dag: DagRun; completion: Promise<void> }>()
  /** Host-wide run catalog in memory; see {@link loadIndex}. */
  private readonly indexRows = new Map<string, RunIndexRecord>()
  /** Serializes template creates: the domain has no insert-if-absent primitive. */
  private createChain: Promise<unknown> = Promise.resolve()
  /** Live container activations, keyed by run id, disposed when the run settles. */
  private readonly containerRuns = new Map<string, SubagentActivation>()
  /** Serializes catalog writes so the newest-400 prune cannot interleave. */
  private indexChain: Promise<unknown> = Promise.resolve()

  /**
   * @param ctx - owning plugin context.
   * @param config - validated plugin config.
   * @throws when a numeric bound is not a positive safe integer.
   */
  constructor(ctx: Context, config: Partial<Config> = {}) {
    super(ctx, 'pipelines')
    const maxConcurrentTasks = config.maxConcurrentTasks ?? 4
    const taskTimeoutMs = config.taskTimeoutMs ?? 7_200_000
    if (!Number.isSafeInteger(maxConcurrentTasks) || maxConcurrentTasks < 1) {
      throw new Error(`dsh-pipeline: maxConcurrentTasks must be a positive integer, got ${String(maxConcurrentTasks)}`)
    }
    if (!Number.isFinite(taskTimeoutMs) || taskTimeoutMs <= 0) {
      throw new Error(`dsh-pipeline: taskTimeoutMs must be a positive number, got ${String(taskTimeoutMs)}`)
    }
    this.resolved = { defaultProvider: config.defaultProvider ?? 'spawn', maxConcurrentTasks, taskTimeoutMs }
  }

  protected async [Service.init](): Promise<void> {
    this.domain = await this.ctx.storageDomain.open(templatesDomain)
    this.ctx.effect(() => () => this.domain.close(), 'dsh-pipeline.templates')
    this.runs = await this.ctx.storageDomain.open(runsDomain)
    this.ctx.effect(() => () => this.runs.close(), 'dsh-pipeline.runs-index')
    this.projection = await this.ctx.sessionProjections.register(createProjection())
    this.ctx.effect(() => () => {
      const runs = [...this.live.values()]
      for (const run of runs) run.dag.abort()
      return Promise.allSettled(runs.map(run => run.completion)).then(() => {})
    }, 'dsh-pipeline.runs')
    registerRoutes(this.ctx, this)
    // Rows a previous process left running cannot be revived here; close them.
    this.loadIndex()
  }

  /**
   * Create a template, or append a version when `templateId` is set.
   * @param input - template identity and the task graph.
   * @returns the committed template.
   * @throws {@link PipelineError} `PIPELINE_TEMPLATE_INVALID` for a bad graph,
   *   `PIPELINE_TEMPLATE_NOT_FOUND` for an unknown `templateId`.
   */
  createTemplate(input: CreateTemplateInput): Promise<TemplateView> {
    return this.serialize(async () => {
      const parsed = createInputSchema.safeParse(input)
      if (!parsed.success) {
        throw new PipelineError(parsed.error.issues.map(issue => issue.message).join('; '), 'PIPELINE_TEMPLATE_INVALID', { cause: parsed.error })
      }
      const violation = validateTemplate(parsed.data.tasks)
      if (violation !== undefined) throw new PipelineError(violation, 'PIPELINE_TEMPLATE_INVALID')
      const table = this.domain.table('templates')
      const existing = parsed.data.templateId === undefined ? undefined : table.get(parsed.data.templateId)
      if (parsed.data.templateId !== undefined && existing === undefined) {
        throw new PipelineError(`unknown pipeline template "${parsed.data.templateId}"`, 'PIPELINE_TEMPLATE_NOT_FOUND')
      }
      const version = existing === undefined ? 1 : existing.currentVersion + 1
      const record: TemplateRecord = {
        id: existing?.id ?? `tpl-${randomUUID().replaceAll('-', '').slice(0, 12)}`,
        name: parsed.data.name,
        ...parsed.data.description === undefined ? {} : { description: parsed.data.description },
        versions: [...(existing?.versions ?? []), {
          version,
          tasks: parsed.data.tasks,
          createdAt: Date.now(),
          ...parsed.data.defaults === undefined ? {} : { defaults: parsed.data.defaults },
        }],
        currentVersion: version,
      }
      await table.put(record.id, record)
      return templateView(record)
    })
  }

  /**
   * @returns every template in the catalog.
   */
  listTemplates(): TemplateView[] {
    const views: TemplateView[] = []
    for (const record of this.domain.table('templates').entries()) views.push(templateView(record[1]))
    return views
  }

  /**
   * @param id - template id.
   * @returns the template and all its versions.
   * @throws {@link PipelineError} `PIPELINE_TEMPLATE_NOT_FOUND` when the id is unknown.
   */
  getTemplate(id: string): TemplateView {
    const record = this.domain.table('templates').get(id)
    if (record === undefined) throw new PipelineError(`unknown pipeline template "${id}"`, 'PIPELINE_TEMPLATE_NOT_FOUND')
    return templateView(record)
  }

  /**
   * Start a run. Returns immediately; tasks execute in the background.
   * @param agent - the calling agent; the run belongs to its Session.
   * @param request - template selection and parameters.
   * @returns the run view as recorded, status `running`.
   * @throws {@link PipelineError} for an unknown template/version or an unregistered provider.
   */
  async startRun(agent: Agent, request: StartRunRequest): Promise<RunView> {
    const record = this.domain.table('templates').get(request.templateId)
    if (record === undefined) throw new PipelineError(`unknown pipeline template "${request.templateId}"`, 'PIPELINE_TEMPLATE_NOT_FOUND')
    const versionNumber = request.templateVersion ?? record.currentVersion
    const version = record.versions.find(item => item.version === versionNumber)
    if (version === undefined) {
      throw new PipelineError(`template "${record.id}" has no version ${versionNumber}`, 'PIPELINE_TEMPLATE_NOT_FOUND')
    }
    // Resolve every task's child configuration once, before anything starts, so a
    // provider or capability that cannot honour the template rejects the whole run
    // instead of failing one node halfway through.
    const configs = new Map<string, ResolvedTaskConfig>()
    const runtimes = new Map<string, TaskRuntimeConfig>()
    for (const task of version.tasks) {
      const resolved = resolveTaskConfig(task, {
        defaultProvider: this.resolved.defaultProvider,
        ...version.defaults === undefined ? {} : { defaults: version.defaults },
        ...request.agent === undefined ? {} : { runProvider: request.agent },
      })
      configs.set(task.id, resolved)
      const runtime = toTaskRuntimeConfig(resolved)
      runtimes.set(task.id, runtime)
      this.assertProviderSupports(runtime, task.id)
    }
    const session = agent.session
    const runId = `run-${randomUUID().replaceAll('-', '').slice(0, 12)}`
    const root = this.ctx.subagents.rootOf(agent)

    // A run of more than one task gets a container Session that parents every
    // task, so the run's Sessions appear as one family in the session tree
    // instead of as loose siblings under the root. A single-task run needs no
    // container: its one child already reads unambiguously.
    const container = version.tasks.length > 1
      ? await this.startContainer(root, runId, record.name, version.version, request, runtimes)
      : undefined

    appendPluginRecord(session, 'plugin:dsh-pipeline/run', {
      version: 1,
      runId,
      templateId: record.id,
      templateVersion: version.version,
      ...request.params === undefined ? {} : { params: request.params },
      // The resolved configuration, so the run remains reproducible from its own
      // log even after the template gains a newer version.
      config: Object.fromEntries([...configs].map(([id, resolved]) => [id, toTaskRuntimeConfig(resolved)])),
      ...container === undefined ? {} : { containerSessionId: container.sessionId },
    })
    for (const task of version.tasks) {
      const title = taskTitle(task.do)
      const runtime = runtimes.get(task.id)
      appendPluginRecord(session, 'plugin:dsh-pipeline/task', {
        version: 1,
        runId,
        taskId: task.id,
        status: 'pending',
        ...title === '' ? {} : { title },
        // Always written, empty included, so a task's edges are never mistaken
        // for a row recorded before edges existed.
        dependsOn: [...(task.depends_on ?? [])],
        // The provider the child will actually start with, not just the authored
        // override, so the panel names the same provider the run used.
        ...runtime === undefined ? {} : { agent: runtime.provider },
        ...runtime?.model === undefined ? {} : { model: runtime.model },
        ...runtime?.agentPreset === undefined ? {} : { agentPreset: runtime.agentPreset },
      })
    }
    // The catalog row exists before the first task runs, so the global panel can
    // show a run — and its whole graph — from the moment `startRun` returns.
    const startedAt = Date.now()
    const tasks = version.tasks.map(task => {
      const title = taskTitle(task.do)
      const runtime = runtimes.get(task.id)
      return {
        id: task.id,
        status: 'pending' as const,
        ...title === '' ? {} : { title },
        depends_on: [...(task.depends_on ?? [])],
        ...runtime === undefined ? {} : { agent: runtime.provider },
        ...runtime?.model === undefined ? {} : { model: runtime.model },
        ...runtime?.agentPreset === undefined ? {} : { agentPreset: runtime.agentPreset },
      }
    })
    const index: RunIndexRecord = {
      runId,
      sessionId: session.id,
      templateId: record.id,
      templateName: record.name,
      templateVersion: version.version,
      status: 'running',
      startedAt,
      ...request.params === undefined ? {} : { params: request.params },
      config: Object.fromEntries([...runtimes].map(([id, runtime]) => [id, runtime])),
      tasks,
      ...container === undefined ? {} : { containerSessionId: container.sessionId },
    }

    this.indexRows.set(runId, index)
    this.persistIndex(runId)
    const dag = new DagRun({
      tasks: version.tasks,
      ...request.params === undefined ? {} : { params: request.params },
      maxConcurrentTasks: this.resolved.maxConcurrentTasks,
      execute: (task, prompt, signal, started) => this.executeTask(runId, runtimes.get(task.id), container?.agent ?? root, task, prompt, signal, started),
      onChange: transition => {
        this.record(() => {
          appendPluginRecord(session, 'plugin:dsh-pipeline/task', { version: 1, runId, ...transition })
        })
        this.updateIndexTask(runId, transition)
      },
      onFinish: status => {
        this.record(() => {
          appendPluginRecord(session, 'plugin:dsh-pipeline/status', { version: 1, runId, status })
        })
        this.finishIndex(runId, status)
      },
    })
    const completion = dag.start()
      .then(async () => {
        const flushed = await this.ctx.sessions.flush(session)
        if (!flushed) this.ctx.logger.warn(`dsh-pipeline: run ${runId} reached a terminal state but the Session could not be flushed`)
      })
      .catch((error: unknown) => {
        this.ctx.logger.warn(`dsh-pipeline: run ${runId} stopped without a terminal record: ${renderError(error)}`)
      })
      .finally(async () => {
        this.live.delete(runId)
        // The container outlives the run only as a durable Session; its live
        // activation is released here so it holds no runtime resources.
        const activation = this.containerRuns.get(runId)
        this.containerRuns.delete(runId)
        if (activation !== undefined) {
          await activation.dispose().catch((error: unknown) => {
            this.ctx.logger.warn(`dsh-pipeline: disposing container for ${runId} failed: ${renderError(error)}`)
          })
        }
      })
    this.live.set(runId, { session, dag, completion })
    return this.runView(session, runId)
  }

  /**
   * Read one run owned by the calling agent's Session.
   * @param agent - the calling agent.
   * @param runId - run id.
   * @returns the run; status is `interrupted` when the log says running but no live run exists in this process.
   * @throws {@link PipelineError} `PIPELINE_RUN_NOT_FOUND` when this Session has no such run.
   */
  getRun(agent: Agent, runId: string): RunView {
    return this.runView(agent.session, runId)
  }

  /**
   * @param agent - the calling agent.
   * @returns every run in the Session, newest first.
   */
  listRuns(agent: Agent): RunView[] {
    const state = this.projection.stateOf(agent.session)
    return [...state.runs].reverse().map(run => withLiveness(run, this.live.has(run.runId)))
  }

  /**
   * Stop a live run, or close an interrupted one left behind by a previous process.
   * @param agent - the calling agent.
   * @param runId - run id.
   * @throws {@link PipelineError} `PIPELINE_RUN_NOT_FOUND` when this Session has no such run.
   */
  async abortRun(agent: Agent, runId: string): Promise<void> {
    const session = agent.session
    const live = this.live.get(runId)
    if (live !== undefined && live.session === session) {
      live.dag.abort()
      await live.completion
      return
    }
    const run = this.projection.stateOf(session).runs.find(item => item.runId === runId)
    if (run === undefined) throw new PipelineError(`unknown pipeline run "${runId}"`, 'PIPELINE_RUN_NOT_FOUND')
    if (run.status !== 'running') return
    for (const task of run.tasks) {
      if (task.status !== 'pending' && task.status !== 'in_progress') continue
      appendPluginRecord(session, 'plugin:dsh-pipeline/task', {
        version: 1, runId, taskId: task.id, status: 'skipped', error: 'run aborted',
      })
    }
    appendPluginRecord(session, 'plugin:dsh-pipeline/status', { version: 1, runId, status: 'aborted' })
    await this.ctx.sessions.flush(session)
    this.finishIndex(runId, 'aborted')
  }

  /**
   * The resolved plugin configuration, for the browser's effective-config view.
   * @returns the provider a task falls back to when neither the template nor the
   *   run names one, plus the concurrency and timeout bounds.
   */
  runtimeDefaults(): { defaultProvider: string; maxConcurrentTasks: number; taskTimeoutMs: number } {
    return {
      defaultProvider: this.resolved.defaultProvider,
      maxConcurrentTasks: this.resolved.maxConcurrentTasks,
      taskTimeoutMs: this.resolved.taskTimeoutMs,
    }
  }

  /**
   * Remove one run from the catalog and archive every Session that belonged to it.
   *
   * Removal is explicit and reversible in the way that matters: archiving hides the
   * Sessions from every grouping surface while keeping their records readable, which
   * is what "delete" should mean for an audit trail. The sessions are archived with
   * `stopActivity` so a still-running run does not leave work behind.
   * @param agent - the calling agent; only its own runs can be removed.
   * @param runId - the run to remove.
   * @returns how many sessions were archived.
   * @throws {@link PipelineError} `PIPELINE_RUN_NOT_FOUND` when this Session has no such run.
   */
  async deleteRun(agent: Agent, runId: string): Promise<{ archived: number }> {
    const row = this.indexRows.get(runId)
    const owned = this.projection.stateOf(agent.session).runs.some(run => run.runId === runId)
    if (row === undefined && !owned) {
      throw new PipelineError(`unknown pipeline run "${runId}"`, 'PIPELINE_RUN_NOT_FOUND')
    }
    const live = this.live.get(runId)
    if (live !== undefined) {
      live.dag.abort()
      await live.completion
    }
    const sessions = new Set<string>()
    if (row?.containerSessionId !== undefined) sessions.add(row.containerSessionId)
    for (const task of row?.tasks ?? []) {
      if (task.childSessionId !== undefined) sessions.add(task.childSessionId)
    }
    let archived = 0
    const registry = this.ctx.get('workspaceRegistry')
    for (const id of sessions) {
      try {
        await registry?.archiveSession(SessionId(id), { stopActivity: true })
        archived += 1
      } catch (error: unknown) {
        this.ctx.logger.warn(`dsh-pipeline: archiving session ${id} of ${runId} failed: ${renderError(error)}`)
      }
    }
    if (row !== undefined) {
      this.indexRows.delete(runId)
      await this.runs.table('runs').delete(runId).catch((error: unknown) => {
        this.ctx.logger.warn(`dsh-pipeline: removing catalog row ${runId} failed: ${renderError(error)}`)
      })
    }
    return { archived }
  }

  /**
   * Read one catalog row by id. The row carries the recorded graph and bounded
   * task text, so the browser detail view needs no Session access.
   * @param runId - run id.
   * @returns the row, or `undefined` when the catalog has no such run.
   */
  getIndexedRun(runId: string): RunIndexRecord | undefined {
    return this.indexRows.get(runId)
  }

  /**
   * Read one template without throwing, for the read-only browser surface.
   * @param id - template id.
   * @returns the template, or `undefined` when the id is unknown.
   */
  findTemplate(id: string): TemplateView | undefined {
    const record = this.domain.table('templates').get(id)
    return record === undefined ? undefined : templateView(record)
  }

  /**
   * Read the host-wide run catalog, newest first. Runs are visible across every
   * Session on this host; the row carries no task output, which stays in the
   * owning Session's log.
   * @param limit - maximum rows to return; clamped to the retained window.
   * @returns catalog rows, newest first.
   */
  listIndexedRuns(limit = DEFAULT_RUN_PAGE): RunIndexRecord[] {
    const wanted = Number.isFinite(limit) && limit > 0 ? Math.trunc(limit) : DEFAULT_RUN_PAGE
    return [...this.indexRows.values()]
      .sort((left, right) => right.startedAt - left.startedAt)
      .slice(0, wanted)
  }

  /**
   * Apply one change to a catalog row and persist it. The in-memory map is the
   * authority for this process, so a burst of task transitions folds in order
   * instead of each re-reading a stale persisted snapshot.
   * @param runId - run to change.
   * @param mutate - pure update from the current row to the next one.
   */
  private applyIndex(runId: string, mutate: (record: RunIndexRecord) => RunIndexRecord): void {
    const current = this.indexRows.get(runId)
    if (current === undefined) return
    this.indexRows.set(runId, mutate(current))
    this.persistIndex(runId)
  }

  /**
   * Queue a durable write of the row's current value. Reading the map here, not at
   * call time, keeps a burst of transitions from writing an older snapshot over a
   * newer one.
   *
   * Nothing is pruned: the row is how its sessions stay findable, so removing one
   * is an explicit act, never a side effect of writing a newer row.
   * @param runId - row to persist.
   */
  private persistIndex(runId: string): void {
    this.indexChain = this.indexChain.then(async () => {
      const row = this.indexRows.get(runId)
      if (row === undefined) return
      await this.runs.table('runs').put(runId, row)
    }).catch((error: unknown) => {
      this.ctx.logger.warn(`dsh-pipeline: run catalog write failed: ${renderError(error)}`)
    })
  }

  /**
   * Seed the catalog map from storage, closing rows a previous process left
   * `running`. The catalog carries no output, so the row is terminal here while
   * its Session log keeps the detail.
   */
  private loadIndex(): void {
    for (const [, record] of this.runs.table('runs').entries()) {
      const repaired = repairLoadedRun(record, Date.now())
      this.indexRows.set(repaired.runId, repaired)
      if (repaired !== record) this.persistIndex(repaired.runId)
    }
  }

  /**
   * Fold one task transition into the catalog row.
   * @param runId - owning run.
   * @param transition - the task state that just changed.
   */
  private updateIndexTask(runId: string, transition: TaskTransition): void {
    // The transition carries no clock of its own; the catalog derives each task's
    // span from when its records arrived.
    this.applyIndex(runId, record => foldTaskChange(record, { ...transition, at: Date.now() }))
  }

  /**
   * Mark the catalog row terminal.
   * @param runId - owning run.
   * @param status - the terminal run status.
   */
  private finishIndex(runId: string, status: Exclude<RunStatus, 'running'>): void {
    this.applyIndex(runId, record => ({ ...record, status, endedAt: record.endedAt ?? Date.now() }))
  }

  private runView(session: Session, runId: string): RunView {
    const run = this.projection.stateOf(session).runs.find(item => item.runId === runId)
    if (run === undefined) throw new PipelineError(`unknown pipeline run "${runId}"`, 'PIPELINE_RUN_NOT_FOUND')
    return withLiveness(run, this.live.has(runId))
  }

  /**
   * Start the Session that parents every task of a multi-task run.
   *
   * The container has to be a real Agent, because a child's `parentSession` comes
   * from its parent Agent's header — there is no way to mint a parent-only Session
   * that other children can hang off. So it runs one deliberately trivial turn and
   * is then left in place as the run's anchor. Its own turn is disposable; what
   * matters is that every task of the run descends from it, which is what makes the
   * run appear as one family in the session tree.
   * @param root - the run owner's root agent.
   * @param runId - the run whose tasks will descend from this container.
   * @param templateName - template name, for the container's durable label.
   * @param templateVersion - template version, for the container's durable label.
   * @param request - the start request, whose provider override the container follows.
   * @param runtimes - resolved per-task configuration, used to pick the container's provider.
   * @returns the container's session id and live agent.
   */
  private async startContainer(
    root: Agent,
    runId: string,
    templateName: string,
    templateVersion: number,
    request: StartRunRequest,
    runtimes: ReadonlyMap<string, TaskRuntimeConfig>,
  ): Promise<{ sessionId: string; agent: Agent } | undefined> {
    // The container is plumbing, not a model turn worth paying for with the
    // task's routing: it runs on the run's cheapest resolved provider.
    const provider = findFirst(runtimes.values())?.provider ?? this.resolved.defaultProvider
    if (this.ctx.subagents.getProvider(provider) === undefined) return undefined
    try {
      const activation = await this.ctx.subagents.startActivation({
        provider,
        label: `pipeline ${runId} · ${templateName} v${String(templateVersion)}`,
        delivery: 'caller',
        parent: root,
        prompt: [{
          type: 'text',
          text: 'Acknowledge with the single word "ready". Do not call tools and do not explain.',
        }],
        signal: AbortSignal.timeout(this.resolved.taskTimeoutMs),
        ...request.agent === undefined ? {} : {},
      })
      // The child stays alive for the run's lifetime: disposing it would take the
      // parent Session away from tasks that may still start.
      const childAgent = this.ctx.agents.get(activation.childId)
      if (childAgent === undefined) {
        await activation.dispose().catch(() => undefined)
        return undefined
      }
      // Keep the container resident for the whole run. The activation manager only
      // settles a child whose inbox is empty, and `inject` queues context WITHOUT
      // waking the driver — so one parked context item holds the container open at
      // no model cost. Without this the container is disposed the moment its first
      // turn ends, and every later task fails with "requires the exact live parent
      // agent" because its parent is gone.
      childAgent.inject(createUserMessage({
        content: [{ type: 'text', text: `pipeline ${runId} container: hold until the run settles.` }],
        source: { kind: 'user' },
      }))
      void activation.result.catch(() => undefined)
      this.containerRuns.set(runId, activation)
      return { sessionId: activation.childId, agent: childAgent }
    } catch (error: unknown) {
      this.ctx.logger.warn(`dsh-pipeline: container for ${runId} could not start: ${renderError(error)}`)
      return undefined
    }
  }

  /**
   * Reject a task whose provider cannot honour its resolved configuration, before
   * any child starts.
   * @param runtime - the resolved configuration.
   * @param taskId - task id, for the error message.
   * @throws {@link PipelineError} `PIPELINE_PROVIDER_UNAVAILABLE` or
   *   `PIPELINE_CAPABILITY_UNAVAILABLE`.
   */
  private assertProviderSupports(runtime: TaskRuntimeConfig, taskId: string): void {
    const provider = this.ctx.subagents.getProvider(runtime.provider)
    if (provider === undefined) {
      throw new PipelineError(
        `no subagent provider "${runtime.provider}" is registered for task "${taskId}"`,
        'PIPELINE_PROVIDER_UNAVAILABLE',
      )
    }
    const overrides = runtime.model !== undefined || runtime.reasoningEffort !== undefined || runtime.maxTokens !== undefined
    if (overrides && !provider.capabilities.agentOptions) {
      throw new PipelineError(
        `subagent provider "${runtime.provider}" cannot override provider options for task "${taskId}"`,
        'PIPELINE_CAPABILITY_UNAVAILABLE',
      )
    }
    if (runtime.agentPreset !== undefined && !provider.capabilities.agentPreset) {
      throw new PipelineError(
        `subagent provider "${runtime.provider}" cannot select an agent preset for task "${taskId}"`,
        'PIPELINE_CAPABILITY_UNAVAILABLE',
      )
    }
  }

  private async executeTask(
    runId: string,
    runtime: TaskRuntimeConfig | undefined,
    root: Agent,
    task: TaskDefinition,
    prompt: string,
    signal: AbortSignal,
    started: (childSessionId: string, provider: string) => void,
  ): Promise<TaskOutcome> {
    // AbortSignal.any covers both the run's cancellation and the per-task deadline.
    const taskSignal = AbortSignal.any([signal, AbortSignal.timeout(this.resolved.taskTimeoutMs)])
    // `runtime` is always present for a task of this run; the fallback keeps the
    // executor total for a caller that builds one by hand.
    const resolved: TaskRuntimeConfig = runtime ?? {
      provider: task.agent ?? this.resolved.defaultProvider,
      ...task.model === undefined ? {} : { model: task.model },
    }
    const provider = resolved.provider
    const agentOptions = agentOptionsOf(resolved)
    const activation = await this.ctx.subagents.startActivation({
      provider,
      label: `pipeline ${runId} ${task.id}`,
      delivery: 'caller',
      parent: root,
      prompt: [{ type: 'text', text: prompt }],
      signal: taskSignal,
      ...resolved.agentPreset === undefined ? {} : { agentPreset: resolved.agentPreset },
      ...agentOptions === undefined ? {} : { agentOptions },
    })
    started(activation.childId, provider)
    // A local provider reports only `stopReason: 'error'`; the model call's own
    // message lives in the child's `turn/end`. Watch for it here rather than
    // reading the child's log, which the Session API deprecates for new callers
    // and which a disposed child would no longer serve.
    let failure: string | undefined
    const stopWatching = this.ctx.on('session/event', (session, event) => {
      if (session.id !== activation.childId || event.type !== 'turn/end') return
      const reason = event.data.reason
      if (reason.kind !== 'error') return
      const message = reason.error.message.trim()
      if (message !== '') failure = message
    })
    try {
      const result = await Promise.race([activation.result, rejectionOnAbort(taskSignal)])
      if (result.stopReason !== 'completed') {
        return {
          error: result.diagnostic ?? failure ?? `child stopped with ${result.stopReason}`,
        }
      }
      return { output: result.output.filter(block => block.type === 'text').map(block => block.text).join('') }
    } catch (error: unknown) {
      failure ??= renderError(error)
      return { error: renderError(error) }
    } finally {
      stopWatching()
      await activation.dispose().catch((error: unknown) => {
        this.ctx.logger.warn(`dsh-pipeline: disposing task "${task.id}" failed: ${renderError(error)}`)
      })
    }
  }

  /** Contain a record failure: the run continues, but its projection will lag. */
  private record(write: () => void): void {
    try {
      write()
    } catch (error: unknown) {
      this.ctx.logger.warn(`dsh-pipeline: Session record could not be appended: ${renderError(error)}`)
    }
  }

  private serialize<T>(job: () => Promise<T>): Promise<T> {
    const next = this.createChain.then(job, job)
    this.createChain = next.catch(() => undefined)
    return next
  }
}

/** Project a stored template row onto the public view. */
function templateView(record: TemplateRecord): TemplateView {
  return {
    id: record.id,
    name: record.name,
    ...record.description === undefined ? {} : { description: record.description },
    currentVersion: record.currentVersion,
    versions: record.versions.map(version => ({
      version: version.version,
      tasks: version.tasks,
      ...version.defaults === undefined ? {} : { defaults: version.defaults },
    })),
  }
}

/**
 * The first line of a task instruction, shortened to the title limit in code units
 * so a surrogate pair is never split.
 * @param instruction - the task's `do` text.
 * @returns the display title, empty when the instruction has no printable content.
 */
function taskTitle(instruction: string): string {
  const firstLine = instruction.trim().split('\n', 1)[0]?.trim() ?? ''
  const candidate = firstLine === '' ? instruction.trim().replaceAll('\n', ' ') : firstLine
  let title = ''
  for (const character of candidate) {
    if (title.length + character.length > 120) break
    title += character
  }
  return title
}

/** A recorded `running` run with no live scheduler in this process did not survive the restart. */
function withLiveness(run: ProjectedRun, live: boolean): RunView {
  return run.status === 'running' && !live ? { ...run, status: 'interrupted' } : run
}

/** Reject when the signal aborts, carrying its reason. */
function rejectionOnAbort(signal: AbortSignal): Promise<never> {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
}

/**
 * Read the first value of an iterable, for callers that only need one.
 * @param values - any iterable.
 * @returns the first value, or `undefined` when it is empty.
 */
function findFirst<T>(values: Iterable<T>): T | undefined {
  for (const value of values) return value
  return undefined
}

/**
 * @param error - any thrown value.
 * @returns a message safe to log or show.
 */
function renderError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export default PipelineService
