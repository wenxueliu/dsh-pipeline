/**
 * Page-level render tests: the template list, a template detail with its DAG,
 * the run list, and a run detail.
 *
 * These mount into a real DOM so effects run — the pages load their catalog in
 * an effect, so a static render would only ever see the loading state. The
 * catalog client is stubbed, so no network is involved.
 */
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import type { ReactElement } from 'react'
import { en } from '../src/client/locales.ts'
import type { PipelineKey } from '../src/client/locales.ts'
import type { IndexedRunView, TemplateSummaryView } from '../src/client/wire.ts'

// React only batches into a test-friendly queue when it is told it runs under a
// test; without the flag every `act` warns.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const t = (key: PipelineKey) => en[key]

// The primitives package cannot load under Node: it imports its own CSS modules
// and peer packages. These views use it for icons only.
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

const catalog = vi.hoisted(() => ({
  fetchTemplates: vi.fn(),
  fetchTemplateDetail: vi.fn(),
  fetchRuns: vi.fn(),
  fetchRunDetail: vi.fn(),
}))

vi.mock('../src/client/catalog.ts', () => ({
  CatalogError: class CatalogError extends Error {},
  fetchTemplates: catalog.fetchTemplates,
  fetchTemplateDetail: catalog.fetchTemplateDetail,
  fetchRuns: catalog.fetchRuns,
  fetchRunDetail: catalog.fetchRunDetail,
}))

const { TemplatesView } = await import('../src/client/TemplatesView.tsx')
const { RunsView } = await import('../src/client/RunsView.tsx')
const { WorkflowsPage } = await import('../src/client/WorkflowsPage.tsx')
const { configDocument } = await import('../src/client/ConfigView.tsx')

const templates: TemplateSummaryView[] = [{
  id: 'tpl-1',
  name: 'tech-article',
  description: 'research, draft, review',
  currentVersion: 2,
  versions: [
    { version: 1, tasks: [{ id: 'research', do: 'Research cooling', dependsOn: [] }] },
    {
      version: 2,
      tasks: [
        { id: 'research', do: 'Research cooling', dependsOn: [], output: 'notes' },
        { id: 'draft', do: 'Draft 800 words', dependsOn: ['research'], agent: 'acp' },
        { id: 'factcheck', do: 'Check claims', dependsOn: ['draft'] },
      ],
    },
  ],
}]

const run: IndexedRunView = {
  runId: 'run-1',
  sessionId: 'session-1',
  templateId: 'tpl-1',
  templateName: 'tech-article',
  templateVersion: 2,
  status: 'running',
  startedAt: Date.now() - 4_000,
  params: { topic: 'cooling' },
  tasks: [
    { id: 'research', status: 'done', title: 'Research cooling', dependsOn: [], output: 'notes' },
    { id: 'draft', status: 'in_progress', title: 'Draft 800 words', dependsOn: ['research'], agent: 'acp' },
    { id: 'factcheck', status: 'pending', title: 'Check claims', dependsOn: ['draft'] },
  ],
}

/** Mount into a detached container and let the effects settle. */
async function mount(element: ReactElement): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(element)
    // Two ticks: one for the pending fetch, one for the state update it causes.
    await Promise.resolve()
  })
  return container
}

afterEach(() => {
  document.body.innerHTML = ''
  vi.clearAllMocks()
})

describe('WorkflowsPage', () => {
  it('opens on the template tab with both tabs offered', async () => {
    catalog.fetchTemplates.mockResolvedValue(templates)
    const container = await mount(<WorkflowsPage t={t} openSession={() => undefined} />)
    const tabs = [...container.querySelectorAll('.dsh-pipeline-tab')]
    expect(tabs.map(tab => tab.textContent)).toEqual([en['workflows.tabTemplates'], en['workflows.tabRuns']])
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('true')
  })

  it('switches to the instance tab on click', async () => {
    catalog.fetchTemplates.mockResolvedValue(templates)
    catalog.fetchRuns.mockResolvedValue([run])
    const container = await mount(<WorkflowsPage t={t} openSession={() => undefined} />)
    const runsTab = [...container.querySelectorAll('.dsh-pipeline-tab')][1] as HTMLElement
    await act(async () => { runsTab.click(); await Promise.resolve() })
    expect(container.textContent).toContain('run-1')
    expect(container.textContent).toContain(en['runs.colTemplate'])
  })
})

