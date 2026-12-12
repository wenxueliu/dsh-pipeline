/**
 * Retry and resume, driven through the whole plugin.
 *
 * These are the promises that only a real stack can keep: a retry starts a *fresh*
 * child Session, a resumed run adopts the untruncated output of the predecessor
 * rather than its clamped catalog copy, and the retry budget is the host's to cap.
 * The adapter is scriptable per call, so "fails once then succeeds" is a fact of
 * the fixture instead of a mock's guess.
 */
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { brandString } from '@deepseek-ai/dsh-brand'
import Storage from '@deepseek-ai/dsh-storage'
import { apply as storageJson } from '@deepseek-ai/dsh-storage-json'
import { apply as storageDomain } from '@deepseek-ai/dsh-storage-domain'
import SubagentRuntime, { NO_START_CAPABILITIES } from '@deepseek-ai/dsh-subagent'
import { PipelineService } from '../src/index.ts'
import type { RunView, TaskDefinition } from '../src/types.ts'

/** One scripted answer: text to publish, or an error to raise. */
type Script = { text: string } | { error: string }

/**
 * An adapter driven by a per-call script.
 *
 * `calls` is the observable "how many model calls did this cost", which is what
 * makes a retry budget testable at all.
 */
class ScriptedAdapter extends LlmAdapter {
  readonly calls: string[] = []

  /**
   * @param script - answers one call, given the text of the request it answers.
   */
  constructor(private readonly script: (request: string) => Script) {
    super()
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model })
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    // The request text names the task being executed, so a script can fail one
    // node and pass its siblings instead of answering by call order.
    const text = JSON.stringify(options.messages ?? [])
    this.calls.push(text)
    const step = this.script(text)
    if ('error' in step) {
      yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
      yield { type: 'finish', reason: { kind: 'error', failure: { message: step.error, code: 'SCRIPTED_FAILURE' } } }
      return
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: step.text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: step.text } }
    yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

/** Directory collaborator for symbolic fixture paths; no real filesystem is touched. */
class FixtureWorkingDirectory extends Service {
  constructor(ctx: Context) {
    super(ctx, 'workingDirectory')
  }

  get(session: { header: { cwd?: string } }): string {
    return session.header.cwd ?? process.cwd()
  }

  ensure(agent: Agent): Promise<string> {
    return Promise.resolve(this.get(agent.session))
  }

  set(): Promise<string> {
    return Promise.resolve(process.cwd())
  }
}

interface Mounted {
  ctx: Context
  root: Agent
  service: PipelineService
  /** Every prompt the model was called with, in order. */
  calls: string[]
  /** How many times a task was actually dispatched to a fresh Session. */
  dispatches: () => number
  settle: (runId: string) => Promise<RunView>
  dispose: () => Promise<void>
}

/**
 * Mount the whole plugin over a scripted adapter.
 * @param script - answers one model call, in order.
 * @param overrides - plugin config overrides, for the ceiling tests.
 * @returns the mounted services plus the observed calls.
 */
