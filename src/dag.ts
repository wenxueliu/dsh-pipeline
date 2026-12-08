/**
 * DAG vocabulary shared by the Host catalog and the browser half: the recorded
 * task graph of one run, and the layered layout that turns it into coordinates.
 *
 * The layout lives here, not in the browser component, because it is a pure
 * function of the graph: both sides can test it, and the Host can use it for
 * server-side summaries without importing React.
 * @module dsh-pipeline/dag
 */

/** One node of a recorded run graph: identity, state, and upstream edges. */
export interface RunGraphTask {
  id: string
  /** Short display name derived from the task instruction. */
  title?: string | undefined
  status: 'pending' | 'in_progress' | 'done' | 'failed' | 'skipped'
  /** Task ids that must finish before this task starts. */
  depends_on: string[]
  /** Subagent provider this task ran on, when it overrode the run default. */
  agent?: string | undefined
  output?: string | undefined
  error?: string | undefined
}

/** One recorded run graph: the template version's tasks with their live state. */
export interface RunGraph {
  tasks: RunGraphTask[]
}

/** Direction of the layered layout. */
export type DagDirection = 'LR' | 'TB'

/** One laid-out node, in graph coordinates. */
export interface DagNode {
  id: string
  /** Column for `LR`, row for `TB`. */
  level: number
  /** Row within its level for `LR`, column for `TB`. */
  order: number
  x: number
  y: number
  width: number
  height: number
}

/** One edge between two laid-out nodes. */
export interface DagEdge {
  source: string
  target: string
}

/** Geometry and spacing of one layout pass. */
export interface DagLayoutOptions {
  direction: DagDirection
  nodeWidth: number
  nodeHeight: number
  /** Gap between consecutive levels. */
  levelGap: number
  /** Gap between two nodes sharing a level. */
  orderGap: number
}

/** A complete layout: nodes, edges, and the bounding box they occupy. */
export interface DagLayout {
  nodes: DagNode[]
  edges: DagEdge[]
  width: number
  height: number
}

/** Spacing that keeps a 184×72 node readable in both directions. */
export const DEFAULT_LAYOUT: DagLayoutOptions = {
  direction: 'LR',
  nodeWidth: 184,
  nodeHeight: 84,
  levelGap: 104,
  orderGap: 36,
}

/**
 * Assign every task to a level: the longest path from a root. Cycles — which a
 * template refuses — fall back to level 0 so a corrupted graph still renders.
 * @param tasks - tasks with their dependencies.
 * @returns the level of every task id.
 */
export function computeLevels(tasks: readonly { id: string; depends_on?: readonly string[] | undefined }[]): Record<string, number> {
  const known = new Set(tasks.map(task => task.id))
  const levels: Record<string, number> = {}
  const visiting = new Set<string>()
  const visit = (id: string): number => {
    const memo = levels[id]
    if (memo !== undefined) return memo
    if (visiting.has(id)) return 0
    visiting.add(id)
    const dependencies = (tasks.find(task => task.id === id)?.depends_on ?? []).filter(dependency => known.has(dependency))
    const level = dependencies.length === 0 ? 0 : Math.max(...dependencies.map(dependency => visit(dependency))) + 1
    visiting.delete(id)
    levels[id] = level
    return level
  }
  for (const task of tasks) visit(task.id)
  return levels
}

/**
 * Lay a task graph out in levels. The first level is roots; edges always point
 * from a lower level to a higher one, so the picture reads left-to-right (or
 * top-to-bottom) without crossings inside a level.
 * @param tasks - tasks with their dependencies; dependencies naming unknown tasks are ignored.
 * @param options - direction, node size, and gaps.
 * @returns nodes with coordinates, edges, and the bounding box.
 */
export function layoutDag(
  tasks: readonly { id: string; depends_on?: readonly string[] | undefined }[],
  options: Partial<DagLayoutOptions> = {},
): DagLayout {
  const settings: DagLayoutOptions = { ...DEFAULT_LAYOUT, ...options }
  const { nodeWidth, nodeHeight, levelGap, orderGap } = settings
  const horizontal = settings.direction === 'LR'
  const known = new Set(tasks.map(task => task.id))
  const levels = computeLevels(tasks)
  const columns = new Map<number, string[]>()
  for (const task of tasks) {
    const level = levels[task.id] ?? 0
    const column = columns.get(level)
    if (column === undefined) columns.set(level, [task.id])
    else column.push(task.id)
  }
  const nodes: DagNode[] = []
  for (const [level, ids] of [...columns.entries()].sort((left, right) => left[0] - right[0])) {
    ids.forEach((id, order) => {
      // The level axis carries the larger gap; nodes sharing a level sit closer
      // together along the other axis, whichever direction the graph reads in.
      nodes.push({
        id,
        level,
        order,
        x: horizontal ? level * (nodeWidth + levelGap) : order * (nodeWidth + orderGap),
        y: horizontal ? order * (nodeHeight + orderGap) : level * (nodeHeight + levelGap),
        width: nodeWidth,
        height: nodeHeight,
      })
    })
  }
  const edges: DagEdge[] = []
  for (const task of tasks) {
    for (const dependency of task.depends_on ?? []) {
      if (!known.has(dependency)) continue
      edges.push({ source: dependency, target: task.id })
    }
  }
  const width = nodes.length === 0 ? 0 : Math.max(...nodes.map(node => node.x + node.width))
  const height = nodes.length === 0 ? 0 : Math.max(...nodes.map(node => node.y + node.height))
  return { nodes, edges, width, height }
}
