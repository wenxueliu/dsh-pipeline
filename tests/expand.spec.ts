import { describe, expect, it } from 'vitest'
import { expandVersion, rehydrateExpansion } from '../src/expand.ts'
import { renderTaskPrompt } from '../src/prompt.ts'
import type { TemplateRecord, TemplateVersion } from '../src/templates.ts'
import type { TaskDefinition } from '../src/types.ts'

const LIMITS = { maxDepth: 3, maxTasks: 128 }

/** Build one stored template row with a single version. */
function template(id: string, tasks: TaskDefinition[], options: { version?: number; archived?: boolean } = {}): TemplateRecord {
  const version = options.version ?? 1
  return {
    id,
    name: id,
    versions: [{ version, tasks, createdAt: 0 }],
    currentVersion: version,
    ...options.archived === true ? { archived: true } : {},
  }
}

/** The catalog those templates make. */
function catalog(...rows: TemplateRecord[]): (id: string) => TemplateRecord | undefined {
  const map = new Map(rows.map(row => [row.id, row]))
  return id => map.get(id)
}

/** Expand a template from the catalog. */
function expand(root: TemplateRecord, rows: readonly TemplateRecord[]) {
  const version = root.versions.find(item => item.version === root.currentVersion) as TemplateVersion
  return expandVersion(root, version, catalog(...rows), LIMITS)
}

const task = (id: string, extra: Partial<TaskDefinition> = {}): TaskDefinition => ({ id, do: `work ${id}`, ...extra })

/** The definition of one expanded task, or a failed expectation. */
function definitionOf(result: ReturnType<typeof expand>, id: string): TaskDefinition {
  if (!result.ok) throw new Error(result.violations.join('; '))
  const found = result.tasks.find(item => item.definition.id === id)
  if (found === undefined) throw new Error(`no expanded task ${id}: ${result.tasks.map(item => item.definition.id).join(', ')}`)
  return found.definition
}

