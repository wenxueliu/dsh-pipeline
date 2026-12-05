/**
 * The graph one pending `pipeline_template` confirmation is showing.
 *
 * A create blocks on the user's approval, and the review card in the composer
 * carries the draft as markdown — good for reading a task table, useless for
 * judging a DAG. This page type is the graph half: it reads the draft the Host
 * staged for the Session under review and draws it with the same `DagGraph` the
 * templates page uses, so approval and later inspection show identical pictures.
 *
 * The draft lives only as long as the confirmation: once the user approves or
 * asks for changes, the Host clears it and this view says so.
 * @module dsh-pipeline/client/PreviewPanel
 */

import { useEffect, useMemo, useState } from 'react'
import type { PreviewPanelProps } from './contract.ts'
import { DagGraph } from './DagGraph.tsx'
import type { DagGraphTask } from './DagGraph.tsx'
import { fill } from './locales.ts'
import type { StagedPreviewView, TaskDefinitionView } from './wire.ts'

/** The pane's load state. */
type PreviewState =
  | { status: 'loading' }
  | { status: 'failed'; message: string }
  | { status: 'ready'; preview: StagedPreviewView | undefined }

/** How often to re-read the staged draft while a confirmation might be pending. */
const POLL_MS = 2_000

/**
 * Draw the draft a Session is currently confirming.
 * @param props - the Session, its translator, and navigation.
 * @returns the graph, or the state that explains why there is none.
 */
export function PreviewPanel({ t, sessionId }: PreviewPanelProps) {
  const [state, setState] = useState<PreviewState>({ status: 'loading' })
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const read = async (): Promise<void> => {
      try {
        const preview = await fetchPreview(sessionId, controller.signal)
        if (controller.signal.aborted) return
        setState({ status: 'ready', preview })
      } catch (error: unknown) {
        if (controller.signal.aborted) return
        setState(previous => previous.status === 'ready'
          ? previous
          : { status: 'failed', message: error instanceof Error ? error.message : String(error) })
      } finally {
        // The confirmation can appear and disappear between reads, so keep
        // looking while the tab is mounted rather than assuming one answer.
        if (!controller.signal.aborted) timer = setTimeout(() => { void read() }, POLL_MS)
      }
    }
    void read()
    return () => {
      controller.abort()
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [sessionId, attempt])

  const preview = state.status === 'ready' ? state.preview : undefined
  const tasks = useMemo(() => (preview === undefined ? [] : previewTasks(preview)), [preview])

  if (state.status === 'loading') {
    return <div className="dsh-pipeline-root"><p className="dsh-pipeline-pageNote">{t('preview.loading')}</p></div>
  }
  if (state.status === 'failed') {
    return (
      <div className="dsh-pipeline-root">
        <p className="dsh-pipeline-pageNote" role="alert">{`${t('preview.failed')} ${state.message}`}</p>
        <button type="button" className="dsh-pipeline-refresh" onClick={() => { setAttempt(value => value + 1) }}>
          {t('workflows.retry')}
        </button>
      </div>
    )
  }
  if (preview === undefined) {
    return (
      <div className="dsh-pipeline-root">
        <p className="dsh-pipeline-empty">{t('preview.empty')}</p>
        <p className="dsh-pipeline-emptyHint">{t('preview.emptyHint')}</p>
      </div>
    )
  }

  const versionLine = preview.target.templateId === undefined
    ? t('preview.newTemplate')
    : fill(t('preview.appendVersion'), { version: preview.target.version, current: preview.target.currentVersion ?? '-' })

  return (
    <div className="dsh-pipeline-root">
      <header className="dsh-pipeline-previewHead">
        <h2 className="dsh-pipeline-previewTitle">{preview.draft.name}</h2>
        <p className="dsh-pipeline-previewMeta">{versionLine}</p>
        {preview.draft.description === undefined
          ? null
          : <p className="dsh-pipeline-previewDescription">{preview.draft.description}</p>}
      </header>
      <p className="dsh-pipeline-previewNote">{t('preview.pending')}</p>
      <DagGraph tasks={tasks} t={t} exportName={`${preview.draft.name}-preview`} />
    </div>
  )
}

