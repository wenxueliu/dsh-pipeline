/**
 * Task runtime configuration: the per-node knobs that decide *how* a task's child
 * Session runs, resolved from four layers.
 *
 * The layering mirrors harness_framework's `{...profiles[profile], ...execution}`
 * cascade, adapted to what DSH can actually honour per child Session:
 *
 * 1. the plugin's own config (`defaultProvider`, and nothing else);
 * 2. the template's `defaults` block — one place to set the provider, model and
 *    preset a template's nodes share;
 * 3. the task's own fields — the per-node override;
 * 4. the run's `agent` argument — the caller's override for a whole run.
 *
 * A resolved value is what the run records and what the child is started with, so
 * the browser can show the effective configuration per node without re-deriving
 * it. This module is pure: provider capability checks belong to the caller, which
 * owns the registry.
 * @module dsh-pipeline/config
 */

import { ReasoningEffortId } from '@deepseek-ai/dsh-llm/brand'
import type { RetryPolicyView, TaskDefinition } from './types.ts'

/** The knobs one task's child Session can be started with. */
export interface TaskRuntimeConfig {
  /** Subagent provider name, as registered on the host. */
  provider: string
  /** Model id interpreted by the provider adapter. */
  model?: string | undefined
  /** Adapter-owned reasoning effort. */
  reasoningEffort?: string | undefined
  /** Per-request output-token cap. */
  maxTokens?: number | undefined
  /** Agent preset id selecting the child's own composition. */
  agentPreset?: string | undefined
}

/** A template's defaults for every task that does not override them. */
export interface TemplateDefaults {
  provider?: string | undefined
  model?: string | undefined
  reasoningEffort?: string | undefined
  maxTokens?: number | undefined
  agentPreset?: string | undefined
  /** Retry policy every task without its own inherits. */
  retry?: RetryPolicyView | undefined
}

/** A task's retry policy, flattened for the resolver. */
export interface RetryDefaults {
  maxAttempts?: number | undefined
  backoffMs?: number | undefined
  maxBackoffMs?: number | undefined
}

/** Where one resolved field came from, for the config view. */
export type ConfigLayer = 'plugin' | 'template' | 'task' | 'run'

/** One field of a resolved configuration, with its provenance. */
export interface ResolvedField {
  value: string | number
  layer: ConfigLayer
}

/** A resolved configuration plus, per field, which layer supplied it. */
export interface ResolvedTaskConfig {
  provider: ResolvedField
  model?: ResolvedField | undefined
  reasoningEffort?: ResolvedField | undefined
  maxTokens?: ResolvedField | undefined
  agentPreset?: ResolvedField | undefined
}

/** Everything the resolver needs about one run. */
export interface ResolveContext {
  /** The plugin's configured default provider. */
  defaultProvider: string
  /** The template version's defaults, when it declares any. */
  defaults?: TemplateDefaults | undefined
  /** The run's own provider override. */
  runProvider?: string | undefined
}

/**
 * Resolve one task's runtime configuration, keeping provenance per field.
 *
 * Provider cascades plugin → template → task → run, because a run override is the
 * caller saying "run all of this on X". The other knobs cascade template → task
 * only: a run cannot sensibly move every node onto one model when the template
 * deliberately routed different nodes to different models.
 * @param task - the task definition.
 * @param context - plugin default, template defaults, and the run override.
 * @returns the effective configuration and where each field came from.
 */
export function resolveTaskConfig(task: TaskDefinition, context: ResolveContext): ResolvedTaskConfig {
  const { defaultProvider, defaults, runProvider } = context

  let provider: ResolvedField = { value: defaultProvider, layer: 'plugin' }
  if (defaults?.provider !== undefined) provider = { value: defaults.provider, layer: 'template' }
  if (task.agent !== undefined) provider = { value: task.agent, layer: 'task' }
  if (runProvider !== undefined) provider = { value: runProvider, layer: 'run' }

  return {
    provider,
    ...pick('model', defaults?.model, task.model),
    ...pick('reasoningEffort', defaults?.reasoningEffort, task.reasoningEffort),
    ...pick('maxTokens', defaults?.maxTokens, task.maxTokens),
    ...pick('agentPreset', defaults?.agentPreset, task.agentPreset),
  }
}

/**
 * Build one optional resolved field, preferring the task's value over the
 * template's.
 * @param _field - the field name, used only to keep call sites readable.
 * @param fromTemplate - the template default, if any.
 * @param fromTask - the task override, if any.
 * @returns `{}` for an unset field, otherwise the resolved field with provenance.
 */
function pick(
  _field: keyof TemplateDefaults,
  fromTemplate: string | number | undefined,
  fromTask: string | number | undefined,
): Record<string, ResolvedField> {
  if (fromTask !== undefined) return { [_field]: { value: fromTask, layer: 'task' } }
  if (fromTemplate !== undefined) return { [_field]: { value: fromTemplate, layer: 'template' } }
  return {}
}

/**
 * Flatten a resolved configuration to the plain values a child is started with.
 * @param resolved - the configuration with provenance.
 * @returns provider plus whichever optional knobs are set.
 */
export function toTaskRuntimeConfig(resolved: ResolvedTaskConfig): TaskRuntimeConfig {
  return {
    provider: resolved.provider.value as string,
    ...resolved.model === undefined ? {} : { model: resolved.model.value as string },
    ...resolved.reasoningEffort === undefined ? {} : { reasoningEffort: resolved.reasoningEffort.value as string },
    ...resolved.maxTokens === undefined ? {} : { maxTokens: resolved.maxTokens.value as number },
    ...resolved.agentPreset === undefined ? {} : { agentPreset: resolved.agentPreset.value as string },
  }
}

/**
 * Build the `agentOptions` object a provider expects, branding the reasoning
 * effort the wire keeps as a plain string.
 * @param runtime - the resolved configuration.
 * @returns the option object, or `undefined` when it sets nothing.
 */
export function agentOptionsOf(runtime: TaskRuntimeConfig): {
  model?: string
  reasoningEffort?: ReasoningEffortId
  maxTokens?: number
} | undefined {
  const options = {
    ...runtime.model === undefined ? {} : { model: runtime.model },
    ...runtime.reasoningEffort === undefined ? {} : { reasoningEffort: ReasoningEffortId(runtime.reasoningEffort) },
    ...runtime.maxTokens === undefined ? {} : { maxTokens: runtime.maxTokens },
  }
  return Object.keys(options).length === 0 ? undefined : options
}

/**
 * Report whether a task carries its own retry policy.
 *
 * Retry is not a runtime knob — it never reaches the child Session — so it stays
 * out of {@link TaskRuntimeConfig} and gets its own answer for the config view.
 * @param task - the task definition.
 * @returns the authored policy, or `undefined` when the task declares none.
 */
export function authoredRetry(task: TaskDefinition): RetryPolicyView | undefined {
  return task.retry
}

/**
 * Report every field a task sets, so the config view can show the authored
 * layer next to the resolved one.
 * @param task - the task definition.
 * @returns field → authored value, for the fields the task declares.
 */
export function authoredOverrides(task: TaskDefinition): Partial<TaskRuntimeConfig> {
  return {
    ...task.agent === undefined ? {} : { provider: task.agent },
    ...task.model === undefined ? {} : { model: task.model },
    ...task.reasoningEffort === undefined ? {} : { reasoningEffort: task.reasoningEffort },
    ...task.maxTokens === undefined ? {} : { maxTokens: task.maxTokens },
    ...task.agentPreset === undefined ? {} : { agentPreset: task.agentPreset },
  }
}
