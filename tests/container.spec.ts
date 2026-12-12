/**
 * The container Session, driven through the real Activation manager.
 *
 * A multi-task run hangs every task off one container Session so the run reads
 * as a single family in the session tree. That only works while the container's
 * Agent stays registered, and the subagent manager disposes a child as soon as
 * its inbox is empty — so these tests pin down the residency contract that keeps
 * it alive, and the failure the second task sees when it does not.
 *
 * The fixtures are the production services (AgentLoop, SubagentRuntime) over a
 * scripted adapter, because the behaviour under test is exactly the interaction
 * between two real managers: an inbox that a turn drains, and a settlement
 * watcher that reads that inbox.
 */
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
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
import type { SubagentActivation } from '@deepseek-ai/dsh-subagent'
import { PipelineService } from '../src/index.ts'
import type { RunView } from '../src/types.ts'

/** Trivial turn script entry: one assistant text block, then the turn stops. */
const answer = [
  { type: 'block-start', index: 0, blockType: 'text' },
  { type: 'text-delta', index: 0, text: 'ready' },
  { type: 'block-end', index: 0, block: { type: 'text', text: 'ready' } },
  { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } },
  { type: 'finish', reason: { kind: 'stop' } },
] as const

/**
 * A scripted adapter that answers every request with the same stop response.
 *
 * The container and each task run one turn, so a fixed script is enough and the
 * request count becomes the observable "how many model calls did this cost".
 */
class ScriptedAdapter extends LlmAdapter {
  readonly requests: unknown[] = []

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model })
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    for (const chunk of answer) yield chunk
  }
}

/**
 * Directory collaborator for symbolic fixture paths: the container and its
 * children never touch a real filesystem, so the production owner plugin would
 * only add checks these tests do not exercise.
 */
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

interface Fixture {
  ctx: Context
  root: Agent
  service: PipelineService
  modelCalls: () => number
  dispose: () => Promise<void>
}

/**
 * Mount the production loop and subagent services over a scripted adapter.
 * @returns the context, a root agent, and an initialized pipeline service.
 */
async function fixture(): Promise<Fixture> {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, { agents: [] })
  if (ctx.get('workingDirectory') === undefined) await ctx.plugin(FixtureWorkingDirectory)
  await ctx.plugin(SubagentRuntime)
  const scripted = new ScriptedAdapter()
  ctx.llm.registerAdapter(['scripted'], scripted)
  ctx.subagents.registerProvider({
    name: 'local',
    capabilities: NO_START_CAPABILITIES,
    inheritsParentContext: false,
    prepareContinuable: () => Promise.resolve({}),
  })
  const { agent: root } = await ctx.agents.create({
    sessionId: brandString<SessionId>('container-test-root'),
    agentOptions: { provider: 'scripted', model: 'scripted' },
  })
  const service = new PipelineService(ctx, { defaultProvider: 'local', taskTimeoutMs: 30_000 })
  return {
    ctx,
    root,
    service,
    modelCalls: () => scripted.requests.length,
    dispose: async () => { await ctx.fiber.dispose() },
  }
}

/** The one private method this suite drives: the run's container Session. */
type ContainerStarter = (
  root: Agent,
  runId: string,
  templateName: string,
  templateVersion: number,
  runtimes: ReadonlyMap<string, { provider: string }>,
) => Promise<{ sessionId: SessionId; agent: Agent } | undefined>

const startContainerOf = (service: PipelineService): ContainerStarter =>
  (service as unknown as { startContainer: ContainerStarter }).startContainer.bind(service)

/** The dispatch-time guard this suite drives: the run's live container, if any. */
type LiveContainer = (container: { agent: Agent } | undefined) => Agent | undefined

const liveContainerOf = (service: PipelineService): LiveContainer =>
  (service as unknown as { liveContainer: LiveContainer }).liveContainer.bind(service)

/** A run's resolved task runtimes: two nodes on the local provider. */
const twoTaskRuntimes = (): Map<string, { provider: string }> =>
  new Map([['fetch', { provider: 'local' }], ['ingest', { provider: 'local' }]])

