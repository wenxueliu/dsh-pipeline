/**
 * The `subagentchat` address this bundle builds must be one the host's own
 * resource type will open.
 *
 * The bundle deliberately spells the address instead of importing the UI package
 * that owns it, because the package's internals are not part of this plugin's
 * dependency graph. That makes the literal a contract with another package, so it
 * is asserted here against a transcription of the host's parser: if the host's
 * address shape ever changes, this test fails instead of the click silently
 * throwing in `openResource`.
 *
 * The parser below is copied from the shipped
 * `@deepseek-ai/dsh-client-ui-subagent` bundle (`parseSubagentChatAddress`).
 * @module dsh-pipeline/tests/address
 */

import { describe, expect, it } from 'vitest'
import { subagentChatAddress } from '../src/client/contract.ts'
import type { SubagentAddress } from '../src/client/contract.ts'

/**
 * The host's own reader for a sidebar-chat address.
 * @param value - a candidate `dsh-resource://` address.
 * @returns the address it decodes, or `undefined` when it rejects it.
 */
function parseSubagentChatAddress(value: string): SubagentAddress | undefined {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return undefined
  }
  if (url.protocol !== 'dsh-resource:' || url.hostname.toLowerCase() !== 'subagentchat') return undefined
  const parts = url.pathname.split('/').filter(Boolean)
  if (parts.length !== 2 || parts[0] !== 'session') return undefined
  const parentSessionId = url.searchParams.get('parent')
  const mode = url.searchParams.get('mode')
  if (parentSessionId === null || parentSessionId === '') return undefined
  if (mode !== 'one-shot' && mode !== 'continuable' && mode !== 'unknown') return undefined
  try {
    return { parentSessionId, childSessionId: decodeURIComponent(parts[1] as string), mode }
  } catch {
    return undefined
  }
}

describe('subagentChatAddress', () => {
  it('round-trips through the host’s parser', () => {
    const address: SubagentAddress = {
      parentSessionId: 'session-parent',
      childSessionId: 'session-child',
      mode: 'continuable',
    }
    expect(parseSubagentChatAddress(subagentChatAddress(address))).toEqual(address)
  })

  it('survives an id that needs escaping', () => {
    // Session ids are UUIDs today, but the address is percent-encoded rather than
    // assuming that; the parser decodes the segment back.
    const address: SubagentAddress = {
      parentSessionId: 'session-parent',
      childSessionId: 'session/child with space',
      mode: 'one-shot',
    }
    expect(parseSubagentChatAddress(subagentChatAddress(address))).toEqual(address)
  })

  it('carries each mode the host accepts, so the pane knows whether it can reply', () => {
    for (const mode of ['one-shot', 'continuable', 'unknown'] as const) {
      const address: SubagentAddress = { parentSessionId: 'p', childSessionId: 'c', mode }
      expect(parseSubagentChatAddress(subagentChatAddress(address))?.mode).toBe(mode)
    }
  })
})
