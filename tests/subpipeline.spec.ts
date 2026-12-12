/**
 * Sub-pipelines, driven through the whole plugin.
 *
 * A reference is authoring sugar: when a run starts, the referenced version's
 * tasks join the same graph under qualified ids. What needs proving here is that
 * the run is one flat pipeline — the spliced tasks execute, see the actual
 * upstream data as their entry, keep their own gates, and resume at task
 * granularity rather than as an opaque unit.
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
import type { RunView } from '../src/types.ts'

/** An adapter that answers every call with a fixed line, and records the request. */
class EchoAdapter extends LlmAdapter {
  readonly calls: string[] = []

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model })
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(JSON.stringify(options.messages ?? []))
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'ok' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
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
  calls: string[]
  dispose: () => Promise<void>
}

/** Mount the plugin over an echo adapter. */
async function mount(): Promise<Mounted> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-pipeline-sub-'))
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
    sessionId: brandString<SessionId>(`sub-root-${Math.random().toString(36).slice(2)}`),
    agentOptions: { provider: 'scripted', model: 'scripted' },
  })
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

/** Poll one run until it reports a terminal status. */
async function waitForSettled(service: PipelineService, agent: Agent, runId: string): Promise<RunView> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const view = service.getRun(agent, runId)
    if (view.status !== 'running' && view.status !== 'awaiting_human') return view
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error(`run "${runId}" did not settle`)
}

/** Poll one run until a gate is holding. */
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
 * The JSON prompt documents among the recorded requests, skipping the plain-text
 * greeting the run container is started with.
 * @param calls - recorded model requests, each a JSON message array.
 * @returns parsed prompt documents.
 */
function prompts(calls: readonly string[]): Record<string, unknown>[] {
  const documents: Record<string, unknown>[] = []
  for (const call of calls) {
    const messages = JSON.parse(call) as { content?: { type: string; text?: string }[] }[]
    for (const message of messages) {
      for (const block of message.content ?? []) {
        if (block.type !== 'text' || block.text === undefined) continue
        try {
          const parsed = JSON.parse(block.text) as unknown
          if (typeof parsed === 'object' && parsed !== null && 'do' in parsed) documents.push(parsed as Record<string, unknown>)
        } catch {
          // Not a task prompt.
        }
      }
    }
  }
  return documents
}

/** The prompt document whose instruction starts with a prefix. */
function promptFor(calls: readonly string[], instruction: string): Record<string, unknown> {
  const found = prompts(calls).find(document => document.do === instruction)
  if (found === undefined) throw new Error(`no prompt for "${instruction}"`)
  return found
}

