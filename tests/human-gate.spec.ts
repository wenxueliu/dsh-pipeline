/**
 * Human gates, driven through the whole plugin.
 *
 * A gate is the one place where the graph stops for a reason that is not a
 * failure, so what needs proving here is a set of promises that only a real
 * stack can keep: the gated task still runs, its dependents do not, the run
 * reports itself as waiting, a send-back reruns the target and everything below
 * it in a new round, and the rerun receives the reason plus the output the
 * person was looking at.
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
import { pluginRecordOf } from '@deepseek-ai/dsh-session'
import Storage from '@deepseek-ai/dsh-storage'
import { apply as storageJson } from '@deepseek-ai/dsh-storage-json'
import { apply as storageDomain } from '@deepseek-ai/dsh-storage-domain'
import SubagentRuntime, { NO_START_CAPABILITIES } from '@deepseek-ai/dsh-subagent'
import { PipelineService } from '../src/index.ts'
import type { RunView, TaskDefinition } from '../src/types.ts'

/** An adapter that answers every call with a fixed line, and records the request. */
class EchoAdapter extends LlmAdapter {
  readonly calls: string[] = []

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model })
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const text = JSON.stringify(options.messages ?? [])
    this.calls.push(text)
    const answer = 'ok'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: answer }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: answer } }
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
  /** Every request the model was called with, in order. */
  calls: string[]
  dispose: () => Promise<void>
}

/**
 * Mount the whole plugin over an echo adapter.
 * @returns the mounted services plus the recorded model requests.
 */
async function mount(options: { questions?: boolean } = {}): Promise<Mounted> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-pipeline-gate-'))
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, { agents: [] })
  if (ctx.get('workingDirectory') === undefined) await ctx.plugin(FixtureWorkingDirectory)
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(Storage)
  await ctx.plugin({ apply: storageJson, inject: ['storage'] }, { root: directory })
  await ctx.plugin({ apply: storageDomain, inject: ['storage'] }, { backend: 'json' })
  const adapter = new EchoAdapter()
  ctx.llm.registerAdapter(['scripted'], adapter)
  ctx.subagents.registerProvider({
    name: 'local',
    capabilities: NO_START_CAPABILITIES,
    inheritsParentContext: false,
    prepareContinuable: () => Promise.resolve({}),
  })
  const { agent: root } = await ctx.agents.create({
    sessionId: brandString<SessionId>(`gate-root-${Math.random().toString(36).slice(2)}`),
    agentOptions: { provider: 'scripted', model: 'scripted' },
  })
  if (options.questions === true) {
    // A seam that accepts every card and then never answers: this is what "the
    // person has the card in front of them" looks like to the scheduler.
    ctx.provide('userQuestions', {
      ask: () => new Promise(() => undefined),
    } as never)
  }
  await ctx.plugin(PipelineService, {
    defaultProvider: 'local',
    maxConcurrentTasks: 4,
    taskTimeoutMs: 30_000,
    maxTaskAttempts: 5,
    maxRetryBackoffMs: 0,
    maxNestedDepth: 3,
    maxExpandedTasks: 64,
    allowScriptChecks: false,
    maxCheckReturns: 3,
    maxParallelChecks: 4,
    maxCheckTimeoutMs: 600_000,
  })
  return {
    ctx,
    root,
    service: ctx.pipelines,
    calls: adapter.calls,
    dispose: async () => { await ctx.fiber.dispose() },
  }
}

/**
 * Poll one run until it is holding at a gate.
 * @param service - the mounted service.
 * @param agent - the agent that started the run.
 * @param runId - the run to follow.
 * @returns the waiting view.
 */
async function waitForGate(service: PipelineService, agent: Agent, runId: string): Promise<RunView> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const view = service.getRun(agent, runId)
    if ((view.gates ?? []).length > 0) return view
    if (view.status !== 'running') throw new Error(`run settled as ${view.status} instead of waiting at a gate`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error(`run "${runId}" never reached a gate`)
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
    if (view.status !== 'running' && view.status !== 'awaiting_human') return view
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error(`run "${runId}" did not settle`)
}

/**
 * The case a gate exists for: a design chain whose last design node must be
 * signed off before implementation starts.
 * @returns the graph to author.
 */