/**
 * Turn one draft into graph nodes.
 *
 * A draft has no run state, so every node draws as pending; the second line
 * names the authored routing and the side panel carries the full instruction.
 * @param preview - the staged draft.
 * @returns the graph's tasks.
 */
export function previewTasks(preview: StagedPreviewView): DagGraphTask[] {
  return preview.draft.tasks.map(task => {
    const routing = [task.agent, task.model].filter((value): value is string => value !== undefined).join(' · ')
    return {
      id: task.id,
      status: 'pending',
      dependsOn: task.dependsOn,
      ...routing === '' ? {} : { subtitle: routing },
      detail: task.do,
      instruction: task.output ?? firstLine(task),
    }
  })
}

/**
 * @param task - one authored task.
 * @returns its instruction's first line, for a node's subtitle.
 */
function firstLine(task: TaskDefinitionView): string {
  return task.do.split('\n', 1)[0] ?? ''
}

/**
 * GET the draft staged for one Session.
 * @param sessionId - the Session under review.
 * @param signal - abort signal for a superseded read.
 * @returns the draft, or `undefined` when nothing is under review.
 * @throws when the route fails.
 */
async function fetchPreview(sessionId: string, signal: AbortSignal): Promise<StagedPreviewView | undefined> {
  const response = await fetch(
    new URL(`api/dsh-pipeline/preview/${encodeURIComponent(sessionId)}`, document.baseURI),
    { signal, headers: { accept: 'application/json' } },
  )
  if (!response.ok) throw new Error(`HTTP ${String(response.status)}`)
  return readPreview(await response.json() as unknown)
}

/**
 * Narrow the preview route's payload.
 * @param value - parsed JSON from the Host route.
 * @returns the preview, or `undefined` when the payload says nothing is staged.
 */
export function readPreview(value: unknown): StagedPreviewView | undefined {
  if (typeof value !== 'object' || value === null || !('preview' in value)) return undefined
  const raw = (value as { preview: unknown }).preview
  if (raw === null || typeof raw !== 'object') return undefined
  const record = raw as Record<string, unknown>
  const draft = record.draft
  const target = record.target
  if (typeof draft !== 'object' || draft === null || typeof target !== 'object' || target === null) return undefined
  const draftRecord = draft as Record<string, unknown>
  const targetRecord = target as Record<string, unknown>
  if (typeof draftRecord.name !== 'string' || !Array.isArray(draftRecord.tasks)) return undefined
  const version = typeof targetRecord.version === 'number' ? targetRecord.version : 1
  const tasks: TaskDefinitionView[] = []
  for (const entry of draftRecord.tasks) {
    if (typeof entry !== 'object' || entry === null) continue
    const task = entry as Record<string, unknown>
    if (typeof task.id !== 'string' || typeof task.do !== 'string') continue
    tasks.push({
      id: task.id,
      do: task.do,
      dependsOn: Array.isArray(task.depends_on)
        ? task.depends_on.filter((id): id is string => typeof id === 'string')
        : [],
      ...typeof task.agent === 'string' ? { agent: task.agent } : {},
      ...typeof task.model === 'string' ? { model: task.model } : {},
      ...typeof task.output === 'string' ? { output: task.output } : {},
    })
  }
  if (tasks.length === 0) return undefined
  return {
    previewId: typeof record.previewId === 'string' ? record.previewId : 'preview',
    stagedAt: typeof record.stagedAt === 'number' ? record.stagedAt : 0,
    draft: {
      name: draftRecord.name,
      tasks,
      ...typeof draftRecord.description === 'string' ? { description: draftRecord.description } : {},
    },
    target: {
      version,
      ...typeof targetRecord.templateId === 'string' ? { templateId: targetRecord.templateId } : {},
      ...typeof targetRecord.currentVersion === 'number' ? { currentVersion: targetRecord.currentVersion } : {},
    },
  }
}
