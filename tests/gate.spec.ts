import { describe, expect, it } from 'vitest'
import { GATE_ACCEPT_LABEL, GATE_APPROVE_LABEL, askGateDecision } from '../src/gate.ts'
import { DagRun } from '../src/run.ts'
import type { DagRunOptions, GateDecision, OpenGate, TaskTransition } from '../src/run.ts'
import type { TaskDefinition } from '../src/types.ts'

const task = (id: string, depends_on?: string[], human = false): TaskDefinition => ({
  id,
  do: `work ${id}`,
  ...depends_on === undefined ? {} : { depends_on },
  ...human ? { human: true } : {},
})

const settle = (output: string) => () => Promise.resolve({ output })

/** A graph shaped like the case a gate exists for: design, review, implementation design. */
const designChain = (): TaskDefinition[] => [
  task('architecture', [], false),
  task('design-review', ['architecture'], false),
  task('implementation-design', ['design-review'], true),
  task('implementation', ['implementation-design'], false),
]

interface Fixture {
  dag: DagRun
  transitions: TaskTransition[]
  prompts: string[]
  runs: string[]
  settled: { gate: OpenGate; decision: GateDecision; reset: readonly string[] }[]
  gates: OpenGate[]
}

function fixture(
  tasks: TaskDefinition[],
  options: {
    askGate?: (gate: OpenGate) => Promise<GateDecision | undefined>
    outputs?: Record<string, string>
  } = {},
): Fixture {
  const transitions: TaskTransition[] = []
  const prompts: string[] = []
  const runs: string[] = []
  const settled: Fixture['settled'] = []
  const gates: OpenGate[] = []
  const outputs = options.outputs ?? {}
  const dag: DagRun = new DagRun({
    tasks,
    maxConcurrentTasks: 2,
    askGate: async gate => {
      gates.push(gate)
      return options.askGate === undefined ? undefined : options.askGate(gate)
    },
    execute: (item, prompt) => {
      runs.push(item.id)
      prompts.push(prompt)
      return Promise.resolve({ output: outputs[item.id] ?? `out-${item.id}` })
    },
    onChange: change => { transitions.push(change) },
    onFinish: () => undefined,
    onGateSettled: (gate, decision, reset) => { settled.push({ gate, decision, reset }) },
  })
  return { dag, transitions, prompts, runs, settled, gates }
}

/** Wait until the fixture's run has parked on a gate, without racing the clock. */
async function parked(dag: DagRun, count = 1): Promise<OpenGate[]> {
  for (let tick = 0; tick < 500; tick += 1) {
    const open = dag.openGates()
    if (open.length >= count) return open
    await new Promise(resolve => setTimeout(resolve, 1))
  }
  throw new Error(`the run never parked on ${String(count)} gate(s); open: ${JSON.stringify(dag.openGates())}`)
}