const designChain = (): TaskDefinition[] => [
  { id: 'architecture', do: 'work architecture', output: 'a design' },
  { id: 'design-review', do: 'work design-review', output: 'a review', depends_on: ['architecture'] },
  { id: 'implementation-design', do: 'work implementation-design', output: 'an implementation plan', depends_on: ['design-review'], human: true },
  { id: 'implementation', do: 'work implementation', output: 'code', depends_on: ['implementation-design'] },
]

describe('a human gate', () => {
  it('runs the gated task, holds its dependents, and reports the run as waiting', async () => {
    const { root, service, dispose } = await mount()
    try {
      const template = await service.createTemplate({ name: 'design-chain', tasks: designChain() })
      const started = await service.startRun(root, { templateId: template.id })
      const waiting = await waitForGate(service, root, started.runId)
      expect(waiting.status).toBe('awaiting_human')
      expect(waiting.gates).toEqual([{
        taskId: 'implementation-design',
        title: 'work implementation-design',
        round: 1,
        targets: ['implementation-design', 'design-review', 'architecture'],
      }])
      // The gated work exists; the dependent has not started.
      expect(waiting.tasks.find(task => task.id === 'implementation-design')).toMatchObject({
        status: 'awaiting_human',
        output: 'ok',
      })
      expect(waiting.tasks.find(task => task.id === 'implementation')).toMatchObject({ status: 'pending' })
      // `called` matches by substring, so a sibling prefix would confuse it; the
      // pending status above is the authoritative statement that it did not run.
      expect(waiting.tasks.some(task => task.id === 'implementation' && task.startedAt === undefined)).toBe(true)
    } finally {
      await dispose()
    }
  }, 60_000)

  it('releases the dependents and finishes the run once approved', async () => {
    const { root, service, dispose } = await mount()
    try {
      const template = await service.createTemplate({ name: 'design-chain', tasks: designChain() })
      const started = await service.startRun(root, { templateId: template.id })
      await waitForGate(service, root, started.runId)
      await service.approveGate(root, { runId: started.runId })
      const finished = await waitForSettled(service, root, started.runId)
      expect(finished.status).toBe('succeeded')
      expect(finished.gates ?? []).toEqual([])
      expect(finished.tasks.find(task => task.id === 'implementation')).toMatchObject({ status: 'done' })
    } finally {
      await dispose()
    }
  }, 60_000)

  it('reruns the target and everything downstream, and gives the rerun the reason', async () => {
    const { root, service, calls, dispose } = await mount()
    try {
      const template = await service.createTemplate({ name: 'design-chain', tasks: designChain() })
      const started = await service.startRun(root, { templateId: template.id })
      await waitForGate(service, root, started.runId)
      await service.reworkTask(root, {
        runId: started.runId,
        target: 'architecture',
        feedback: 'the capacity table assumes the old concurrency model',
      })
      // The same run reaches the gate again, one round further on.
      const second = await waitForGate(service, root, started.runId)
      expect(second.gates?.[0]).toMatchObject({ taskId: 'implementation-design', round: 2 })
      expect(second.tasks.find(task => task.id === 'architecture')?.round).toBe(2)
      // The rerun was told what was wrong, in the JSON its child Session receives.
      const retold = calls.filter(call => call.includes('work architecture')).at(-1) ?? ''
      expect(retold).toContain('the capacity table assumes the old concurrency model')
      expect(retold).toContain('sentBackFrom')
      expect(retold).toContain('implementation-design')
      expect(retold).toContain('finding')
      await service.approveGate(root, { runId: started.runId })
      const finished = await waitForSettled(service, root, started.runId)
      expect(finished.status).toBe('succeeded')
    } finally {
      await dispose()
    }
  }, 60_000)

  it('refuses a send-back to a task that is not upstream of the gate', async () => {
    const { root, service, dispose } = await mount()
    try {
      const template = await service.createTemplate({ name: 'design-chain', tasks: designChain() })
      const started = await service.startRun(root, { templateId: template.id })
      await waitForGate(service, root, started.runId)
      await expect(service.reworkTask(root, {
        runId: started.runId,
        target: 'implementation',
        feedback: 'no',
      })).rejects.toMatchObject({ code: 'PIPELINE_GATE_TARGET_INVALID' })
      // The refusal left the gate exactly where it was.
      expect(service.getRun(root, started.runId).gates).toHaveLength(1)
    } finally {
      await dispose()
    }
  }, 60_000)

  it('refuses a send-back with no reason, because a reset needs one', async () => {
    const { root, service, dispose } = await mount()
    try {
      const template = await service.createTemplate({ name: 'design-chain', tasks: designChain() })
      const started = await service.startRun(root, { templateId: template.id })
      await waitForGate(service, root, started.runId)
      await expect(service.reworkTask(root, { runId: started.runId, target: 'architecture', feedback: '   ' }))
        .rejects.toMatchObject({ code: 'PIPELINE_GATE_TARGET_INVALID' })
      await expect(service.reworkTask(root, { runId: started.runId, feedback: 'why' }))
        .rejects.toMatchObject({ code: 'PIPELINE_GATE_TARGET_INVALID' })
    } finally {
      await dispose()
    }
  }, 60_000)

  it('refuses to settle a run that holds no gate', async () => {
    const { root, service, dispose } = await mount()
    try {
      const template = await service.createTemplate({
        name: 'plain',
        tasks: [{ id: 'only', do: 'work only', output: 'x' }],
      })
      const started = await service.startRun(root, { templateId: template.id })
      await waitForSettled(service, root, started.runId)
      await expect(service.approveGate(root, { runId: started.runId }))
        .rejects.toMatchObject({ code: 'PIPELINE_GATE_NOT_OPEN' })
    } finally {
      await dispose()
    }
  }, 60_000)

  it('closes a waiting gate when the run is aborted', async () => {
    const { root, service, dispose } = await mount()
    try {
      const template = await service.createTemplate({ name: 'design-chain', tasks: designChain() })
      const started = await service.startRun(root, { templateId: template.id })
      await waitForGate(service, root, started.runId)
      await service.abortRun(root, started.runId)
      const closed = service.getRun(root, started.runId)
      expect(closed.status).toBe('aborted')
      expect(closed.gates ?? []).toEqual([])
      expect(closed.tasks.find(task => task.id === 'implementation-design')).toMatchObject({
        status: 'skipped',
        error: 'run aborted',
      })
    } finally {
      await dispose()
    }
  }, 60_000)

  it('records the decision in the Session log so the history survives', async () => {
    const { root, service, dispose } = await mount()
    try {
      const template = await service.createTemplate({ name: 'design-chain', tasks: designChain() })
      const started = await service.startRun(root, { templateId: template.id })
      await waitForGate(service, root, started.runId)
      await service.reworkTask(root, {
        runId: started.runId,
        target: 'architecture',
        feedback: 'redo the design',
      })
      await waitForGate(service, root, started.runId)
      const records = root.session.ownEvents()
        .flatMap(event => {
          const record = pluginRecordOf(event)
          return record?.type === 'plugin:dsh-pipeline/gate' ? [record.data] : []
        })
      expect(records).toEqual(expect.arrayContaining([
        expect.objectContaining({ state: 'opened', taskId: 'implementation-design', round: 1 }),
        expect.objectContaining({
          state: 'returned',
          taskId: 'implementation-design',
          round: 1,
          target: 'architecture',
          feedback: 'redo the design',
          resetTasks: ['architecture', 'design-review', 'implementation-design'],
        }),
      ]))
    } finally {
      await dispose()
    }
  }, 60_000)
})

