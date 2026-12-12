import { describe, expect, it } from 'vitest'
import { buildTemplateRecord, issueMessage, latestVersionAt, matchesFilter, taskDefinitionSchema, templateRecordSchema, templatesDomain, validateTemplate } from '../src/templates.ts'
import type { CheckSpec, ModelCheckSpec, TaskDefinition } from '../src/types.ts'

const task = (id: string, depends_on?: string[]): TaskDefinition => ({
  id,
  do: `work ${id}`,
  ...depends_on === undefined ? {} : { depends_on },
})

describe('validateTemplate', () => {
  it('accepts an acyclic graph', () => {
    expect(validateTemplate([task('a'), task('b', ['a']), task('c', ['a', 'b']), task('d')])).toEqual([])
  })

  it('rejects an empty task list', () => {
    expect(validateTemplate([]).join(' ')).toContain('at least one task')
  })

  it('rejects duplicate ids, naming both positions', () => {
    const violations = validateTemplate([task('a'), task('b'), task('a')])
    expect(violations).toHaveLength(1)
    expect(violations[0]).toContain('tasks[2].id: duplicate task id "a"')
    expect(violations[0]).toContain('tasks[0]')
  })

  it('rejects an unknown dependency at its path', () => {
    const violations = validateTemplate([task('a', ['missing'])])
    expect(violations[0]).toContain('tasks[0].depends_on[0]: unknown task "missing"')
  })

  it('suggests the nearest id for a typo', () => {
    const violations = validateTemplate([task('research'), task('draft', ['reserch'])])
    expect(violations[0]).toContain('did you mean "research"?')
  })

  it('rejects a self dependency', () => {
    expect(validateTemplate([task('a', ['a'])]).join(' ')).toContain('depends on itself')
  })

  it('rejects a cycle, printing the loop once', () => {
    const violations = validateTemplate([task('a', ['b']), task('b', ['c']), task('c', ['a'])])
    expect(violations).toHaveLength(1)
    expect(violations[0]).toContain('dependency cycle')
    expect(violations[0]).toContain('"a"')
  })

  it('reports every independent violation in one pass', () => {
    // The authoring loop fixes a whole list per revision, never one line at a time.
    const violations = validateTemplate([
      task('a', ['ghost']),
      task('b', ['b']),
      task('c', ['a']),
      task('a', ['c']),
    ])
    expect(violations.length).toBeGreaterThanOrEqual(3)
    expect(violations.join('\n')).toContain('unknown task "ghost"')
    expect(violations.join('\n')).toContain('depends on itself')
    expect(violations.join('\n')).toContain('duplicate task id')
  })
})

describe('issueMessage', () => {
  it('qualifies a root issue with the submitted object name', () => {
    expect(issueMessage('template', { path: [], message: 'must be an object' })).toBe('template: must be an object')
  })

  it('renders array indices as brackets', () => {
    expect(issueMessage('template', { path: ['tasks', 2, 'depends_on', 0], message: 'too small' }))
      .toBe('template.tasks[2].depends_on[0]: too small')
  })
})

describe('taskDefinitionSchema', () => {
  it('keeps a per-task model', () => {
    const parsed = taskDefinitionSchema.parse({ id: 'a', do: 'work', model: 'gpt-5-codex' })
    expect(parsed.model).toBe('gpt-5-codex')
  })

  it('rejects a blank model', () => {
    expect(() => taskDefinitionSchema.parse({ id: 'a', do: 'work', model: '  ' })).toThrow()
  })
})

