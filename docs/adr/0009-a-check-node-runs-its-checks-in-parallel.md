# A check node runs its checks in parallel and settles its own gate

Retry answers "the attempt produced nothing". It cannot answer "the artifact is wrong", because this host does not observe meaning (ADR 0006). A person at a gate can answer it, but a person is not always there, and a pipeline where one model repeatedly misses the same node needs a standing judge rather than another attempt. So a template may declare a **check node**: a node with `checks` instead of `do` that judges other nodes and holds a back-edge when any of them says no.

**A check node is a group, and its checks run in parallel.** It declares one or more checks of two kinds:

- a **model check** runs in its own fresh child Session, like every node (ADR 0001), so it never sees the producing node's conversation — that, not model choice, is where its independence comes from. The host generates its prompt from the rubric, the declared causes, the artifacts named by `depends_on`, the history of earlier rounds, and the exact verdict shape.
- a **script check** runs no Session at all: it is a command executed through the host's `ctx.shell` seam (the same executor the bash tool uses), under that executor's timeout, output cap, and sandbox policy. Its verdict is its exit status — zero passes, non-zero fails — and its evidence is the exit status plus the captured stderr tail.

The group waits for every check, then settles **once**. That is what makes it a gate: one decision, one budget, one record. A script check does not classify causes — a shell has an exit code, not a taxonomy — so its failure names a static `onFail.target`; a model check classifies into its declared causes as before.

