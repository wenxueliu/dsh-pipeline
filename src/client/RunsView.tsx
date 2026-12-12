/**
 * Runs tab: every indexed run on this host, and one run's DAG detail.
 *
 * The list keeps the table shape an operator expects — run, template, status,
 * progress, start, elapsed, actions — and the detail draws the run's recorded
 * graph with each node's live state.
 * @module dsh-pipeline/client/RunsView
 */

import { useCallback, useEffect, useMemo, useState } from 'react'
import { IconSearchOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { fetchRunDetail, fetchRuns, fetchTemplateDetail } from './catalog.ts'
import type { Translate } from './contract.ts'
import { DagGraph } from './DagGraph.tsx'
import type { DagGraphTask } from './DagGraph.tsx'
import { instanceGroups } from './groups.ts'
import { fill } from './locales.ts'
import type { IndexedRunView, RetryPolicyView, RunDisplayStatus, TaskConfigView, TemplateVersionView } from './wire.ts'
import { TaskView } from './TaskView.tsx'
import { AttemptLine, EmptyState, Notice, PageFrame, elapsed, progressOf, runStatusLabel, when } from './ui.tsx'
import { displayRunStatus, gatesOf } from './wire.ts'

/** Props of the runs tab. */
export interface RunsViewProps {
  t: Translate
  locale: string | undefined
  /** Open the session that owns a run. */
  openSession: (sessionId: string) => void
  /** Open one run's detail; used to jump from a run back to its template and return. */
  openRun?: ((runId: string) => void) | undefined
  /** Open the template a run came from. */
  openTemplate: (templateId: string) => void
  /** Run selected before this tab mounted, when the page was opened from elsewhere. */
  initialRunId?: string | undefined
}

/** Loaded catalog state. */
type CatalogState =
  | { status: 'loading' }
  | { status: 'failed'; message: string }
  | { status: 'ready'; runs: IndexedRunView[] }

/** Status bucket for the filter chips. */
type StatusFilter = 'all' | RunDisplayStatus

/**
 * The runs tab.
 * @param props - translator, locale, navigation callbacks, and an optional run to open.
 * @returns the list or one run's detail.
 */
export function RunsView({ t, locale, openSession, openTemplate, initialRunId }: RunsViewProps) {
  const [state, setState] = useState<CatalogState>({ status: 'loading' })
  const [refreshing, setRefreshing] = useState(false)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<StatusFilter>('all')
  const [selected, setSelected] = useState<string | undefined>(initialRunId)

  useEffect(() => { setSelected(initialRunId) }, [initialRunId])

  const load = useCallback(async (initial: boolean) => {
    if (!initial) setRefreshing(true)
    try {
      setState({ status: 'ready', runs: await fetchRuns() })
    } catch (error: unknown) {
      setState(previous => previous.status === 'ready' ? previous : {
        status: 'failed',
        message: error instanceof Error ? error.message : String(error),
      })
    } finally {
      if (!initial) setRefreshing(false)
    }
  }, [])

  const runs = state.status === 'ready' ? state.runs : []
  const live = runs.some(run => run.status === 'running')
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!live) return
    setNow(Date.now())
    const timer = setInterval(() => { setNow(Date.now()) }, 1000)
    return () => { clearInterval(timer) }
  }, [live])

  useEffect(() => { void load(true) }, [load])

  const filtered = useMemo(() => {
    const keyword = query.trim().toLowerCase()
    return runs.filter(run => {
      if (filter !== 'all' && displayRunStatus(run.status, run.tasks) !== filter) return false
      if (keyword === '') return true
      return [run.templateName, run.templateId, run.runId, run.sessionId]
        .some(value => value.toLowerCase().includes(keyword))
    })
  }, [runs, query, filter])

  if (selected !== undefined) {
    return (
      <RunDetailView
        t={t}
        locale={locale}
        runId={selected}
        onBack={() => { setSelected(undefined) }}
        openSession={openSession}
        openTemplate={openTemplate}
        openRun={setSelected}
      />
    )
  }

  // `awaiting_human` is a filter of its own: a run waiting for a person is the
  // one thing an operator most wants to find, and it is not "running".
  const filters: readonly StatusFilter[] = ['all', 'running', 'awaiting_human', 'succeeded', 'failed', 'aborted']

  return (
    <PageFrame
      title={t('workflows.title')}
      subtitle={t('workflows.subtitle')}
      actions={(
        <>
          {state.status === 'ready' ? <span className="dsh-pipeline-pageCount">{fill(t('runs.count'), { n: runs.length })}</span> : null}
          <button type="button" className="dsh-pipeline-refresh" disabled={refreshing} onClick={() => { void load(false) }}>
            {refreshing ? t('workflows.refreshing') : t('workflows.refresh')}
          </button>
        </>
      )}
      foot={t('workflows.readOnly')}
    >
      <div className="dsh-pipeline-toolbar">
        <label className="dsh-pipeline-search">
          <IconSearchOutlineRegular size={14} aria-hidden />
          <input
            type="search"
            value={query}
            placeholder={t('runs.searchPlaceholder')}
            aria-label={t('runs.search')}
            onChange={event => { setQuery(event.target.value) }}
          />
        </label>
        <div className="dsh-pipeline-chips" role="group" aria-label={t('runs.colStatus')}>
          {filters.map(item => (
            <button
              key={item}
              type="button"
              className="dsh-pipeline-chip"
              aria-pressed={filter === item}
              onClick={() => { setFilter(item) }}
            >
              {item === 'all' ? t('runs.filterAll') : t(`run.status.${item}`)}
            </button>
          ))}
        </div>
      </div>

      {state.status === 'loading' ? <p className="dsh-pipeline-pageNote">{t('workflows.loading')}</p> : null}
      {state.status === 'failed'
        ? <Notice message={`${t('workflows.failed')} ${state.message}`} onRetry={() => { void load(false) }} retryLabel={t('workflows.retry')} />
        : null}
      {state.status === 'ready' && runs.length === 0
        ? <EmptyState title={t('runs.empty')} hint={t('runs.emptyHint')} />
        : null}
      {state.status === 'ready' && runs.length > 0 && filtered.length === 0
        ? <EmptyState title={t('runs.empty')} />
        : null}

      {filtered.length === 0 ? null : (
        <div className="dsh-pipeline-tableWrap">
          <table className="dsh-pipeline-table">
            <thead>
              <tr>
                <th scope="col">{t('runs.colName')}</th>
                <th scope="col">{t('runs.colTemplate')}</th>
                <th scope="col">{t('runs.colStatus')}</th>
                <th scope="col">{t('runs.colProgress')}</th>
                <th scope="col">{t('runs.colStarted')}</th>
                <th scope="col">{t('runs.colDuration')}</th>
                <th scope="col">{t('runs.colActions')}</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map(run => {
                const { done, total } = progressOf(run)
                const status = displayRunStatus(run.status, run.tasks)
                return (
                  <tr key={run.runId}>
                    <td>
                      <button type="button" className="dsh-pipeline-link" onClick={() => { setSelected(run.runId) }}>
                        <span className="dsh-pipeline-mono">{run.runId}</span>
                        <span className="dsh-pipeline-ellipsis" title={run.sessionId}>{run.sessionId}</span>
                      </button>
                    </td>
                    <td>
                      <button
                        type="button"
                        className="dsh-pipeline-link dsh-pipeline-linkInline"
                        title={t('runs.openTemplate')}
                        onClick={() => { openTemplate(run.templateId) }}
                      >
                        <span className="dsh-pipeline-strong">{run.templateName}</span>
                        <span className="dsh-pipeline-tag">{fill(t('templates.version'), { version: run.templateVersion })}</span>
                      </button>
                    </td>
                    <td><span className="dsh-pipeline-status" data-status={status}>{runStatusLabel(t, status)}</span></td>
                    <td>
                      <span className="dsh-pipeline-mono">{fill(t('run.progress'), { done, total })}</span>
                      <span className="dsh-pipeline-meter" aria-hidden>
                        <span style={{ width: `${total === 0 ? 0 : Math.round((done / total) * 100)}%` }} data-status={status} />
                      </span>
                    </td>
                    <td className="dsh-pipeline-cellText">{when(run.startedAt, locale)}</td>
                    <td className="dsh-pipeline-mono">{elapsed(t, run.startedAt, run.endedAt, run.status === 'running', now)}</td>
                    <td>
                      <span className="dsh-pipeline-rowActions">
                        <button type="button" className="dsh-pipeline-refresh" onClick={() => { setSelected(run.runId) }}>
                          {t('runs.open')}
                        </button>
                        <button type="button" className="dsh-pipeline-refresh" onClick={() => { openSession(run.sessionId) }}>
                          {t('runs.openSession')}
                        </button>
                      </span>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
      {state.status === 'ready' && runs.length > 0 ? <p className="dsh-pipeline-pageFoot">{fill(t('runs.retention'), { n: 400 })}</p> : null}
    </PageFrame>
  )
}

/** Props of the run detail view. */
export interface RunDetailViewProps {
  t: Translate
  locale: string | undefined
  runId: string
  onBack: () => void
  openSession: (sessionId: string) => void
  openTemplate: (templateId: string) => void
  /** Jump to another run — the one this run resumed, when it has one. */
  openRun: (runId: string) => void
}

/** Loaded detail state. */
type DetailState =
  | { status: 'loading' }
  | { status: 'failed'; message: string }
  | { status: 'ready' }
  | { status: 'missing' }

/**
 * One run: status facts, its DAG, and a per-task table with outputs.
 * @param props - run id and navigation callbacks.
 * @returns the detail view.
 */
function RunDetailView({ t, locale, runId, onBack, openSession, openTemplate, openRun }: RunDetailViewProps) {
  const [detail, setDetail] = useState<IndexedRunView | undefined>(undefined)
  const [state, setState] = useState<DetailState>({ status: 'loading' })
  const [taskId, setTaskId] = useState<string | undefined>(undefined)
  const [version, setVersion] = useState<TemplateVersionView | undefined>(undefined)
  const [originVersions, setOriginVersions] = useState<Record<string, TemplateVersionView | undefined>>({})
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    const controller = new AbortController()
    setState({ status: 'loading' })
    fetchRunDetail(runId, controller.signal)
      .then(result => {
        setDetail(result.run)
        setState({ status: 'ready' })
      })
      .catch((error: unknown) => {
        if (error instanceof DOMException && error.name === 'AbortError') return
        const missing = typeof error === 'object' && error !== null && 'status' in error && error.status === 404
        setState(missing ? { status: 'missing' } : { status: 'failed', message: error instanceof Error ? error.message : String(error) })
      })
    return () => { controller.abort() }
  }, [runId])

  // The task detail shows the instruction the node was authored with, which lives
  // on the template version rather than on the run. Fetch it separately and
  // tolerate its absence: a deleted template must not break the run view.
  const templateId = detail?.templateId
  const templateVersion = detail?.templateVersion
  useEffect(() => {
    if (templateId === undefined || templateVersion === undefined) return
    const controller = new AbortController()
    fetchTemplateDetail(templateId, controller.signal)
      .then(result => {
        setVersion(result.template.versions.find(item => item.version === templateVersion))
      })
      .catch(() => { setVersion(undefined) })
    return () => { controller.abort() }
  }, [templateId, templateVersion])

  // A spliced task's instruction lives on the version it came from, so the task
  // detail needs every instance's version too. Failures are tolerated: a retired
  // template must not break the run view.
  const instances = detail?.instances
  const instancesKey = instances?.map(instance => `${instance.path}:${instance.templateId}:${String(instance.templateVersion)}`).join('|')
  useEffect(() => {
    if (instances === undefined || instances.length === 0) {
      setOriginVersions({})
      return
    }
    const controller = new AbortController()
    void Promise.all(instances.map(async instance => {
      try {
        const result = await fetchTemplateDetail(instance.templateId, controller.signal)
        return [instance.path, result.template.versions.find(item => item.version === instance.templateVersion)] as const
      } catch {
        return [instance.path, undefined] as const
      }
    })).then(entries => {
      if (controller.signal.aborted) return
      setOriginVersions(Object.fromEntries(entries))
    })
    return () => { controller.abort() }
  }, [detail?.runId, instancesKey])

  const live = detail?.status === 'running'
  useEffect(() => {
    if (live !== true) return
    setNow(Date.now())
    const timer = setInterval(() => { setNow(Date.now()) }, 1000)
    return () => { clearInterval(timer) }
  }, [live])

  const back = <button type="button" className="dsh-pipeline-refresh" onClick={onBack}>{t('runs.back')}</button>

  if (state.status === 'loading') {
    return <PageFrame title={t('workflows.loading')} actions={back}><p className="dsh-pipeline-pageNote">{t('workflows.loading')}</p></PageFrame>
  }
  if (state.status === 'missing') {
    return <PageFrame title={t('runs.notFound')} actions={back}><Notice message={t('runs.notFound')} /></PageFrame>
  }
  if (state.status === 'failed') {
    return <PageFrame title={runId} actions={back}><Notice message={state.message} /></PageFrame>
  }
  if (detail === undefined) {
    return <PageFrame title={runId} actions={back}><Notice message={t('runs.notFound')} /></PageFrame>
  }

  const { done, total } = progressOf(detail)
  const status = displayRunStatus(detail.status, detail.tasks)
  const gates = gatesOf(detail.tasks)
  const graphTasks = runGraph(detail, t)
  const graphGroups = instanceGroups(detail.instances, detail.tasks, t)
  const params = detail.params === undefined ? undefined : describeParams(detail.params)
  const selectedTask = detail.tasks.find(task => task.id === taskId)

  // One node selected shows its detail in place of the graph: the graph is how you
  // pick a node, so keeping both would only push the detail below the fold.
  if (selectedTask !== undefined) {
    return (
      <PageFrame
        title={`${detail.templateName} · ${fill(t('templates.version'), { version: detail.templateVersion })}`}
        subtitle={`${detail.runId} · ${when(detail.startedAt, locale)}`}
        actions={back}
        foot={t('workflows.readOnly')}
      >
        <TaskView
          t={t}
          locale={locale}
          run={detail}
          task={selectedTask}
          version={version}
          originVersions={originVersions}
          onBack={() => { setTaskId(undefined) }}
          onSelectTask={setTaskId}
          openSession={openSession}
          openTemplate={openTemplate}
        />
      </PageFrame>
    )
  }

  return (
    <PageFrame
      title={`${detail.templateName} · ${fill(t('templates.version'), { version: detail.templateVersion })}`}
      subtitle={`${detail.runId} · ${when(detail.startedAt, locale)}`}
      actions={(
        <>
          <button type="button" className="dsh-pipeline-refresh" onClick={() => { openTemplate(detail.templateId) }}>
            {t('runs.openTemplate')}
          </button>
          <button type="button" className="dsh-pipeline-refresh" onClick={() => { openSession(detail.sessionId) }}>
            {t('runs.openSession')}
          </button>
          {back}
        </>
      )}
      foot={t('workflows.readOnly')}
    >
      <dl className="dsh-pipeline-facts">
        <div>
          <dt>{t('runs.colStatus')}</dt>
          <dd><span className="dsh-pipeline-status" data-status={status}>{runStatusLabel(t, status)}</span></dd>
        </div>
        <div>
          <dt>{t('runs.colProgress')}</dt>
          <dd className="dsh-pipeline-mono">{fill(t('run.progress'), { done, total })}</dd>
        </div>
        <div>
          <dt>{t('runs.colDuration')}</dt>
          <dd className="dsh-pipeline-mono">{elapsed(t, detail.startedAt, detail.endedAt, detail.status === 'running', now)}</dd>
        </div>
        <div>
          <dt>{t('runs.colTemplate')}</dt>
          <dd>
            <button
              type="button"
              className="dsh-pipeline-link dsh-pipeline-linkInline dsh-pipeline-mono"
              title={t('runs.openTemplate')}
              onClick={() => { openTemplate(detail.templateId) }}
            >
              {detail.templateName} {fill(t('templates.version'), { version: detail.templateVersion })}
            </button>
          </dd>
        </div>
        {detail.instances === undefined || detail.instances.length === 0 ? null : (
          <div>
            <dt>{t('runs.instances')}</dt>
            <dd>
              <span className="dsh-pipeline-instances">
                {detail.instances.map(instance => (
                  <button
                    key={instance.path}
                    type="button"
                    className="dsh-pipeline-link dsh-pipeline-linkInline dsh-pipeline-mono"
                    title={instance.path}
                    onClick={() => { openTemplate(instance.templateId) }}
                  >
                    {instance.path} → {instance.templateName} {fill(t('templates.version'), { version: instance.templateVersion })}
                  </button>
                ))}
              </span>
            </dd>
          </div>
        )}
        {detail.resumedFrom === undefined ? null : (
          <div>
            <dt>{t('runs.resumedFrom')}</dt>
            <dd>
              <button
                type="button"
                className="dsh-pipeline-link dsh-pipeline-linkInline dsh-pipeline-mono"
                title={t('runs.resumedFromHint')}
                onClick={() => { openRun(detail.resumedFrom as string) }}
              >
                {detail.resumedFrom}
              </button>
            </dd>
          </div>
        )}
        {detail.containerSessionId === undefined ? null : (
          <div>
            <dt>{t('runs.container')}</dt>
            <dd>
              <button
                type="button"
                className="dsh-pipeline-link dsh-pipeline-linkInline dsh-pipeline-mono"
                title={t('runs.containerHint')}
                onClick={() => { openSession(detail.containerSessionId as string) }}
              >
                {t('runs.containerOpen')}
              </button>
            </dd>
          </div>
        )}
        <div>
          <dt>{t('runs.session')}</dt>
          <dd className="dsh-pipeline-mono dsh-pipeline-ellipsis" title={detail.sessionId}>{detail.sessionId}</dd>
        </div>
      </dl>

      {gates.map(gate => (
        <p key={gate.taskId} className="dsh-pipeline-gate">
          <span>⏸ {t('task.gateOpen')}</span>
          <span className="dsh-pipeline-gateTargets">
            {t('task.gateTargets')}: {gate.targets.join(' · ')}
          </span>
        </p>
      ))}

      <section className="dsh-pipeline-section">
        <header className="dsh-pipeline-sectionHead">
          <h2 className="dsh-pipeline-sectionTitle">{t('runs.graphTitle')}</h2>
          <p className="dsh-pipeline-sectionHint">{t('runs.graphHint')}</p>
        </header>
        <DagGraph
          tasks={graphTasks}
          t={t}
          groups={graphGroups}
          exportName={detail.runId}
          selected={taskId}
          onSelect={setTaskId}
        />
      </section>

      <section className="dsh-pipeline-section">
        <header className="dsh-pipeline-sectionHead">
          <h2 className="dsh-pipeline-sectionTitle">{t('runs.taskList')}</h2>
        </header>
        <div className="dsh-pipeline-tableWrap">
          <table className="dsh-pipeline-table">
            <thead>
              <tr>
                <th scope="col">ID</th>
                <th scope="col">{t('runs.colStatus')}</th>
                <th scope="col">{t('runs.colRuntime')}</th>
                <th scope="col">{t('runs.colRetry')}</th>
                <th scope="col">{t('dag.dependsOn')}</th>
                <th scope="col">{t('task.output')}</th>
              </tr>
            </thead>
            <tbody>
              {detail.tasks.map(task => (
                <tr key={task.id} data-selected={task.id === taskId ? 'true' : 'false'}>
                  <td>
                    <button type="button" className="dsh-pipeline-link" onClick={() => { setTaskId(task.id) }}>
                      <span className="dsh-pipeline-mono">{task.id}</span>
                      {task.title === undefined ? null : <span className="dsh-pipeline-ellipsis" title={task.title}>{task.title}</span>}
                    </button>
                    {task.instance === undefined
                      ? null
                      : <span className="dsh-pipeline-tag" title={fill(t('task.instancePath'), { path: task.instance })}>{task.instance}</span>}
                    {task.owner === undefined
                      ? null
                      : <span className="dsh-pipeline-owner" title={t('task.ownerHint')}>{task.owner}</span>}
                  </td>
                  <td>
                    <span className="dsh-pipeline-status" data-status={task.status}>{t(`task.status.${task.status}`)}</span>
                    {(task.round ?? 1) > 1
                      ? <span className="dsh-pipeline-tag">{fill(t('task.round'), { n: task.round ?? 1 })}</span>
                      : null}
                    {task.human === true
                      ? <span className="dsh-pipeline-tag" title={t('task.gateOpen')}>{t('task.gate')}</span>
                      : null}
                    {task.check === true
                      ? <span className="dsh-pipeline-tag" title={t('task.checkHint')}>{t('task.check')}</span>
                      : null}
                    {task.restored === true
                      ? <span className="dsh-pipeline-tag" data-restored="true" title={t('task.restoredHint')}>{t('task.restored')}</span>
                      : null}
                    <AttemptLine
                      attempts={task.attempts}
                      maxAttempts={detail.retry?.[task.id]?.maxAttempts}
                      failure={task.failure}
                      t={t}
                    />
                  </td>
                  <td>
                    <RuntimeCell
                      config={detail.config?.[task.id]}
                      fallback={{ provider: task.agent, model: task.model, agentPreset: task.agentPreset }}
                    />
                  </td>
                  <td><RetryCell policy={detail.retry?.[task.id]} attempts={task.attempts} t={t} /></td>
                  <td>{task.dependsOn.length === 0 ? '—' : task.dependsOn.join(', ')}</td>
                  <td className="dsh-pipeline-cellText">
                    {task.error === undefined ? null : <span className="dsh-pipeline-error dsh-pipeline-errorCell">{task.error}</span>}
                    {task.output === undefined ? null : <TaskOutput text={task.output} />}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="dsh-pipeline-section">
        <header className="dsh-pipeline-sectionHead">
          <h2 className="dsh-pipeline-sectionTitle">{t('runs.params')}</h2>
        </header>
        {params === undefined
          ? <EmptyState title={t('runs.noParams')} />
          : <pre className="dsh-pipeline-pre">{params}</pre>}
      </section>
    </PageFrame>
  )
}

/**
 * The runtime a task actually ran with: the run's recorded resolution, or — for a
 * row written before resolutions were recorded — whatever the catalog kept.
 * @param props - the recorded config and the per-task fallback fields.
 * @returns the provider and the knobs that were set, one per line.
 */
function RuntimeCell({ config, fallback }: {
  config: TaskConfigView | undefined
  fallback: { provider?: string | undefined; model?: string | undefined; agentPreset?: string | undefined }
}) {
  const provider = config?.provider ?? fallback.provider
  const model = config?.model ?? fallback.model
  const preset = config?.agentPreset ?? fallback.agentPreset
  const extras = [
    config?.reasoningEffort === undefined ? undefined : `effort=${config.reasoningEffort}`,
    config?.maxTokens === undefined ? undefined : `maxTokens=${String(config.maxTokens)}`,
  ].filter((value): value is string => value !== undefined)
  if (provider === undefined) return <span className="dsh-pipeline-configUnset">—</span>
  return (
    <span className="dsh-pipeline-runtime">
      <span className="dsh-pipeline-mono">{provider}</span>
      {model === undefined ? null : <span className="dsh-pipeline-mono dsh-pipeline-runtimeModel">{model}</span>}
      {preset === undefined ? null : <span className="dsh-pipeline-tag">{preset}</span>}
      {extras.length === 0 ? null : <span className="dsh-pipeline-runtimeExtra">{extras.join(' · ')}</span>}
    </span>
  )
}

/**
 * The retry policy a task actually ran under, as the run resolved it.
 *
 * A row recorded before policies existed, or a task that authored none, shows a
 * dash rather than "1 attempt": the catalog cannot tell those two apart, and
 * inventing a decision the author never made is worse than admitting the gap.
 * @param props - the recorded policy, the attempts it produced, and the translator.
 * @returns the policy, or a dash when the run recorded none.
 */
function RetryCell({ policy, attempts, t }: {
  policy: RetryPolicyView | undefined
  attempts: number | undefined
  t: Translate
}) {
  if (policy === undefined) return <span className="dsh-pipeline-configUnset">—</span>
  return (
    <span className="dsh-pipeline-runtime">
      <span className="dsh-pipeline-mono">{fill(t('runs.retryPolicy'), { n: policy.maxAttempts ?? 1 })}</span>
      {policy.backoffMs === undefined
        ? null
        : <span className="dsh-pipeline-runtimeExtra">{fill(t('runs.retryWait'), { ms: policy.backoffMs })}</span>}
      {attempts !== undefined && attempts > 1
        ? <span className="dsh-pipeline-tag">{fill(t('task.attemptCountInferred'), { n: attempts })}</span>
        : null}
    </span>
  )
}

/**
 * One task's output behind a disclosure, so a long artifact does not push the
 * table apart.
 * @param props - the recorded output text.
 * @returns the disclosure.
 */
function TaskOutput({ text }: { text: string }) {
  return (
    <details className="dsh-pipeline-output">
      <summary>{text.length > 120 ? `${text.slice(0, 120)}…` : text}</summary>
      <pre>{text}</pre>
    </details>
  )
}

/**
 * Turn a catalog row into graph nodes.
 * @param run - one indexed run.
 * @param t - translator, so the fallback subtitle is a label rather than a wire value.
 * @returns nodes with their recorded edges and a subtitle naming the provider.
 */
export function runGraph(run: IndexedRunView, t: Translate): DagGraphTask[] {
  return run.tasks.map(task => {
    // The state line already names the status, so the second line only adds what
    // the state cannot say: the attempt this node is on, or that its output was
    // carried over rather than produced.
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
      ...task.check === true ? { check: true } : {},
    }
  })
}

/**
 * Render run parameters as readable JSON.
 * @param params - the recorded parameters.
 * @returns pretty JSON, or the raw value when it is not serializable.
 */
function describeParams(params: unknown): string {
  try {
    return JSON.stringify(params, null, 2)
  } catch {
    return String(params)
  }
}
