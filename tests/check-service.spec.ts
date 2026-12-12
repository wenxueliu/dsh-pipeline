/**
 * Check nodes driven through the whole plugin.
 *
 * The scheduler's own rules are pinned in `check-run.spec.ts`; what needs the
 * real stack is the seam around them: a check is a child Session with a
 * generated prompt, its verdict is validated against the artifacts it was shown,
 * a return reruns the target in a new round, and a spent budget parks the run.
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

const OLD = 'The design assumes 32 concurrent runs, but the host allows only 8.'
const NEW = 'The design assumes 8 concurrent runs, which is the host limit.'
const QUOTE = 'assumes 32 concurrent runs'

/** How the scripted checker answers its calls. */
type Mode = 'pass' | 'fail-once' | 'always-fail' | 'bad-json'

/** An adapter that plays both the workers and the checker. */
class CheckAdapter extends LlmAdapter {
  /** Every prompt the model was called with, in order. */
  readonly prompts: string[] = []
  private checks = 0

  constructor(private readonly mode: Mode) {
    super()
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model })
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const texts = (options.messages ?? [])
      .flatMap(message => typeof message.content === 'string'
        ? [message.content]
        : message.content.map(part => part.type === 'text' ? part.text : ''))
    // The task prompt is the JSON document; the system instruction rides along in
    // the same request, so take the first text that is the prompt itself.
    // Only the task and check prompts are JSON documents; the container's
    // "acknowledge" turn and the system reminder are ignored.
    const prompt = texts.find(text => text.trimStart().startsWith('{'))
    if (prompt !== undefined) this.prompts.push(prompt)
    const answer = prompt === undefined ? 'ready' : this.answerFor(prompt)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: answer }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: answer } }
    yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }

  private answerFor(prompt: string): string {
    if (prompt.includes('"rubric"')) {
      const call = this.checks
      this.checks += 1
      if (this.mode === 'bad-json') return 'I think it is probably fine.'
      if (this.mode === 'pass') return verdict(true)
      if (this.mode === 'fail-once' && call > 0) return verdict(true)
      return verdict(false)
    }
    if (prompt.includes('write a design')) {
      // Only the rerun test produces the corrected artifact; every other mode
      // keeps the original so a checker's evidence stays grounded.
      return this.mode === 'fail-once' && prompt.includes('"rework"') ? NEW : OLD
    }
    return 'built'
  }
}

/** One checker verdict, spelled the way the host requires. */
function verdict(pass: boolean): string {
  return pass
    ? JSON.stringify({ pass: true })
    : JSON.stringify({
      pass: false,
      cause: 'design-gap',
      evidence: { task: 'design', quote: QUOTE },
      reason: 'the capacity table is wrong',
    })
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

/** A shell executor that answers with a scripted sequence of exit codes. */
class FakeShell {
  readonly commands: string[] = []

  constructor(private readonly exits: readonly number[], private readonly stderr = '') {}

  resolve(request: unknown): unknown {
    return request
  }

  execute(request: unknown): Promise<{ result(): Promise<{
    exitCode: number
    timedOut: boolean
    aborted: boolean
    timeoutMs: number
    stdout: { text: string }
    stderr: { text: string }
  }> }> {
    const command = (request as { command?: string }).command ?? ''
    this.commands.push(command)
    const exitCode = this.exits[Math.min(this.commands.length - 1, this.exits.length - 1)] ?? 0
    return Promise.resolve({
      result: () => Promise.resolve({
        exitCode,
        timedOut: false,
        aborted: false,
        timeoutMs: 0,
        stdout: { text: '' },
        stderr: { text: this.stderr },
      }),
    })
  }
}

interface MountOptions {
  readonly allowScriptChecks?: boolean
  readonly shell?: FakeShell
}

interface Mounted {
  ctx: Context
  root: Agent
  service: PipelineService
  adapter: CheckAdapter
  dispose: () => Promise<void>
}

/**
 * Mount the plugin over a checker adapter.
 * @param mode - how the scripted checker answers.
 * @returns the mounted services.
 */
async function mount(mode: Mode, options: MountOptions = {}): Promise<Mounted> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-pipeline-check-'))
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, { agents: [] })
  if (ctx.get('workingDirectory') === undefined) await ctx.plugin(FixtureWorkingDirectory)
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(Storage)
  await ctx.plugin({ apply: storageJson, inject: ['storage'] }, { root: directory })
  await ctx.plugin({ apply: storageDomain, inject: ['storage'] }, { backend: 'json' })
  const adapter = new CheckAdapter(mode)
  if (options.shell !== undefined) ctx.provide('shell', options.shell as never)
  ctx.llm.registerAdapter(['scripted'], adapter)
  ctx.subagents.registerProvider({
    name: 'local',
    capabilities: NO_START_CAPABILITIES,
    inheritsParentContext: false,
    prepareContinuable: () => Promise.resolve({}),
  })
  const { agent: root } = await ctx.agents.create({
    sessionId: brandString<SessionId>(`check-root-${Math.random().toString(36).slice(2)}`),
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
    allowScriptChecks: options.allowScriptChecks ?? false,
    maxCheckReturns: 3,
    maxParallelChecks: 4,
    maxCheckTimeoutMs: 600_000,
  })
  const service = ctx.pipelines
  // The adapter records every prompt, which is how a test inspects what a task or
  // a checker was actually told.
  return { ctx, root, service, adapter, dispose: async () => { await ctx.fiber.dispose() } }
}

