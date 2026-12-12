# dsh-pipeline

The domain of durable DAG pipelines in the DeepSeek Harness: reusable, versioned task graphs and the Sessions that execute them.

## Catalog

**Template**:
A durable, host-wide definition of a task graph: an identity, a name and description, and an append-only list of versions.
_Avoid_: workflow, job, flow, pipeline (when the stored object is meant)

**Version**:
One immutable snapshot of a template's tasks and defaults; every run pins exactly
one as its root, plus one for each template it references.
_Avoid_: revision, iteration

**Template reference**:
A task that carries no instruction of its own: at run start it contributes
another template version's tasks to the same graph. It buys reuse and version
history, not an execution unit.
_Avoid_: sub-flow, include, child pipeline, sub-pipeline (in the domain; the UI may say it)

**Defaults**:
The runtime settings a version shares with every task that does not override them.
_Avoid_: config, settings (when this layer is meant)

**Archive**:
Retiring a template without destroying it: it keeps every version and run, refuses new runs and versions, and stays hidden until restored.
_Avoid_: delete, remove, retire

## Execution

**Run**:
One execution of a template version with a given set of parameters; it belongs to the Session that started it.
_Avoid_: instance, execution, job

**Task**:
One unit of work in a version: an instruction, its dependencies, an expected
output, and optional runtime settings — or a template reference, which has no
instruction and expands into tasks at run start.
_Avoid_: step, node (a node is only how a task is drawn), job

**Expansion**:
Replacing every template reference in a run's root version with the referenced
version's tasks, under qualified ids — the flat graph the run actually executes.
_Avoid_: inlining, flattening, compilation

**Instance**:
One reference's contribution to an expansion; its path (the reference ids leading
to it) qualifies those tasks' ids and names the splice in the graph.
_Avoid_: sub-run, child, copy

**Qualified id**:
The run's id for a spliced task: `<instance path>.<authored id>`, e.g.
`check.extract`. The prompt still publishes upstream outputs under the authored ids.
_Avoid_: namespaced id, mangled id

