/**
 * Check semantics: what a verdict has to prove, how a group's failures become
 * one target, and when the budget has to give up. All pure, so the rules can be
 * pinned without a provider, a shell, or a scheduler.
 */
import { describe, expect, it } from 'vitest'
import {
  CHECK_QUOTE_MIN,
  CHECK_RETURN_LIMIT,
  CHECK_TEXT_LIMIT,
  aggregateResults,
  budgetDecision,
  parseVerdict,
  renderCheckPrompt,
  resolveReturnBudget,
  signatureOf,
  validateVerdict,
} from '../src/check.ts'
import type { CheckResult, VerdictContext } from '../src/check.ts'
import type { ModelCheckSpec, TaskDefinition } from '../src/types.ts'

const design = 'The capacity table is wrong: it assumes 32 concurrent runs but the host allows 8.'
const requirements = 'Concurrency: at most 8 runs may execute at once.'

const check = (overrides: Partial<ModelCheckSpec> = {}): ModelCheckSpec => ({
  kind: 'model',
  rubric: 'Judge whether the design is implementable.',
  causes: [
    { id: 'design-gap', when: 'the requirements are present but the design chose wrong', target: 'design' },
    { id: 'requirements-gap', when: 'the requirement is missing', target: 'requirements' },
    { id: 'unknown', when: 'the fault cannot be attributed', target: null },
  ],
  ...overrides,
})

const context = (overrides: Partial<VerdictContext> = {}): VerdictContext => ({
  check: check(),
  artifacts: new Map([
    ['design', design],
    ['requirements', requirements],
  ]),
  ancestry: ['design', 'requirements'],
  ...overrides,
})

const failing = (overrides: Partial<Extract<CheckResult, { pass: false }>> = {}): Extract<CheckResult, { pass: false }> => ({
  index: 0,
  kind: 'model',
  pass: false,
  cause: 'design-gap',
  target: 'design',
  reason: 'the design assumes the wrong concurrency',
  ...overrides,
})

const levels = { requirements: 0, design: 1 }

describe('parseVerdict', () => {
  it('reads one raw JSON object', () => {
    expect(parseVerdict('{"pass":true}')).toEqual({ ok: true, value: { pass: true } })
  })

  it('tolerates a single fenced block', () => {
    expect(parseVerdict('```json\n{"pass":false}\n```')).toEqual({ ok: true, value: { pass: false } })
  })

  it('refuses prose around the object', () => {
    expect(parseVerdict('Here you go: {"pass":true}')).toMatchObject({ ok: false })
  })

  it('refuses an empty answer', () => {
    expect(parseVerdict('   ')).toMatchObject({ ok: false, problem: 'the check produced no verdict' })
  })
})