/**
 * Author the three-node fixture: a producer, its check, and a consumer.
 * @param service - the mounted service.
 * @returns the template id.
 */
async function createFixture(service: PipelineService): Promise<string> {
  const template = await service.createTemplate({
    name: 'checked-design',
    tasks: [
      { id: 'design', do: 'write a design', output: 'the design', depends_on: [] },
      {
        id: 'verify',
        depends_on: ['design'],
        checks: [{
          kind: 'model',
          rubric: 'Judge whether the design is implementable.',
          causes: [{ id: 'design-gap', when: 'the capacity plan is wrong', target: 'design' }],
        }],
        maxReturns: 1,
      },
      { id: 'build', do: 'use the design', depends_on: ['design', 'verify'] },
    ],
  })
  return template.id
}

/**
 * Poll one run until it settles or holds at a gate.
 * @param service - the mounted service.
 * @param agent - the caller.
 * @param runId - the run.
 * @returns the view at the moment it stopped moving.
 */
async function waitForRun(service: PipelineService, agent: Agent, runId: string): Promise<RunView> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const view = service.getRun(agent, runId)
    if ((view.gates ?? []).length > 0) return view
    if (view.status !== 'running') return view
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error(`run "${runId}" never settled`)
}

/** Author the script-check fixture: a producer, a command check, and a consumer. */
async function createScriptFixture(service: PipelineService): Promise<string> {
  const template = await service.createTemplate({
    name: 'script-checked',
    tasks: [
      { id: 'design', do: 'write a design', output: 'the design' },
      {
        id: 'verify',
        depends_on: ['design'],
        checks: [{ kind: 'script', run: 'pnpm test', onFail: { target: 'design', reason: 'the tests fail' } }],
        maxReturns: 2,
      },
      { id: 'build', do: 'use the design', depends_on: ['design', 'verify'] },
    ],
  })
  return template.id
}