**Entry input**:
The data a spliced instance's first tasks receive from the reference's
dependencies, published as `input.entry`: one dependency's text, or an object
keyed by their authored names.
_Avoid_: argument, parameter (the run's `params` are shared by the whole graph)

**Dependency**:
A task that must reach done before another may start.
_Avoid_: prerequisite, blocker

**Child Session**:
The fresh Session created to execute one task. It sees none of the conversation and receives only its instruction, the run parameters, and its upstream tasks' outputs.
_Avoid_: subagent, worker, agent

**Task owner**:
Who is accountable for one node, as the template author wrote it — a name, a
role, a team. Stored verbatim, at most 30 characters, never interpreted by the
host and never sent to the task's child agent.
_Avoid_: assignee, responsible, reviewer (that is the person settling a gate)

**Human gate**:
A property of one task: its work still runs, but the run does not continue past
it until a person approves the output or sends the work back. Absent means the
node releases its dependents by itself.
_Avoid_: approval step, checkpoint, manual stage

**Gate decision**:
The person's settlement of one gate — approve, or send the work back to a named
task with a reason. It is recorded as its own append-only act, not as a state of
the gated task.
_Avoid_: approval (that is the draft review before a durable write), confirmation

**Send back**:
Ending a gate by returning work to an earlier task: the target and every task
downstream of it are reset into a new round.
_Avoid_: rollback, revert, retry (that repeats one task inside a run)

**Check node**:
A node that judges the artifacts it depends on instead of producing one. It runs
one or more checks in parallel and owns the gate its verdicts settle; a passing
group releases its dependents, a rejection sends work back.
_Avoid_: validator, evaluator, gate (that is the decision point, not the node)

**Check**:
One verifier inside a check node: a fresh child Session that judges a rubric
(model check), or a command whose exit status decides (script check). Its output
is a verdict, never an artifact.
_Avoid_: grader, test, rule

**Verdict**:
A check's answer: pass, or a failure classified into one of the causes the check
declares, with a quote the host can find in the artifact. A script check's
verdict is its exit status.
_Avoid_: result, score, output (the verdict is not an output)

**Cause**:
An authored failure label on a model check, carrying what it means and the node
the work goes back to. A cause whose target is null means the failure is real
but cannot be attributed, so a person decides.
_Avoid_: reason, category, error code

**Return budget**:
How many times one check node may send work back automatically before the
decision escalates. Distinct from both the retry budget and the rework round; a
person's send-back does not spend it.
_Avoid_: retries, attempts, rounds

**Escalation**:
A check gate switching from automatic settlement to a person: the budget is
spent, the same failure repeated, or no check could attribute it. The run parks
and the person accepts the rejected work or sends it back.
_Avoid_: fallback, degrade, handoff

**Rework round**:
How many times a task has been sent back and re-run, one-based; a round is not
an attempt, and being sent back does not spend the retry budget.
_Avoid_: iteration, cycle, attempt

**Restored task**:
A task a resumed run did not execute again: it inherits the earlier run's recorded output verbatim, and the run marks it so a reader can tell adopted work from fresh work.
_Avoid_: cached, reused, skipped (that means it never ran)

**Owning Session**:
The Session that started a run, which owns the run's records and is the only Session whose surfaces list it.
_Avoid_: parent Session

**Container Session**:
The Session that parents every task Session of a multi-task run, so the run reads as one entry in the session tree.
_Avoid_: umbrella, group

**Provider**:
A registered backend that creates a task's child Session: an in-process new Session, or an external agent launched over ACP or a command.
_Avoid_: executor, runner, backend

**Runtime**:
The resolved configuration a child Session starts with: provider, model, reasoning effort, output-token cap, and agent preset.
_Avoid_: config, profile

**Attempt**:
One execution of one task: a fresh child Session, its own span, and its own outcome. A task may have several, in order; the task is the unit that eventually settles, the attempt is the unit that can fail.
_Avoid_: try, run (a run is the whole graph), retry (that is the policy, not the execution)

**Retry policy**:
How many attempts a task is allowed and how long to wait between them, authored on the template version's `defaults` or on the task itself.
_Avoid_: backoff (that is one field of it), resilience

**Failure envelope**:
The classified record of one failed attempt: its kind, severity, retryability, message, and the failure that caused it when there is one.
_Avoid_: error (that is the message), report

**Failure kind**:
The small taxonomy of ways an attempt can fail that this host can actually observe — `HARD`, `SILENT`, `CASCADE`, `LOOP` — never a code from a domain the host cannot measure.
_Avoid_: error type, status

**Resume**:
Continuing a terminal run as a new run that re-executes only the tasks that did not finish and adopts every finished task's output as it was.
_Avoid_: retry (that repeats one task inside a run), replay (that would redo finished work), continue

**Run re-entry**:
Rebuilding the scheduler of a run that was holding at a gate when the process
restarted, from the run's own recorded state and under the same run id, so the
gate can still be settled and the finished work is not paid for twice.
_Avoid_: resume (that starts a new run), restart, replay

**Agent preset**:
A named child composition — tools, skills, and prompt sections — that a task's child Session can adopt.
_Avoid_: profile, template

## Authoring

**Draft**:
A proposed template version that is being validated or is awaiting approval; it is staged, and never durable until approved.
_Avoid_: proposal, spec

**Preview**:
The validation-only pass over a draft; it writes nothing and reports every violation at once.
_Avoid_: dry run, check

**Review card**:
The blocking prompt that shows a draft and offers the decision — create or archive — with its own options.
_Avoid_: dialog, modal

**Approval**:
The user's explicit choice of the review card's affirmative option before a durable write; the absence of a review channel is a refusal.
_Avoid_: consent, confirmation

**Update**:
Changing a template's metadata in place while keeping its identity, so every past run stays linked.
_Avoid_: rename, edit

## Reading

**Host catalog**:
The derived, host-wide record of templates and runs that the Pipelines page reads, so work started in any Session is findable.
_Avoid_: index, registry

**Pipelines page**:
The read-only host-wide surface that lists every template and every run as a DAG.
_Avoid_: dashboard

**Session surfaces**:
The header entry and right-sidebar tab that show the runs belonging to one Session.
_Avoid_: panel
