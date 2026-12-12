/**
 * Model-facing tools over `ctx.pipelines`: template authoring and run control.
 * @module dsh-pipeline/tools
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool, ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import type { InferValue, ValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { declinedError, reviewDraft } from './confirm.ts'
import type { UserQuestions } from './confirm.ts'
import { PipelineError } from './errors.ts'
import type { CheckSpec, CreateTemplateInput, RetryPolicyView, TaskDefaultsView, TaskDefinition } from './types.ts'

/** Cordis plugin name. */
export const name = 'pipeline-tools'
/** Services required by the pipeline tools. */
export const inject = ['pipelines', 'tools']

/** The tool plugin takes no configuration. */
export type Config = Record<never, never>

/** Loader schema for the tool plugin. */
export const Config: z<Config> = z.object({})

/**
 * Declare a lossless-JSON output: both tools answer by action, so one fixed
 * object schema per tool would misdescribe three of the four branches.
 * @param schema - the declared output schema.
 * @returns the `output` declaration accepted by `defineTool`.
 */
function jsonOutput<const S extends ValueSchemaSpec>(schema: S): {
  schema: S
  render: (args: unknown, value: InferValue<S>) => [{ type: 'text'; text: string }]
} {
  return {
    schema,
    render: (_args: unknown, value: InferValue<S>) => [{ type: 'text', text: JSON.stringify(value) }],
  }
}

/**
 * Widen a plugin-built view to the lossless JSON an output schema promises.
 * The views hold no non-JSON values, so the round trip is lossless.
 * @param value - view built by the pipeline service.
 * @returns the same data as `JsonValue`.
 */
function asJson(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue
}

/** Recover the calling Agent the tool executor guarantees for a live call. */
function callingAgent(agent: Agent | undefined, toolName: string): Agent {
  if (agent === undefined) throw new ToolContextUnavailableError(`${toolName} requires a calling Agent`)
  return agent
}

/** Normalize one authored retry policy from the tool's snake_case arguments. */
function retryOf(retry: {
  max_attempts?: number | undefined
  backoff_ms?: number | undefined
  max_backoff_ms?: number | undefined
} | undefined): RetryPolicyView | undefined {
  if (retry === undefined) return undefined
  return {
    ...retry.max_attempts === undefined ? {} : { maxAttempts: retry.max_attempts },
    ...retry.backoff_ms === undefined ? {} : { backoffMs: retry.backoff_ms },
    ...retry.max_backoff_ms === undefined ? {} : { maxBackoffMs: retry.max_backoff_ms },
  }
}

/** One authored check as the tool's snake_case arguments spell it. */
interface CheckArgs {
  readonly kind: string
  readonly rubric?: string | undefined
  readonly causes?: readonly {
    readonly id: string
    readonly when: string
    readonly target?: string | null | undefined
  }[] | undefined
  readonly run?: string | undefined
  readonly workdir?: string | undefined
  readonly timeout_ms?: number | undefined
  readonly on_fail?: { readonly target: string; readonly reason?: string | undefined } | undefined
  readonly agent?: string | undefined
  readonly model?: string | undefined
  readonly reasoning_effort?: string | undefined
  readonly max_tokens?: number | undefined
  readonly agent_preset?: string | undefined
}

/** Normalize one authored check, choosing the shape its kind implies. */
function checksOf(checks: readonly CheckArgs[] | undefined): CheckSpec[] | undefined {
  if (checks === undefined) return undefined
  return checks.map(check => check.kind === 'script'
    ? {
      kind: 'script' as const,
      run: check.run ?? '',
      ...check.workdir === undefined ? {} : { workdir: check.workdir },
      ...check.timeout_ms === undefined ? {} : { timeoutMs: check.timeout_ms },
      onFail: {
        target: check.on_fail?.target ?? '',
        ...check.on_fail?.reason === undefined ? {} : { reason: check.on_fail.reason },
      },
    }
    : {
      kind: 'model' as const,
      rubric: check.rubric ?? '',
      causes: (check.causes ?? []).map(cause => ({
        id: cause.id,
        when: cause.when,
        target: cause.target ?? null,
      })),
      ...check.agent === undefined ? {} : { agent: check.agent },
      ...check.model === undefined ? {} : { model: check.model },
      ...check.reasoning_effort === undefined ? {} : { reasoningEffort: check.reasoning_effort },
      ...check.max_tokens === undefined ? {} : { maxTokens: check.max_tokens },
      ...check.agent_preset === undefined ? {} : { agentPreset: check.agent_preset },
    })
}

