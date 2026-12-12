/**
 * Run-start expansion: splice every referenced template version into one flat
 * graph.
 *
 * A template reference is authoring sugar, not an execution unit. When a run
 * starts, the referenced version's tasks become ordinary tasks of the same graph,
 * with ids qualified by the reference path (`check.extract`), edges rewired, and
 * each spliced task's upstream names mapped back to the ids its author wrote. The
 * scheduler therefore never learns that composition happened
 * ([ADR 0008](../../docs/adr/0008-a-reference-is-expanded-when-the-run-starts.md)).
 *
 * Pure: the caller owns the catalog, the clock, and the limits.
 * @module dsh-pipeline/expand
 */

import type { ExpansionSnapshot } from './records.ts'
import type { TemplateRecord, TemplateVersion } from './templates.ts'
import type { TaskDefaultsView, TaskDefinition } from './types.ts'

/** The catalog as expansion reads it. */
export type TemplateLookup = (templateId: string) => TemplateRecord | undefined

/** What one host allows a composition to become. */
export interface ExpansionLimits {
  /** Maximum reference nesting below the run's own template; 0 forbids references. */
  maxDepth: number
  /** Maximum tasks in the expanded graph. */
  maxTasks: number
}

/** One executable task of the expanded graph. */
export interface ExpandedTask {
  /** The definition the scheduler runs: qualified id, rewritten edges, prompt names. */
  definition: TaskDefinition
  /** Instance path the task was spliced under; empty for the root template's tasks. */
  instance: string
  /** Where the task actually came from. */
  origin: { templateId: string; templateVersion: number; taskId: string }
}

/** One spliced template version. */
export interface ExpansionInstance {
  /** Instance path: the reference ids leading here, e.g. `check` or `review.deep`. */
  path: string
  templateId: string
  templateName: string
  templateVersion: number
  /** The version's shared runtime defaults; the host resolves spliced tasks with these. */
  defaults?: TaskDefaultsView | undefined
}

/** A checked expansion, or everything wrong with it. */
export type ExpansionResult =
  | {
    readonly ok: true
    readonly tasks: ExpandedTask[]
    readonly instances: ExpansionInstance[]
    /** Present only when at least one template was spliced in. */
    readonly snapshot?: ExpansionSnapshot | undefined
  }
  | { readonly ok: false; readonly violations: string[] }

/** What one template scope produced, in terms of executable entry and exit tasks. */
interface Scope {
  /** Authored task id → executable ids that start it (a reference's first tasks). */
  entries: Map<string, string[]>
  /** Authored task id → executable ids that finish it (a reference's last tasks). */
  exits: Map<string, string[]>
  /** Executable ids a caller's dependencies attach to. */
  instanceEntries: string[]
  /** Executable ids a caller's dependents wait for. */
  instanceExits: string[]
}

/** State shared by one expansion walk. */
interface Walk {
  readonly lookup: TemplateLookup
  readonly limits: ExpansionLimits
  readonly violations: string[]
  readonly tasks: ExpandedTask[]
  readonly instances: ExpansionInstance[]
  /** Qualified id → the origin task's authored id, for prompt upstream names. */
  readonly localIds: Map<string, string>
}

/**
 * Expand one template version into the flat graph its run will execute.
 * @param record - the template the run belongs to.
 * @param version - the exact version the run pins.
 * @param lookup - catalog lookup for referenced templates.
 * @param limits - depth and size caps enforced by the host.
 * @returns the flattened graph, or every violation found.
 */
