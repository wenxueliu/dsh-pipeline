/**
 * Pipeline vocabulary: template definitions, run and task status, and the views the tools return.
 * Ids stay plain strings; they cross a tool-JSON boundary where branding buys no validation.
 * Optional properties admit `undefined` explicitly so zod-derived records and the tool boundary
 * agree under `exactOptionalPropertyTypes`.
 * @module dsh-pipeline/types
 */

import type { JsonValue } from '@deepseek-ai/dsh-util-values'

/** One task in a template version. */
export type TaskDefinition = {
  /** Unique within the template version. */
  id: string
  /** The work the child agent must perform. */
  do: string
  /** Task ids that must reach `done` before this task starts. */
  depends_on?: string[] | undefined
  /** Subagent provider override; the template default, run override, or plugin default fills the gap. */
  agent?: string | undefined
  /** Model override for this task's child Session; omitted inherits the template default or caller's model. */
  model?: string | undefined
  /** Adapter-owned reasoning effort for this task's child Session. */
  reasoningEffort?: string | undefined
  /** Per-request output-token cap for this task's child Session. */
  maxTokens?: number | undefined
  /** Agent preset id giving this task's child its own composition; requires a provider that supports it. */
  agentPreset?: string | undefined
  /** Expected artifact, passed to the child as a hint. */
  output?: string | undefined
}

/** Task lifecycle; skipped covers tasks whose dependencies failed or whose run was aborted. */
export type TaskStatus = 'pending' | 'in_progress' | 'done' | 'failed' | 'skipped'

/** Terminal or in-flight run state as recorded in the session log. */
export type RunStatus = 'running' | 'succeeded' | 'failed' | 'aborted'

/** Run state as read back, including the view-only `interrupted` stop for a run no longer live in this process. */
export type RunViewStatus = RunStatus | 'interrupted'

/** One immutable template version. */
export type TemplateVersionView = {
  version: number
  tasks: TaskDefinition[]
  /** Defaults this version's tasks inherit for unset runtime fields. */
  defaults?: TaskDefaultsView | undefined
}

/** A template version's shared runtime defaults. */
export type TaskDefaultsView = {
  provider?: string | undefined
  model?: string | undefined
  reasoningEffort?: string | undefined
  maxTokens?: number | undefined
  agentPreset?: string | undefined
}

/** One template with every version ever created. */
export type TemplateView = {
  id: string
  name: string
  description?: string | undefined
  currentVersion: number
  versions: TemplateVersionView[]
  /** Whether the template is retired: it refuses new runs and can be unarchived. */
  archived?: boolean | undefined
}

/** Which templates a listing returns. */
export type TemplateFilter = {
  /** Include archived templates; they are hidden by default. */
  includeArchived?: boolean | undefined
  /** Case-insensitive substring matched against name, description, and id. */
  query?: string | undefined
}

/** One task as read back from the session log. */
export type TaskView = {
  id: string
  status: TaskStatus
  /** Short display name derived from the task instruction. */
  title?: string | undefined
  /** Task ids this task waits for; absent in runs recorded before edges were written. */
  depends_on?: string[] | undefined
  /** Subagent provider this task ran on, when the template overrode the run default. */
  agent?: string | undefined
  /** Child session that executed the task, once its activation published. */
  childSessionId?: string | undefined
  output?: string | undefined
  error?: string | undefined
  startedAt?: number | undefined
  endedAt?: number | undefined
}

/** One run as read back from the session log. */
export type RunView = {
  runId: string
  templateId: string
  templateVersion: number
  status: RunViewStatus
  startedAt: number
  endedAt?: number | undefined
  params?: JsonValue | undefined
  tasks: TaskView[]
}

/** Input for {@link PipelineService.createTemplate}. With `templateId`, the call appends a version. */
export type CreateTemplateInput = {
  templateId?: string | undefined
  name: string
  description?: string | undefined
  tasks: TaskDefinition[]
  /** Runtime defaults every task without its own value inherits. */
  defaults?: TaskDefaultsView | undefined
}

/** Input for {@link PipelineService.startRun}. */
export type StartRunRequest = {
  templateId: string
  /** Defaults to the template's current version. */
  templateVersion?: number | undefined
  params?: JsonValue | undefined
  /** Run-level subagent provider override for tasks without their own `agent`. */
  agent?: string | undefined
}