describe('template schema generations', () => {
  const v1Record = {
    id: 'tpl-old',
    name: 'legacy',
    currentVersion: 1,
    versions: [{ version: 1, tasks: [{ id: 'a', do: 'work' }], createdAt: 1 }],
  }

  it('still reads a v1 row that predates defaults and the extra knobs', () => {
    const parsed = templateRecordSchema.parse(v1Record)
    expect(parsed.versions[0]?.defaults).toBeUndefined()
    expect(parsed.versions[0]?.tasks[0]?.model).toBeUndefined()
  })

  it('declares v8 while still accepting v1 through v7 rows', () => {
    // v8 adds the optional check node; every earlier row still reads.
    expect(templatesDomain.version).toBe(8)
    expect(templatesDomain.compatibleVersions).toEqual([1, 2, 3, 4, 5, 6, 7])
  })

  it('reads a row without lifecycle fields as a live template', () => {
    const parsed = templateRecordSchema.parse(v1Record)
    expect(parsed.archived).toBeUndefined()
    expect(parsed.updatedAt).toBeUndefined()
  })

  it('round-trips the archive flag', () => {
    const parsed = templateRecordSchema.parse({ ...v1Record, archived: true, updatedAt: 1_700_000_000_000 })
    expect(parsed.archived).toBe(true)
    expect(parsed.updatedAt).toBe(1_700_000_000_000)
  })

  it('accepts the new per-task knobs', () => {
    const parsed = templateRecordSchema.parse({
      ...v1Record,
      versions: [{
        version: 1,
        createdAt: 1,
        defaults: { provider: 'acp', model: 'm1', maxTokens: 500, agentPreset: 'coder', reasoningEffort: 'high' },
        tasks: [{
          id: 'a',
          do: 'work',
          agent: 'codex',
          model: 'm2',
          reasoningEffort: 'low',
          maxTokens: 100,
          agentPreset: 'planner',
        }],
      }],
    })
    expect(parsed.versions[0]?.defaults?.agentPreset).toBe('coder')
    expect(parsed.versions[0]?.tasks[0]?.maxTokens).toBe(100)
  })

  it('rejects a non-positive or absurd token cap', () => {
    for (const maxTokens of [0, -1, 1_000_001]) {
      expect(templateRecordSchema.safeParse({
        ...v1Record,
        versions: [{ version: 1, tasks: [{ id: 'a', do: 'work', maxTokens }], createdAt: 1 }],
      }).success).toBe(false)
    }
  })

  it('rejects an unknown default field', () => {
    expect(templateRecordSchema.safeParse({
      ...v1Record,
      versions: [{ version: 1, tasks: [{ id: 'a', do: 'work' }], createdAt: 1, defaults: { temperture: 1 } }],
    }).success).toBe(false)
  })
})

/** A stored template row, for the catalog-filter and ordering checks. */
const row = (overrides: Record<string, unknown> = {}) => templateRecordSchema.parse({
  id: 'tpl-a',
  name: 'tech-article',
  description: 'research, draft, review',
  currentVersion: 1,
  versions: [{ version: 1, tasks: [{ id: 'a', do: 'work' }], createdAt: 1_000 }],
  ...overrides,
})

describe('matchesFilter', () => {
  it('hides an archived template unless the filter asks for it', () => {
    const archived = row({ archived: true })
    expect(matchesFilter(archived, {})).toBe(false)
    expect(matchesFilter(archived, { includeArchived: true })).toBe(true)
  })

  it('keeps a live template', () => {
    expect(matchesFilter(row(), {})).toBe(true)
  })

  it('matches the query against name, description, and id, case-insensitively', () => {
    const live = row()
    expect(matchesFilter(live, { query: 'ARTICLE' })).toBe(true)
    expect(matchesFilter(live, { query: 'draft' })).toBe(true)
    expect(matchesFilter(live, { query: 'tpl-a' })).toBe(true)
    expect(matchesFilter(live, { query: 'omnihub' })).toBe(false)
  })

  it('treats a blank query as no filter', () => {
    expect(matchesFilter(row(), { query: '   ' })).toBe(true)
  })

  it('combines the query with the archive toggle', () => {
    const archived = row({ archived: true })
    expect(matchesFilter(archived, { query: 'article' })).toBe(false)
    expect(matchesFilter(archived, { query: 'article', includeArchived: true })).toBe(true)
  })
})

describe('latestVersionAt', () => {
  it('reports the newest version time across the history', () => {
    const record = row({
      currentVersion: 2,
      versions: [
        { version: 1, tasks: [{ id: 'a', do: 'work' }], createdAt: 1_000 },
        { version: 2, tasks: [{ id: 'a', do: 'work' }], createdAt: 5_000 },
      ],
    })
    expect(latestVersionAt(record)).toBe(5_000)
  })
})

