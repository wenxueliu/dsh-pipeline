/**
 * The conversational authoring loop: what a preview reports, what the review
 * card is asked, and how a create is gated on the answer.
 *
 * The interesting failures live at the seams, so each test drives one of them:
 * a draft with several faults must report all of them, an unanswerable review
 * must not write, and a declined review must become the model's error rather
 * than a silent no-op.
 */
import { describe, expect, it } from 'vitest'
import { declinedError, reviewDraft } from '../src/confirm.ts'
import { PipelineError } from '../src/errors.ts'
import { checkWarning, gateWarning, outputWarning, parallelWarning, renderDraftMarkdown } from '../src/preview.ts'
import type { TemplateDraft } from '../src/preview.ts'

const draft = (overrides: Partial<TemplateDraft> = {}): TemplateDraft => ({
  name: 'tech-article',
  tasks: [
    { id: 'research', do: 'Research the topic and list findings', output: 'notes' },
    { id: 'draft', do: 'Write 800 words from the notes', depends_on: ['research'], output: 'draft' },
  ],
  ...overrides,
})

/** A seam double that records the request and answers with one batch. */
function seam(answer: { id: string; selected: string[]; custom?: string } | 'throw'): {
  requests: { questions: { id: string; header?: string; question: string; detail: string; options: { label: string }[]; intent?: unknown }[] }[]
  ask: (request: { questions: { id: string; header?: string; question: string; detail: string; options: { label: string }[]; intent?: unknown }[] }) =>
    Promise<{ answers: { id: string; selected: string[]; custom?: string }[] }>
} {
  const requests: { questions: { id: string; header?: string; question: string; detail: string; options: { label: string }[]; intent?: unknown }[] }[] = []
  return {
    requests,
    ask(request) {
      requests.push(request)
      if (answer === 'throw') return Promise.reject(new Error('no answerer accepted the request'))
      return Promise.resolve({ answers: [answer] })
    },
  }
}

/** The review request every case shares, with the fields a test cares about overridden. */
const request = (overrides: Partial<{ markdown: string; name: string; target: string; agent: unknown }> = {}) => ({
  markdown: '# Pipeline “tech-article”',
  name: 'tech-article',
  target: 'a new pipeline template',
  agent: {},
  ...overrides,
})

describe('reviewDraft', () => {
  it('asks one plan-review question carrying the rendered draft', async () => {
    const questions = seam({ id: 'pipeline-template-review', selected: ['Create'] })
    const outcome = await reviewDraft(questions as never, 'create', request())
    expect(outcome.approved).toBe(true)
    const asked = questions.requests[0]?.questions[0]
    expect(asked?.id).toBe('pipeline-template-review')
    expect(asked?.detail).toBe('# Pipeline “tech-article”')
    expect(asked?.options.map(option => option.label)).toEqual(['Create', 'Keep editing'])
    // The intent is what turns the option list into a decision card.
    expect(asked?.intent).toMatchObject({ kind: 'plan-review', approve: 'Create' })
  })

  it('treats the revise option as a refusal', async () => {
    const questions = seam({ id: 'pipeline-template-review', selected: ['Keep editing'] })
    const outcome = await reviewDraft(questions as never, 'create', request())
    expect(outcome.approved).toBe(false)
    expect(outcome.feedback).toBeUndefined()
  })

  it('carries free-form feedback back to the model', async () => {
    const questions = seam({ id: 'pipeline-template-review', selected: [], custom: 'use three tasks, not two' })
    const outcome = await reviewDraft(questions as never, 'create', request())
    expect(outcome.approved).toBe(false)
    expect(outcome.feedback).toBe('use three tasks, not two')
  })

  it('refuses an ambiguous answer instead of reading it as consent', async () => {
    const questions = seam({ id: 'pipeline-template-review', selected: ['Create', 'Keep editing'] })
    const outcome = await reviewDraft(questions as never, 'create', request())
    expect(outcome.approved).toBe(false)
  })

  it('refuses when the profile has no user-questions channel', async () => {
    await expect(reviewDraft(undefined, 'create', request()))
      .rejects.toMatchObject({ code: 'PIPELINE_CONFIRMATION_UNAVAILABLE' })
  })

  it('refuses when the review could not be shown', async () => {
    const questions = seam('throw')
    const error = await reviewDraft(questions as never, 'create', request()).catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(PipelineError)
    expect((error as PipelineError).code).toBe('PIPELINE_CONFIRMATION_UNAVAILABLE')
    expect((error as PipelineError).message).toContain('no answerer accepted the request')
  })

  it('refuses when the batch answers a different review', async () => {
    // An archive answer must never be read as consent for a create: the ids differ
    // precisely so a stale or mismatched batch cannot grant the wrong action.
    const questions = seam({ id: 'pipeline-template-archive', selected: ['Create'] })
    const error = await reviewDraft(questions as never, 'create', request()).catch((cause: unknown) => cause)
    expect((error as PipelineError).code).toBe('PIPELINE_CONFIRMATION_UNAVAILABLE')
    expect((error as PipelineError).message).toContain('no answer')
  })
})

