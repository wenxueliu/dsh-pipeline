/**
 * Version diff for one template.
 *
 * Editing a pipeline means appending a version, so the question an operator
 * actually asks is "what changed between v2 and v3" — not "show me v3". This
 * module answers it as data: added, removed, and modified tasks, plus a field-level
 * diff for each task that survived.
 *
 * It is pure, so the page renders it and the tests assert on it without a DOM.
 * @module dsh-pipeline/diff
 */

/** One field that differs on a task present in both versions. */
export interface FieldChange {
  field: string
  before: string
  after: string
}

/** One task that changed between two versions. */
export interface TaskDiff {
  id: string
  /** `added` and `removed` come with the task's full definition in `after`/`before`. */
  kind: 'added' | 'removed' | 'changed'
  changes: FieldChange[]
  /** The task as it reads in the newer version, for added and changed tasks. */
  after?: Record<string, string>
  /** The task as it read in the older version, for removed and changed tasks. */
  before?: Record<string, string>
}

/** A complete diff between two versions of one template. */
export interface VersionDiff {
  from: number
  to: number
  added: TaskDiff[]
  removed: TaskDiff[]
  changed: TaskDiff[]
  /** Whether the version-level defaults block differs. */
  defaults: FieldChange[]
  /** True when the two versions are equivalent. */
  empty: boolean
}

/** A retry policy, as the diff compares it. */
export interface DiffRetry {
  maxAttempts?: number | undefined
  backoffMs?: number | undefined
  maxBackoffMs?: number | undefined
}

/** A task's reference to another template version, as the diff compares it. */
export interface DiffReference {
  templateId: string
  version?: number | undefined
}

/** One task of a version, as the diff needs to see it. */
export interface DiffTask {
  id: string
  do?: string | undefined
  subPipeline?: DiffReference | undefined
  dependsOn: readonly string[]
  agent?: string | undefined
  model?: string | undefined
  reasoningEffort?: string | undefined
  maxTokens?: number | undefined
  agentPreset?: string | undefined
  output?: string | undefined
  retry?: DiffRetry | undefined
  /** Whether the task opens a human gate. */
  human?: boolean | undefined
  /** Who is accountable for the task. */
  owner?: string | undefined
}

/** One version, as the diff needs to see it. */
export interface DiffVersion {
  version: number
  tasks: readonly DiffTask[]
  defaults?: {
    provider?: string | undefined
    model?: string | undefined
    reasoningEffort?: string | undefined
    maxTokens?: number | undefined
    agentPreset?: string | undefined
    retry?: DiffRetry | undefined
  } | undefined
}

/** Task fields compared when a task exists in both versions. */
const TASK_FIELDS = ['do', 'sub_pipeline', 'depends_on', 'agent', 'model', 'reasoningEffort', 'maxTokens', 'agentPreset', 'output', 'retry', 'human', 'owner'] as const
/** Version-level fields compared when both versions declare defaults. */
const DEFAULT_FIELDS = ['provider', 'model', 'reasoningEffort', 'maxTokens', 'agentPreset', 'retry'] as const

/**
 * Render one task as comparable text, so a number and a string never compare equal
 * by accident and an unset field is visibly distinct from an empty one.
 * @param task - the task.
 * @returns field → text, for every comparable field.
 */
function taskFields(task: DiffTask): Record<string, string> {
  return {
    do: task.do ?? '',
    sub_pipeline: describeReference(task.subPipeline),
    depends_on: [...task.dependsOn].join(', '),
    agent: task.agent ?? '',
    model: task.model ?? '',
    reasoningEffort: task.reasoningEffort ?? '',
    maxTokens: task.maxTokens === undefined ? '' : String(task.maxTokens),
    agentPreset: task.agentPreset ?? '',
    output: task.output ?? '',
    retry: describeRetry(task.retry),
    // Spelled out rather than left blank: "no gate" is a decision an author made
    // by omission, and a diff that shows nothing would hide a gate being removed.
    human: task.human === true ? 'yes' : 'no',
    owner: task.owner ?? '',
  }
}

