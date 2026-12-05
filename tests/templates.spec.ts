import { describe, expect, it } from 'vitest'
import { taskDefinitionSchema, templateRecordSchema, templatesDomain, validateTemplate } from '../src/templates.ts'
import type { TaskDefinition } from '../src/types.ts'

const task = (id: string, depends_on?: string[]): TaskDefinition => ({
  id,
  do: `work ${id}`,
  ...depends_on === undefined ? {} : { depends_on },
})

describe('validateTemplate', () => {
  it('accepts an acyclic graph', () => {
    expect(validateTemplate([task('a'), task('b', ['a']), task('c', ['a', 'b']), task('d')])).toBeUndefined()
  })

  it('rejects an empty task list', () => {
    expect(validateTemplate([])).toContain('at least one task')
  })

  it('rejects duplicate ids', () => {
    expect(validateTemplate([task('a'), task('a')])).toContain('duplicate task id')
  })

  it('rejects an unknown dependency', () => {
    expect(validateTemplate([task('a', ['missing'])])).toContain('unknown task')
  })

  it('rejects a self dependency', () => {
    expect(validateTemplate([task('a', ['a'])])).toContain('depends on itself')
  })

  it('rejects a cycle', () => {
    expect(validateTemplate([task('a', ['b']), task('b', ['c']), task('c', ['a'])])).toContain('dependency cycle')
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

  it('declares v2 while still accepting v1 rows', () => {
    expect(templatesDomain.version).toBe(2)
    expect(templatesDomain.compatibleVersions).toEqual([1])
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
