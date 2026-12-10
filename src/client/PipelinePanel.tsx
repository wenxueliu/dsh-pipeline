/**
 * Right-sidebar body: every pipeline run of the Session, newest first, each
 * drawn as its DAG with per-task state. State arrives through the `pipeline`
 * projection, which the host pushes on each record, so no polling reaches the
 * server.
 * @module dsh-pipeline/client/PipelinePanel
 */

import { useEffect, useState } from 'react'
import { IconCompareSplitOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PipelinePanelProps, Translate } from './contract.ts'
import { DagGraph } from './DagGraph.tsx'
import type { DagGraphTask } from './DagGraph.tsx'
import { instanceGroups } from './groups.ts'
import { fill } from './locales.ts'
import type { RunView, TaskStatus, TaskView } from './wire.ts'
import { displayRunStatus, readPipelineView } from './wire.ts'
import { elapsed } from './ui.tsx'

const UNKNOWN_DURATION = '–'

/**
 * The state one run is in, as the panel should say it.
 * @param run - the projected run.
 * @returns the status to draw.
 */
function displayStatus(run: RunView): ReturnType<typeof displayRunStatus> {
  // The projection derives the same answer, but reading the tasks keeps the
  // panel and the host page on one rule rather than two implementations.
  return displayRunStatus(run.status, run.tasks)
}

/**
 * The panel body.
 * @param props - Session projection seat and this bundle's translator.
 * @returns the run list, or the empty state when the Session has no runs.
 */
export function PipelinePanel({ useProjection, t, sessionId, openAside }: PipelinePanelProps) {
  const view = readPipelineView(useProjection('pipeline'))
  const runs = view === undefined ? [] : [...view.runs].reverse()
  const live = runs.some(run => run.status === 'running')
  const now = useNow(live)
  const [toggled, setToggled] = useState<Readonly<Record<string, boolean>>>({})
  const [selected, setSelected] = useState<Readonly<Record<string, string | undefined>>>({})

  if (runs.length === 0) {
    return (
      <div className="dsh-pipeline-root">
        <p className="dsh-pipeline-empty">{t('panel.empty')}</p>
        <p className="dsh-pipeline-emptyHint">{t('panel.emptyHint')}</p>
        <p className="dsh-pipeline-emptyExample">{t('panel.emptyExample')}</p>
      </div>
    )
  }

  return (
    <div className="dsh-pipeline-root">
      <ul className="dsh-pipeline-runs">
        {runs.map((run, index) => {
          const expanded = toggled[run.runId] ?? index === 0
          const done = run.tasks.filter(task => task.status === 'done' || task.status === 'awaiting_human').length
          const status = displayStatus(run)
          return (
            <li key={run.runId} className="dsh-pipeline-run">
              <button
                type="button"
                className="dsh-pipeline-runHeader"
                aria-expanded={expanded}
                title={fill(t('run.label'), {
                  template: `${run.templateId} v${run.templateVersion}`,
                  status: t(`run.status.${status}`),
                })}
                onClick={() => {
                  setToggled(previous => ({ ...previous, [run.runId]: !expanded }))
                }}
              >
                <span className="dsh-pipeline-chevron" aria-hidden>{expanded ? '▾' : '▸'}</span>
                <span className="dsh-pipeline-runTitle">
                  {run.templateId} <span className="dsh-pipeline-duration">{fill(t('run.version'), { version: run.templateVersion })}</span>
                  {run.resumedFrom === undefined
                    ? null
                    : (
                      <span className="dsh-pipeline-tag" title={t('runs.resumedFromHint')}>
                        {fill(t('panel.resumedFrom'), { run: run.resumedFrom })}
                      </span>
                    )}
                </span>
                <span className="dsh-pipeline-runMeta">
                  <span className="dsh-pipeline-status" data-status={status}>{t(`run.status.${status}`)}</span>
                  <span>{fill(t('run.progress'), { done, total: run.tasks.length })}</span>
                  <span className="dsh-pipeline-duration">
                    {elapsed(t, run.startedAt, run.endedAt, run.status === 'running', now)}
                  </span>
                </span>
              </button>
              {expanded
                ? (
                  <>
                    <DagGraph
                      tasks={panelGraph(run, t)}
                      t={t}
                      groups={instanceGroups(run.instances, run.tasks, t)}
                      exportName={run.runId}
                      selected={selected[run.runId]}
                      onSelect={id => { setSelected(previous => ({ ...previous, [run.runId]: id })) }}
                    />
                    {(run.gates ?? []).map(gate => (
                      <p key={gate.taskId} className="dsh-pipeline-gate">
                        <span>⏸ {t('task.gateOpen')}</span>
                        <span className="dsh-pipeline-gateTargets">
                          {t('task.gateTargets')}: {gate.targets.join(' · ')}
                        </span>
                      </p>
                    ))}
                    <ul className="dsh-pipeline-tasks">
                      {run.tasks.map(task => (
                        <TaskRow
                          key={task.id}
                          task={task}
                          t={t}
                          now={now}
                          onOpenAside={task.childSessionId === undefined
                            ? undefined
                            : () => { openAside(task.childSessionId as string, sessionId) }}
                        />
                      ))}
                    </ul>
                  </>
                )
                : null}
            </li>
          )
        })}
      </ul>
    </div>
  )
}