describe('validateVerdict', () => {
  it('accepts a passing verdict', () => {
    expect(validateVerdict({ pass: true }, context())).toEqual({ ok: true, verdict: { pass: true } })
  })

  it('refuses a passing verdict that also names a cause', () => {
    expect(validateVerdict({ pass: true, cause: 'design-gap' }, context())).toMatchObject({ ok: false })
  })

  it('refuses unknown fields', () => {
    expect(validateVerdict({ pass: true, target: 'design' }, context()))
      .toMatchObject({ ok: false, problem: 'the verdict has an unknown field "target"' })
  })

  it('requires a boolean pass', () => {
    expect(validateVerdict({ pass: 'yes' }, context())).toMatchObject({ ok: false })
  })

  it('requires a declared cause when failing', () => {
    expect(validateVerdict({ pass: false, evidence: { task: 'design', quote: design }, reason: 'x' }, context()))
      .toMatchObject({ ok: false })
    expect(validateVerdict({ pass: false, cause: 'made-up', evidence: { task: 'design', quote: design }, reason: 'x' }, context()))
      .toMatchObject({ ok: false, problem: 'cause "made-up" is not declared on this check' })
  })

  it('maps a declared cause to its target', () => {
    const result = validateVerdict({
      pass: false,
      cause: 'requirements-gap',
      evidence: { task: 'design', quote: design },
      reason: 'the concurrency limit was never stated',
    }, context())
    expect(result).toMatchObject({ ok: true, verdict: { pass: false, cause: 'requirements-gap', target: 'requirements' } })
  })

  it('accepts an unattributable cause and keeps the target null', () => {
    const result = validateVerdict({
      pass: false,
      cause: 'unknown',
      evidence: { task: 'design', quote: design },
      reason: 'something is off but I cannot place it',
    }, context())
    expect(result).toMatchObject({ ok: true, verdict: { pass: false, target: null } })
  })

  it('refuses a cause whose target is not upstream of the check', () => {
    const spec = check({ causes: [{ id: 'stray', when: 'nowhere', target: 'elsewhere' }] })
    const result = validateVerdict({
      pass: false,
      cause: 'stray',
      evidence: { task: 'design', quote: design },
      reason: 'x',
    }, context({ check: spec }))
    expect(result).toMatchObject({ ok: false, problem: 'cause "stray" points at "elsewhere", which is not upstream of this check' })
  })

  it('requires evidence naming an artifact the check was given', () => {
    expect(validateVerdict({ pass: false, cause: 'design-gap', reason: 'x' }, context()))
      .toMatchObject({ ok: false, problem: 'a failing verdict needs "evidence": { "task", "quote" }' })
    expect(validateVerdict({
      pass: false,
      cause: 'design-gap',
      evidence: { task: 'elsewhere', quote: design },
      reason: 'x',
    }, context())).toMatchObject({ ok: false, problem: 'the evidence cites "elsewhere", which this check was not given' })
  })

  it('requires the quote to occur in the cited artifact', () => {
    expect(validateVerdict({
      pass: false,
      cause: 'design-gap',
      evidence: { task: 'design', quote: 'the table is definitely wrong' },
      reason: 'x',
    }, context())).toMatchObject({ ok: false, problem: 'the quote does not occur in "design"' })
  })

  it('matches a quote that was re-wrapped', () => {
    const wrapped = 'The capacity table is wrong:\n  it assumes 32 concurrent runs'
    const result = validateVerdict({
      pass: false,
      cause: 'design-gap',
      evidence: { task: 'design', quote: wrapped },
      reason: 'x',
    }, context())
    expect(result).toMatchObject({ ok: true })
  })

  it('refuses a quote too short to prove anything', () => {
    expect(validateVerdict({
      pass: false,
      cause: 'design-gap',
      evidence: { task: 'design', quote: 'wrong' },
      reason: 'x',
    }, context())).toMatchObject({ ok: false, problem: `the quote is shorter than ${String(CHECK_QUOTE_MIN)} characters` })
  })

  it('requires a reason and bounds it', () => {
    expect(validateVerdict({
      pass: false, cause: 'design-gap', evidence: { task: 'design', quote: design }, reason: '   ',
    }, context())).toMatchObject({ ok: false, problem: 'a failing verdict needs a "reason"' })
    expect(validateVerdict({
      pass: false,
      cause: 'design-gap',
      evidence: { task: 'design', quote: design },
      reason: 'x'.repeat(CHECK_TEXT_LIMIT + 1),
    }, context())).toMatchObject({ ok: false })
  })
})