/** Start one continuable child under the given parent. */
function startChild(ctx: Context, parent: Agent, prompt: string): Promise<SubagentActivation> {
  return ctx.subagents.startActivation({
    provider: 'local',
    label: prompt,
    delivery: 'caller',
    parent,
    prompt: [{ type: 'text', text: prompt }],
    signal: AbortSignal.timeout(30_000),
  })
}

describe('container Session residency', () => {
  it('stays registered after its own turn ends', async () => {
    const { ctx, root, service, dispose } = await fixture()
    try {
      const container = await startContainerOf(service)(root, 'run-1', 'link-ingest', 3, twoTaskRuntimes())
      expect(container).toBeDefined()
      const { sessionId, agent } = container!
      // The trivial turn is over, and the Agent is still the registered parent.
      expect(agent.status).toBe('idle')
      expect(ctx.agents.get(sessionId)).toBe(agent)
    } finally {
      await dispose()
    }
  })

  it('lets a second task start under it after the first task finished', async () => {
    const { ctx, root, service, modelCalls, dispose } = await fixture()
    try {
      const container = await startContainerOf(service)(root, 'run-2', 'link-ingest', 3, twoTaskRuntimes())
      const { sessionId, agent } = container!
      const afterContainer = modelCalls()

      for (const name of ['fetch the page', 'ingest the page']) {
        const task = await startChild(ctx, agent, name)
        await task.result
        await task.dispose()
        // The parent every later task needs is still the same live Agent.
        expect(ctx.agents.get(sessionId)).toBe(agent)
      }
      // The parks cost no model calls: one per task, none for residency.
      expect(modelCalls()).toBe(afterContainer + 2)
    } finally {
      await dispose()
    }
  })

  it('does not put the hold on the container\'s own turn', async () => {
    const { ctx, root, service, modelCalls, dispose } = await fixture()
    try {
      const container = await startContainerOf(service)(root, 'run-3', 'link-ingest', 3, twoTaskRuntimes())
      const { sessionId, agent } = container!
      // Exactly one turn, one model call: the hold is parked after it, not fed
      // into it as a second step.
      const turns = agent.session.ownEvents().filter(event => event.type === 'turn/end')
      expect(turns).toHaveLength(1)
      expect(modelCalls()).toBe(1)
      expect(agent.inbox.nextTurn.length + agent.inbox.nextStep.length).toBeGreaterThan(0)
      expect(ctx.agents.get(sessionId)).toBe(agent)
    } finally {
      await dispose()
    }
  })

  it('starts on the first task\'s resolved provider, which carries the run override', async () => {
    const { ctx, root, service, dispose } = await fixture()
    try {
      // A second provider so "which one" is observable, not implied.
      ctx.subagents.registerProvider({
        name: 'override',
        capabilities: NO_START_CAPABILITIES,
        inheritsParentContext: false,
        prepareContinuable: () => Promise.resolve({}),
      })
      const asked: string[] = []
      const start = ctx.subagents.startActivation.bind(ctx.subagents)
      const spy = vi.spyOn(ctx.subagents, 'startActivation').mockImplementation((spec) => {
        asked.push(spec.provider)
        return start(spec)
      })
      // `startRun` resolves every task with `resolveTaskConfig`, folding a
      // run-level override into each runtime; the container reads that
      // resolution rather than the request.
      const runtimes = new Map([['fetch', { provider: 'override' }], ['ingest', { provider: 'local' }]])
      const container = await startContainerOf(service)(root, 'run-override', 'link-ingest', 3, runtimes)
      spy.mockRestore()
      expect(container).toBeDefined()
      expect(asked).toEqual(['override'])
      // A provider the host does not have keeps the run containerless: the task
      // graph still runs, it just nests under the root.
      const absent = new Map([['fetch', { provider: 'not-registered' }]])
      expect(await startContainerOf(service)(root, 'run-absent', 'link-ingest', 3, absent)).toBeUndefined()
    } finally {
      await dispose()
    }
  })

  it('reports no container when the provider is not registered', async () => {
    const { root, service, dispose } = await fixture()
    try {
      const runtimes = new Map([['fetch', { provider: 'absent' }]])
      expect(await startContainerOf(service)(root, 'run-4', 'tpl', 1, runtimes)).toBeUndefined()
    } finally {
      await dispose()
    }
  })
})

