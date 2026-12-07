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

/** Lifecycle mode of a subagent child, as the host records it. */
export type SubagentMode = 'one-shot' | 'continuable' | 'unknown'

/**
 * A durable address of one direct child Session.
 *
 * Every child created by a delegation carries `origin: 'subagent'`, which the
 * workspace sidebar filters out; this address is what lets the client open its
 * conversation anyway — it names the parent the child hangs off, so the pane can
 * show where it sits and route a follow-up message.
 */
export interface SubagentAddress {
  parentSessionId: string
  childSessionId: string
  mode: SubagentMode
}

/**
 * What the navigation API accepts: a bare Session id, or a child's address.
 * A bare id is resolved against the client's own catalog, which yields the
 * address (and with it the mode) whenever the child is known.
 */
export type SessionTarget = string | SubagentAddress

/**
 * The host's right-sidebar chat address for one child Session.
 *
 * This is `@deepseek-ai/dsh-client-ui-subagent`'s own public addressing scheme:
 * it registers the `subagentchat` resource type with this pattern, and the pane
 * it opens renders the ordinary conversation view with a composer. Keeping the
 * literal here rather than importing the package keeps this bundle free of a
 * dependency on another UI package's internals; the shape is asserted by hand in
 * `tests/address.spec.ts` against the host's parser.
 * @param address - the child and its parent.
 * @returns a `dsh-resource://` address the right sidebar can open.
 */
export function subagentChatAddress(address: SubagentAddress): string {
  const query = new URLSearchParams({ parent: address.parentSessionId, mode: address.mode })
  return `dsh-resource://subagentchat/session/${encodeURIComponent(address.childSessionId)}?${query.toString()}`
}

/** Props every Session-scoped slot receives from the slot runtime. */
export interface SessionProps {
  /** Host-computed projection values addressed by key. */
  useProjection: (key: 'pipeline') => unknown
}

/** Props of the right-sidebar panel body. */
export type PipelinePanelProps = SessionProps & {
  t: Translate
  /** The Session whose sidebar this panel is drawn in; the fallback parent of a task child. */
  sessionId: string
  /**
   * Open one task's full conversation in a second pane of this Session's right
   * sidebar, so the graph and that node's conversation are on screen together.
   * The pane is the host's own `subagentchat` resource: a child Session carries
   * `origin: 'subagent'`, which the workspace sidebar hides, so this address is
   * the only way to show one without leaving the run behind.
   */
  openAside: (childSessionId: string, parentSessionId: string) => void
}

/** Props of the Session-header entry. */
export type PipelineButtonProps = SessionProps & { t: Translate; openPanel: () => void }

/** Props of the global Pipelines page: root-scoped, so no Session binding. */
export interface WorkflowsPageProps {
  t: Translate
  /**
   * Show one Session in the main column. A task's child Session is addressed by
   * id alone: the client resolves its parent and lifecycle mode from its own
   * catalog, and a bare id falls back to a read-only subagent address.
   */
  openSession: (target: SessionTarget) => void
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
  sidebarRight: {
    openTab: (kind: string) => void
    /** Open a `dsh-resource://` address in the on-screen Session's right sidebar. */
    openResource: (address: string, options?: { kind?: string; preferNewPane?: boolean }) => void
  }
  /**
   * Optional service lookup: none of these is required, so the bundle still loads
   * in a profile without them; each is resolved when the action actually runs.
   */
  get: (name: string) =>
    | {
      openSession?: (target: SessionTarget) => void
      selectPanel?: (id: string) => void
      /** Resolve one child Session's durable address (parent and mode). */
      subagentAddress?: (sessionId: string) => SubagentAddress | undefined
    }
    | undefined
}
