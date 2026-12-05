import { describe, expect, it } from 'vitest'
import { agentOptionsOf, authoredOverrides, resolveTaskConfig, toTaskRuntimeConfig } from '../src/config.ts'
import type { TaskDefinition } from '../src/types.ts'

const task = (overrides: Partial<TaskDefinition> = {}): TaskDefinition => ({
  id: 'a',
  do: 'work',
  ...overrides,
})

describe('resolveTaskConfig', () => {
  it('falls back to the plugin default when nothing else is set', () => {
    const resolved = resolveTaskConfig(task(), { defaultProvider: 'spawn' })
    expect(resolved.provider).toEqual({ value: 'spawn', layer: 'plugin' })
    expect(resolved.model).toBeUndefined()
  })

  it('lets the template default replace the plugin default', () => {
    const resolved = resolveTaskConfig(task(), {
      defaultProvider: 'spawn',
      defaults: { provider: 'acp', model: 'm1' },
    })
    expect(resolved.provider).toEqual({ value: 'acp', layer: 'template' })
    expect(resolved.model).toEqual({ value: 'm1', layer: 'template' })
  })

  it('lets the task override the template default', () => {
    const resolved = resolveTaskConfig(task({ agent: 'codex', model: 'm2' }), {
      defaultProvider: 'spawn',
      defaults: { provider: 'acp', model: 'm1' },
    })
    expect(resolved.provider).toEqual({ value: 'codex', layer: 'task' })
    expect(resolved.model).toEqual({ value: 'm2', layer: 'task' })
  })

  it('lets the run override the provider of every task', () => {
    const resolved = resolveTaskConfig(task({ agent: 'codex', model: 'm2' }), {
      defaultProvider: 'spawn',
      defaults: { provider: 'acp' },
      runProvider: 'claude-code',
    })
    expect(resolved.provider).toEqual({ value: 'claude-code', layer: 'run' })
    // A run moves the provider, never a node's deliberate model routing.
    expect(resolved.model).toEqual({ value: 'm2', layer: 'task' })
  })

  it('keeps the template model when a node only overrides something else', () => {
    const resolved = resolveTaskConfig(task({ reasoningEffort: 'high' }), {
      defaultProvider: 'spawn',
      defaults: { model: 'm1', reasoningEffort: 'low' },
    })
    expect(resolved.model).toEqual({ value: 'm1', layer: 'template' })
    expect(resolved.reasoningEffort).toEqual({ value: 'high', layer: 'task' })
  })

  it('carries maxTokens and agentPreset through the same cascade', () => {
    const resolved = resolveTaskConfig(task({ maxTokens: 800 }), {
      defaultProvider: 'spawn',
      defaults: { maxTokens: 200, agentPreset: 'coder' },
    })
    expect(resolved.maxTokens).toEqual({ value: 800, layer: 'task' })
    expect(resolved.agentPreset).toEqual({ value: 'coder', layer: 'template' })
  })

  it('reports no layer for a field nothing sets', () => {
    const resolved = resolveTaskConfig(task(), { defaultProvider: 'spawn' })
    expect(resolved.agentPreset).toBeUndefined()
    expect(resolved.maxTokens).toBeUndefined()
  })
})

describe('toTaskRuntimeConfig', () => {
  it('flattens provenance away, keeping only set fields', () => {
    const resolved = resolveTaskConfig(task({ model: 'm1' }), { defaultProvider: 'spawn' })
    expect(toTaskRuntimeConfig(resolved)).toEqual({ provider: 'spawn', model: 'm1' })
  })

  it('omits undefined knobs rather than writing them', () => {
    const runtime = toTaskRuntimeConfig(resolveTaskConfig(task(), { defaultProvider: 'spawn' }))
    expect(Object.keys(runtime)).toEqual(['provider'])
  })
})

describe('agentOptionsOf', () => {
  it('returns undefined when nothing but the provider is set', () => {
    expect(agentOptionsOf({ provider: 'spawn' })).toBeUndefined()
  })

  it('brands the reasoning effort and passes the token cap', () => {
    const options = agentOptionsOf({ provider: 'spawn', model: 'm1', reasoningEffort: 'high', maxTokens: 900 })
    expect(options?.model).toBe('m1')
    expect(options?.maxTokens).toBe(900)
    expect(String(options?.reasoningEffort)).toBe('high')
  })
})

describe('authoredOverrides', () => {
  it('names only what the task itself declares', () => {
    expect(authoredOverrides(task({ agent: 'acp', maxTokens: 10 }))).toEqual({ provider: 'acp', maxTokens: 10 })
    expect(authoredOverrides(task())).toEqual({})
  })
})