describe('the dispatch-time container guard', () => {
  it('passes the container through while the registry still holds it', async () => {
    const { ctx, root, service, dispose } = await fixture()
    try {
      const container = await startContainerOf(service)(root, 'run-5', 'link-ingest', 3, twoTaskRuntimes())
      const { sessionId, agent } = container!
      expect(liveContainerOf(service)(container)).toBe(agent)
      expect(liveContainerOf(service)(undefined)).toBeUndefined()
      // A task dispatched through the guard descends from the container, which is
      // the nesting a multi-task run promises.
      const task = await startChild(ctx, liveContainerOf(service)(container)!, 'first task')
      // Read the header before the task settles: a finished child is disposed.
      expect(ctx.agents.get(task.childId)?.session.header.parentSession).toBe(sessionId)
      await task.result
      await task.dispose()
    } finally {
      await dispose()
    }
  })

  it('reports the container as gone once its Agent is disposed', async () => {
    const { ctx, root, service, dispose } = await fixture()
    try {
      const container = await startContainerOf(service)(root, 'run-6', 'link-ingest', 3, twoTaskRuntimes())
      const guard = liveContainerOf(service)
      expect(guard(container)).toBe(container!.agent)
      // A second child stands in for a container that later dies: the guard's
      // exact-identity check is what must notice, whatever removed it.
      const temporary = await startChild(ctx, root, 'temporary container')
      const temporaryAgent = ctx.agents.get(temporary.childId)!
      expect(guard({ agent: temporaryAgent })).toBe(temporaryAgent)
      await temporary.dispose()
      expect(ctx.agents.get(temporary.childId)).toBeUndefined()
      expect(guard({ agent: temporaryAgent })).toBeUndefined()
      // The run's own container is unaffected.
      expect(guard(container)).toBe(container!.agent)
    } finally {
      await dispose()
    }
  })

  it('lets a task fall back to the root instead of failing', async () => {
    const { ctx, root, service, dispose } = await fixture()
    try {
      const guard = liveContainerOf(service)
      const temporary = await startChild(ctx, root, 'temporary container')
      const temporaryAgent = ctx.agents.get(temporary.childId)!
      await temporary.dispose()
      // This is the fallback `startRun` dispatches with: a lost container
      // degrades the nesting, it does not fail the task.
      const fallback = guard({ agent: temporaryAgent }) ?? root
      expect(fallback).toBe(root)
      const task = await startChild(ctx, fallback, 'task after a lost container')
      expect(ctx.agents.get(task.childId)?.session.header.parentSession).toBe(root.session.id)
      await task.result
      await task.dispose()
    } finally {
      await dispose()
    }
  })

  it('is what the old residency hold needed: a raw stale parent is refused', async () => {
    const { ctx, root, service, dispose } = await fixture()
    try {
      const container = await startContainerOf(service)(root, 'run-7', 'link-ingest', 3, twoTaskRuntimes())
      // A stale Agent is exactly what `inject` produced: the running turn spent
      // the hold as a step, the manager settled the child, and the next task
      // inherited a parent the registry no longer had.
      const stale = await startChild(ctx, root, 'stale container')
      const staleAgent = ctx.agents.get(stale.childId)!
      await stale.dispose()
      await expect(startChild(ctx, staleAgent, 'second task')).rejects.toThrow(/exact live parent agent/u)
      // The run's own container, held properly, still accepts tasks.
      const live = await startChild(ctx, container!.agent, 'third task')
      await live.result
      await live.dispose()
    } finally {
      await dispose()
    }
  })
})

interface MountedFixture extends Fixture {
  /** Poll a run until the scheduler reaches a terminal status. */
  settle: (runId: string) => Promise<RunView>
}

/**
 * Mount the whole pipeline plugin, not just the private container helper.
 *
 * A run of two nodes only proves the residency contract if the scheduler, the
 * container, and the task executor all run for real — that is the arrangement
 * the bug broke, so the fixture keeps every one of them.
 * @returns the mounted service plus a helper that waits for a run to finish.
 */