describe('expandVersion', () => {
  it('leaves a template without references untouched', () => {
    const root = template('plain', [task('a'), task('b', { depends_on: ['a'] })])
    const result = expand(root, [root])
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.tasks.map(item => item.definition.id)).toEqual(['a', 'b'])
    expect(result.instances).toEqual([])
    expect(result.snapshot).toBeUndefined()
  })

  it('qualifies a check node\'s declared targets with the instance path', () => {
    const verification = template('verify-template', [
      task('draft'),
      {
        id: 'verify',
        depends_on: ['draft'],
        checks: [{ kind: 'model', rubric: 'judge', causes: [{ id: 'gap', when: 'wrong', target: 'draft' }] }],
      },
    ])
    const root = template('article', [
      task('research'),
      { id: 'check', subPipeline: { templateId: 'verify-template' }, depends_on: ['research'] },
    ])
    const result = expand(root, [root, verification])
    expect(result.ok).toBe(true)
    const verify = definitionOf(result, 'check.verify')
    const first = verify.checks?.[0]
    expect(first?.kind).toBe('model')
    if (first?.kind !== 'model') return
    expect(first.causes[0]?.target).toBe('check.draft')
  })

  it('splices a referenced version in under qualified ids and rewires the edges', () => {
    const check = template('fact-check', [task('extract'), task('verify', { depends_on: ['extract'] })])
    const root = template('article', [
      task('research'),
      task('draft', { depends_on: ['research'] }),
      { id: 'check', subPipeline: { templateId: 'fact-check' }, depends_on: ['draft'] },
      task('publish', { depends_on: ['check'] }),
    ])
    const result = expand(root, [root, check])
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.tasks.map(item => item.definition.id)).toEqual([
      'research',
      'draft',
      'check.extract',
      'check.verify',
      'publish',
    ])
    expect(definitionOf(result, 'check.extract').depends_on).toEqual(['draft'])
    expect(definitionOf(result, 'check.extract').entryFrom).toEqual(['draft'])
    expect(definitionOf(result, 'check.extract').upstreamNames).toEqual({ draft: 'draft' })
    expect(definitionOf(result, 'check.verify').depends_on).toEqual(['check.extract'])
    expect(definitionOf(result, 'check.verify').upstreamNames).toEqual({ 'check.extract': 'extract' })
    expect(definitionOf(result, 'publish').depends_on).toEqual(['check.verify'])
    expect(definitionOf(result, 'publish').upstreamNames).toEqual({ 'check.verify': 'verify' })
    expect(result.instances.map(instance => instance.path)).toEqual(['check'])
    expect(result.snapshot?.instances).toEqual([
      { path: 'check', templateId: 'fact-check', templateName: 'fact-check', templateVersion: 1 },
    ])
  })

  it('publishes several dependencies as one entry map', () => {
    const check = template('fact-check', [task('judge')])
    const root = template('article', [
      task('research'),
      task('draft', { depends_on: ['research'] }),
      { id: 'check', subPipeline: { templateId: 'fact-check' }, depends_on: ['research', 'draft'] },
    ])
    const result = expand(root, [root, check])
    const judge = definitionOf(result, 'check.judge')
    expect(judge.depends_on).toEqual(['research', 'draft'])
    expect(judge.entryFrom).toEqual(['research', 'draft'])
    const prompt = JSON.parse(renderTaskPrompt(judge, { topic: 'x' }, new Map([['research', 'R'], ['draft', 'D']]))) as {
      input: { entry: Record<string, string>; upstream: Record<string, string> }
    }
    expect(prompt.input.entry).toEqual({ research: 'R', draft: 'D' })
    expect(prompt.input.upstream).toEqual({ research: 'R', draft: 'D' })
  })

  it('publishes a single dependency as the entry text', () => {
    const check = template('fact-check', [task('judge')])
    const root = template('article', [task('draft'), { id: 'check', subPipeline: { templateId: 'fact-check' }, depends_on: ['draft'] }])
    const judge = definitionOf(expand(root, [root, check]), 'check.judge')
    const prompt = JSON.parse(renderTaskPrompt(judge, undefined, new Map([['draft', 'D']]))) as {
      input: { entry: string }
    }
    expect(prompt.input.entry).toBe('D')
  })

  it('expands a reference nested inside a referenced template', () => {
    const deep = template('deep', [task('one')])
    const middle = template('middle', [
      { id: 'deep', subPipeline: { templateId: 'deep' } },
      task('two', { depends_on: ['deep'] }),
    ])
    const root = template('root', [task('a'), { id: 'mid', subPipeline: { templateId: 'middle' }, depends_on: ['a'] }])
    const result = expand(root, [root, middle, deep])
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.tasks.map(item => item.definition.id)).toEqual(['a', 'mid.deep.one', 'mid.two'])
    expect(definitionOf(result, 'mid.deep.one').depends_on).toEqual(['a'])
    expect(definitionOf(result, 'mid.deep.one').entryFrom).toEqual(['a'])
    expect(definitionOf(result, 'mid.two').depends_on).toEqual(['mid.deep.one'])
  })

  it('gives two references to the same template distinct instances', () => {
    const check = template('fact-check', [task('judge')])
    const root = template('two-checks', [
      task('a'),
      task('b'),
      { id: 'left', subPipeline: { templateId: 'fact-check' }, depends_on: ['a'] },
      { id: 'right', subPipeline: { templateId: 'fact-check' }, depends_on: ['b'] },
    ])
    const result = expand(root, [root, check])
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.tasks.map(item => item.definition.id)).toEqual(['a', 'b', 'left.judge', 'right.judge'])
    expect(definitionOf(result, 'left.judge').depends_on).toEqual(['a'])
    expect(definitionOf(result, 'right.judge').depends_on).toEqual(['b'])
  })

  it('refuses a reference cycle', () => {
    const a = template('a', [{ id: 'to-b', subPipeline: { templateId: 'b' } }])
    const b = template('b', [{ id: 'to-a', subPipeline: { templateId: 'a' } }])
    const result = expand(a, [a, b])
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.violations.join(' ')).toContain('reference cycle "a" → "b" → "a"')
  })

  it('refuses a reference to itself', () => {
    const a = template('a', [{ id: 'self', subPipeline: { templateId: 'a' } }])
    const result = expand(a, [a])
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.violations.join(' ')).toContain('reference cycle')
  })

  it('refuses an unknown, archived, or missing-version target', () => {
    const archived = template('old', [task('x')], { archived: true })
    const live = template('live', [task('x')])
    const root = template('root', [
      { id: 'missing', subPipeline: { templateId: 'nope' } },
      { id: 'archived', subPipeline: { templateId: 'old' } },
      { id: 'version', subPipeline: { templateId: 'live', version: 7 } },
    ])
    const result = expand(root, [root, archived, live])
    expect(result.ok).toBe(false)
    if (result.ok) return
    const text = result.violations.join('\n')
    expect(text).toContain('unknown pipeline template "nope"')
    expect(text).toContain('is archived')
    expect(text).toContain('has no version 7')
  })

  it('enforces the nesting depth limit', () => {
    const deep = template('deep', [task('one')])
    const middle = template('middle', [{ id: 'deep', subPipeline: { templateId: 'deep' } }])
    const root = template('root', [{ id: 'mid', subPipeline: { templateId: 'middle' } }])
    const result = expandVersion(
      root,
      root.versions[0] as TemplateVersion,
      catalog(root, middle, deep),
      { maxDepth: 1, maxTasks: 128 },
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.violations.join(' ')).toContain('maxNestedDepth 1')
  })

  it('enforces the expanded task budget', () => {
    const big = template('big', [task('a'), task('b'), task('c')])
    const root = template('root', [{ id: 'big', subPipeline: { templateId: 'big' } }])
    const result = expandVersion(root, root.versions[0] as TemplateVersion, catalog(root, big), { maxDepth: 3, maxTasks: 2 })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.violations.join(' ')).toContain('exceeding maxExpandedTasks 2')
  })

  it('refuses an id collision between an authored id and a qualified one', () => {
    const check = template('fact-check', [task('extract')])
    const root = template('root', [
      { id: 'check', subPipeline: { templateId: 'fact-check' } },
      task('check.extract'),
    ])
    const result = expand(root, [root, check])
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.violations.join(' ')).toContain('collides after expansion')
  })

  it('pins an unpinned reference to the served version at expansion time', () => {
    const check: TemplateRecord = {
      id: 'fact-check',
      name: 'fact-check',
      versions: [
        { version: 1, tasks: [task('one')], createdAt: 0 },
        { version: 2, tasks: [task('two')], createdAt: 1 },
      ],
      currentVersion: 2,
    }
    const root = template('root', [{ id: 'check', subPipeline: { templateId: 'fact-check' } }])
    const result = expand(root, [root, check])
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.instances[0]?.templateVersion).toBe(2)
    expect(result.tasks.map(item => item.definition.id)).toEqual(['check.two'])
  })
})

