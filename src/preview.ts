/**
 * Conversational template authoring: the draft a proposal is checked as, the
 * inspection a preview returns, and the summary the confirmation card shows.
 *
 * Authoring is a multi-turn conversation, so the check has to tell the model
 * *everything* wrong with a proposal at once: `tasks[2].depends_on[0]: unknown
 * task "reserch" (did you mean "research"?)`. The rendered markdown and the
 * staged draft are what the blocking confirmation then shows the user, so the
 * two halves of the loop read the same normalized object.
 * @module dsh-pipeline/preview
 */

import type { TaskDefaultsView, TaskDefinition } from './types.ts'

/** A proposed template version, before anything is written. */
export interface TemplateDraft {
  name: string
  description?: string | undefined
  tasks: TaskDefinition[]
  defaults?: TaskDefaultsView | undefined
  /** Set when the draft appends a version instead of creating a template. */
  templateId?: string | undefined
}

/** What one version line says about the version the draft would become. */
export interface DraftTarget {
  /** Template the draft appends to; absent for a new template. */
  templateId?: string | undefined
  /** Version number the draft would be committed as. */
  version: number
  /** Version the catalog currently serves; absent for a new template. */
  currentVersion?: number | undefined
}

/** The result of checking a proposed template without writing it. */
export interface TemplateInspection {
  /** Blocking problems, path-qualified; empty means the draft could be committed. */
  violations: string[]
  /**
   * Non-blocking notes worth showing before the user approves, such as a graph
   * whose tasks all start at once. They never block a commit.
   */
  warnings: string[]
  /** Normalized draft; present only when {@link violations} is empty. */
  draft?: TemplateDraft | undefined
  /** Where the draft would land, for the preview header; present only when it parses. */
  target?: DraftTarget | undefined
  /** Human-readable summary, as markdown; empty when nothing could be read. */
  markdown: string
}

/** One staged draft, as the browser's graph preview reads it. */
export interface StagedPreview {
  previewId: string
  /** Epoch milliseconds the draft was staged. */
  stagedAt: number
  draft: TemplateDraft
  target: DraftTarget
}

/**
 * Render the confirmation card's body: the version it would become, a table of
 * tasks, and the edges as arrows.
 *
 * Plan review shows the first line as its title and the first paragraph as its
 * description, so the heading names the pipeline and the paragraph carries the
 * version line.
 * @param draft - the normalized draft.
 * @param target - where the draft would land.
 * @param warnings - non-blocking notes to append.
 * @returns the markdown body, starting with a `#` heading.
 */