describe('a run parked at a gate after a restart', () => {
  it('still reads as waiting for a person, not as interrupted', async () => {
    const { root, service, dispose } = await mount()
    try {
      const template = await service.createTemplate({ name: 'design-chain', tasks: designChain() })
      const started = await service.startRun(root, { templateId: template.id })
      await waitForGate(service, root, started.runId)
      // Drop the live scheduler without settling the run, which is exactly the
      // state a process restart leaves: the log still holds the gate, and nothing
      // in this process owns the run.
      const live = (service as unknown as { live: Map<string, unknown> }).live
      live.delete(started.runId)
      const recorded = service.getRun(root, started.runId)
      // A gate outranks liveness: reporting `interrupted` would describe work that
      // stopped as work that broke, and would hide the decision the run asks for.
      expect(recorded.status).toBe('awaiting_human')
      expect(recorded.gates?.[0]?.taskId).toBe('implementation-design')
      // And the decision still lands, by rebuilding the run from its own record.
      await service.approveGate(root, { runId: started.runId })
      const finished = await waitForSettled(service, root, started.runId)
      expect(finished.status).toBe('succeeded')
      expect(finished.tasks.find(task => task.id === 'implementation')?.status).toBe('done')
    } finally {
      await dispose()
    }
  }, 60_000)
})

