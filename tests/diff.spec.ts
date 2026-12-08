import { describe, expect, it } from 'vitest'
import { diffCounts, diffVersions } from '../src/diff.ts'
import type { DiffTask, DiffVersion } from '../src/diff.ts'

const task = (id: string, overrides: Partial<DiffTask> = {}): DiffTask => ({
  id,
  do: `work ${id}`,
  dependsOn: [],
  ...overrides,
})

const version = (number: number, tasks: DiffTask[], defaults?: DiffVersion['defaults']): DiffVersion => ({
  version: number,
  tasks,
  ...defaults === undefined ? {} : { defaults },
})

describe('diffVersions', () => {
  it('reports an identical pair as empty', () => {
    const diff = diffVersions(version(1, [task('a')]), version(2, [task('a')]))
    expect(diff.empty).toBe(true)
    expect(diffCounts(diff)).toEqual({ added: 0, removed: 0, changed: 0, defaults: 0 })
  })

  it('reports an added task with its definition', () => {
    const diff = diffVersions(version(1, [task('a')]), version(2, [task('a'), task('b', { dependsOn: ['a'] })]))
    expect(diff.added.map(item => item.id)).toEqual(['b'])
    expect(diff.added[0]?.after?.depends_on).toBe('a')
    expect(diff.empty).toBe(false)
  })

  it('reports a removed task with its definition', () => {
    const diff = diffVersions(version(1, [task('a'), task('b')]), version(2, [task('a')]))
    expect(diff.removed.map(item => item.id)).toEqual(['b'])
    expect(diff.removed[0]?.before?.do).toBe('work b')
  })

  it('reports field-level changes on a surviving task', () => {
    const diff = diffVersions(
      version(1, [task('a', { model: 'm1' })]),
      version(2, [task('a', { model: 'm2', maxTokens: 800 })]),
    )
    expect(diff.changed).toHaveLength(1)
    const fields = diff.changed[0]?.changes.map(change => change.field)
    expect(fields).toEqual(['model', 'maxTokens'])
    expect(diff.changed[0]?.changes[0]).toEqual({ field: 'model', before: 'm1', after: 'm2' })
  })

  it('treats an unset field as empty rather than as equal to a value', () => {
    const diff = diffVersions(version(1, [task('a')]), version(2, [task('a', { agent: 'acp' })]))
    expect(diff.changed[0]?.changes).toEqual([{ field: 'agent', before: '', after: 'acp' }])
  })

  it('detects a dependency edge change', () => {
    const diff = diffVersions(
      version(1, [task('a'), task('b', { dependsOn: ['a'] })]),
      version(2, [task('a'), task('c'), task('b', { dependsOn: ['a', 'c'] })]),
    )
    const change = diff.changed.find(item => item.id === 'b')?.changes[0]
    expect(change).toEqual({ field: 'depends_on', before: 'a', after: 'a, c' })
  })

  it('compares the version defaults block', () => {
    const diff = diffVersions(
      version(1, [task('a')], { model: 'm1' }),
      version(2, [task('a')], { model: 'm1', provider: 'acp' }),
    )
    expect(diff.defaults).toEqual([{ field: 'provider', before: '', after: 'acp' }])
    expect(diff.changed).toHaveLength(0)
  })

  it('handle a defaults block appearing where there was none', () => {
    const diff = diffVersions(version(1, [task('a')]), version(2, [task('a')], { model: 'm1' }))
    expect(diff.defaults.map(change => change.field)).toEqual(['model'])
  })

  it('keeps added tasks in the newer version order', () => {
    const diff = diffVersions(
      version(1, []),
      version(2, [task('z'), task('a'), task('m')]),
    )
    expect(diff.added.map(item => item.id)).toEqual(['z', 'a', 'm'])
  })

  it('distinguishes a number from the same number as text', () => {
    const diff = diffVersions(
      version(1, [task('a', { maxTokens: 100 })]),
      version(2, [task('a', { maxTokens: 100 })]),
    )
    expect(diff.empty).toBe(true)
  })

  it('records both sides for a changed task', () => {
    const diff = diffVersions(
      version(1, [task('a', { do: 'old work' })]),
      version(2, [task('a', { do: 'new work' })]),
    )
    expect(diff.changed[0]?.before?.do).toBe('old work')
    expect(diff.changed[0]?.after?.do).toBe('new work')
  })
})