async function mountedFixture(): Promise<MountedFixture> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-pipeline-container-'))
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, { agents: [] })
  if (ctx.get('workingDirectory') === undefined) await ctx.plugin(FixtureWorkingDirectory)
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(Storage)
  await ctx.plugin({ apply: storageJson, inject: ['storage'] }, { root: directory })
  await ctx.plugin({ apply: storageDomain, inject: ['storage'] }, { backend: 'json' })
  const scripted = new ScriptedAdapter()
  ctx.llm.registerAdapter(['scripted'], scripted)
  ctx.subagents.registerProvider({
    name: 'local',
    capabilities: NO_START_CAPABILITIES,
    inheritsParentContext: false,
    prepareContinuable: () => Promise.resolve({}),
  })
  const { agent: root } = await ctx.agents.create({
    sessionId: brandString<SessionId>('container-run-root'),
    agentOptions: { provider: 'scripted', model: 'scripted' },
  })
  await ctx.plugin(PipelineService, {
    defaultProvider: 'local',
    maxConcurrentTasks: 4,
    taskTimeoutMs: 30_000,
    maxTaskAttempts: 5,
    maxRetryBackoffMs: 30_000,
    maxNestedDepth: 3,
    maxExpandedTasks: 64,
    allowScriptChecks: false,
    maxCheckReturns: 3,
    maxParallelChecks: 4,
    maxCheckTimeoutMs: 600_000,
  })
  const service = ctx.pipelines
  return {
    ctx,
    root,
    service,
    modelCalls: () => scripted.requests.length,
    dispose: async () => { await ctx.fiber.dispose() },
    settle: (runId) => waitForSettledRun(service, root, runId),
  }
}

/**
 * Poll one run until it reports a terminal status.
 * @param service - the mounted pipeline service.
 * @param agent - the agent that started the run.
 * @param runId - the run to follow.
 * @returns the final run view.
 */
async function waitForSettledRun(service: PipelineService, agent: Agent, runId: string): Promise<RunView> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const view = service.getRun(agent, runId)
    if (view.status !== 'running') return view
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error(`run "${runId}" did not settle`)
}

describe('a two-task run end to end', () => {
  it('finishes both nodes and the run succeeds', async () => {
    const { root, service, settle, dispose } = await mountedFixture()
    try {
      const template = await service.createTemplate({
        name: 'link-ingest',
        tasks: [
          { id: 'fetch', do: 'fetch the page' },
          { id: 'ingest', do: 'ingest the page', depends_on: ['fetch'] },
        ],
      })
      const started = await service.startRun(root, { templateId: template.id })
      const finished = await settle(started.runId)
      expect(finished.tasks.map(task => [task.id, task.status])).toEqual([['fetch', 'done'], ['ingest', 'done']])
      expect(finished.status).toBe('succeeded')
      // The second node is the one that used to fail within a millisecond.
      expect(finished.tasks[1]?.error).toBeUndefined()
    } finally {
      await dispose()
    }
  }, 60_000)

  it('gives the run its container Session as the tasks\' parent', async () => {
    const { ctx, root, service, settle, dispose } = await mountedFixture()
    try {
      const template = await service.createTemplate({
        name: 'link-ingest',
        tasks: [
          { id: 'fetch', do: 'fetch the page' },
          { id: 'ingest', do: 'ingest the page', depends_on: ['fetch'] },
        ],
      })
      // Observe the live Agents directly: the durability of a child's header is
      // the Session store's contract, while what this suite owns is the family
      // the scheduler builds at run time.
      const parents = new Map<string, SessionId | undefined>()
      const off = ctx.on('agent/created', ({ agent }) => {
        parents.set(agent.id, agent.session.header.parentSession)
      })
      const started = await service.startRun(root, { templateId: template.id })
      const finished = await settle(started.runId)
      off()
      expect(finished.status).toBe('succeeded')
      const containerId = service.getIndexedRun(started.runId)?.containerSessionId
      expect(containerId).toBeDefined()
      const children = finished.tasks.map(task => task.childSessionId)
      expect(children.every(id => id !== undefined)).toBe(true)
      // Both task Sessions descend from the run's one container Session, which is
      // what makes the run read as one family in the session tree.
      for (const id of children) expect(parents.get(id as string)).toBe(containerId as SessionId)
    } finally {
      await dispose()
    }
  }, 60_000)
})