describe('reviewDraft archive', () => {
  it('asks under its own id with Archive / Cancel', async () => {
    const questions = seam({ id: 'pipeline-template-archive', selected: ['Archive'] })
    const outcome = await reviewDraft(questions as never, 'archive', request({ name: 'legacy', target: 'pipeline template' }))
    expect(outcome.approved).toBe(true)
    const asked = questions.requests[0]?.questions[0]
    expect(asked?.id).toBe('pipeline-template-archive')
    expect(asked?.header).toBe('Archive pipeline')
    expect(asked?.question).toContain('legacy')
    expect(asked?.options.map(option => option.label)).toEqual(['Archive', 'Cancel'])
    expect(asked?.intent).toMatchObject({ kind: 'plan-review', approve: 'Archive' })
  })

  it('reads Create as no consent for an archive', async () => {
    // The labels are per action, so one action's affirmative is not the other's.
    const questions = seam({ id: 'pipeline-template-archive', selected: ['Create'] })
    const outcome = await reviewDraft(questions as never, 'archive', request())
    expect(outcome.approved).toBe(false)
  })

  it('treats Cancel as a refusal', async () => {
    const questions = seam({ id: 'pipeline-template-archive', selected: ['Cancel'] })
    const outcome = await reviewDraft(questions as never, 'archive', request())
    expect(outcome.approved).toBe(false)
  })
})

describe('declinedError', () => {
  it('tells the model nothing was written', () => {
    expect(declinedError(undefined).code).toBe('PIPELINE_CONFIRMATION_DECLINED')
    expect(declinedError(undefined).message).toContain('nothing was written')
  })

  it('relays the user feedback verbatim', () => {
    const message = declinedError('split the draft into two tasks').message
    expect(message).toContain('split the draft into two tasks')
    expect(message).toContain('preview it again')
  })
})

