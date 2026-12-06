![The Pipelines page: a template's task graph beside the run graph of one of its instances, with the Session panel listing each task and its state](preview.svg)

**Pipelines** is a read-only browser over a host-wide catalog of versioned DAG templates and the runs started from them. These surfaces share one vocabulary:

- **The Pipelines page** (sidebar icon, beside the host's own global panels) has a *Templates* tab and an *Instances* tab. An archived template carries a muted **Archived** badge and is hidden unless the toolbar's **Show archived** toggle is on; the search box and that toggle are both Host filters, so the page asks the catalog instead of filtering a list it already holds. A template card opens that template: a version picker, the version drawn as a DAG, a task table (id, dependencies, expected output, per-task provider or model), and every run of it. The Instances tab lists every run on this host with status, progress, start time, and elapsed time; opening one shows the run's DAG with each node's live state, a task table with recorded output, and the run's parameters.
- **The Session surfaces** are the right-sidebar *Pipelines* tab and the `done/total` entry in the Session header. They show the runs that belong to that Session, each as a DAG plus one row per task.
- **The Proposed pipeline tab** is the one surface that appears only while a decision is pending: it draws the draft whose review card is currently open, so a dependency graph can be judged as a graph instead of as a table.

The graph is the shared element. It is laid out in levels — roots first, every edge pointing to a later level — so fan-out and fan-in both read without crossings inside a level. State never relies on colour alone: each node carries a glyph (`○` pending, `◐` running, `●` done, `✕` failed, `⤼` skipped) and a localized label, and an edge into a running task animates. The toolbar flips the layout between horizontal and vertical, zooms, goes fullscreen, and exports the graph as a PNG.

![State is never colour alone: each of the five states carries a glyph and a localized label](diagrams/states.en.svg)

Where a run lives, and where you watch it, is the next picture — the left half is inside one Session (header entry, right panel, container Session), the right half is the host-wide catalog. Both are read-only.

![Where a run lives and where you watch it: the Session shows its own runs, the host catalog shows every run](diagrams/surfaces.en.svg)

Nothing here writes. Creating a template, starting a run, and aborting one are agent tools, because a tool call carries the Agent whose Session owns the run — so the browser cannot start work in someone else's conversation. Ask the agent in the conversation:

> Create a pipeline "tech-article": research the topic, write 800 words from the notes, then fact-check the article. Each step depends on the previous one. Run it now.

The agent calls `pipeline_template` (`preview`) first: that step only validates and writes nothing, reporting every problem at once. Once the draft passes, it calls `create` — and the agent cannot commit on its own — the tool **blocks**, hands the rendered draft to you as a review card, and only your **Create** click writes it. It then uses `pipeline_run` (`start`), polls with `get` until the run settles, and reports each task's output. The run appears immediately in the Session panel and on the Pipelines page, drawn from the graph recorded before its first task started.

![One authoring round: preview validates without writing, the review card waits for you, create re-validates and commits, then start and get drive the run](diagrams/authoring.en.svg)

## A template is one scenario's SOP

One misreading is common enough to head off here: **a template is one scenario's SOP** — "write the weekly tech digest", "review this batch of contracts". It is the standing sequence for that scenario, reused over and over. A change request is one of exactly three kinds, so tell them apart before acting:

- **Only the input changed** (a new topic, a new article, a new batch): use `pipeline_run`'s `params`, run the same version again, and leave the template alone.
- **The SOP changed** (another step, a different dependency, a rewritten instruction, new `defaults`): that is **the next version of the same template**. Pass `template_id` and go `preview` → `create`; it appends a version, earlier versions stay intact, and a run can still pin `template_version`.
- **The scenario changed** (a different goal and artifact): only then does `create` **without** a `template_id` start a new template.

![Which layer a change belongs to: rerun the same version for a new input, append a version to revise the SOP, create a template only for a different scenario](diagrams/lifecycle.en.svg)

So "don't create a new template" is about the first two cases — it does not mean a template cannot be edited.

### Why preview, then confirm

A template is durable host data: once a version is written, every Session on this machine can run it. So the create is split into two steps, and both live in the tool rather than in prompt discipline:

- **`preview` writes nothing.** It reports structure failures (zod, with paths such as `template.tasks[2].id`), graph failures (duplicate ids, self dependencies, unknown dependencies, cycles), and whether **this host can actually run the graph** (does the provider exist, can it take `model` / `agentPreset`) — all in one answer, as `violations`, `warnings`, and a rendered `markdown` summary. The model can revise and preview as many times as the conversation needs; the catalog stays clean.
- **`create` re-validates, then blocks on a confirmation.** It does not trust the model's claim of an earlier clean preview: it re-runs the whole check against the exact arguments it is about to commit, then asks through `ctx.userQuestions` with a `plan-review` intent whose only options are **Create** and **Keep editing**. Approval means exactly that one label — free text, a multi-select, or the revise option all count as "not yet". Choosing to keep editing comes back to the model as an **error** carrying the user's own feedback, so the only way forward is to revise.
- **Absence of a channel is a refusal.** No `userQuestions` service, a caller that is not a live root Agent, or a dismissed panel all refuse the create instead of allowing it.
- **Archiving runs the same confirmation with different wording.** Archive retires rather than deletes: a recorded run names its template id, so a removed row would leave that reference dangling. Archiving keeps every version and run, hides the template by default, and refuses both new runs (`PIPELINE_TEMPLATE_ARCHIVED`) and new versions until it is restored. Its review uses its **own id and options** (`Archive` / `Cancel`), so an archive's "yes" can never be read as a create's. In the other direction, **unarchiving asks nobody** — restoring access is not the risky direction, and a confirmation there would be pure noise.
- **Renaming is `update`, not `create`.** `update` edits metadata in place and keeps the id, so past runs stay linked. An append that omits `description` keeps the existing one: adding a version must never quietly edit the catalog entry.

The review card also carries a **View graph** button: it opens the *Proposed pipeline* tab in the right sidebar, which draws the draft with the same `DagGraph` the templates page uses. A table reads well for a task list, but dependencies only make sense as a picture — and both show the same staged draft. The draft lives only as long as the confirmation: approval commits it, a decline drops it, and a process restart leaves no half-approved work behind.

## Configuring a pipeline

A pipeline's configuration is **data**: a versioned task graph plus a `defaults` block, stored in the host's template domain and authored by asking the agent. There is no directory of pipeline files to edit — the versioned catalog *is* the configuration, and the template page's **Config** tab is the reader for it. That tab shows the version as copyable JSON (the shape `pipeline_template` accepts) and an effective per-node table.

Because every task runs in its own Session, every task can run on its own model. The four layers resolve in this order, later winning:

| Layer | Set where | Scope |
|---|---|---|
| plugin | the `pipeline` row's `defaultProvider` | every task |
| template | the version's `defaults` | every task of that version |
| task | a task's own `agent` / `model` / `reasoningEffort` / `maxTokens` / `agentPreset` | that node |
| run | `pipeline_run`'s `agent` | every task of that run, provider only |

![Where a node's configuration comes from: plugin → template → task → run, each layer overriding the last, and the resolved values that keep their source tag](diagrams/cascade.en.svg)

So the usual place to configure a pipeline is its template's `defaults`. Override on a task only where a node genuinely differs; override on a run only to move a whole run onto another provider without editing the template. The Config tab tags each resolved value with the layer that supplied it, so the cascade is visible rather than assumed.

Task composition — tools, skills, prompt sections — is a DSH Agent preset, which is a Cordis plugin row in the profile, not a file. A task selects one with `agentPreset`, and the provider must support it.
