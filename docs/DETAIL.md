![The Pipelines page: a template's task graph beside the run graph of one of its instances, with the Session panel listing each task and its state](preview.svg)

**Pipelines** is a read-only browser over a host-wide catalog of versioned DAG templates and the runs started from them. These surfaces share one vocabulary:

- **The Pipelines page** (sidebar icon, beside the host's own global panels) has a *Templates* tab and an *Instances* tab. An archived template carries a muted **Archived** badge and is hidden unless the toolbar's **Show archived** toggle is on; the search box and that toggle are both Host filters, so the page asks the catalog instead of filtering a list it already holds. A template card opens that template: a version picker, the version drawn as a DAG, a task table (id, dependencies, expected output, per-task provider or model), and every run of it. The Instances tab lists every run on this host with status, progress, start time, and elapsed time; opening one shows the run's DAG with each node's live state, a task table with recorded output, and the run's parameters.
- **The Session surfaces** are the right-sidebar *Pipelines* tab and the `done/total` entry in the Session header. They show the runs that belong to that Session, each as a DAG plus one row per task.
- **The Proposed pipeline tab** is the one surface that appears only while a decision is pending: it draws the draft whose review card is currently open, so a dependency graph can be judged as a graph instead of as a table.

The graph is the shared element. It is laid out in levels — roots first, every edge pointing to a later level — so fan-out and fan-in both read without crossings inside a level. State never relies on colour alone: each node carries a glyph (`○` pending, `◐` running, `⏸` waiting for you, `●` done, `✕` failed, `⤼` skipped) and a localized label, and an edge into a running task animates. A node that has been sent back carries its round (`Round 2`) in the corner: the badge is how a rework shows without a back-edge, which a layered layout cannot draw. The toolbar flips the layout between horizontal and vertical, zooms, goes fullscreen, and exports the graph as a PNG.

![State is never colour alone: each of the six states carries a glyph and a localized label](diagrams/states.en.svg)

Where a run lives, and where you watch it, is the next picture — the left half is inside one Session (header entry, right panel, container Session), the right half is the host-wide catalog. Both are read-only.

![Where a run lives and where you watch it: the Session shows its own runs, the host catalog shows every run](diagrams/surfaces.en.svg)

Nothing here writes. Creating a template, starting a run, and aborting one are agent tools, because a tool call carries the Agent whose Session owns the run — so the browser cannot start work in someone else's conversation. Ask the agent in the conversation:

> Create a pipeline "tech-article": research the topic, write 800 words from the notes, then fact-check the article. Each step depends on the previous one. Run it now.

The agent calls `pipeline_template` (`preview`) first: that step only validates and writes nothing, reporting every problem at once. Once the draft passes, it calls `create` — and the agent cannot commit on its own — the tool **blocks**, hands the rendered draft to you as a review card, and only your **Create** click writes it. It then uses `pipeline_run` (`start`), polls with `get` until the run settles, and reports each task's output. The run appears immediately in the Session panel and on the Pipelines page, drawn from the graph recorded before its first task started.

![One authoring round: preview validates without writing, the review card waits for you, create re-validates and commits, then start and get drive the run](diagrams/authoring.en.svg)


## Reuse: a template reference

A task can reference another template instead of carrying an instruction:

```json
{ "id": "check", "sub_pipeline": { "template_id": "fact-check", "version": 2 }, "depends_on": ["draft"] }
```

When a run starts, that version's tasks are spliced into the same graph under `<reference>.<task>` ids (`check.extract`), the reference node disappears, and the run executes **one flat pipeline**. There is no child run and no second lifecycle.

- The reference's `depends_on` feeds the referenced graph's first tasks; the reference's dependents wait for its last tasks — a fan-in when there are several.
- Those first tasks receive the actual upstream data as `input.entry`: the text of a single dependency, or an object keyed by their authored names when there are several. Inside the spliced graph, every task still sees its own template's upstream ids, so the referenced instruction reads exactly as it does when run alone. The whole graph shares the run's `params`.
- Retry, gates, checks, timeouts, concurrency, resume, and abort are all per node, exactly as if the tasks had been written in the parent. A reference cannot set `retry`, `human`, `owner`, `output`, `checks`, or the runtime fields — declare them on the referenced template's tasks.
- Write `version` to pin it; omit it and the run pins whatever the template serves when it starts. The run records the resolved versions and its entire expansion, so a later version of the referenced template never rewrites what a finished or resumed run did.
- Two uses of the same template are two instances with distinct ids and separate frames. They share the run's parameters; give them different upstream tasks, or run them separately, when they need different inputs.
- Limits: `maxNestedDepth` (3) and `maxExpandedTasks` (128). Cycles, archived targets, and missing versions are refused before the run starts. Conditional routing is out of scope — the expanded graph is static.

## A template is one scenario's SOP

One misreading is common enough to head off here: **a template is one scenario's SOP** — "write the weekly tech digest", "review this batch of contracts". It is the standing sequence for that scenario, reused over and over. A change request is one of exactly three kinds, so tell them apart before acting:

- **Only the input changed** (a new topic, a new article, a new batch): use `pipeline_run`'s `params`, run the same version again, and leave the template alone.
- **The SOP changed** (another step, a different dependency, a rewritten instruction, new `defaults`): that is **the next version of the same template**. Pass `template_id` and go `preview` → `create`; it appends a version, earlier versions stay intact, and a run can still pin `template_version`.
- **The scenario changed** (a different goal and artifact): only then does `create` **without** a `template_id` start a new template.

![Which layer a change belongs to: rerun the same version for a new input, append a version to revise the SOP, create a template only for a different scenario](diagrams/lifecycle.en.svg)

So "don't create a new template" is about the first two cases — it does not mean a template cannot be edited.

### Why preview, then confirm

A template is durable host data: once a version is written, every Session on this machine can run it. So the create is split into two steps, and both live in the tool rather than in prompt discipline:

- **`preview` writes nothing.** It reports structure failures (zod, with paths such as `template.tasks[2].id`), graph failures (duplicate ids, self dependencies, unknown dependencies, cycles), reference failures (unknown or archived targets, missing versions, reference cycles, nesting depth, expanded size), and whether **this host can actually run the graph** (does the provider exist, can it take `model` / `agentPreset`) — all in one answer, as `violations`, `warnings`, and a rendered `markdown` summary. The model can revise and preview as many times as the conversation needs; the catalog stays clean.
- **`create` re-validates, then blocks on a confirmation.** It does not trust the model's claim of an earlier clean preview: it re-runs the whole check against the exact arguments it is about to commit, then asks through `ctx.userQuestions` with a `plan-review` intent whose only options are **Create** and **Keep editing**. Approval means exactly that one label — free text, a multi-select, or the revise option all count as "not yet". Choosing to keep editing comes back to the model as an **error** carrying the user's own feedback, so the only way forward is to revise.
- **Absence of a channel is a refusal.** No `userQuestions` service, a caller that is not a live root Agent, or a dismissed panel all refuse the create instead of allowing it.
- **Archiving runs the same confirmation with different wording.** Archive retires rather than deletes: a recorded run names its template id, so a removed row would leave that reference dangling. Archiving keeps every version and run, hides the template by default, and refuses both new runs (`PIPELINE_TEMPLATE_ARCHIVED`) and new versions until it is restored. Its review uses its **own id and options** (`Archive` / `Cancel`), so an archive's "yes" can never be read as a create's. In the other direction, **unarchiving asks nobody** — restoring access is not the risky direction, and a confirmation there would be pure noise.
- **Renaming is `update`, not `create`.** `update` edits metadata in place and keeps the id, so past runs stay linked. An append that omits `description` keeps the existing one: adding a version must never quietly edit the catalog entry.

The review card also carries a **View graph** button: it opens the *Proposed pipeline* tab in the right sidebar, which draws the draft with the same `DagGraph` the templates page uses. A table reads well for a task list, but dependencies only make sense as a picture — and both show the same staged draft. The draft lives only as long as the confirmation: approval commits it, a decline drops it, and a process restart leaves no half-approved work behind.

## Configuring a pipeline

A pipeline's configuration is **data**: a versioned task graph plus a `defaults` block, stored in the host's template domain and authored by asking the agent. There is no directory of pipeline files to edit — the versioned catalog *is* the configuration, and the template page's **Config** tab is the reader for it. That tab shows the version as copyable JSON (the shape `pipeline_template` accepts) and an effective per-node table.

Because every expanded task runs in its own Session, every task can run on its own model. The four layers resolve in this order, later winning:

| Layer | Set where | Scope |
|---|---|---|
| plugin | the `pipeline` row's `defaultProvider` | every task |
| template | the version's `defaults` | every task of that version |
| task | a task's own `agent` / `model` / `reasoningEffort` / `maxTokens` / `agentPreset` | that node |
| run | `pipeline_run`'s `agent` | every task of that run, provider only |

![Where a node's configuration comes from: plugin → template → task → run, each layer overriding the last, and the resolved values that keep their source tag](diagrams/cascade.en.svg)

A spliced task resolves against **its own template version's** `defaults`; the parent template's defaults do not leak into it, while the run-level provider override still applies to the whole graph. So the usual place to configure a pipeline is its template's `defaults`. Override on a task only where a node genuinely differs; override on a run only to move a whole run onto another provider without editing the template. The Config tab tags each resolved value with the layer that supplied it, so the cascade is visible rather than assumed.

Task composition — tools, skills, prompt sections — is a DSH Agent preset, which is a Cordis plugin row in the profile, not a file. A task selects one with `agentPreset`, and the provider must support it.

## Retry, failure, and resume

A task is the unit that settles; an **attempt** is the unit that can fail. A retry starts a new child Session for the same task — deliberately not a continuation, because the second attempt would otherwise inherit whatever went wrong in the first, and because [ADR 0001](../docs/adr/0001-one-session-per-task.md)'s rule (a task sees its instruction, the run parameters, and its upstream outputs, nothing else) is what makes a task reproducible.

Retry is **opt-in**: `retry` on a task, or on the version's `defaults`, takes `max_attempts`, `backoff_ms`, and `max_backoff_ms`. Spliced tasks carry the policies of the version they came from; a reference itself has no retry, because it has no node to retry. Omitted means one attempt, which is why every template written before this feature behaves exactly as before. The plugin config caps it (`maxTaskAttempts`, `maxRetryBackoffMs`), so a durable template cannot outspend the operator who owns the host. Dependents are skipped once the attempts are exhausted, not after the first failure.

Each failed attempt records a **failure envelope** — `kind`, `severity`, `retryable`, `message`, `attempt`, `observedAt`, `causedBy` — and only four kinds are declared, because only four are observable here ([ADR 0006](adr/0006-classify-only-observable-failures.md)):

| Kind | What the host saw | Retryable |
|---|---|---|
| `HARD` | a missing or unsuitable provider, a stopped child, or a timeout | transient stops and timeouts only |
| `SILENT` | a completion with no text on a task that promised an `output` | yes |
| `CASCADE` | the task never ran: a dependency failed, or the run was aborted | no |
| `LOOP` | the attempts are spent | no |

The status word alone cannot say "tried three times and then gave up" or "skipped because its dependency failed", so the run detail shows the attempt count and the kind — as a label, never as colour alone, and the task detail lists the message and what caused it.

Resume is task-granular over the expanded graph. A terminal run is never reopened: `pipeline_run` `resume` starts a **new run** pinned to the same version and parameters, adopts every `done` task's recorded output verbatim, and dispatches only the rest. Adopted tasks are written `done` with `restored: true`, so carried work reads differently from fresh work, and the new run names its predecessor in `resumedFrom`. A resumed run still draws the template's whole graph from its first moment.

A resume rebuilds the graph from the run's recorded expansion, not from today's catalog: a finished `check.extract` is adopted and a failed `check.verify` is re-dispatched, while the referenced template's current version cannot change the shape of what already ran. The adoption is only sound when the inputs are identical, so a resume refuses a changed `params` or version rather than pairing stale outputs with new inputs; it also refuses a run that already succeeded (that is `start`), a run still live in this process, and a task whose output was never recorded. The outputs come from the owning Session's projection — the untruncated record — because the catalog's 8 000-character clamp is for display only.

Nothing resumes automatically. A restart still closes a `running` row as `aborted` with its unfinished tasks `skipped`; whether to spend the money again is a decision for a person or the agent, not a side effect of starting the host.


## Who owns a node

Every node may declare an `owner`: free text naming the person, role, or team accountable for it, at most 30 characters. The host stores it verbatim — it is never resolved against a user directory, never interpreted, and never passed to the task's child agent, because it is a fact for readers rather than an input to the work.

It shows everywhere a node is read: on the DAG node, in the run detail's task table, in the task detail, in the version diff (setting, changing, or dropping an owner is a change), and in the copyable configuration document. The approval card names it too, because "whose work am I approving" is the first thing a reviewer asks.

An undeclared owner is stated as such rather than left blank: a missing line reads as a failed load, while "No owner declared" reads as a decision the author did not make.

## Human gates and sending work back

A task may declare `human: true`. It still runs in its own child Session — the gate is not a pause inside a task, it is a hold in front of its dependents. When it finishes, the run stops there: the task reads **Awaiting you**, its output is already recorded, and every task after it stays **Pending**. Nothing is executing, so the gate holds no concurrency slot, no model call, and no attempt, and the wait costs nothing however long it lasts.

That node is normally settled by a card in the conversation, not by the model. The card shows the gated task's output and offers two ways forward:

- **Approve and continue** — the dependents start and the run carries on.
- **Send back to *task*** — one option per task the gated node was built from. Pick one, then answer the second question with what should change.

Sending work back resets that task **and every task downstream of it** into a new **round**: outputs cleared, attempt counters zeroed, status back to `Pending`. That is deliberate — everything downstream was derived from the output being replaced, so keeping any of it would let stale work pass a later gate. The rerun's prompt carries an `input.rework` object with the reason, the round, the task it came from, and that task's output as it looked at the moment of the decision.

A round is not an attempt. A retry spends a node's attempt budget; a rework does not touch it.

A run holding at a gate reports **Awaiting you** in the panel, the Pipelines page, and the Session header, and the gate is listed with the tasks it can be sent back to. Approving or sending back updates the same run — this is not a resume, which starts a new one.

If no card could be shown — a profile without the user-questions service, a caller that is not a live root Agent, a panel dismissed before answering — the gate stays **open**. The agent can then pass on your answer with `pipeline_run`'s `approve` or `rework` actions, but nothing is ever released by default. A gate nobody answers keeps the run waiting, which is what a gate is for.

A run parked at a gate survives a restart. The startup repair leaves it alone instead of closing it as `aborted`, and the next decision rebuilds the scheduler from the run's own recorded state under the same run id: finished tasks keep their outputs, the gate still holds, nothing is re-executed. A gated run cannot be resumed, though — resume is for runs that stopped, and a run waiting for you has not.

Each decision is recorded as its own `plugin:dsh-pipeline/gate` row — opened, approved, or returned with the target, the reason, and the tasks it reset — so the history of who sent what back survives every redraw of the graph. The preview warns about a gate with nothing downstream: it is legal, a person may still review it and send work back, but approving it changes nothing.

## Check nodes

A node may declare `checks` instead of `do`: a group of verifiers that judges the artifacts it depends on. It is optional and problem-driven — a check earns its cost only where a model has actually missed a node, or where a wrong artifact would surface much later. A check node cannot set `human`, `output`, or the runtime fields, and cannot be a reference.

The group runs its checks in parallel and settles once. A **model check** is a fresh child Session that receives the rubric, the declared causes, the artifacts, the previous rounds, and the exact JSON shape; it only classifies a failure into a declared cause, never names a node. A **script check** runs a command through the host's shell executor: exit 0 passes, non-zero rejects, and a command that cannot run at all (disabled feature, timeout, sandbox denial) is a mechanical failure rather than a rejection.

All checks must pass before the dependents start. Any rejection returns the work to the target its cause names: that target and everything downstream of it, the check node included, return to `Pending` in a new round. Several failures produce one return, to the target earliest in the graph, carrying every failure's reason and evidence in the rerun's `input.rework`. `max_returns` (default 2, host-capped) bounds the automatic returns; a spent budget, a repeated failure signature, or an unattributable failure parks the run at a human gate on the check node, where a person accepts the rejected work or sends it back without spending the automatic budget.

The verdict is not an artifact. A dependent that depends on a check buys ordering only; its prompt carries the producers it named in `depends_on` itself. A check node cannot depend on another check node, because there would be no artifact to inspect. Whether a stage is one check node with several checks or several check nodes is the author's choice; both run their verifiers in parallel. The preview warns when a consumer reads a checked producer without depending on the check, and when a check node has nothing downstream.

Each check's result is its own `plugin:dsh-pipeline/check` row — index, kind, pass, cause, target, reason, evidence, exit code — kept across the round it belongs to, while the catalog carries the latest result per check for the panel.

## What a run records about itself

A run writes its resolved configuration and its resolved retry policy into its own `plugin:dsh-pipeline/run` record. Both exist for the same reason: a template is edited by appending versions, so a later version can raise a retry budget, remove one, or route a node elsewhere — and none of that may rewrite what an earlier run actually did. The run detail reads those records instead of re-deriving them from the template, which is why an old run still reports the policy it ran under after the template changes.

A task with no authored policy has no entry. That is deliberately the same shape a run recorded before retry existed has, so one absent entry means one thing — "tried once" — rather than two different absences a reader would have to tell apart.

The host catalog mirrors both fields, so the Pipelines page can answer "what did this run actually do" without opening the owning Session. The catalog is a derived copy: deleting it loses no run, and a resume reads the Session log rather than the catalog's clamped copy of a task's output.
