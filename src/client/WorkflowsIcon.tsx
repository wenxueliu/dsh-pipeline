/**
 * Sidebar glyph for the host-wide Pipelines page.
 * @module dsh-pipeline/client/WorkflowsIcon
 */

import type { ReactNode } from 'react'

/**
 * A small DAG: two roots feeding one join, matching the host's 18px panel glyphs.
 * @param props - the slot supplies the requested icon size.
 * @returns the icon element.
 */
export function WorkflowsIcon({ size = 18 }: { size?: number }): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 18 18" fill="none" aria-hidden>
      {/* One root, two dependents: the shape of a fan-out graph. */}
      <rect x="1.5" y="7" width="4.5" height="4" rx="1.2" stroke="currentColor" strokeWidth="1.4" />
      <rect x="12" y="1.5" width="4.5" height="4" rx="1.2" stroke="currentColor" strokeWidth="1.4" />
      <rect x="12" y="12.5" width="4.5" height="4" rx="1.2" stroke="currentColor" strokeWidth="1.4" />
      <path d="M6 9H8.6C9.4 9 10 8.4 10 7.6V3.5H12" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      <path d="M6 9H8.6C9.4 9 10 9.6 10 10.4V14.5H12" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  )
}
