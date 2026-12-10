# A template reference is expanded when the run starts

A task may declare `subPipeline: { templateId, version? }` instead of a `do`
instruction. It is not executed: when a run starts, that template version's tasks
are spliced into the same graph, and the run executes **one flat pipeline**. A
reference buys reuse and version history, nothing else — the executed graph is
indistinguishable from one a person wrote out by hand, down to per-node retry,
gates, timeouts, concurrency, resume, and abort.

**Why not a child run.** The alternative is a task that starts a nested run and
waits for it. That preserves the referenced sequence as a unit — a gate after it,
one retry for the whole stage, one abort — but none of that was asked for, and it
costs a second run lifecycle: parent/child links, cascade abort and delete,
aggregating a child's gates into the parent's view, concurrency that multiplies
against the host's subagent cap, and a restart story for a child parked at a gate.
The motivating use is "the same SOP, reused", not "a stage I can approve as a
block"; a person who wants that writes a gate on the referenced template's own
node, which the expansion keeps.

**What expansion produces**

- A qualified id per task: `<reference>.<task>`, nested as
  `<outer>.<reference>.<task>`. The reference's own id never appears as an
  executable node. An authored id that collides with a qualified one is refused
  rather than silently merged.
- Rewired edges. A reference's `depends_on` attaches to the referenced graph's
  entry tasks; the reference's dependents wait for its **leaves**. That is a
  fan-in when the referenced graph has several leaves, exactly as hand-splicing
  would produce.
- Prompt-local names. The run records qualified ids, but each task's prompt is
  given its upstream outputs under the ids its own template author wrote, so a
  reused template's instruction still reads correctly.
- `input.entry`. The first task(s) of an instance also receive the reference's
  upstream outputs under one stable name — the text of a single dependency, or an
  object keyed by their names when there are several — so a generic template can
  read the actual data it received without knowing the caller's task ids.
- The run's `params` are the only parameters. A spliced template shares them with
  the rest of the graph. A reference takes no arguments of its own; if two uses
  need different inputs, they need different upstream tasks or separate runs.

**Version pinning.** An absent `version` resolves to the target's current version
when the run starts, and that number is frozen into the run. Retries, re-entry,
and resume therefore execute the same graph; a later version of the target cannot
retroactively change what a run does. The structural snapshot
(`plugin:dsh-pipeline/run`'s `expansion`) names every task's origin, edges, and
aliases, so resume rebuilds the recorded graph instead of re-expanding against
today's catalog.

**What a reference cannot carry.** `retry`, `human`, `owner`, `output`, and the
runtime fields (`agent`, `model`, `reasoningEffort`, `maxTokens`, `agentPreset`)
have no node to land on once the reference disappears. Authoring rejects them and
points at the referenced template's tasks. This is the deliberate cost of the
model: the stage is not a unit, so it has no unit-level settings.

**Limits.** Expansion is bounded by `maxNestedDepth` (default 3) and
`maxExpandedTasks` (default 128), checked at authoring and again at run start
because a template can gain a version that closes a cycle later. References to
unknown, archived, or missing-version templates are refused before any record is
written. Cycles are detected on the template-id chain per path; using the same
template twice in parallel branches is legal.

**Consequences**

- The scheduler, recorder, resume planner, gate handling, and abort path are
  untouched. A reference never reaches `run.ts`; only the expanded tasks do.
- Resume is task-granular over the expanded graph: a finished `check.extract`
  is adopted even when `check.verify` is re-dispatched. There is no "restart the
  whole stage" action, by design.
- A spliced task's failure is an ordinary node failure; its dependents are
  skipped with `CASCADE`, exactly as in a hand-written graph.
- The session tree stays one family: the run's container parents every expanded
  task, and no child run exists.
- The DAG draws one dashed frame per instance, labelled with the reference path.
  The frame is a reading aid, not a scheduling boundary.
- Conditional routing is out of scope. The expanded graph is static: a task's
  instruction may adapt to its input, but the graph cannot take a different shape
  based on content. That would be a separate scheduling feature.

**Considered options**

- *Child run per reference*: keeps a reviewable/retryable/abortable unit and gets
  "retry the whole stage" for free, but adds a run lifecycle and semantics the
  use case does not need; rejected in favour of the macro model.
- *Copy the tasks into the parent template*: no provenance, no single place to
  fix a shared sequence; that is the problem references exist to solve.
- *Per-call parameters*: lets two uses of one template receive different inputs
  (translation targets, say), but introduces a binding and a reference language
  for a case the macro model does not need yet; deferred.
- *Expand at authoring time*: the stored version would freeze the composition and
  stop tracking the referenced template, defeating reuse.
