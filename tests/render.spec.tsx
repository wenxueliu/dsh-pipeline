// The shipped primitives package renders through its own CSS modules and peers,
// none of which Node can load. The components under test use it only for icons,
// so a glyph stand-in keeps the assertion about structure and copy intact.
vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  IconChevronDownOutlineRegular: () => <span aria-hidden>▾</span>,
  IconChevronUpOutlineRegular: () => <span aria-hidden>▴</span>,
  IconDownloadOutlineRegular: () => <span aria-hidden>⤓</span>,
  IconFullscreenOutlineRegular: () => <span aria-hidden>⛶</span>,
  IconRefreshOutlineRegular: () => <span aria-hidden>↻</span>,
  IconSearchOutlineRegular: () => <span aria-hidden>⌕</span>,
  IconChecklistOutlineRegular: () => <span aria-hidden>☑</span>,
  IconCompareSplitOutlineRegular: () => <span aria-hidden>⧉</span>,
}))

/**
 * Render tests for the browser half.
 *
 * The bundle has no DOM test harness in this package, so the components are
 * rendered to static markup with `react-dom/server`: that catches the failures
 * a type check cannot — a bad hook order, an undefined glyph lookup, a graph
 * that produces no nodes — without standing up a browser.
 */
import { describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { DagGraph } from '../src/client/DagGraph.tsx'
import type { DagGraphTask } from '../src/client/DagGraph.tsx'
import { PipelinePanel } from '../src/client/PipelinePanel.tsx'
import { PipelineButton } from '../src/client/PipelineButton.tsx'
import { previewTasks, readPreview } from '../src/client/PreviewPanel.tsx'
import { ReviewAction } from '../src/client/ReviewAction.tsx'
import { en } from '../src/client/locales.ts'
import type { PipelineKey } from '../src/client/locales.ts'
import { fill } from '../src/client/locales.ts'
import { TaskView } from '../src/client/TaskView.tsx'
import type { IndexedRunView, PipelineView } from '../src/client/wire.ts'

const t = (key: PipelineKey) => en[key]

const task = (overrides: Partial<DagGraphTask> = {}): DagGraphTask => ({
  id: 'research',
  title: 'Research',
  status: 'done',
  dependsOn: [],
  ...overrides,
})

const runView = (overrides: Partial<PipelineView['runs'][number]> = {}): PipelineView => ({
  runs: [{
    runId: 'run-1',
    templateId: 'tpl-1',
    templateVersion: 2,
    status: 'running',
    startedAt: Date.now() - 5_000,
    tasks: [
      { id: 'research', status: 'done', title: 'Research', dependsOn: [], startedAt: Date.now() - 5_000, endedAt: Date.now() - 3_000 },
      { id: 'draft', status: 'in_progress', title: 'Draft', dependsOn: ['research'], startedAt: Date.now() - 3_000 },
    ],
    ...overrides,
  }],
})

describe('DagGraph', () => {
  it('draws one node per task and one edge per dependency', () => {
    const markup = renderToStaticMarkup(
      <DagGraph
        tasks={[
          task(),
          task({ id: 'draft', title: 'Draft', status: 'in_progress', dependsOn: ['research'] }),
        ]}
        t={t}
      />,
    )
    expect(markup.match(/class="dsh-pipeline-dagNode"/g)).toHaveLength(2)
    expect(markup.match(/class="dsh-pipeline-dagEdge"/g)).toHaveLength(1)
    expect(markup).toContain('Research')
    expect(markup).toContain('Draft')
  })

  it('never depends on colour alone: every node carries a glyph and a label', () => {
    const markup = renderToStaticMarkup(<DagGraph tasks={[task({ status: 'failed' })]} t={t} />)
    expect(markup).toContain('✕')
    expect(markup).toContain(en['task.status.failed'])
    expect(markup).toContain('data-status="failed"')
  })

  it('shows what a node waits for instead of repeating its id', () => {
    const markup = renderToStaticMarkup(<DagGraph tasks={[task({ id: 'root' }), task({ id: 'leaf', title: 'Leaf', dependsOn: ['root'] })]} t={t} />)
    expect(markup).toContain(`← root`)
    expect(markup).toContain(en['dag.noDependencies'])
  })

  it('renders every status without throwing', () => {
    const statuses = ['pending', 'in_progress', 'done', 'failed', 'skipped'] as const
    const markup = renderToStaticMarkup(<DagGraph tasks={statuses.map(status => task({ id: status, status }))} t={t} />)
    for (const status of statuses) expect(markup).toContain(`data-status="${status}"`)
  })

  it('shows the empty notice instead of an empty canvas', () => {
    const markup = renderToStaticMarkup(<DagGraph tasks={[]} t={t} />)
    expect(markup).toContain(en['dag.empty'])
    expect(markup).not.toContain('dsh-pipeline-dagNode"')
  })

  it('frames a spliced instance and labels it with the reference path', () => {
    const markup = renderToStaticMarkup(
      <DagGraph
        tasks={[
          task(),
          task({ id: 'check.extract', title: 'Extract', dependsOn: ['research'] }),
        ]}
        groups={[{ id: 'check', label: 'check → fact-check · v1', taskIds: ['check.extract'] }]}
        t={t}
      />,
    )
    expect(markup).toContain('dsh-pipeline-dagGroup')
    expect(markup).toContain('check → fact-check · v1')
  })

  it('offers the fullscreen and export controls', () => {
    const markup = renderToStaticMarkup(<DagGraph tasks={[task()]} t={t} />)
    expect(markup).toContain(en['dag.fullscreen'])
    expect(markup).toContain(en['dag.export'])
    expect(markup).toContain(en['dag.layout'])
  })
})

describe('PipelinePanel', () => {
  const openAside = vi.fn()
  const panel = (view: unknown) => renderToStaticMarkup(
    <PipelinePanel useProjection={() => view} t={t} sessionId="session-own" openAside={openAside} />,
  )

  it('draws each run as a DAG with its task rows', () => {
    const markup = panel(runView())
    expect(markup).toContain('tpl-1')
    expect(markup).toContain(en['run.status.running'])
    expect(markup.match(/dsh-pipeline-task"/g)).toHaveLength(2)
    // The newest run starts expanded, so its graph is drawn.
    expect(markup).toContain('dsh-pipeline-dagNode')
  })

  it('keeps the empty state when the Session has no run', () => {
    expect(panel(undefined)).toContain(en['panel.empty'])
    expect(panel({ runs: [] })).toContain(en['panel.empty'])
  })

  it('tolerates a malformed projection value', () => {
    expect(panel({ runs: [{ runId: 'broken' }] })).toContain(en['panel.empty'])
    expect(panel('nope')).toContain(en['panel.empty'])
  })

  it('renders a run whose tasks carry no edges (rows recorded before v2)', () => {
    const markup = panel(runView({
      tasks: [{ id: 'solo', status: 'done', title: 'Solo', dependsOn: [] }],
    }))
    expect(markup).toContain('Solo')
  })

  it('frames a spliced instance and tags its tasks', () => {
    const markup = panel(runView({
      instances: [{ path: 'check', templateId: 'fact-check', templateName: 'fact-check', templateVersion: 1 }],
      tasks: [
        { id: 'draft', status: 'done', title: 'Draft', dependsOn: [] },
        { id: 'check.extract', status: 'done', title: 'Extract', dependsOn: ['draft'], instance: 'check' },
      ],
    }))
    expect(markup).toContain('check → fact-check')
    expect(markup).toContain('>check<')
  })

  it('offers the aside jump only for a task that recorded a child Session', () => {
    // The fixture records none, which is the external-provider case: no button,
    // and the row keeps its duration where the action would have gone.
    expect(panel(runView())).not.toContain(en['panel.openAside'])

    const markup = panel(runView({
      tasks: [{
        id: 'research',
        status: 'done',
        title: 'Research',
        dependsOn: [],
        childSessionId: 'session-child',
        startedAt: Date.now() - 5_000,
        endedAt: Date.now() - 3_000,
      }],
    }))
    expect(markup).toContain(en['panel.openAside'])
    expect(markup).toContain(en['panel.openAsideHint'])
  })
})

describe('PipelineButton', () => {
  const button = (view: unknown, openCatalog?: () => void) => renderToStaticMarkup(
    <PipelineButton useProjection={() => view} t={t} openPanel={() => undefined} openCatalog={openCatalog} />,
  )

  it('stays hidden for a Session with no run', () => {
    expect(button(undefined)).toBe('')
  })

  it('shows the newest run’s progress', () => {
    expect(button(runView())).toContain(fill(en['run.progress'], { done: 1, total: 2 }))
  })

  it('adds the catalog jump only when the layout service is available', () => {
    expect(button(runView())).not.toContain(en['panel.seeAll'])
    expect(button(runView(), () => undefined)).toContain(en['panel.seeAll'])
  })
})

describe('readPreview', () => {
  const payload = {
    preview: {
      previewId: 'prev-1',
      stagedAt: 1_796_000_000_000,
      draft: {
        name: 'tech-article',
        description: 'research then draft',
        tasks: [
          { id: 'research', do: 'Research the topic', output: 'notes' },
          { id: 'draft', do: 'Write 800 words', depends_on: ['research'] },
        ],
      },
      target: { version: 1 },
    },
  }

  it('reads a staged draft', () => {
    const preview = readPreview(payload)
    expect(preview?.draft.name).toBe('tech-article')
    expect(preview?.draft.tasks.map(task => task.id)).toEqual(['research', 'draft'])
    expect(preview?.draft.tasks[1]?.dependsOn).toEqual(['research'])
    expect(preview?.target.version).toBe(1)
  })

  it('reads nothing under review as undefined, not as a failure', () => {
    expect(readPreview({ preview: null })).toBeUndefined()
  })

  it('reads a draft whose task splices another template', () => {
    const preview = readPreview({
      preview: {
        previewId: 'prev-2',
        stagedAt: 1,
        draft: {
          name: 'article',
          tasks: [
            { id: 'draft', do: 'Write' },
            { id: 'check', subPipeline: { templateId: 'fact-check', version: 2 }, depends_on: ['draft'] },
          ],
        },
        target: { version: 1 },
      },
    })
    expect(preview?.draft.tasks[1]?.subPipeline).toEqual({ templateId: 'fact-check', version: 2 })
    expect(preview?.draft.tasks[1]?.do).toBeUndefined()
    expect(previewTasks(preview as NonNullable<typeof preview>)[1]?.subtitle).toContain('fact-check')
  })

  it('drops a payload with no usable task', () => {
    expect(readPreview({ preview: { draft: { name: 'x', tasks: [{}] }, target: { version: 1 } } })).toBeUndefined()
    expect(readPreview({})).toBeUndefined()
    expect(readPreview(null)).toBeUndefined()
  })

  it('keeps the append target it was given', () => {
    const preview = readPreview({
      ...payload,
      preview: { ...payload.preview, target: { templateId: 'tpl-1', version: 3, currentVersion: 2 } },
    })
    expect(preview?.target).toEqual({ templateId: 'tpl-1', version: 3, currentVersion: 2 })
  })
})

describe('previewTasks', () => {
  const preview = readPreview({
    preview: {
      previewId: 'prev-1',
      stagedAt: 1,
      draft: {
        name: 'x',
        tasks: [
          { id: 'research', do: 'Research the topic', model: 'm1', output: 'notes' },
          { id: 'draft', do: 'Write it', depends_on: ['research'] },
        ],
      },
      target: { version: 1 },
    },
  })

  it('draws every task as pending, with its edges', () => {
    const tasks = previewTasks(preview!)
    expect(tasks.map(task => task.status)).toEqual(['pending', 'pending'])
    expect(tasks[1]?.dependsOn).toEqual(['research'])
  })

  it('shows the authored routing and carries the full instruction', () => {
    const tasks = previewTasks(preview!)
    expect(tasks[0]?.subtitle).toBe('m1')
    expect(tasks[0]?.detail).toBe('Research the topic')
    expect(tasks[0]?.instruction).toBe('notes')
  })
})

describe('check nodes', () => {
  it('labels a check node on the graph', () => {
    const markup = renderToStaticMarkup(
      <DagGraph tasks={[task({ id: 'verify', title: 'Verify', check: true, dependsOn: ['research'] })]} t={t} />,
    )
    expect(markup).toContain(en['dag.check'])
  })

  it('shows the declared checks and the latest verdicts on the task page', () => {
    const run: IndexedRunView = {
      runId: 'run-1',
      sessionId: 'session-1',
      templateId: 'tpl-1',
      templateName: 'checked',
      templateVersion: 1,
      status: 'failed',
      startedAt: 1,
      tasks: [{
        id: 'verify',
        status: 'awaiting_human',
        title: 'Verify',
        dependsOn: ['design'],
        check: true,
        returns: 1,
        verdicts: [{
          index: 0,
          kind: 'model',
          pass: false,
          cause: 'design-gap',
          target: 'design',
          reason: 'the capacity table is wrong',
          evidence: { task: 'design', quote: 'assumes 32 concurrent runs' },
        }],
      }],
    }
    const markup = renderToStaticMarkup(
      <TaskView
        t={t}
        locale="en"
        run={run}
        task={run.tasks[0] as IndexedRunView['tasks'][number]}
        version={undefined}
        onBack={() => undefined}
        onSelectTask={() => undefined}
        openSession={() => undefined}
        openTemplate={() => undefined}
      />,
    )
    expect(markup).toContain(en['task.check'])
    expect(markup).toContain(en['task.checkResults'])
    expect(markup).toContain(en['task.checkRejected'])
    expect(markup).toContain('the capacity table is wrong')
    expect(markup).toContain('assumes 32 concurrent runs')
  })
})

describe('ReviewAction', () => {
  const action = (id: string) => renderToStaticMarkup(
    <ReviewAction review={{ id, question: 'Create it?', plan: '# x' }} requestKey="k1" openPreview={() => undefined} t={t} />,
  )

  it('opens the graph for the pipeline review', () => {
    const markup = action('pipeline-template-review')
    expect(markup).toContain(en['preview.openGraph'])
    expect(markup).toContain('data-pipeline-review="k1"')
  })

  it('stays out of another domain’s review', () => {
    expect(action('plan-review')).toBe('')
  })
})
