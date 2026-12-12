/**
 * Resume planning: which tasks of a terminal run a new run re-executes, and which
 * outputs it adopts.
 *
 * Resume is task-granular on purpose. A task's child Session is its own context
 * ([ADR 0001](../../docs/adr/0001-one-session-per-task.md)), so the only state that
 * crosses a run boundary without changing what a task means is the set of outputs it
 * already published. The rest is re-run from a fresh Session
 * ([ADR 0005](../../docs/adr/0005-resume-is-a-new-run-over-finished-tasks.md)).
 *
 * Pure: the caller owns storage, the clock, and the new run id.
 * @module dsh-pipeline/resume
 */

import type { TaskDefinition } from './types.ts'

/** What one task of the predecessor holds. */
export interface ResumedTaskInput {
  readonly id: string
  /**
   * The state it stopped in. `awaiting_human` counts as unfinished: the task's
   * work exists, but a person never released it, so a resume re-dispatches it
   * rather than adopting an output nobody approved.
   */
  readonly status: 'pending' | 'in_progress' | 'awaiting_human' | 'done' | 'failed' | 'skipped'
  /** The output it published, when it finished. */
  readonly output?: string | undefined
  /** Automatic returns its check node had made, so a new run inherits the budget. */
  readonly returns?: number | undefined
}

/** The predecessor, as resume reads it. */
export interface ResumeSource {
  readonly runId: string
  readonly templateId: string
  readonly templateVersion: number
  /** The run's parameters; a resume must reuse them exactly. */
  readonly params?: unknown
  readonly tasks: readonly ResumedTaskInput[]
}

/** Why a run cannot be resumed. */
export type ResumeRefusal =
  | 'not-found'
  | 'still-running'
  | 'succeeded'
  | 'no-unfinished-tasks'
  | 'params-changed'
  | 'version-changed'

/** A planned task: adopt the predecessor's output, or run it. */
export type ResumeTask =
  | { readonly id: string; readonly adopt: true; readonly output: string }
  | { readonly id: string; readonly adopt: false; readonly returns?: number | undefined }

/** A resume plan: the adopted outputs and the tasks to dispatch. */
export interface ResumePlan {
  readonly source: ResumeSource
  readonly tasks: readonly ResumeTask[]
}

/** The result of asking whether a run can be resumed. */
export type ResumeDecision =
  | { readonly ok: true; readonly plan: ResumePlan }
  | { readonly ok: false; readonly reason: ResumeRefusal; readonly message: string }

/**
 * Decide whether a terminal run can be resumed, and plan the new run.
 *
 * A run is resumable when it stopped with something unfinished. A `succeeded` run is
 * not: replaying it is `start`, not `resume`. Adoption requires identical inputs, so a
 * changed parameter or template version is refused rather than silently invalidating
 * the outputs being adopted.
 * @param source - the predecessor run, or `undefined` when the catalog has no such run.
 * @param template - the task graph the new run will execute; its ids must cover the source.
 * @param params - the parameters the caller wants the new run to use.
 * @param version - the template version the caller wants the new run to pin.
 * @returns whether a resume is possible and, if so, the plan.
 */
export function planResume(
  source: ResumeSource | undefined,
  template: readonly TaskDefinition[],
  params: unknown,
  version: number,
): ResumeDecision {
  if (source === undefined) {
    return { ok: false, reason: 'not-found', message: 'no run with that id is in this session' }
  }
  if (source.tasks.some(task => task.status === 'in_progress' || task.status === 'awaiting_human')) {
    return { ok: false, reason: 'still-running', message: `run ${source.runId} has not settled yet; wait for it to finish, settle its human gate, or abort it before resuming` }
  }
  if (source.tasks.length > 0 && source.tasks.every(task => task.status === 'done')) {
    return { ok: false, reason: 'succeeded', message: `run ${source.runId} finished every task; start a new run instead of resuming it` }
  }
  if (version !== source.templateVersion) {
    return {
      ok: false,
      reason: 'version-changed',
      message: `run ${source.runId} executed template version ${String(source.templateVersion)}; a resume must pin the same version, or start a new run`,
    }
  }
  if (!sameParams(source.params, params)) {
    return {
      ok: false,
      reason: 'params-changed',
      message: `run ${source.runId} ran with different parameters; a resumed run adopts its finished outputs, so the inputs must match`,
    }
  }
  const known = new Map(template.map(task => [task.id, task]))
  const adopted: string[] = []
  for (const task of source.tasks) {
    if (!known.has(task.id)) {
      return {
        ok: false,
        reason: 'version-changed',
        message: `task "${task.id}" of run ${source.runId} is not in template version ${String(version)}`,
      }
    }
    if (task.status === 'done') {
      if (task.output === undefined) {
        // A finished task with no recorded output cannot feed its dependents.
        return {
          ok: false,
          reason: 'not-found',
          message: `task "${task.id}" of run ${source.runId} finished without a recorded output, so it cannot be adopted`,
        }
      }
      adopted.push(task.id)
    }
  }
  if (adopted.length === source.tasks.length && source.tasks.length > 0) {
    return { ok: false, reason: 'no-unfinished-tasks', message: `run ${source.runId} has nothing left to run` }
  }
  const done = new Map(source.tasks.filter(task => task.status === 'done').map(task => [task.id, task.output ?? '']))
  return {
    ok: true,
    plan: {
      source,
      tasks: template.map(task => {
        const output = done.get(task.id)
        if (output !== undefined) return { id: task.id, adopt: true, output }
        // The new run continues the same check node, so its remaining return
        // budget must come across; otherwise a resume would reset the loop guard.
        const predecessor = source.tasks.find(item => item.id === task.id)
        return {
          id: task.id,
          adopt: false,
          ...predecessor?.returns === undefined ? {} : { returns: predecessor.returns },
        }
      }),
    },
  }
}

/**
 * Compare two parameter values structurally.
 *
 * JSON only: run parameters are lossless JSON by construction, so key order is the
 * only difference that must be ignored.
 * @param left - the recorded parameters.
 * @param right - the requested parameters.
 * @returns whether they are the same document.
 */
export function sameParams(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (left === undefined || right === undefined) return false
  return canonical(left) === canonical(right)
}

/**
 * Render a JSON value with sorted keys, so two equal documents compare equal.
 * @param value - any JSON value.
 * @returns a stable string form.
 */
function canonical(value: unknown): string {
  return JSON.stringify(sortKeys(value))
}

/**
 * Recursively sort object keys.
 * @param value - any JSON value.
 * @returns the same value with deterministic key order.
 */
function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys)
  if (value === null || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => [key, sortKeys(item)]),
  )
}
