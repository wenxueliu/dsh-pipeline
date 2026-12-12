/**
 * Template catalog: one storage-domain row per template whose `versions` array only
 * grows, so a single `put` commits every version change.
 * @module dsh-pipeline/templates
 */

import { z } from 'zod'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import type { TaskDefinition, TemplateFilter } from './types.ts'

/**
 * A retry policy as stored. Everything is optional so a version that only wants
 * "try twice" can leave the backoff to the host's defaults; the ceiling in
 * `resolveRetry` is what finally bounds it.
 */
export const retryPolicySchema = z.object({
  maxAttempts: z.number().int().min(1).max(5).optional(),
  backoffMs: z.number().int().min(0).max(60_000).optional(),
  maxBackoffMs: z.number().int().min(0).max(600_000).optional(),
}).strict()

/** One declared failure cause on a model check. */
export const checkCauseSchema = z.object({
  id: z.string().trim().min(1).max(80),
  /** What this cause means, in the checker's words. */
  when: z.string().trim().min(1).max(500),
  /** Where the work goes back to, or null when a person must decide. */
  target: z.string().trim().min(1).max(80).nullable(),
}).strict()

/** One verifier that judges artifacts in its own fresh child Session. */
export const modelCheckSchema = z.object({
  kind: z.literal('model'),
  rubric: z.string().trim().min(1).max(4000),
  causes: z.array(checkCauseSchema).min(1).max(12),
  agent: z.string().trim().min(1).max(80).optional(),
  model: z.string().trim().min(1).max(120).optional(),
  reasoningEffort: z.string().trim().min(1).max(40).optional(),
  maxTokens: z.number().int().positive().max(1_000_000).optional(),
  agentPreset: z.string().trim().min(1).max(80).optional(),
}).strict()

/** One verifier that runs a command and judges by its exit status. */
export const scriptCheckSchema = z.object({
  kind: z.literal('script'),
  run: z.string().trim().min(1).max(4000),
  workdir: z.string().trim().min(1).max(400).optional(),
  timeoutMs: z.number().int().positive().max(600_000).optional(),
  onFail: z.object({
    target: z.string().trim().min(1).max(80),
    reason: z.string().trim().min(1).max(2000).optional(),
  }).strict(),
}).strict()

/** One verifier inside a check node. */
export const checkSchema = z.discriminatedUnion('kind', [modelCheckSchema, scriptCheckSchema])

/** One template reference: a task that splices another version into the graph. */
export const subPipelineSchema = z.object({
  templateId: z.string().trim().min(1).max(80),
  version: z.number().int().positive().optional(),
}).strict()

/** One task definition as stored. */
export const taskDefinitionSchema = z.object({
  id: z.string().trim().min(1).max(80),
  // Exactly one of `do` and `subPipeline` is declared; the graph validator
  // enforces the pairing because a zod union would only report one path.
  do: z.string().trim().min(1).max(4000).optional(),
  subPipeline: subPipelineSchema.optional(),
  depends_on: z.array(z.string().trim().min(1).max(80)).max(63).optional(),
  agent: z.string().trim().min(1).max(80).optional(),
  model: z.string().trim().min(1).max(120).optional(),
  reasoningEffort: z.string().trim().min(1).max(40).optional(),
  maxTokens: z.number().int().positive().max(1_000_000).optional(),
  agentPreset: z.string().trim().min(1).max(80).optional(),
  output: z.string().trim().min(1).max(400).optional(),
  retry: retryPolicySchema.optional(),
  /**
   * Who is accountable for this node. Free text the author chooses — a name, a
   * role, a team — so it is validated for length only, never for format.
   */
  owner: z.string().trim().min(1).max(30).optional(),
  /** Opens a human gate: the run stops here until a person approves or sends work back. */
  human: z.boolean().optional(),
  /** Verifiers this node runs in parallel instead of executing a `do`. */
  checks: z.array(checkSchema).min(1).max(5).optional(),
  /** How many times this check node may return work automatically. */
  maxReturns: z.number().int().min(0).max(5).optional(),
}).strict()

/**
 * One template version's shared runtime defaults. Every field is optional: an
 * absent field leaves the task's own value, then the plugin default, in charge.
 */
export const templateDefaultsSchema = z.object({
  provider: z.string().trim().min(1).max(80).optional(),
  model: z.string().trim().min(1).max(120).optional(),
  reasoningEffort: z.string().trim().min(1).max(40).optional(),
  maxTokens: z.number().int().positive().max(1_000_000).optional(),
  agentPreset: z.string().trim().min(1).max(80).optional(),
  retry: retryPolicySchema.optional(),
}).strict()

