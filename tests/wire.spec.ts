import { describe, expect, it } from 'vitest'
import {
  readIndexedRun,
  displayRunStatus,
  gatesOf,
  readPipelineView,
  readRunCatalog,
  readRunDetail,
  readTemplate,
  readTemplateCatalog,
  readTemplateDetail,
} from '../src/client/wire.ts'

const template = {
  id: 'tpl-1',
  name: 'tech-article',
  description: 'research, draft, review',
  currentVersion: 2,
  versions: [
    { version: 1, tasks: [{ id: 'research', do: 'Research', depends_on: [], output: 'notes' }], createdAt: 1_796_000_000_000 },
    {
      version: 2,
      tasks: [
        { id: 'research', do: 'Research', output: 'notes' },
        { id: 'draft', do: 'Draft', depends_on: ['research'], agent: 'acp', model: 'm1' },
      ],
    },
  ],
}

const run = {
  runId: 'run-1',
  sessionId: 'session-1',
  templateId: 'tpl-1',
  templateName: 'tech-article',
  templateVersion: 1,
  status: 'succeeded',
  startedAt: 1_796_000_000_000,
  endedAt: 1_796_000_010_000,
  params: { topic: 'cooling' },
  tasks: [
    { id: 'research', status: 'done', title: 'Research', depends_on: [], output: 'notes' },
    { id: 'draft', status: 'failed', depends_on: ['research'], agent: 'acp', error: 'boom' },
  ],
}

describe('readTemplateCatalog', () => {
  it('narrows every version of every template', () => {
    const templates = readTemplateCatalog({ templates: [template] })
    expect(templates).toHaveLength(1)
    expect(templates?.[0]?.versions.map(version => version.version)).toEqual([1, 2])
    expect(templates?.[0]?.versions[1]?.tasks[1]?.dependsOn).toEqual(['research'])
  })

  it('drops a template with no readable version but keeps its neighbours', () => {
    const templates = readTemplateCatalog({ templates: [template, { id: 'broken' }] })
    expect(templates?.map(item => item.id)).toEqual(['tpl-1'])
  })

  it('rejects a payload that is not a catalog', () => {
    expect(readTemplateCatalog(null)).toBeUndefined()
    expect(readTemplateCatalog({ templates: 'nope' })).toBeUndefined()
  })
})

describe('readTemplate', () => {
  it('keeps optional fields only when present', () => {
    const parsed = readTemplate({ id: 'tpl-1', name: 'x', currentVersion: 1, versions: [{ version: 1, tasks: [{ id: 'a', do: 'A' }] }] })
    expect(parsed?.description).toBeUndefined()
    expect(parsed?.versions[0]?.createdAt).toBeUndefined()
    expect(parsed?.versions[0]?.tasks[0]?.dependsOn).toEqual([])
  })
})

describe('readRunCatalog', () => {
  it('narrows a well-formed payload, edges included', () => {
    const runs = readRunCatalog({ runs: [run] })
    expect(runs).toHaveLength(1)
    expect(runs?.[0]?.tasks[1]?.dependsOn).toEqual(['research'])
    expect(runs?.[0]?.tasks[1]?.agent).toBe('acp')
    expect(runs?.[0]?.params).toEqual({ topic: 'cooling' })
  })

  it('defaults a missing template name to the template id', () => {
    const { templateName: _omitted, ...withoutName } = run
    expect(readRunCatalog({ runs: [withoutName] })?.[0]?.templateName).toBe('tpl-1')
  })

  it('drops a row whose status is unknown', () => {
    expect(readIndexedRun({ ...run, status: 'exploded' })).toBeUndefined()
  })

  it('drops a malformed row but keeps its neighbours', () => {
    const runs = readRunCatalog({ runs: [run, { runId: 'broken' }, { ...run, runId: 'run-2' }] })
    expect(runs?.map(item => item.runId)).toEqual(['run-1', 'run-2'])
  })

  it('reads a row written before edges were recorded', () => {
    const legacy = { ...run, tasks: [{ id: 'research', status: 'done' }] }
    expect(readRunCatalog({ runs: [legacy] })?.[0]?.tasks[0]?.dependsOn).toEqual([])
  })
})

describe('readTemplateDetail', () => {
  it('reads the template and its runs', () => {
    const detail = readTemplateDetail({ template, runs: [run] })
    expect(detail?.template.id).toBe('tpl-1')
    expect(detail?.runs).toHaveLength(1)
  })

  it('rejects a payload without a readable template', () => {
    expect(readTemplateDetail({ runs: [run] })).toBeUndefined()
  })
})

