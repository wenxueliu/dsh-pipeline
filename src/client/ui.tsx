/**
 * Shared presentation pieces of the Pipelines page: the page frame, status and
 * duration rendering, and the small controls every view reuses.
 * @module dsh-pipeline/client/ui
 */

import type { ReactNode } from 'react'
import type { Translate } from './contract.ts'
import { fill } from './locales.ts'
import type { IndexedRunView, RunStatus } from './wire.ts'

/** Icon glyph per run state. */
const RUN_GLYPH: Record<RunStatus, string> = {
  running: '◐',
  succeeded: '●',
  failed: '✕',
  aborted: '■',
}

/**
 * @param t - translator.
 * @param status - run state.
 * @returns the localized status label with its glyph.
 */
export function runStatusLabel(t: Translate, status: RunStatus): string {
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
