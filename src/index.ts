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
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { PipelineError } from './errors.ts'
import { parseVerdict, renderCheckPrompt, validateVerdict } from './check.ts'
import type { CheckHistoryEntry, CheckResult } from './check.ts'
import { agentOptionsOf, resolveTaskConfig, toTaskRuntimeConfig } from './config.ts'
import { expandVersion, rehydrateExpansion } from './expand.ts'
import type { ResolvedTaskConfig, TaskRuntimeConfig } from './config.ts'
import { ABORTED, EMPTY_OUTPUT, RUNTIME_UNAVAILABLE, classifyFailure, cascadeFailure, loopFailure } from './failure.ts'
import { askGateDecision } from './gate.ts'
import type { UserQuestions } from './confirm.ts'
import { registerRoutes } from './http.ts'
import { createProjection } from './projection.ts'
import type { PipelineState, ProjectedRun } from './projection.ts'
import { planResume } from './resume.ts'
import { backoffFor, resolveRetry, shouldRetry } from './retry.ts'
import type { ResolvedRetry, RetryCeiling } from './retry.ts'
import { DagRun } from './run.ts'
import type { GateDecision, OpenGate, TaskAdoption, TaskOutcome, TaskSeed, TaskTransition } from './run.ts'
import { DEFAULT_RUN_PAGE, foldCheckResult, foldTaskChange, repairLoadedRun, runsDomain } from './run-index.ts'
import type { IndexedVerdict, RunIndexRecord } from './run-index.ts'
import type { ExpansionSnapshot, TaskRetryRecord } from './records.ts'
import { buildTemplateRecord, issueMessages, latestVersionAt, matchesFilter, taskDefinitionSchema, templateDefaultsSchema, templatesDomain, validateTemplate } from './templates.ts'
import type { TemplateRecord } from './templates.ts'
import { checkWarning, gateWarning, outputWarning, parallelWarning, renderDraftMarkdown } from './preview.ts'
import type { DraftTarget, StagedPreview, TemplateDraft, TemplateInspection } from './preview.ts'
import type {
  CreateTemplateInput,
  GateDecisionRequest,
  ModelCheckSpec,
  ScriptCheckSpec,
  ResumeRunRequest,
  RunStatus,
  RunView,
  StartRunRequest,
  TaskDefaultsView,
  TaskDefinition,
  TemplateFilter,
  TemplateView,
} from './types.ts'

export { PipelineError } from './errors.ts'
export type { PipelineErrorCode } from './errors.ts'
export { DagRun } from './run.ts'
export type { DagRunOptions, GateDecision, GateHandler, OpenGate, TaskAdoption, TaskOutcome, TaskTransition } from './run.ts'
export { FAILURE_KINDS, classifyFailure } from './failure.ts'
export type { FailureEnvelope, FailureKind, FailureSeverity } from './failure.ts'
export { RETRY_DEFAULTS, resolveRetry, shouldRetry, backoffFor } from './retry.ts'
export type { RetryPolicy, RetryCeiling, ResolvedRetry } from './retry.ts'
export { planResume, sameParams } from './resume.ts'
export type { ResumeDecision, ResumePlan, ResumeRefusal } from './resume.ts'
export { renderTaskPrompt } from './prompt.ts'
export { askGateDecision, GATE_APPROVE_LABEL } from './gate.ts'
export type { GateAskRequest } from './gate.ts'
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
  /** Per-attempt wall-clock limit in milliseconds. */
  taskTimeoutMs: number
  /**
   * Hard cap on a template's retry policy. A template may ask for fewer, never
   * more, so a durable template cannot outspend the operator who owns this host.
   */
  maxTaskAttempts: number
  /** Hard cap on any single backoff, in milliseconds. */
  maxRetryBackoffMs: number
  /** Maximum reference nesting below the run's own template; 0 forbids references. */
  maxNestedDepth: number
  /** Maximum tasks an expansion may produce. */
  maxExpandedTasks: number
  /**
   * Whether a durable template may run a command as a script check. Off by
   * default: a template that can run arbitrary commands is a wider permission
   * surface than one that can only start child Sessions.
   */
  allowScriptChecks: boolean
  /** Hard cap on any check node's automatic returns, in any template. */
  maxCheckReturns: number
  /** How many checks one node may run at once. */
  maxParallelChecks: number
  /** Hard cap on a script check's own timeout, in milliseconds. */
  maxCheckTimeoutMs: number
}

/** The catalog as expansion reads it: archived rows included, versions immutable. */
const templateLookup = (templates: { get(id: string): TemplateRecord | undefined }) =>
  (id: string): TemplateRecord | undefined => templates.get(id)

const TASK_LIST_LIMIT = 64
const createInputSchema = zod.object({
  templateId: zod.string().min(1).max(80).optional(),
  name: zod.string().trim().min(1).max(120),
  description: zod.string().max(320).optional(),
  tasks: zod.array(taskDefinitionSchema).min(1).max(TASK_LIST_LIMIT),
  defaults: templateDefaultsSchema.optional(),
})

/** Everything {@link PipelineService.launch} needs, once the version is chosen. */
interface LaunchPlan {
  /** The stored template the run belongs to. */
  record: TemplateRecord
  /** The exact version the run pins. */
  version: TemplateRecord['versions'][number]
  /** Run parameters, as recorded and as handed to every task. */
  params?: JsonValue | undefined
  /** Run-level provider override for tasks without their own `agent`. */
  provider?: string | undefined
  /** The terminal run this one continues, when it is a resume. */
  resumedFrom?: string | undefined
  /** Outputs a resumed run adopts instead of executing, keyed by task id. */
  adopt?: ReadonlyMap<string, TaskAdoption> | undefined
  /**
   * States the new scheduler starts from, for a resume that must carry a check
   * node's spent return budget. Adopted tasks do not need one.
   */
  seed?: ReadonlyMap<string, TaskSeed> | undefined
  /**
   * Present when this is a re-entry rather than a new run: the run already has
   * its records and its catalog row, so nothing is written and the graph is
   * driven from the state the Session log recorded.
   */
  reenter?: { runId: string; initial: ReadonlyMap<string, TaskSeed> } | undefined
  /**
   * The exact flat graph a resumed or re-entered run executed. Present only when
   * the run's template referenced another one; a fresh run expands from the
   * catalog instead.
   */
  expansion?: ExpansionSnapshot | undefined
}

/** The pipeline service. */
export class PipelineService extends Service {
  static inject = ['agents', 'sessionProjections', 'sessions', 'subagents', 'storageDomain']

  /** Loader schema; defaults match the constructor's fallbacks. */
  static Config: z<Config> = z.object({
    defaultProvider: z.string().default('spawn'),
    maxConcurrentTasks: z.number().default(4),
    taskTimeoutMs: z.number().default(7_200_000),
    maxTaskAttempts: z.number().default(5),
    maxRetryBackoffMs: z.number().default(30_000),
    maxNestedDepth: z.number().default(3),
    maxExpandedTasks: z.number().default(128),
    allowScriptChecks: z.boolean().default(false),
    maxCheckReturns: z.number().default(3),
    maxParallelChecks: z.number().default(4),
    maxCheckTimeoutMs: z.number().default(600_000),
  })

  private readonly resolved: Config
  /** The operator's ceiling on every template's retry policy. */
  private readonly retryCeiling: RetryCeiling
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
  /**
   * Re-entries in flight, keyed by run id.
   *
   * Rebuilding a parked run is not idempotent under concurrency: two decisions
   * arriving together would each see no live run and each build a scheduler, and
   * the second would overwrite the first one's registration.
   */
  private readonly reentering = new Map<string, Promise<{ session: Session; dag: DagRun; completion: Promise<void> } | undefined>>()
  /** Serializes catalog writes so the newest-400 prune cannot interleave. */
  private indexChain: Promise<unknown> = Promise.resolve()
  /**
   * The draft each Session's blocking confirmation is showing, keyed by Session.
   * A create that blocks on approval holds at most one, so this is a handoff
   * between the tool and the browser, never durable state.
   */
  private readonly staged = new Map<string, StagedPreview>()