describe('buildTemplateRecord', () => {
  const tasks = [{ id: 'b', do: 'new work' }]
  const existing = row({
    id: 'tpl-a',
    description: 'research, draft, review',
  })

  it('creates a first version for a new template', () => {
    const record = buildTemplateRecord(undefined, { name: 'fresh', tasks }, 'tpl-new', 9_000)
    expect(record.id).toBe('tpl-new')
    expect(record.currentVersion).toBe(1)
    expect(record.versions).toHaveLength(1)
    expect(record.updatedAt).toBe(9_000)
    expect(record.description).toBeUndefined()
  })

  it('appends the next version and keeps the id', () => {
    const record = buildTemplateRecord(existing, { name: 'tech-article', tasks }, 'tpl-ignored', 9_000)
    expect(record.id).toBe('tpl-a')
    expect(record.currentVersion).toBe(2)
    expect(record.versions.map(version => version.version)).toEqual([1, 2])
    expect(record.versions[1]?.tasks).toEqual(tasks)
  })

  it('keeps the stored description when the draft names none', () => {
    // Adding a version must not quietly edit the catalog entry.
    const record = buildTemplateRecord(existing, { name: 'tech-article', tasks }, 'x', 9_000)
    expect(record.description).toBe('research, draft, review')
  })

  it('overwrites the description when the draft names one', () => {
    const record = buildTemplateRecord(existing, { name: 'tech-article', description: 'new text', tasks }, 'x', 9_000)
    expect(record.description).toBe('new text')
  })

  it('preserves the archive flag across an append', () => {
    const archived = row({ archived: true })
    const record = buildTemplateRecord(archived, { name: 'tech-article', tasks }, 'x', 9_000)
    expect(record.archived).toBe(true)
  })

  it('stamps defaults onto the new version only', () => {
    const record = buildTemplateRecord(existing, { name: 'tech-article', tasks, defaults: { provider: 'spawn' } }, 'x', 9_000)
    expect(record.versions[1]?.defaults).toEqual({ provider: 'spawn' })
    expect(record.versions[0]?.defaults).toBeUndefined()
  })
})

describe('retry policy schema', () => {
  const withRetry = (retry: unknown) => ({
    id: 'tpl-retry',
    name: 'retried',
    currentVersion: 1,
    versions: [{
      version: 1,
      createdAt: 1,
      tasks: [{ id: 'a', do: 'work', retry }],
    }],
  })

  it('accepts a policy on a task and on the version defaults', () => {
    expect(templateRecordSchema.safeParse(withRetry({ maxAttempts: 3, backoffMs: 500 })).success).toBe(true)
    const shared = {
      ...withRetry(undefined),
      versions: [{
        version: 1,
        createdAt: 1,
        tasks: [{ id: 'a', do: 'work' }],
        defaults: { retry: { maxAttempts: 2, maxBackoffMs: 10_000 } },
      }],
    }
    expect(templateRecordSchema.safeParse(shared).success).toBe(true)
  })

  it('rejects a policy that reaches outside the schema\u2019s bounds', () => {
    expect(templateRecordSchema.safeParse(withRetry({ maxAttempts: 0 })).success).toBe(false)
    expect(templateRecordSchema.safeParse(withRetry({ maxAttempts: 99 })).success).toBe(false)
    expect(templateRecordSchema.safeParse(withRetry({ backoffMs: -1 })).success).toBe(false)
    expect(templateRecordSchema.safeParse(withRetry({ wait: 5 })).success).toBe(false)
  })

  it('stays readable for a version that authored no policy', () => {
    const parsed = templateRecordSchema.parse(withRetry(undefined))
    expect(parsed.versions[0]?.tasks[0]?.retry).toBeUndefined()
  })
})