describe('TemplatesView', () => {
  it('lists templates with version, task, and description', async () => {
    catalog.fetchTemplates.mockResolvedValue(templates)
    const container = await mount(
      <TemplatesView t={t} locale="en" openRun={() => undefined} openSession={() => undefined} />,
    )
    const text = container.textContent ?? ''
    expect(text).toContain('tech-article')
    expect(text).toContain('research, draft, review')
    expect(text).toContain('tpl-1')
    expect(text).toContain('Current v2')
    expect(text).toContain('3 tasks')
    expect(text).toContain('2 versions')
    expect(container.querySelectorAll('.dsh-pipeline-miniNode')).toHaveLength(3)
  })

  it('sends the search term to the Host, which does the filtering', async () => {
    // The catalog can outgrow what a client should pull, so the box is a Host
    // query rather than a filter over an already-fetched list.
    catalog.fetchTemplates.mockResolvedValue(templates)
    const container = await mount(
      <TemplatesView t={t} locale="en" openRun={() => undefined} openSession={() => undefined} />,
    )
    expect(catalog.fetchTemplates).toHaveBeenLastCalledWith({ query: '', includeArchived: false })

    const input = container.querySelector('input[type="search"]') as HTMLInputElement
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    await act(async () => {
      setter?.call(input, 'zzz-no-match')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      // The debounce is 250 ms; advancing past it is what makes the read happen.
      await new Promise(resolve => setTimeout(resolve, 300))
    })
    expect(catalog.fetchTemplates).toHaveBeenLastCalledWith({ query: 'zzz-no-match', includeArchived: false })
  })

  it('asks the Host for archived templates when the toggle is set', async () => {
    catalog.fetchTemplates.mockResolvedValue(templates)
    const container = await mount(
      <TemplatesView t={t} locale="en" openRun={() => undefined} openSession={() => undefined} />,
    )
    const toggle = container.querySelector('.dsh-pipeline-toggle input') as HTMLInputElement
    await act(async () => {
      toggle.click()
      await Promise.resolve()
    })
    expect(catalog.fetchTemplates).toHaveBeenLastCalledWith({ query: '', includeArchived: true })
  })

  it('marks an archived template and explains an empty filtered list', async () => {
    catalog.fetchTemplates.mockResolvedValue([{ ...templates[0]!, archived: true }])
    const container = await mount(
      <TemplatesView t={t} locale="en" openRun={() => undefined} openSession={() => undefined} />,
    )
    expect(container.textContent).toContain(en['templates.archived'])
  })

  it('opens a template detail with its DAG and task table', async () => {
    catalog.fetchTemplates.mockResolvedValue(templates)
    catalog.fetchTemplateDetail.mockResolvedValue({ template: templates[0], runs: [run], defaults: { defaultProvider: 'spawn', maxTaskAttempts: 5, maxRetryBackoffMs: 30_000 } })
    const container = await mount(
      <TemplatesView t={t} locale="en" openRun={() => undefined} openSession={() => undefined} />,
    )
    const card = container.querySelector('.dsh-pipeline-cardBody') as HTMLButtonElement
    await act(async () => { card.click(); await Promise.resolve() })
    const text = container.textContent ?? ''
    expect(text).toContain(en['templates.graphTitle'])
    // Three nodes of v2, with their authored edges.
    expect(container.querySelectorAll('.dsh-pipeline-dagNode')).toHaveLength(3)
    expect(container.querySelectorAll('.dsh-pipeline-dagEdge')).toHaveLength(2)
    expect(text).toContain(en['templates.runsTitle'])
    expect(text).toContain('run-1')
    // The version picker can show the older, single-task version.
    const chips = [...container.querySelectorAll('.dsh-pipeline-versionChip')] as HTMLElement[]
    expect(chips).toHaveLength(2)
    await act(async () => { chips[0]?.click(); await Promise.resolve() })
    expect(container.querySelectorAll('.dsh-pipeline-dagNode')).toHaveLength(1)
  })

  it('shows the empty state on an empty host', async () => {
    catalog.fetchTemplates.mockResolvedValue([])
    const container = await mount(
      <TemplatesView t={t} locale="en" openRun={() => undefined} openSession={() => undefined} />,
    )
    expect(container.textContent).toContain(en['templates.empty'])
    expect(container.textContent).toContain(en['templates.emptyHint'])
  })

  it('shows a retryable failure when the catalog cannot be read', async () => {
    catalog.fetchTemplates.mockRejectedValue(new Error('boom'))
    const container = await mount(
      <TemplatesView t={t} locale="en" openRun={() => undefined} openSession={() => undefined} />,
    )
    expect(container.textContent).toContain(en['workflows.failed'])
    expect(container.textContent).toContain('boom')
    expect(container.textContent).toContain(en['workflows.retry'])
  })
})

describe('RunsView', () => {
  it('lists runs with progress, filter chips, and a meter', async () => {
    catalog.fetchRuns.mockResolvedValue([run])
    const container = await mount(
      <RunsView t={t} locale="en" openSession={() => undefined} openTemplate={() => undefined} />,
    )
    const text = container.textContent ?? ''
    expect(text).toContain('run-1')
    expect(text).toContain('tech-article')
    expect(text).toContain(en['run.status.running'])
    expect(text).toContain('1/3')
    // all, running, awaiting a person, succeeded, failed, aborted
    expect(container.querySelectorAll('.dsh-pipeline-chip')).toHaveLength(6)
    expect(container.querySelector('.dsh-pipeline-meter > span')).not.toBeNull()
  })

  it('shows a run parked at a gate as waiting for a person, not as running', async () => {
    // The catalog only records `running`, so the page has to derive the wait from
    // the graph; otherwise the one run that needs a decision reads as busy.
    const gated: IndexedRunView = {
      ...run,
      tasks: [
        { id: 'architecture', status: 'done', title: 'Architect it', dependsOn: [], output: 'the design' },
        { id: 'sign-off', status: 'awaiting_human', title: 'Sign off', dependsOn: ['architecture'], human: true, round: 1 },
        { id: 'build', status: 'pending', title: 'Build it', dependsOn: ['sign-off'] },
      ],
    }
    catalog.fetchRuns.mockResolvedValue([gated])
    const container = await mount(
      <RunsView t={t} locale="en" openSession={() => undefined} openTemplate={() => undefined} />,
    )
    const text = container.textContent ?? ''
    // The chip row always names every filter, so the assertion is on the row's
    // own status cell rather than on the page text.
    const statusCell = container.querySelector('tbody tr .dsh-pipeline-status')
    expect(statusCell?.textContent).toContain(en['run.status.awaiting_human'])
    expect(text).not.toContain('◐')
    // A gated task's work is done; only its release is not.
    expect(text).toContain('2/3')
  })

  it('finds a waiting run through its own filter', async () => {
    const gated: IndexedRunView = {
      ...run,
      tasks: [
        { id: 'architecture', status: 'done', title: 'Architect it', dependsOn: [] },
        { id: 'sign-off', status: 'awaiting_human', title: 'Sign off', dependsOn: ['architecture'], human: true },
      ],
    }
    catalog.fetchRuns.mockResolvedValue([gated, { ...run, runId: 'run-2' }])
    const container = await mount(
      <RunsView t={t} locale="en" openSession={() => undefined} openTemplate={() => undefined} />,
    )
    const chip = [...container.querySelectorAll('.dsh-pipeline-chip')]
      .find(item => item.textContent === en['run.status.awaiting_human']) as HTMLElement
    expect(chip).toBeDefined()
    await act(async () => { chip.dispatchEvent(new window.MouseEvent('click', { bubbles: true })) })
    const rows = container.querySelectorAll('tbody tr')
    expect(rows).toHaveLength(1)
    expect(container.textContent ?? '').toContain('run-1')
  })

  it('filters by status', async () => {
    catalog.fetchRuns.mockResolvedValue([run])
    const container = await mount(
      <RunsView t={t} locale="en" openSession={() => undefined} openTemplate={() => undefined} />,
    )
    const succeeded = [...container.querySelectorAll('.dsh-pipeline-chip')]
      .find(chip => chip.textContent === en['run.status.succeeded']) as HTMLElement
    await act(async () => { succeeded.click(); await Promise.resolve() })
    expect(container.querySelectorAll('.dsh-pipeline-table tbody tr')).toHaveLength(0)
  })

  it('opens a run detail with its DAG, task table, and parameters', async () => {
    catalog.fetchRuns.mockResolvedValue([run])
    catalog.fetchRunDetail.mockResolvedValue({ run, template: templates[0] })
    const container = await mount(
      <RunsView t={t} locale="en" openSession={() => undefined} openTemplate={() => undefined} />,
    )
    const open = [...container.querySelectorAll('button')]
      .find(button => button.textContent === en['runs.open']) as HTMLButtonElement
    await act(async () => { open.click(); await Promise.resolve() })
    await act(async () => { await Promise.resolve() })
    const text = container.textContent ?? ''
    expect(text).toContain(en['runs.graphTitle'])
    expect(container.querySelectorAll('.dsh-pipeline-dagNode')).toHaveLength(3)
    expect(container.querySelectorAll('.dsh-pipeline-dagEdge')).toHaveLength(2)
    expect(text).toContain(en['runs.params'])
    expect(text).toContain('"topic": "cooling"')
    expect(text).toContain('notes')
  })

  it('reports a run that left the catalog', async () => {
    catalog.fetchRuns.mockResolvedValue([run])
    const missing = Object.assign(new Error('gone'), { status: 404 })
    catalog.fetchRunDetail.mockRejectedValue(missing)
    const container = await mount(
      <RunsView t={t} locale="en" openSession={() => undefined} openTemplate={() => undefined} initialRunId="run-1" />,
    )
    await act(async () => { await Promise.resolve() })
    expect(container.textContent).toContain(en['runs.notFound'])
  })

  it('shows the empty state on an empty host', async () => {
    catalog.fetchRuns.mockResolvedValue([])
    const container = await mount(
      <RunsView t={t} locale="en" openSession={() => undefined} openTemplate={() => undefined} />,
    )
    expect(container.textContent).toContain(en['runs.empty'])
  })
})