export function expandVersion(
  record: TemplateRecord,
  version: TemplateVersion,
  lookup: TemplateLookup,
  limits: ExpansionLimits,
): ExpansionResult {
  const walk: Walk = { lookup, limits, violations: [], tasks: [], instances: [], localIds: new Map() }
  expandScope(walk, record, version, '', [record.id], 0)

  if (walk.tasks.length > limits.maxTasks) {
    walk.violations.push(`tasks: expansion would produce ${String(walk.tasks.length)} tasks, exceeding maxExpandedTasks ${String(limits.maxTasks)}`)
  }
  const seen = new Set<string>()
  for (const task of walk.tasks) {
    if (seen.has(task.definition.id)) {
      // Qualified ids collide only when an author already wrote a dotted id that
      // matches a composition's path; saying both names makes the rename obvious.
      walk.violations.push(`tasks: task id "${task.definition.id}" collides after expansion; rename one of the tasks`)
    }
    seen.add(task.definition.id)
  }
  if (walk.violations.length > 0) return { ok: false, violations: walk.violations }

  // A scope that never ran leaves its entries empty; a root template always has
  // at least one task, so only a broken reference can reach this.
  const snapshot = walk.instances.length === 0 ? undefined : snapshotOf(walk)
  return { ok: true, tasks: walk.tasks, instances: walk.instances, snapshot }
}

/**
 * Expand one template version in place, recording its tasks in the walk.
 * @param walk - shared state.
 * @param record - the template being expanded.
 * @param version - its version.
 * @param path - instance path; empty for the run's own template.
 * @param chain - template ids already on this path, for cycle detection.
 * @param depth - how many references deep this scope is.
 * @returns the scope's entry and exit points.
 */
function expandScope(
  walk: Walk,
  record: TemplateRecord,
  version: TemplateVersion,
  path: string,
  chain: readonly string[],
  depth: number,
): Scope {
  if (path !== '') {
    walk.instances.push({
      path,
      templateId: record.id,
      templateName: record.name,
      templateVersion: version.version,
      ...version.defaults === undefined ? {} : { defaults: version.defaults },
    })
  }
  const scope: Scope = { entries: new Map(), exits: new Map(), instanceEntries: [], instanceExits: [] }
  const qualified = (local: string): string => path === '' ? local : `${path}.${local}`

  // First pass: create executable tasks for ordinary nodes and expand references.
  version.tasks.forEach((task, index) => {
    if (task.subPipeline === undefined) {
      const id = qualified(task.id)
      const definition: TaskDefinition = { ...task, id, depends_on: [] }
      walk.tasks.push({ definition, instance: path, origin: { templateId: record.id, templateVersion: version.version, taskId: task.id } })
      walk.localIds.set(id, task.id)
      const ids = [id]
      scope.entries.set(task.id, ids)
      scope.exits.set(task.id, ids)
      return
    }
    const reference = expandReference(walk, task, index, chain, depth, qualified)
    if (reference === undefined) {
      scope.entries.set(task.id, [])
      scope.exits.set(task.id, [])
      return
    }
    scope.entries.set(task.id, reference.instanceEntries)
    scope.exits.set(task.id, reference.instanceExits)
  })

  // The tasks a caller's dependencies attach to, and the tasks its dependents
  // wait for, are the executable ends of this scope's roots and leaves.
  for (const task of version.tasks) {
    if (task.depends_on !== undefined && task.depends_on.length > 0) continue
    for (const id of scope.entries.get(task.id) ?? []) appendUnique(scope.instanceEntries, id)
  }
  const dependedOn = new Set<string>()
  for (const task of version.tasks) for (const dependency of task.depends_on ?? []) dependedOn.add(dependency)
  for (const task of version.tasks) {
    if (dependedOn.has(task.id)) continue
    for (const id of scope.exits.get(task.id) ?? []) appendUnique(scope.instanceExits, id)
  }

  // Second pass: resolve authored edges. A dependency on a reference attaches to
  // that reference's entry tasks; a reference's own dependencies attach to its
  // referenced graph's entry tasks.
  version.tasks.forEach(task => {
    const dependencies = task.depends_on ?? []
    if (dependencies.length === 0) return
    const targets: string[] = []
    for (const dependency of dependencies) {
      const exits = scope.exits.get(dependency)
      if (exits === undefined) continue
      for (const id of exits) appendUnique(targets, id)
    }
    if (task.subPipeline === undefined) {
      const id = qualified(task.id)
      const expanded = walk.tasks.find(item => item.definition.id === id)
      if (expanded === undefined) return
      for (const target of targets) {
        appendUnique(expanded.definition.depends_on ??= [], target)
        expanded.definition.upstreamNames ??= {}
        expanded.definition.upstreamNames[target] = walk.localIds.get(target) ?? target
      }
      return
    }
    // A reference's dependencies become the referenced instance's input.
    for (const entry of scope.entries.get(task.id) ?? []) {
      const expanded = walk.tasks.find(item => item.definition.id === entry)
      if (expanded === undefined) continue
      for (const dependency of dependencies) {
        for (const target of scope.exits.get(dependency) ?? []) {
          // The prompt publishes a dependency under the name its own template
          // author gave it, not under the qualified id the run records.
          const alias = walk.localIds.get(target) ?? target
          appendUnique(expanded.definition.depends_on ??= [], target)
          expanded.definition.upstreamNames ??= {}
          expanded.definition.upstreamNames[target] = alias
          appendUnique(expanded.definition.entryFrom ??= [], alias)
        }
      }
    }
  })
  // Third pass: a check's declared targets are local task ids, so they need the
  // same qualification as its edges. A cause that names an unknown task is left
  // alone: the run's ancestry check refuses it as a mechanical failure rather
  // than silently routing work to a node that does not exist.
  version.tasks.forEach(task => {
    if (task.checks === undefined || task.subPipeline !== undefined) return
    const id = qualified(task.id)
    const expanded = walk.tasks.find(item => item.definition.id === id)
    if (expanded === undefined) return
    expanded.definition.checks = task.checks.map(check => {
      if (check.kind === 'script') {
        return {
          ...check,
          onFail: {
            ...check.onFail,
            target: scope.exits.get(check.onFail.target)?.[0] ?? qualified(check.onFail.target),
          },
        }
      }
      return {
        ...check,
        causes: check.causes.map(cause => cause.target === null
          ? cause
          : { ...cause, target: scope.exits.get(cause.target)?.[0] ?? qualified(cause.target) }),
      }
    })
  })
  return scope
}

