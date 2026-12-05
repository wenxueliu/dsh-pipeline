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
import { en } from '../src/client/locales.ts'
import type { PipelineKey } from '../src/client/locales.ts'
import { fill } from '../src/client/locales.ts'
import type { PipelineView } from '../src/client/wire.ts'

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

  it('offers the fullscreen and export controls', () => {
    const markup = renderToStaticMarkup(<DagGraph tasks={[task()]} t={t} />)
    expect(markup).toContain(en['dag.fullscreen'])
    expect(markup).toContain(en['dag.export'])
    expect(markup).toContain(en['dag.layout'])
  })
})

describe('PipelinePanel', () => {
  const panel = (view: unknown) => renderToStaticMarkup(
    <PipelinePanel useProjection={() => view} t={t} />,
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