/** Normalize one authored task from the tool's snake_case arguments. */
function taskOf(task: {
  id: string
  do?: string | undefined
  sub_pipeline?: { template_id: string; version?: number | undefined } | undefined
  depends_on?: string[] | undefined
  agent?: string | undefined
  model?: string | undefined
  reasoning_effort?: string | undefined
  max_tokens?: number | undefined
  agent_preset?: string | undefined
  output?: string | undefined
  human?: boolean | undefined
  owner?: string | undefined
  checks?: readonly CheckArgs[] | undefined
  max_returns?: number | undefined
  retry?: {
    max_attempts?: number | undefined
    backoff_ms?: number | undefined
    max_backoff_ms?: number | undefined
  } | undefined
}): TaskDefinition {
  const retry = retryOf(task.retry)
  const checks = checksOf(task.checks)
  return {
    id: task.id,
    ...task.do === undefined ? {} : { do: task.do },
    ...task.sub_pipeline === undefined ? {} : {
      subPipeline: {
        templateId: task.sub_pipeline.template_id,
        ...task.sub_pipeline.version === undefined ? {} : { version: task.sub_pipeline.version },
      },
    },
    ...task.depends_on === undefined ? {} : { depends_on: task.depends_on },
    ...task.agent === undefined ? {} : { agent: task.agent },
    ...task.model === undefined ? {} : { model: task.model },
    ...task.reasoning_effort === undefined ? {} : { reasoningEffort: task.reasoning_effort },
    ...task.max_tokens === undefined ? {} : { maxTokens: task.max_tokens },
    ...task.agent_preset === undefined ? {} : { agentPreset: task.agent_preset },
    ...task.output === undefined ? {} : { output: task.output },
    ...task.human === true ? { human: true } : {},
    ...task.owner === undefined ? {} : { owner: task.owner },
    ...checks === undefined ? {} : { checks },
    ...task.max_returns === undefined ? {} : { maxReturns: task.max_returns },
    ...retry === undefined ? {} : { retry },
  }
}

/** Normalize the version-level defaults from the tool's snake_case arguments. */
function defaultsOf(defaults: {
  provider?: string | undefined
  model?: string | undefined
  reasoning_effort?: string | undefined
  max_tokens?: number | undefined
  agent_preset?: string | undefined
  retry?: {
    max_attempts?: number | undefined
    backoff_ms?: number | undefined
    max_backoff_ms?: number | undefined
  } | undefined
} | undefined): TaskDefaultsView | undefined {
  if (defaults === undefined) return undefined
  const retry = retryOf(defaults.retry)
  return {
    ...defaults.provider === undefined ? {} : { provider: defaults.provider },
    ...defaults.model === undefined ? {} : { model: defaults.model },
    ...defaults.reasoning_effort === undefined ? {} : { reasoningEffort: defaults.reasoning_effort },
    ...defaults.max_tokens === undefined ? {} : { maxTokens: defaults.max_tokens },
    ...defaults.agent_preset === undefined ? {} : { agentPreset: defaults.agent_preset },
    ...retry === undefined ? {} : { retry },
  }
}

/** One declared failure cause on a model check. */
const CHECK_CAUSE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true, description: 'Stable cause id the checker picks, e.g. "design-gap".' },
    when: { type: 'string', required: true, description: 'When this cause applies, in the checker\'s words. This is the classification rubric; the checker only picks an id.' },
    target: { type: 'string', description: 'Task id the work goes back to when this cause fires. Omit it when a person must decide — the failure is still real, it just cannot be attributed.' },
  },
} as const