/** One immutable template version. */
export const templateVersionSchema = z.object({
  version: z.number().int().positive(),
  tasks: z.array(taskDefinitionSchema).min(1).max(64),
  createdAt: z.number(),
  /** Absent in v1 rows; every field is optional, so v1 stays readable. */
  defaults: templateDefaultsSchema.optional(),
}).strict()

/** One template with its full version history. */
export const templateRecordSchema = z.object({
  id: z.string().min(1),
  name: z.string().trim().min(1).max(120),
  description: z.string().max(320).optional(),
  versions: z.array(templateVersionSchema).min(1),
  currentVersion: z.number().int().positive(),
  /**
   * Whether the template is retired from the catalog's working set.
   *
   * Archiving replaces deletion: a run's history references its template, and a
   * vanished row would leave those references dangling. An archived template
   * keeps every version, can be unarchived, and refuses to start.
   */
  archived: z.boolean().optional(),
  /** Epoch milliseconds of the last metadata change, for the catalog's recency. */
  updatedAt: z.number().optional(),
}).strict()

/** Stored template row. */
export type TemplateRecord = z.infer<typeof templateRecordSchema>
/** Stored template version. */
export type TemplateVersion = z.infer<typeof templateVersionSchema>

/** The template catalog domain. */
export const templatesDomain = defineDomain({
  name: 'dsh_pipeline_templates',
  // 7: a task may reference another template version instead of carrying a `do`.
  version: 8,
  // v1 rows lack `defaults` and the new task fields; v1/v2 lack the lifecycle
  // fields, v3 the retry policy, v4 the human gate, v5 the task owner, v6 the
  // sub-pipeline reference, v7 the check node. All of them are optional, so
  // older rows stay readable unchanged.
  compatibleVersions: [1, 2, 3, 4, 5, 6, 7],
  tables: { templates: domainTable<string, TemplateRecord>(templateRecordSchema) },
})

/** How many violations one graph check reports before it stops piling on. */
export const VIOLATION_LIMIT = 40

/**
 * Format one zod issue as a dotted path into the submitted object.
 *
 * The path is what makes the message actionable: `tasks[2].depends_on[0]` tells
 * the model which task to fix, while zod's bare message does not. A root issue
 * (an empty path) is labelled with the submitted object's own name.
 * @param prefix - the root label, e.g. `tasks`.
 * @param issue - one issue from a failed `safeParse`.
 * @returns the path-qualified message.
 */
export function issueMessage(prefix: string, issue: { path: readonly PropertyKey[]; message: string }): string {
  let path = prefix
  for (const key of issue.path) {
    path += typeof key === 'number' ? `[${String(key)}]` : `.${String(key)}`
  }
  return `${path}: ${issue.message}`
}

/**
 * Format every issue of a failed parse, path-qualified and capped.
 * @param prefix - the root label of the parsed value.
 * @param issues - the failure's issues, in walk order.
 * @returns one message per issue.
 */
export function issueMessages(prefix: string, issues: readonly { path: readonly PropertyKey[]; message: string }[]): string[] {
  return issues.slice(0, VIOLATION_LIMIT).map(issue => issueMessage(prefix, issue))
}

/**
 * Validate a task graph before it is committed.
 *
 * Every violation is reported, not just the first: a conversational authoring
 * loop fixes a returned list in one revision instead of a dozen round trips.
 * @param tasks - the proposed task list.
 * @returns path-qualified violations in walk order; empty when the graph is sound.
 */
