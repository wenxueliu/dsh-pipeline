/**
 * Version diff view: what changed between two versions of one template.
 *
 * Editing a pipeline means appending a version, so the useful question is what
 * moved. This view answers it from the two version payloads the template detail
 * already carries — no extra request, and it works for versions that never ran.
 *
 * The comparison itself lives in `src/diff.ts` so it is unit-tested without a DOM.
 * @module dsh-pipeline/client/DiffView
 */

import { useMemo, useState } from 'react'
import { diffCounts, diffVersions } from '../diff.ts'
import type { FieldChange, TaskDiff } from '../diff.ts'
import type { Translate } from './contract.ts'
import { fill } from './locales.ts'
import type { TemplateVersionView } from './wire.ts'

/** Props of the diff view. */
export interface DiffViewProps {
  t: Translate
  versions: readonly TemplateVersionView[]
  /** The version to compare to; defaults to the newest. */
  current: number | undefined
}

/**
 * Render old/new version pickers and the resulting diff.
 * @param props - every version of the template and the initially newer one.
 * @returns the diff.
 */
export function DiffView({ t, versions, current }: DiffViewProps) {
  const ordered = useMemo(() => [...versions].sort((left, right) => left.version - right.version), [versions])
  // Default to the last real change: the newest version against the one before it.
  const newest = ordered[ordered.length - 1]?.version
  const [to, setTo] = useState<number | undefined>(current ?? newest)
  const [from, setFrom] = useState<number | undefined>(() => {
    const index = ordered.findIndex(version => version.version === (current ?? newest))
    return ordered[index - 1]?.version ?? ordered[0]?.version
  })

  const newer = ordered.find(version => version.version === to)
  const older = ordered.find(version => version.version === from)
  const diff = older !== undefined && newer !== undefined
    ? diffVersions(
      { version: older.version, tasks: older.tasks, ...older.defaults === undefined ? {} : { defaults: older.defaults } },
      { version: newer.version, tasks: newer.tasks, ...newer.defaults === undefined ? {} : { defaults: newer.defaults } },
    )
    : undefined

  if (ordered.length < 2) {
    return <p className="dsh-pipeline-pageNote">{t('diff.needsTwoVersions')}</p>
  }

  return (
    <div className="dsh-pipeline-diff">
      <div className="dsh-pipeline-toolbar">
        <label className="dsh-pipeline-diffPicker">
          <span>{t('diff.from')}</span>
          <select
            value={from}
            aria-label={t('diff.from')}
            onChange={event => { setFrom(Number(event.target.value)) }}
          >
            {ordered.map(version => (
              <option key={version.version} value={version.version}>
                {fill(t('templates.version'), { version: version.version })}
              </option>
            ))}
          </select>
        </label>
        <span className="dsh-pipeline-diffArrow" aria-hidden>→</span>
        <label className="dsh-pipeline-diffPicker">
          <span>{t('diff.to')}</span>
          <select
            value={to}
            aria-label={t('diff.to')}
            onChange={event => { setTo(Number(event.target.value)) }}
          >
            {ordered.map(version => (
              <option key={version.version} value={version.version}>
                {fill(t('templates.version'), { version: version.version })}
              </option>
            ))}
          </select>
        </label>
        {diff === undefined ? null : (
          <span className="dsh-pipeline-diffCounts">
            {summary(t, diff)}
          </span>
        )}
      </div>

      {diff === undefined
        ? null
        : diff.empty
          ? <p className="dsh-pipeline-pageNote">{t('diff.empty')}</p>
          : (
            <div className="dsh-pipeline-diffBody">
              {diff.defaults.length === 0 ? null : (
                <section className="dsh-pipeline-section">
                  <header className="dsh-pipeline-sectionHead">
                    <h2 className="dsh-pipeline-sectionTitle">{t('diff.defaultsTitle')}</h2>
                  </header>
                  <FieldList changes={diff.defaults} t={t} />
                </section>
              )}

              <TaskSection title={t('diff.addedTitle')} tasks={diff.added} t={t} />
              <TaskSection title={t('diff.removedTitle')} tasks={diff.removed} t={t} />
              <TaskSection title={t('diff.changedTitle')} tasks={diff.changed} t={t} />
            </div>
          )}
    </div>
  )
}

/**
 * @param t - translator.
 * @param diff - the computed diff.
 * @returns one inline summary of the change counts.
 */
function summary(t: Translate, diff: ReturnType<typeof diffVersions>): string {
  const counts = diffCounts(diff)
  return [
    fill(t('diff.countAdded'), { n: counts.added }),
    fill(t('diff.countRemoved'), { n: counts.removed }),
    fill(t('diff.countChanged'), { n: counts.changed }),
    ...counts.defaults === 0 ? [] : [fill(t('diff.countDefaults'), { n: counts.defaults })],
  ].join(' · ')
}

/**
 * One group of tasks (added, removed, or changed).
 * @param props - group title, its tasks, and the translator.
 * @returns the section, or nothing when the group is empty.
 */
function TaskSection({ title, tasks, t }: { title: string; tasks: readonly TaskDiff[]; t: Translate }) {
  if (tasks.length === 0) return null
  return (
    <section className="dsh-pipeline-section">
      <header className="dsh-pipeline-sectionHead">
        <h2 className="dsh-pipeline-sectionTitle">{title}</h2>
      </header>
      <ul className="dsh-pipeline-diffList">
        {tasks.map(task => (
          <li key={task.id} className="dsh-pipeline-diffItem" data-kind={task.kind}>
            <div className="dsh-pipeline-diffItemHead">
              <span className="dsh-pipeline-mono">{task.id}</span>
              <span className="dsh-pipeline-diffBadge" data-kind={task.kind}>{t(`diff.kind.${task.kind}`)}</span>
            </div>
            {task.changes.length === 0
              ? null
              : <FieldList changes={task.changes} t={t} />}
          </li>
        ))}
      </ul>
    </section>
  )
}

/**
 * A field-by-field before/after list.
 * @param props - the changes and the translator.
 * @returns the list.
 */
function FieldList({ changes, t }: { changes: readonly FieldChange[]; t: Translate }) {
  return (
    <ul className="dsh-pipeline-diffFields">
      {changes.map(change => (
        <li key={change.field} className="dsh-pipeline-diffField">
          <span className="dsh-pipeline-diffFieldName">{t(`diff.field.${change.field}` as never) || change.field}</span>
          <span className="dsh-pipeline-diffBefore" title={change.before}>{emptyMarker(change.before)}</span>
          <span className="dsh-pipeline-diffArrow" aria-hidden>→</span>
          <span className="dsh-pipeline-diffAfter" title={change.after}>{emptyMarker(change.after)}</span>
        </li>
      ))}
    </ul>
  )
}

/**
 * @param value - a field's text.
 * @returns a visible marker for "unset", so an empty value is distinguishable.
 */
function emptyMarker(value: string): string {
  return value === '' ? '∅' : value
}