/** One verifier inside a check node. */
const CHECK_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    kind: { type: 'string', required: true, enum: ['model', 'script'], description: '"model" runs a fresh child Session that judges the artifacts; "script" runs a command and judges by its exit status (0 passes).' },
    rubric: { type: 'string', description: 'Model check: what to judge beyond the cause list. The child sees only the rubric, the causes, the artifacts, and the answer shape.' },
    causes: { type: 'array', items: CHECK_CAUSE_SCHEMA, description: 'Model check: the only failure labels it may use. Each maps to a target, so the checker never names a node itself.' },
    run: { type: 'string', description: 'Script check: the command to run. It must exit non-zero to mean failure.' },
    workdir: { type: 'string', description: 'Script check: working directory; defaults to the session workspace.' },
    timeout_ms: { type: 'integer', description: 'Script check: deadline in milliseconds; capped by the host.' },
    on_fail: {
      type: 'object',
      additionalProperties: false,
      properties: {
        target: { type: 'string', required: true, description: 'Task id the work goes back to when the script exits non-zero; must be one of this check node\'s dependencies.' },
        reason: { type: 'string', description: 'What to tell the task that has to redo the work.' },
      },
      description: 'Script check: where a non-zero exit sends the work.',
    },
    agent: { type: 'string', description: 'Model check: subagent provider; falls back to the template default.' },
    model: { type: 'string', description: 'Model check: model id; falls back to the template default.' },
    reasoning_effort: { type: 'string', description: 'Model check: adapter-owned reasoning effort.' },
    max_tokens: { type: 'integer', description: 'Model check: per-request output-token cap.' },
    agent_preset: { type: 'string', description: 'Model check: agent preset id; the provider must support it.' },
  },
} as const

/** A task's retry policy, authored once and inherited by every task without one. */
const RETRY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    max_attempts: { type: 'integer', description: 'Total attempts, the first included; 1 (the default) means no retry. Capped by the host config.' },
    backoff_ms: { type: 'integer', description: 'Wait before the first retry, doubled per attempt; default 1000.' },
    max_backoff_ms: { type: 'integer', description: 'Cap on any single wait; default 30000 and capped by the host.' },
  },
} as const

const TASK_ITEM_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true, description: 'Unique task id within the template. A sub_pipeline task\'s id also names its instance, so its expanded tasks appear as `<id>.<task>`.' },
    do: { type: 'string', description: 'Work the child agent must perform, stated as an instruction. Declare it unless the task is a sub_pipeline reference.' },
    sub_pipeline: {
      type: 'object',
      additionalProperties: false,
      properties: {
        template_id: { type: 'string', required: true, description: 'Template whose graph is spliced in when the run starts. The reference itself does not execute.' },
        version: { type: 'integer', description: 'Version to splice; omit to pin whatever the template serves when the run starts. The resolved version is recorded with the run.' },
      },
      description: 'Run another template\'s tasks as part of this graph. Declare it instead of `do`; the run executes the referenced tasks under `<id>.<task>` ids. A reference cannot set agent/model/retry/human/owner/output — declare those on the referenced template\'s tasks.',
    },
    depends_on: { type: 'array', items: { type: 'string' }, description: 'Task ids that must finish before this task starts.' },
    agent: { type: 'string', description: 'Subagent provider for this task; overrides the template default.' },
    model: { type: 'string', description: 'Model for this task\'s child session; overrides the template default.' },
    reasoning_effort: { type: 'string', description: 'Adapter-owned reasoning effort for this task, e.g. "high".' },
    max_tokens: { type: 'integer', description: 'Per-request output-token cap for this task.' },
    agent_preset: { type: 'string', description: 'Agent preset id giving this task\'s child its own composition; the provider must support it.' },
    output: { type: 'string', description: 'Expected artifact, passed to the child as guidance. Also what a SILENT failure is judged against.' },
    retry: RETRY_SCHEMA,
    // The 30-character cap is enforced by the domain schema, not here: this DSL
    // has no `maxLength`, and a description the model reads is a better guide
    // than a constraint the tool layer would have to re-implement anyway.
    owner: { type: 'string', description: 'Who is accountable for this node, in your own words: a person, a role, a team. Free text, at most 30 characters; the host stores it verbatim and never interprets it.' },
    human: { type: 'boolean', description: 'Open a human gate after this task: the task still runs, but its dependents wait until a person approves the output or sends the work back to an earlier task with a reason. Use it where a person must review before the next step spends money (a design review, a plan approval, a draft sign-off).' },
    checks: { type: 'array', items: CHECK_SCHEMA, description: 'Verifiers this node runs in parallel instead of a `do`. All must pass before dependents start; a failure returns work to the target its cause declares. The verdicts are never given to downstream tasks, and a check node cannot also set `human`, `output`, or `sub_pipeline`. Add one only where a model has actually missed a node, or where a wrong artifact would otherwise surface much later.' },
    max_returns: { type: 'integer', description: 'Check nodes: how many times this node may send work back automatically before a person must decide. Default 2; the host caps it.' },
  },
} as const

