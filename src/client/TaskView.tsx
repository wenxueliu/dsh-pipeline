/**
 * Task detail: one node of one run, in full.
 *
 * A run's table answers "what happened across the graph"; this view answers
 * "what happened to this node" — its runtime, its span, its instruction from the
 * template version, its recorded output or error, and a way into the child Session
 * that did the work.
 *
 * It reads only what the run recorded, plus the template version for the
 * instruction. Nothing here is inferred: a field the catalog did not record shows
 * as unset rather than being reconstructed.
 * @module dsh-pipeline/client/TaskView
 */

import type { Translate } from './contract.ts'
import { fill } from './locales.ts'
import type { CheckView, IndexedRunView, IndexedTaskView, TemplateVersionView, TaskConfigView } from './wire.ts'
import { gatesOf } from './wire.ts'
import { attemptLabel, elapsed, failureLabel, runStatusLabel } from './ui.tsx'

/** Props of the task detail view. */
export interface TaskViewProps {
  t: Translate
  locale: string | undefined
  run: IndexedRunView
  task: IndexedTaskView
  /** The root template version this run executed, when the template still exists. */
  version: TemplateVersionView | undefined
  /** Versions spliced into this run, keyed by instance path, when they still exist. */
  originVersions?: Readonly<Record<string, TemplateVersionView | undefined>> | undefined
  onBack: () => void
  /** Move to another task of the same run. */
  onSelectTask: (taskId: string) => void
  openSession: (sessionId: string) => void
  openTemplate: (templateId: string) => void
}

/**
 * Render one task's detail.
 * @param props - the run, the task, and the navigation callbacks.
 * @returns the detail panel.
 */