/**
 * Render a template reference as comparable text.
 *
 * The version is part of the text on purpose: moving a reference from `v2` to
 * "whatever is current" changes what a run executes as surely as changing the id.
 * @param reference - the reference, if the task declares one.
 * @returns its text form, empty for an ordinary task.
 */
function describeReference(reference: DiffReference | undefined): string {
  if (reference === undefined) return ''
  return reference.version === undefined
    ? `${reference.templateId}@current`
    : `${reference.templateId}@v${String(reference.version)}`
}

/**
 * Render a retry policy as comparable text.
 *
 * The fields travel together: "try twice, wait a second" is one policy even when
 * only the wait changed, and a field-by-field diff would report the same policy
 * as three unrelated edits.
 * @param retry - the policy, if the task or the version declares one.
 * @returns its text form, empty when nothing is authored.
 */
function describeRetry(retry: DiffRetry | undefined): string {
  if (retry === undefined) return ''
  const parts: string[] = []
  if (retry.maxAttempts !== undefined) parts.push(`×${String(retry.maxAttempts)}`)
  if (retry.backoffMs !== undefined) parts.push(`wait ${String(retry.backoffMs)}ms`)
  if (retry.maxBackoffMs !== undefined) parts.push(`cap ${String(retry.maxBackoffMs)}ms`)
  return parts.join(' ')
}

/**
 * Compare two versions of one template.
 * @param older - the version being compared from.
 * @param newer - the version being compared to.
 * @returns the added, removed, and modified tasks, plus defaults drift.
 */
export function diffVersions(older: DiffVersion, newer: DiffVersion): VersionDiff {
  const before = new Map(older.tasks.map(task => [task.id, taskFields(task)]))
  const after = new Map(newer.tasks.map(task => [task.id, taskFields(task)]))

  const added: TaskDiff[] = []
  const removed: TaskDiff[] = []
  const changed: TaskDiff[] = []

  for (const [id, fields] of after) {
    const previous = before.get(id)
    if (previous === undefined) {
      added.push({ id, kind: 'added', changes: [], after: fields })
      continue
    }
    const changes = compare(previous, fields, TASK_FIELDS)
    if (changes.length > 0) changed.push({ id, kind: 'changed', changes, before: previous, after: fields })
  }
  for (const [id, fields] of before) {
    if (!after.has(id)) removed.push({ id, kind: 'removed', changes: [], before: fields })
  }

  const defaults = compare(defaultsFields(older), defaultsFields(newer), DEFAULT_FIELDS)
  return {
    from: older.version,
    to: newer.version,
    added,
    removed,
    changed,
    defaults,
    empty: added.length === 0 && removed.length === 0 && changed.length === 0 && defaults.length === 0,
  }
}

/**
 * @param version - one version.
 * @returns its defaults as comparable text, with every field present.
 */
function defaultsFields(version: DiffVersion): Record<string, string> {
  return {
    provider: version.defaults?.provider ?? '',
    model: version.defaults?.model ?? '',
    reasoningEffort: version.defaults?.reasoningEffort ?? '',
    maxTokens: version.defaults?.maxTokens === undefined ? '' : String(version.defaults.maxTokens),
    agentPreset: version.defaults?.agentPreset ?? '',
    retry: describeRetry(version.defaults?.retry),
  }
}

/**
 * @param before - the older field values.
 * @param after - the newer field values.
 * @param fields - the fields to compare.
 * @returns one entry per field whose text differs, in the given order.
 */
function compare(before: Record<string, string>, after: Record<string, string>, fields: readonly string[]): FieldChange[] {
  const changes: FieldChange[] = []
  for (const field of fields) {
    const left = before[field] ?? ''
    const right = after[field] ?? ''
    if (left === right) continue
    changes.push({ field, before: left, after: right })
  }
  return changes
}

/**
 * A four-line summary of a diff, for a card or a list row.
 * @param diff - the diff.
 * @returns counts per kind.
 */
export function diffCounts(diff: VersionDiff): { added: number; removed: number; changed: number; defaults: number } {
  return {
    added: diff.added.length,
    removed: diff.removed.length,
    changed: diff.changed.length,
    defaults: diff.defaults.length,
  }
}