export function renderDraftMarkdown(draft: TemplateDraft, target: DraftTarget, warnings: readonly string[] = []): string {
  const lines: string[] = []
  lines.push(`# Pipeline “${escapeInline(draft.name)}”`)
  const versionLine = target.templateId === undefined
    ? 'Creates a new template.'
    : `Adds version ${String(target.version)} to template \`${target.templateId}\`${target.currentVersion === undefined ? '' : `, which currently serves v${String(target.currentVersion)}`}. Version ${String(target.version)} becomes the one new runs use; earlier versions stay as they are.`
  lines.push(versionLine)
  if (draft.description !== undefined && draft.description !== '') {
    lines.push('')
    lines.push(escapeInline(draft.description))
  }
  lines.push('')
  lines.push('| # | Task | Owner | Depends on | Runs on | Expected output | Gate |')
  lines.push('|---|---|---|---|---|---|---|')
  draft.tasks.forEach((task, index) => {
    const reference = task.subPipeline
    const runsOn = reference === undefined
      ? [task.agent, task.model].filter((value): value is string => value !== undefined).join(' / ')
      : `splices \`${reference.templateId}\`${reference.version === undefined ? ' (current)' : ` v${String(reference.version)}`}`
    const instruction = reference !== undefined
      ? `→ \`${reference.templateId}\` — tasks join the graph at run start`
      : task.checks === undefined
        ? escapeCell((task.do ?? '').split('\n', 1)[0] ?? '')
        : `checks the artifacts it reads (${String(task.checks.length)})`
    const row = [
      String(index + 1),
      `\`${task.id}\`: ${instruction}`,
      task.owner === undefined ? '—' : escapeCell(task.owner),
      task.depends_on === undefined || task.depends_on.length === 0 ? '—' : task.depends_on.map(id => `\`${id}\``).join(', '),
      runsOn === '' ? 'template default' : runsOn,
      task.output === undefined || task.output === '' ? '—' : escapeCell(task.output),
      task.human === true ? 'waits for you' : task.checks === undefined ? '—' : `check ×${String(task.checks.length)}`,
    ]
    lines.push(`| ${row.join(' | ')} |`)
  })
  const references = draft.tasks.filter(task => task.subPipeline !== undefined)
  if (references.length > 0) {
    lines.push('')
    lines.push(`**Nested pipelines.** ${references.map(task => `\`${task.id}\``).join(', ')} splice another template version into this one when a run starts: the referenced tasks become ordinary nodes of the same run, under \`<reference id>.<task>\` ids, and the reference node itself runs nothing. A spliced template sees the run's parameters and, at its entry tasks, the outputs of the tasks the reference depends on. The run records the resolved versions, so retries, re-entry, and resume execute the same graph.`)
  }
  const edges = edgesOf(draft.tasks)
  if (edges.length > 0) {
    lines.push('')
    lines.push(`**Execution order.** ${edges}`)
  }
  const gated = draft.tasks.filter(task => task.human === true).map(task => `\`${task.id}\``)
  if (gated.length > 0) {
    lines.push('')
    lines.push(`**Human gates.** ${gated.join(', ')}. A gated task still runs; its dependents wait until you approve it, or send the work back to an earlier task with your reason. Sending work back reruns that task and everything downstream of it.`)
  }
  const checked = draft.tasks.filter(task => task.checks !== undefined && task.checks.length > 0)
  if (checked.length > 0) {
    lines.push('')
    const described = checked.map(task => {
      const returns = task.maxReturns === undefined ? '' : `, at most ${String(task.maxReturns)} automatic return${task.maxReturns === 1 ? '' : 's'}`
      return `\`${task.id}\` (${String(task.checks?.length ?? 0)} check${(task.checks?.length ?? 0) === 1 ? '' : 's'}${returns})`
    })
    lines.push(`**Checks.** ${described.join(', ')}. A check node runs its verifiers in parallel; all must pass before its dependents start, and a rejection sends the target its cause names back into a new round. The verdicts are never given to downstream tasks.`)
  }
  // A retry policy spends money the user is approving, so it belongs on the card
  // rather than only in the JSON behind the Config tab.
  const retried = draft.tasks
    .map(task => ({ id: task.id, policy: task.retry }))
    .filter(entry => entry.policy?.maxAttempts !== undefined && entry.policy.maxAttempts > 1)
  const shared = draft.defaults?.retry?.maxAttempts
  if (retried.length > 0 || (shared !== undefined && shared > 1)) {
    lines.push('')
    const parts = retried.map(entry => `\`${entry.id}\` ${describeRetryPolicy(entry.policy)}`)
    lines.push(`**Retries.** ${parts.length > 0 ? parts.join(', ') : `every task ${describeRetryPolicy(draft.defaults?.retry)}`}. A failed attempt retries in a fresh Session after the stated wait; dependents wait for the task to settle.`)
  }
  if (draft.defaults !== undefined) {
    const shared = describeDefaults(draft.defaults)
    if (shared !== '') {
      lines.push('')
      lines.push(`**Template defaults.** ${shared}`)
    }
  }
  if (warnings.length > 0) {
    lines.push('')
    lines.push('**Before you approve:**')
    for (const warning of warnings) lines.push(`- ${escapeInline(warning)}`)
  }
  return lines.join('\n')
}

/**
 * Render the same draft as a graph: one arrow chain per dependency.
 * @param tasks - the draft's tasks.
 * @returns every edge joined by commas, or an empty string for a graph with no edges.
 */
function edgesOf(tasks: readonly TaskDefinition[]): string {
  const edges: string[] = []
  for (const task of tasks) {
    for (const dependency of task.depends_on ?? []) edges.push(`\`${dependency}\` → \`${task.id}\``)
  }
  return edges.join(', ')
}

/**
 * @param defaults - a version's shared configuration.
 * @returns a one-line description of the fields it sets.
 */
function describeDefaults(defaults: TaskDefaultsView): string {
  const parts: string[] = []
  if (defaults.provider !== undefined) parts.push(`provider \`${defaults.provider}\``)
  if (defaults.model !== undefined) parts.push(`model \`${defaults.model}\``)
  if (defaults.reasoningEffort !== undefined) parts.push(`reasoning effort \`${defaults.reasoningEffort}\``)
  if (defaults.maxTokens !== undefined) parts.push(`max tokens \`${String(defaults.maxTokens)}\``)
  if (defaults.agentPreset !== undefined) parts.push(`agent preset \`${defaults.agentPreset}\``)
  return parts.join(', ')
}

/**
 * Render one retry policy for the review card.
 * @param policy - the policy, or `undefined` when none is authored.
 * @returns a short phrase such as "2 attempts, 1s apart".
 */
function describeRetryPolicy(policy: TaskDefaultsView['retry']): string {
  if (policy === undefined) return 'no retry'
  const attempts = policy.maxAttempts ?? 1
  const wait = policy.backoffMs === undefined ? '' : `, ${String(policy.backoffMs)}ms apart`
  return `${String(attempts)} attempt${attempts === 1 ? '' : 's'}${wait}`
}

/**
 * Keep one task's text on one table row.
 * @param value - arbitrary task text.
 * @returns the text with newlines and pipes neutralized.
 */
function escapeCell(value: string): string {
  return value.replaceAll('|', '\\|').replaceAll('\n', ' ').trim()
}

/**
 * Escape the characters that would break a single inline markdown run.
 * @param value - arbitrary text.
 * @returns the text with backticks and pipes neutralized.
 */
