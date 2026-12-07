/**
 * Shared presentation pieces of the Pipelines page: the page frame, status and
 * duration rendering, and the small controls every view reuses.
 * @module dsh-pipeline/client/ui
 */

import type { ReactNode } from 'react'
import type { Translate } from './contract.ts'
import { fill } from './locales.ts'
import type { FailureView, IndexedRunView, RunStatus } from './wire.ts'

/**
 * Run state as the views draw it: the recorded states plus the two the Host
 * derives — `interrupted` for a run no process owns, `awaiting_human` for one
 * that is holding at a gate.
 */
export type RunDisplayStatus = RunStatus | 'interrupted' | 'awaiting_human'

/** Icon glyph per run state. */
const RUN_GLYPH: Record<RunDisplayStatus, string> = {
  running: '◐',
  awaiting_human: '⏸',
  succeeded: '●',
  failed: '✕',
  aborted: '■',
  interrupted: '⚠',
}

/**
 * @param t - translator.
 * @param status - run state, recorded or derived.
 * @returns the localized status label with its glyph.
 */
export function runStatusLabel(t: Translate, status: RunDisplayStatus): string {
  return `${RUN_GLYPH[status]} ${t(`run.status.${status}`)}`
}

/**
 * Format an elapsed span.
 * @param t - translator.
 * @param startedAt - epoch milliseconds.
 * @param endedAt - epoch milliseconds, or undefined while the run is live.
 * @param live - whether the clock should keep moving.
 * @param now - current epoch milliseconds.
 * @returns `–` when no end is known yet.
 */
export function elapsed(t: Translate, startedAt: number, endedAt: number | undefined, live: boolean, now: number): string {
  const stop = endedAt ?? (live ? now : undefined)
  if (stop === undefined) return '–'
  const seconds = Math.max(0, Math.round((stop - startedAt) / 1000))
  return seconds < 60
    ? fill(t('duration.seconds'), { s: seconds })
    : fill(t('duration.minutes'), { m: Math.floor(seconds / 60), s: seconds % 60 })
}

/**
 * The localized name of a failure kind, as the run's own vocabulary.
 * @param t - translator.
 * @param failure - the classified envelope.
 * @returns the kind label, with the severity beside it.
 */
export function failureLabel(t: Translate, failure: FailureView): string {
  return `${t(`failure.kind.${failure.kind}`)} · ${t(`failure.severity.${failure.severity}`)}`
}

/**
 * Say which attempt a task is on.
 *
 * The budget is only named when the run recorded one: "attempt 2 of 4" is more
 * useful than "attempt 2", but inventing the 4 for a row that never recorded a
 * policy would be a fabricated fact.
 * @param t - translator.
 * @param attempts - attempts used so far.
 * @param maxAttempts - the recorded budget, when there is one.
 * @returns the localized phrase.
 */
export function attemptLabel(t: Translate, attempts: number, maxAttempts: number | undefined): string {
  return maxAttempts !== undefined && maxAttempts > 1
    ? fill(t('task.attemptCount'), { n: attempts, max: maxAttempts })
    : fill(t('task.attemptCountInferred'), { n: attempts })
}

/**
 * A compact attempt and failure line for a table cell.
 *
 * The status word alone cannot say "tried twice, then gave up" or "skipped
 * because its dependency failed", and those are exactly the two things a reader
 * of a run wants next. Kept to one line so it fits a cell.
 * @param props - the task's attempt count and envelope, plus the translator.
 * @returns the line, or nothing when the first attempt settled normally.
 */
export function AttemptLine({ attempts, maxAttempts, failure, t }: {
  attempts?: number | undefined
  /** The budget the run recorded for this task, when it recorded one. */
  maxAttempts?: number | undefined
  failure?: FailureView | undefined
  t: Translate
}) {
  const count = attempts ?? 1
  if (count <= 1 && failure === undefined) return null
  return (
    <span className="dsh-pipeline-attempts">
      {count > 1 ? <span className="dsh-pipeline-tag">{attemptLabel(t, count, maxAttempts)}</span> : null}
      {failure === undefined
        ? null
        : (
          <span className="dsh-pipeline-tag" data-kind={failure.kind} title={failure.message}>
            {failureLabel(t, failure)}
          </span>
        )}
    </span>
  )
}

/**
 * @param value - epoch milliseconds.
 * @param locale - browser locale.
 * @returns local date and time, seconds omitted.
 */
export function when(value: number, locale: string | undefined): string {
  try {
    return new Date(value).toLocaleString(locale, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    })
  } catch {
    return new Date(value).toISOString()
  }
}

/**
 * @param run - one catalog row.
 * @returns how many tasks reached a terminal state and the total.
 */
export function progressOf(run: IndexedRunView): { done: number; total: number } {
  const total = run.tasks.length
  const done = run.tasks.filter(task => task.status === 'done' || task.status === 'failed' || task.status === 'skipped').length
  return { done, total }
}

/** Props of the page frame. */
export interface PageFrameProps {
  title: string
  subtitle?: string | undefined
  actions?: ReactNode
  children: ReactNode
  /** Small print pinned under the content. */
  foot?: ReactNode
}

/**
 * The page shell every tab renders through.
 * @param props - title, optional subtitle, header actions, content, and footnotes.
 * @returns the framed page.
 */
export function PageFrame({ title, subtitle, actions, children, foot }: PageFrameProps) {
  return (
    <div className="dsh-pipeline-page">
      <header className="dsh-pipeline-pageHead">
        <div>
          <h1 className="dsh-pipeline-pageTitle">{title}</h1>
          {subtitle === undefined ? null : <p className="dsh-pipeline-pageSubtitle">{subtitle}</p>}
        </div>
        {actions === undefined ? null : <div className="dsh-pipeline-pageActions">{actions}</div>}
      </header>
      {children}
      {foot === undefined ? null : <p className="dsh-pipeline-pageFoot">{foot}</p>}
    </div>
  )
}

/** Props of a page-level notice. */
export interface NoticeProps {
  message: string
  onRetry?: (() => void) | undefined
  retryLabel?: string | undefined
}

/**
 * A failure or empty notice with an optional retry.
 * @param props - message and retry wiring.
 * @returns the notice row.
 */
export function Notice({ message, onRetry, retryLabel }: NoticeProps) {
  return (
    <div className="dsh-pipeline-pageNote" role="alert">
      <span>{message}</span>
      {onRetry === undefined || retryLabel === undefined
        ? null
        : <button type="button" className="dsh-pipeline-refresh" onClick={onRetry}>{retryLabel}</button>}
    </div>
  )
}

/** Props of an empty state. */
export interface EmptyStateProps {
  title: string
  hint?: string | undefined
}

/**
 * @param props - headline and optional hint.
 * @returns the empty-state block.
 */
export function EmptyState({ title, hint }: EmptyStateProps) {
  return (
    <div className="dsh-pipeline-pageEmpty">
      <p className="dsh-pipeline-empty">{title}</p>
      {hint === undefined ? null : <p className="dsh-pipeline-emptyHint">{hint}</p>}
    </div>
  )
}