export function TaskView({
  t,
  locale,
  run,
  task,
  version,
  originVersions,
  onBack,
  onSelectTask,
  openSession,
  openTemplate,
}: TaskViewProps) {
  const config = run.config?.[task.id]
  // A spliced task's instruction lives on the version it came from, under its
  // local id; a root task's lives on the run's own template version.
  const origin = task.instance === undefined
    ? undefined
    : run.instances?.find(instance => instance.path === task.instance)
  const originVersion = task.instance === undefined ? version : originVersions?.[task.instance]
  const instruction = originVersion?.tasks.find(item => task.instance === undefined
    ? item.id === task.id
    : `${task.instance}.${item.id}` === task.id)
  const siblings = run.tasks
  const index = siblings.findIndex(item => item.id === task.id)
  const previous = index > 0 ? siblings[index - 1] : undefined
  const next = index >= 0 ? siblings[index + 1] : undefined
  // The same derivation the run views use, so a task page never disagrees with
  // the row that opened it about what a gate can be sent back to.
  const gateTargets = gatesOf(run.tasks).find(gate => gate.taskId === task.id)?.targets ?? []
  const span = task.startedAt === undefined
    ? undefined
    : elapsed(t, task.startedAt, task.endedAt, task.status === 'in_progress', Date.now())

  return (
    <section className="dsh-pipeline-taskDetail" aria-label={task.id}>
      <header className="dsh-pipeline-taskHead">
        <div className="dsh-pipeline-taskHeadMain">
          <h2 className="dsh-pipeline-taskHeadTitle">{task.title ?? task.id}</h2>
          <p className="dsh-pipeline-taskHeadId dsh-pipeline-mono">{task.id}</p>
        </div>
        <div className="dsh-pipeline-taskHeadActions">
          {previous === undefined
            ? null
            : (
              <button type="button" className="dsh-pipeline-refresh" onClick={() => { onSelectTask(previous.id) }}>
                ← {t('task.previous')}
              </button>
            )}
          {next === undefined
            ? null
            : (
              <button type="button" className="dsh-pipeline-refresh" onClick={() => { onSelectTask(next.id) }}>
                {t('task.next')} →
              </button>
            )}
          <button type="button" className="dsh-pipeline-refresh" onClick={onBack}>{t('task.backToRun')}</button>
        </div>
      </header>

      <dl className="dsh-pipeline-facts">
        {origin === undefined
          ? null
          : (
            <div>
              <dt>{t('task.subPipeline')}</dt>
              <dd>
                <button
                  type="button"
                  className="dsh-pipeline-link dsh-pipeline-linkInline dsh-pipeline-mono"
                  title={fill(t('task.instancePath'), { path: origin.path })}
                  onClick={() => { openTemplate(origin.templateId) }}
                >
                  {origin.path} → {origin.templateName} {fill(t('templates.version'), { version: origin.templateVersion })}
                </button>
              </dd>
            </div>
          )}
        <div>
          <dt>{t('runs.colStatus')}</dt>
          <dd><span className="dsh-pipeline-status" data-status={task.status}>{t(`task.status.${task.status}`)}</span></dd>
        </div>
        <div>
          <dt>{t('task.owner')}</dt>
          <dd>
            {task.owner === undefined
              ? <span className="dsh-pipeline-configUnset" title={t('task.ownerHint')}>{t('task.ownerUnset')}</span>
              : <span title={t('task.ownerHint')}>{task.owner}</span>}
          </dd>
        </div>
        {(task.round ?? 1) > 1 ? (
          <div>
            <dt>{t('task.roundLabel')}</dt>
            <dd className="dsh-pipeline-mono">{fill(t('task.round'), { n: task.round ?? 1 })}</dd>
          </div>
        ) : null}
        {task.check === true ? (
          <>
            <div>
              <dt>{t('task.check')}</dt>
              <dd>{t('task.checkHint')}</dd>
            </div>
            <div>
              <dt>{t('task.checkReturns')}</dt>
              <dd className="dsh-pipeline-mono">
                {fill(t('task.checkReturnsValue'), { n: task.returns ?? 0, max: instruction?.maxReturns ?? 2 })}
              </dd>
            </div>
          </>
        ) : null}
        {(task.attempts ?? 1) > 1 || task.restored === true ? (
          <div>
            <dt>{t('task.attempts')}</dt>
            <dd className="dsh-pipeline-mono">
              {task.restored === true
                ? t('task.restored')
                : attemptLabel(t, task.attempts ?? 1, run.retry?.[task.id]?.maxAttempts)}
            </dd>
          </div>
        ) : null}
        <div>
          <dt>{t('task.duration')}</dt>
          <dd className="dsh-pipeline-mono">{span ?? '—'}</dd>
        </div>
        <div>
          <dt>{t('task.started')}</dt>
          <dd className="dsh-pipeline-mono">{task.startedAt === undefined ? '—' : when(task.startedAt, locale)}</dd>
        </div>
        <div>
          <dt>{t('task.childSession')}</dt>
          <dd>
            {task.childSessionId === undefined
              ? <span className="dsh-pipeline-configUnset">—</span>
              : (
                <button
                  type="button"
                  className="dsh-pipeline-link dsh-pipeline-linkInline dsh-pipeline-mono"
                  title={t('task.openSessionHint')}
                  onClick={() => { openSession(task.childSessionId as string) }}
                >
                  {task.childSessionId}
                </button>
              )}
          </dd>
        </div>
      </dl>

      {task.status === 'awaiting_human'
        ? (
          <p className="dsh-pipeline-gate">
            <span>⏸ {task.check === true ? t('task.checkEscalated') : t('task.gateOpen')}</span>
            {gateTargets.length === 0
              ? null
              : <span className="dsh-pipeline-gateTargets">{t('task.gateTargets')}: {gateTargets.join(' · ')}</span>}
          </p>
        )
        : null}

      {task.restored === true
        ? <p className="dsh-pipeline-pageNote">{t('task.restoredHint')}</p>
        : null}

      <section className="dsh-pipeline-section">
        <header className="dsh-pipeline-sectionHead">
          <h2 className="dsh-pipeline-sectionTitle">{t('task.runtime')}</h2>
          <p className="dsh-pipeline-sectionHint">{t('task.runtimeHint')}</p>
        </header>
        <RuntimeFacts config={config} task={task} t={t} />
      </section>

      <section className="dsh-pipeline-section">
        <header className="dsh-pipeline-sectionHead">
          <h2 className="dsh-pipeline-sectionTitle">{t('task.instruction')}</h2>
          {instruction === undefined ? null : (
            <button
              type="button"
              className="dsh-pipeline-refresh"
              onClick={() => { openTemplate(origin?.templateId ?? run.templateId) }}
            >
              {fill(t('task.fromTemplate'), {
                template: origin?.templateName ?? run.templateName,
                version: origin?.templateVersion ?? run.templateVersion,
              })}
            </button>
          )}
        </header>
        {instruction === undefined
          ? <p className="dsh-pipeline-pageNote">{t('task.noInstruction')}</p>
          : instruction.checks !== undefined
            ? <CheckDefinition checks={instruction.checks} t={t} />
            : (
              <>
                <pre className="dsh-pipeline-pre">{instruction.do ?? ''}</pre>
                {instruction.output === undefined
                  ? null
                  : <p className="dsh-pipeline-dagAsideMeta">{t('task.expectedOutput')}: {instruction.output}</p>}
              </>
            )}
      </section>

      {task.verdicts === undefined || task.verdicts.length === 0 ? null : (
        <section className="dsh-pipeline-section">
          <header className="dsh-pipeline-sectionHead">
            <h2 className="dsh-pipeline-sectionTitle">{t('task.checkResults')}</h2>
            <p className="dsh-pipeline-sectionHint">{t('task.checkResultsHint')}</p>
          </header>
          <ul className="dsh-pipeline-checks">
            {task.verdicts.map(verdict => (
              <li key={verdict.index} className="dsh-pipeline-check" data-pass={verdict.pass ? 'true' : 'false'}>
                <div className="dsh-pipeline-checkHead">
                  <span className="dsh-pipeline-tag">#{verdict.index} {verdict.kind}</span>
                  <span className="dsh-pipeline-status" data-status={verdict.pass ? 'done' : 'failed'}>
                    {verdict.pass
                      ? t('task.checkPassed')
                      : verdict.mechanical === undefined ? t('task.checkRejected') : t('task.checkNoVerdict')}
                  </span>
                  {verdict.cause === undefined ? null : <span className="dsh-pipeline-tag">{t('task.checkCause')}: {verdict.cause}</span>}
                  {verdict.target === null || verdict.target === undefined
                    ? null
                    : <span className="dsh-pipeline-tag">{t('task.checkTarget')}: {verdict.target}</span>}
                </div>
                {verdict.reason === undefined ? null : <p className="dsh-pipeline-checkReason">{verdict.reason}</p>}
                {verdict.evidence === undefined
                  ? null
                  : (
                    <p className="dsh-pipeline-pageNote">
                      {fill(t('task.checkEvidence'), { task: verdict.evidence.task })}: “{verdict.evidence.quote}”
                    </p>
                  )}
                {verdict.exitCode === undefined
                  ? null
                  : <p className="dsh-pipeline-mono">{fill(t('task.checkExit'), { code: verdict.exitCode })}</p>}
                {verdict.stderrTail === undefined ? null : <pre className="dsh-pipeline-pre">{verdict.stderrTail}</pre>}
                {verdict.mechanical === undefined
                  ? null
                  : <p className="dsh-pipeline-pageNote">{verdict.mechanical}</p>}
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="dsh-pipeline-section">
        <header className="dsh-pipeline-sectionHead">
          <h2 className="dsh-pipeline-sectionTitle">{t('task.dependencies')}</h2>
        </header>
        {task.dependsOn.length === 0
          ? <p className="dsh-pipeline-pageNote">{t('dag.noDependencies')}</p>
          : (
            <div className="dsh-pipeline-taskDeps">
              {task.dependsOn.map(dependency => {
                const known = siblings.some(item => item.id === dependency)
                return known
                  ? (
                    <button
                      key={dependency}
                      type="button"
                      className="dsh-pipeline-versionChip"
                      onClick={() => { onSelectTask(dependency) }}
                    >
                      {dependency}
                    </button>
                  )
                  : <span key={dependency} className="dsh-pipeline-versionChip" data-missing="true">{dependency}</span>
              })}
            </div>
          )}
      </section>

      <section className="dsh-pipeline-section">
        <header className="dsh-pipeline-sectionHead">
          <h2 className="dsh-pipeline-sectionTitle">{task.error === undefined ? t('task.output') : t('task.errorTitle')}</h2>
        </header>
        {task.failure === undefined ? null : (
          <>
            <p className="dsh-pipeline-dagAsideMeta">
              <span className="dsh-pipeline-tag" data-kind={task.failure.kind}>{failureLabel(t, task.failure)}</span>{' '}
              <span className="dsh-pipeline-tag">
                {task.failure.retryable ? t('task.failureRetryable') : t('task.failureTerminal')}
              </span>
              {task.failure.causedBy === undefined || task.failure.causedBy.length === 0
                ? null
                : (
                  <span className="dsh-pipeline-attempts">
                    {t('task.failureCausedBy')}{' '}
                    {task.failure.causedBy.map(id => (
                      <button
                        key={id}
                        type="button"
                        className="dsh-pipeline-versionChip"
                        onClick={() => { onSelectTask(id) }}
                      >
                        {id}
                      </button>
                    ))}
                  </span>
                )}
            </p>
          </>
        )}
        {task.error === undefined && task.failure === undefined ? null : (
          <p className="dsh-pipeline-error dsh-pipeline-errorCell">{task.error ?? task.failure?.message ?? ''}</p>
        )}
        {task.output === undefined
          ? (
            task.error === undefined
              ? <p className="dsh-pipeline-pageNote">{t('task.noOutput')}</p>
              : null
          )
          : <pre className="dsh-pipeline-pre">{task.output}</pre>}
      </section>

      <p className="dsh-pipeline-pageFoot">
        {runStatusLabel(t, run.status)} · {run.templateName}{' '}
        {fill(t('templates.version'), { version: run.templateVersion })} · {run.runId}
      </p>
    </section>
  )
}

/**
 * Show the runtime a task started with, field by field.
 * @param props - the recorded config, the catalog task, and the translator.
 * @returns a definition list, or the "not recorded" note.
 */
function RuntimeFacts({ config, task, t }: { config: TaskConfigView | undefined; task: IndexedTaskView; t: Translate }) {
  const provider = config?.provider ?? task.agent
  if (provider === undefined) return <p className="dsh-pipeline-pageNote">{t('task.runtimeUnrecorded')}</p>
  // Resolve each field first, then decide whether it has a row: mixing `??` into a
  // spread's ternary binds the whole conditional, which silently drops rows.
  const model = config?.model ?? task.model
  const preset = config?.agentPreset ?? task.agentPreset
  const rows: Array<{ label: string; value: string }> = [
    { label: t('task.field.provider'), value: provider },
    ...model === undefined ? [] : [{ label: t('task.field.model'), value: model }],
    ...config?.reasoningEffort === undefined
      ? []
      : [{ label: t('task.field.reasoningEffort'), value: config.reasoningEffort }],
    ...config?.maxTokens === undefined
      ? []
      : [{ label: t('task.field.maxTokens'), value: String(config.maxTokens) }],
    ...preset === undefined ? [] : [{ label: t('task.field.agentPreset'), value: preset }],
  ]
  return (
    <dl className="dsh-pipeline-facts">
      {rows.map(row => (
        <div key={row.label}>
          <dt>{row.label}</dt>
          <dd className="dsh-pipeline-mono">{row.value}</dd>
        </div>
      ))}
    </dl>
  )
}

/**
 * @param value - epoch milliseconds.
 * @param locale - browser locale.
 * @returns local date and time, seconds included.
 */
function when(value: number, locale: string | undefined): string {
  try {
    return new Date(value).toLocaleString(locale, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
  } catch {
    return new Date(value).toISOString()
  }
}

/**
 * Render a check node's declaration: what it verifies and where a failure goes.
 * @param props - the checks and the translator.
 * @returns the declaration list.
 */
function CheckDefinition({ checks, t }: { checks: readonly CheckView[]; t: Translate }) {
  return (
    <div className="dsh-pipeline-checks">
      <p className="dsh-pipeline-pageNote">{t('task.checkNoInstruction')}</p>
      {checks.map((check, index) => (
        <section key={index} className="dsh-pipeline-check">
          <div className="dsh-pipeline-checkHead">
            <span className="dsh-pipeline-tag">{check.kind}</span>
            <span className="dsh-pipeline-mono">{check.kind === 'script' ? check.run : check.rubric}</span>
          </div>
          {check.kind === 'script'
            ? <p className="dsh-pipeline-dagAsideMeta">{t('task.checkTarget')}: {check.onFail.target}</p>
            : (
              <ul className="dsh-pipeline-checkCauses">
                {check.causes.map(cause => (
                  <li key={cause.id} className="dsh-pipeline-mono">
                    {cause.id}: {cause.when} → {cause.target ?? t('task.checkTargetPerson')}
                  </li>
                ))}
              </ul>
            )}
        </section>
      ))}
    </div>
  )
}