describe('aggregateResults', () => {
  it('passes when every check passed', () => {
    expect(aggregateResults([
      { index: 0, kind: 'script', pass: true },
      { index: 1, kind: 'model', pass: true },
    ], levels)).toEqual({ kind: 'pass' })
  })

  it('treats any mechanical failure as final, even beside verdicts', () => {
    const decision = aggregateResults([
      failing(),
      { index: 1, kind: 'script', mechanical: 'the command exited with 127' },
    ], levels)
    expect(decision).toMatchObject({ kind: 'mechanical', problems: ['check #1: the command exited with 127'] })
  })

  it('escalates when any failure cannot be attributed', () => {
    const decision = aggregateResults([
      failing(),
      failing({ index: 1, cause: 'unknown', target: null }),
    ], levels)
    expect(decision).toMatchObject({ kind: 'escalate', reason: 'unattributable' })
  })

  it('returns to the earliest failing target', () => {
    const decision = aggregateResults([
      failing({ index: 0, target: 'design' }),
      failing({ index: 1, target: 'requirements', cause: 'requirements-gap' }),
    ], levels)
    expect(decision).toMatchObject({ kind: 'return', target: 'requirements' })
  })

  it('breaks a level tie by declaration order', () => {
    const decision = aggregateResults([
      failing({ index: 0, target: 'design' }),
      failing({ index: 1, target: 'requirements' }),
    ], { requirements: 1, design: 1 })
    expect(decision).toMatchObject({ kind: 'return', target: 'design' })
  })

  it('carries every failure, not only the winner', () => {
    const decision = aggregateResults([
      failing({ index: 0, target: 'design', reason: 'capacity table wrong' }),
      failing({ index: 1, target: 'requirements', cause: 'requirements-gap', reason: 'no limit stated' }),
    ], levels)
    expect(decision).toMatchObject({ kind: 'return' })
    if (decision.kind === 'return') {
      expect(decision.feedback).toContain('capacity table wrong')
      expect(decision.feedback).toContain('no limit stated')
      expect(decision.findings).toHaveLength(2)
    }
  })

  it('signs a round by index and target, independent of order', () => {
    expect(signatureOf([
      failing({ index: 1, target: 'requirements' }),
      failing({ index: 0, target: 'design' }),
    ])).toBe('0:design|1:requirements')
    expect(signatureOf([{ index: 0, kind: 'model', pass: true }])).toBe('')
  })
})

describe('budgetDecision', () => {
  it('returns while budget remains', () => {
    expect(budgetDecision(0, 2, '0:design', undefined)).toBe('return')
    expect(budgetDecision(1, 2, '0:design', '0:requirements')).toBe('return')
  })

  it('escalates when the budget is spent', () => {
    expect(budgetDecision(2, 2, '0:design', undefined)).toBe('budget')
  })

  it('escalates on a repeated signature before spending another round', () => {
    expect(budgetDecision(0, 2, '0:design', '0:design')).toBe('repeated')
  })
})

describe('resolveReturnBudget', () => {
  it('defaults to two and never exceeds the host ceiling or the schema limit', () => {
    expect(resolveReturnBudget(undefined, 3)).toBe(2)
    expect(resolveReturnBudget(4, 3)).toBe(3)
    expect(resolveReturnBudget(99, 99)).toBe(CHECK_RETURN_LIMIT)
    expect(resolveReturnBudget(0, 3)).toBe(0)
  })
})

describe('renderCheckPrompt', () => {
  const task: TaskDefinition = { id: 'verify', depends_on: ['design', 'requirements'], checks: [check()] }

  it('gives the checker its rubric, causes, and artifacts', () => {
    const prompt = JSON.parse(renderCheckPrompt(task, check(), new Map([['design', design]]), []))
    expect(prompt.check.rubric).toBe('Judge whether the design is implementable.')
    expect(prompt.check.causes).toEqual([
      { id: 'design-gap', when: 'the requirements are present but the design chose wrong' },
      { id: 'requirements-gap', when: 'the requirement is missing' },
      { id: 'unknown', when: 'the fault cannot be attributed' },
    ])
    expect(prompt.input.artifacts).toEqual({ design })
  })

  it('never shows the checker where a cause routes', () => {
    const prompt = JSON.parse(renderCheckPrompt(task, check(), new Map([['design', design]]), []))
    expect(prompt.check.causes.every((cause: { target?: string }) => cause.target === undefined)).toBe(true)
    expect(JSON.stringify(prompt)).not.toContain('"target"')
  })

  it('carries the earlier rounds so a repeat is visible', () => {
    const prompt = JSON.parse(renderCheckPrompt(task, check(), new Map([['design', design]]), [
      { round: 1, failed: ['model #0'], target: 'design', feedback: 'the table is wrong' },
    ]))
    expect(prompt.history).toEqual([
      { round: 1, failed: ['model #0'], target: 'design', feedback: 'the table is wrong' },
    ])
  })
})