describe('human gates', () => {
  it('runs the gated task, holds its dependents, and releases them on approval', async () => {
    const f = fixture(designChain())
    const completion = f.dag.start()
    const [gate] = await parked(f.dag)
    expect(gate?.taskId).toBe('implementation-design')
    expect(gate?.round).toBe(1)
    expect(gate?.output).toBe('out-implementation-design')
    // The work upstream ran and the dependent did not: the gate holds the graph,
    // not the task.
    expect(f.runs).toEqual(['architecture', 'design-review', 'implementation-design'])
    expect(f.dag.settle('implementation-design', { action: 'approve' })).toBe(true)
    await completion
    expect(f.runs).toEqual(['architecture', 'design-review', 'implementation-design', 'implementation'])
    expect(f.transitions.filter(change => change.taskId === 'implementation-design' && change.status === 'done')).toHaveLength(1)
    expect(f.settled[0]?.decision).toEqual({ action: 'approve' })
  })

  it('offers the gated task itself and its ancestors as send-back targets', async () => {
    const f = fixture(designChain())
    const completion = f.dag.start()
    const [gate] = await parked(f.dag)
    expect(gate?.targets).toEqual(['implementation-design', 'design-review', 'architecture'])
    f.dag.settle('implementation-design', { action: 'approve' })
    await completion
  })

  it('sends work back, resetting the target and everything downstream into a new round', async () => {
    const f = fixture(designChain())
    const completion = f.dag.start()
    await parked(f.dag)
    f.dag.settle('implementation-design', {
      action: 'return',
      target: 'architecture',
      feedback: 'the FD table is wrong for the new concurrency model',
    })
    // The same run keeps going: the gate reopens on the next round instead of
    // the run ending and the caller starting a new one.
    const [second] = await parked(f.dag)
    expect(second?.taskId).toBe('implementation-design')
    expect(second?.round).toBe(2)
    // architecture, design-review, and the gate itself all ran a second time.
    expect(f.runs.filter(id => id === 'architecture')).toHaveLength(2)
    expect(f.runs.filter(id => id === 'design-review')).toHaveLength(2)
    expect(f.runs.filter(id => id === 'implementation-design')).toHaveLength(2)
    // And the reset was recorded per task, in graph order: everything downstream
    // of the target that actually had work to invalidate. `implementation` never
    // started, so it is not claimed to have done a round.
    expect(f.settled[0]?.reset).toEqual(['architecture', 'design-review', 'implementation-design'])
    f.dag.settle('implementation-design', { action: 'approve' })
    await completion
    expect(f.runs.filter(id => id === 'implementation')).toHaveLength(1)
  })

  it('gives the sent-back task the reason and the finding that triggered it', async () => {
    const f = fixture(designChain(), { outputs: { 'implementation-design': 'the design says X' } })
    const completion = f.dag.start()
    await parked(f.dag)
    f.dag.settle('implementation-design', {
      action: 'return',
      target: 'architecture',
      feedback: 'X contradicts the capacity table',
    })
    await parked(f.dag)
    const rerun = f.prompts.filter(prompt => prompt.includes('"do": "work architecture"')).at(-1) ?? ''
    const parsed = JSON.parse(rerun) as { input: { rework?: unknown } }
    expect(parsed.input.rework).toEqual({
      round: 2,
      sentBackFrom: 'implementation-design',
      feedback: 'X contradicts the capacity table',
      finding: 'the design says X',
    })
    // A task that was not sent back keeps the prompt it always had.
    const first = JSON.parse(f.prompts[0] ?? '{}') as { input: { rework?: unknown } }
    expect(first.input.rework).toBeUndefined()
    f.dag.settle('implementation-design', { action: 'approve' })
    await completion
  })

  it('does not spend the return on a task outside the gate\'s ancestry', async () => {
    const f = fixture([
      task('a'),
      task('b', ['a'], true),
      task('c', ['a']),
      task('d', ['b']),
    ])
    const completion = f.dag.start()
    await parked(f.dag)
    expect(f.dag.settle('b', { action: 'return', target: 'c', feedback: 'no' })).toBe(false)
    expect(f.dag.settle('b', { action: 'return', target: 'b', feedback: 'redo b itself' })).toBe(true)
    await parked(f.dag)
    f.dag.settle('b', { action: 'approve' })
    await completion
  })

  it('settles a gate it is not holding as a no-op, so a retried call cannot replay it', async () => {
    const f = fixture(designChain())
    const completion = f.dag.start()
    await parked(f.dag)
    expect(f.dag.settle('implementation-design', { action: 'approve' })).toBe(true)
    expect(f.dag.settle('implementation-design', { action: 'approve' })).toBe(false)
    await completion
  })

  it('lets one gate be settled while another is still holding', async () => {
    const f = fixture([
      task('left', [], true),
      task('right', [], true),
      task('after-left', ['left']),
      task('after-right', ['right']),
    ])
    const completion = f.dag.start()
    const open = await parked(f.dag, 2)
    expect(open.map(gate => gate.taskId).sort()).toEqual(['left', 'right'])
    f.dag.settle('left', { action: 'approve' })
    // The other gate keeps the run parked; `after-left` runs meanwhile.
    for (let tick = 0; tick < 200; tick += 1) {
      if (f.runs.includes('after-left')) break
      await new Promise(resolve => setTimeout(resolve, 1))
    }
    expect(f.runs).toContain('after-left')
    expect(f.dag.openGates().map(gate => gate.taskId)).toEqual(['right'])
    f.dag.settle('right', { action: 'approve' })
    await completion
    expect(f.runs).toContain('after-right')
  })

  it('closes an open gate when the run is aborted, and holds no slot meanwhile', async () => {
    let live = 0
    let most = 0
    const transitions: TaskTransition[] = []
    const dag = new DagRun({
      tasks: [task('gated', [], true), task('slow')],
      maxConcurrentTasks: 1,
      execute: async item => {
        live += 1
        most = Math.max(most, live)
        await new Promise(resolve => setTimeout(resolve, 2))
        live -= 1
        return { output: `out-${item.id}` }
      },
      onChange: change => { transitions.push(change) },
      onFinish: () => undefined,
    })
    const completion = dag.start()
    await parked(dag)
    // The waiting gate occupies no slot: the other task ran while it was held.
    expect(most).toBe(1)
    dag.abort()
    await completion
    expect(transitions.find(change => change.taskId === 'gated' && change.status === 'skipped')?.skippedBy).toBe('abort')
    expect(dag.openGates()).toEqual([])
  })

  it('releases a gate whose card reported an approval, without a tool call', async () => {
    const f = fixture(designChain(), { askGate: () => Promise.resolve({ action: 'approve' }) })
    await f.dag.start()
    expect(f.gates.map(gate => gate.taskId)).toEqual(['implementation-design'])
    expect(f.runs).toContain('implementation')
  })

  it('leaves the gate open when the card could not be answered', async () => {
    const f = fixture(designChain(), { askGate: () => Promise.resolve(undefined) })
    const completion = f.dag.start()
    await parked(f.dag)
    // Still the caller's decision to make: nothing was released, nothing failed.
    expect(f.runs).not.toContain('implementation')
    expect(f.gates).toHaveLength(1)
    f.dag.settle('implementation-design', { action: 'approve' })
    await completion
    expect(f.runs).toContain('implementation')
  })

  it('does not gate a task whose attempt failed', async () => {
    const transitions: TaskTransition[] = []
    const dag = new DagRun({
      tasks: [task('gated', [], true)],
      maxConcurrentTasks: 1,
      execute: () => Promise.resolve({ error: 'boom' }),
      onChange: change => { transitions.push(change) },
      onFinish: () => undefined,
    })
    await dag.start()
    // A gate is about work a person must read; a failure already stops the run.
    expect(transitions.some(change => change.status === 'awaiting_human')).toBe(false)
    expect(transitions.at(-1)?.status).toBe('failed')
  })

  it('runs a dependents-free gate and reports it, so a person can still send it back', async () => {
    const f = fixture([task('only', [], true)])
    const completion = f.dag.start()
    const [gate] = await parked(f.dag)
    expect(gate?.targets).toEqual(['only'])
    f.dag.settle('only', { action: 'approve' })
    await completion
    expect(f.transitions.at(-1)?.status).toBe('done')
  })

  it('completes a gated graph with every task done once each gate was approved', async () => {
    const finished: string[] = []
    const dag = new DagRun({
      tasks: designChain(),
      maxConcurrentTasks: 2,
      askGate: () => Promise.resolve({ action: 'approve' }),
      execute: settle('ok'),
      onChange: () => undefined,
      onFinish: status => { finished.push(status) },
    })
    await dag.start()
    expect(finished).toEqual(['succeeded'])
  })
})