/**
 * Resolve and expand one reference, reporting every way it cannot be honoured.
 * @param walk - shared state.
 * @param task - the authored reference.
 * @param index - its position, for path-qualified messages.
 * @param chain - template ids already on this path.
 * @param depth - the declaring scope's depth.
 * @param qualified - prefixes an id with the declaring path.
 * @returns the referenced scope's entry and exit points, or undefined when it cannot expand.
 */
function expandReference(
  walk: Walk,
  task: TaskDefinition,
  index: number,
  chain: readonly string[],
  depth: number,
  qualified: (local: string) => string,
): Scope | undefined {
  const reference = task.subPipeline
  if (reference === undefined) return undefined
  const where = `tasks[${String(index)}].subPipeline`
  const target = walk.lookup(reference.templateId)
  if (target === undefined) {
    walk.violations.push(`${where}.template_id: unknown pipeline template "${reference.templateId}"`)
    return undefined
  }
  if (target.archived === true) {
    walk.violations.push(`${where}.template_id: template "${target.id}" is archived; unarchive it before running`)
    return undefined
  }
  const version = reference.version === undefined
    ? target.versions.find(item => item.version === target.currentVersion)
    : target.versions.find(item => item.version === reference.version)
  if (version === undefined) {
    walk.violations.push(reference.version === undefined
      ? `${where}.version: template "${target.id}" has no current version`
      : `${where}.version: template "${target.id}" has no version ${String(reference.version)}`)
    return undefined
  }
  if (chain.includes(target.id)) {
    walk.violations.push(`${where}.template_id: reference cycle ${[...chain, target.id].map(id => `"${id}"`).join(' → ')}`)
    return undefined
  }
  if (depth + 1 > walk.limits.maxDepth) {
    walk.violations.push(`${where}.template_id: nesting depth ${String(depth + 1)} exceeds maxNestedDepth ${String(walk.limits.maxDepth)}`)
    return undefined
  }
  const instancePath = qualified(task.id)
  return expandScope(walk, target, version, instancePath, [...chain, target.id], depth + 1)
}