describe('rehydrateExpansion', () => {
  it('rebuilds the recorded graph without asking the catalog to expand again', () => {
    const check = template('fact-check', [task('extract'), task('verify', { depends_on: ['extract'] })])
    const root = template('article', [
      task('draft'),
      { id: 'check', subPipeline: { templateId: 'fact-check' }, depends_on: ['draft'] },
      task('publish', { depends_on: ['check'] }),
    ])
    const expanded = expand(root, [root, check])
    expect(expanded.ok).toBe(true)
    if (!expanded.ok || expanded.snapshot === undefined) throw new Error('expected a snapshot')
    const rebuilt = rehydrateExpansion(expanded.snapshot, catalog(root, check))
    expect(rebuilt.ok).toBe(true)
    if (!rebuilt.ok) return
    expect(rebuilt.tasks.map(item => item.definition.id)).toEqual(expanded.tasks.map(item => item.definition.id))
    expect(rebuilt.tasks.map(item => item.definition.depends_on)).toEqual(expanded.tasks.map(item => item.definition.depends_on))
    expect(rebuilt.instances.map(instance => instance.templateVersion)).toEqual([1])
  })

  it('refuses a snapshot whose template version is gone', () => {
    const check = template('fact-check', [task('one')])
    const root = template('root', [{ id: 'check', subPipeline: { templateId: 'fact-check' } }])
    const expanded = expand(root, [root, check])
    if (!expanded.ok || expanded.snapshot === undefined) throw new Error('expected a snapshot')
    const rebuilt = rehydrateExpansion(expanded.snapshot, catalog(root))
    expect(rebuilt.ok).toBe(false)
    if (rebuilt.ok) return
    expect(rebuilt.violations.join(' ')).toContain('is no longer in the catalog')
  })
})
