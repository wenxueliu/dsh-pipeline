/**
 * Global Pipelines page: the host-wide catalog, as two tabs.
 *
 * Templates are versioned task graphs; instances are the runs started from them.
 * Both are read-only here — creating, starting, and aborting stay on the agent
 * tools — so the page is a browser over the Host catalog, not a control surface.
 * @module dsh-pipeline/client/WorkflowsPage
 */

import { useState } from 'react'
import type { WorkflowsPageProps } from './contract.ts'
import { RunsView } from './RunsView.tsx'
import { TemplatesView } from './TemplatesView.tsx'

/** Tabs of the page. */
type PageTab = 'templates' | 'runs'

/**
 * The page body.
 * @param props - translator and the Session opener.
 * @returns the tab strip and the active view.
 */
export function WorkflowsPage({ t, openSession }: WorkflowsPageProps) {
  const [tab, setTab] = useState<PageTab>('templates')
  const [pinnedRun, setPinnedRun] = useState<string | undefined>(undefined)
  const [pinnedTemplate, setPinnedTemplate] = useState<string | undefined>(undefined)
  const locale = typeof navigator === 'undefined' ? undefined : navigator.language

  const openRun = (runId: string) => {
    setPinnedRun(runId)
    setTab('runs')
  }

  // A run names the template it came from; following that link has to land on the
  // template's own detail view, not merely on the list.
  const openTemplate = (templateId: string) => {
    setPinnedTemplate(templateId)
    setTab('templates')
  }

  return (
    <div className="dsh-pipeline-pageWrap">
      <nav className="dsh-pipeline-tabs" aria-label={t('workflows.title')}>
        <button
          type="button"
          className="dsh-pipeline-tab"
          aria-selected={tab === 'templates'}
          role="tab"
          onClick={() => {
            setTab('templates')
            setPinnedTemplate(undefined)
          }}
        >
          {t('workflows.tabTemplates')}
        </button>
        <button
          type="button"
          className="dsh-pipeline-tab"
          aria-selected={tab === 'runs'}
          role="tab"
          onClick={() => {
            setTab('runs')
            setPinnedRun(undefined)
          }}
        >
          {t('workflows.tabRuns')}
        </button>
      </nav>
      {tab === 'templates'
        ? (
          <TemplatesView
            t={t}
            locale={locale}
            openRun={openRun}
            openSession={openSession}
            initialTemplateId={pinnedTemplate}
          />
        )
        : (
          <RunsView
            t={t}
            locale={locale}
            openSession={openSession}
            openRun={openRun}
            openTemplate={openTemplate}
            initialRunId={pinnedRun}
          />
        )}
    </div>
  )
}