/**
 * Build the structural snapshot a run records, so a resume rebuilds this exact graph.
 * @param walk - the completed expansion.
 * @returns the record-ready snapshot.
 */
function snapshotOf(walk: Walk): ExpansionSnapshot {
  return {
    version: 1,
    instances: walk.instances.map(instance => ({
      path: instance.path,
      templateId: instance.templateId,
      templateName: instance.templateName,
      templateVersion: instance.templateVersion,
    })),
    tasks: walk.tasks.map(task => ({
      id: task.definition.id,
      instance: task.instance,
      origin: { ...task.origin },
      dependsOn: [...(task.definition.depends_on ?? [])],
      ...task.definition.upstreamNames === undefined ? {} : { upstreamNames: { ...task.definition.upstreamNames } },
      ...task.definition.entryFrom === undefined ? {} : { entryFrom: [...task.definition.entryFrom] },
    })),
  }
}

/**
 * Rebuild the flat graph a recorded run executed, without re-expanding anything.
 *
 * The snapshot names the exact template versions; a version removed from the
 * catalog (which archiving does not do) makes the run unrebuildable rather than
 * silently different.
 * @param snapshot - the run's recorded expansion.
 * @param lookup - catalog lookup.
 * @returns the executable tasks and their instances, or why they cannot be rebuilt.
 */
export function rehydrateExpansion(
  snapshot: ExpansionSnapshot,
  lookup: TemplateLookup,
): ExpansionResult {
  const violations: string[] = []
  const instances: ExpansionInstance[] = []
  for (const instance of snapshot.instances) {
    const record = lookup(instance.templateId)
    const version = record?.versions.find(item => item.version === instance.templateVersion)
    if (record === undefined || version === undefined) {
      violations.push(`expansion: template "${instance.templateId}" version ${String(instance.templateVersion)} is no longer in the catalog`)
      continue
    }
    instances.push({
      path: instance.path,
      templateId: instance.templateId,
      templateName: instance.templateName,
      templateVersion: instance.templateVersion,
      ...version.defaults === undefined ? {} : { defaults: version.defaults },
    })
  }
  const tasks: ExpandedTask[] = []
  for (const task of snapshot.tasks) {
    const record = lookup(task.origin.templateId)
    const version = record?.versions.find(item => item.version === task.origin.templateVersion)
    const origin = version?.tasks.find(item => item.id === task.origin.taskId)
    if (origin === undefined || origin.subPipeline !== undefined) {
      violations.push(`expansion: task "${task.id}" refers to "${task.origin.templateId}" v${String(task.origin.templateVersion)} task "${task.origin.taskId}", which is gone`)
      continue
    }
    const definition: TaskDefinition = {
      ...origin,
      id: task.id,
      depends_on: [...task.dependsOn],
      ...task.upstreamNames === undefined ? {} : { upstreamNames: { ...task.upstreamNames } },
      ...task.entryFrom === undefined ? {} : { entryFrom: [...task.entryFrom] },
    }
    tasks.push({ definition, instance: task.instance, origin: { ...task.origin } })
  }
  if (violations.length > 0) return { ok: false, violations }
  return { ok: true, tasks, instances, snapshot }
}

/**
 * Append a value when absent, preserving insertion order.
 * @param list - the list to extend.
 * @param value - candidate value.
 */
function appendUnique(list: string[], value: string): void {
  if (!list.includes(value)) list.push(value)
}
