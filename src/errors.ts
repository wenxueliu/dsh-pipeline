/**
 * Typed pipeline failures. Codes are stable so tools and callers route on `code`, never on messages.
 * @module dsh-pipeline/errors
 */

import { HarnessError } from '@deepseek-ai/dsh-llm'

/** Machine-routable failure kinds. */
export type PipelineErrorCode =
  | 'PIPELINE_TEMPLATE_INVALID'
  | 'PIPELINE_TEMPLATE_NOT_FOUND'
  | 'PIPELINE_RUN_NOT_FOUND'
  | 'PIPELINE_PROVIDER_UNAVAILABLE'
  | 'PIPELINE_CAPABILITY_UNAVAILABLE'
  | 'PIPELINE_TEMPLATE_ARCHIVED'
  | 'PIPELINE_CONFIRMATION_UNAVAILABLE'
  | 'PIPELINE_CONFIRMATION_DECLINED'
  | 'PIPELINE_RUN_CONFLICT'
  | 'PIPELINE_RUN_NOT_RESUMABLE'
  | 'PIPELINE_GATE_NOT_OPEN'
  | 'PIPELINE_GATE_TARGET_INVALID'
  | 'PIPELINE_GATE_UNSETTLED'
  | 'PIPELINE_SUBPIPELINE_INVALID'

/** Typed error for pipeline failures. */
export class PipelineError extends HarnessError {
  override readonly code: PipelineErrorCode
  /**
   * Every violation behind this failure, in walk order, path-qualified.
   *
   * The message joins them, but the list is what a caller relays verbatim: a
   * conversational authoring loop shows all of them at once so one revision can
   * fix them all, and a joined string would force it to split prose.
   */
  readonly violations: readonly string[]

  /**
   * @param message - actionable description naming the offending template, run, or provider.
   * @param code - stable failure kind.
   * @param options - optional cause and the violations behind the failure.
   */
  constructor(message: string, code: PipelineErrorCode, options?: ErrorOptions & { violations?: readonly string[] }) {
    super(message, code, options)
    this.name = 'PipelineError'
    this.code = code
    this.violations = options?.violations ?? [message]
  }
}