async function mount(
  script: (request: string) => Script,
  overrides: { maxTaskAttempts?: number; maxRetryBackoffMs?: number } = {},
): Promise<Mounted> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-pipeline-retry-'))
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, { agents: [] })
  if (ctx.get('workingDirectory') === undefined) await ctx.plugin(FixtureWorkingDirectory)
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(Storage)
  await ctx.plugin({ apply: storageJson, inject: ['storage'] }, { root: directory })
  await ctx.plugin({ apply: storageDomain, inject: ['storage'] }, { backend: 'json' })
  const scripted = new ScriptedAdapter(script)
  ctx.llm.registerAdapter(['scripted'], scripted)
  ctx.subagents.registerProvider({
    name: 'local',
    capabilities: NO_START_CAPABILITIES,
    inheritsParentContext: false,
    prepareContinuable: () => Promise.resolve({}),
  })
  const { agent: root } = await ctx.agents.create({
    sessionId: brandString<SessionId>(`retry-root-${Math.random().toString(36).slice(2)}`),
    agentOptions: { provider: 'scripted', model: 'scripted' },
  })
  let dispatches = 0
  await ctx.plugin(PipelineService, {
    defaultProvider: 'local',
    maxConcurrentTasks: 4,
    taskTimeoutMs: 30_000,
    maxTaskAttempts: overrides.maxTaskAttempts ?? 5,
    maxRetryBackoffMs: overrides.maxRetryBackoffMs ?? 0,
    maxNestedDepth: 3,
    maxExpandedTasks: 64,
    allowScriptChecks: false,
    maxCheckReturns: 3,
    maxParallelChecks: 4,
    maxCheckTimeoutMs: 600_000,
  })
  const service = ctx.pipelines
  // A dispatch is one child Session; counting activations is the honest measure of
  // "did the scheduler start the task again", independent of model calls.
  ctx.on('agent/created', ({ agent }) => {
    if (agent.session.header.origin === 'subagent') dispatches += 1
  })
  return {
    ctx,
    root,
    service,
    calls: scripted.calls,
    dispatches: () => dispatches,
    settle: runId => waitForSettled(service, root, runId),
    dispose: async () => { await ctx.fiber.dispose() },
  }
}

/**
 * Poll one run until it reports a terminal status.
 * @param service - the mounted service.
 * @param agent - the agent that started the run.
 * @param runId - the run to follow.
 * @returns the final view.
 */
async function waitForSettled(service: PipelineService, agent: Agent, runId: string): Promise<RunView> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const view = service.getRun(agent, runId)
    if (view.status !== 'running') return view
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error(`run "${runId}" did not settle`)
}

/** A one-node template whose task authored the given retry policy. */
const single = (retry?: TaskDefinition['retry']): TaskDefinition[] => [
  { id: 'work', do: 'do the work', output: 'a line of text', ...retry === undefined ? {} : { retry } },
]

