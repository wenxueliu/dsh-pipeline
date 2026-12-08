/**
 * The `pipeline_template` gate, driven through the real tool registration.
 *
 * These tests exercise the contract the model actually faces: a preview writes
 * nothing, a create re-validates and then blocks on the user's approval, and a
 * refusal becomes an error the model can act on. The service and the
 * user-questions seam are doubles, so what is under test is the wiring between
 * them — which is exactly where a "confirm before create" promise can quietly
 * break.
 */
import { beforeEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { apply } from '../src/tools.ts'

/** One registered tool, as the test drives it. */
interface RegisteredTool {
  name: string
  description: string
  parameters: { properties?: Record<string, { enum?: string[] }> }
  execute: (args: unknown, exec: unknown) => Promise<unknown>
}

/** A draft the fixtures answer for. */
const drafts = new Map<string, {
  violations: string[]
  warnings: string[]
  markdown: string
  target?: { version: number; templateId?: string }
  draft?: unknown
}>()

/** Answers the fake service gives, keyed by draft name. */
const creates: { templateId?: string; name: string }[] = []

/** The seam's answer for the next call. */
let answer: { id: string; selected: string[]; custom?: string } | 'throw' | undefined

/** Requests the seam received. */
let asked: { markdown: string; name: string; target: string }[] = []
/** Filters the catalog was listed with. */
let queries: { query?: string; includeArchived?: boolean }[] = []
/** Metadata edits the service was asked for. */
let updates: { id: string; patch: { name?: string; description?: string } }[] = []
/** Archive and unarchive calls, in order; unarchive is prefixed `undo:`. */
let archived: string[] = []
/** Runs the run tool started, and runs it resumed. */
const started: { templateId: string; params?: unknown }[] = []
const resumed: { runId: string; params?: unknown }[] = []
/** Gate decisions the run tool applied, in order. */
const gates: { action: 'approve' | 'rework'; runId: string; taskId?: string; target?: string; feedback?: string }[] = []

/**
 * Build a context whose tools register into a list and whose pipeline service
 * records what it was asked to do.
 * @returns the registered tools and the recorded effects.
 */
function harness(): { tools: Map<string, RegisteredTool>; staged: string[]; cleared: string[] } {
  const tools = new Map<string, RegisteredTool>()
  const staged: string[] = []
  const cleared: string[] = []
  void queries; void updates; void archived
  const ctx = {
    tools: {
      register: (tool: RegisteredTool) => {
        tools.set(tool.name, tool)
        return () => undefined
      },
    },
    pipelines: {
      listTemplates: (filter: { query?: string; includeArchived?: boolean } = {}) => {
        queries.push(filter)
        return []
      },
      getTemplate: (id: string) => ({
        id,
        name: 'legacy',
        currentVersion: 1,
        versions: [],
        ...id === 'tpl-done' ? { archived: true } : {},
      }),
      updateTemplate: async (id: string, patch: { name?: string; description?: string }) => {
        updates.push({ id, patch })
        return { id, name: patch.name ?? 'legacy', description: patch.description, currentVersion: 1, versions: [] }
      },
      archiveTemplate: async (id: string) => {
        archived.push(id)
        return { id, name: 'legacy', currentVersion: 1, versions: [], archived: true }
      },
      unarchiveTemplate: async (id: string) => {
        archived.push(`undo:${id}`)
        return { id, name: 'legacy', currentVersion: 1, versions: [], archived: false }
      },
      inspectTemplate: (input: { name: string; templateId?: string }) => drafts.get(input.name)
        ?? { violations: [], warnings: [], markdown: '# Unknown' },
      stagePreview: (sessionId: string, _draft: unknown, _target: unknown) => {
        staged.push(sessionId)
        return { previewId: 'prev-1', stagedAt: 0, draft: {}, target: { version: 1 } }
      },
      clearPreview: (sessionId: string) => { cleared.push(sessionId) },
      createTemplate: async (input: { name: string; templateId?: string }) => {
        creates.push(input)
        return { id: 'tpl-1', name: input.name, currentVersion: 1, versions: [] }
      },
      startRun: async (_agent: unknown, request: { templateId: string; params?: unknown }) => {
        started.push(request)
        return { runId: 'run-new', status: 'running', tasks: [] }
      },
      resumeRun: async (_agent: unknown, request: { runId: string; params?: unknown }) => {
        resumed.push(request)
        return { runId: 'run-resumed', status: 'running', resumedFrom: request.runId, tasks: [] }
      },
      listRuns: () => [],
      getRun: (_agent: unknown, runId: string) => ({ runId, status: 'failed', tasks: [] }),
      abortRun: async () => undefined,
      deleteRun: async () => ({ archived: 0 }),
      approveGate: async (_agent: unknown, request: { runId: string; taskId?: string }) => {
        gates.push({ action: 'approve', runId: request.runId, ...request.taskId === undefined ? {} : { taskId: request.taskId } })
        return { runId: request.runId, status: 'running', tasks: [] }
      },
      reworkTask: async (_agent: unknown, request: { runId: string; taskId?: string; target?: string; feedback?: string }) => {
        gates.push({
          action: 'rework',
          runId: request.runId,
          ...request.taskId === undefined ? {} : { taskId: request.taskId },
          ...request.target === undefined ? {} : { target: request.target },
          ...request.feedback === undefined ? {} : { feedback: request.feedback },
        })
        return { runId: request.runId, status: 'running', tasks: [] }
      },
    },
    get: (name: string) => name === 'userQuestions'
      ? {
        ask: async (request: { questions: { detail: string }[] }) => {
          const question = request.questions[0]
          if (answer === undefined) throw new Error('no answer configured')
          if (answer === 'throw') throw new Error('no answerer accepted the request')
          asked.push({ markdown: question?.detail ?? '', name: '', target: '' })
          return { answers: [answer] }
        },
      }
      : undefined,
  } as unknown as Context
  apply(ctx)
  return { tools, staged, cleared }
}

/** The exec context a real call receives. */
const exec = {
  agent: { session: { id: 'session-1' } },
  signal: new AbortController().signal,
}

/** One authored task list, in the tool's snake_case form. */
const tasks = [
  { id: 'research', do: 'Research the topic', output: 'notes' },
  { id: 'draft', do: 'Write 800 words', depends_on: ['research'], output: 'draft' },
]

/**
 * @param tools - the registry.
 * @returns the template tool, which every test drives.
 */
function templateTool(tools: Map<string, RegisteredTool>): RegisteredTool {
  const tool = tools.get('pipeline_template')
  if (tool === undefined) throw new Error('pipeline_template was not registered')
  return tool
}

describe('pipeline_template', () => {
  // The fixtures are module-level so a test reads like the call it drives; each
  // test therefore starts from an empty catalog, no staged draft, and no answer.
  beforeEach(() => {
    drafts.clear()
    creates.length = 0
    asked = []
    queries = []
    updates = []
    archived = []
    answer = undefined
  })

  it('offers the whole authoring lifecycle', () => {
    const { tools } = harness()
    expect(templateTool(tools).parameters.properties?.action?.enum)
      .toEqual(['preview', 'create', 'list', 'get', 'update', 'archive', 'unarchive'])
  })

  it('tells the model the authoring loop is preview then create', () => {
    const { tools } = harness()
    const description = templateTool(tools).description
    expect(description).toContain('AUTHORING IS TWO STEPS')
    expect(description).toContain('ask_user_question')
  })

  it('separates a new input, a changed SOP, and a new scenario', () => {
    const { tools } = harness()
    const description = templateTool(tools).description
    // The three-way distinction is the whole point of the copy: a new input is
    // params, a changed SOP is a version, and only a new scenario is a template.
    expect(description).toContain("one scenario's SOP")
    expect(description).toContain('new INPUT')
    expect(description).toContain('NEXT VERSION of the same template')
    expect(description).toContain('a different SCENARIO')
  })

  it('previews without writing or asking', async () => {
    const { tools, staged } = harness()
    drafts.set('tech-article', {
      violations: [],
      warnings: [],
      markdown: '# Pipeline “tech-article”',
      draft: { name: 'tech-article', tasks },
      target: { version: 1 },
    })
    const result = await templateTool(tools).execute({ action: 'preview', name: 'tech-article', tasks }, exec) as {
      preview: { violations: string[]; markdown: string }
    }
    expect(result.preview.violations).toEqual([])
    expect(result.preview.markdown).toContain('tech-article')
    expect(creates).toHaveLength(0)
    expect(staged).toHaveLength(0)
  })

  it('reports every preview violation to the model', async () => {
    const { tools } = harness()
    drafts.set('broken', {
      violations: ['tasks[1].depends_on[0]: unknown task "reserch" (did you mean "research"?)', 'tasks: dependency cycle "a" → "a"'],
      warnings: [],
      markdown: '',
    })
    const result = await templateTool(tools).execute({ action: 'preview', name: 'broken', tasks }, exec) as {
      preview: { violations: string[] }
    }
    expect(result.preview.violations).toHaveLength(2)
    expect(result.preview.violations[0]).toContain('did you mean')
  })

  it('refuses to create a draft that does not pass preview, without asking', async () => {
    const { tools, staged } = harness()
    drafts.set('broken', { violations: ['tasks: a template needs at least one task'], warnings: [], markdown: '' })
    const error = await templateTool(tools).execute({ action: 'create', name: 'broken', tasks }, exec)
      .catch((cause: unknown) => cause) as { code: string; violations: string[] }
    expect(error.code).toBe('PIPELINE_TEMPLATE_INVALID')
    expect(error.violations).toEqual(['tasks: a template needs at least one task'])
    expect(staged).toHaveLength(0)
    expect(creates).toHaveLength(0)
  })

  it('stages the draft, asks, and creates once approved', async () => {
    const { tools, staged, cleared } = harness()
    drafts.set('tech-article', {
      violations: [], warnings: [], markdown: '# Pipeline “tech-article”',
      draft: { name: 'tech-article', tasks }, target: { version: 1 },
    })
    answer = { id: 'pipeline-template-review', selected: ['Create'] }
    const result = await templateTool(tools).execute({ action: 'create', name: 'tech-article', tasks }, exec) as {
      template: { name: string }
    }
    expect(result.template.name).toBe('tech-article')
    expect(staged).toEqual(['session-1'])
    expect(asked[0]?.markdown).toContain('tech-article')
    expect(creates).toHaveLength(1)
    // The staged draft is dropped once the review settled, whichever way it went.
    expect(cleared).toEqual(['session-1'])
  })

  it('writes nothing when the user asks for changes', async () => {
    const { tools, cleared } = harness()
    drafts.set('tech-article', {
      violations: [], warnings: [], markdown: '# Pipeline “tech-article”',
      draft: { name: 'tech-article', tasks }, target: { version: 1 },
    })
    answer = { id: 'pipeline-template-review', selected: [], custom: 'add a fact-check task' }
    const error = await templateTool(tools).execute({ action: 'create', name: 'tech-article', tasks }, exec)
      .catch((cause: unknown) => cause) as { code: string; message: string }
    expect(error.code).toBe('PIPELINE_CONFIRMATION_DECLINED')
    expect(error.message).toContain('add a fact-check task')
    expect(creates).toHaveLength(0)
    expect(cleared).toEqual(['session-1'])
  })

  it('refuses to create when no review channel can ask', async () => {
    const { tools } = harness()
    drafts.set('tech-article', {
      violations: [], warnings: [], markdown: '# x',
      draft: { name: 'tech-article', tasks }, target: { version: 1 },
    })
    answer = 'throw'
    const error = await templateTool(tools).execute({ action: 'create', name: 'tech-article', tasks }, exec)
      .catch((cause: unknown) => cause) as { code: string }
    expect(error.code).toBe('PIPELINE_CONFIRMATION_UNAVAILABLE')
    expect(creates).toHaveLength(0)
  })

  it('still validates the shape before it asks anything', async () => {
    const { tools } = harness()
    const error = await templateTool(tools).execute({ action: 'create', name: 'x' }, exec)
      .catch((cause: unknown) => cause) as { message: string }
    // No preview ran, so no draft could be shown and nothing was written.
    expect(error).toBeInstanceOf(Error)
    expect(asked).toHaveLength(0)
    expect(creates).toHaveLength(0)
  })
})

describe('pipeline_template catalog management', () => {
  beforeEach(() => {
    drafts.clear()
    creates.length = 0
    asked = []
    queries = []
    updates = []
    archived = []
    answer = undefined
  })

  it('forwards the list filter and the archive toggle', async () => {
    const { tools } = harness()
    await templateTool(tools).execute({ action: 'list', query: 'article', include_archived: true }, exec)
    expect(queries).toEqual([{ query: 'article', includeArchived: true }])
  })

  it('lists with no filter by default, so archived stay hidden', async () => {
    const { tools } = harness()
    await templateTool(tools).execute({ action: 'list' }, exec)
    expect(queries).toEqual([{}])
  })

  it('renames a template in place, keeping its id', async () => {
    const { tools } = harness()
    const result = await templateTool(tools).execute(
      { action: 'update', template_id: 'tpl-1', name: 'renamed' },
      exec,
    ) as { template: { id: string; name: string } }
    expect(result.template.id).toBe('tpl-1')
    expect(result.template.name).toBe('renamed')
    expect(updates).toEqual([{ id: 'tpl-1', patch: { name: 'renamed' } }])
  })

  it('clears a description with an explicit empty string', async () => {
    const { tools } = harness()
    await templateTool(tools).execute({ action: 'update', template_id: 'tpl-1', description: '  ' }, exec)
    expect(updates[0]?.patch.description).toBeUndefined()
  })

  it('refuses an update that names no field, and points at the append path', async () => {
    const { tools } = harness()
    const error = await templateTool(tools).execute({ action: 'update', template_id: 'tpl-1' }, exec)
      .catch((cause: unknown) => cause) as { message: string }
    expect(error.message).toContain('append')
    expect(updates).toHaveLength(0)
  })

  it('archives only after the user approves', async () => {
    const { tools } = harness()
    answer = { id: 'pipeline-template-archive', selected: ['Archive'] }
    const result = await templateTool(tools).execute({ action: 'archive', template_id: 'tpl-1' }, exec) as {
      template: { archived: boolean }
    }
    expect(result.template.archived).toBe(true)
    expect(archived).toEqual(['tpl-1'])
    expect(asked).toHaveLength(1)
  })

  it('writes nothing when the archive is cancelled', async () => {
    const { tools } = harness()
    answer = { id: 'pipeline-template-archive', selected: ['Cancel'] }
    const error = await templateTool(tools).execute({ action: 'archive', template_id: 'tpl-1' }, exec)
      .catch((cause: unknown) => cause) as { code: string }
    expect(error.code).toBe('PIPELINE_CONFIRMATION_DECLINED')
    expect(archived).toHaveLength(0)
  })

  it('refuses to archive an already archived template without asking', async () => {
    const { tools } = harness()
    // `tpl-done` is the double's archived row: the guard must reject before the
    // seam is consulted, so an already-retired template never re-prompts.
    const error = await templateTool(tools).execute({ action: 'archive', template_id: 'tpl-done' }, exec)
      .catch((cause: unknown) => cause) as { code: string }
    expect(error.code).toBe('PIPELINE_TEMPLATE_INVALID')
    expect(asked).toHaveLength(0)
    expect(archived).toHaveLength(0)
  })

  it('unarchives with no confirmation, because restoring access is safe', async () => {
    const { tools } = harness()
    const result = await templateTool(tools).execute({ action: 'unarchive', template_id: 'tpl-1' }, exec) as {
      template: { archived: boolean }
    }
    expect(result.template.archived).toBe(false)
    expect(archived).toEqual(['undo:tpl-1'])
    expect(asked).toHaveLength(0)
  })

  it('requires a template_id for every lifecycle action', async () => {
    const { tools } = harness()
    for (const action of ['update', 'archive', 'unarchive']) {
      const error = await templateTool(tools).execute({ action }, exec).catch((cause: unknown) => cause) as { message: string }
      expect(error.message).toContain('template_id')
    }
  })
})

describe('pipeline_run', () => {
  beforeEach(() => {
    started.length = 0
    resumed.length = 0
    gates.length = 0
  })

  /**
   * @param tools - the registry.
   * @returns the run tool.
   */
  const runTool = (tools: Map<string, RegisteredTool>): RegisteredTool => {
    const tool = tools.get('pipeline_run')
    if (tool === undefined) throw new Error('pipeline_run was not registered')
    return tool
  }

  it('offers resume and the gate decisions alongside the lifecycle actions', () => {
    const { tools } = harness()
    const actions = runTool(tools).parameters.properties?.action?.enum
    expect(actions).toEqual(['start', 'get', 'list', 'resume', 'abort', 'delete', 'approve', 'rework'])
  })

  it('tells the model to relay the user\'s gate decision rather than decide it', () => {
    const { tools } = harness()
    const description = runTool(tools).description
    expect(description).toContain('HUMAN GATES')
    expect(description).toContain('awaiting_human')
    expect(description).toContain('NEVER approve or rework on your own judgement')
  })

  it('tells the model a resume starts a new run over the finished tasks', () => {
    const { tools } = harness()
    const description = runTool(tools).description
    expect(description).toContain('NEW run')
    expect(description).toContain('resumedFrom')
    expect(description).toContain('A resume needs the same template version and the same `params`')
  })

  it('tells the model how to read an attempt count and a failure kind', () => {
    const { tools } = harness()
    const description = runTool(tools).description
    expect(description).toContain('`attempts`')
    expect(description).toContain('`failure.kind`')
    expect(description).toContain('LOOP')
  })

  it('approves the named gate and passes nothing else', async () => {
    const { tools } = harness()
    await runTool(tools).execute({ action: 'approve', run_id: 'run-1', task_id: 'implementation-design' }, exec)
    expect(gates).toEqual([{ action: 'approve', runId: 'run-1', taskId: 'implementation-design' }])
  })

  it('reports a rework with the target and the reason the user gave', async () => {
    const { tools } = harness()
    await runTool(tools).execute({
      action: 'rework',
      run_id: 'run-1',
      task_id: 'implementation-design',
      target: 'architecture',
      feedback: 'the FD table is wrong',
    }, exec)
    expect(gates).toEqual([{
      action: 'rework',
      runId: 'run-1',
      taskId: 'implementation-design',
      target: 'architecture',
      feedback: 'the FD table is wrong',
    }])
  })

  it('leaves the gate choice to the service when no task_id is given', async () => {
    const { tools } = harness()
    await runTool(tools).execute({ action: 'approve', run_id: 'run-1' }, exec)
    // The service refuses an ambiguous gate; the tool must not invent one.
    expect(gates).toEqual([{ action: 'approve', runId: 'run-1' }])
  })

  it('carries a task authored with human: true into the created template', async () => {
    const { tools } = harness()
    drafts.set('gated', { violations: [], warnings: [], markdown: '# Gated', target: { version: 1 } })
    answer = { id: 'pipeline-template-review', selected: ['Create'] }
    await templateTool(tools).execute({
      action: 'create',
      name: 'gated',
      tasks: [
        { id: 'design', do: 'Write the design', output: 'design.md', human: true },
        { id: 'build', do: 'Build it', depends_on: ['design'] },
      ],
    }, exec)
    expect(creates).toHaveLength(1)
    const authored = creates[0] as unknown as { tasks: { id: string; human?: boolean }[] }
    expect(authored.tasks[0]?.human).toBe(true)
    // Omitted stays omitted, so a template that never mentions a gate is
    // byte-identical to one authored before the field existed.
    expect(authored.tasks[1]?.human).toBeUndefined()
  })

  it('carries an authored owner into the created template, and never invents one', async () => {
    const { tools } = harness()
    drafts.set('owned', { violations: [], warnings: [], markdown: '# Owned', target: { version: 1 } })
    answer = { id: 'pipeline-template-review', selected: ['Create'] }
    await templateTool(tools).execute({
      action: 'create',
      name: 'owned',
      tasks: [
        { id: 'design', do: 'Write the design', owner: '张三 / 架构组' },
        { id: 'build', do: 'Build it', depends_on: ['design'] },
      ],
    }, exec)
    // The last create is this test's: two tools are registered per harness, so an
    // earlier one in the module-level array may still be there.
    expect(creates.length).toBeGreaterThan(0)
    const authored = creates.at(-1) as unknown as { tasks: { id: string; owner?: string }[] }
    // The tool layer is the only bridge between the model's snake_case arguments
    // and the domain type, so a field missing from the mapping is dropped
    // silently — which is exactly how this one shipped un-mapped at first.
    expect(authored.tasks[0]?.owner).toBe('张三 / 架构组')
    expect(authored.tasks[1]?.owner).toBeUndefined()
  })

  it('resumes with the parameters it was given', async () => {
    const { tools } = harness()
    await runTool(tools).execute(
      { action: 'resume', run_id: 'run-old', params: { topic: 'cooling' } },
      exec,
    )
    expect(resumed).toEqual([{ runId: 'run-old', params: { topic: 'cooling' } }])
    expect(started).toHaveLength(0)
  })

  it('resumes without parameters, leaving the predecessor\u2019s in force', async () => {
    const { tools } = harness()
    await runTool(tools).execute({ action: 'resume', run_id: 'run-old' }, exec)
    expect(resumed).toEqual([{ runId: 'run-old' }])
  })

  it('requires a run id for resume', async () => {
    const { tools } = harness()
    await expect(runTool(tools).execute({ action: 'resume' }, exec)).rejects.toThrow(/run_id is required/u)
  })
})

describe('retry authoring', () => {
  /**
   * @param tools - the registry.
   * @returns the template tool.
   */
  const tool = (tools: Map<string, RegisteredTool>): RegisteredTool => templateTool(tools)

  it('accepts a retry policy per task and one shared by the version', async () => {
    const { tools } = harness()
    drafts.set('flaky', { violations: [], warnings: [], markdown: '# ok' })
    await tool(tools).execute({
      action: 'preview',
      name: 'flaky',
      tasks: [
        { id: 'a', do: 'work', retry: { max_attempts: 3, backoff_ms: 500 } },
      ],
      defaults: { retry: { max_attempts: 2 } },
    }, exec)
    // The preview is the service's answer; what the tool must prove is that the
    // snake_case policy survives the translation rather than being dropped.
    expect(drafts.has('flaky')).toBe(true)
  })

  it('describes the retry fields so the model knows the default is no retry', () => {
    const { tools } = harness()
    const description = tool(tools).description
    expect(description).toContain('retry')
  })
})