/** The version-level runtime defaults, one place to configure a template's nodes. */
const DEFAULTS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    provider: { type: 'string', description: 'Subagent provider every task without its own `agent` uses.' },
    model: { type: 'string', description: 'Model every task without its own `model` uses.' },
    reasoning_effort: { type: 'string', description: 'Reasoning effort every task without its own uses.' },
    max_tokens: { type: 'integer', description: 'Output-token cap every task without its own uses.' },
    agent_preset: { type: 'string', description: 'Agent preset every task without its own uses.' },
    retry: RETRY_SCHEMA,
  },
} as const

/**
 * Register the pipeline template and run tools.
 * @param ctx - context carrying the pipeline service and the tool registry.
 */
export function apply(ctx: Context): void {
  ctx.tools.register(defineTool({
    name: 'pipeline_template',
    description: [
      'Author, list, or read durable DAG pipeline templates. Use this when the user asks for a multi-step workflow that should run as separate agents, or asks to see or revise a saved one.',
      'A template is a named task graph; each task runs in its own new Session and may depend on earlier tasks. A task is either a `do` instruction or a `sub_pipeline` reference to another template version. A reference is expanded when a run starts: the referenced tasks join the same graph under `<reference id>.<task id>` ids, the reference node itself never executes, and the run stays one flat pipeline — same retry, gates, timeouts, and resume as a hand-written graph. A reference cannot set retry/human/owner/output/agent/model; declare those on the referenced template\'s tasks. Prefer a reference when the same sequence is reused by more than one template; prefer copying the steps when the sequence is one-off.',
      'A task\'s `do` must be self-contained: its child Session sees only `do`, the run `params`, and its upstream tasks\' outputs, never this conversation. A spliced template shares the run\'s `params`; its first tasks additionally receive the outputs of the reference\'s `depends_on` under `input.entry` (a string for one dependency, an object keyed by their task names for several), plus the usual `input.upstream`. If two assemblies must receive different inputs, give them different upstream tasks or run them as separate runs — a reference takes no arguments.',
      'A template is also one scenario\'s SOP — a standing sequence reused every time that scenario comes up ("write the weekly digest", "review a batch of contracts"), not a one-off script. Distinguish three kinds of change before acting: a new INPUT (another topic, article, or batch) is pipeline_run\'s `params`, so the template is untouched; a changed SOP (another step, a different dependency, a rewritten instruction, new defaults) is the NEXT VERSION of the same template, so pass the original template_id; only a different SCENARIO (a different goal and artifact) deserves a new template, which is create without a template_id.',
      'AUTHORING IS TWO STEPS. First call action "preview" with the full draft: it validates structure, the graph, and whether this host can run every task, and returns `violations` (problems that block a create), `warnings` (notes worth showing), and a rendered `markdown` summary. Nothing is written. Fix every violation and preview again; repeat as many times as needed, and ask the user about anything still ambiguous with ask_user_question rather than guessing — a task\'s `do` is the only thing its child will ever see, so a vague instruction cannot be repaired later.',
      'When preview answers with no violations, call action "create" with the SAME arguments. The create shows the rendered draft to the user as a blocking confirmation and only writes once they approve; choosing to keep editing returns their feedback as an error, so revise and preview again. Never call create before a preview of those exact arguments came back clean, and never call create twice for the same draft.',
      'create without template_id starts a new template. create with template_id appends a new version and leaves earlier versions intact. Templates persist across sessions; prefer appending a version over creating a duplicate template when revising a pipeline.',
      'Example round: preview { "action": "preview", "name": "tech-article", "tasks": [ { "id": "research", "do": "Research the topic and list findings", "output": "notes" }, { "id": "draft", "do": "Write 800 words from the notes", "depends_on": ["research"], "output": "draft" }, { "id": "check", "sub_pipeline": { "template_id": "fact-check" }, "depends_on": ["draft"] } ] } → then create with the same name and tasks.',
      'Each task runs in its own new Session, so it can pick its own model: set `defaults` once for the whole template (provider, model, reasoning_effort, max_tokens, agent_preset) and let a task override any of them. Resolution order is plugin default → template defaults → task. A run may override the provider for every task.',
      'RETRY IS OPT-IN. `retry` (on a task, or on `defaults` for every task) takes `max_attempts`, `backoff_ms`, and `max_backoff_ms`. Omitted means one attempt — the default, and the right answer unless the user asked for a resilient step. A retried attempt runs in a FRESH Session, so a retry cannot build on what the failed attempt did; if a node must recover work in place, split it into two tasks instead. This host caps whatever you author, so a large number here is a request, not a promise.',
      'CHECK NODES ARE OPTIONAL AND PROBLEM-DRIVEN. A task may declare `checks` instead of `do`: a group of verifiers (a `model` check in its own fresh Session, or a `script` check that runs a command) that judges the artifacts named by `depends_on`. Add one only where a model has actually missed a node, or where a wrong artifact would otherwise surface much later — every check costs a model call or a command. All checks must pass before the node\'s dependents start; a rejection sends work back to the node its declared `cause` names, in a new round. The model checker only classifies into the causes you declared; it never names a node. A check node cannot set `human`, `output`, or `sub_pipeline`. The verdicts are never given to downstream tasks: a consumer that depends on a check buys ordering only, so it must list the artifacts it reads in `depends_on` as well.',
      'List before creating when the user may already have a suitable template: when the user asks for a workflow in a scenario the catalog already covers, run that template with new params instead of building a near-duplicate.',
      'The catalog is filterable: action "list" takes `query` (matches name, description, or id) and `include_archived`. Archiving is how a template is retired — nothing is deleted, because a recorded run names its template; an archived template keeps its versions, refuses new runs, and comes back with action "unarchive". "archive" needs the template_id and blocks on a confirmation; "unarchive" needs only the id, because restoring access is never the risky direction.',
      'To change a template\'s name or description, use action "update" with template_id plus the fields to change; it keeps the id, so runs stay linked. The task graph is immutable per version — to change it, preview and create again with the same template_id to append a version. That append IS how an SOP is adjusted; it is not the same act as creating a new template.',
    ].join(' '),
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['preview', 'create', 'list', 'get', 'update', 'archive', 'unarchive'],
        description: 'Operation to perform. "preview" validates and renders a draft without writing it.',
      },
      template_id: { type: 'string', description: 'Existing template id: required for get, update, archive, and unarchive; optional for preview/create (append a version).' },
      name: { type: 'string', description: 'Template name: required for preview and create; a new name for update.' },
      description: { type: 'string', description: 'Human-readable template description. On update, an empty string clears it.' },
      tasks: { type: 'array', items: TASK_ITEM_SCHEMA, description: 'Complete task graph, required for preview and create.' },
      defaults: DEFAULTS_SCHEMA,
      query: { type: 'string', description: 'For action "list": case-insensitive text matched against name, description, and id.' },
      include_archived: { type: 'boolean', description: 'For action "list": include archived templates, which are hidden by default.' },
    },
    output: jsonOutput({ type: 'json' }),
    async execute(args, exec) {
      if (args.action === 'list') {
        return asJson({
          templates: ctx.pipelines.listTemplates({
            ...args.query === undefined ? {} : { query: args.query },
            ...args.include_archived === undefined ? {} : { includeArchived: args.include_archived },
          }),
        })
      }
      if (args.action === 'get') {
        if (args.template_id === undefined) throw new ToolArgsError(['template_id is required for action "get"'])
        return asJson({ template: ctx.pipelines.getTemplate(args.template_id) })
      }
      if (args.action === 'update') {
        if (args.template_id === undefined) throw new ToolArgsError(['template_id is required for action "update"'])
        if (args.name === undefined && args.description === undefined) {
          throw new ToolArgsError(['update needs name or description; the task graph changes by appending a version, not by update'])
        }
        return asJson({
          template: await ctx.pipelines.updateTemplate(args.template_id, {
            ...args.name === undefined ? {} : { name: args.name },
            // An explicit empty string clears the description; omitting it leaves it.
            ...args.description === undefined ? {} : { description: args.description.trim() === '' ? undefined : args.description },
          }),
        })
      }
      if (args.action === 'unarchive') {
        if (args.template_id === undefined) throw new ToolArgsError(['template_id is required for action "unarchive"'])
        // Restoring capability is never the risky direction, so it asks nobody.
        return asJson({ template: await ctx.pipelines.unarchiveTemplate(args.template_id) })
      }
      if (args.action === 'archive') {
        if (args.template_id === undefined) throw new ToolArgsError(['template_id is required for action "archive"'])
        return asJson({ template: await archiveWithReview(ctx, args.template_id, callingAgent(exec.agent, 'pipeline_template'), exec.signal) })
      }
      const verb = args.action
      if (args.name === undefined || args.tasks === undefined) {
        throw new ToolArgsError([`name and tasks are required for action "${verb}"`])
      }
      const defaults = defaultsOf(args.defaults)
      const input: CreateTemplateInput = {
        ...args.template_id === undefined ? {} : { templateId: args.template_id },
        name: args.name,
        ...args.description === undefined ? {} : { description: args.description },
        tasks: args.tasks.map(taskOf),
        ...defaults === undefined ? {} : { defaults },
      }
      if (args.action === 'preview') return asJson({ preview: ctx.pipelines.inspectTemplate(input) })

      // Only a clean preview may be created. Re-inspecting here rather than
      // trusting the model's earlier call keeps the check honest: the draft that
      // is committed is exactly the draft that was validated.
      const inspection = ctx.pipelines.inspectTemplate(input)
      if (inspection.violations.length > 0) {
        throw new PipelineError(inspection.violations.join('; '), 'PIPELINE_TEMPLATE_INVALID', { violations: inspection.violations })
      }
      const caller = callingAgent(exec.agent, 'pipeline_template')
      // Stage the draft before asking, so the browser can draw the same graph the
      // confirmation card describes; the create's own settlement clears it.
      const sessionId = caller.session.id
      const staged = inspection.draft === undefined || inspection.target === undefined
        ? undefined
        : ctx.pipelines.stagePreview(sessionId, inspection.draft, inspection.target)
      let outcome: Awaited<ReturnType<typeof reviewDraft>>
      try {
        outcome = await reviewDraft(ctx.get('userQuestions') as UserQuestions | undefined, 'create', {
          markdown: inspection.markdown,
          name: input.name,
          target: staged === undefined
            ? 'a new pipeline template'
            : staged.target.templateId === undefined
              ? 'a new pipeline template'
              : `version ${String(staged.target.version)} of pipeline template`,
          agent: caller,
          signal: exec.signal,
        })
      } finally {
        // The review is over either way; a stale draft would be drawn as if a
        // later confirmation were showing it.
        ctx.pipelines.clearPreview(sessionId)
      }
      if (!outcome.approved) throw declinedError(outcome.feedback)
      const created = await ctx.pipelines.createTemplate(input)
      return asJson({
        template: created,
        ...inspection.warnings.length === 0 ? {} : { warnings: inspection.warnings },
      })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'pipeline_run',
    description: [
      'Start, inspect, list, resume, abort, or delete pipeline runs of a template created by pipeline_template. A run started from a template that references another one executes the EXPANDED graph: its tasks are the referenced templates\' tasks under qualified ids such as `check.extract`, and the run view lists each spliced version under `instances`. Use those qualified ids when settling a gate. The reference node does not appear.',
      'start returns immediately with the run id; the tasks keep executing in the background.',
      'Poll with action "get" until status is succeeded, failed, aborted, or interrupted, then read each task output from the same result. There is no completion notification, so report progress to the user between polls instead of waiting silently.',
      'Example: pipeline_run { "action": "start", "template_id": "tech-article", "params": { "topic": "cooling" } }, then pipeline_run { "action": "get", "run_id": "<run id>" } until it settles.',
      'A task that failed may already have been retried: read each task\'s `attempts` and its `failure.kind`. "LOOP" means its retry budget is spent; "HARD" with a runtime message means this host cannot run it and another attempt will not help.',
      'When a run stopped with unfinished tasks (failed, aborted, or interrupted), use action "resume": it starts a NEW run that keeps every finished task\'s output and re-executes only the rest. The old run is left as it was, and the new one names it in `resumedFrom`. A resume needs the same template version and the same `params`; a succeeded run is not resumable — start it again instead. Nothing resumes automatically after a restart, so deciding to spend the money again is yours.',
      'HUMAN GATES. A template may mark a task `human: true`. That task still runs; when it finishes the run stops at a gate and status becomes "awaiting_human" — not failed, not finished. Its dependents have not started.\n\nThe gate is normally settled by a card in the conversation, opened by the scheduler itself. `gates[].presented: true` means that card is already in front of the user: report the situation and STOP — do not ask the same question again, and do not approve or rework. Asking again replaces the card the user is answering and loses your answer.\n\nOnly when no card could be shown (no client, no user-questions service, the person dismissed it) is the decision yours to relay: ask the user in your own words, then pass their answer with action "approve" (task_id + nothing else) or "rework" (task_id + target + feedback). A rework resets `target` and every task downstream of it into a new round, and the rerun receives the user\'s reason; it does not spend a retry. Reads `gates[].targets` for the tasks that can be sent back to, and `tasks[].round` for how many rounds a task has run. NEVER approve or rework on your own judgement: ask the user, then pass on their answer.',
      'CHECK GATES. A run may stop because a check node rejected the work and its automatic return budget (task `max_returns`, host-capped, default 2) is spent. It reports `awaiting_human` with a gate on the check node; the task output carries every failing check\'s cause, target, and evidence. Approve to accept the rejected work and release the dependents, or rework to send it back to an earlier task. A check that could not produce a verdict fails the run instead — read its `verdicts[].mechanical`.',
      'A run belongs to this session; other sessions cannot see it. "interrupted" means the process restarted before it finished: resume it, or abort it and start a new run.',
      'delete removes a run from the host catalog and archives its container and task Sessions, so they leave the session list while their records stay readable. Use it when the user asks to clear a run; it is not reversible from here, but the records are not destroyed.',
    ].join(' '),
    parameters: {
      action: { type: 'string', required: true, enum: ['start', 'get', 'list', 'resume', 'abort', 'delete', 'approve', 'rework'], description: 'Operation to perform.' },
      run_id: { type: 'string', description: 'Run id: required for get, resume, abort, delete, approve, and rework.' },
      task_id: { type: 'string', description: 'For approve and rework: the gated task to settle. Omit only when the run holds exactly one gate; read `gates` in the run.' },
      target: { type: 'string', description: 'For rework: the task to send the work back to, from the gate\'s `targets`. It and every task downstream of it rerun.' },
      feedback: { type: 'string', description: 'For rework: the user\'s reason, in their words. Required — a reset with no reason wastes the rerun it triggers.' },
      template_id: { type: 'string', description: 'Template to run, required for start.' },
      template_version: { type: 'integer', description: 'Template version to run; defaults to the current version.' },
      params: { type: 'json', description: 'Run parameters passed to every task as input.params. On a resume it must match the run being continued.' },
      agent: { type: 'string', description: 'Subagent provider for tasks without their own agent; omit to use the pipeline default.' },
    },
    output: jsonOutput({ type: 'json' }),
    async execute(args, exec) {
      const caller = callingAgent(exec.agent, 'pipeline_run')
      if (args.action === 'list') return asJson({ runs: ctx.pipelines.listRuns(caller) })
      if (args.action === 'start') {
        if (args.template_id === undefined) throw new ToolArgsError(['template_id is required for action "start"'])
        if (args.template_version !== undefined && (!Number.isSafeInteger(args.template_version) || args.template_version < 1)) {
          throw new ToolArgsError(['template_version must be a positive integer'])
        }
        return asJson({
          run: await ctx.pipelines.startRun(caller, {
            templateId: args.template_id,
            ...args.template_version === undefined ? {} : { templateVersion: args.template_version },
            ...args.params === undefined ? {} : { params: args.params },
            ...args.agent === undefined ? {} : { agent: args.agent },
          }),
        })
      }
      if (args.run_id === undefined) throw new ToolArgsError([`run_id is required for action "${args.action}"`])
      if (args.action === 'resume') {
        return asJson({
          run: await ctx.pipelines.resumeRun(caller, {
            runId: args.run_id,
            ...args.params === undefined ? {} : { params: args.params },
            ...args.agent === undefined ? {} : { agent: args.agent },
          }),
        })
      }
      if (args.action === 'approve') {
        return asJson({
          run: await ctx.pipelines.approveGate(caller, {
            runId: args.run_id,
            ...args.task_id === undefined ? {} : { taskId: args.task_id },
          }),
        })
      }
      if (args.action === 'rework') {
        return asJson({
          run: await ctx.pipelines.reworkTask(caller, {
            runId: args.run_id,
            ...args.task_id === undefined ? {} : { taskId: args.task_id },
            ...args.target === undefined ? {} : { target: args.target },
            ...args.feedback === undefined ? {} : { feedback: args.feedback },
          }),
        })
      }
      if (args.action === 'delete') {
        const result = await ctx.pipelines.deleteRun(caller, args.run_id)
        return asJson({ deleted: args.run_id, archived: result.archived })
      }
      if (args.action === 'abort') {
        await ctx.pipelines.abortRun(caller, args.run_id)
        return asJson({ run: ctx.pipelines.getRun(caller, args.run_id) })
      }
      return asJson({ run: ctx.pipelines.getRun(caller, args.run_id) })
    },
  }))

