/**
 * Session-header entry: shows the newest run's step count, opens the panel, and
 * offers a jump to the host-wide catalog.
 *
 * Renders nothing for a Session that never started a pipeline, so the header
 * stays quiet where the plugin is unused.
 * @module dsh-pipeline/client/PipelineButton
 */

import { IconChecklistOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { Translate } from './contract.ts'
import { fill } from './locales.ts'
import { readPipelineView } from './wire.ts'

/** Props of the header entry. */
export interface PipelineButtonProps {
  /** Host-computed projection values addressed by key. */
  useProjection: (key: 'pipeline') => unknown
  t: Translate
  /** Open the right-sidebar panel. */
  openPanel: () => void
  /** Select the global Pipelines page, when the layout service is available. */
  openCatalog?: (() => void) | undefined
}

/**
 * The header button.
 * @param props - Session projection seat, translator, and the panel opener.
 * @returns the entry, or `null` when the Session has no runs.
 */
export function PipelineButton({ useProjection, t, openPanel, openCatalog }: PipelineButtonProps) {
  const view = readPipelineView(useProjection('pipeline'))
  const latest = view?.runs[view.runs.length - 1]
  if (latest === undefined) return null
  const done = latest.tasks.filter(task => task.status === 'done').length
  const progress = fill(t('run.progress'), { done, total: latest.tasks.length })
  return (
    <span className="dsh-pipeline-buttonGroup">
      <button
        type="button"
        className="dsh-pipeline-button"
        data-active={latest.status === 'running' ? 'true' : 'false'}
        aria-label={t('button.open')}
        title={fill(t('run.label'), { template: latest.templateId, status: t(`run.status.${latest.status}`) })}
        onClick={openPanel}
      >
        <IconChecklistOutlineRegular size={16} aria-hidden />
        <span>{progress}</span>
      </button>
      {openCatalog === undefined
        ? null
        : (
          <button
            type="button"
            className="dsh-pipeline-button dsh-pipeline-buttonMore"
            aria-label={t('panel.seeAll')}
            title={t('panel.seeAll')}
            onClick={openCatalog}
          >
            ↗
          </button>
        )}
    </span>
  )
}