describe('readRunDetail', () => {
  it('reads a run the catalog recorded', () => {
    expect(readRunDetail({ run })?.run.runId).toBe('run-1')
  })

  it('keeps a run whose template is gone: the row names it already', () => {
    // The payload carries no template; the page shows the row's own name.
    expect(readRunDetail({ run, template: null })?.run.templateName).toBe('tech-article')
  })

  it('rejects a payload without a readable run', () => {
    expect(readRunDetail({ run: { runId: 'broken' } })).toBeUndefined()
  })
})

describe('readPipelineView', () => {
  it('reads the Session projection and normalizes edges', () => {
    const view = readPipelineView({
      runs: [{
        runId: 'run-1',
        templateId: 'tpl-1',
        templateVersion: 1,
        status: 'running',
        startedAt: 1,
        tasks: [{ id: 'a', status: 'in_progress', depends_on: ['b'] }],
      }],
    })
    expect(view?.runs[0]?.tasks[0]?.dependsOn).toEqual(['b'])
  })

  it('keeps the gate a run is holding, and the round each task is on', () => {
    const view = readPipelineView({
      runs: [{
        runId: 'run-1',
        templateId: 'tpl-1',
        templateVersion: 1,
        status: 'running',
        startedAt: 1,
        gates: [{ taskId: 'sign-off', title: 'Sign off', round: 2, targets: ['sign-off', 'design'] }],
        tasks: [
          { id: 'design', status: 'done', depends_on: [], round: 2 },
          { id: 'sign-off', status: 'awaiting_human', depends_on: ['design'], human: true, round: 2 },
        ],
      }],
    })
    expect(view?.runs[0]?.gates).toEqual([{
      taskId: 'sign-off',
      title: 'Sign off',
      round: 2,
      targets: ['sign-off', 'design'],
    }])
    expect(view?.runs[0]?.tasks[1]).toMatchObject({ status: 'awaiting_human', human: true, round: 2 })
  })

  it('drops a malformed gate instead of drawing a broken one', () => {
    const view = readPipelineView({
      runs: [{
        runId: 'run-1',
        templateId: 'tpl-1',
        templateVersion: 1,
        status: 'running',
        startedAt: 1,
        gates: [{ taskId: 'a' }, { round: 2 }],
        tasks: [],
      }],
    })
    // A gate with no round cannot be presented as one a person can settle.
    expect(view?.runs[0]?.gates).toBeUndefined()
  })

  it('rejects a value that is not the projection', () => {
    expect(readPipelineView(undefined)).toBeUndefined()
    expect(readPipelineView({ runs: 'nope' })).toBeUndefined()
  })
})

describe('resolved run configuration', () => {
  const withConfig = {
    ...run,
    config: {
      research: { provider: 'spawn', model: 'm1' },
      draft: { provider: 'spawn', model: 'm2', reasoningEffort: 'high', maxTokens: 900, agentPreset: 'coder' },
    },
    tasks: [
      { id: 'research', status: 'done', depends_on: [], agent: 'spawn', model: 'm1' },
      { id: 'draft', status: 'done', depends_on: ['research'], agent: 'spawn', model: 'm2', agentPreset: 'coder' },
    ],
  }

  it('reads the per-task resolution a run recorded', () => {
    const parsed = readRunCatalog({ runs: [withConfig] })?.[0]
    expect(parsed?.config?.draft).toEqual({
      provider: 'spawn',
      model: 'm2',
      reasoningEffort: 'high',
      maxTokens: 900,
      agentPreset: 'coder',
    })
  })

  it('reads the per-task model and preset the catalog kept', () => {
    const parsed = readRunCatalog({ runs: [withConfig] })?.[0]
    expect(parsed?.tasks[1]?.model).toBe('m2')
    expect(parsed?.tasks[1]?.agentPreset).toBe('coder')
  })

  it('omits the config entirely for a row written before resolutions existed', () => {
    const legacy = { ...run, tasks: [{ id: 'research', status: 'done', depends_on: [] }] }
    expect(readRunCatalog({ runs: [legacy] })?.[0]?.config).toBeUndefined()
  })

  it('drops an entry with no usable provider but keeps its neighbours', () => {
    const partial = { ...withConfig, config: { research: { provider: 'spawn' }, draft: { model: 'm2' } } }
    expect(readRunCatalog({ runs: [partial] })?.[0]?.config).toEqual({ research: { provider: 'spawn' } })
  })

  it('rejects a config that is not an object', () => {
    expect(readRunCatalog({ runs: [{ ...withConfig, config: 'nope' }] })?.[0]?.config).toBeUndefined()
  })
})