/**
 * Retire a template behind the same blocking confirmation a create uses.
 *
 * Archiving is reversible, but it silently stops every new run of a template
 * other Sessions may depend on, so it is not something the model decides alone.
 * @param ctx - context carrying the pipeline service and the user-questions seam.
 * @param templateId - the template to archive.
 * @param caller - the live root Agent the review belongs to.
 * @param signal - the call's cancellation.
 * @returns the archived template.
 * @throws {@link PipelineError} when the review is unavailable or refused.
 */
async function archiveWithReview(
  ctx: Context,
  templateId: string,
  caller: Agent,
  signal: AbortSignal | undefined,
): Promise<import('./types.ts').TemplateView> {
  const template = ctx.pipelines.getTemplate(templateId)
  if (template.archived === true) {
    throw new PipelineError(
      `pipeline template "${templateId}" is already archived; nothing to do`,
      'PIPELINE_TEMPLATE_INVALID',
      { violations: [`template_id: "${templateId}" is already archived`] },
    )
  }
  const outcome = await reviewDraft(ctx.get('userQuestions') as UserQuestions | undefined, 'archive', {
    markdown: renderArchiveMarkdown(template),
    name: template.name,
    target: 'pipeline template',
    agent: caller,
    ...signal === undefined ? {} : { signal },
  })
  if (!outcome.approved) throw declinedError(outcome.feedback)
  return ctx.pipelines.archiveTemplate(templateId)
}

/**
 * Summarize what archiving one template does, for the review card.
 * @param template - the template about to be archived.
 * @returns markdown starting with a `#` heading.
 */
function renderArchiveMarkdown(template: import('./types.ts').TemplateView): string {
  const lines = [
    `# Archive pipeline “${template.name}”`,
    `Retires template \`${template.id}\` (${String(template.versions.length)} version${template.versions.length === 1 ? '' : 's'}, currently v${String(template.currentVersion)}).`,
    '',
    '**Nothing is deleted.** Every version and every past run stays readable.',
    '',
    'While archived:',
    '- new runs are refused until it is unarchived;',
    '- it is hidden from `pipeline_template` action "list" unless `include_archived` is set;',
    '- appending a version with `create` is refused too — unarchive first.',
  ]
  return lines.join('\n')
}
}