describe('a gate a card is already showing', () => {
  it('says so in the view, so a poll cannot turn into a second question', async () => {
    const { root, service, dispose } = await mount({ questions: true })
    try {
      const template = await service.createTemplate({ name: 'design-chain', tasks: designChain() })
      const started = await service.startRun(root, { templateId: template.id })
      const waiting = await waitForGate(service, root, started.runId)
      // The seam took the question and has not answered it, so the card is up.
      // Without the flag a `get` would look exactly like "nobody has been asked",
      // and the model would ask again — which is what replaced the card during
      // the live run.
      expect(waiting.gates?.[0]?.presented).toBe(true)
    } finally {
      await dispose()
    }
  }, 60_000)

  it('stops saying so once no card could be shown', async () => {
    // No seam at all: the gate is open and nobody is looking at it, which is the
    // one case where the model is expected to relay the decision itself.
    const { root, service, dispose } = await mount()
    try {
      const template = await service.createTemplate({ name: 'design-chain', tasks: designChain() })
      const started = await service.startRun(root, { templateId: template.id })
      const waiting = await waitForGate(service, root, started.runId)
      expect(waiting.gates?.[0]?.presented).toBeUndefined()
    } finally {
      await dispose()
    }
  }, 60_000)
})

describe('the owner a template declares', () => {
  it('reaches the run view and the catalog, and stays out of the child prompt', async () => {
    const { root, service, calls, dispose } = await mount()
    try {
      const template = await service.createTemplate({
        name: 'owned',
        tasks: [
          { id: 'design', do: 'write design', owner: '张三 / 架构组' },
          { id: 'build', do: 'build it', depends_on: ['design'], owner: '李四' },
        ],
      })
      const started = await service.startRun(root, { templateId: template.id })
      await waitForSettled(service, root, started.runId)
      const view = service.getRun(root, started.runId)
      expect(view.tasks.find(task => task.id === 'design')?.owner).toBe('张三 / 架构组')
      expect(view.tasks.find(task => task.id === 'build')?.owner).toBe('李四')
      // The catalog is what the Pipelines page reads.
      const indexed = service.getIndexedRun(started.runId)
      expect(indexed?.tasks.find(task => task.id === 'design')?.owner).toBe('张三 / 架构组')
      // The owner does not enter the child's prompt. It names who is accountable
      // to a reader; the child is given work and upstream outputs, and widening
      // that contract for a field nobody acts on would change every prompt.
      const buildPrompt = calls.filter(call => call.includes('build it')).at(-1) ?? ''
      expect(buildPrompt).not.toContain('李四')
    } finally {
      await dispose()
    }
  }, 60_000)

  it('refuses an owner longer than thirty characters instead of truncating it', async () => {
    const { service, dispose } = await mount()
    try {
      await expect(service.createTemplate({
        name: 'too-long',
        tasks: [{ id: 'a', do: 'x', owner: 'x'.repeat(31) }],
      })).rejects.toBeDefined()
      // Thirty exactly is fine: the cap is a limit, not a suggestion.
      const allowed = await service.createTemplate({
        name: 'at-the-cap',
        tasks: [{ id: 'a', do: 'x', owner: 'x'.repeat(30) }],
      })
      expect(allowed.currentVersion).toBe(1)
    } finally {
      await dispose()
    }
  }, 60_000)

  it('follows a task that omits the owner in the template', async () => {
    const { root, service, dispose } = await mount()
    try {
      const template = await service.createTemplate({
        name: 'mixed',
        tasks: [
          { id: 'a', do: 'work a', owner: '甲' },
          { id: 'b', do: 'work b', depends_on: ['a'] },
        ],
      })
      const started = await service.startRun(root, { templateId: template.id })
      await waitForSettled(service, root, started.runId)
      // Absent stays absent: an unowned node must not inherit its dependency's owner.
      expect(service.getRun(root, started.runId).tasks.find(task => task.id === 'b')?.owner).toBeUndefined()
    } finally {
      await dispose()
    }
  }, 60_000)
})