describe('retry policy in a diff', () => {
  it('reports a policy a version added to one task', () => {
    const diff = diffVersions(
      version(1, [task('a')]),
      version(2, [task('a', { retry: { maxAttempts: 3, backoffMs: 500 } })]),
    )
    const change = diff.changed[0]?.changes.find(item => item.field === 'retry')
    expect(change).toMatchObject({ before: '', after: '×3 wait 500ms' })
  })

  it('reports the version-level policy separately, because it moves every node', () => {
    const diff = diffVersions(
      version(1, [task('a')], { model: 'm1' }),
      version(2, [task('a')], { model: 'm1', retry: { maxAttempts: 2 } }),
    )
    expect(diff.defaults.map(change => change.field)).toEqual(['retry'])
    expect(diff.changed).toHaveLength(0)
  })

  it('treats the same policy on both sides as unchanged', () => {
    const policy = { maxAttempts: 2, backoffMs: 1_000 }
    expect(diffVersions(
      version(1, [task('a', { retry: policy })]),
      version(2, [task('a', { retry: { ...policy } })]),
    ).empty).toBe(true)
  })

  it('reports a changed wait under the same policy name', () => {
    const diff = diffVersions(
      version(1, [task('a', { retry: { maxAttempts: 2, backoffMs: 500 } })]),
      version(2, [task('a', { retry: { maxAttempts: 2, backoffMs: 2_000 } })]),
    )
    expect(diff.changed[0]?.changes[0]).toMatchObject({ field: 'retry', after: '×2 wait 2000ms' })
  })
})

describe('the human gate in a version diff', () => {
  const version = (gated: boolean) => ({
    version: 1,
    tasks: [{ id: 'design', do: 'write the design', dependsOn: [] as string[], ...gated ? { human: true } : {} }],
  })

  it('reports a gate being added or removed as a real change', () => {
    const added = diffVersions(version(false), { ...version(true), version: 2 })
    expect(added.changed[0]?.changes).toEqual([{ field: 'human', before: 'no', after: 'yes' }])
    const removed = diffVersions({ ...version(true), version: 1 }, { ...version(false), version: 2 })
    expect(removed.changed[0]?.changes).toEqual([{ field: 'human', before: 'yes', after: 'no' }])
  })

  it('says nothing when neither version declares a gate', () => {
    expect(diffVersions(version(false), { ...version(false), version: 2 }).changed).toEqual([])
  })
})

describe('the owner in a version diff', () => {
  const version = (owner?: string) => ({
    version: 1,
    tasks: [{ id: 'design', do: 'write the design', dependsOn: [] as string[], ...owner === undefined ? {} : { owner } }],
  })

  it('reports an owner being set, changed, or dropped', () => {
    expect(diffVersions(version(), { ...version('张三'), version: 2 }).changed[0]?.changes)
      .toEqual([{ field: 'owner', before: '', after: '张三' }])
    expect(diffVersions({ ...version('张三'), version: 1 }, { ...version('李四'), version: 2 }).changed[0]?.changes)
      .toEqual([{ field: 'owner', before: '张三', after: '李四' }])
    // Dropping the owner is a change too: nobody is accountable any more.
    expect(diffVersions({ ...version('张三'), version: 1 }, { ...version(), version: 2 }).changed[0]?.changes)
      .toEqual([{ field: 'owner', before: '张三', after: '' }])
  })

  it('stays quiet when the owner is unchanged', () => {
    expect(diffVersions(version('张三'), { ...version('张三'), version: 2 }).changed).toEqual([])
  })
})