describe('a sub-pipeline reference', () => {
  it('splices the referenced tasks into one run and publishes the entry input', async () => {
    const { root, service, calls, dispose } = await mount()
    try {
      const check = await service.createTemplate({
        name: 'fact-check',
        tasks: [
          { id: 'extract', do: 'extract claims' },
          { id: 'verify', do: 'verify claims', depends_on: ['extract'] },
        ],
      })
      const article = await service.createTemplate({
        name: 'article',
        tasks: [
          { id: 'draft', do: 'write the draft' },
          { id: 'check', subPipeline: { templateId: check.id }, depends_on: ['draft'] },
          { id: 'publish', do: 'publish the article', depends_on: ['check'] },
        ],
      })
      const started = await service.startRun(root, { templateId: article.id })
      const finished = await waitForSettled(service, root, started.runId)
      expect(finished.status).toBe('succeeded')
      expect(finished.tasks.map(task => task.id)).toEqual(['draft', 'check.extract', 'check.verify', 'publish'])
      expect(finished.tasks.every(task => task.status === 'done')).toBe(true)
      expect(finished.instances).toEqual([{
        path: 'check',
        templateId: check.id,
        templateName: 'fact-check',
        templateVersion: 1,
      }])
      // The spliced entry task receives the dependency's actual output as its
      // stable input, in addition to the ordinary upstream map.
      const extract = promptFor(calls, 'extract claims')
      expect(extract.input).toMatchObject({ entry: 'ok', upstream: { draft: 'ok' } })
      // An inner task still sees its own template's task ids, not qualified ones.
      const verify = promptFor(calls, 'verify claims')
      expect(verify.input).toMatchObject({ upstream: { extract: 'ok' } })
      // The dependent waits on the instance's last task.
      const publish = promptFor(calls, 'publish the article')
      expect(publish.input).toMatchObject({ upstream: { verify: 'ok' } })
    } finally {
      await dispose()
    }
  }, 60_000)

  it('keeps a gate declared inside the referenced template, under its qualified id', async () => {
    const { root, service, dispose } = await mount()
    try {
      const check = await service.createTemplate({
        name: 'reviewed-check',
        tasks: [
          { id: 'extract', do: 'extract claims' },
          { id: 'sign-off', do: 'sign off', depends_on: ['extract'], human: true },
        ],
      })
      const article = await service.createTemplate({
        name: 'reviewed-article',
        tasks: [
          { id: 'draft', do: 'write the draft' },
          { id: 'check', subPipeline: { templateId: check.id }, depends_on: ['draft'] },
        ],
      })
      const started = await service.startRun(root, { templateId: article.id })
      const waiting = await waitForGate(service, root, started.runId)
      expect(waiting.gates?.map(gate => gate.taskId)).toEqual(['check.sign-off'])
      await service.approveGate(root, { runId: started.runId, taskId: 'check.sign-off' })
      const finished = await waitForSettled(service, root, started.runId)
      expect(finished.status).toBe('succeeded')
    } finally {
      await dispose()
    }
  }, 60_000)

  it('resumes at task granularity over the recorded expansion', async () => {
    const { root, service, dispose } = await mount()
    try {
      const check = await service.createTemplate({
        name: 'resumable-check',
        tasks: [
          { id: 'extract', do: 'extract claims' },
          { id: 'sign-off', do: 'sign off', depends_on: ['extract'], human: true },
        ],
      })
      const article = await service.createTemplate({
        name: 'resumable-article',
        tasks: [
          { id: 'draft', do: 'write the draft' },
          { id: 'check', subPipeline: { templateId: check.id }, depends_on: ['draft'] },
        ],
      })
      const started = await service.startRun(root, { templateId: article.id })
      await waitForGate(service, root, started.runId)
      await service.abortRun(root, started.runId)
      const resumed = await service.resumeRun(root, { runId: started.runId })
      expect(resumed.resumedFrom).toBe(started.runId)
      const waiting = await waitForGate(service, root, resumed.runId)
      // Both tasks that had finished before the gate are carried; only the gated
      // task itself is re-dispatched.
      expect(waiting.tasks.find(task => task.id === 'draft')?.restored).toBe(true)
      expect(waiting.tasks.find(task => task.id === 'check.extract')?.restored).toBe(true)
      expect(waiting.tasks.find(task => task.id === 'check.sign-off')?.restored).toBeUndefined()
      expect(waiting.tasks.find(task => task.id === 'check.sign-off')?.status).toBe('awaiting_human')
      await service.approveGate(root, { runId: resumed.runId, taskId: 'check.sign-off' })
      expect((await waitForSettled(service, root, resumed.runId)).status).toBe('succeeded')
    } finally {
      await dispose()
    }
  }, 60_000)

  it('refuses to create a reference to an unknown template, and to start one whose target was archived', async () => {
    const { root, service, dispose } = await mount()
    try {
      await expect(service.createTemplate({
        name: 'broken',
        tasks: [{ id: 'check', subPipeline: { templateId: 'nope' } }],
      })).rejects.toMatchObject({ code: 'PIPELINE_TEMPLATE_INVALID' })

      const check = await service.createTemplate({ name: 'live-check', tasks: [{ id: 'extract', do: 'extract' }] })
      const article = await service.createTemplate({
        name: 'archived-target',
        tasks: [{ id: 'check', subPipeline: { templateId: check.id } }],
      })
      await service.archiveTemplate(check.id)
      await expect(service.startRun(root, { templateId: article.id })).rejects.toMatchObject({
        code: 'PIPELINE_SUBPIPELINE_INVALID',
      })
    } finally {
      await dispose()
    }
  }, 60_000)
})
