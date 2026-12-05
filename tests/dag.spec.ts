import { describe, expect, it } from 'vitest'
import { computeLevels, DEFAULT_LAYOUT, layoutDag } from '../src/dag.ts'

type Task = { id: string; depends_on?: string[] }

const task = (id: string, depends_on?: string[]): Task => ({
  id,
  ...depends_on === undefined ? {} : { depends_on },
})

describe('computeLevels', () => {
  it('puts roots at level 0 and each dependent one level deeper', () => {
    expect(computeLevels([task('a'), task('b', ['a']), task('c', ['b'])])).toEqual({ a: 0, b: 1, c: 2 })
  })

  it('uses the longest upstream path for a merge', () => {
    const levels = computeLevels([task('a'), task('b', ['a']), task('c', ['a']), task('d', ['b', 'c'])])
    expect(levels.d).toBe(2)
  })

  it('keeps independent roots on the same level', () => {
    expect(computeLevels([task('a'), task('b')])).toEqual({ a: 0, b: 0 })
  })

  it('survives a cycle produced outside the validator', () => {
    const levels = computeLevels([task('a', ['b']), task('b', ['a'])])
    expect(Number.isFinite(levels.a)).toBe(true)
    expect(Number.isFinite(levels.b)).toBe(true)
  })
})

describe('layoutDag', () => {
  const tasks = [task('a'), task('b', ['a']), task('c', ['a'])]

  it('lays levels out along x in LR order', () => {
    const layout = layoutDag(tasks)
    expect(layout.width).toBe(DEFAULT_LAYOUT.nodeWidth * 2 + DEFAULT_LAYOUT.levelGap)
    const a = layout.nodes.find(node => node.id === 'a')
    const b = layout.nodes.find(node => node.id === 'b')
    const c = layout.nodes.find(node => node.id === 'c')
    expect(a?.x).toBe(0)
    expect(b?.x).toBe(DEFAULT_LAYOUT.nodeWidth + DEFAULT_LAYOUT.levelGap)
    expect(c?.x).toBe(b?.x)
    expect(c?.y).toBeGreaterThan(b?.y ?? 0)
  })

  it('swaps the axes in TB order', () => {
    const layout = layoutDag(tasks, { direction: 'TB' })
    const a = layout.nodes.find(node => node.id === 'a')
    const b = layout.nodes.find(node => node.id === 'b')
    expect(a?.y).toBe(0)
    expect(b?.y).toBe(DEFAULT_LAYOUT.nodeHeight + DEFAULT_LAYOUT.levelGap)
  })

  it('emits one edge per recorded dependency', () => {
    expect(layoutDag(tasks).edges).toEqual([
      { source: 'a', target: 'b' },
      { source: 'a', target: 'c' },
    ])
  })

  it('ignores a dependency that names no task', () => {
    const layout = layoutDag([task('a', ['ghost']), task('b', ['a'])])
    expect(layout.edges).toEqual([{ source: 'a', target: 'b' }])
    expect(layout.nodes.find(node => node.id === 'a')?.level).toBe(0)
  })

  it('reports an empty box for an empty graph', () => {
    expect(layoutDag([])).toEqual({ nodes: [], edges: [], width: 0, height: 0 })
  })
})