describe('check nodes end to end', () => {
  it('passes the run, and the consumer sees the artifact rather than the verdict', async () => {
    const mounted = await mount('pass')
    try {
      const templateId = await createFixture(mounted.service)
      const started = await mounted.service.startRun(mounted.root, { templateId })
      const view = await waitForRun(mounted.service, mounted.root, started.runId)
      expect(view.status).toBe('succeeded')
      expect(view.tasks.find(task => task.id === 'build')?.status).toBe('done')

      const build = mounted.adapter.prompts.map(prompt => JSON.parse(prompt) as { do?: string; input?: { upstream?: Record<string, string> } })
        .find(prompt => prompt.do === 'use the design')
      expect(Object.keys(build?.input?.upstream ?? {})).toEqual(['design'])
      expect(build?.input?.upstream?.design).toBe(OLD)
    } finally {
      await mounted.dispose()
    }
  })

  it('returns the work, reruns the target in a new round, and re-checks it', async () => {
    const mounted = await mount('fail-once')
    try {
      const templateId = await createFixture(mounted.service)
      const started = await mounted.service.startRun(mounted.root, { templateId })
      const view = await waitForRun(mounted.service, mounted.root, started.runId)
      expect(view.status).toBe('succeeded')
      expect(view.tasks.find(task => task.id === 'design')?.round).toBe(2)

      // The consumer ran exactly once, after the check finally passed.
      expect(mounted.adapter.prompts.filter(prompt => prompt.includes('use the design'))).toHaveLength(1)
      // The design's second attempt was told what the checker rejected.
      const redesign = mounted.adapter.prompts
        .map(prompt => JSON.parse(prompt) as { do?: string; input?: { rework?: { feedback?: string } } })
        .filter(prompt => prompt.do === 'write a design')
        .at(-1)
      expect(redesign?.input?.rework?.feedback).toContain('the capacity table is wrong')
      // The check's second prompt carries the previous round as history.
      const checks = mounted.adapter.prompts.filter(prompt => prompt.includes('"rubric"'))
      expect(checks).toHaveLength(2)
      expect(checks[1]).toContain('"history"')
      expect(checks[1]).toContain('the capacity table is wrong')
    } finally {
      await mounted.dispose()
    }
  })

  it('parks a failing check for a person when its return budget is spent', async () => {
    const mounted = await mount('always-fail')
    try {
      const templateId = await createFixture(mounted.service)
      const started = await mounted.service.startRun(mounted.root, { templateId })
      const waiting = await waitForRun(mounted.service, mounted.root, started.runId)
      expect(waiting.status).toBe('awaiting_human')
      const verify = waiting.tasks.find(task => task.id === 'verify')
      expect(verify?.output).toContain('escalated to a person')

      await mounted.service.approveGate(mounted.root, { runId: started.runId, taskId: 'verify' })
      const settled = await waitForRun(mounted.service, mounted.root, started.runId)
      expect(settled.status).toBe('succeeded')
    } finally {
      await mounted.dispose()
    }
  })

  it('runs a script check, returns on non-zero, and passes once it exits zero', async () => {
    const shell = new FakeShell([1, 0], '1 test failed')
    const mounted = await mount('pass', { allowScriptChecks: true, shell })
    try {
      const templateId = await createScriptFixture(mounted.service)
      const started = await mounted.service.startRun(mounted.root, { templateId })
      const view = await waitForRun(mounted.service, mounted.root, started.runId)
      expect(view.status).toBe('succeeded')
      expect(view.tasks.find(task => task.id === 'design')?.round).toBe(2)
      expect(view.tasks.find(task => task.id === 'verify')?.status).toBe('done')
      expect(shell.commands).toEqual(['pnpm test', 'pnpm test'])
    } finally {
      await mounted.dispose()
    }
  })

  it('refuses a script check when the host has not enabled them', async () => {
    const mounted = await mount('pass')
    try {
      await expect(createScriptFixture(mounted.service)).rejects.toThrow(/script checks are disabled/)
    } finally {
      await mounted.dispose()
    }
  })

  it('fails the run when the checker produces no verdict, without returning work', async () => {
    const mounted = await mount('bad-json')
    try {
      const templateId = await createFixture(mounted.service)
      const started = await mounted.service.startRun(mounted.root, { templateId })
      const view = await waitForRun(mounted.service, mounted.root, started.runId)
      expect(view.status).toBe('failed')
      expect(view.tasks.find(task => task.id === 'design')?.round ?? 1).toBe(1)
      expect(view.tasks.find(task => task.id === 'verify')?.status).toBe('failed')
    } finally {
      await mounted.dispose()
    }
  })
})