describe('a rework round is not a spent attempt', () => {
  it('resets the attempt counter of a task it sends back', async () => {
    const attempts: number[] = []
    const transitions: TaskTransition[] = []
    const dag = new DagRun({
      tasks: [task('a'), task('gate', ['a'], true)],
      maxConcurrentTasks: 2,
      // A policy that would fail the task if it lost its budget.
      decideRetry: () => undefined,
      execute: (_item, _prompt, _signal, _started, attempt) => {
        attempts.push(attempt)
        return Promise.resolve({ output: 'ok' })
      },
      onChange: change => { transitions.push(change) },
      onFinish: () => undefined,
    })
    const completion = dag.start()
    await parked(dag)
    dag.settle('gate', { action: 'return', target: 'a', feedback: 'again' })
    await parked(dag)
    dag.settle('gate', { action: 'approve' })
    await completion
    // The rerun of `a` starts from attempt 1 again: the round is what advanced.
    const aAttempts = attempts.filter((_value, index) => transitions.filter(item => item.status === 'in_progress')[index]?.taskId === 'a')
    expect(aAttempts[0]).toBe(1)
    expect(aAttempts.at(-1)).toBe(1)
    expect(transitions.filter(change => change.taskId === 'a' && change.status === 'pending').at(-1)?.round).toBe(2)
  })
})

