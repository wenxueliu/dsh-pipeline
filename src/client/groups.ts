/**
 * Frames for the DAG: one per spliced template version.
 *
 * A run records which template versions were spliced in and each task's instance
 * path, so the frame is derived from the run rather than from the template graph.
 * The frame is a reading aid: the executed pipeline is one flat graph.
 * @module dsh-pipeline/client/groups
 */

import type { DagGraphGroup } from './DagGraph.tsx'
import type { Translate } from './contract.ts'
import { fill } from './locales.ts'
import type { RunInstanceView } from './wire.ts'

/** The minimum a task must expose to be placed in a frame. */
export interface InstancedTask {
  id: string
  instance?: string | undefined
}

/**
 * Group a run's tasks by the instance that contributed them.
 * @param instances - the spliced versions the run recorded.
 * @param tasks - the run's tasks.
 * @param t - translator for the version label.
 * @returns one frame per instance that owns at least one task; empty for a hand-written graph.
 */
export function instanceGroups(
  instances: readonly RunInstanceView[] | undefined,
  tasks: readonly InstancedTask[],
  t: Translate,
): DagGraphGroup[] {
  if (instances === undefined || instances.length === 0) return []
  return instances.flatMap(instance => {
    const taskIds = tasks.filter(task => task.instance === instance.path).map(task => task.id)
    if (taskIds.length === 0) return []
    return [{
      id: instance.path,
      // The path names the reference in the parent graph, which is what tells two
      // uses of the same template apart.
      label: `${instance.path} → ${instance.templateName} · ${fill(t('templates.version'), { version: instance.templateVersion })}`,
      taskIds,
    }]
  })
}
