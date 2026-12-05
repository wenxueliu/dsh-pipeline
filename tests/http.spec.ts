import { describe, expect, it } from 'vitest'
import { API_PREFIX, handleCatalogRequest, registerRoutes, RUNS_ROUTE, TEMPLATES_ROUTE } from '../src/http.ts'
import type { PipelineService } from '../src/index.ts'
import type { RunIndexRecord } from '../src/run-index.ts'
import type { TemplateView } from '../src/types.ts'

type PrefixRoute = { kind: string; path: string; resource: (request: Request) => Promise<Response> }

const template: TemplateView = {
  id: 'tpl-1',
  name: 'tech-article',
  description: 'research, draft, review',
  currentVersion: 2,
  versions: [
    { version: 1, tasks: [{ id: 'research', do: 'Research' }] },
    { version: 2, tasks: [{ id: 'research', do: 'Research' }, { id: 'draft', do: 'Draft', depends_on: ['research'] }] },
  ],
}

const run: RunIndexRecord = {
  runId: 'run-1',
  sessionId: 'session-1',
  templateId: 'tpl-1',
  templateName: 'tech-article',
  templateVersion: 2,
  status: 'succeeded',
  startedAt: 1_796_000_000_000,
  endedAt: 1_796_000_010_000,
  tasks: [
    { id: 'research', status: 'done', depends_on: [], output: 'notes' },
    { id: 'draft', status: 'done', depends_on: ['research'], output: 'draft' },
  ],
}

/**
 * Build a service double and register the route against a recording Web carrier.
 * @returns the recorded routes and the service double.
 */
function harness(overrides: Partial<PipelineService> = {}) {
  const routes: PrefixRoute[] = []
  const service = {
    listIndexedRuns: (limit: number) => (limit >= 1 ? [run] : []),
    listTemplates: () => [template],
    getIndexedRun: (id: string) => (id === run.runId ? run : undefined),
    findTemplate: (id: string) => (id === template.id ? template : undefined),
    runtimeDefaults: () => ({ defaultProvider: 'spawn', maxConcurrentTasks: 4, taskTimeoutMs: 1_000 }),
    ...overrides,
  } as unknown as PipelineService
  const ctx = {
    inject: (names: string[], apply: (scope: unknown) => void) => {
      if (!names.includes('webServer')) return
      apply({
        effect: (body: () => () => void) => body(),
        webServer: {
          register: (route: PrefixRoute) => { routes.push(route); return () => undefined },
        },
      })
    },
  } as unknown as never
  registerRoutes(ctx, service)
  return { routes, service }
}

const get = (path: string, method = 'GET'): Request => new Request(`http://localhost${path}`, { method })

describe('registerRoutes', () => {
  it('claims exactly one prefix, so the shared /api tree keeps one owner', () => {
    const { routes } = harness()
    expect(routes).toHaveLength(1)
    expect(routes[0]?.kind).toBe('prefix')
    expect(routes[0]?.path).toBe(API_PREFIX)
  })

  it('registers nothing when the Web carrier is absent', () => {
    const ctx = { inject: () => undefined } as unknown as never
    expect(() => { registerRoutes(ctx, harness({}).service) }).not.toThrow()
  })
})

describe('handleCatalogRequest', () => {
  const { service } = harness()

  it('serves the run catalog', async () => {
    const response = await handleCatalogRequest(service, get(RUNS_ROUTE))
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toEqual({ runs: [run] })
  })

  it('honours a limit', async () => {
    const { service: limited } = harness({ listIndexedRuns: ((limit: number) => limit === 7 ? [run] : []) as never })
    expect(await handleCatalogRequest(limited, get(`${RUNS_ROUTE}?limit=7`)).then(response => response.json()))
      .toEqual({ runs: [run] })
  })

  it('serves the template catalog', async () => {
    expect(await handleCatalogRequest(service, get(TEMPLATES_ROUTE)).then(response => response.json()))
      .toEqual({ templates: [template] })
  })

  it('serves one run', async () => {
    expect(await handleCatalogRequest(service, get(`${RUNS_ROUTE}/${run.runId}`)).then(response => response.json()))
      .toEqual({ run })
  })

  it('answers 404 for an unknown run', async () => {
    expect((await handleCatalogRequest(service, get(`${RUNS_ROUTE}/run-missing`))).status).toBe(404)
  })

  it('serves one template with its runs', async () => {
    expect(await handleCatalogRequest(service, get(`${TEMPLATES_ROUTE}/${template.id}`)).then(response => response.json()))
      .toEqual({ template, runs: [run], defaults: { defaultProvider: 'spawn' } })
  })

  it('filters a template detail to that template’s runs', async () => {
    const other = { ...run, runId: 'run-2', templateId: 'tpl-other' }
    const { service: two } = harness({ listIndexedRuns: (() => [run, other]) as never })
    const body = await handleCatalogRequest(two, get(`${TEMPLATES_ROUTE}/${template.id}`)).then(response => response.json()) as { runs: RunIndexRecord[] }
    expect(body.runs.map(item => item.runId)).toEqual(['run-1'])
  })

  it('tolerates a trailing slash on both the collection and a record', async () => {
    expect((await handleCatalogRequest(service, get(`${TEMPLATES_ROUTE}/`))).status).toBe(200)
    expect((await handleCatalogRequest(service, get(`${TEMPLATES_ROUTE}/${template.id}/`))).status).toBe(200)
  })

  it('decodes a percent-encoded id', async () => {
    expect((await handleCatalogRequest(service, get(`${TEMPLATES_ROUTE}/tpl%2D1`))).status).toBe(200)
  })

  it('refuses a nested path instead of guessing', async () => {
    expect((await handleCatalogRequest(service, get(`${TEMPLATES_ROUTE}/tpl-1/versions/2`))).status).toBe(404)
  })

  it('refuses an unknown collection', async () => {
    expect((await handleCatalogRequest(service, get(`${API_PREFIX}/whatever`))).status).toBe(404)
  })

  it('answers 405 for a write method', async () => {
    expect((await handleCatalogRequest(service, get(RUNS_ROUTE, 'POST'))).status).toBe(405)
  })

  it('answers HEAD', async () => {
    expect((await handleCatalogRequest(service, get(RUNS_ROUTE, 'HEAD'))).status).toBe(200)
  })
})

describe('run detail carries the container', () => {
  it('serves the container session a multi-task run recorded', async () => {
    const withContainer = { ...run, containerSessionId: 'session-container' }
    const { service: scoped } = harness({ getIndexedRun: ((id: string) => id === run.runId ? withContainer : undefined) as never })
    const body = await handleCatalogRequest(scoped, get(`${RUNS_ROUTE}/${run.runId}`)).then(response => response.json()) as { run: { containerSessionId?: string } }
    expect(body.run.containerSessionId).toBe('session-container')
  })

  it('omits it for a single-task run', async () => {
    const body = await handleCatalogRequest(harness().service, get(`${RUNS_ROUTE}/${run.runId}`))
      .then(response => response.json()) as { run: { containerSessionId?: string } }
    expect(body.run.containerSessionId).toBeUndefined()
  })
})