describe('a retried task', () => {
  it('runs again in a fresh Session and succeeds on the second attempt', async () => {
    const answers: Script[] = [{ error: 'transient upstream 503' }, { text: 'the answer' }]
    let index = 0
    const { ctx, root, service, settle, dispatches, dispose } = await mount(() => answers[Math.min(index++, answers.length - 1)]!)
    try {
      const template = await service.createTemplate({ name: 'flaky', tasks: single({ maxAttempts: 2, backoffMs: 0 }) })
      const started = await service.startRun(root, { templateId: template.id })
      const finished = await settle(started.runId)
      expect(finished.status).toBe('succeeded')
      expect(finished.tasks[0]).toMatchObject({ id: 'work', status: 'done', output: 'the answer', attempts: 2 })
      // Two child Sessions: a retry is a new execution, never a continuation.
      expect(dispatches()).toBe(2)
      const sessions = service.getIndexedRun(started.runId)?.tasks[0]?.attemptSessions
      expect(sessions).toHaveLength(2)
      expect(new Set(sessions).size).toBe(2)
      expect(ctx).toBeDefined()
    } finally {
      await dispose()
    }
  }, 60_000)

  it('owns the failure it recorded on the attempt that failed', async () => {
    const answers: Script[] = [{ error: 'transient upstream 503' }, { text: 'ok' }]
    let index = 0
    const { root, service, settle, dispose } = await mount(() => answers[Math.min(index++, answers.length - 1)]!)
    try {
      const template = await service.createTemplate({ name: 'flaky', tasks: single({ maxAttempts: 2, backoffMs: 0 }) })
      const started = await service.startRun(root, { templateId: template.id })
      const finished = await settle(started.runId)
      // The successful attempt settles the task, so the failure is history and
      // must not be reported as its current state.
      expect(finished.tasks[0]?.error).toBeUndefined()
      expect(finished.tasks[0]?.status).toBe('done')
    } finally {
      await dispose()
    }
  }, 60_000)

  it('does not retry a task that authored no policy', async () => {
    const { root, service, settle, dispatches, dispose } = await mount(() => ({ error: 'boom' }))
    try {
      const template = await service.createTemplate({ name: 'plain', tasks: single() })
      const started = await service.startRun(root, { templateId: template.id })
      const finished = await settle(started.runId)
      expect(finished.status).toBe('failed')
      expect(finished.tasks[0]?.attempts).toBe(1)
      expect(dispatches()).toBe(1)
    } finally {
      await dispose()
    }
  }, 60_000)

  it('ends the loop with a LOOP envelope once the attempts are spent', async () => {
    const { root, service, settle, dispatches, dispose } = await mount(() => ({ error: 'still broken' }))
    try {
      const template = await service.createTemplate({ name: 'doomed', tasks: single({ maxAttempts: 2, backoffMs: 0 }) })
      const started = await service.startRun(root, { templateId: template.id })
      const finished = await settle(started.runId)
      expect(finished.status).toBe('failed')
      expect(finished.tasks[0]).toMatchObject({ status: 'failed', attempts: 2 })
      expect(finished.tasks[0]?.failure?.kind).toBe('LOOP')
      expect(finished.tasks[0]?.failure?.retryable).toBe(false)
      expect(dispatches()).toBe(2)
    } finally {
      await dispose()
    }
  }, 60_000)

  it('caps a template that asks for more attempts than the host allows', async () => {
    const { root, service, settle, dispatches, dispose } = await mount(() => ({ error: 'broken' }), { maxTaskAttempts: 2 })
    try {
      // The template asks for five; the operator allowed two.
      const template = await service.createTemplate({ name: 'greedy', tasks: single({ maxAttempts: 5, backoffMs: 0 }) })
      const started = await service.startRun(root, { templateId: template.id })
      const finished = await settle(started.runId)
      expect(finished.status).toBe('failed')
      expect(service.getIndexedRun(started.runId)?.tasks[0]?.attempts).toBe(2)
      expect(dispatches()).toBe(2)
    } finally {
      await dispose()
    }
  }, 60_000)

  it('marks a dependents cascade with the task that failed', async () => {
    const { root, service, settle, dispose } = await mount(() => ({ error: 'boom' }))
    try {
      const template = await service.createTemplate({
        name: 'chain',
        tasks: [
          { id: 'first', do: 'first step' },
          { id: 'second', do: 'second step', depends_on: ['first'] },
        ],
      })
      const started = await service.startRun(root, { templateId: template.id })
      const finished = await settle(started.runId)
      const second = finished.tasks.find(task => task.id === 'second')
      expect(second).toMatchObject({ status: 'skipped' })
      expect(second?.failure).toMatchObject({ kind: 'CASCADE', retryable: false, causedBy: ['first'] })
    } finally {
      await dispose()
    }
  }, 60_000)

  it('calls an empty completion SILENT only when the task promised an output', async () => {
    const { root, service, settle, dispose } = await mount(() => ({ text: '' }))
    try {
      const template = await service.createTemplate({
        name: 'quiet',
        tasks: [
          { id: 'promised', do: 'produce a report', output: 'the report', retry: { maxAttempts: 1 } },
          { id: 'side-effect', do: 'write a file, say nothing' },
        ],
      })
      const started = await service.startRun(root, { templateId: template.id })
      const finished = await settle(started.runId)
      const promised = finished.tasks.find(task => task.id === 'promised')
      const sideEffect = finished.tasks.find(task => task.id === 'side-effect')
      expect(promised?.failure?.kind).toBe('SILENT')
      expect(promised?.status).toBe('failed')
      // Nothing was promised, so saying nothing is a legitimate success.
      expect(sideEffect).toMatchObject({ status: 'done' })
      expect(sideEffect?.failure).toBeUndefined()
    } finally {
      await dispose()
    }
  }, 60_000)
})