  /**
   * @param ctx - owning plugin context.
   * @param config - validated plugin config.
   * @throws when a numeric bound is not a positive safe integer.
   */
  constructor(ctx: Context, config: Partial<Config> = {}) {
    super(ctx, 'pipelines')
    const maxConcurrentTasks = config.maxConcurrentTasks ?? 4
    const taskTimeoutMs = config.taskTimeoutMs ?? 7_200_000
    const maxTaskAttempts = config.maxTaskAttempts ?? 5
    const maxRetryBackoffMs = config.maxRetryBackoffMs ?? 30_000
    const maxNestedDepth = config.maxNestedDepth ?? 3
    const maxExpandedTasks = config.maxExpandedTasks ?? 128
    const maxCheckReturns = config.maxCheckReturns ?? 3
    const maxParallelChecks = config.maxParallelChecks ?? 4
    const maxCheckTimeoutMs = config.maxCheckTimeoutMs ?? 600_000
    if (!Number.isSafeInteger(maxConcurrentTasks) || maxConcurrentTasks < 1) {
      throw new Error(`dsh-pipeline: maxConcurrentTasks must be a positive integer, got ${String(maxConcurrentTasks)}`)
    }
    if (!Number.isFinite(taskTimeoutMs) || taskTimeoutMs <= 0) {
      throw new Error(`dsh-pipeline: taskTimeoutMs must be a positive number, got ${String(taskTimeoutMs)}`)
    }
    if (!Number.isSafeInteger(maxTaskAttempts) || maxTaskAttempts < 1) {
      throw new Error(`dsh-pipeline: maxTaskAttempts must be a positive integer, got ${String(maxTaskAttempts)}`)
    }
    if (!Number.isFinite(maxRetryBackoffMs) || maxRetryBackoffMs < 0) {
      throw new Error(`dsh-pipeline: maxRetryBackoffMs must be a non-negative number, got ${String(maxRetryBackoffMs)}`)
    }
    if (!Number.isSafeInteger(maxNestedDepth) || maxNestedDepth < 0 || maxNestedDepth > 8) {
      throw new Error(`dsh-pipeline: maxNestedDepth must be an integer between 0 and 8, got ${String(maxNestedDepth)}`)
    }
    if (!Number.isSafeInteger(maxExpandedTasks) || maxExpandedTasks < 1) {
      throw new Error(`dsh-pipeline: maxExpandedTasks must be a positive integer, got ${String(maxExpandedTasks)}`)
    }
    if (!Number.isSafeInteger(maxCheckReturns) || maxCheckReturns < 0 || maxCheckReturns > 5) {
      throw new Error(`dsh-pipeline: maxCheckReturns must be an integer between 0 and 5, got ${String(maxCheckReturns)}`)
    }
    if (!Number.isSafeInteger(maxParallelChecks) || maxParallelChecks < 1 || maxParallelChecks > 8) {
      throw new Error(`dsh-pipeline: maxParallelChecks must be an integer between 1 and 8, got ${String(maxParallelChecks)}`)
    }
    if (!Number.isFinite(maxCheckTimeoutMs) || maxCheckTimeoutMs <= 0) {
      throw new Error(`dsh-pipeline: maxCheckTimeoutMs must be a positive number, got ${String(maxCheckTimeoutMs)}`)
    }
    this.resolved = {
      defaultProvider: config.defaultProvider ?? 'spawn',
      maxConcurrentTasks,
      taskTimeoutMs,
      maxTaskAttempts,
      maxRetryBackoffMs,
      maxNestedDepth,
      maxExpandedTasks,
      allowScriptChecks: config.allowScriptChecks ?? false,
      maxCheckReturns,
      maxParallelChecks,
      maxCheckTimeoutMs,
    }
    this.retryCeiling = { maxAttempts: maxTaskAttempts, maxBackoffMs: maxRetryBackoffMs }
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
   * Check a proposed template without writing it.
   *
   * This is the conversational authoring loop's workhorse: it answers every
   * problem at once, resolves each task's runtime against the live provider
   * registry, and renders the summary the confirmation card shows. Nothing here
   * touches storage, so a draft can be revised as many times as the conversation
   * needs without leaving a catalog entry behind.
   * @param input - the proposed template identity and task graph.
   * @returns the violations, warnings, normalized draft, and rendered summary.
   */
  inspectTemplate(input: CreateTemplateInput): TemplateInspection {
    const shape = createInputSchema.safeParse(input)
    // A shape failure leaves nothing trustworthy to check the graph against.
    if (!shape.success) return { violations: issueMessages('template', shape.error.issues), warnings: [], markdown: '' }
    const parsed = shape.data
    const table = this.domain.table('templates')
    const existing = parsed.templateId === undefined ? undefined : table.get(parsed.templateId)
    const target = targetOf(parsed.templateId, existing)
    const draft: TemplateDraft = {
      name: parsed.name,
      ...parsed.description === undefined ? {} : { description: parsed.description },
      tasks: parsed.tasks,
      ...parsed.defaults === undefined ? {} : { defaults: parsed.defaults },
      ...parsed.templateId === undefined ? {} : { templateId: parsed.templateId },
    }
    const violations = validateTemplate(parsed.tasks)
    if (parsed.templateId !== undefined && existing === undefined) {
      violations.push(`template_id: unknown pipeline template "${parsed.templateId}"; omit template_id to create a new one, or pass an id from action "list"`)
    }
    if (existing?.archived === true) {
      violations.push(`template_id: "${existing.id}" is archived; unarchive it before appending a version`)
    }
    // A reference is checked against the live catalog here: unknown/archived
    // targets, missing versions, cycles, depth, and the expanded size.
    violations.push(...this.inspectExpansion(parsed.tasks, parsed.defaults, parsed.templateId, existing, parsed.name, target.version))
    // Provider capability is checked here, not only when a run starts: a template
    // the host cannot honour should never reach the catalog in the first place.
    for (const task of parsed.tasks) violations.push(...this.inspectTaskConfig(task, parsed.defaults))
    if (violations.length > 0) return { violations, warnings: [], target, markdown: renderDraftMarkdown(draft, target) }
    const warnings = [parallelWarning(parsed.tasks), outputWarning(parsed.tasks), gateWarning(parsed.tasks), checkWarning(parsed.tasks)]
      .filter((warning): warning is string => warning !== undefined)
    return { violations, warnings, draft, target, markdown: renderDraftMarkdown(draft, target, warnings) }
  }

  /**
   * Expand a proposed version as a probe, so authoring refuses a composition the
   * catalog cannot execute: unknown or archived targets, missing versions,
   * reference cycles, nesting deeper than the host allows, or a graph larger
   * than the expansion budget.
   *
   * The probe carries the version being proposed, so appending a version that
   * would close a cycle against the stored catalog is caught before the write.
   * @param tasks - the proposed task graph.
   * @param defaults - the proposed version defaults.
   * @param templateId - the template being appended to; absent for a new one.
   * @param existing - the stored template, absent for a new one.
   * @param name - the template name, for the probe.
   * @param versionNumber - the version the draft would become.
   * @returns path-qualified violations; empty when the composition is sound.
   */
  private inspectExpansion(
    tasks: readonly TaskDefinition[],
    defaults: TaskDefaultsView | undefined,
    templateId: string | undefined,
    existing: TemplateRecord | undefined,
    name: string,
    versionNumber: number,
  ): string[] {
    if (!tasks.some(task => task.subPipeline !== undefined)) return []
    const version = {
      version: versionNumber,
      tasks: [...tasks],
      createdAt: Date.now(),
      ...defaults === undefined ? {} : { defaults },
    }
    const probe: TemplateRecord = {
      // A new template has no id yet, so the probe's id can never be referenced;
      // an append uses the real id, which is what makes a cycle visible.
      id: templateId ?? `probe-${randomUUID()}`,
      name,
      versions: [...existing?.versions ?? [], version],
      currentVersion: versionNumber,
    }
    const result = expandVersion(probe, version, templateLookup(this.domain.table('templates')), this.expansionLimits)
    return result.ok ? [] : result.violations
  }

  /**
   * The host's expansion bounds, read fresh from config.
   */
  private get expansionLimits(): { maxDepth: number; maxTasks: number } {
    return { maxDepth: this.resolved.maxNestedDepth, maxTasks: this.resolved.maxExpandedTasks }
  }

  /**
   * Resolve one task's runtime and report what the host cannot honour.
   * @param task - the authored task.
   * @param defaults - the version's defaults, if any.
   * @returns path-qualified capability violations; empty when the task is runnable.
   */
  private inspectTaskConfig(task: TaskDefinition, defaults: TaskDefaultsView | undefined): string[] {
    // A reference starts no child Session; its targets' providers are checked by
    // the run's expansion preflight instead.
    if (task.subPipeline !== undefined) return []
    if (task.checks !== undefined) {
      const problems: string[] = []
      const script = this.scriptCheckProblem(task)
      if (script !== undefined) problems.push(`task "${task.id}": ${script}`)
      task.checks.forEach((check, index) => {
        if (check.kind !== 'model') return
        const resolved = toTaskRuntimeConfig(resolveTaskConfig(checkAsTask(task.id, index, check), {
          defaultProvider: this.resolved.defaultProvider,
          ...defaults === undefined ? {} : { defaults },
        }))
        problems.push(...this.providerProblems(resolved).map(problem => `task "${task.id}" check #${String(index)}: ${problem}`))
      })
      return problems
    }
    const resolved = toTaskRuntimeConfig(resolveTaskConfig(task, {
      defaultProvider: this.resolved.defaultProvider,
      ...defaults === undefined ? {} : { defaults },
    }))
    return this.providerProblems(resolved).map(problem => `task "${task.id}": ${problem}`)
  }

  /**
   * Report why this host cannot run a task's script checks, if it cannot.
   *
   * Checked at authoring and again at run start: a profile can drop the shell
   * service or turn the feature off between the two.
   * @param task - the task, possibly a check node.
   * @returns a message, or undefined when every script check could run.
   */
  private scriptCheckProblem(task: TaskDefinition): string | undefined {
    if (task.checks?.some(check => check.kind === 'script') !== true) return undefined
    if (!this.resolved.allowScriptChecks) {
      return 'script checks are disabled by this host (allowScriptChecks); use a model check, or ask the operator to enable them'
    }
    if (this.ctx.get('shell') === undefined) {
      return 'this host has no shell executor, so a script check cannot run'
    }
    return undefined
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
        const violations = issueMessages('template', parsed.error.issues)
        throw new PipelineError(violations.join('; '), 'PIPELINE_TEMPLATE_INVALID', { cause: parsed.error, violations })
      }
      const violations = validateTemplate(parsed.data.tasks)
      if (violations.length > 0) {
        throw new PipelineError(violations.join('; '), 'PIPELINE_TEMPLATE_INVALID', { violations })
      }
      const table = this.domain.table('templates')
      const existing = parsed.data.templateId === undefined ? undefined : table.get(parsed.data.templateId)
      if (parsed.data.templateId !== undefined && existing === undefined) {
        throw new PipelineError(`unknown pipeline template "${parsed.data.templateId}"`, 'PIPELINE_TEMPLATE_NOT_FOUND')
      }
      // An archived template is out of the working set entirely: appending a
      // version would create one no run could start. Unarchive first.
      if (existing?.archived === true) {
        throw new PipelineError(
          `pipeline template "${existing.id}" is archived; unarchive it with pipeline_template action "unarchive" before appending a version`,
          'PIPELINE_TEMPLATE_ARCHIVED',
        )
      }
      // A reference is checked before anything is written: a template that names
      // a missing, archived, cyclic, or too-deep composition is rejected here.
      const reference = this.inspectExpansion(
        parsed.data.tasks,
        parsed.data.defaults,
        parsed.data.templateId,
        existing,
        parsed.data.name,
        existing === undefined ? 1 : existing.currentVersion + 1,
      )
      if (reference.length > 0) {
        throw new PipelineError(reference.join('; '), 'PIPELINE_TEMPLATE_INVALID', { violations: reference })
      }
      // Refuse a template no run could start. The same check runs at run start,
      // but a catalog entry that can never execute is worse than a rejected create.
      const capability = parsed.data.tasks.flatMap(task => this.inspectTaskConfig(task, parsed.data.defaults))
      if (capability.length > 0) {
        throw new PipelineError(capability.join('; '), 'PIPELINE_PROVIDER_UNAVAILABLE', { violations: capability })
      }
      const record = buildTemplateRecord(
        existing,
        parsed.data,
        `tpl-${randomUUID().replaceAll('-', '').slice(0, 12)}`,
        Date.now(),
      )
      await table.put(record.id, record)
      return templateView(record)
    })
  }

  /**
   * @param filter - which templates to return; omitted lists the whole catalog.
   * @returns the matching templates, newest change first.
   */
  listTemplates(filter: TemplateFilter = {}): TemplateView[] {
    const views: (TemplateView & { updatedAt: number })[] = []
    for (const [, record] of this.domain.table('templates').entries()) {
      if (!matchesFilter(record, filter)) continue
      views.push({ ...templateView(record), updatedAt: record.updatedAt ?? latestVersionAt(record) })
    }
    // Recency is the useful default order: a template just edited or appended is
    // the one the user is thinking about.
    views.sort((left, right) => right.updatedAt - left.updatedAt)
    return views.map(({ updatedAt: _updatedAt, ...view }) => view)
  }

  /**
   * Retire a template from the catalog without destroying it.
   *
   * Archiving replaces deletion: a recorded run names its template, so a removed
   * row would leave that reference dangling. An archived template keeps every
   * version and its history, refuses new runs, and can be unarchived.
   * @param id - the template to archive.
   * @returns the archived template with `archived: true`.
   * @throws {@link PipelineError} `PIPELINE_TEMPLATE_NOT_FOUND` when the id is unknown.
   */
  async archiveTemplate(id: string): Promise<TemplateView> {
    return this.setArchived(id, true)
  }

  /**
   * Return an archived template to the working set.
   * @param id - the template to restore.
   * @returns the restored template with `archived: false`.
   * @throws {@link PipelineError} `PIPELINE_TEMPLATE_NOT_FOUND` when the id is unknown.
   */
  async unarchiveTemplate(id: string): Promise<TemplateView> {
    return this.setArchived(id, false)
  }

  /**
   * Rename a template or change its description.
   *
   * Metadata only: the task graph is immutable per version, so changing it is
   * always an append. Editing the name in place keeps the id and every run's
   * reference intact, which a delete-and-recreate would not.
   * @param id - the template to edit.
   * @param patch - the fields to change; `undefined` leaves a field as it is.
   * @returns the updated template.
   * @throws {@link PipelineError} `PIPELINE_TEMPLATE_NOT_FOUND` when the id is unknown.
   */
  async updateTemplate(id: string, patch: { name?: string | undefined; description?: string | undefined }): Promise<TemplateView> {
    return this.serialize(async () => {
      const table = this.domain.table('templates')
      const existing = table.get(id)
      if (existing === undefined) throw new PipelineError(`unknown pipeline template "${id}"`, 'PIPELINE_TEMPLATE_NOT_FOUND')
      if (patch.name === undefined && patch.description === undefined) return templateView(existing)
      const name = patch.name === undefined ? existing.name : patch.name.trim()
      if (name === '') throw new PipelineError('a template name cannot be blank', 'PIPELINE_TEMPLATE_INVALID', { violations: ['name: a template name cannot be blank'] })
      const record: TemplateRecord = {
        ...existing,
        name,
        ...patch.description === undefined
          ? existing.description === undefined ? {} : { description: existing.description }
          : { description: patch.description },
        updatedAt: Date.now(),
      }
      await table.put(id, record)
      return templateView(record)
    })
  }

  /**
   * Write the lifecycle flag and stamp the change.
   * @param id - the template to change.
   * @param archived - the value to store.
   * @returns the updated template.
   * @throws {@link PipelineError} `PIPELINE_TEMPLATE_NOT_FOUND` when the id is unknown.
   */
  private setArchived(id: string, archived: boolean): Promise<TemplateView> {
    return this.serialize(async () => {
      const table = this.domain.table('templates')
      const existing = table.get(id)
      if (existing === undefined) throw new PipelineError(`unknown pipeline template "${id}"`, 'PIPELINE_TEMPLATE_NOT_FOUND')
      const record: TemplateRecord = { ...existing, archived, updatedAt: Date.now() }
      await table.put(id, record)
      return templateView(record)
    })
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
    const record = this.requireRunnableTemplate(request.templateId)
    const versionNumber = request.templateVersion ?? record.currentVersion
    const version = record.versions.find(item => item.version === versionNumber)
    if (version === undefined) {
      throw new PipelineError(`template "${record.id}" has no version ${versionNumber}`, 'PIPELINE_TEMPLATE_NOT_FOUND')
    }
    return this.launch(agent, {
      record,
      version,
      ...request.params === undefined ? {} : { params: request.params },
      ...request.agent === undefined ? {} : { provider: request.agent },
    })
  }

  /**
   * Continue a terminal run as a new one, adopting every finished task's output.
   *
   * The predecessor is never reopened: its terminal record is final, so a resume
   * starts a new run pinned to the same version and parameters and dispatches only
   * the tasks that did not finish ([ADR 0005](../../docs/adr/0005-resume-is-a-new-run-over-finished-tasks.md)).
   * Its adopted outputs are read from the owning Session's projection, which is the
   * untruncated record — the host catalog's clamped copy is for display only.
   * @param agent - the calling agent; the predecessor must belong to its Session.
   * @param request - which run to continue, and the parameters it must have used.
   * @returns the new run view, status `running`, with `resumedFrom` set.
   * @throws {@link PipelineError} when the run cannot be resumed.
   */
  async resumeRun(agent: Agent, request: ResumeRunRequest): Promise<RunView> {
    const session = agent.session
    const read = (): ProjectedRun | undefined =>
      this.projection.stateOf(session).runs.find(run => run.runId === request.runId)
    const initial = read()
    if (initial === undefined) {
      throw new PipelineError(`unknown pipeline run "${request.runId}"`, 'PIPELINE_RUN_NOT_FOUND')
    }
    if (this.live.has(request.runId)) {
      throw new PipelineError(
        `run ${request.runId} is still running; wait for it to settle, or abort it, before resuming`,
        'PIPELINE_RUN_CONFLICT',
      )
    }
    if (initial.status === 'running') {
      // Recorded running but no scheduler holds it: the process that owned it is
      // gone. Close it the way abort would, so the resume has a terminal source.
      await this.abortRun(agent, request.runId)
    }
    // Re-read after any abort: planning against the stale snapshot would see the
    // `in_progress` tasks the abort just closed and refuse to resume a run that
    // is now resumable.
    const predecessor = read() ?? initial
    const record = this.requireRunnableTemplate(predecessor.templateId)
    const version = record.versions.find(item => item.version === predecessor.templateVersion)
    if (version === undefined) {
      throw new PipelineError(
        `template "${record.id}" no longer has version ${String(predecessor.templateVersion)}`,
        'PIPELINE_TEMPLATE_NOT_FOUND',
      )
    }
    // A run that expanded its template resumes against that recorded graph, not
    // against what today's catalog would expand to: the expansion is the run's
    // actual input, and the adopted outputs belong to it.
    let graphTasks: readonly TaskDefinition[] = version.tasks
    if (predecessor.expansion !== undefined) {
      const rehydrated = rehydrateExpansion(predecessor.expansion, templateLookup(this.domain.table('templates')))
      if (!rehydrated.ok) {
        throw new PipelineError(
          `run ${request.runId} cannot be resumed: ${rehydrated.violations[0] ?? 'its expanded graph is no longer rebuildable'}`,
          'PIPELINE_RUN_NOT_RESUMABLE',
          { violations: rehydrated.violations },
        )
      }
      graphTasks = rehydrated.tasks.map(task => task.definition)
    }
    const decision = planResume(
      {
        runId: predecessor.runId,
        templateId: predecessor.templateId,
        templateVersion: predecessor.templateVersion,
        ...predecessor.params === undefined ? {} : { params: predecessor.params },
        tasks: predecessor.tasks.map(task => ({
          id: task.id,
          status: task.status,
          ...task.output === undefined ? {} : { output: task.output },
          ...task.returns === undefined ? {} : { returns: task.returns },
        })),
      },
      graphTasks,
      request.params === undefined ? predecessor.params : request.params,
      predecessor.templateVersion,
    )
    if (!decision.ok) {
      throw new PipelineError(
        `run ${request.runId} cannot be resumed: ${decision.message}`,
        'PIPELINE_RUN_NOT_RESUMABLE',
        { violations: [decision.message] },
      )
    }
    const adopt = new Map<string, TaskAdoption>()
    const seed = new Map<string, TaskSeed>()
    for (const task of decision.plan.tasks) {
      // A resume's adoption is a carry-over from another run and says so; a
      // re-entry into the same run adopts its own steps and does not.
      if (task.adopt) adopt.set(task.id, { output: task.output, restored: true })
      else if (task.returns !== undefined && task.returns > 0) {
        // The new run continues the same check node; its spent budget comes
        // across so a restart cannot hand the loop a fresh allowance.
        seed.set(task.id, { status: 'pending', returns: task.returns })
      }
    }
    return this.launch(agent, {
      record,
      version,
      ...predecessor.params === undefined ? {} : { params: predecessor.params },
      ...request.agent === undefined ? {} : { provider: request.agent },
      resumedFrom: predecessor.runId,
      adopt,
      ...seed.size === 0 ? {} : { seed },
      ...predecessor.expansion === undefined ? {} : { expansion: predecessor.expansion },
    })
  }

  /**
   * Read the template a run may start from.
   * @param templateId - template id.
   * @returns the stored row.
   * @throws {@link PipelineError} `PIPELINE_TEMPLATE_NOT_FOUND` or `PIPELINE_TEMPLATE_ARCHIVED`.
   */
  private requireRunnableTemplate(templateId: string): TemplateRecord {
    const record = this.domain.table('templates').get(templateId)
    if (record === undefined) throw new PipelineError(`unknown pipeline template "${templateId}"`, 'PIPELINE_TEMPLATE_NOT_FOUND')
    // An archived template is retired from the working set; starting it is
    // exactly what archiving promises not to happen until it is restored.
    if (record.archived === true) {
      throw new PipelineError(
        `pipeline template "${record.id}" is archived; unarchive it with pipeline_template action "unarchive" before starting a run`,
        'PIPELINE_TEMPLATE_ARCHIVED',
      )
    }
    return record
  }

  /**
   * Record and dispatch one run of a template version.
   *
   * Shared by a fresh start and a resume, because both write the same records and
   * differ only in what they adopt and whether they name a predecessor.
   * @param agent - the calling agent; the run belongs to its Session.
   * @param plan - the version to execute, its parameters and provider override,
   *   the run it continues, and the outputs it adopts.
   * @returns the run view as recorded, status `running`.
   */
  private async launch(agent: Agent, plan: LaunchPlan): Promise<RunView> {
    const { record, version } = plan
    // The run executes one flat graph. A fresh run expands its template here; a
    // resume or re-entry rebuilds the exact graph the run already recorded,
    // instead of asking today's catalog what the composition should be.
    const tables = this.domain.table('templates')
    const expanded = plan.expansion === undefined
      ? expandVersion(record, version, templateLookup(tables), this.expansionLimits)
      : rehydrateExpansion(plan.expansion, templateLookup(tables))
    if (!expanded.ok) {
      throw new PipelineError(
        `template "${record.id}" cannot be expanded: ${expanded.violations[0] ?? 'invalid composition'}`,
        'PIPELINE_SUBPIPELINE_INVALID',
        { violations: expanded.violations },
      )
    }
    const graph = expanded.tasks
    const instances = expanded.instances
    // Each spliced task resolves its runtime against its own template version's
    // defaults; the run-level provider override still applies to every task.
    const defaultsByInstance = new Map<string, TaskDefaultsView | undefined>([['', version.defaults]])
    for (const instance of instances) defaultsByInstance.set(instance.path, instance.defaults)
    const configs = new Map<string, ResolvedTaskConfig>()
    const runtimes = new Map<string, TaskRuntimeConfig>()
    const checkRuntimes = new Map<string, TaskRuntimeConfig>()
    const retries = new Map<string, ResolvedRetry>()
    for (const task of graph) {
      const definition = task.definition
      const defaults = defaultsByInstance.get(task.instance)
      const resolved = resolveTaskConfig(definition, {
        defaultProvider: this.resolved.defaultProvider,
        ...defaults === undefined ? {} : { defaults },
        ...plan.provider === undefined ? {} : { runProvider: plan.provider },
      })
      configs.set(definition.id, resolved)
      const runtime = toTaskRuntimeConfig(resolved)
      runtimes.set(definition.id, runtime)
      retries.set(definition.id, resolveRetry(definition.retry, defaults?.retry, this.retryCeiling))
      this.assertProviderSupports(runtime, definition.id)
      const scriptProblem = this.scriptCheckProblem(definition)
      if (scriptProblem !== undefined) {
        throw new PipelineError(scriptProblem, 'PIPELINE_CAPABILITY_UNAVAILABLE', { violations: [`task "${definition.id}": ${scriptProblem}`] })
      }
      for (const [index, check] of (definition.checks ?? []).entries()) {
        if (check.kind !== 'model') continue
        const checkRuntime = toTaskRuntimeConfig(resolveTaskConfig(checkAsTask(definition.id, index, check), {
          defaultProvider: this.resolved.defaultProvider,
          ...defaults === undefined ? {} : { defaults },
          ...plan.provider === undefined ? {} : { runProvider: plan.provider },
        }))
        checkRuntimes.set(checkKey(definition.id, index), checkRuntime)
        this.assertProviderSupports(checkRuntime, `${definition.id}#check${String(index)}`)
      }
    }
    const session = agent.session
    const reenter = plan.reenter
    const runId = reenter?.runId ?? `run-${randomUUID().replaceAll('-', '').slice(0, 12)}`
    const root = this.ctx.subagents.rootOf(agent)

    // A run that dispatches more than one task gets a container Session that
    // parents every one, so the run's Sessions appear as one family in the
    // session tree instead of as loose siblings under the root. A single-task run
    // needs none: its one child already reads unambiguously. A resumed run counts
    // only the tasks it will actually execute — the adopted ones start no child.
    const dispatched = graph.filter(task => plan.adopt?.has(task.definition.id) !== true).length
    // A re-entry starts no container: the one the run began with is a durable
    // Session whose live activation died with the old process, and minting a
    // second one would give the run two anchors. Its tasks nest under the root
    // instead — the same degradation `parentOfTask` already documents.
    const container = reenter === undefined && dispatched > 1
      ? await this.startContainer(root, runId, record.name, version.version, runtimes)
      : undefined
    // Resolved per dispatch, not once: a container that has somehow been
    // disposed must not take the rest of the run with it. `startActivation`
    // refuses a parent that is no longer the registered agent, so fall back to
    // the root — a task under the root still runs, it just nests one level
    // higher than intended.
    const parentOfTask = (): Agent => this.liveContainer(container) ?? root

    const recordedRetry = retryRecord(retries)
    const instanceViews = instances.map(instance => ({
      path: instance.path,
      templateId: instance.templateId,
      templateName: instance.templateName,
      templateVersion: instance.templateVersion,
    }))
    if (reenter === undefined) {
      appendPluginRecord(session, 'plugin:dsh-pipeline/run', {
        version: 1,
        runId,
        templateId: record.id,
        templateVersion: version.version,
        ...plan.params === undefined ? {} : { params: plan.params },
        // The resolved configuration, so the run remains reproducible from its own
        // log even after the template gains a newer version.
        config: Object.fromEntries([...configs].map(([id, resolved]) => [id, toTaskRuntimeConfig(resolved)])),
        // The resolved retry policy, for the same reason: raising or removing it in
        // a later version must not rewrite what this run actually did. A task that
        // authored nothing is omitted, which reads unambiguously as "tried once".
        ...recordedRetry === undefined ? {} : { retry: recordedRetry },
        ...container === undefined ? {} : { containerSessionId: container.sessionId },
        ...plan.resumedFrom === undefined ? {} : { resumedFrom: plan.resumedFrom },
        // Present only when a template was spliced in; the run appends and reads
        // this graph, never the catalog, for the rest of its life.
        ...expanded.snapshot === undefined ? {} : { expansion: expanded.snapshot },
      })
      for (const task of graph) {
        const definition = task.definition
        const title = taskTitle(definition.do ?? definition.id)
        const runtime = runtimes.get(definition.id)
        appendPluginRecord(session, 'plugin:dsh-pipeline/task', {
          version: 1,
          runId,
          taskId: definition.id,
          status: 'pending',
          ...title === '' ? {} : { title },
          // Always written, empty included, so a task's edges are never mistaken
          // for a row recorded before edges existed.
          dependsOn: [...(definition.depends_on ?? [])],
          // The provider the child will actually start with, not just the authored
          // override, so the panel names the same provider the run used.
          ...runtime === undefined ? {} : { agent: runtime.provider },
          ...runtime?.model === undefined ? {} : { model: runtime.model },
          ...runtime?.agentPreset === undefined ? {} : { agentPreset: runtime.agentPreset },
          ...definition.human === true ? { human: true } : {},
          ...definition.checks === undefined ? {} : { check: true },
          ...definition.owner === undefined ? {} : { owner: definition.owner },
          ...task.instance === '' ? {} : { instance: task.instance },
        })
      }
    }
    // The catalog row exists before the first task runs, so the global panel can
    // show a run — and its whole graph — from the moment the call returns.
    const startedAt = Date.now()
    const tasks = graph.map(task => {
      const definition = task.definition
      const title = taskTitle(definition.do ?? definition.id)
      const runtime = runtimes.get(definition.id)
      return {
        id: definition.id,
        status: 'pending' as const,
        ...title === '' ? {} : { title },
        depends_on: [...(definition.depends_on ?? [])],
        ...runtime === undefined ? {} : { agent: runtime.provider },
        ...runtime?.model === undefined ? {} : { model: runtime.model },
        ...runtime?.agentPreset === undefined ? {} : { agentPreset: runtime.agentPreset },
        ...definition.human === true ? { human: true } : {},
        ...definition.checks === undefined ? {} : { check: true },
        ...definition.owner === undefined ? {} : { owner: definition.owner },
        ...task.instance === '' ? {} : { instance: task.instance },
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
      ...plan.params === undefined ? {} : { params: plan.params },
      config: Object.fromEntries([...runtimes].map(([id, runtime]) => [id, runtime])),
      ...recordedRetry === undefined ? {} : { retry: recordedRetry },
      tasks,
      ...container === undefined ? {} : { containerSessionId: container.sessionId },
      ...plan.resumedFrom === undefined ? {} : { resumedFrom: plan.resumedFrom },
      ...instanceViews.length === 0 ? {} : { instances: instanceViews },
    }

    if (reenter === undefined) {
      this.indexRows.set(runId, index)
      this.persistIndex(runId)
    }
    const dag = new DagRun({
      tasks: graph.map(task => task.definition),
      ...plan.params === undefined ? {} : { params: plan.params },
      maxConcurrentTasks: this.resolved.maxConcurrentTasks,
      ...plan.adopt === undefined ? {} : { adopt: plan.adopt },
      ...plan.seed === undefined ? {} : { initial: plan.seed },
      ...reenter === undefined ? {} : { initial: reenter.initial },
      execute: (task, prompt, signal, started, attempt) =>
        this.executeTask(runId, runtimes.get(task.id), parentOfTask(), task, prompt, signal, started, attempt),
      executeChecks: (task, artifacts, history, signal, started) =>
        this.executeChecks(runId, task, checkRuntimes, parentOfTask(), artifacts, history, signal, started),
      maxCheckReturns: this.resolved.maxCheckReturns,
      maxCheckParallelism: Math.min(this.resolved.maxParallelChecks, this.resolved.maxConcurrentTasks),
      onCheckResult: (taskId, round, result) => {
        this.record(() => {
          appendPluginRecord(session, 'plugin:dsh-pipeline/check', checkRecordOf(runId, taskId, round, result))
        })
        this.applyIndex(runId, record => foldCheckResult(record, taskId, verdictOf(round, result)))
      },
      decideRetry: (task, failure, attempt) => {
        const policy = retries.get(task.id)
        if (policy === undefined || !shouldRetry(policy, failure, attempt)) return undefined
        return { delayMs: backoffFor(policy, attempt + 1) }
      },
      onChange: transition => {
        // Skipped and exhausted tasks carry a classified envelope too, so the
        // catalog and the model read one vocabulary for every way a task ends.
        const enriched = this.enrichTransition(transition, retries)
        this.record(() => {
          appendPluginRecord(session, 'plugin:dsh-pipeline/task', { version: 1, runId, ...enriched })
        })
        this.updateIndexTask(runId, enriched)
        // A gate is a decision record, not a task state: the task row says the
        // node is holding, this says whether a person opened, approved, or
        // returned it, so the history survives a re-rendered graph.
        if (enriched.status === 'awaiting_human') {
          this.record(() => {
            appendPluginRecord(session, 'plugin:dsh-pipeline/gate', {
              version: 1,
              runId,
              taskId: enriched.taskId,
              round: enriched.round ?? 1,
              state: 'opened',
            })
          })
        }
      },
      askGate: gate => this.askGate(session, runId, root, gate),
      onGateSettled: (gate, decision, resetTasks) => {
        this.record(() => {
          appendPluginRecord(session, 'plugin:dsh-pipeline/gate', {
            version: 1,
            runId,
            taskId: gate.taskId,
            round: gate.round,
            state: decision.action === 'approve' ? 'approved' : 'returned',
            ...decision.action === 'approve' ? {} : { target: decision.target, feedback: decision.feedback },
            ...resetTasks.length === 0 ? {} : { resetTasks: [...resetTasks] },
          })
        })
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
   * Release a gate the run is holding at, letting its dependents start.
   *
   * This is the model-driven half of a gate: the card path settles the same gate
   * directly, and this exists for the profiles where no card could be shown. The
   * person's answer is carried here; the call itself decides nothing.
   * @param agent - the calling agent; the run must belong to its Session.
   * @param request - which run, which gate, and nothing else.
   * @returns the run view after the release.
   * @throws {@link PipelineError} `PIPELINE_GATE_NOT_OPEN` when that gate is not holding.
   */
  async approveGate(agent: Agent, request: GateDecisionRequest): Promise<RunView> {
    return this.settleGate(agent, request, { action: 'approve' })
  }

  /**
   * Send a gated task's work back to an earlier task, with the person's reason.
   *
   * The target and everything downstream of it start a new round: their outputs
   * are cleared, their attempt counters reset, and the target's next prompt
   * carries the reason plus the output the person was looking at. Three nodes can
   * be rerun by one decision, which is the point — a changed design invalidates
   * whatever was derived from it.
   * @param agent - the calling agent; the run must belong to its Session.
   * @param request - which run and gate, where to send the work, and why.
   * @returns the run view after the reset.
   * @throws {@link PipelineError} `PIPELINE_GATE_NOT_OPEN` when that gate is not
   *   holding, or `PIPELINE_GATE_TARGET_INVALID` for an absent reason or a target
   *   that is neither the gated task nor one of its ancestors.
   */
  async reworkTask(agent: Agent, request: GateDecisionRequest): Promise<RunView> {
    const target = request.target?.trim() ?? ''
    const feedback = request.feedback?.trim() ?? ''
    if (target === '') {
      throw new PipelineError(
        'sending work back needs a target task: name the task the person picked, from the gate\'s `targets`',
        'PIPELINE_GATE_TARGET_INVALID',
        { violations: ['target: required'] },
      )
    }
    if (feedback === '') {
      throw new PipelineError(
        'sending work back needs the person\'s reason: ask them what should change and pass it as `feedback`',
        'PIPELINE_GATE_TARGET_INVALID',
        { violations: ['feedback: required'] },
      )
    }
    return this.settleGate(agent, request, { action: 'return', target, feedback })
  }

  /**
   * Resolve which gate a request names and apply one decision to it.
   * @param agent - the calling agent.
   * @param request - the run, the optional gate id, and the decision data.
   * @param decision - what to do, already validated.
   * @returns the run view after the decision.
   * @throws {@link PipelineError} for an unknown run, an unopened gate, or a
   *   target that the graph does not allow.
   */
  private async settleGate(agent: Agent, request: GateDecisionRequest, decision: GateDecision): Promise<RunView> {
    const session = agent.session
    // A run parked at a gate may have lost its scheduler to a restart. The log
    // still holds everything the run did, so the graph is rebuilt from it and the
    // decision applies to the same run id rather than to a fresh one.
    const live = this.live.get(request.runId) ?? await this.reenterOnce(agent, request.runId)
    if (live === undefined || live.session !== session) {
      throw new PipelineError(
        `run ${request.runId} is not running in this process; a gate can only be settled while its run is live`,
        'PIPELINE_GATE_NOT_OPEN',
        { violations: ['run: not live'] },
      )
    }
    const open = live.dag.openGates()
    if (open.length === 0) {
      throw new PipelineError(
        `run ${request.runId} is not waiting at a human gate; read the run to see what it is doing`,
        'PIPELINE_GATE_NOT_OPEN',
        { violations: ['run: no open gate'] },
      )
    }
    const gate = request.taskId === undefined
      ? open.length === 1 ? open[0] : undefined
      : open.find(item => item.taskId === request.taskId)
    if (gate === undefined) {
      const named = open.map(item => item.taskId).join(', ')
      throw new PipelineError(
        request.taskId === undefined
          ? `run ${request.runId} holds ${String(open.length)} gates (${named}); name the one to settle with task_id`
          : `run ${request.runId} has no open gate on "${request.taskId}"; open gates: ${named}`,
        'PIPELINE_GATE_NOT_OPEN',
        { violations: [`task_id: ${request.taskId ?? 'required when several gates are open'}`] },
      )
    }
    if (decision.action === 'return' && !gate.targets.includes(decision.target)) {
      throw new PipelineError(
        `"${decision.target}" is not upstream of gated task "${gate.taskId}"; send work back to the task itself or one of ${gate.targets.join(', ')}`,
        'PIPELINE_GATE_TARGET_INVALID',
        { violations: [`target: expected one of ${gate.targets.join(', ')}`] },
      )
    }
    // Settling first and reading the run afterwards keeps the view consistent
    // with the decision: the record is appended synchronously by `onGateSettled`.
    if (!live.dag.settle(gate.taskId, decision)) {
      throw new PipelineError(
        `gate "${gate.taskId}" was settled while this decision was being applied; read the run for where it is now`,
        'PIPELINE_GATE_NOT_OPEN',
        { violations: ['task_id: gate already settled'] },
      )
    }
    // Let the scheduler reach its next stable point — a released dependent
    // starts, or a reset task is dispatched — before the caller reads back.
    await Promise.resolve()
    return this.runView(session, request.runId)
  }

  /**
   * Rebuild a run that a restart left parked at a gate, so its decision still lands.
   *
   * A gate is the one state where "the process stopped" does not mean "the run
   * is over": the work is recorded, a person owes an answer, and redoing the run
   * to get that answer would spend every token again. So the recorded state is
   * replayed into a new scheduler under the SAME run id — finished tasks keep
   * their outputs, the gated task keeps its gate, and the run continues from
   * there. Nothing is recorded until something new happens, which is why the
   * re-entry writes no run or task rows.
   *
   * Concurrent callers share one rebuild: the second would otherwise overwrite
   * the first scheduler's registration and lose its completion.
   * @param agent - the calling agent; the run must belong to its Session.
   * @param runId - the run to rebuild.
   * @returns the live run, or `undefined` when there is nothing to rebuild.
   */
  private reenterOnce(agent: Agent, runId: string): Promise<{ session: Session; dag: DagRun; completion: Promise<void> } | undefined> {
    const inFlight = this.reentering.get(runId)
    if (inFlight !== undefined) return inFlight
    const started = this.reenter(agent, runId).finally(() => { this.reentering.delete(runId) })
    this.reentering.set(runId, started)
    return started
  }

  /**
   * Rebuild one parked run from its recorded state.
   * @param agent - the calling agent; the run must belong to its Session.
   * @param runId - the run to rebuild.
   * @returns the live run, or `undefined` when there is nothing to rebuild.
   */
  private async reenter(agent: Agent, runId: string): Promise<{ session: Session; dag: DagRun; completion: Promise<void> } | undefined> {
    const session = agent.session
    const run = this.projection.stateOf(session).runs.find(item => item.runId === runId)
    if (run === undefined || run.status !== 'running') return undefined
    if (!run.tasks.some(task => task.status === 'awaiting_human')) return undefined
    const record = this.domain.table('templates').get(run.templateId)
    const version = record?.versions.find(item => item.version === run.templateVersion)
    if (record === undefined || version === undefined) {
      this.ctx.logger.warn(`dsh-pipeline: run ${runId} waits at a gate but its template version is gone`)
      return undefined
    }
    const initial = new Map<string, TaskSeed>()
    for (const task of run.tasks) {
      initial.set(task.id, {
        // A task the log recorded as mid-flight was cut off by the restart, so it
        // is dispatched again; everything settled is replayed as it was.
        status: task.status === 'in_progress' ? 'pending' : task.status,
        ...task.output === undefined ? {} : { output: task.output },
        ...task.attempts === undefined ? {} : { attempt: task.attempts },
        ...task.round === undefined ? {} : { round: task.round },
        ...task.returns === undefined ? {} : { returns: task.returns },
        ...task.check === true && task.status === 'awaiting_human' ? { escalated: true } : {},
      })
    }
    this.ctx.logger.info(`dsh-pipeline: re-entering run ${runId}, which was waiting at a human gate`)
    await this.launch(agent, {
      record,
      version,
      ...run.params === undefined ? {} : { params: run.params },
      reenter: { runId, initial },
      ...run.expansion === undefined ? {} : { expansion: run.expansion },
    })
    return this.live.get(runId)
  }

  /**
   * Ask whoever can show a card to settle one gate.
   *
   * This runs inside the parked scheduler, so it may wait as long as the person
   * takes. Every failure is swallowed into "nobody decided": a gate that could
   * not be asked stays open for the tool path, and is never released by default.
   * @param session - the Session that owns the run.
   * @param runId - the run holding the gate; names the right task list when one
   *   Session holds more than one run.
   * @param root - its live root agent, which is the only caller the seam accepts.
   * @param gate - the gate to settle.
   * @returns the person's decision, or `undefined` when no card could settle it.
   */
  private async askGate(session: Session, runId: string, root: Agent, gate: OpenGate): Promise<GateDecision | undefined> {
    const titles = new Map<string, string>()
    for (const task of this.projection.stateOf(session).runs
      .find(run => run.runId === runId)?.tasks ?? []) {
      if (task.title !== undefined) titles.set(task.id, task.title)
    }
    try {
      return await askGateDecision(this.ctx.get('userQuestions') as UserQuestions | undefined, {
        gate,
        titles,
        agent: root,
      })
    } catch (error: unknown) {
      // No connected client, no answerer, an aborted run, or a seam that refused
      // this caller: all of them leave the gate open, and none of them approve.
      this.ctx.logger.warn(`dsh-pipeline: the gate on "${gate.taskId}" could not be shown: ${renderError(error)}`)
      return undefined
    }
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
   * Stage the draft a pending confirmation is showing, so the browser can draw it.
   *
   * A create blocks on the user's approval, so exactly one draft per Session is
   * ever waiting. Keeping it in memory rather than storage matches its lifetime:
   * an approval commits the template, a decline drops the draft, and a process
   * restart leaves no half-approved work behind.
   * @param sessionId - the Session whose confirmation shows this draft.
   * @param draft - the normalized draft under review.
   * @param target - where the draft would land.
   * @returns the staged preview's identity.
   */
  stagePreview(sessionId: string, draft: TemplateDraft, target: DraftTarget): StagedPreview {
    const preview: StagedPreview = {
      previewId: `prev-${randomUUID().replaceAll('-', '').slice(0, 12)}`,
      stagedAt: Date.now(),
      draft,
      target,
    }
    this.staged.set(sessionId, preview)
    return preview
  }

  /**
   * Drop a Session's staged draft once its confirmation settled.
   * @param sessionId - the Session to clear.
   */
  clearPreview(sessionId: string): void {
    this.staged.delete(sessionId)
  }

  /**
   * Read the draft a Session's confirmation is showing.
   * @param sessionId - the Session to read.
   * @returns the staged preview, or `undefined` when nothing is under review.
   */
  getStagedPreview(sessionId: string): StagedPreview | undefined {
    return this.staged.get(sessionId)
  }

  /**
   * @param agent - the calling agent.
   * @returns every run in the Session, newest first.
   */
  listRuns(agent: Agent): RunView[] {
    const state = this.projection.stateOf(agent.session)
    return [...state.runs].reverse().map(run => withPresentedGates(withLiveness(publicRun(run), this.live.has(run.runId)), this.live.get(run.runId)?.dag))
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
      if (task.status !== 'pending' && task.status !== 'in_progress' && task.status !== 'awaiting_human') continue
      appendPluginRecord(session, 'plugin:dsh-pipeline/task', {
        version: 1,
        runId,
        taskId: task.id,
        status: 'skipped',
        error: 'run aborted',
        skippedBy: 'abort',
        failure: cascadeFailure('run aborted', undefined, Date.now()),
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
  runtimeDefaults(): {
    defaultProvider: string
    maxConcurrentTasks: number
    taskTimeoutMs: number
    maxTaskAttempts: number
    maxRetryBackoffMs: number
    maxNestedDepth: number
    maxExpandedTasks: number
  } {
    return {
      defaultProvider: this.resolved.defaultProvider,
      maxConcurrentTasks: this.resolved.maxConcurrentTasks,
      taskTimeoutMs: this.resolved.taskTimeoutMs,
      maxTaskAttempts: this.resolved.maxTaskAttempts,
      maxRetryBackoffMs: this.resolved.maxRetryBackoffMs,
      maxNestedDepth: this.resolved.maxNestedDepth,
      maxExpandedTasks: this.resolved.maxExpandedTasks,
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
      // A retried task leaves one Session per attempt behind; archiving only the
      // last one would strand the earlier attempts in the session list.
      for (const id of task.attemptSessions ?? []) sessions.add(id)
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
    return withPresentedGates(withLiveness(publicRun(run), this.live.has(runId)), this.live.get(runId)?.dag)
  }

  /**
   * The container agent of a run, while it is still the registered live one.
   *
   * A task's parent has to be the exact live `Agent`: the subagent manager
   * rejects a creation whose parent it no longer has registered. Checking here,
   * at dispatch time, turns a lost container into a nesting degradation instead
   * of a failed task.
   * @param container - the container this run started, if any.
   * @returns the live container agent, or `undefined` when it is gone or absent.
   */
  private liveContainer(container: { agent: Agent } | undefined): Agent | undefined {
    if (container === undefined) return undefined
    return this.ctx.agents.get(container.agent.id) === container.agent ? container.agent : undefined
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
   * @param runtimes - resolved per-task configuration, used to pick the container's provider.
   * @returns the container's session id and live agent.
   */
  private async startContainer(
    root: Agent,
    runId: string,
    templateName: string,
    templateVersion: number,
    runtimes: ReadonlyMap<string, TaskRuntimeConfig>,
  ): Promise<{ sessionId: string; agent: Agent } | undefined> {
    // The container is plumbing, not a model turn worth paying for with the
    // task's routing: it runs on the run's cheapest resolved provider. Every
    // runtime already carries the run-level override — `resolveTaskConfig` folds
    // it into each task — so reading the first one follows that override too.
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
      })
      // The child stays alive for the run's lifetime: disposing it would take the
      // parent Session away from tasks that may still start.
      const childAgent = this.ctx.agents.get(activation.childId)
      if (childAgent === undefined) {
        await activation.dispose().catch(() => undefined)
        return undefined
      }
      // Keep the container resident for the whole run. The activation manager
      // settles a child whose inbox is empty, and a parked prompt keeps it in
      // "wait" instead — but the park only counts once the driver is idle: a
      // message queued while the first turn is still running is claimed by that
      // turn's own loop, which drains the inbox and settles the child anyway.
      // So wait for the trivial turn to end first, then park one prompt WITHOUT
      // waking the driver, at no model cost. Using `inject` would also be wrong
      // even when idle: it targets `next-step`, which the next waking turn would
      // spend a model call on rather than hold. Without any park the container is
      // disposed the moment its first turn ends and every later task fails with
      // "requires the exact live parent agent" because its parent is gone.
      // `whenIdle` alone could outlive a container that already failed, so the
      // race also releases this path when the activation settles first.
      await Promise.race([childAgent.whenIdle(), activation.result.catch(() => undefined)])
      if (this.ctx.agents.get(activation.childId) !== childAgent) {
        await activation.dispose().catch(() => undefined)
        return undefined
      }
      childAgent.send(createUserMessage({
        content: [{ type: 'text', text: `pipeline ${runId} container: hold until the run settles.` }],
        source: { kind: 'user' },
      }), 'next-turn', false)
      void activation.result.catch(() => undefined)
      this.containerRuns.set(runId, activation)
      return { sessionId: activation.childId, agent: childAgent }
    } catch (error: unknown) {
      this.ctx.logger.warn(`dsh-pipeline: container for ${runId} could not start: ${renderError(error)}`)
      return undefined
    }
  }

  /**
   * Report what the host cannot honour about one resolved task configuration.
   *
   * Split out of {@link assertProviderSupports} so authoring can run the same
   * check without throwing: a preview lists the problems, a run start refuses.
   * @param runtime - the resolved configuration.
   * @returns what is unavailable; empty when a child could start with it.
   */
  private providerProblems(runtime: TaskRuntimeConfig): string[] {
    const problems: string[] = []
    const provider = this.ctx.subagents.getProvider(runtime.provider)
    if (provider === undefined) {
      return [`no subagent provider "${runtime.provider}" is registered on this host`]
    }
    const overrides = runtime.model !== undefined || runtime.reasoningEffort !== undefined || runtime.maxTokens !== undefined
    if (overrides && !provider.capabilities.agentOptions) {
      problems.push(`subagent provider "${runtime.provider}" cannot override provider options (model, reasoning effort, max tokens)`)
    }
    if (runtime.agentPreset !== undefined && !provider.capabilities.agentPreset) {
      problems.push(`subagent provider "${runtime.provider}" cannot select an agent preset`)
    }
    return problems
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
    const problems = this.providerProblems(runtime)
    const first = problems[0]
    if (first === undefined) return
    throw new PipelineError(
      `task "${taskId}": ${first}`,
      first.startsWith('no subagent provider') ? 'PIPELINE_PROVIDER_UNAVAILABLE' : 'PIPELINE_CAPABILITY_UNAVAILABLE',
    )
  }

  private async executeTask(
    runId: string,
    runtime: TaskRuntimeConfig | undefined,
    root: Agent,
    task: TaskDefinition,
    prompt: string,
    signal: AbortSignal,
    started: (childSessionId: string, provider: string) => void,
    attempt: number,
  ): Promise<TaskOutcome> {
    // AbortSignal.any covers both the run's cancellation and this attempt's
    // deadline. Each attempt gets its own clock: a timeout is a reason to try
    // again, not a reason to shorten the next try.
    const deadline = AbortSignal.timeout(this.resolved.taskTimeoutMs)
    const taskSignal = AbortSignal.any([signal, deadline])
    // `runtime` is always present for a task of this run; the fallback keeps the
    // executor total for a caller that builds one by hand.
    const resolved: TaskRuntimeConfig = runtime ?? {
      provider: task.agent ?? this.resolved.defaultProvider,
      ...task.model === undefined ? {} : { model: task.model },
    }
    const provider = resolved.provider
    const agentOptions = agentOptionsOf(resolved)
    let activation: SubagentActivation
    try {
      activation = await this.ctx.subagents.startActivation({
        provider,
        label: `pipeline ${runId} ${task.id}${attempt > 1 ? ` #${String(attempt)}` : ''}`,
        delivery: 'caller',
        parent: root,
        prompt: [{ type: 'text', text: prompt }],
        signal: taskSignal,
        ...resolved.agentPreset === undefined ? {} : { agentPreset: resolved.agentPreset },
        ...agentOptions === undefined ? {} : { agentOptions },
      })
    } catch (error: unknown) {
      // A provider the registry no longer holds cannot be retried, and saying so
      // here keeps a missing backend from being reported as a flaky child.
      const message = renderError(error)
      const unavailable = this.ctx.subagents.getProvider(provider) === undefined
      return {
        error: message,
        failure: classifyFailure({
          message,
          attempt,
          at: Date.now(),
          expectsOutput: false,
          ...unavailable ? { reason: RUNTIME_UNAVAILABLE } : {},
        }),
      }
    }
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
    const expectsOutput = task.output !== undefined && task.output.trim() !== ''
    try {
      const result = await Promise.race([activation.result, rejectionOnAbort(taskSignal)])
      if (result.stopReason !== 'completed') {
        const message = result.diagnostic ?? failure ?? `child stopped with ${result.stopReason}`
        return {
          error: message,
          failure: classifyFailure({ message, attempt, at: Date.now(), expectsOutput }),
        }
      }
      const output = result.output.filter(block => block.type === 'text').map(block => block.text).join('')
      // A task that promised an artifact and said nothing is suspect; a task whose
      // point is a side effect legitimately says nothing, so it stays a success.
      if (output.trim() === '' && expectsOutput) {
        return {
          error: 'the child completed without producing any output',
          failure: classifyFailure({
            message: 'the child completed without producing any output',
            reason: EMPTY_OUTPUT,
            attempt,
            at: Date.now(),
            expectsOutput,
          }),
        }
      }
      return { output }
    } catch (error: unknown) {
      const message = failure ?? renderError(error)
      // Distinguish the attempt's deadline from the run's abort: the first is
      // retryable, the second is the operator stopping the run.
      const timedOut = deadline.aborted && !signal.aborted
      return {
        error: message,
        failure: classifyFailure({
          message,
          attempt,
          at: Date.now(),
          expectsOutput,
          ...timedOut ? { timedOut: true } : signal.aborted ? { reason: ABORTED } : {},
        }),
      }
    } finally {
      stopWatching()
      await activation.dispose().catch((error: unknown) => {
        this.ctx.logger.warn(`dsh-pipeline: disposing task "${task.id}" failed: ${renderError(error)}`)
      })
    }
  }

  /**
   * Run a check node's verifiers in parallel.
   *
   * A model check is a fresh child Session with a generated prompt; a script
   * check is a command through the host's shell executor. Each answer is
   * normalized to a {@link CheckResult}; validation and aggregation belong to the
   * scheduler, which owns the graph and the return budget.
   * @param runId - the run this node belongs to, for labels.
   * @param task - the check node.
   * @param checkRuntimes - resolved child configuration per `taskId#index`.
   * @param root - the agent that parents every child of this run.
   * @param artifacts - the artifacts under review.
   * @param history - earlier rounds of this node.
   * @param signal - aborts on run abort.
   * @param started - reports a model check's child Session.
   * @returns one result per check, in declaration order.
   */
  private async executeChecks(
    runId: string,
    task: TaskDefinition,
    checkRuntimes: ReadonlyMap<string, TaskRuntimeConfig>,
    root: Agent,
    artifacts: ReadonlyMap<string, string>,
    history: readonly CheckHistoryEntry[],
    signal: AbortSignal,
    started: (index: number, childSessionId: string, provider: string) => void,
  ): Promise<readonly CheckResult[]> {
    const checks = task.checks ?? []
    // Bounded, not unbounded: a group's children are still this host's children,
    // so `maxParallelChecks` caps what one node may start at once.
    const parallelism = Math.min(this.resolved.maxParallelChecks, this.resolved.maxConcurrentTasks)
    return mapLimit(checks, parallelism, async (check, index): Promise<CheckResult> => {
      if (check.kind === 'script') return this.executeScriptCheck(index, check, root, signal)
      const runtime = checkRuntimes.get(checkKey(task.id, index)) ?? { provider: this.resolved.defaultProvider }
      const prompt = renderCheckPrompt(task, check, artifacts, history)
      const outcome = await this.executeModelCheck(
        runId,
        task.id,
        index,
        runtime,
        root,
        prompt,
        signal,
        (childSessionId, provider) => started(index, childSessionId, provider),
      )
      if (!outcome.ok) return { index, kind: 'model', mechanical: outcome.problem }
      const parsed = parseVerdict(outcome.output)
      if (!parsed.ok) return { index, kind: 'model', mechanical: parsed.problem }
      const validated = validateVerdict(parsed.value, {
        check,
        artifacts,
        ancestry: task.depends_on ?? [],
      })
      if (!validated.ok) return { index, kind: 'model', mechanical: validated.problem }
      const verdict = validated.verdict
      if (verdict.pass) return { index, kind: 'model', pass: true }
      return {
        index,
        kind: 'model',
        pass: false,
        cause: verdict.cause,
        target: verdict.target,
        reason: verdict.reason,
        evidence: verdict.evidence,
      }
    })
  }

  /**
   * Run one model check in its own child Session.
   *
   * The child gets exactly the generated prompt and nothing else from the run,
   * which is what makes its verdict independent of the node it judges.
   * @param runId - the run, for the label.
   * @param taskId - the check node.
   * @param index - position in the node's `checks` array.
   * @param runtime - the resolved child configuration.
   * @param root - the agent to parent the child.
   * @param prompt - the generated check prompt.
   * @param signal - aborts on run abort.
   * @param started - reports the published child Session.
   * @returns the child's text, or why no usable answer was produced.
   */
  private async executeModelCheck(
    runId: string,
    taskId: string,
    index: number,
    runtime: TaskRuntimeConfig,
    root: Agent,
    prompt: string,
    signal: AbortSignal,
    started: (childSessionId: string, provider: string) => void,
  ): Promise<{ ok: true; output: string } | { ok: false; problem: string }> {
    const deadline = AbortSignal.timeout(this.resolved.taskTimeoutMs)
    const checkSignal = AbortSignal.any([signal, deadline])
    const provider = runtime.provider
    const agentOptions = agentOptionsOf(runtime)
    let activation: SubagentActivation
    try {
      activation = await this.ctx.subagents.startActivation({
        provider,
        label: `pipeline ${runId} ${taskId}#check${String(index)}`,
        delivery: 'caller',
        parent: root,
        prompt: [{ type: 'text', text: prompt }],
        signal: checkSignal,
        ...runtime.agentPreset === undefined ? {} : { agentPreset: runtime.agentPreset },
        ...agentOptions === undefined ? {} : { agentOptions },
      })
    } catch (error: unknown) {
      return { ok: false, problem: `the check could not start: ${renderError(error)}` }
    }
    started(activation.childId, provider)
    let failure: string | undefined
    const stopWatching = this.ctx.on('session/event', (session, event) => {
      if (session.id !== activation.childId || event.type !== 'turn/end') return
      const reason = event.data.reason
      if (reason.kind !== 'error') return
      const message = reason.error.message.trim()
      if (message !== '') failure = message
    })
    try {
      const result = await Promise.race([activation.result, rejectionOnAbort(checkSignal)])
      if (result.stopReason !== 'completed') {
        return {
          ok: false,
          problem: result.diagnostic ?? failure ?? `the check stopped with ${result.stopReason}`,
        }
      }
      const output = result.output.filter(block => block.type === 'text').map(block => block.text).join('')
      if (output.trim() === '') return { ok: false, problem: 'the check completed without a verdict' }
      return { ok: true, output }
    } catch (error: unknown) {
      const timedOut = deadline.aborted && !signal.aborted
      return {
        ok: false,
        problem: timedOut
          ? 'the check timed out before it produced a verdict'
          : failure ?? renderError(error),
      }
    } finally {
      stopWatching()
      await activation.dispose().catch((error: unknown) => {
        this.ctx.logger.warn(`dsh-pipeline: disposing check "${taskId}" failed: ${renderError(error)}`)
      })
    }
  }

  /**
   * Run one script check through the host's shell executor.
   *
   * Exit status is the verdict: zero passes, non-zero rejects. Everything that
   * prevents the command from running at all — a disabled feature, no executor, a
   * timeout, an abort, a sandbox denial — is a mechanical failure, because it is
   * not evidence about the work.
   * @param index - position in the node's `checks` array.
   * @param check - the script check.
   * @param root - the agent whose workspace the command runs in.
   * @param signal - aborts on run abort.
   * @returns the check's result.
   */
  private async executeScriptCheck(
    index: number,
    check: ScriptCheckSpec,
    root: Agent,
    signal: AbortSignal,
  ): Promise<CheckResult> {
    if (!this.resolved.allowScriptChecks) {
      return { index, kind: 'script', mechanical: 'script checks are disabled by this host\'s configuration (allowScriptChecks)' }
    }
    const shell = this.ctx.get('shell') as ShellService | undefined
    if (shell === undefined) return { index, kind: 'script', mechanical: 'this host has no shell executor' }
    const workdir = check.workdir ?? root.session.header.cwd
    try {
      const spec = shell.resolve({
        command: check.run,
        ...workdir === undefined ? {} : { workdir },
        timeoutMs: Math.min(check.timeoutMs ?? this.resolved.maxCheckTimeoutMs, this.resolved.maxCheckTimeoutMs),
        signal,
      })
      const run = await (await shell.execute(spec)).result()
      if (run.aborted) return { index, kind: 'script', mechanical: 'the run was aborted while the command was running' }
      if (run.timedOut) return { index, kind: 'script', mechanical: `the command timed out after ${String(run.timeoutMs)}ms` }
      if (run.sandbox?.denied === true) {
        return { index, kind: 'script', mechanical: 'the sandbox denied a file operation the command needed' }
      }
      if (run.exitCode === 0) return { index, kind: 'script', pass: true }
      const stderrTail = tail(run.stderr.text, 2_000)
      return {
        index,
        kind: 'script',
        pass: false,
        cause: null,
        target: check.onFail.target,
        reason: check.onFail.reason ?? `the command exited with ${run.exitCode === null ? 'a signal' : String(run.exitCode)}`,
        ...run.exitCode === null ? {} : { exitCode: run.exitCode },
        ...stderrTail === '' ? {} : { stderrTail },
      }
    } catch (error: unknown) {
      return { index, kind: 'script', mechanical: `the command could not run: ${renderError(error)}` }
    }
  }

  /**
   * Attach the envelope a skip or an exhausted retry deserves.
   *
   * The scheduler reports *that* a task was skipped or failed; only the service
   * knows the retry policy, so only it can tell "this failure is retryable"
   * (which the executor already said) from "the retry budget is now spent"
   * (which is a `LOOP`).
   * @param transition - the raw scheduler transition.
   * @param retries - resolved retry policies for this run.
   * @returns the transition, with a failure envelope when it needs one.
   */
  private enrichTransition(
    transition: TaskTransition,
    retries: ReadonlyMap<string, ResolvedRetry>,
  ): TaskTransition {
    const at = Date.now()
    if (transition.status === 'skipped' && transition.failure === undefined) {
      const byAbort = transition.skippedBy === 'abort'
      return {
        ...transition,
        failure: cascadeFailure(
          transition.error ?? 'skipped',
          byAbort ? undefined : transition.skippedBy,
          at,
        ),
      }
    }
    const failure = transition.failure
    const policy = retries.get(transition.taskId)
    if (transition.status !== 'failed' || failure === undefined || policy === undefined) return transition
    // The spec of a `LOOP` is "the policy ran out", not "this attempt failed":
    // it only applies when there was a budget and a reason to spend it.
    if (policy.maxAttempts > 1 && failure.retryable && (transition.attempt ?? 1) >= policy.maxAttempts) {
      return { ...transition, failure: loopFailure(failure, transition.attempt ?? policy.maxAttempts) }
    }
    return transition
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

/**
 * Where a draft would land.
 *
 * A new template always becomes v1; an append becomes the next number. The
 * current version is named so the card can say which version it displaces as
 * the default for new runs.
 * @param templateId - the append target, absent for a new template.
 * @param existing - the stored row, absent for a new template.
 * @returns the target the preview header and the confirmation card describe.
 */
function targetOf(templateId: string | undefined, existing: TemplateRecord | undefined): DraftTarget {
  if (templateId === undefined || existing === undefined) return { version: 1 }
  return { templateId, version: existing.currentVersion + 1, currentVersion: existing.currentVersion }
}

/** Project a stored template row onto the public view. */
function templateView(record: TemplateRecord): TemplateView {
  return {
    id: record.id,
    name: record.name,
    ...record.description === undefined ? {} : { description: record.description },
    ...record.archived === true ? { archived: true } : {},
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

/**
 * Flatten the resolved retry policies to the record shape.
 *
 * A task that authored nothing is omitted rather than written as `maxAttempts: 1`:
 * an absent entry is what every run recorded before this feature has, so the two
 * read the same way and neither invents a decision the author did not make.
 * @param retries - resolved policies for this run.
 * @returns the record payload, or `undefined` when no task has a policy.
 */
function retryRecord(retries: ReadonlyMap<string, ResolvedRetry>): Record<string, TaskRetryRecord> | undefined {
  const entries = [...retries].filter(([, policy]) => policy.maxAttempts > 1)
  if (entries.length === 0) return undefined
  return Object.fromEntries(entries.map(([id, policy]) => [id, {
    maxAttempts: policy.maxAttempts,
    backoffMs: policy.backoffMs,
    maxBackoffMs: policy.maxBackoffMs,
  }]))
}

/**
 * Strip the host-only expansion snapshot from a run the caller may see.
 *
 * The snapshot is how a resume rebuilds the graph; the tool and the browser only
 * need `instances`, so returning the whole structure would bury a run's tasks
 * under the graph itself.
 * @param run - the projected run.
 * @returns the run as the tools and the browser read it.
 */
function publicRun(run: ProjectedRun): Omit<ProjectedRun, 'expansion'> {
  const { expansion: _expansion, ...view } = run
  return view
}

/**
 * Correct a projected run's status for what the process knows.
 *
 * Two corrections live here, because both are facts about this process rather
 * than about the log: a recorded `running` run with no live scheduler was
 * interrupted, and a live run whose only unfinished work is a gate is waiting on
 * a person rather than working.
 * @param run - the projected run, already stripped of its expansion snapshot.
 * @param live - whether a scheduler for it exists in this process.
 * @returns the run view, status corrected.
 */
function withLiveness(run: Omit<ProjectedRun, 'expansion'>, live: boolean): RunView {
  if (run.status !== 'running') return run
  // A gate outranks the liveness check. A parked run has no scheduler in this
  // process by design — and one a restart dropped is rebuilt from the log the
  // moment someone decides — so reporting it as `interrupted` would describe work
  // that stopped as work that broke, and would hide the decision it is asking for.
  // `pending` does not count as working here: a task blocked by a gate is exactly
  // what "waiting" means.
  const waiting = run.tasks.some(task => task.status === 'awaiting_human')
  const working = run.tasks.some(task => task.status === 'in_progress')
  if (waiting && !working) return { ...run, status: 'awaiting_human' }
  return live ? run : { ...run, status: 'interrupted' }
}

/**
 * Mark which gates already have a card in front of the person.
 *
 * The projection can say a gate is open but not whether anyone has been asked,
 * because that is a fact about this process. The scheduler knows, so the view
 * asks it — this is what lets a `get` tell the model "the card is already on
 * screen, do not ask again" instead of leaving it to guess.
 * @param run - the run to annotate.
 * @param dag - its live scheduler, when this process still owns it.
 * @returns the run with `presented` set on every gate that has a card.
 */
function withPresentedGates(run: RunView, dag: { presentedGates(): ReadonlySet<string> } | undefined): RunView {
  if (dag === undefined || run.gates === undefined || run.gates.length === 0) return run
  const presented = dag.presentedGates()
  return {
    ...run,
    gates: run.gates.map(gate => presented.has(`${gate.taskId}:${String(gate.round)}`)
      ? { ...gate, presented: true }
      : gate),
  }
}


/** Key one check's resolved runtime by its node and position. */
function checkKey(taskId: string, index: number): string {
  return `${taskId}#${index}`
}

/**
 * Build the synthetic task a model check resolves its runtime from.
 *
 * A check carries the same provider/model knobs a task does, so it reuses the
 * same four-layer resolver instead of growing a second one.
 * @param taskId - the check node.
 * @param index - position in the node's `checks` array.
 * @param check - the model check.
 * @returns a task shape with only the runtime fields that check declares.
 */
function checkAsTask(taskId: string, index: number, check: ModelCheckSpec): TaskDefinition {
  return {
    id: `${taskId}#check${String(index)}`,
    do: 'verify',
    ...check.agent === undefined ? {} : { agent: check.agent },
    ...check.model === undefined ? {} : { model: check.model },
    ...check.reasoningEffort === undefined ? {} : { reasoningEffort: check.reasoningEffort },
    ...check.maxTokens === undefined ? {} : { maxTokens: check.maxTokens },
    ...check.agentPreset === undefined ? {} : { agentPreset: check.agentPreset },
  }
}

/**
 * Shape one check result as the append-only record the projection replays.
 * @param runId - the run.
 * @param taskId - the check node.
 * @param round - the round the result belongs to.
 * @param result - what that check found.
 * @returns the record payload.
 */
function checkRecordOf(
  runId: string,
  taskId: string,
  round: number,
  result: CheckResult,
): {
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
  mechanical?: string
} {
  const base = { version: 1 as const, runId, taskId, round, index: result.index, kind: result.kind }
  if ('mechanical' in result) return { ...base, pass: false, mechanical: result.mechanical }
  if (result.pass) return { ...base, pass: true }
  return {
    ...base,
    pass: false,
    ...result.cause === null || result.cause === undefined ? {} : { cause: result.cause },
    ...result.target === null ? {} : { target: result.target },
    reason: result.reason,
    ...result.evidence === undefined ? {} : { evidence: result.evidence },
    ...result.exitCode === undefined ? {} : { exitCode: result.exitCode },
    ...result.stderrTail === undefined ? {} : { stderrTail: result.stderrTail },
  }
}

/**
 * Shape one check result as the catalog's compact verdict.
 * @param round - the round it belongs to.
 * @param result - what that check found.
 * @returns the verdict row.
 */
function verdictOf(round: number, result: CheckResult): IndexedVerdict {
  const base = { index: result.index, kind: result.kind, round }
  if ('mechanical' in result) return { ...base, pass: false, mechanical: result.mechanical }
  if (result.pass) return { ...base, pass: true }
  return {
    ...base,
    pass: false,
    ...result.cause === null || result.cause === undefined ? {} : { cause: result.cause },
    ...result.target === null ? {} : { target: result.target },
    reason: result.reason,
    ...result.evidence === undefined ? {} : { evidence: result.evidence },
    ...result.exitCode === undefined ? {} : { exitCode: result.exitCode },
    ...result.stderrTail === undefined ? {} : { stderrTail: result.stderrTail },
  }
}

/** One completed shell run, as this plugin reads it. */
interface ShellRunOutcome {
  readonly exitCode: number | null
  readonly timedOut: boolean
  readonly aborted: boolean
  readonly timeoutMs: number
  readonly stdout: { readonly text: string }
  readonly stderr: { readonly text: string }
  readonly sandbox?: { readonly denied: boolean } | undefined
}

/** The shell executor's handle for one spawn. */
interface ShellHandle {
  result(): Promise<ShellRunOutcome>
}

/** The `ctx.shell` capability seam, narrowed to what a script check needs. */
interface ShellService {
  resolve(request: {
    command: string
    workdir?: string
    timeoutMs?: number
    signal?: AbortSignal
  }): unknown
  execute(spec: unknown): Promise<ShellHandle>
}

/**
 * Run an async mapper over a list with a concurrency limit, preserving order.
 *
 * `Promise.all` alone would let one check node start more children than the host
 * allows; a queue keeps the node's own budget honest without a second scheduler.
 * @param items - the items to map.
 * @param limit - most entries allowed in flight; at least one.
 * @param fn - the async mapper.
 * @returns the results, in input order.
 */
async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (true) {
      const index = next
      next += 1
      const item = items[index]
      if (item === undefined) return
      results[index] = await fn(item, index)
    }
  })
  await Promise.all(workers)
  return results
}

/**
 * Keep the tail of a command's stderr as evidence.
 * @param text - captured stderr.
 * @param limit - longest text to keep.
 * @returns the last `limit` characters, or the text unchanged when it fits.
 */
function tail(text: string, limit: number): string {
  const trimmed = text.trim()
  return trimmed.length <= limit ? trimmed : `…${trimmed.slice(-limit)}`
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