describe('template references', () => {
  it('accepts a task that references another template instead of carrying a do', () => {
    const tasks: TaskDefinition[] = [
      { id: 'draft', do: 'write' },
      { id: 'check', subPipeline: { templateId: 'fact-check' }, depends_on: ['draft'] },
    ]
    expect(taskDefinitionSchema.parse(tasks[1] as TaskDefinition).subPipeline).toEqual({ templateId: 'fact-check' })
    expect(validateTemplate(tasks)).toEqual([])
  })

  it('rejects a task that declares both a do and a reference, or neither', () => {
    const both: TaskDefinition = { id: 'a', do: 'work', subPipeline: { templateId: 'b' } }
    expect(validateTemplate([both]).join(' ')).toContain('declare only one of `do`, `subPipeline`, or `checks`')
    const neither: TaskDefinition = { id: 'a' }
    expect(validateTemplate([neither]).join(' ')).toContain('needs a `do` instruction, a `subPipeline` reference, or `checks`')
  })

  it('rejects execution settings on a reference, naming the field', () => {
    const violations = validateTemplate([
      { id: 'check', subPipeline: { templateId: 'fact-check' }, retry: { maxAttempts: 2 }, human: true, owner: 'team' },
    ])
    const text = violations.join('\n')
    expect(text).toContain('sub-pipeline reference cannot set `retry`')
    expect(text).toContain('cannot set `human`')
    expect(text).toContain('cannot set `owner`')
  })

  it('stores a reference version only when pinned', () => {
    const parsed = taskDefinitionSchema.parse({ id: 'check', subPipeline: { templateId: 'fact-check' } })
    expect(parsed.subPipeline?.version).toBeUndefined()
    expect(() => taskDefinitionSchema.parse({ id: 'check', subPipeline: { templateId: 'fact-check', version: 0 } })).toThrow()
  })
})

describe('check nodes', () => {
  const modelCheck: CheckSpec = {
    kind: 'model',
    rubric: 'judge the design',
    causes: [{ id: 'design-gap', when: 'the capacity plan is wrong', target: 'design' }],
  }
  const checked = (overrides: Partial<TaskDefinition> = {}): TaskDefinition[] => [
    { id: 'design', do: 'write a design' },
    { id: 'verify', depends_on: ['design'], checks: [modelCheck], ...overrides },
  ]

  it('accepts a check node that judges its dependency', () => {
    expect(validateTemplate(checked())).toEqual([])
  })

  it('rejects a check node that also gates, outputs, or reads nothing', () => {
    expect(validateTemplate(checked({ human: true })).join(' ')).toContain('a check node cannot set `human`')
    expect(validateTemplate(checked({ output: 'a verdict' })).join(' ')).toContain('a check node cannot set `output`')
    expect(validateTemplate([
      { id: 'design', do: 'write a design' },
      { id: 'verify', checks: [modelCheck] },
    ]).join(' ')).toContain('a check node needs `depends_on`')
  })

  it('rejects a cause whose target is not one of the artifacts it reads', () => {
    const stray: ModelCheckSpec = {
      kind: 'model',
      rubric: 'judge',
      causes: [{ id: 'gap', when: 'somewhere else', target: 'requirements' }],
    }
    const violations = validateTemplate([
      { id: 'requirements', do: 'collect' },
      { id: 'design', do: 'write a design', depends_on: ['requirements'] },
      { id: 'verify', depends_on: ['design'], checks: [stray] },
    ])
    expect(violations.join(' ')).toContain('not one of this check\'s dependencies')
  })

  it('rejects duplicate cause ids', () => {
    const duplicated: ModelCheckSpec = {
      kind: 'model',
      rubric: 'judge',
      causes: [
        { id: 'gap', when: 'one', target: 'design' },
        { id: 'gap', when: 'two', target: 'design' },
      ],
    }
    expect(validateTemplate(checked({ checks: [duplicated] })).join(' ')).toContain('duplicate cause id "gap"')
  })

  it('rejects a check node that depends on another check node', () => {
    const violations = validateTemplate([
      { id: 'design', do: 'write a design' },
      { id: 'verify', depends_on: ['design'], checks: [modelCheck] },
      { id: 'verify2', depends_on: ['design', 'verify'], checks: [modelCheck] },
    ])
    expect(violations.join(' ')).toContain('cannot depend on another check node')
  })

  it('rejects a script check whose failure target is not an artifact it can read', () => {
    const violations = validateTemplate([
      { id: 'design', do: 'write a design' },
      { id: 'verify', depends_on: ['design'], checks: [{ kind: 'script', run: 'pnpm test', onFail: { target: 'build' } }] },
    ])
    expect(violations.join(' ')).toContain('onFail.target')
  })

  it('rejects runtime fields on the check node itself', () => {
    const violations = validateTemplate(checked({ model: 'm1' })).join(' ')
    expect(violations).toContain('a check node starts no child Session of its own')
    expect(violations).toContain('declare `model` on a model check inside `checks`')
  })

  it('rejects maxReturns outside a check node', () => {
    expect(validateTemplate([{ id: 'a', do: 'work', maxReturns: 2 }]).join(' ')).toContain('only a check node can return work')
  })
})