function escapeInline(value: string): string {
  return value.replaceAll('`', "'").replaceAll('|', '\\|').trim()
}

/**
 * Note a graph whose tasks all start at once.
 *
 * A template with no edges is legal, but it is rarely what the user meant: every
 * task starts immediately and the run's concurrency cap becomes the real
 * schedule. Saying so before approval is cheaper than a surprising run.
 * @param tasks - the draft's tasks.
 * @returns the warning, or undefined when at least one edge exists.
 */
export function parallelWarning(tasks: readonly TaskDefinition[]): string | undefined {
  if (tasks.length < 2) return undefined
  const hasEdge = tasks.some(task => (task.depends_on ?? []).length > 0)
  return hasEdge
    ? undefined
    : `none of the ${String(tasks.length)} tasks depends on another, so they all start at once and run in parallel.`
}

/**
 * Note tasks that ask for a child Session with no stated artifact.
 *
 * `output` is guidance for the child, never a contract, so its absence is a
 * quality hint rather than an error.
 * @param tasks - the draft's tasks.
 * @returns one warning naming those tasks, or undefined when every task states one.
 */
export function outputWarning(tasks: readonly TaskDefinition[]): string | undefined {
  const missing = tasks.filter(task => task.output === undefined || task.output.trim() === '').map(task => task.id)
  if (missing.length === 0 || missing.length === tasks.length) return undefined
  return `no expected output for ${missing.map(id => `\`${id}\``).join(', ')}; a downstream task that reads their output has no hint about its shape.`
}

/**
 * Note check-node arrangement problems that are legal but usually mistakes.
 *
 * A check is optional, so none of these block a commit: a task may legitimately
 * read a producer without waiting for its check, a check may be a final assertion
 * with no dependents, and a task may read no artifact at all. They are worth one
 * line each because the failure mode — a check that gates nothing — is invisible
 * in a passing run.
 * @param tasks - the draft's tasks.
 * @returns the notes, joined; undefined when no check has an issue.
 */
export function checkWarning(tasks: readonly TaskDefinition[]): string | undefined {
  const checks = tasks.filter(task => task.checks !== undefined && task.checks.length > 0)
  if (checks.length === 0) return undefined
  const checkIds = new Set(checks.map(task => task.id))
  const depsOf = (task: TaskDefinition): readonly string[] => task.depends_on ?? []
  const notes: string[] = []
  for (const check of checks) {
    const subjects = new Set(depsOf(check))
    const bypass = tasks.filter(task => task.id !== check.id && !checkIds.has(task.id)
      && !depsOf(task).includes(check.id)
      && depsOf(task).some(dependency => subjects.has(dependency)))
    if (bypass.length > 0) {
      notes.push(`${bypass.map(task => `\`${task.id}\``).join(', ')} read what ${`\`${check.id}\``} verifies but do not depend on it, so it does not gate them.`)
    }
  }
  const dangling = checks.filter(check => !tasks.some(task => depsOf(task).includes(check.id)))
  if (dangling.length > 0) {
    notes.push(`${dangling.map(task => `\`${task.id}\``).join(', ')} verify but no task depends on ${dangling.length === 1 ? 'it' : 'them'}, so the verdict changes nothing downstream.`)
  }
  const checkOnly = tasks.filter(task => {
    const dependencies = depsOf(task)
    return dependencies.length > 0 && dependencies.every(dependency => checkIds.has(dependency))
  })
  if (checkOnly.length > 0) {
    notes.push(`${checkOnly.map(task => `\`${task.id}\``).join(', ')} depend only on checks, so they receive no artifact; add the task whose output they read.`)
  }
  const unexplained = checks.flatMap(check => (check.checks ?? [])
    .filter(entry => entry.kind === 'script' && entry.onFail.reason === undefined)
    .map(() => `\`${check.id}\``))
  if (unexplained.length > 0) {
    notes.push(`${unexplained.join(', ')} has a script check with no \`on_fail.reason\`; the task that has to redo the work will be told only the exit status.`)
  }
  return notes.length === 0 ? undefined : notes.join(' ')
}

/**
 * Note gated tasks that release nothing.
 *
 * A gate in front of no dependent is legal — a person may still review it and
 * send the work back — but it is more often a task list assembled in the wrong
 * order than an intent, so it is worth one line before approval.
 * @param tasks - the draft's tasks.
 * @returns one warning naming those gates, or undefined when every gate has a dependent.
 */
export function gateWarning(tasks: readonly TaskDefinition[]): string | undefined {
  const gated = tasks.filter(task => task.human === true)
  if (gated.length === 0) return undefined
  const dangling = gated
    .filter(gate => !tasks.some(task => (task.depends_on ?? []).includes(gate.id)))
    .map(gate => `\`${gate.id}\``)
  if (dangling.length === 0) return undefined
  return `${dangling.join(', ')} ${dangling.length === 1 ? 'opens a human gate but nothing' : 'open human gates but nothing'} depends on ${dangling.length === 1 ? 'it' : 'them'}, so approving changes nothing downstream — only sending work back does.`
}