export function validateTemplate(tasks: readonly TaskDefinition[]): string[] {
  if (tasks.length === 0) return ['tasks: a template needs at least one task']
  const violations: string[] = []
  const byId = new Map<string, TaskDefinition>()
  const indexOf = new Map<string, number>()
  tasks.forEach((task, index) => {
    const previous = byId.get(task.id)
    if (previous !== undefined) {
      violations.push(`tasks[${String(index)}].id: duplicate task id "${task.id}" (already declared at tasks[${String(indexOf.get(task.id) ?? 0)}])`)
      return
    }
    byId.set(task.id, task)
    indexOf.set(task.id, index)
  })
  tasks.forEach((task, index) => {
    const hasDo = task.do !== undefined && task.do.trim() !== ''
    const hasReference = task.subPipeline !== undefined
    const hasChecks = task.checks !== undefined && task.checks.length > 0
    const declared = [hasDo, hasReference, hasChecks].filter(Boolean).length
    if (declared > 1) {
      violations.push(`tasks[${String(index)}]: declare only one of \`do\`, \`subPipeline\`, or \`checks\``)
    } else if (declared === 0) {
      violations.push(`tasks[${String(index)}]: needs a \`do\` instruction, a \`subPipeline\` reference, or \`checks\``)
    }
    // A reference has no node of its own in the executed graph, so settings that
    // describe how a child Session runs have nowhere to land. Rejecting them is
    // kinder than silently dropping an author's retry or gate.
    if (hasReference) {
      for (const field of ['agent', 'model', 'reasoningEffort', 'maxTokens', 'agentPreset', 'output', 'retry', 'owner', 'human'] as const) {
        if (task[field] === undefined) continue
        violations.push(`tasks[${String(index)}].${field}: a sub-pipeline reference cannot set \`${field}\`; declare it on the referenced template's tasks`)
      }
    }
    if (!hasChecks && task.maxReturns !== undefined) {
      violations.push(`tasks[${String(index)}].maxReturns: only a check node can return work; declare \`checks\``)
    }
    if (hasChecks) {
      const dependencies = task.depends_on ?? []
      for (const field of ['human', 'output'] as const) {
        if (task[field] === undefined) continue
        violations.push(`tasks[${String(index)}].${field}: a check node cannot set \`${field}\`; it holds a gate already and its verdict is its output`)
      }
      // A check node is a container for verifiers, not a child Session of its
      // own: runtime fields on it have nowhere to land and would be ignored.
      for (const field of ['agent', 'model', 'reasoningEffort', 'maxTokens', 'agentPreset'] as const) {
        if (task[field] === undefined) continue
        violations.push(`tasks[${String(index)}].${field}: a check node starts no child Session of its own; declare \`${field}\` on a model check inside \`checks\``)
      }
      if (dependencies.length === 0) {
        violations.push(`tasks[${String(index)}]: a check node needs \`depends_on\`: it judges the artifacts it reads`)
      }
      task.checks?.forEach((check, checkIndex) => {
        const where = `tasks[${String(index)}].checks[${String(checkIndex)}]`
        if (check.kind === 'script') {
          if (!dependencies.includes(check.onFail.target)) {
            violations.push(`${where}.onFail.target: "${check.onFail.target}" is not one of this check's dependencies; the target must be an artifact it can return work to`)
          }
          return
        }
        const seenCauses = new Set<string>()
        check.causes.forEach((cause, causeIndex) => {
          const causeWhere = `${where}.causes[${String(causeIndex)}]`
          if (seenCauses.has(cause.id)) {
            violations.push(`${causeWhere}.id: duplicate cause id "${cause.id}"`)
          }
          seenCauses.add(cause.id)
          if (cause.target !== null && !dependencies.includes(cause.target)) {
            violations.push(`${causeWhere}.target: "${cause.target}" is not one of this check's dependencies; a cause can only return work to an artifact the check reads`)
          }
        })
      })
    }
    for (const [edge, dependency] of (task.depends_on ?? []).entries()) {
      const where = `tasks[${String(index)}].depends_on[${String(edge)}]`
      if (dependency === task.id) {
        violations.push(`${where}: task "${task.id}" depends on itself`)
        continue
      }
      if (!byId.has(dependency)) {
        const hint = closestId(dependency, byId.keys())
        violations.push(`${where}: unknown task "${dependency}"${hint === undefined ? '' : ` (did you mean "${hint}"?)`}`)
        continue
      }
      if (hasChecks && byId.get(dependency)?.checks !== undefined) {
        violations.push(`${where}: check node "${task.id}" cannot depend on another check node "${dependency}"; a check publishes no artifact`)
      }
    }
  })
  // Cycles are found once per strongly connected component head: reporting every
  // node of a cycle would bury the other violations under near-identical lines.
  const marks = new Map<string, 'visiting' | 'done'>()
  const reported = new Set<string>()
  const visit = (id: string, trail: string[]): void => {
    const mark = marks.get(id)
    if (mark === 'done') return
    if (mark === 'visiting') {
      const cycle = [...trail.slice(trail.indexOf(id)), id]
      const key = [...cycle].sort().join('\u0000')
      if (!reported.has(key)) {
        reported.add(key)
        violations.push(`tasks: dependency cycle ${cycle.map(item => `"${item}"`).join(' → ')}`)
      }
      return
    }
    marks.set(id, 'visiting')
    for (const dependency of byId.get(id)?.depends_on ?? []) {
      if (byId.has(dependency)) visit(dependency, [...trail, id])
    }
    marks.set(id, 'done')
  }
  for (const task of tasks) visit(task.id, [])
  return violations.slice(0, VIOLATION_LIMIT)
}