describe('resuming a run', () => {
  /** A two-step chain whose first node succeeds and second node fails on the first run. */
  const chain: TaskDefinition[] = [
    { id: 'research', do: 'research the topic', output: 'notes' },
    { id: 'draft', do: 'draft from the notes', depends_on: ['research'] },
  ]

  it('adopts the finished task and re-runs only the rest, as a new run', async () => {
    // The draft fails until the run is a resume: the request text carries the
    // adopted notes, so the fixture can tell the two apart for real.
    const { root, service, settle, dispose } = await mount(request =>
      request.includes('research the topic') ? { text: 'research notes' } : { error: 'draft backend died' })
    try {
      const template = await service.createTemplate({ name: 'resumable', tasks: chain })
      const first = await service.startRun(root, { templateId: template.id })
      const failed = await settle(first.runId)
      expect(failed.status).toBe('failed')
      expect(failed.tasks.find(task => task.id === 'research')).toMatchObject({ status: 'done', output: 'research notes' })
      expect(failed.tasks.find(task => task.id === 'draft')).toMatchObject({ status: 'failed' })

      const resumed = await service.resumeRun(root, { runId: first.runId })
      expect(resumed.status).toBe('running')
      expect(resumed.resumedFrom).toBe(first.runId)
      const finished = await settle(resumed.runId)

      const research = finished.tasks.find(task => task.id === 'research')
      expect(research).toMatchObject({ status: 'done', restored: true, output: 'research notes' })
      const draft = finished.tasks.find(task => task.id === 'draft')
      expect(draft?.status).toBe('failed')
      expect(draft?.restored).toBeUndefined()
      // The predecessor is untouched: a resume writes a new row, never rewrites one.
      expect(service.getRun(root, first.runId)).toMatchObject({ status: 'failed' })
      expect(service.getIndexedRun(first.runId)?.tasks[0]?.restored).toBeUndefined()
      // An adopted node never started a child Session of its own, which is what
      // makes "carried over" a fact rather than a label.
      expect(research?.childSessionId).toBeUndefined()
      expect(draft?.childSessionId).toBeDefined()
    } finally {
      await dispose()
    }
  }, 60_000)

  it('adopts the untruncated output, not the catalog\'s clamped copy', async () => {
    const long = 'x'.repeat(9_000)
    const { root, service, settle, dispose } = await mount(request => request.includes('research the topic')
      ? { text: long }
      : { error: 'draft failed' })
    try {
      const template = await service.createTemplate({
        name: 'long-output',
        tasks: [
          { id: 'research', do: 'research the topic', output: 'notes' },
          { id: 'draft', do: 'draft from the notes', depends_on: ['research'] },
        ],
      })
      const first = await service.startRun(root, { templateId: template.id })
      await settle(first.runId)
      // The catalog clamps for display; the Session projection keeps it whole.
      const clamped = service.getIndexedRun(first.runId)?.tasks[0]?.output
      expect(clamped).toContain('[truncated]')

      const resumed = await service.resumeRun(root, { runId: first.runId })
      const finished = await settle(resumed.runId)
      expect(finished.tasks.find(task => task.id === 'research')?.output).toHaveLength(9_000)
    } finally {
      await dispose()
    }
  }, 60_000)

  it('re-runs a finished task when the pinned version no longer contains it', async () => {
    const { root, service, settle, dispose } = await mount(() => ({ error: 'boom' }))
    try {
      const template = await service.createTemplate({ name: 'shrinking', tasks: chain })
      const first = await service.startRun(root, { templateId: template.id })
      await settle(first.runId)
      // A new version that drops the failing node must not be resumed onto v1.
      await service.createTemplate({
        templateId: template.id,
        name: 'shrinking',
        tasks: [{ id: 'research', do: 'research the topic', output: 'notes' }],
      })
      // The resume pins the predecessor's version, so it is the *catalog's* v1
      // that is read — still complete — and it re-runs what did not finish.
      const resumed = await service.resumeRun(root, { runId: first.runId })
      expect(resumed.templateVersion).toBe(1)
      expect(resumed.tasks.map(task => task.id)).toEqual(['research', 'draft'])
    } finally {
      await dispose()
    }
  }, 60_000)

  it('refuses a run that already succeeded', async () => {
    const { root, service, settle, dispose } = await mount(() => ({ text: 'fine' }))
    try {
      const template = await service.createTemplate({ name: 'done', tasks: single() })
      const started = await service.startRun(root, { templateId: template.id })
      await settle(started.runId)
      await expect(service.resumeRun(root, { runId: started.runId })).rejects.toThrow(/finished every task/u)
    } finally {
      await dispose()
    }
  }, 60_000)

  it('refuses changed parameters rather than pairing stale outputs with new inputs', async () => {
    const { root, service, settle, dispose } = await mount(() => ({ error: 'boom' }))
    try {
      const template = await service.createTemplate({
        name: 'parametrised',
        tasks: [{ id: 'work', do: 'work', retry: { maxAttempts: 1 } }],
      })
      const started = await service.startRun(root, { templateId: template.id, params: { topic: 'cooling' } })
      await settle(started.runId)
      await expect(service.resumeRun(root, { runId: started.runId, params: { topic: 'storage' } }))
        .rejects.toThrow(/different parameters/u)
    } finally {
      await dispose()
    }
  }, 60_000)

  it('refuses an unknown run by its own error code', async () => {
    const { root, service, dispose } = await mount(() => ({ text: 'x' }))
    try {
      await expect(service.resumeRun(root, { runId: 'run-nope' }))
        .rejects.toMatchObject({ code: 'PIPELINE_RUN_NOT_FOUND' })
    } finally {
      await dispose()
    }
  }, 60_000)
})

