/**
 * Task prompt assembly. The child receives one JSON document so parameters and
 * upstream artifacts keep their boundaries instead of being concatenated into prose.
 * @module dsh-pipeline/prompt
 */

import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { ReworkBrief, TaskDefinition } from './types.ts'

/**
 * Render the initial message for one task.
 * @param task - the task definition.
 * @param params - run-level parameters supplied at start.
 * @param upstream - materialized outputs of the task's dependencies.
 * @param rework - present when a person sent this task's work back; it says what
 *   was wrong and which task's output showed it.
 * @returns the prompt text.
 */
export function renderTaskPrompt(
  task: TaskDefinition,
  params: JsonValue | undefined,
  upstream: ReadonlyMap<string, string>,
  rework?: ReworkBrief | undefined,
): string {
  const entry = entryOf(task, upstream)
  return JSON.stringify({
    do: task.do ?? '',
    input: {
      ...params === undefined ? {} : { params },
      upstream: Object.fromEntries(upstream),
      // The actual data a spliced instance received, under one stable name: a
      // reusable template cannot know the caller's task ids, but it can read
      // `input.entry` without knowing them.
      ...entry === undefined ? {} : { entry },
      ...rework === undefined ? {} : {
        rework: {
          round: rework.round,
          sentBackFrom: rework.sentBackFrom,
          feedback: rework.feedback,
          finding: rework.finding,
        },
      },
    },
    ...task.output === undefined ? {} : { output: task.output },
  }, null, 2)
}

/**
 * Compose the entry a spliced instance's first task receives.
 *
 * One upstream dependency is published as its text; several are published as an
 * object keyed by the names their own authors gave them. The names are the
 * aliases expansion put in `entryFrom`, so the shape does not depend on how the
 * caller's graph is named.
 * @param task - the task whose prompt is being rendered.
 * @param upstream - already-aliased upstream outputs.
 * @returns the entry value, or undefined for a task that does not start an instance.
 */
function entryOf(task: TaskDefinition, upstream: ReadonlyMap<string, string>): JsonValue | undefined {
  const names = task.entryFrom
  if (names === undefined || names.length === 0) return undefined
  if (names.length === 1) return upstream.get(names[0] ?? '') ?? ''
  return Object.fromEntries(names.map(name => [name, upstream.get(name) ?? '']))
}