describe('the run state a view should draw', () => {
  const gated = (status: 'in_progress' | 'awaiting_human' | 'done') => [
    { id: 'design', status: 'done' as const, dependsOn: [] },
    { id: 'sign-off', status, dependsOn: ['design'], round: 2 },
    { id: 'build', status: 'pending' as const, dependsOn: ['sign-off'] },
  ]

  it('reports a run whose only unfinished work is a gate as waiting for a person', () => {
    expect(displayRunStatus('running', gated('awaiting_human'))).toBe('awaiting_human')
  })

  it('keeps reporting running while anything is still executing', () => {
    // A gate beside a live sibling: the run is working, and the gate is listed.
    expect(displayRunStatus('running', [
      ...gated('awaiting_human'),
      { id: 'other', status: 'in_progress' as const, dependsOn: [] },
    ])).toBe('running')
  })

  it('leaves every recorded terminal state alone', () => {
    for (const status of ['succeeded', 'failed', 'aborted'] as const) {
      expect(displayRunStatus(status, gated('awaiting_human'))).toBe(status)
    }
  })

  it('says running when no gate is open', () => {
    expect(displayRunStatus('running', gated('in_progress'))).toBe('running')
    expect(displayRunStatus('running', gated('done'))).toBe('running')
  })

  it('lists each gate with the tasks it can be sent back to, nearest first', () => {
    const gates = gatesOf([
      { id: 'a', status: 'done' as const, dependsOn: [], title: 'Architect it' },
      { id: 'b', status: 'done' as const, dependsOn: ['a'] },
      { id: 'c', status: 'awaiting_human' as const, dependsOn: ['b'], round: 2 },
    ])
    expect(gates).toEqual([{ taskId: 'c', round: 2, targets: ['c', 'b', 'a'] }])
  })

  it('finds no gate when nothing is waiting', () => {
    expect(gatesOf(gated('done'))).toEqual([])
  })
})

describe('the owner on the wire', () => {
  it('reads a declared owner from a projected task and ignores a blank one', () => {
    const view = readPipelineView({
      runs: [{
        runId: 'run-1',
        templateId: 'tpl-1',
        templateVersion: 1,
        status: 'running',
        startedAt: 1,
        tasks: [
          { id: 'a', status: 'done', depends_on: [], owner: '张三' },
          { id: 'b', status: 'pending', depends_on: ['a'], owner: '   ' },
        ],
      }],
    })
    expect(view?.runs[0]?.tasks[0]?.owner).toBe('张三')
    // Whitespace is not a person: an all-blank owner reads as undeclared rather
    // than drawing an empty label nobody can act on.
    expect(view?.runs[0]?.tasks[1]?.owner).toBeUndefined()
  })
})

describe('expansion payloads', () => {
  it('reads the spliced versions a run recorded', () => {
    const view = readRunDetail({
      run: {
        ...run,
        instances: [{ path: 'check', templateId: 'fact-check', templateName: 'fact-check', templateVersion: 3 }],
        tasks: [
          { id: 'draft', status: 'done', depends_on: [] },
          { id: 'check.extract', status: 'done', depends_on: ['draft'], instance: 'check' },
        ],
      },
    })
    expect(view?.run.instances).toEqual([{
      path: 'check',
      templateId: 'fact-check',
      templateName: 'fact-check',
      templateVersion: 3,
    }])
    expect(view?.run.tasks[1]?.instance).toBe('check')
  })

  it('reads a template task that references another template instead of carrying a do', () => {
    const view = readTemplate({
      ...template,
      versions: [{
        version: 1,
        tasks: [{ id: 'check', subPipeline: { templateId: 'fact-check', version: 2 }, depends_on: [] }],
      }],
    })
    expect(view?.versions[0]?.tasks[0]).toMatchObject({ id: 'check', subPipeline: { templateId: 'fact-check', version: 2 } })
    expect(view?.versions[0]?.tasks[0]?.do).toBeUndefined()
  })
})