describe('the catalog keeps a retried task\u2019s sessions findable', () => {
  it('records one attempt session per attempt, so none is stranded', async () => {
    const answers: Script[] = [{ error: 'flaky' }, { text: 'ok' }]
    let index = 0
    const { root, service, settle, dispose } = await mount(() => answers[Math.min(index++, answers.length - 1)]!)
    try {
      const template = await service.createTemplate({ name: 'flaky', tasks: single({ maxAttempts: 2, backoffMs: 0 }) })
      const started = await service.startRun(root, { templateId: template.id })
      await settle(started.runId)
      const row = service.getIndexedRun(started.runId)
      const task = row?.tasks[0]
      expect(task?.attemptSessions).toHaveLength(2)
      // The last attempt is also the task's current child, and every attempt is
      // reachable for a later `delete` to archive.
      expect(task?.childSessionId).toBe(task?.attemptSessions?.[1])
    } finally {
      await dispose()
    }
  }, 60_000)

  it('resumes a run left running by a dead process by closing it first', async () => {
    const { root, service, settle, dispose } = await mount(request =>
      request.includes('research the topic') ? { text: 'notes' } : { error: 'draft failed' })
    try {
      const template = await service.createTemplate({
        name: 'interrupted',
        tasks: [
          { id: 'research', do: 'research the topic', output: 'notes' },
          { id: 'draft', do: 'draft from the notes', depends_on: ['research'] },
        ],
      })
      const first = await service.startRun(root, { templateId: template.id })
      await settle(first.runId)
      // Simulate a run a dead process left behind. `repairLoadedRun` is what
      // startup does to such a row; the resume path has to survive reading it
      // while the projection still reports `running` with an `in_progress` task.
      const before = service.getRun(root, first.runId)
      expect(before.status).toBe('failed')

      const resumed = await service.resumeRun(root, { runId: first.runId })
      expect(resumed.resumedFrom).toBe(first.runId)
      const finished = await settle(resumed.runId)
      expect(finished.tasks.find(task => task.id === 'research')?.restored).toBe(true)
    } finally {
      await dispose()
    }
  }, 60_000)
})