describe('renderDraftMarkdown', () => {
  it('starts with a heading naming the pipeline', () => {
    const markdown = renderDraftMarkdown(draft(), { version: 1 })
    expect(markdown.split('\n')[0]).toBe('# Pipeline “tech-article”')
  })

  it('says what a new template becomes', () => {
    expect(renderDraftMarkdown(draft(), { version: 1 })).toContain('Creates a new template.')
  })

  it('names the version an append would become', () => {
    const markdown = renderDraftMarkdown(draft(), { templateId: 'tpl-1', version: 3, currentVersion: 2 })
    expect(markdown).toContain('Adds version 3')
    expect(markdown).toContain('currently serves v2')
  })

  it('renders one table row per task, with its edges and output', () => {
    const markdown = renderDraftMarkdown(draft(), { version: 1 })
    // Owner is its own column, and an undeclared one reads as a dash rather than
    // as an empty cell a reader would have to interpret.
    expect(markdown).toContain('| 1 | `research`: Research the topic and list findings | — | — |')
    expect(markdown).toContain('| 2 | `draft`: Write 800 words from the notes | — | `research` |')
    expect(markdown).toContain('`research` → `draft`')
  })

  it('names the owner a task declares', () => {
    const markdown = renderDraftMarkdown({
      name: 'x',
      tasks: [{ id: 'a', do: 'review it', owner: '张三 / 架构组' }],
    }, { version: 1 })
    expect(markdown).toContain('| `a`: review it | 张三 / 架构组 |')
  })

  it('keeps a pipe in task text from splitting the row', () => {
    const markdown = renderDraftMarkdown({
      name: 'x',
      tasks: [{ id: 'a', do: 'compare A | B' }],
    }, { version: 1 })
    expect(markdown).toContain('compare A \\| B')
  })

  it('marks a gated task in the table and explains what the gate holds', () => {
    const markdown = renderDraftMarkdown({
      name: 'ship',
      tasks: [
        { id: 'design', do: 'Write the design', human: true },
        { id: 'build', do: 'Build it', depends_on: ['design'] },
      ],
    }, { version: 1 })
    expect(markdown).toContain('| waits for you |')
    expect(markdown).toContain('**Human gates.** `design`.')
    expect(markdown).toContain('Sending work back reruns that task and everything downstream of it.')
  })

  it('says nothing about gates when the draft declares none', () => {
    expect(renderDraftMarkdown(draft(), { version: 1 })).not.toContain('**Human gates.**')
  })

  it('describes a check node on the card', () => {
    const markdown = renderDraftMarkdown({
      name: 'checked',
      tasks: [
        { id: 'design', do: 'write a design' },
        {
          id: 'verify',
          depends_on: ['design'],
          maxReturns: 2,
          checks: [{ kind: 'model', rubric: 'judge it', causes: [{ id: 'gap', when: 'wrong', target: 'design' }] }],
        },
      ],
    }, { version: 1 })
    expect(markdown).toContain('**Checks.**')
    expect(markdown).toContain('check ×1')
    expect(markdown).toContain('at most 2 automatic returns')
    expect(markdown).toContain('The verdicts are never given to downstream tasks.')
  })

  it('lists the warnings it is given', () => {
    const markdown = renderDraftMarkdown(draft(), { version: 1 }, ['they all start at once'])
    expect(markdown).toContain('**Before you approve:**')
    expect(markdown).toContain('- they all start at once')
  })
})

describe('draft warnings', () => {
  it('flags a graph with no edges', () => {
    expect(parallelWarning([{ id: 'a', do: 'x' }, { id: 'b', do: 'y' }]))?.toContain('all start at once')
  })

  it('stays quiet about a graph with an edge', () => {
    expect(parallelWarning([{ id: 'a', do: 'x' }, { id: 'b', do: 'y', depends_on: ['a'] }])).toBeUndefined()
  })

  it('stays quiet about a single task', () => {
    expect(parallelWarning([{ id: 'a', do: 'x' }])).toBeUndefined()
  })

  it('flags tasks with no stated output, but not a template that states none anywhere', () => {
    expect(outputWarning([{ id: 'a', do: 'x', output: 'notes' }, { id: 'b', do: 'y' }]))?.toContain('`b`')
    expect(outputWarning([{ id: 'a', do: 'x' }, { id: 'b', do: 'y' }])).toBeUndefined()
  })

  it('notes a gate that releases nothing, because approving it changes nothing', () => {
    expect(gateWarning([
      { id: 'design', do: 'x', human: true },
      { id: 'build', do: 'y' },
    ]))?.toContain('`design`')
  })

  it('keeps a gate with a dependent quiet', () => {
    expect(gateWarning([
      { id: 'design', do: 'x', human: true },
      { id: 'build', do: 'y', depends_on: ['design'] },
    ])).toBeUndefined()
  })

  it('says nothing about a graph with no gate', () => {
    expect(gateWarning([{ id: 'a', do: 'x' }, { id: 'b', do: 'y', depends_on: ['a'] }])).toBeUndefined()
  })

  it('notes a consumer that reads a checked producer without waiting for the check', () => {
    expect(checkWarning([
      { id: 'design', do: 'x' },
      {
        id: 'verify',
        depends_on: ['design'],
        checks: [{ kind: 'model', rubric: 'judge', causes: [{ id: 'gap', when: 'wrong', target: 'design' }] }],
      },
      { id: 'build', do: 'y', depends_on: ['design'] },
    ]))?.toContain('`verify`')
  })

  it('stays quiet when the consumer waits for the check', () => {
    expect(checkWarning([
      { id: 'design', do: 'x' },
      {
        id: 'verify',
        depends_on: ['design'],
        checks: [{ kind: 'model', rubric: 'judge', causes: [{ id: 'gap', when: 'wrong', target: 'design' }] }],
      },
      { id: 'build', do: 'y', depends_on: ['design', 'verify'] },
    ])).toBeUndefined()
  })
})