describe('localized copy', () => {
  it('renders no unfilled placeholder anywhere on the page', async () => {
    catalog.fetchTemplates.mockResolvedValue(templates)
    catalog.fetchTemplateDetail.mockResolvedValue({ template: templates[0], runs: [run], defaults: { defaultProvider: 'spawn', maxTaskAttempts: 5, maxRetryBackoffMs: 30_000 } })
    catalog.fetchRuns.mockResolvedValue([run])
    catalog.fetchRunDetail.mockResolvedValue({ run, template: templates[0] })

    const templatesPage = await mount(
      <TemplatesView t={t} locale="en" openRun={() => undefined} openSession={() => undefined} />,
    )
    expect(templatesPage.textContent).not.toMatch(/\{\w+\}/u)

    await act(async () => {
      (templatesPage.querySelector('.dsh-pipeline-cardBody') as HTMLButtonElement).click()
      await Promise.resolve()
    })
    expect(templatesPage.textContent).not.toMatch(/\{\w+\}/u)

    const runsPage = await mount(<RunsView t={t} locale="en" openSession={() => undefined} openTemplate={() => undefined} />)
    expect(runsPage.textContent).not.toMatch(/\{\w+\}/u)
    await act(async () => {
      const open = [...runsPage.querySelectorAll('button')]
        .find(button => button.textContent === en['runs.open']) as HTMLButtonElement
      open.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    // Guard the guard: the detail must actually be on screen, or this assertion
    // would pass against the loading state alone.
    expect(runsPage.textContent).toContain(en['runs.graphTitle'])
    expect(runsPage.textContent).not.toMatch(/\{\w+\}/u)
  })
})

describe('template configuration view', () => {
  const configured: TemplateSummaryView = {
    id: 'tpl-cfg',
    name: 'routed',
    currentVersion: 1,
    versions: [{
      version: 1,
      defaults: { provider: 'acp', model: 'shared-model' },
      tasks: [
        { id: 'plan', do: 'Plan it', dependsOn: [], output: 'plan' },
        { id: 'code', do: 'Write it', dependsOn: ['plan'], model: 'fast-model', agentPreset: 'coder' },
      ],
    }],
  }

  const openConfig = async (template: TemplateSummaryView, defaultProvider = 'spawn') => {
    catalog.fetchTemplates.mockResolvedValue([template])
    catalog.fetchTemplateDetail.mockResolvedValue({
      template,
      runs: [],
      defaults: { defaultProvider, maxTaskAttempts: 5, maxRetryBackoffMs: 30_000 },
    })
    const container = await mount(
      <TemplatesView t={t} locale="en" openRun={() => undefined} openSession={() => undefined} />,
    )
    await act(async () => {
      (container.querySelector('.dsh-pipeline-cardBody') as HTMLButtonElement).click()
      await Promise.resolve()
    })
    const configTab = [...container.querySelectorAll('.dsh-pipeline-tab')]
      .find(tab => tab.textContent === en['config.tab']) as HTMLButtonElement
    await act(async () => { configTab.click(); await Promise.resolve() })
    return container
  }

  it('shows the authored JSON as a copyable document', async () => {
    const container = await openConfig(configured)
    const raw = container.querySelector('.dsh-pipeline-configRaw')?.textContent ?? ''
    // It is the shape pipeline_template accepts, so it round-trips as a version.
    const parsed = JSON.parse(raw) as Record<string, unknown>
    expect(parsed.template_id).toBe('tpl-cfg')
    expect(parsed.defaults).toEqual({ provider: 'acp', model: 'shared-model' })
    const tasks = parsed.tasks as Array<Record<string, unknown>>
    expect(tasks[1]).toMatchObject({ id: 'code', model: 'fast-model', agentPreset: 'coder' })
    expect(tasks[0]?.depends_on).toBeUndefined()
  })

  it('resolves each node against defaults and names the layer', async () => {
    const container = await openConfig(configured)
    const rows = [...container.querySelectorAll('.dsh-pipeline-config table tbody tr')]
    expect(rows).toHaveLength(2)
    const cells = (row: Element) => [...row.querySelectorAll('td')].map(td => ({
      text: td.textContent?.replace(/\s+/g, ' ').trim(),
      layer: td.querySelector('[data-layer]')?.getAttribute('data-layer'),
    }))

    const plan = cells(rows[0] as Element)
    // id, provider, model, reasoningEffort, maxTokens, agentPreset
    expect(plan[1]).toMatchObject({ layer: 'template' })
    expect(plan[1]?.text).toContain('acp')
    expect(plan[1]?.text).toContain(en['config.layer.template'])
    expect(plan[2]?.text).toContain('shared-model')
    expect(plan[2]).toMatchObject({ layer: 'template' })

    const code = cells(rows[1] as Element)
    expect(code[2]?.text).toContain('fast-model')
    expect(code[2]).toMatchObject({ layer: 'task' })
    expect(code[5]).toMatchObject({ layer: 'task' })
    // Unset fields read as absent, never as a fabricated value.
    expect(code[3]?.text).toBe('—')
  })

  it('shows the plugin default as the bottom layer', async () => {
    const container = await openConfig(configured, 'codex')
    const layers = [...container.querySelectorAll('.dsh-pipeline-layerList li')]
      .map(li => li.textContent ?? '')
    expect(layers[0]).toContain('codex')
    expect(layers).toHaveLength(4)
  })

  it('renders an older version that predates defaults', async () => {
    const legacy: TemplateSummaryView = {
      id: 'tpl-old',
      name: 'legacy',
      currentVersion: 1,
      versions: [{ version: 1, tasks: [{ id: 'solo', do: 'Do it', dependsOn: [] }] }],
    }
    const container = await openConfig(legacy)
    const raw = JSON.parse(container.querySelector('.dsh-pipeline-configRaw')?.textContent ?? '{}') as Record<string, unknown>
    expect(raw.defaults).toBeUndefined()
    const row = container.querySelector('.dsh-pipeline-config table tbody tr') as Element
    // Only the plugin default resolves; everything else stays unset.
    expect(row.textContent).toContain('spawn')
    expect(row.textContent).toContain('—')
  })

  it('keeps the graph one click away', async () => {
    const container = await openConfig(configured)
    expect(container.querySelector('.dsh-pipeline-dagSvg')).toBeNull()
    const graphTab = [...container.querySelectorAll('.dsh-pipeline-tab')]
      .find(tab => tab.textContent === en['templates.graphTitle']) as HTMLButtonElement
    await act(async () => { graphTab.click(); await Promise.resolve() })
    expect(container.querySelector('.dsh-pipeline-dagSvg')).not.toBeNull()
    expect(container.querySelectorAll('.dsh-pipeline-dagNode')).toHaveLength(2)
  })

  it('renders no unfilled placeholder in the config view', async () => {
    const container = await openConfig(configured)
    expect(container.textContent).not.toMatch(/\{\w+\}/u)
  })
})

describe('run detail runtime configuration', () => {
  const routed: IndexedRunView = {
    ...run,
    config: {
      research: { provider: 'spawn', model: 'm1' },
      draft: { provider: 'spawn', model: 'm2', reasoningEffort: 'high', maxTokens: 900, agentPreset: 'coder' },
    },
    tasks: [
      { id: 'research', status: 'done', title: 'Research cooling', dependsOn: [], output: 'notes', agent: 'spawn', model: 'm1' },
      { id: 'draft', status: 'done', title: 'Draft 800 words', dependsOn: ['research'], agent: 'spawn', model: 'm2', agentPreset: 'coder' },
    ],
  }

  const openDetail = async (row: IndexedRunView) => {
    catalog.fetchRuns.mockResolvedValue([row])
    catalog.fetchRunDetail.mockResolvedValue({ run: row })
    const container = await mount(
      <RunsView t={t} locale="en" openSession={() => undefined} openTemplate={() => undefined} initialRunId={row.runId} />,
    )
    await act(async () => { await Promise.resolve() })
    return container
  }

  it('shows the model, preset, and knobs each task actually ran with', async () => {
    const container = await openDetail(routed)
    const rows = [...container.querySelectorAll('.dsh-pipeline-table tbody tr')]
    const draft = rows.find(row => row.textContent?.includes('draft')) as Element
    const text = draft.textContent ?? ''
    expect(text).toContain('spawn')
    expect(text).toContain('m2')
    expect(text).toContain('coder')
    expect(text).toContain('effort=high')
    expect(text).toContain('maxTokens=900')
  })

  it('falls back to the per-task catalog fields when no resolution was recorded', async () => {
    const legacy: IndexedRunView = {
      ...run,
      tasks: [{ id: 'solo', status: 'done', title: 'Solo', dependsOn: [], agent: 'acp', model: 'kept-model' }],
    }
    const container = await openDetail(legacy)
    const text = container.textContent ?? ''
    expect(text).toContain('acp')
    expect(text).toContain('kept-model')
  })

  it('renders an absent runtime as a dash rather than a blank cell', async () => {
    const bare: IndexedRunView = {
      ...run,
      tasks: [{ id: 'solo', status: 'pending', title: 'Solo', dependsOn: [] }],
    }
    const container = await openDetail(bare)
    const row = container.querySelector('.dsh-pipeline-table tbody tr') as Element
    expect(row.textContent).toContain('—')
  })

  it('adds the runtime column header', async () => {
    const container = await openDetail(routed)
    const headers = [...container.querySelectorAll('.dsh-pipeline-table thead th')].map(th => th.textContent)
    expect(headers).toContain(en['runs.colRuntime'])
  })
})

describe('version diff', () => {
  const twoVersions: TemplateSummaryView = {
    id: 'tpl-diff',
    name: 'evolving',
    currentVersion: 2,
    versions: [
      { version: 1, tasks: [{ id: 'a', do: 'Old work', dependsOn: [] }, { id: 'gone', do: 'Removed', dependsOn: [] }] },
      {
        version: 2,
        defaults: { model: 'm2' },
        tasks: [
          { id: 'a', do: 'New work', dependsOn: [], model: 'm2' },
          { id: 'fresh', do: 'Added', dependsOn: ['a'] },
        ],
      },
    ],
  }

  const openDiff = async (template: TemplateSummaryView) => {
    catalog.fetchTemplates.mockResolvedValue([template])
    catalog.fetchTemplateDetail.mockResolvedValue({
      template,
      runs: [],
      defaults: { defaultProvider: 'spawn', maxTaskAttempts: 5, maxRetryBackoffMs: 30_000 },
    })
    const container = await mount(
      <TemplatesView t={t} locale="en" openRun={() => undefined} openSession={() => undefined} />,
    )
    await act(async () => {
      (container.querySelector('.dsh-pipeline-cardBody') as HTMLButtonElement).click()
      await Promise.resolve()
    })
    const tab = [...container.querySelectorAll('.dsh-pipeline-tab')]
      .find(item => item.textContent === en['diff.tab']) as HTMLButtonElement
    await act(async () => { tab.click(); await Promise.resolve() })
    return container
  }

  it('groups added, removed, and changed tasks', async () => {
    const container = await openDiff(twoVersions)
    const text = container.textContent ?? ''
    expect(text).toContain(en['diff.addedTitle'])
    expect(text).toContain(en['diff.removedTitle'])
    expect(text).toContain(en['diff.changedTitle'])
    const kinds = [...container.querySelectorAll('.dsh-pipeline-diffBadge')].map(badge => badge.getAttribute('data-kind'))
    expect(kinds).toEqual(expect.arrayContaining(['added', 'removed', 'changed']))
  })

  it('shows before and after for a changed field', async () => {
    const container = await openDiff(twoVersions)
    const fields = [...container.querySelectorAll('.dsh-pipeline-diffField')].map(field => ({
      name: field.querySelector('.dsh-pipeline-diffFieldName')?.textContent,
      before: field.querySelector('.dsh-pipeline-diffBefore')?.textContent,
      after: field.querySelector('.dsh-pipeline-diffAfter')?.textContent,
    }))
    const instruction = fields.find(field => field.before === 'Old work')
    expect(instruction?.after).toBe('New work')
  })

  it('reports defaults drift separately', async () => {
    const container = await openDiff(twoVersions)
    expect(container.textContent).toContain(en['diff.defaultsTitle'])
  })

  it('explains that a single-version template cannot be diffed', async () => {
    const container = await openDiff({
      id: 'tpl-one',
      name: 'solo',
      currentVersion: 1,
      versions: [{ version: 1, tasks: [{ id: 'a', do: 'Only', dependsOn: [] }] }],
    })
    expect(container.textContent).toContain(en['diff.needsTwoVersions'])
  })

  it('renders no unfilled placeholder', async () => {
    const container = await openDiff(twoVersions)
    expect(container.textContent).not.toMatch(/\{\w+\}/u)
  })
})

describe('template links from runs', () => {
  it('opens the template named by a run', async () => {
    const openTemplate = vi.fn()
    catalog.fetchRuns.mockResolvedValue([run])
    const container = await mount(
      <RunsView t={t} locale="en" openSession={() => undefined} openTemplate={openTemplate} />,
    )
    const link = container.querySelector('.dsh-pipeline-linkInline') as HTMLButtonElement
    await act(async () => { link.click(); await Promise.resolve() })
    expect(openTemplate).toHaveBeenCalledWith('tpl-1')
  })

  it('offers the template link on the run detail too', async () => {
    const openTemplate = vi.fn()
    catalog.fetchRuns.mockResolvedValue([run])
    catalog.fetchRunDetail.mockResolvedValue({ run })
    const container = await mount(
      <RunsView t={t} locale="en" openSession={() => undefined} openTemplate={openTemplate} initialRunId="run-1" />,
    )
    await act(async () => { await Promise.resolve() })
    const action = [...container.querySelectorAll('button')]
      .find(button => button.textContent === en['runs.openTemplate']) as HTMLButtonElement
    await act(async () => { action.click(); await Promise.resolve() })
    expect(openTemplate).toHaveBeenCalledWith('tpl-1')
  })
})

describe('task detail', () => {
  const detailed: IndexedRunView = {
    ...run,
    config: { research: { provider: 'spawn', model: 'm1', maxTokens: 900, agentPreset: 'coder' } },
    tasks: [{
      id: 'research',
      status: 'done',
      title: 'Research cooling',
      dependsOn: [],
      agent: 'spawn',
      model: 'm1',
      output: 'the notes',
      childSessionId: 'session-child',
      startedAt: Date.now() - 5_000,
      endedAt: Date.now() - 1_000,
    }],
  }

  /** Mount the run detail, then click the DAG node so the task detail replaces the graph. */
  const openTask = async (row: IndexedRunView, template: TemplateSummaryView = templates[0] as TemplateSummaryView) => {
    catalog.fetchRuns.mockResolvedValue([row])
    catalog.fetchRunDetail.mockResolvedValue({ run: row })
    catalog.fetchTemplateDetail.mockResolvedValue({
      template,
      runs: [],
      defaults: { defaultProvider: 'spawn', maxTaskAttempts: 5, maxRetryBackoffMs: 30_000 },
    })
    const container = await mount(
      <RunsView t={t} locale="en" openSession={() => undefined} openTemplate={() => undefined} initialRunId={row.runId} />,
    )
    await act(async () => { await Promise.resolve() })
    await act(async () => { await Promise.resolve() })
    const node = container.querySelector('.dsh-pipeline-dagNode') as SVGGElement
    await act(async () => {
      node.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await Promise.resolve()
    })
    await act(async () => { await Promise.resolve() })
    return container
  }

  it('replaces the graph with the selected task’s detail', async () => {
    const container = await openTask(detailed)
    expect(container.querySelector('.dsh-pipeline-taskDetail')).not.toBeNull()
    expect(container.querySelector('.dsh-pipeline-dagSvg')).toBeNull()
  })

  it('shows the runtime the run recorded, including the knobs', async () => {
    const container = await openTask(detailed)
    const detail = container.querySelector('.dsh-pipeline-taskDetail') as Element
    const text = detail.textContent ?? ''
    expect(text).toContain(en['task.runtime'])
    expect(text).toContain('m1')
    expect(text).toContain('900')
    expect(text).toContain('coder')
  })

  it('shows the instruction from the template version and the recorded output', async () => {
    const container = await openTask(detailed)
    const text = container.textContent ?? ''
    // templates[0] v2 research instruction ends with "cooling".
    expect(text).toContain('Research cooling')
    expect(text).toContain('the notes')
  })

  it('links the child session, and says so when none was recorded', async () => {
    const container = await openTask(detailed)
    const link = [...container.querySelectorAll('.dsh-pipeline-linkInline')]
      .find(button => button.textContent?.includes('session-child'))
    expect(link).toBeDefined()

    const { childSessionId: _omitted, ...bareTask } = detailed.tasks[0] as IndexedRunView['tasks'][number]
    const bare: IndexedRunView = { ...detailed, tasks: [bareTask] }
    const withoutChild = await openTask(bare)
    const dash = [...withoutChild.querySelectorAll('.dsh-pipeline-configUnset')]
      .some(node => node.textContent === '—')
    expect(dash).toBe(true)
  })

  it('hands the child session to navigation as a bare id, not a wrapper object', async () => {
    // The navigation API reads `target.childSessionId` or takes the id itself; a
    // `{ sessionId }` wrapper reads as `undefined` there and silently does
    // nothing, which is exactly how these jumps used to fail.
    const openSession = vi.fn()
    catalog.fetchRuns.mockResolvedValue([detailed])
    catalog.fetchRunDetail.mockResolvedValue({ run: detailed })
    catalog.fetchTemplateDetail.mockResolvedValue({ template: templates[0] as TemplateSummaryView, runs: [], defaults: { defaultProvider: 'spawn', maxTaskAttempts: 5, maxRetryBackoffMs: 30_000 } })
    const container = await mount(
      <RunsView t={t} locale="en" openSession={openSession} openTemplate={() => undefined} initialRunId={detailed.runId} />,
    )
    await act(async () => { await Promise.resolve() })
    await act(async () => { await Promise.resolve() })
    const node = container.querySelector('.dsh-pipeline-dagNode') as SVGGElement
    await act(async () => {
      node.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await Promise.resolve()
    })
    await act(async () => { await Promise.resolve() })
    const link = [...container.querySelectorAll('.dsh-pipeline-linkInline')]
      .find(button => button.textContent?.includes('session-child')) as HTMLButtonElement
    await act(async () => { link.click(); await Promise.resolve() })
    expect(openSession).toHaveBeenCalledWith('session-child')
    expect(typeof openSession.mock.calls[0]?.[0]).toBe('string')
  })

  it('keeps the instruction unavailable rather than inventing one when the template is gone', async () => {
    catalog.fetchTemplates.mockResolvedValue([])
    catalog.fetchRuns.mockResolvedValue([detailed])
    catalog.fetchRunDetail.mockResolvedValue({ run: detailed })
    catalog.fetchTemplateDetail.mockRejectedValue(new Error('gone'))
    const container = await mount(
      <RunsView t={t} locale="en" openSession={() => undefined} openTemplate={() => undefined} initialRunId="run-1" />,
    )
    await act(async () => { await Promise.resolve() })
    await act(async () => { await Promise.resolve() })
    const node = container.querySelector('.dsh-pipeline-dagNode') as SVGGElement
    await act(async () => {
      node.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await Promise.resolve()
    })
    await act(async () => { await Promise.resolve() })
    expect(container.textContent).toContain(en['task.noInstruction'])
  })

  it('renders no unfilled placeholder', async () => {
    const container = await openTask(detailed)
    expect(container.textContent).not.toMatch(/\{\w+\}/u)
  })
})

/**
 * Attempts, classified failures, and resume, as the pages show them.
 *
 * These are the two questions a reader has that a bare status word cannot answer:
 * "did this node get more than one try, and why did it stop?" and "was this output
 * produced here, or carried over from the run this one continues?"
 */
describe('attempts and failures in the run detail', () => {
  const retriedRun: IndexedRunView = {
    ...run,
    status: 'failed',
    resumedFrom: 'run-earlier',
    tasks: [
      {
        id: 'research',
        status: 'done',
        title: 'Research cooling',
        dependsOn: [],
        output: 'notes',
        attempts: 1,
        restored: true,
      },
      {
        id: 'draft',
        status: 'failed',
        title: 'Draft 800 words',
        dependsOn: ['research'],
        attempts: 3,
        attemptSessions: ['session-a', 'session-b', 'session-c'],
        failure: {
          kind: 'LOOP',
          severity: 'HIGH',
          retryable: false,
          message: 'gave up after 3 attempts: upstream 503',
          attempt: 3,
          observedAt: Date.now(),
        },
      },
      {
        id: 'factcheck',
        status: 'skipped',
        title: 'Check claims',
        dependsOn: ['draft'],
        failure: {
          kind: 'CASCADE',
          severity: 'LOW',
          retryable: false,
          message: 'dependency "draft" failed',
          attempt: 0,
          observedAt: Date.now(),
          causedBy: ['draft'],
        },
      },
    ],
  }

  const openRetried = async (): Promise<HTMLElement> => {
    catalog.fetchRuns.mockResolvedValue([retriedRun])
    catalog.fetchRunDetail.mockResolvedValue({ run: retriedRun })
    catalog.fetchTemplateDetail.mockResolvedValue({
      template: templates[0],
      runs: [retriedRun],
      defaults: { defaultProvider: 'spawn', maxTaskAttempts: 5, maxRetryBackoffMs: 30_000 },
    })
    const container = await mount(
      <RunsView t={t} locale="en" openSession={() => undefined} openTemplate={() => undefined} initialRunId={retriedRun.runId} />,
    )
    await act(async () => { await Promise.resolve() })
    return container
  }

  it('counts the attempts under the status word', async () => {
    const container = await openRetried()
    const text = container.textContent ?? ''
    expect(text).toContain('attempt 3')
  })

  it('names the failure kind in words, never by colour alone', async () => {
    const container = await openRetried()
    const text = container.textContent ?? ''
    expect(text).toContain(en['failure.kind.LOOP'])
    expect(text).toContain(en['failure.kind.CASCADE'])
  })

  it('marks an output the run carried over rather than produced', async () => {
    const container = await openRetried()
    expect(container.textContent).toContain(en['task.restored'])
  })

  it('links a run to the one it resumed', async () => {
    const container = await openRetried()
    expect(container.textContent).toContain(en['runs.resumedFrom'])
    const link = [...container.querySelectorAll('button')]
      .find(button => button.textContent === 'run-earlier')
    expect(link).toBeDefined()
  })

  it('shows the restored reason and the failure chain on the task detail', async () => {
    const container = await openRetried()
    const open = [...container.querySelectorAll('button')]
      .find(button => button.textContent?.includes('research')) as HTMLButtonElement
    await act(async () => { open.click(); await Promise.resolve() })
    expect(container.textContent).toContain(en['task.restoredHint'])

    const back = [...container.querySelectorAll('button')]
      .find(button => button.textContent === en['task.backToRun']) as HTMLButtonElement
    await act(async () => { back.click(); await Promise.resolve() })
    const draft = [...container.querySelectorAll('button')]
      .find(button => button.textContent?.includes('draft')) as HTMLButtonElement
    await act(async () => { draft.click(); await Promise.resolve() })
    const text = container.textContent ?? ''
    expect(text).toContain(en['failure.kind.LOOP'])
    expect(text).toContain(en['task.failureTerminal'])
    expect(text).toContain('gave up after 3 attempts')
  })

  it('does not invent an attempt count for a row written before attempts', async () => {
    catalog.fetchRuns.mockResolvedValue([run])
    catalog.fetchRunDetail.mockResolvedValue({ run })
    const container = await mount(
      <RunsView t={t} locale="en" openSession={() => undefined} openTemplate={() => undefined} initialRunId={run.runId} />,
    )
    await act(async () => { await Promise.resolve() })
    expect(container.textContent).not.toContain('attempt ')
    expect(container.textContent).not.toContain(` ${en['task.attempts']}`)
  })
})

describe('retry policy in the config view', () => {
  const retried: TemplateSummaryView = {
    id: 'tpl-retry',
    name: 'retried',
    currentVersion: 1,
    versions: [{
      version: 1,
      defaults: { retry: { maxAttempts: 3, backoffMs: 1_000 } },
      tasks: [
        { id: 'shared', do: 'inherit the policy', dependsOn: [] },
        { id: 'once', do: 'never retry', dependsOn: [], retry: { maxAttempts: 1 } },
      ],
    }],
  }

  it('shows the inherited policy and the node that overrides it', async () => {
    catalog.fetchTemplates.mockResolvedValue([retried])
    catalog.fetchTemplateDetail.mockResolvedValue({
      template: retried,
      runs: [],
      defaults: { defaultProvider: 'spawn', maxTaskAttempts: 5, maxRetryBackoffMs: 30_000 },
    })
    const container = await mount(
      <TemplatesView t={t} locale="en" openRun={() => undefined} openSession={() => undefined} />,
    )
    await act(async () => {
      (container.querySelector('.dsh-pipeline-cardBody') as HTMLButtonElement).click()
      await Promise.resolve()
    })
    const config = [...container.querySelectorAll('.dsh-pipeline-tab')]
      .find(tab => tab.textContent === en['config.tab']) as HTMLButtonElement
    await act(async () => { config.click(); await Promise.resolve() })
    const text = container.textContent ?? ''
    expect(text).toContain(en['config.retryTitle'])
    expect(text).toContain('3 attempts')
    expect(text).toContain(en['config.layer.template'])
    expect(text).toContain('1 attempts')
    expect(text).toContain(en['config.layer.task'])
  })

  it('names the host ceiling so a shortened policy is not a mystery', async () => {
    catalog.fetchTemplates.mockResolvedValue([retried])
    catalog.fetchTemplateDetail.mockResolvedValue({
      template: retried,
      runs: [],
      defaults: { defaultProvider: 'spawn', maxTaskAttempts: 2, maxRetryBackoffMs: 10_000 },
    })
    const container = await mount(
      <TemplatesView t={t} locale="en" openRun={() => undefined} openSession={() => undefined} />,
    )
    await act(async () => {
      (container.querySelector('.dsh-pipeline-cardBody') as HTMLButtonElement).click()
      await Promise.resolve()
    })
    const config = [...container.querySelectorAll('.dsh-pipeline-tab')]
      .find(tab => tab.textContent === en['config.tab']) as HTMLButtonElement
    await act(async () => { config.click(); await Promise.resolve() })
    const text = container.textContent ?? ''
    expect(text).toContain('at most 2 attempts')
    expect(text).toContain('10000ms')
  })

  it('renders no unfilled placeholder in the retry section', async () => {
    catalog.fetchTemplates.mockResolvedValue([retried])
    catalog.fetchTemplateDetail.mockResolvedValue({
      template: retried,
      runs: [],
      defaults: { defaultProvider: 'spawn', maxTaskAttempts: 5, maxRetryBackoffMs: 30_000 },
    })
    const container = await mount(
      <TemplatesView t={t} locale="en" openRun={() => undefined} openSession={() => undefined} />,
    )
    await act(async () => {
      (container.querySelector('.dsh-pipeline-cardBody') as HTMLButtonElement).click()
      await Promise.resolve()
    })
    const config = [...container.querySelectorAll('.dsh-pipeline-tab')]
      .find(tab => tab.textContent === en['config.tab']) as HTMLButtonElement
    await act(async () => { config.click(); await Promise.resolve() })
    expect(container.textContent).not.toMatch(/\{\w+\}/u)
  })
})

describe('the retry policy a run actually applied', () => {
  const withRetry: IndexedRunView = {
    ...run,
    status: 'failed',
    tasks: [
      { id: 'research', status: 'done', title: 'Research cooling', dependsOn: [], output: 'notes', attempts: 1 },
      {
        id: 'draft',
        status: 'failed',
        title: 'Draft 800 words',
        dependsOn: ['research'],
        attempts: 3,
        failure: {
          kind: 'LOOP',
          severity: 'HIGH',
          retryable: false,
          message: 'gave up after 3 attempts',
          attempt: 3,
          observedAt: Date.now(),
        },
      },
    ],
    retry: { draft: { maxAttempts: 3, backoffMs: 1_000, maxBackoffMs: 30_000 } },
  }

  const open = async (): Promise<HTMLElement> => {
    catalog.fetchRuns.mockResolvedValue([withRetry])
    catalog.fetchRunDetail.mockResolvedValue({ run: withRetry })
    catalog.fetchTemplateDetail.mockResolvedValue({
      template: templates[0],
      runs: [withRetry],
      defaults: { defaultProvider: 'spawn', maxTaskAttempts: 5, maxRetryBackoffMs: 30_000 },
    })
    const container = await mount(
      <RunsView t={t} locale="en" openSession={() => undefined} openTemplate={() => undefined} initialRunId={withRetry.runId} />,
    )
    await act(async () => { await Promise.resolve() })
    return container
  }

  it('shows the budget the run recorded, not the template\u2019s current one', async () => {
    const container = await open()
    const text = container.textContent ?? ''
    expect(text).toContain(en['runs.colRetry'])
    expect(text).toContain('×3')
    expect(text).toContain('wait 1000ms')
  })

  it('names the budget in the attempt count when the run recorded one', async () => {
    const container = await open()
    // "attempt 3 of 3" — the max comes from the recorded policy.
    expect(container.textContent).toContain('attempt 3 of 3')
  })

  it('shows a dash rather than inventing a policy for a task that had none', async () => {
    const container = await open()
    const rows = [...container.querySelectorAll('tbody tr')]
    const research = rows.find(row => row.textContent?.includes('research'))
    // The policy names only `draft`, so `research` must read as unrecorded.
    expect(research?.textContent).not.toContain('×')
  })

  it('renders no unfilled placeholder in the retry column', async () => {
    const container = await open()
    expect(container.textContent).not.toMatch(/\{\w+\}/u)
  })
})

describe('the owner on a template', () => {
  /** A one-version template whose second node declares an owner. */
  const owned: TemplateSummaryView[] = [{
    id: 'tpl-own',
    name: 'owned-pipeline',
    currentVersion: 1,
    versions: [{
      version: 1,
      tasks: [
        { id: 'design', do: 'Write the design', dependsOn: [], owner: '张三 / 架构组' },
        { id: 'build', do: 'Build it', dependsOn: ['design'] },
      ],
    }],
  }]

  it('draws the accountable person on the node, and nothing for an unowned one', async () => {
    // The graph lives on the detail view, which is where a template is read.
    catalog.fetchTemplates.mockResolvedValue(owned)
    catalog.fetchTemplateDetail.mockResolvedValue({
      template: owned[0],
      runs: [],
      defaults: { defaultProvider: 'spawn', maxTaskAttempts: 5, maxRetryBackoffMs: 30_000 },
    })
    const container = await mount(
      <TemplatesView t={t} locale="en" openRun={() => undefined} openSession={() => undefined} />,
    )
    await act(async () => {
      (container.querySelector('.dsh-pipeline-cardBody') as HTMLButtonElement).click()
      await Promise.resolve()
    })
    const labels = [...container.querySelectorAll('.dsh-pipeline-dagOwner')].map(node => node.textContent ?? '')
    // One node declares an owner; the other must not draw an empty label, which
    // would read as "the owner line failed to load" rather than "nobody is named".
    expect(labels).toHaveLength(1)
    expect(labels[0]).toContain('张三 / 架构组')
  })

  it('carries the owner into the copyable configuration document', () => {
    // The document is what `pipeline_template` accepts, so an author can copy a
    // template, change one node, and keep every owner. Asserted on the builder
    // rather than through a click: the button lookup could silently miss.
    const template = owned[0] as TemplateSummaryView
    const document = configDocument(template, template.versions[0]) as { tasks: { owner?: string }[] }
    expect(document.tasks[0]?.owner).toBe('张三 / 架构组')
    expect(document.tasks[1]?.owner).toBeUndefined()
  })
})

describe('the owner column in the template task table', () => {
  const owned: TemplateSummaryView = {
    id: 'tpl-tbl',
    name: 'owned-table',
    currentVersion: 1,
    versions: [{
      version: 1,
      tasks: [
        { id: 'design', do: 'Write the design', dependsOn: [], owner: '张三' },
        { id: 'build', do: 'Build it', dependsOn: ['design'] },
      ],
    }],
  }

  it('names each owner and states the absence rather than leaving a blank cell', async () => {
    catalog.fetchTemplates.mockResolvedValue([owned])
    catalog.fetchTemplateDetail.mockResolvedValue({
      template: owned,
      runs: [],
      defaults: { defaultProvider: 'spawn', maxTaskAttempts: 5, maxRetryBackoffMs: 30_000 },
    })
    const container = await mount(
      <TemplatesView t={t} locale="en" openRun={() => undefined} openSession={() => undefined} />,
    )
    await act(async () => {
      (container.querySelector('.dsh-pipeline-cardBody') as HTMLButtonElement).click()
      await Promise.resolve()
    })
    const text = container.textContent ?? ''
    expect(text).toContain('张三')
    // An unowned node says so: a blank cell reads as a failed load.
    expect(text).toContain(en['task.ownerUnset'])
  })
})

describe('spliced graphs', () => {
  const check: TemplateSummaryView = {
    id: 'fact-check',
    name: 'fact-check',
    currentVersion: 1,
    versions: [{
      version: 1,
      tasks: [
        { id: 'extract', do: 'Extract claims', dependsOn: [] },
        { id: 'verify', do: 'Verify claims', dependsOn: ['extract'] },
      ],
    }],
  }
  const referenced: TemplateSummaryView = {
    id: 'tpl-2',
    name: 'article',
    currentVersion: 1,
    versions: [{
      version: 1,
      tasks: [
        { id: 'draft', do: 'Write the draft', dependsOn: [] },
        { id: 'check', subPipeline: { templateId: 'fact-check', version: 1 }, dependsOn: ['draft'] },
        { id: 'publish', do: 'Publish', dependsOn: ['check'] },
      ],
    }],
  }
  const splicedRun: IndexedRunView = {
    runId: 'run-2',
    sessionId: 'session-1',
    templateId: 'tpl-2',
    templateName: 'article',
    templateVersion: 1,
    status: 'succeeded',
    startedAt: Date.now() - 3_000,
    endedAt: Date.now(),
    instances: [{ path: 'check', templateId: 'fact-check', templateName: 'fact-check', templateVersion: 1 }],
    tasks: [
      { id: 'draft', status: 'done', title: 'Write the draft', dependsOn: [], output: 'ok' },
      { id: 'check.extract', status: 'done', title: 'Extract claims', dependsOn: ['draft'], instance: 'check', output: 'ok' },
      { id: 'check.verify', status: 'done', title: 'Verify claims', dependsOn: ['check.extract'], instance: 'check', output: 'ok' },
      { id: 'publish', status: 'done', title: 'Publish', dependsOn: ['check.verify'], output: 'ok' },
    ],
  }

  it('shows a reference in the template task table and graph', async () => {
    catalog.fetchTemplates.mockResolvedValue([referenced])
    catalog.fetchTemplateDetail.mockResolvedValue({
      template: referenced,
      runs: [],
      defaults: { defaultProvider: 'spawn', maxTaskAttempts: 5, maxRetryBackoffMs: 30_000 },
    })
    const container = await mount(
      <TemplatesView t={t} locale="en" openRun={() => undefined} openSession={() => undefined} />,
    )
    await act(async () => {
      (container.querySelector('.dsh-pipeline-cardBody') as HTMLButtonElement).click()
      await Promise.resolve()
    })
    const text = container.textContent ?? ''
    expect(text).toContain('fact-check')
    expect(text).toContain(en['task.subPipelineVersion'].replace('{version}', '1'))
    // The reference is a node of the authored graph, but its subtasks are not.
    expect(container.querySelectorAll('.dsh-pipeline-dagNode')).toHaveLength(3)
  })

  it('draws the spliced instance as a frame and opens a spliced task with its own instruction', async () => {
    catalog.fetchRuns.mockResolvedValue([splicedRun])
    catalog.fetchRunDetail.mockResolvedValue({ run: splicedRun })
    catalog.fetchTemplateDetail.mockImplementation((id: string) => Promise.resolve({
      template: id === 'fact-check' ? check : referenced,
      runs: [],
      defaults: { defaultProvider: 'spawn', maxTaskAttempts: 5, maxRetryBackoffMs: 30_000 },
    }))
    const container = await mount(
      <RunsView t={t} locale="en" openSession={() => undefined} openTemplate={() => undefined} initialRunId="run-2" />,
    )
    // Let the run fetch and the per-instance template fetches settle.
    for (let tick = 0; tick < 4; tick += 1) await act(async () => { await Promise.resolve() })
    const text = container.textContent ?? ''
    expect(text).toContain(en['runs.instances'])
    expect(container.querySelectorAll('.dsh-pipeline-dagGroup')).toHaveLength(1)
    expect(text).toContain('check → fact-check')

    const nodes = [...container.querySelectorAll('.dsh-pipeline-dagNode')] as SVGGElement[]
    const spliced = nodes.find(node => node.textContent?.includes('check.extract'))
    expect(spliced).toBeDefined()
    await act(async () => {
      spliced?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await Promise.resolve()
    })
    const detail = container.textContent ?? ''
    expect(detail).toContain('Extract claims')
    expect(detail).toContain(en['task.subPipeline'])
  })
})