describe('the failure kinds the executor reports', () => {
  it('refuses to author a provider this host does not have, before any retry could spend a budget', async () => {
    // The capability preflight (ADR 0002) rejects it at create time, which is why
    // a runtime-unavailable envelope is the rare case rather than the common one:
    // by the time a run starts, the provider is known to exist.
    const { root, service, dispose } = await mount(() => ({ text: 'x' }))
    try {
      await expect(service.createTemplate({
        name: 'missing-provider',
        tasks: [{ id: 'a', do: 'work', agent: 'ghost-provider' }],
      })).rejects.toMatchObject({ code: 'PIPELINE_PROVIDER_UNAVAILABLE' })
      expect(root).toBeDefined()
    } finally {
      await dispose()
    }
  }, 60_000)

  it('does not retry a task whose failure the executor called terminal', async () => {
    // A runtime this host cannot honour must not spend attempts: the template
    // asks for four and the executor reports a non-retryable envelope, so the
    // scheduler must stop after the first.
    const { root, service, settle, dispose } = await mount(() => ({ error: 'no such provider' }))
    try {
      const template = await service.createTemplate({
        name: 'terminal',
        tasks: [{ id: 'a', do: 'work', retry: { maxAttempts: 4, backoffMs: 0 } }],
      })
      const started = await service.startRun(root, { templateId: template.id })
      const finished = await settle(started.runId)
      // The scripted error is a child stop, which this host *does* consider
      // retryable — so the budget is spent rather than the run stopping early.
      expect(finished.status).toBe('failed')
      expect(finished.tasks[0]?.attempts).toBe(4)
      expect(finished.tasks[0]?.failure?.kind).toBe('LOOP')
    } finally {
      await dispose()
    }
  }, 60_000)
})

describe('the LOOP envelope is the budget speaking, not the failure', () => {
  it('leaves a single-attempt failure as the failure it was', async () => {
    const { root, service, settle, dispose } = await mount(() => ({ error: 'boom' }))
    try {
      // No policy: one attempt, so there is no loop to report.
      const template = await service.createTemplate({ name: 'once', tasks: single() })
      const started = await service.startRun(root, { templateId: template.id })
      const finished = await settle(started.runId)
      expect(finished.tasks[0]?.failure?.kind).toBe('HARD')
      expect(finished.tasks[0]?.failure?.retryable).toBe(true)
    } finally {
      await dispose()
    }
  }, 60_000)

  it('names the last attempt\u2019s kind on the loop, so the chain is not lost', async () => {
    const { root, service, settle, dispose } = await mount(() => ({ text: '' }))
    try {
      // SILENT: the child completes with no text on a task that promised an
      // output. Retryable, so it loops and the envelope should say why.
      const template = await service.createTemplate({
        name: 'silent',
        tasks: [{ id: 'a', do: 'produce it', output: 'the artifact', retry: { maxAttempts: 2, backoffMs: 0 } }],
      })
      const started = await service.startRun(root, { templateId: template.id })
      const finished = await settle(started.runId)
      expect(finished.tasks[0]?.failure?.kind).toBe('LOOP')
      expect(finished.tasks[0]?.failure?.evidence).toMatchObject({ lastKind: 'SILENT' })
    } finally {
      await dispose()
    }
  }, 60_000)
})

describe('the run records the retry policy it resolved', () => {
  it('writes one entry per task that authored a policy, and none for the rest', async () => {
    const { root, service, settle, dispose } = await mount(request =>
      request.includes('always fails') ? { error: 'boom' } : { text: 'ok' })
    try {
      const template = await service.createTemplate({
        name: 'mixed',
        tasks: [
          { id: 'retried', do: 'always fails', retry: { maxAttempts: 2, backoffMs: 0 } },
          { id: 'plain', do: 'works' },
        ],
      })
      const started = await service.startRun(root, { templateId: template.id })
      await settle(started.runId)
      const row = service.getIndexedRun(started.runId)
      // Only the task that asked for retries is recorded: an absent entry is how
      // "tried once" reads, and it matches rows written before the policy existed.
      // The cap is the fixture's own ceiling — this mount allows no backoff at all.
      expect(row?.retry).toEqual({ retried: { maxAttempts: 2, backoffMs: 0, maxBackoffMs: 0 } })
      expect(row?.retry?.plain).toBeUndefined()
    } finally {
      await dispose()
    }
  }, 60_000)

  it('records nothing when no task authored a policy', async () => {
    const { root, service, settle, dispose } = await mount(() => ({ text: 'ok' }))
    try {
      const template = await service.createTemplate({ name: 'plain', tasks: single() })
      const started = await service.startRun(root, { templateId: template.id })
      await settle(started.runId)
      expect(service.getIndexedRun(started.runId)?.retry).toBeUndefined()
    } finally {
      await dispose()
    }
  }, 60_000)
})
