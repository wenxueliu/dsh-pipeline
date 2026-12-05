/**
 * The browser services and slot props this bundle uses, declared locally because
 * the package is built outside the harness workspace and does not compile against
 * the client packages' type graph. Names match the shipped slot contracts; a
 * mismatch is caught only by loading the bundle in `dsh web`.
 * @module dsh-pipeline/client/contract
 */

import type { PipelineKey } from './locales.ts'

/** Translator bound to this bundle's namespace. */
export type Translate = (key: PipelineKey) => string

/** Props every Session-scoped slot receives from the slot runtime. */
export interface SessionProps {
  /** Host-computed projection values addressed by key. */
  useProjection: (key: 'pipeline') => unknown
}

/** Props of the right-sidebar panel body. */
export type PipelinePanelProps = SessionProps & { t: Translate }

/** Props of the Session-header entry. */
export type PipelineButtonProps = SessionProps & { t: Translate; openPanel: () => void }

/** Props of the global Pipelines page: root-scoped, so no Session binding. */
export interface WorkflowsPageProps {
  t: Translate
  /** Ask the client's workspace navigation to show one Session. */
  openSession: (sessionId: string) => void
}

/**
 * Props of the pending-confirmation preview body.
 *
 * The tab is Session-scoped, so the body knows which Session's staged draft to
 * draw without the opener passing it.
 */
export interface PreviewPanelProps {
  t: Translate
  sessionId: string
}

/**
 * Props injected into the plan-review action row.
 *
 * The review names the plan under review; `openPreview` opens the graph of the
 * staged draft beside the conversation.
 */
export interface PlanReviewActionInjected {
  openPreview: () => void
}

/** The subset of the browser plugin context this bundle registers through. */
export interface ClientContext {
  effect: (body: () => () => void, label: string) => void
  locale: {
    register: (namespace: string, dictionaries: Record<string, Record<string, string>>) => () => void
    bind: (namespace: string) => Translate
  }
  slots: {
    inject: (name: string, register: () => () => void) => () => void
    register: (definition: Record<string, unknown>, component: unknown) => () => void
  }
  sidebarRightTabs: { register: (definition: unknown) => () => void }
  sidebarRight: { openTab: (kind: string) => void }
  /**
   * Optional service lookup. Neither `uiWorkspace` nor `layout` is required, so
   * the bundle still loads in a profile without them; each is resolved when the
   * navigation or panel switch actually runs.
   */
  get: (name: string) =>
    | { openSession?: (target: { sessionId: string }) => void; selectPanel?: (id: string) => void }
    | undefined
}