/** The compiler is the only consumer of this fixture's shape. */
export type { DagRunOptions }

describe('askGateDecision', () => {
  /** A seam that records the questions and answers with a fixed batch. */
  function seam(answer: { id: string; selected: string[]; custom?: string }[] | 'throw') {
    const asked: { questions: { id: string; options?: { label: string }[]; detail?: string }[]; agent?: unknown }[] = []
    return {
      asked,
      ask: async (request: { questions: { id: string; options?: { label: string }[]; detail?: string }[]; agent?: unknown }) => {
        asked.push(request)
        if (answer === 'throw') throw new Error('no answerer accepted the request')
        return { answers: answer }
      },
    }
  }

  const gate: OpenGate = {
    taskId: 'implementation-design',
    round: 1,
    output: 'the design says X',
    targets: ['implementation-design', 'design-review', 'architecture'],
  }
  const titles = new Map([
    ['implementation-design', 'Write the implementation design'],
    ['design-review', 'Review the design'],
    ['architecture', 'Architect the service'],
  ])

  it('offers approval plus one send-back per upstream task', async () => {
    const questions = seam([{ id: 'pipeline-gate-decision', selected: [GATE_APPROVE_LABEL] }])
    await askGateDecision(questions as never, { gate, titles, agent: {} })
    const [decision] = questions.asked[0]?.questions ?? []
    expect(decision?.options?.map(option => option.label)).toEqual([
      GATE_APPROVE_LABEL,
      'Send back to “Review the design”',
      'Send back to “Architect the service”',
    ])
    // The person is judging the recorded output, so the card shows it.
    expect(decision?.detail).toContain('the design says X')
  })

  it('names the accountable person on the card, and says so when nobody is', async () => {
    const owned = seam([{ id: 'pipeline-gate-decision', selected: [GATE_APPROVE_LABEL] }])
    await askGateDecision(owned as never, { gate: { ...gate, owner: '张三 / 架构组' }, titles, agent: {} })
    expect(owned.asked[0]?.questions[0]?.detail).toContain('**Owner.** 张三 / 架构组')

    // Silence would read as "the card forgot", not as "the template declared none".
    const unowned = seam([{ id: 'pipeline-gate-decision', selected: [GATE_APPROVE_LABEL] }])
    await askGateDecision(unowned as never, { gate, titles, agent: {} })
    expect(unowned.asked[0]?.questions[0]?.detail).toContain('**Owner.** not declared')
  })

  it('words an escalation as rejected work, and accepts it with its own label', async () => {
    const questions = seam([{ id: 'pipeline-gate-decision', selected: [GATE_ACCEPT_LABEL] }])
    await expect(askGateDecision(questions as never, {
      gate: { ...gate, escalated: true, output: 'the checks rejected this' },
      titles,
      agent: {},
    })).resolves.toEqual({ action: 'approve' })
    const [decision] = questions.asked[0]?.questions ?? []
    expect(decision?.options?.[0]?.label).toBe(GATE_ACCEPT_LABEL)
    expect(decision?.detail).toContain('rejected by its checks')
    expect(decision?.detail).toContain('the checks rejected this')
  })

  it('reads the approve label as approval and nothing else', async () => {
    const questions = seam([{ id: 'pipeline-gate-decision', selected: [GATE_APPROVE_LABEL] }])
    await expect(askGateDecision(questions as never, { gate, titles, agent: {} }))
      .resolves.toEqual({ action: 'approve' })
  })

  it('does not read a typed answer as approval', async () => {
    const questions = seam([{ id: 'pipeline-gate-decision', selected: [], custom: 'Approve and continue' }])
    await expect(askGateDecision(questions as never, { gate, titles, agent: {} })).resolves.toBeUndefined()
  })

  it('returns a send-back with the target and the reason', async () => {
    const questions = seam([
      { id: 'pipeline-gate-decision', selected: ['Send back to “Architect the service”'] },
      { id: 'pipeline-gate-reason', selected: [], custom: 'the FD table is wrong' },
    ])
    await expect(askGateDecision(questions as never, { gate, titles, agent: {} }))
      .resolves.toEqual({ action: 'return', target: 'architecture', feedback: 'the FD table is wrong' })
  })

  it('refuses a send-back with no reason, rather than resetting work for nothing', async () => {
    const questions = seam([
      { id: 'pipeline-gate-decision', selected: ['Send back to “Architect the service”'] },
      { id: 'pipeline-gate-reason', selected: [], custom: '   ' },
    ])
    await expect(askGateDecision(questions as never, { gate, titles, agent: {} })).resolves.toBeUndefined()
  })

  it('answers undefined when the profile has no channel to ask through', async () => {
    await expect(askGateDecision(undefined, { gate, titles, agent: {} })).resolves.toBeUndefined()
  })

  it('lets a seam failure propagate, so the run can log why nobody was asked', async () => {
    // Swallowing here would turn "the card never appeared" into "the gate was
    // never offered", and the service needs the reason to say which happened.
    await expect(askGateDecision(seam('throw') as never, { gate, titles, agent: {} }))
      .rejects.toThrow('no answerer accepted the request')
  })
})