/**
 * Turn one projected run into graph nodes.
 * @param run - the projected run.
 * @param t - translator.
 * @returns nodes with their edges and a subtitle naming the provider.
 */
export function panelGraph(run: RunView, t: Translate): DagGraphTask[] {
  return run.tasks.map(task => {
    // The state line already names the status, so the second line only adds what
    // it cannot say: the attempt this node is on, or that its output was carried.
    const subtitle = (task.attempts ?? 1) > 1
      ? fill(t('task.attemptCountInferred'), { n: task.attempts ?? 1 })
      : task.restored === true
        ? t('task.restored')
        : task.agent ?? (task.error === undefined ? undefined : t('task.status.failed'))
    return {
      id: task.id,
      title: task.id,
      status: task.status,
      dependsOn: task.dependsOn,
      ...subtitle === undefined ? {} : { subtitle },
      detail: task.error ?? task.output,
      instruction: task.title,
      ...task.round === undefined ? {} : { round: task.round },
      ...task.owner === undefined ? {} : { owner: task.owner },
    }
  })
}

function TaskRow({ task, t, now, onOpenAside }: {
  task: TaskView
  t: Translate
  now: number
  /** Absent when the task recorded no child Session to open. */
  onOpenAside: (() => void) | undefined
}) {
  const duration = task.startedAt === undefined
    ? UNKNOWN_DURATION
    : elapsed(t, task.startedAt, task.endedAt, task.status === 'in_progress', now)
  const label = task.title ?? task.id
  return (
    <li className="dsh-pipeline-task" data-status={task.status}>
      <span className="dsh-pipeline-taskIcon" role="img" aria-label={t(`task.status.${task.status}`)}>
        {glyphOf(task.status)}
      </span>
      <span className="dsh-pipeline-taskTitle" title={label}>{label}</span>
      {(task.round ?? 1) > 1
        ? <span className="dsh-pipeline-tag">{fill(t('task.round'), { n: task.round ?? 1 })}</span>
        : null}
      {(task.attempts ?? 1) > 1
        ? <span className="dsh-pipeline-tag">{fill(t('task.attemptCountInferred'), { n: task.attempts ?? 1 })}</span>
        : null}
      {task.instance === undefined
        ? null
        : <span className="dsh-pipeline-tag" title={fill(t('task.instancePath'), { path: task.instance })}>{task.instance}</span>}
      {task.human === true
        ? <span className="dsh-pipeline-tag" title={t('task.gateOpen')}>{t('task.gate')}</span>
        : null}
      {task.restored === true
        ? <span className="dsh-pipeline-tag" title={t('task.restoredHint')}>{t('task.restored')}</span>
        : null}
      {onOpenAside === undefined
        ? <span className="dsh-pipeline-duration">{duration}</span>
        : (
          <span className="dsh-pipeline-taskActions">
            <span className="dsh-pipeline-duration">{duration}</span>
            {/* The panel is itself a tab of this Session's right sidebar, so this
                opens the child's conversation in a second pane beside the graph
                rather than navigating away from the run. An icon rather than a
                label: the column is narrow and the task title needs the room. */}
            <button
              type="button"
              className="dsh-pipeline-taskAside"
              aria-label={t('panel.openAside')}
              title={t('panel.openAsideHint')}
              onClick={onOpenAside}
            >
              <IconCompareSplitOutlineRegular size={13} aria-hidden />
            </button>
          </span>
        )}
      {task.error === undefined ? null : <p className="dsh-pipeline-error">{task.error}</p>}
      {task.output === undefined ? null : (
        <details className="dsh-pipeline-output">
          <summary>{t('task.output')}</summary>
          <pre>{task.output}</pre>
        </details>
      )}
    </li>
  )
}

/**
 * @param status - task state.
 * @returns a glyph that reads without colour.
 */
function glyphOf(status: TaskStatus): string {
  switch (status) {
    case 'pending': return '○'
    case 'in_progress': return '◐'
    case 'awaiting_human': return '⏸'
    case 'done': return '●'
    case 'failed': return '✕'
    case 'skipped': return '⤼'
  }
}

/** Re-render every second only while a run is in flight. */
function useNow(live: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!live) return
    setNow(Date.now())
    const timer = setInterval(() => { setNow(Date.now()) }, 1000)
    return () => { clearInterval(timer) }
  }, [live])
  return now
}
