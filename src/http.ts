/**
 * HTTP surface for the browser half of the Pipelines page: one read-only
 * catalog under `/api/dsh-pipeline`.
 *
 * Everything here is read-only. Creating a template and starting, polling, or
 * aborting a run stay on the agent tools, which carry the calling Agent the run
 * belongs to — so no browser surface can start work in someone else's Session.
 *
 * The whole plugin owns **one** path prefix. A single `webServer` prefix route
 * dispatches every shape below it, which keeps the plugin's claim on the shared
 * `/api` tree to one entry: a second prefix or a set of overlapping prefixes
 * would fight the Connection transport's own `/api` handler over dispatch order.
 * @module dsh-pipeline/http
 */

import type { Context } from '@deepseek-ai/cordis'
// Registers the `ctx.webServer` Context member; imported for its declaration merge only.
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { PipelineService } from './index.ts'
import type { StagedPreview } from './preview.ts'
import { DEFAULT_RUN_PAGE } from './run-index.ts'
import type { RunIndexRecord } from './run-index.ts'
import type { TemplateView } from './types.ts'

/** Every route owned by this plugin lives below this prefix. */
export const API_PREFIX = '/api/dsh-pipeline'
/** Run catalog: every indexed run, newest first; `/{id}` for one run. */
export const RUNS_ROUTE = `${API_PREFIX}/runs`
/** Template catalog: every template version; `/{id}` for one template. */
export const TEMPLATES_ROUTE = `${API_PREFIX}/templates`
/** The draft one Session's blocking confirmation is showing; `/{sessionId}`. */
export const PREVIEW_ROUTE = `${API_PREFIX}/preview`

/** One listed run, as the browser consumes it. */
export interface RunsPayload {
  runs: RunIndexRecord[]
}

/** One listed template. */
export interface TemplatesPayload {
  templates: TemplateView[]
}

/** Everything one template detail view needs. */
export interface TemplateDetailPayload {
  template: TemplateView
  /** Runs of this template, newest first. */
  runs: RunIndexRecord[]
  /** The plugin's own defaults, so the page can resolve a task with no override. */
  defaults: {
    defaultProvider: string
    /** The host's ceiling on a template's retry policy. */
    maxTaskAttempts: number
    /** The host's cap on a single backoff, in milliseconds. */
    maxRetryBackoffMs: number
  }
}

/** Everything one run detail view needs. */
export interface RunDetailPayload {
  run: RunIndexRecord
}

/** The draft under review by one Session's blocking confirmation. */
export interface PreviewPayload {
  preview: StagedPreview | null
}

/** Headers every catalog answer carries: never cache a live catalog. */
const NO_STORE: Readonly<Record<string, string>> = Object.freeze({
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
})

/**
 * @param body - JSON-serializable payload.
 * @param status - HTTP status.
 * @returns a JSON response with the catalog caching policy.
 */
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: NO_STORE })
}

/**
 * Decode one path segment.
 * @param raw - the still-encoded segment.
 * @returns the decoded segment; a malformed escape yields the raw text.
 */
function decodeSegment(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

/**
 * Read the numeric `limit` query parameter.
 * @param url - the request URL.
 * @param fallback - value used when `limit` is absent or not a number.
 * @returns an integer; the caller clamps it.
 */
function limitOf(url: URL, fallback: number): number {
  const raw = url.searchParams.get('limit')
  const parsed = raw === null ? Number.NaN : Number(raw)
  return Number.isFinite(parsed) ? Math.trunc(parsed) : fallback
}

/**
 * Split the path below the plugin prefix into decoded segments.
 * @param pathname - request pathname.
 * @returns the segments, ignoring a trailing slash; empty for the bare prefix.
 */
function segmentsBelow(pathname: string): string[] {
  const rest = pathname.slice(API_PREFIX.length).replace(/^\/+|\/+$/gu, '')
  return rest === '' ? [] : rest.split('/').map(decodeSegment)
}

/**
 * Answer one catalog request. Exported for the route test, which drives it
 * directly instead of standing up a Web carrier.
 * @param pipelines - the service holding templates and the run catalog.
 * @param request - the incoming request.
 * @returns the JSON answer, or a 404/405 when the path or method is not one of ours.
 */
export async function handleCatalogRequest(pipelines: PipelineService, request: Request): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return json({ error: 'method not allowed' }, 405)
  }
  const url = new URL(request.url)
  const [collection, id, ...extra] = segmentsBelow(url.pathname)
  // A nested path is not a record address; refuse it rather than guessing.
  if (extra.length > 0) return json({ error: 'not found' }, 404)

  if (collection === 'runs') {
    if (id === undefined) {
      return json({ runs: pipelines.listIndexedRuns(limitOf(url, DEFAULT_RUN_PAGE)) } satisfies RunsPayload)
    }
    const run = pipelines.getIndexedRun(id)
    if (run === undefined) return json({ error: `unknown pipeline run "${id}"` }, 404)
    // The row already names its template and version, which is all the detail
    // view shows; shipping the whole template here would be dead weight.
    return json({ run } satisfies RunDetailPayload)
  }

  if (collection === 'templates') {
    if (id === undefined) {
      // The page's search box and "show archived" toggle are local filters over
      // one read, but the query reaches the Host too: a catalog can outgrow what
      // a client should pull, and the filter is cheap on the side that owns it.
      const query = url.searchParams.get('q')
      const includeArchived = url.searchParams.get('archived')
      return json({
        templates: pipelines.listTemplates({
          ...query === null || query.trim() === '' ? {} : { query },
          ...includeArchived === null ? {} : { includeArchived: includeArchived === 'true' || includeArchived === '1' },
        }),
      } satisfies TemplatesPayload)
    }
    const template = pipelines.findTemplate(id)
    if (template === undefined) return json({ error: `unknown pipeline template "${id}"` }, 404)
    return json({
      template,
      runs: pipelines.listIndexedRuns(DEFAULT_RUN_PAGE).filter(run => run.templateId === id),
      // The effective-config view needs the bottom layer of the cascade, and the
      // retry ceiling, which is the operator's rather than the template's.
      defaults: {
        defaultProvider: pipelines.runtimeDefaults().defaultProvider,
        maxTaskAttempts: pipelines.runtimeDefaults().maxTaskAttempts,
        maxRetryBackoffMs: pipelines.runtimeDefaults().maxRetryBackoffMs,
      },
    } satisfies TemplateDetailPayload)
  }

  if (collection === 'preview') {
    if (id === undefined) return json({ error: 'not found' }, 404)
    // Nothing under review is a normal answer, not a 404: the panel polls this
    // while a confirmation is pending and must be able to see it end.
    return json({ preview: pipelines.getStagedPreview(id) ?? null } satisfies PreviewPayload)
  }

  return json({ error: 'not found' }, 404)
}

/**
 * Register the read-only catalog route for the lifetime of the calling fiber.
 * The route is optional: a profile without the Web carrier keeps the agent tools
 * and the Session-scoped panel.
 * @param ctx - plugin context.
 * @param pipelines - the service holding templates and the run catalog.
 */
export function registerRoutes(ctx: Context, pipelines: PipelineService): void {
  ctx.inject(['webServer'], (scope) => {
    scope.effect(() => scope.webServer.register({
      kind: 'prefix',
      path: API_PREFIX,
      resource: (request: Request) => handleCatalogRequest(pipelines, request),
    }), `dsh-pipeline: ${API_PREFIX}`)
  })
}