describe('re-entering a run a restart left parked', () => {
  it('restores settled tasks and holds the gate without executing them again', async () => {
    const runs: string[] = []
    const dag = new DagRun({
      tasks: designChain(),
      maxConcurrentTasks: 2,
      // What the recorded run left behind: two finished tasks, a task holding at
      // its gate, and one that never started.
      initial: new Map([
        ['architecture', { status: 'done' as const, output: 'arch-1', attempt: 1, round: 1 }],
        ['design-review', { status: 'done' as const, output: 'review-1', attempt: 1, round: 1 }],
        ['implementation-design', { status: 'awaiting_human' as const, output: 'impl-design-1', attempt: 1, round: 1 }],
      ]),
      execute: item => {
        runs.push(item.id)
        return Promise.resolve({ output: `out-${item.id}` })
      },
      onChange: () => undefined,
      onFinish: () => undefined,
    })
    // The gate is live before the graph is even driven, so a decision that
    // arrives first is not lost.
    expect(dag.openGates().map(gate => gate.taskId)).toEqual(['implementation-design'])
    const completion = dag.start()
    await parked(dag)
    expect(runs).toEqual([])
    dag.settle('implementation-design', { action: 'approve' })
    await completion
    // Only the dependent ran: the re-entry resumed the run, it did not redo it.
    expect(runs).toEqual(['implementation'])
  })

  it('keeps a rework round a re-entry restored', async () => {
    const transitions: TaskTransition[] = []
    const dag = new DagRun({
      tasks: designChain(),
      maxConcurrentTasks: 2,
      initial: new Map([
        ['architecture', { status: 'done' as const, output: 'arch-r2', attempt: 1, round: 2 }],
        ['design-review', { status: 'done' as const, output: 'review-r2', attempt: 2, round: 2 }],
        ['implementation-design', { status: 'awaiting_human' as const, output: 'impl-r2', attempt: 1, round: 2 }],
      ]),
      execute: () => Promise.resolve({ output: 'x' }),
      onChange: change => { transitions.push(change) },
      onFinish: () => undefined,
    })
    const completion = dag.start()
    await parked(dag)
    expect(dag.openGates()[0]?.round).toBe(2)
    dag.settle('implementation-design', { action: 'approve' })
    await completion
    // The gate still reports the round it was seeded with, so a restart does not
    // silently present earlier work as the first attempt.
    expect(transitions.find(change => change.taskId === 'implementation-design' && change.status === 'done')?.round).toBe(2)
  })

  it('re-dispatches a task the restart caught mid-flight', async () => {
    const runs: string[] = []
    const dag = new DagRun({
      tasks: designChain(),
      maxConcurrentTasks: 2,
      initial: new Map([
        ['architecture', { status: 'done' as const, output: 'arch-1', attempt: 1, round: 1 }],
        ['design-review', { status: 'in_progress' as const, attempt: 1, round: 1 }],
      ]),
      execute: item => {
        runs.push(item.id)
        return Promise.resolve({ output: `out-${item.id}` })
      },
      onChange: () => undefined,
      onFinish: () => undefined,
    })
    const completion = dag.start()
    await parked(dag)
    // The cut-off task ran again; the finished one did not.
    expect(runs).toContain('design-review')
    expect(runs).not.toContain('architecture')
    dag.settle('implementation-design', { action: 'approve' })
    await completion
  })
})