The node declares `maxReturns` (default 2, capped by the host's `maxCheckReturns`, itself capped at 5) and a check may declare its own `retry` for the mechanical case.

```json
{ "id": "verify-implementation", "depends_on": ["implementation"],
  "checks": [
    { "kind": "script", "run": "pnpm test", "timeoutMs": 300000,
      "onFail": { "target": "implementation", "reason": "the test suite fails" } },
    { "kind": "model", "agent": "anthropic", "model": "claude-…",
      "rubric": "…",
      "causes": [
        { "id": "implementation-bug", "when": "…", "target": "implementation" },
        { "id": "design-gap", "when": "…", "target": "architecture" } ] } ],
  "maxReturns": 2 }
```

**The group's decision is deterministic.** Any failing check means the gate does not pass; there is no majority and no ignoring a script because a model approved. When several fail, one return is applied, to the failing target **earliest in the graph** (topological order; ties broken by declaration order), because fixing the root-most cause invalidates everything after it anyway. The rerun then passes through the other checks again, which judge the new work on its own. Every failing check's reason and evidence is recorded and travels in the rerun's brief, so the target sees the whole picture rather than the winner's slice. A model check that cannot attribute a cause (`target: null`) escalates to a person instead of guessing a node.

**A check owns a gate, and the group's verdict is the decision.** The decision vocabulary is the human gate's, unchanged: approve releases the dependents, return sends work back. A passing group transitions the node to `done`. A failing group resolves the target and calls the same reset a person's send-back uses: that target and its whole downstream closure return to `pending` in a new round, outputs cleared and attempts zeroed. The check node is inside that closure, so a rerun must pass every check between the returned target and this gate again. A negative verdict is **not** a failed task: nothing was broken, the work was rejected, and `failed` stays reserved for a check that could not produce a verdict.

**The model classifies; the template routes.** A model verdict carries a `cause` chosen from the causes the check declares, an `evidence` object naming a task and quoting it, and a reason. The host validates all of it:

- the cause must be declared on this check, otherwise the verdict is malformed;
- a cause's target must be one of the check's own dependencies — the artifacts it reads;
- the evidence's task must be one of those dependencies;
- the quoted text must actually occur in that task's recorded output, whitespace-normalized;
- `pass: true` must not carry a cause.

A malformed verdict, a script that could not be run (spawn failure, timeout, sandbox denial), or an undeclared cause fails **that check's** attempt and follows the check's `retry` policy; when that is spent the group is mechanically failed and the run fails. It never releases work and never triggers a return. A script that runs and exits non-zero is a verdict, not a mechanical failure — the distinction is "could not run" versus "ran and said no".

**Budgets and escalation.** `maxReturns` bounds the group's automatic returns and the host ceiling bounds it further; a `(target)` that repeats immediately escalates without spending another round, because the last brief changed nothing. When the budget is spent the run parks at a human gate on the check node with the full chain — each round's checks, verdicts, causes, targets, and evidence — and the person may approve, or return work to any ancestor. A person's return does not spend the automatic budget; it is recorded as escalated, because a person chose to spend it.

**No check's output is data.** Neither a model verdict nor a script's stdout is published into a dependent's `input.upstream`; depending on a check buys ordering, nothing else. The artifacts reach the next node from the check's parents, and the consumer names them itself:

```json
{ "id": "write", "do": "…", "depends_on": ["design", "check-design"] }
```

renders `input.upstream: { "design": "…" }` — byte-identical to the prompt before `check-design` existed. A task whose dependencies are only checks therefore receives no artifact; the preview warns rather than errors, because reading no artifact is legal. This is why adding or removing a check can never silently change what a downstream model reads. A check node that depends on another check is rejected: its dependency publishes no artifact, so there would be nothing to inspect.

**Checks are optional and problem-driven.** Nothing requires a check on every node, and a pipeline pays for every check whether or not the stage ever fails. A check earns its cost where a model has repeatedly failed one node, or where a wrong artifact would be discovered only much later. The only structural rule is local to the check: every check's target must be an ancestor of that check. A node with no check is reached by a human gate or by failure, exactly as today.

**No model-independence rule.** A check may run on the same model as the node it judges; the fresh session and the absent context are the independence this design guarantees. Mixing models remains the author's choice, not a validation rule.

**Script checks need an operator's permission.** A durable template that can run arbitrary commands is a wider surface than one that can only spawn models, so script checks are gated by plugin configuration (`allowScriptChecks`, off by default) and run under the shell executor's sandbox mode and timeout, in the owning Session's workspace (`session.header.cwd`), overridable per check. A profile that disables them rejects the template at preview rather than at run time.

**Consequences**

- The graph stays a DAG: a check is an ordering edge, never a back-edge, so run views and layout need no cycle handling. The return is a round, drawn the way a rework round already is.
- One gate per group means one decision, one budget, and one escalation card. Parallel checks cannot race each other into different returns, which is why the group is a node and not several sibling nodes.
- A check's `depends_on` is its evidence set; the consumed artifacts are what the consumer declares, so one check may review a whole chain without widening every downstream prompt.
- Checks inside a group run in parallel and do not see each other's results. A judge that must reason about a script's output is declared as a separate node after that script, not as a sibling check.
- The verdict record — per check, per round: pass, cause, target, evidence, exit status — travels in the run log, not only in the node's output, so the escalation card and a resumed run can both read it. Return counters are replayed from that log; a resume cannot reset the automatic budget.
- A passing check node is an ordinary `done` task and a resume may adopt it. A failing one leaves the node `pending` in a new round, never `failed`.
- The group's parallel children must be counted against `maxConcurrentTasks`, or a group would silently exceed the host's concurrency budget. The simplest rule is that the node occupies one slot per running check while it runs.
- A check on a node with no text output (a side-effect task) has no artifact to read; the preview warns unless a script check carries the verification by itself.
- The run view draws a check as a gate, not as a data-producing node, because that is what it is.
- A check node is limited to five checks, and a script check's command runs under `maxCheckTimeoutMs`; `maxParallelChecks` bounds how many of them one node starts at once, so a group cannot exceed `maxConcurrentTasks` by stealth.

**Considered options**

- *Attach the check to the producing node's gate instead of making it a node*: no extra node, but the checker then needs its own session lifecycle, retry, records, resume, and visibility — a parallel task system with none of the reuse, and no place to record a verdict that outlives the gate.
- *Several sibling check nodes instead of one group*: more uniform with the rest of the DAG, but each would own a gate and a budget, and two failures with different targets would race into different returns — the target would depend on which child finished first.
- *Run the group's checks sequentially*: a failing script could short-circuit the paid model call, but the decision would then depend on declaration order, and the parallel case is what the host's scheduler already does well.
- *Let a script check classify a cause*: no. A shell returns an exit code and text; asking it to pick a node from a taxonomy either needs a model (then it is a model check) or a brittle convention.
- *Let the verdict name an arbitrary target task*: more flexible, but the model can name a node that does not exist or pick an unrelated ancestor, and routing stops being testable without a provider.
- *Inherit the check's dependencies when a consumer names only the check*: concise, but a check that reviews a whole chain would silently change every consumer's prompt, and an artifact would have two possible owners when aliases differ.
- *Require a check on every node*: a stronger invariant, but it doubles the graph and spends a model call per stage on stages that have never failed.
- *Treat a negative verdict as `failed` and resume*: reuses the failure vocabulary, but buries "the artifact is wrong" in a status that already means "the attempt produced nothing", and loses the back-edge to the node that actually needs to change.