/**
 * Find the declared id closest to a misspelling, so a typo in `depends_on`
 * becomes a suggestion rather than a hunt.
 * @param unknown - the id that names no task.
 * @param known - the declared ids.
 * @returns the nearest id within edit distance 3, or undefined when none is close.
 */
function closestId(unknown: string, known: Iterable<string>): string | undefined {
  let best: string | undefined
  let bestDistance = 4
  for (const candidate of known) {
    const distance = editDistance(unknown.toLowerCase(), candidate.toLowerCase(), bestDistance)
    if (distance < bestDistance) {
      best = candidate
      bestDistance = distance
    }
  }
  return best
}

/**
 * Levenshtein distance, abandoned once it exceeds the accepted budget.
 * @param left - first string.
 * @param right - second string.
 * @param ceiling - distance above which the exact value no longer matters.
 * @returns the distance, or a value greater than `ceiling` when it exceeds it.
 */
function editDistance(left: string, right: string, ceiling: number): number {
  if (Math.abs(left.length - right.length) > ceiling) return ceiling + 1
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index)
  for (let row = 1; row <= left.length; row += 1) {
    const current = [row]
    let rowBest = row
    for (let column = 1; column <= right.length; column += 1) {
      const substituted = (previous[column - 1] ?? 0) + (left[row - 1] === right[column - 1] ? 0 : 1)
      const value = Math.min(substituted, (previous[column] ?? 0) + 1, (current[column - 1] ?? 0) + 1)
      current.push(value)
      rowBest = Math.min(rowBest, value)
    }
    if (rowBest > ceiling) return ceiling + 1
    previous = current
  }
  return previous[right.length] ?? ceiling + 1
}

/**
 * Whether one stored template belongs in a listing.
 *
 * Pulled out of the service so the rule is testable without a storage domain:
 * archived templates are hidden by default, and the query is a case-insensitive
 * substring over the three fields a user would search by.
 * @param record - the stored template.
 * @param filter - which templates the caller asked for.
 * @returns whether the record matches.
 */
export function matchesFilter(record: TemplateRecord, filter: TemplateFilter): boolean {
  if (filter.includeArchived !== true && record.archived === true) return false
  const keyword = filter.query?.trim().toLowerCase() ?? ''
  if (keyword === '') return true
  return [record.name, record.description ?? '', record.id]
    .some(value => value.toLowerCase().includes(keyword))
}

/**
 * The newest version's commit time, used to order a listing.
 * @param record - the stored template.
 * @returns the latest `createdAt`, or 0 for a row with no versions.
 */
export function latestVersionAt(record: TemplateRecord): number {
  let newest = 0
  for (const version of record.versions) if (version.createdAt > newest) newest = version.createdAt
  return newest
}

/**
 * Build the row an append (or a first version) stores.
 *
 * An append starts from the stored row rather than a blank one: a draft that
 * names only `tasks` must not silently drop the description an earlier version
 * carried, and must not lose the archive flag or the id every run refers to.
 * Only the fields the request actually sets are overwritten.
 * @param existing - the stored row, absent when this is a new template.
 * @param input - the validated create input.
 * @param newId - the id a new template takes; ignored for an append.
 * @param now - the write time, injected so the result is deterministic in tests.
 * @returns the complete record to store.
 */
export function buildTemplateRecord(
  existing: TemplateRecord | undefined,
  input: { name: string; description?: string | undefined; tasks: TaskDefinition[]; defaults?: TemplateVersion['defaults'] },
  newId: string,
  now: number,
): TemplateRecord {
  const version = existing === undefined ? 1 : existing.currentVersion + 1
  const description = input.description ?? existing?.description
  return {
    ...existing ?? {},
    id: existing?.id ?? newId,
    name: input.name,
    ...description === undefined ? {} : { description },
    versions: [...(existing?.versions ?? []), {
      version,
      tasks: input.tasks,
      createdAt: now,
      ...input.defaults === undefined ? {} : { defaults: input.defaults },
    }],
    currentVersion: version,
    updatedAt: now,
  }
}
