# dsh-pipeline

English | [简体中文](README.zh-CN.md)

Durable DAG orchestration for the DeepSeek Harness. Every step of a versioned pipeline template runs in its own Session, and run state is owned by the Session that started the run.

## Background

dsh-pipeline is the DeepSeek Harness port of [harness_framework](https://github.com/wenxueliu/harness_framework): the same model of versioned templates, instances (runs), and tasks with dependency scheduling, where every task is an independent Session.

Execution is what differs. harness_framework launches Codex or Claude Code over ACP or a command and collects the result; here a task selects a Session provider registered on the host. `spawn` creates a plain new in-process Session, while ACP-backed providers such as `acp`, `codex`, and `claude-code` launch an external agent and return its text. A task's Session inherits the caller's model unless the task sets `model`.

## Install

There are two audiences, and the steps differ. **Using the plugin** needs no checkout and no `pnpm install`: you add the bundle to your profile from the plugin entry in the Web UI or one `dsh plugin` command. **Working on the plugin** means building this repository, which the [Development](#development) section covers.

Either way the bundle patch adds two rows: `pipeline` (the `ctx.pipelines` service) and `pipeline-tools` (the two model-facing tools). Requires a released `dsh >= 0.2.2-rc.3 < 0.3.0`.

### Use it: install through the plugin entry

Open `dsh web` and select **Plugins** in the sidebar. **Add plugin** opens a dialog that takes a package name, a Git repository, or a local directory.

Paste this Git address:

```text
https://github.com/wenxueliu/dsh-pipeline
```

Then:

1. **Install**. pnpm fetches the repository and runs the package's `prepare` script, which builds `lib/` for you — this is why no manual build is needed.
2. If the dialog stops with **"…has install scripts that pnpm did not run"**, click **Allow these scripts and retry**. pnpm 11 blocks build scripts until you allow them; this stop is expected on a first install, not a failure. The grant is recorded against that exact commit, so **installing a later version asks once more** — allow it again then.
3. **Enable now** — the bundle is installed but switched off until you do.
4. **Restart `dsh web`.** The browser bundle reloads on the next page load, but the host half is cached for the life of the process, so the two tools and its host routes only appear after a restart.

Then check it loaded: ask the agent **"list the pipelines"**. It calls `pipeline_template` with `action: "list"` and returns an empty catalog. A **Pipelines** entry also appears in the sidebar.

> Do **not** install by package name. The `dsh-pipeline` name on npm belongs to an unrelated package ("deal stages and forecasts"), so `pnpm add dsh-pipeline` installs someone else's code. Use the Git address or a local directory.

The same install from a terminal, using the profile you boot with (for `dsh web` that is `web`):

```sh
dsh plugin --profile web add https://github.com/wenxueliu/dsh-pipeline
```

A blocked build also stops this command, and pnpm prints the exact key to add under `allowBuilds` in the profile's `pnpm-workspace.yaml`. Copy it verbatim — it names the downloaded tarball at one commit, for example `dsh-pipeline@https://codeload.github.com/wenxueliu/dsh-pipeline/tar.gz/<sha>`, so a bare package name, a wildcard, or the `github:` spec you typed will not match, and a new release needs its own key.

### Work on it: build the checkout

`lib/` is a build artifact and is not tracked. Working on the plugin costs two commands (and a rebuild after pulling):

```sh
pnpm install
pnpm build
```

Then point a profile at the checkout:

```sh
cd services/deepseek-harness
pnpm dsh plugin --profile <profile> add ../dsh-pipeline
```

That records a `link:` dependency, so the profile loads the checkout in place and picks up a rebuild on the next restart without reinstalling. The trade-off is that `lib/` must exist before the profile boots: a Git install that skips `prepare` — or a checkout you never built — leaves a package whose entry points are missing, and the profile reports a module-not-found for it.

## Using it

**The UI is read-only.** There is no authoring form and no run button: creating a template and starting, polling, or aborting a run all happen by asking the agent in conversation, and it calls the two tools itself. The browser half is a **catalog view** — the Pipelines page (templates and their runs as DAGs) plus the Session panel and header entry. See [Web UI](#web-ui).

The one thing you do click is the **approval of a new template**: the agent cannot commit one on its own, so a create stops and waits for you on a review card. That card is the only writing control the browser offers, and it grants or refuses an action the agent proposed — it never authors one.

### Thirty-second start

Paste this into the conversation (verified end to end here; it finished in about 5 seconds):

> Create a pipeline "demo": step one says in one sentence that the run works; step two rewrites that sentence and prints it, depending on step one. Run it as soon as it exists.

The agent then does five things:

1. `pipeline_template` (`preview`) → validates the draft and writes nothing; you see any `violations` before a single row exists
2. **A review card appears** with the rendered draft; you click **Create** (or **Keep editing**, which sends the draft back with your feedback)
3. `pipeline_template` (`create`) → commits it and returns a template id such as `tpl-3e3fb3566297`
4. `pipeline_run` (`start`) → returns a `run_id` immediately; tasks run in the background
5. `pipeline_run` (`get`) → polls until `succeeded` / `failed`, then reads each task's `output` back to you

![One authoring round: preview validates without writing, the review card waits for you, create re-validates and commits, then start and get drive the run](docs/diagrams/authoring.en.svg)

Three things then appear in the UI: a **`2/2` progress entry in the top-right of the Session header**; the **"Pipelines" tab in the right sidebar**, where the run draws as a DAG with each task's state, duration, and output; and the run also shows up on the **Pipelines page** under Instances, next to its template under Templates.

### Where templates are saved

Templates are not stored in a Session; they live in the **host-level** storage domain:

```
~/.dsh/storages/dsh_pipeline_templates.json
```

So:

- **Templates are reused across Sessions and projects.** A pipeline created in Session A runs from Session B by asking for it there — no need to recreate it.
- **A run's Sessions form one family.** A run of more than one task gets a container Session that parents every task, so it appears in the session tree as one expandable entry (`pipeline run-xxx · template vN`) with the tasks underneath. A single-task run skips the container: one child under the root already reads unambiguously.
- **Runs belong to their Session, but the catalog is host-wide.** Only the owning Session's header and sidebar panel show a run's live progress through the projection, and `listRuns` never sees another Session's runs. The **Pipelines page** lists runs from every Session, read from a derived host catalog, so you can find work started anywhere. To run the same template elsewhere, `start` it again from that Session.
- To see what exists, ask the agent to list the templates; it calls `pipeline_template` with `action: "list"`.
- To change only the **name or description**, use `update` rather than `create`: it edits the metadata in place and keeps the id, so past runs stay linked to the same template. Renaming through `create` would add a version whose task graph never changed.
- An append that omits `description` **keeps the existing one**; adding a version should never quietly edit the catalog entry.
- **An unapproved draft is not stored anywhere durable.** It is staged per Session only while its review card is open, so a restart during the review means asking the agent to preview again.

### A template is one scenario's SOP

The storage notes above invite one misreading, so state it plainly: **a template is one scenario's SOP** — "write the weekly tech digest", "review this batch of contracts", "publish one article". It is the standing sequence for that scenario, reused over and over. A change request is one of exactly three kinds, so tell them apart before acting:

- **The input changed** (a new topic, a new article, a new batch). That is `pipeline_run`'s `params`; the template is not touched, and the same version runs again.
- **The SOP changed** (another step, a different dependency, a rewritten instruction, a new `defaults`). That is **the next version of the same template** — adjusting the SOP. Pass the original `template_id`, `preview`, then `create`: it appends a version, earlier versions stay intact, and a run can still pin `template_version`. The review card names the version it would become (`v3`, currently serving `v2`).
- **The scenario changed** (a different goal and a different artifact, with no relationship that makes either SOP replace the other). Only now is `create` **without a `template_id`** right.

![Which layer the change belongs to: rerun the same version for new inputs, append a version to revise the SOP, create a template only for a different scenario](docs/diagrams/lifecycle.en.svg)

So "don't create a new template" covers the **first two cases only** — it means "don't duplicate a template just to change an input or adjust one step", not "a template cannot be edited". Folding a SOP change into `params` makes one template behave according to whatever the caller passes; duplicating it into `tpl-2` scatters one scenario across templates nobody can tell apart, and past runs stop being findable through the template they came from.


### Reusing a sequence: a template reference

A task can reference another template version instead of carrying its own instruction:

```json
{ "id": "check", "sub_pipeline": { "template_id": "fact-check", "version": 2 }, "depends_on": ["draft"] }
```

At run start the referenced tasks are spliced into the same graph under `<reference>.<task>` ids, and the run executes **one flat pipeline** — no child run, no second lifecycle. The reference's dependencies feed the spliced graph's first tasks; the reference's dependents wait for its last tasks. Those first tasks receive the actual upstream outputs as `input.entry`, while every spliced task still reads its own template's upstream ids, so the reused instruction does not have to know the caller's graph. The whole graph shares the run's `params`.

`retry`, `human`, `owner`, `output`, and the runtime fields cannot be set on a reference: declare them on the referenced template's tasks. Omit `version` to pin whatever the target serves when the run starts; the run records the resolved versions and its entire expansion, so later versions never rewrite what a finished or resumed run did. The host bounds the composition with `maxNestedDepth` (3) and `maxExpandedTasks` (128); cycles, archived targets, and missing versions are refused before the run starts. See [ADR 0008](docs/adr/0008-a-reference-is-expanded-when-the-run-starts.md).

### A real example

Create a three-step article pipeline (once; it stays available afterwards):

> Create a pipeline "tech-article": research liquid-cooling data centers, write an 800-word article from it, then fact-check the article. Each step depends on the previous one.

The agent calls `pipeline_template` with these `tasks`:

```json
[
  { "id": "research", "do": "Research liquid-cooling data centers; return a bullet list of findings", "output": "research notes" },
  { "id": "draft", "do": "Write an 800-word article from the research notes", "depends_on": ["research"], "output": "article draft" },
  { "id": "factcheck", "do": "Fact-check the article and list any wrong claims", "depends_on": ["draft"], "output": "issue list" }
]
```

After that, every new article is a run, not a new template, with that run's inputs passed as `params`:

> Run the tech-article pipeline with params `{ "topic": "liquid-cooling data centers" }`.

### Three ways to watch progress

| Where | How | What you see |
|---|---|---|
| In conversation | Ask "how is the pipeline going?" | The agent reads `pipeline_run` `get` and reports each task's status and output |
| Session header | Click the `2/3` entry at the top right | Opens the sidebar panel; the second button jumps to the Pipelines page |
| Sidebar panel | The "Pipelines" tab, newest run first | Per run: `template vN`, status, `done/total`, elapsed, and its **DAG**; per task: status glyph, title, duration, error, output behind a disclosure |
| Pipelines page | The sidebar's Pipelines icon | Every template as a DAG with its versions, and every run as a DAG with live state, task table, and parameters |

To stop mid-run, say "abort that run". The agent calls `pipeline_run` with `action: "abort"`; remaining tasks are recorded as skipped.

### Worth knowing

- Every task runs in **its own new Session**, which sees none of your conversation with the main agent. Write each task's `do` as a complete, self-contained instruction; the child gets only `do`, the run `params`, and its upstream tasks' outputs.
- Tasks are wired by `depends_on`. When one fails, its transitive dependents are skipped and the run is recorded as `failed` — after its attempts are spent, if it has a `retry` policy. A run that stopped with unfinished tasks can be **resumed** as a new run that keeps the finished ones.
- Provider failures (`PIPELINE_PROVIDER_UNAVAILABLE`, `PIPELINE_CAPABILITY_UNAVAILABLE`) are raised at **create** time now — `preview` reports them and `create` refuses — so a template no run could start never reaches the catalog. They are re-checked when a run starts, since a provider can disappear afterwards; see the next section.

## Configuration

There are two layers of configuration, and it is worth knowing which is which before choosing where to put a value.

### Where a pipeline's configuration lives

**A pipeline's own configuration is data, not a file on disk.** A template is a versioned task graph stored in the host's `dsh_pipeline_templates` storage domain; its version carries the task list plus a `defaults` block. You author it by asking the agent (`pipeline_template`), and you read it on the template page's **Config** tab. There is deliberately no directory of pipeline YAML files: a file on disk would need its own loader, its own validation, its own reload story, and a second source of truth next to the versioned catalog the UI already shows.

**The plugin's own knobs** are the `pipeline` row in `cordis.yml`:

| field | default | meaning |
|---|---|---|
| `defaultProvider` | `spawn` | Session provider for tasks that set neither `agent` nor a template default |
| `maxConcurrentTasks` | `4` | Tasks executing at once |
| `taskTimeoutMs` | `7_200_000` | Per-attempt wall-clock limit |
| `maxTaskAttempts` | `5` | Ceiling on a template's `retry.max_attempts`; a template may ask for fewer, never more |
| `maxRetryBackoffMs` | `30_000` | Ceiling on any single retry wait |

**A task's child composition** is a third thing, and DSH owns it: an Agent preset is a Cordis plugin row (`@deepseek-ai/dsh-agent-preset`), declared through a bundle patch and installed with `plugin_manager`. The preset registry scans no directory and accepts no preset path — a preset is a declaration in the profile, not a file. A task names one with `agentPreset`.

### How a task resolves its configuration

Each task's child Session is started from four layers, and a value from a later layer wins:

| Layer | Set where | Scope |
|---|---|---|
| 1. plugin | the `pipeline` row's `defaultProvider` | every task on the host |
| 2. template | the version's `defaults` block | every task of that template version |
| 3. task | a task's own `agent`, `model`, `reasoningEffort`, `maxTokens`, `agentPreset` | that node |
| 4. run | `pipeline_run`'s `agent` | every task of that run, provider only |

![Where a node's configuration comes from: plugin → template → task → run, each layer overriding the last, and the resolved values that keep their source tag](docs/diagrams/cascade.en.svg)

So the answer to "where do I configure this pipeline" is usually **the template's `defaults` block**, because that is the layer shared by a template's nodes and versioned with them. Use a task override only where a node genuinely differs — a cheap model for triage, a strong one for the draft. Use the run override to move a whole run onto another provider without editing the template.

Provider cascades through all four layers; the other knobs cascade through layers 2 and 3 only. A run cannot move every node onto one model, because a template that deliberately routes different nodes to different models would silently lose that routing.

Every resolved field keeps its provenance, and the template page's **Config** tab shows it per node: the effective value plus which layer supplied it. That tab also shows the template version as the copyable JSON `pipeline_template` accepts.

A template may name a provider/model/preset combination the host cannot honour; that is checked when the draft is previewed and created (`PIPELINE_PROVIDER_UNAVAILABLE`, `PIPELINE_CAPABILITY_UNAVAILABLE`), and again before any task starts, because the registry can change in between. It cannot, however, know whether a *model id* is callable on the provider's wire API — that failure surfaces on the task, whose `error` now carries the provider's own message (for example "model X must be called via /provider/v1/messages").

## Retries, failures, and resuming a run

These three share one state model, so they read together:

- a **task** may be *attempted* more than once;
- each attempt that fails carries a classified **failure envelope**;
- a **resume** finishes a terminal run as a new run over the tasks that already finished.

### Retry is a policy you opt into

A task is tried once unless something asks for more. `retry` takes `max_attempts`, `backoff_ms`, and `max_backoff_ms`, and it may sit on one task or on the version's `defaults` for every node:

```sh
pipeline_template { "action": "preview", "name": "digest",
  "defaults": { "retry": { "max_attempts": 2, "backoff_ms": 2000 } },
  "tasks": [
    { "id": "fetch", "do": "Fetch the feed", "retry": { "max_attempts": 4 } },
    { "id": "write", "do": "Write the digest", "depends_on": ["fetch"] }
  ] }
```

Omitted means one attempt, which is why every template written before retry existed behaves exactly as it did. The plugin config is a **ceiling**, not a default (`maxTaskAttempts`, `maxRetryBackoffMs`): a durable template cannot spend more of the operator's budget than the operator allowed.

A retry starts a **fresh child Session**, deliberately. Continuing the failed Session would let the second attempt inherit whatever went wrong in the first, and it would break the rule that makes tasks reproducible: a task sees its instruction, the run parameters, and its upstream outputs — nothing else. The price is that a retry cannot recover work in place; if a node must do that, split it into two tasks.

The wait is exponential from `backoff_ms`, capped by `max_backoff_ms`, with no jitter — an operator can predict what a flaky node costs. A task waiting out a backoff keeps its concurrency slot, so a burst of retries cannot overrun `maxConcurrentTasks` once their timers fire together. Dependents are skipped **after** the attempts are exhausted, not after the first failure.

### A failure is classified, not just stringified

Every failed attempt records an envelope: `kind`, `severity`, `retryable`, `message`, `attempt`, `observedAt`, and `causedBy`. Only four kinds are declared, because those are the four this host can actually observe ([ADR 0006](docs/adr/0006-classify-only-observable-failures.md)):

| Kind | What the host saw | Retryable |
|---|---|---|
| `HARD` | the provider is missing or cannot honour the runtime; the activation or the child stopped with an error; the attempt timed out | only for a transient stop or a timeout — never for a runtime this host cannot run |
| `SILENT` | the child completed without producing any text, on a task that declared an `output` | yes |
| `CASCADE` | the task never ran: a dependency failed, or the run was aborted | no |
| `LOOP` | the task used up its attempts | no — this is the budget speaking |

`SILENT` only applies when the task promised an artifact. A task whose point is a side effect — write a file, post a comment — legitimately says nothing, and calling that a failure would fail correct runs.

harness_framework's `PARTIAL`, `CONTRADICTION`, and `CONTEXT` are **not** ported: a fan-out, a second output to compare, and a context-window gate do not exist here, so those names would be guesses. The retry policy reads `retryable` from the envelope rather than parsing messages, so a classification mistake is a policy bug, not a wording bug.

### Resume finishes the run, as a new run

A run that stopped with unfinished tasks — `failed`, `aborted`, or `interrupted` by a restart — is closed; its terminal record is final. So `resume` starts a **new run** pinned to the same version and parameters, adopts every `done` task's recorded output verbatim, and dispatches only the rest:

```sh
pipeline_run { "action": "get", "run_id": "run-abc123" }      # failed: "draft" failed, "research" done
pipeline_run { "action": "resume", "run_id": "run-abc123" }   # new run, adopted "research"
```

The checkpoint is the task boundary, not a cursor inside a task: the only state that crosses a run boundary without changing what a task means is the output it published. Adopted tasks are recorded `done` with `restored: true`, so a reader can tell carried work from fresh work, and the new run names its predecessor in `resumedFrom`.

The resumed outputs come from the owning Session's projection — the untruncated record. The catalog's 8 000-character clamp is for display and is never a resume source. A resume is refused for: a run still live in this process; a `succeeded` run (that is `start`); a different `params` or version (a changed input would silently invalidate the adopted outputs); a template that was archived meanwhile; and tasks outside the projection's window. **Nothing resumes automatically** — a restart still closes a `running` row as `aborted`, and whether to spend the money again is yours.

### A human gate stops the run for a person, and can send work back

A node may declare `human: true`. The node still runs in its own child Session — the gate is not a pause inside a task but a hold in front of its dependents. When it finishes, the run stops there: the task reads **Awaiting you**, its output is already recorded, and every task after it stays pending.

```sh
pipeline_template { "action": "preview", "name": "design-chain", ...
  "tasks": [
    { "id": "architecture", "do": "Write the architecture" },
    { "id": "design-review", "do": "Review it", "depends_on": ["architecture"] },
    { "id": "implementation-design", "do": "Write the implementation design", "depends_on": ["design-review"], "human": true },
    { "id": "implementation", "do": "Implement it", "depends_on": ["implementation-design"] } ] }
```

The gate is normally settled by a card in the conversation, not by the model: it shows the gated task's output and offers **Approve and continue**, or **Send back to *task*** — one option per node the gated task was built from — plus a second question for the reason. The answer lands directly on the scheduler; the model is not asked and cannot decide on the user's behalf.

Sending work back resets that task **and every task downstream of it** into a new **round**: outputs cleared, attempt counters zeroed, status back to pending. Everything downstream was derived from the output being replaced, so keeping any of it would let stale work pass a later gate. The rerun receives the reason, the round, and the gated task's output as the person saw it:

```json
{ "do": "...", "input": { "params": { }, "upstream": { }, "rework": {
  "round": 2, "sentBackFrom": "implementation-design",
  "feedback": "the capacity table assumes the old concurrency model",
  "finding": "…the gated task's output at that moment…" } }, "output": "..." }
```

A round is not an attempt: a retry spends the node's attempt budget, a send-back does not touch it. A run holding at a gate reports `awaiting_human` and lists its `gates` with each gate's `targets`, so a card that could not be shown can still be settled through the tools:

```sh
pipeline_run { "action": "approve", "run_id": "run-abc123", "task_id": "implementation-design" }
pipeline_run { "action": "rework", "run_id": "run-abc123", "task_id": "implementation-design",
               "target": "architecture", "feedback": "the capacity table is wrong" }
```

A gate holds no concurrency slot, no model call, and no attempt, so waiting costs nothing however long it takes — and it survives a restart: the startup repair leaves a parked run alone, and the next decision rebuilds the scheduler from the run's own recorded state under the same run id, with finished tasks replayed and nothing re-executed. A gated run cannot be resumed, because it has not stopped.

If no card could be shown — no `userQuestions` service, a caller that is not a live root agent, a dismissed panel — the gate stays **open**. Nothing is ever released by default.

Set these on the `pipeline` row in `cordis.yml`. Providers named in a template must be registered on the host, otherwise `startRun` fails with `PIPELINE_PROVIDER_UNAVAILABLE` before any task starts. `defaultProvider` names that registered Session provider: `spawn` is the plain new-Session backend, while ACP-backed providers launch an external agent (Codex, Claude Code) and exchange text. Naming `model` on a provider without model support fails with `PIPELINE_CAPABILITY_UNAVAILABLE`.

### A check node judges its inputs, and can send work back

A check node produces nothing; it judges what another node produced, through a group of **parallel** verifiers instead of a person. The design record is [ADR 0009](docs/adr/0009-a-check-node-runs-its-checks-in-parallel.md).

```json
{ "id": "verify-implementation", "depends_on": ["implementation"],
  "checks": [
    { "kind": "script", "run": "pnpm test",
      "on_fail": { "target": "implementation", "reason": "the test suite fails" } },
    { "kind": "model", "agent": "anthropic", "model": "claude-…",
      "rubric": "Judge whether the implementation is complete.",
      "causes": [
        { "id": "implementation-bug", "when": "the code itself is wrong", "target": "implementation" },
        { "id": "design-gap", "when": "the design omitted what the code needed", "target": "architecture" } ] } ],
  "max_returns": 2 }
```

- A **`model` check** runs in its own fresh child Session and sees only the rubric, the declared causes, the artifacts under review, and the previous rounds. It only **classifies** a failure into a declared `cause`; the route is authored, never chosen by the model.
- A **`script` check** runs a command through the host's shell executor: exit 0 passes, non-zero rejects. A command that cannot run (spawn failure, timeout, sandbox denial) is a **mechanical failure**, not a rejection — it is not evidence about the work.
- The group shares one gate. All checks must pass before dependents start; any failure returns the work to the target its cause names, resetting that target and everything downstream — the check node included — into a new round, so a rerun must pass every check again.
- Several failures produce one return, to the target earliest in the graph, with every failing check's evidence in `input.rework`.
- When `max_returns` (default 2, host-capped) is spent, the same failure signature repeats after a rerun, or a failure cannot be attributed (no `target`), the run parks at a **human gate**: the person accepts the rejected work or sends it back, and their decision does not spend the automatic budget.
- **The verdict is not data.** Downstream tasks read only the producers named in `depends_on`; depending on a check buys ordering, nothing else. A check node therefore cannot depend on another check node — there would be no artifact to inspect. Whether one stage gets a single check node with several checks or several check nodes is the author's choice; in either case the verifiers run in parallel.

Checks are **optional and problem-driven**: nothing requires one on every node, and a check earns its cost only where a model has actually missed a node or where a wrong artifact would surface much later. A model check may use the same model as the node it judges — independence comes from the fresh Session and the absent context, not from the model id. `script` checks need the host's explicit opt-in (`allowScriptChecks`, off by default); a template with one is refused at preview when they are disabled.

## Tools

`pipeline_template` — `preview` / `create` / `list` / `get` / `update` / `archive` / `unarchive`. **Authoring is two steps**: `preview` only validates and writes nothing, returning every `violation` at once (path-qualified, e.g. `tasks[2].depends_on[0]: unknown task "reserch" (did you mean "research"?)`), non-blocking `warnings`, and a rendered `markdown` summary; `create` re-validates the same arguments, then **blocks** until the user approves on a review card — choosing "Keep editing" returns their feedback to the model as an error. With no `userQuestions` service, or a caller that is not a live root agent, the create is refused rather than allowed. A create without `template_id` starts a new template; with `template_id` it appends a version and leaves earlier versions intact. Validation rejects empty task lists, duplicate ids, unknown or self dependencies, cycles, and any provider/preset combination this host cannot run.

The catalog is manageable without leaving the conversation:

- **`list` takes a filter** — `query` matches name, description, or id, and `include_archived` widens it. The Pipelines page's search box and "Show archived" toggle drive the same two filters over the route, so the client and the model agree on what "listed" means.
- **`archive` retires a template instead of deleting it.** A recorded run names its template, so a removed row would leave that reference dangling; archiving keeps every version and every run readable, hides the template from `list` by default, and refuses both new runs and new versions until it is restored. It needs the same blocking confirmation a create does. `unarchive` restores it and asks nobody, because restoring access is never the risky direction.
- **`update` changes metadata only** — name and description, keeping the id so every run stays linked. An empty `description` clears the field. The task graph is immutable per version: changing it is not an update but a new version, which is exactly the append path. A template the model would otherwise silently rename or retire is never touched without that review.

`pipeline_run` — `start` / `get` / `list` / `resume` / `abort` / `delete` / `approve` / `rework`. `start` returns immediately with the run id; tasks keep running in the background, so the model polls `get` until the status is `succeeded`, `failed`, `aborted`, `interrupted`, or `awaiting_human`. A task's `output` and `error` appear in the same result, along with its `attempts`, its `round`, and its `failure` envelope. `resume` continues a terminal run as a new one; `approve` and `rework` settle a human gate when no card could be shown (see below).

Each task prompt is JSON shaped like harness_framework's:

```json
{ "do": "...", "input": { "params": { }, "upstream": { "<taskId>": "<output>" } }, "output": "..." }
```

A task sent back to also receives `input.rework` — the round, the task the decision came from, the person's reason, and that task's output at the moment of the decision. Nothing else about the prompt changes, so a template that never uses a gate keeps exactly the prompt it always had.

A task may carry its own runtime configuration — `agent`, `model`, `reasoning_effort`, `max_tokens`, `agent_preset`, `retry`, and the `human` gate flag — and a create may carry a `defaults` object with the same fields minus `agent` and `human`. Any task may also declare an `owner` (at most 30 characters): free text naming who is accountable for that node. It is stored verbatim, shown on the graph and in every task table, and never sent to the task's child agent. Every field is optional; see [how a task resolves its configuration](#how-a-task-resolves-its-configuration) for what an omitted field falls back to. Because each task runs in its own Session, two nodes of one template can run on two different models.

## State

Templates live in the `dsh_pipeline_templates` storage domain (`ctx.storageDomain`, format v4, reading v1–v3 rows), persisted as `$DSH_HOME/storages/dsh_pipeline_templates.json`, so they survive Sessions and are shared by every Session on the host. v3 added the lifecycle fields (`archived`, `updatedAt`) and v4 the optional `retry` policy on tasks and defaults, so an older row reads unchanged. Deleting that file clears every template — including archived ones, which is the one operation archiving cannot undo.

A run records its **resolved per-task configuration** in its own `plugin:dsh-pipeline/run` record, so the run stays reproducible from its own log even after the template gains a newer version with different routing. It records the **resolved retry policy** the same way: raising or removing a policy in a later version cannot rewrite what an earlier run actually did, and the run detail's Retry column reads that record rather than re-deriving it. A task that authored no policy has no entry, which is also how rows written before the policy existed read — both mean "tried once".

Runs are appended to the owning Session's log as `plugin:dsh-pipeline/run`, `/task`, and `/status` records, and rebuilt by the `pipeline` Session projection. A run belongs to the Session that started it; `listRuns` never sees another Session's runs. The projection retains the newest 50 runs per Session.

## Web UI

The package ships a browser half (`exports["./client"]`, declared through `dsh.client`), so `dsh web` picks it up with no change to the harness or the profile's patch. There are two surfaces: a **Pipelines page** for the host-wide catalog, and **Session surfaces** for the runs of one conversation.

![Where a run lives and where you watch it: the Session shows its own runs, the host catalog shows every run, and both are read-only](docs/diagrams/surfaces.en.svg)

### The Pipelines page

A first-class main panel (sidebar icon, order 20, beside the host's own global panels), read-only, with two tabs:

**Templates** — one card per template: name, id, description, current version, task count, version count, and a small strip of its nodes. Clicking a card opens the template:

- a **version picker**, so any version ever committed can be inspected;
- three views of that version: its **DAG** (see below), its **Config** tab, and a **Changes** tab diffing two versions;
- a task table: id, dependencies, expected output, and any per-task provider or model;
- every run of that template, with status, progress, start time, elapsed time, and a jump to the owning Session.

The **Config** tab is the answer to "what is this pipeline actually configured to do, and where does each value come from":

- the version as a **copyable JSON document** — the same shape `pipeline_template` accepts, so it can be edited and appended as a new version;
- an **effective per-node table**: for every node, each runtime field's resolved value and a tag naming the layer that supplied it (`plugin default`, `template`, `task`);
- a **retry section**: each node's effective attempt budget and wait, the layer it came from, and the host's ceiling beside it, so a shortened policy is visible rather than surprising;
- the **resolution order** spelled out, so the cascade is not folklore.

The page recomputes the resolution client-side, so it works for a version that has never run; a run's own stored configuration is read from the catalog for the run detail.

The **Changes** tab answers "what did appending this version change?". Two pickers choose the versions; the result groups tasks into added, removed, and changed, and every changed task lists its differing fields as before → after, with an explicit `∅` for a value that was unset. The version-level `defaults` block is diffed separately, because a change there moves every node at once. The comparison is a pure function (`src/diff.ts`), so it is tested without a DOM and applies to versions that never ran.

**Instances** — every run on this host, newest first: run id, session, template and version, status, `done/total` with a progress meter, start time, elapsed time, and two actions (open the run, open its session). A status chip row filters the table.

Clicking a run opens it:

- status, progress, elapsed time, session id;
- the **run DAG**, each node coloured and glyph-marked by its live state;
- a task table with each task's **runtime** (the provider and the model, preset, and knobs it actually started with), its **retry policy** as the run resolved it, its dependencies, error, and recorded output behind a disclosure; a task that took more than one attempt, or that a resumed run carried over, says so beside its status, and the attempt count names the budget when the run recorded one (`attempt 2 of 3`) and omits it when it did not;
- a **task detail** for any node you select on the graph: its status, attempts, duration and start time, the child Session that ran it (clickable), the runtime it started with, the instruction and expected output from the template version, its dependencies as links to the sibling tasks, and its recorded output or error. A failed task also shows its failure kind, whether it was retryable, and what caused it — the underlying task when it is a `CASCADE`, the last attempt when it is a `LOOP`;
- the run's `params` as JSON.

The runtime column reads the resolution the run recorded with itself, so it stays truthful after the template gains a version with different routing. A row recorded before resolutions existed falls back to the fields the catalog kept, and shows `—` where nothing was recorded rather than inventing a value. The task detail follows the same rule: a field the catalog never recorded reads as unset, and an instruction is reported unavailable when the template it came from has been deleted.

A run links back to the template it came from — the template name in the list and an action on the run detail — and the template links forward to each of its runs, so the catalog is walkable in both directions. A run started by a resume also links back to the run it continued.

### The DAG

Both a template version and a run are drawn as a layered dependency graph:

- **Layered layout** — roots on the first level, every edge pointing to a later level, so the picture reads left-to-right (or top-to-bottom) with no crossings inside a level. Fan-out and fan-in both render.
- **State is never colour alone** — every node carries a glyph (`○` pending, `◐` running, `●` done, `✕` failed, `⤼` skipped) and its localized label. Edges take the running style (a moving dash) when their target is in flight.
- **Toolbar** — flip between horizontal and vertical layout, zoom in/out (35 %–180 %), reset, fullscreen, and export the graph as a PNG.
- **Instance frames** — a spliced template's nodes sit inside a dashed frame labelled with the reference path (`check → fact-check · v2`). The frame is a reading aid for reuse, not a scheduling boundary: the run is one flat pipeline.
- **Node detail** — clicking a node opens a side panel with its id, state, dependencies, instruction, output or error. In a run detail the same click highlights the task's table row.

![State is never colour alone: each of the six states carries a glyph and a localized label, so it survives a greyscale screenshot](docs/diagrams/states.en.svg)

Layout is a pure function (`src/dag.ts`) shared by the host program and the bundle, so it is unit-tested without a DOM.

### Session surfaces

- A **header entry** (`conversation.session.header.utilities`) shows the newest run's `done/total`, opens the panel, and carries a second button that jumps to the Pipelines page. It renders nothing until the Session has a run.
- A **right-sidebar tab** ("Pipelines", `sidebarRightTabs` kind `pipeline`) lists this Session's runs newest first. Each run expands to its **DAG** plus one row per task with a status glyph, the task title, its duration, the error text, and the output behind a disclosure. Durations tick once a second while a run is running. A task that recorded a child Session also carries **Open beside the graph**: that opens the host's `subagentchat` resource in a second pane of the same right sidebar, so the node's full conversation and the run's graph are readable together. This is the only way to see a task's conversation without navigating away from the run, because a subagent Session is hidden from the workspace sidebar by its `origin`.
- A **right-sidebar page type** ("Proposed pipeline", `sidebarRightTabs` kind `pipelinePreview`) draws the graph of a draft that is awaiting approval. It is opened by the **View graph** button on the review card, and it reads the draft over `/api/dsh-pipeline/preview/{sessionId}` because the draft is *staged*, not part of any catalog. A table reads well for a task list, but dependencies only make sense as a picture — so the card and this tab show the same draft in the two forms that suit them. The page polls while mounted, and says so plainly once the confirmation ends and the draft is gone.

Session run state arrives through the `pipeline` Session projection, so no polling reaches the server. The Pipelines page reads the host catalog over HTTP; the preview tab is the one surface that reads volatile state, and only while a confirmation is open.

### Host routes

One prefix carries every read route, registered on the Web carrier for the plugin's lifetime:

| Route | Body |
|---|---|
| `GET /api/dsh-pipeline/templates` | every template with all versions |
| `GET /api/dsh-pipeline/templates/{id}` | that template and its runs |
| `GET /api/dsh-pipeline/runs[?limit=N]` | the run catalog, newest first |
| `GET /api/dsh-pipeline/runs/{id}` | that run and, when it still exists, its template |
| `GET /api/dsh-pipeline/preview/{sessionId}` | the draft that Session's open confirmation is showing, or `null` |

Requests are authenticated exactly like every other `/api` route, and no route writes. Creating a template and starting, polling, or aborting a run stay on the agent tools, which carry the calling Agent the run belongs to — so no browser surface can start work in someone else's Session.

Task titles come from the first line of a task's `do` (capped at 120 code units) and task edges from its `depends_on`, both written before the first task runs, so a run draws its whole graph from the moment it starts. Rows recorded before edges were written appear as edgeless nodes.

UI copy is locale-owned (`dsh-pipeline` namespace, `zh` and `en`).

Client sources live in `src/client/` (React + TSX). The host program excludes that directory; `tsconfig.client.json` type-checks it with DOM and JSX, and `scripts/build-client.mjs` bundles it with esbuild into the single `lib/client.js` that the web host serves from the plugin's `/plugins/` resource path. `pnpm build` runs both `tsc` and that script; `pnpm typecheck` checks all three programs.

## Capability comparison with harness_framework

dsh-pipeline is a port of harness_framework, but **only the scheduling core was ported — not the reliability or collaboration layers.** What exists today:

| Capability | harness_framework | dsh-pipeline |
|---|---|---|
| Templates / immutable versions | ✅ | ✅ append-a-version, older ones kept |
| DAG dependency scheduling | ✅ Aggregator polling | ✅ in-memory DAG, event-driven |
| Bounded concurrency | ✅ | ✅ `maxConcurrentTasks` |
| Task execution unit | ✅ ACP process | ✅ child Session (spawn / ACP provider) |
| Template persistence across Sessions | ✅ | ✅ storage domain |
| **Template list with a DAG per template** | ✅ agent_dashboard | ✅ Pipelines page → Templates, version picker, DAG |
| **Instance list with a DAG per instance** | ✅ agent_dashboard | ✅ Pipelines page → Instances, live-state DAG |
| **Runs visible across Sessions** | ✅ WebAPI + dashboard | ✅ host catalog (`dsh_pipeline_runs`) + one read-only `/api/dsh-pipeline` prefix |
| **Per-task output in the UI** | ✅ task drawer + session timeline | ✅ output disclosure in the run detail and the Session panel |
| **Create / start / abort from the browser** | ✅ control API and dialogs | ⚠️ agent tools only; the browser *approves* a create on the review card, but cannot author, start, or abort |
| **Authoring validation before commit** | ✅ schema + DAG checks | ✅ path-qualified, all-at-once `preview`, plus a provider-capability check the run would otherwise hit |
| **Template lifecycle (rename / retire)** | ✅ | ✅ in-place metadata edit, archive instead of delete (runs stay linked), archived templates refuse new runs and versions |
| **Catalog search / filter** | ✅ | ✅ `query` + `include_archived` on the tool and the page |
| **Human approval before a durable write** | ✅ dialogs | ✅ blocking review card; absence of a channel is a refusal |
| **Version diff between template versions** | ✅ | ❌ all versions viewable, but not diffed |
| **Task-scoped detail page (attempts, events, artifacts)** | ✅ | ❌ one DAG + one table per run |
| Retry / Attempts | ✅ Watchdog | ✅ opt-in `retry` per task or on `defaults`; a fresh child Session per attempt; host ceiling |
| Failure taxonomy | ✅ six kinds | ⚠️ four observable kinds: `HARD`, `SILENT`, `CASCADE`, `LOOP` (no `PARTIAL`/`CONTRADICTION`/`CONTEXT` — nothing here can observe them) |
| Recovery policy (PRIMARY/NARROWED/DEGRADED/HUMAN) | ✅ | ⚠️ the `HUMAN` arm (a gate holds the run for a person) and a check node's automatic send-back; no budget-aware narrowing or fallback |
| **Check nodes (model / script)** | ✅ evaluator service | ✅ a group of `checks` judges in parallel, releases only on a pass, and returns work to the cause's target; a spent budget escalates to a person |
| Budgets and circuit breakers | ✅ tokens/cost/tool calls/wall clock | ❌ per-task timeout only |
| Checkpoint / resume | ✅ versioned checkpoints | ⚠️ `pipeline_run` `resume` finishes a terminal run as a new run over its `done` tasks; a restart still leaves `interrupted` until someone resumes it |
| Pause / resume | ✅ control API | ⚠️ a declared human gate parks the run indefinitely (no slot, no timeout, survives a restart); there is no ad-hoc pause, and abort is otherwise the only stop |
| Evaluator / review loop | ✅ | ⚠️ both a human gate and a check node can send work back; the verifier is declared by the template, not a separate review service |
| Completion contract / artifact checks | ✅ required_artifacts/gates | ⚠️ `output` is still a hint; a check's contract is a rubric plus a grounded quote (model) or an exit status (script), not a file schema |
| Idempotency / compensation tasks | ✅ side-effects ledger | ❌ |
| ChangeSet / incremental invalidation | ✅ | ❌ |
| Dynamic task proposals | ✅ proposal protocol | ❌ |
| Workspace isolation | ✅ worktree / controlled copy | ❌ uses the caller's cwd |
| fan-in | ⚠️ limited | ⚠️ only as a consequence of a reference's several leaves; no fan-in modes |

In one sentence: **a working DAG executor with the reliability core in place, not a full orchestration control plane.** Retry, resume, human gates, the failure taxonomy, and check returns now share one state model — a task owns attempts, each attempt owns a classified envelope, a check node adds an automatic decision over the same rounds and send-backs, a resume adopts finished outputs into a new run, and a gate hands one node's output to a person. What is still missing is token/cost budgets and circuit breakers, and the collaboration layer (proposals / change sets).

## The host catalog

The Pipelines page does not read Session logs. It reads a **derived host catalog**, written by the scheduler and served over HTTP, so it can list work started in any Session without opening one.

Both stores live under `$DSH_HOME/storages/`:

```
~/.dsh/storages/dsh_pipeline_templates.json # templates and their versions
~/.dsh/storages/dsh_pipeline_runs.json      # cross-Session run catalog, newest 400
```

Nothing prunes it: a row is how its Sessions stay findable, so removing one is always an explicit act.

The catalog is derived, not the source of truth**: a run's full detail stays in the owning Session's log, while the catalog holds identity, status, the recorded graph (each task's `depends_on`, provider), each task's attempt count and every attempt's child Session, its classified `failure`, whether its output was `restored`, the run's `resumedFrom`, the retry policy the run resolved, each task's rework round and gate flag, and each task's output or error, clamped to 8 000 characters per task. So:

- Deleting `dsh_pipeline_runs.json` loses the catalog but no run's real record; the Session log still holds it — and a **resume reads the Session log**, never the catalog's clamped copy.
- On startup, rows a previous process left `running` are marked `aborted` with their unfinished tasks `skipped`, because no scheduler in this process can take them over — **except a row parked at a human gate**, which is waiting rather than broken and is left for the next decision to rebuild.
- The catalog keeps every run until one is deleted; `pipeline_run` with `action: "delete"` (or the page) removes a run and **archives** its container and task Sessions, so they leave the session list while their records stay readable. Archiving is DSH's own mechanism: records are never destroyed, and an archived Session can be unarchived from the app.
- Each task's text is clamped on write, so one runaway output cannot grow the catalog without limit.

### Three implementation constraints in the catalog writes

All three were found by measurement; keep them when changing this code:

1. **The in-process Map is the write authority.** Re-reading the row from storage before every change loses updates: `put` is asynchronous, so a burst of `in_progress → done` transitions all start from the same stale snapshot and later writes clobber earlier ones. The catalog folds in the Map first, queues the durable write per run id, and reads that id's *current* value inside the queue instead of the snapshot taken at call time.
2. **One path prefix, one route.** The Web carrier dispatches by longest matching prefix, while the Connection transport mounts its own handler at `/api`. Registering a second plugin prefix (or two overlapping ones) fights that dispatch order: the collection route shadowed the detail route and answered 404 for `/runs/{id}`. The plugin therefore claims **one** prefix, `/api/dsh-pipeline`, and dispatches every shape below it itself.
3. **A `Connection` Fetch route path must carry the `/api` prefix**, and exact routes match on the full pathname. A prefix route on `webServer` is the honest tool for a path with an id in it; the list routes were moved onto the same single prefix rather than split across two registries.

## Known limitations

- No token/cost budgets or circuit breakers, no pause/resume, and no conditional routing. Check nodes provide **declared** output validation and automatic send-back, not a general evaluator: the judgement comes from a template's rubric or command, and the route comes from the authored cause→target. Retry is opt-in and bounded: without an authored `retry` policy a task is tried once, and a task that uses up its attempts skips its transitive dependents. See the capability comparison above for the full gap against harness_framework.
- A retried attempt starts a **fresh child Session**, so it cannot build on what the failed attempt did. A node that must recover work in place has to be split into two tasks.
- A template reference takes **no arguments of its own**: every spliced instance shares the run's `params`. Two uses that need different inputs must get them from different upstream tasks, or be separate runs. A reference also has no unit-level retry or gate — the referenced tasks keep their own.
- The expanded graph is **static**: a task's instruction may adapt to its input, but the graph cannot take a different shape based on content.
- Tasks execute as child Sessions of the calling agent's root, with `delivery: 'caller'`: no completion notification reaches the model, so progress is poll-only.
- - An archived template is out of the working set: `pipeline_run` `start` and `pipeline_template` `create` both fail with `PIPELINE_TEMPLATE_ARCHIVED` until it is unarchived. Runs recorded before the archive keep their history and stay readable.
- A run that was still `running` when the process stopped reads back as `interrupted` from the tools. It never resumes on its own; `abort` — or, at startup, the catalog repair — closes it by recording the remaining tasks as skipped and the run as `aborted`, and those tasks carry a `CASCADE` envelope so a stopped run has the same failure vocabulary as a failed one. The Session panel reads the projection, which carries no liveness, so such a run keeps showing as running there until `abort` records the terminal state.
- The catalog surfaces are **read-only**: they show runs and task output but have no abort control and no way to edit a task. The single exception is the review card's **Create** button, which approves a template the agent already drafted — it cannot compose one.
- A task's child Session is **not in the workspace sidebar**, by DSH's rule rather than this plugin's choice: every subagent Session carries `origin: 'subagent'`, and the workspace sidebar filters those out by origin. To read a node's full conversation, use the child-session link on the task detail (opens it in the main column), or **Open beside the graph** on a task row in the right-sidebar panel — that one adds a second pane to the same right sidebar, so the run's graph stays in view. The main-column button switches the sidebar to whatever Session the child belongs to, so use the panel entry when you want to keep reading the graph.
- Nodes on an external provider (`acp`, `codex`, `claude-code`) have **no local Session**: the task runs outside this host and records no child Session, so the link never appears on the task detail. That is not a missing record — that execution model has no conversation to open.
- The review card is the user-questions composer's, not this plugin's: the plugin only adds the **View graph** entry beside it, which is hidden on reviews another domain raised.
- The DAG is a rendering, not an editor: nodes cannot be moved, and the layout is recomputed from `depends_on` alone. A template's version selected in the page is client-side state, so a reload returns to the current version.
- The create confirmation depends on `ctx.userQuestions` (the `dsh-user-questions` service plus a connected client). In a headless deployment or a profile with no review UI, `create` **fails** rather than skipping the confirmation — deliberately: a template is durable host data, and a silent create is worse than a refusal.
- A draft awaiting confirmation lives only in the memory of the process that opened the confirmation, staged per Session. A restart during the review loses the draft and the model must `preview` again; templates already committed are unaffected.
- The preview's provider/preset capability check is a snapshot taken at create time. If a profile later unloads that provider, the template stays in the catalog and only fails at `pipeline_run`'s start check.
- Task output shown on the Pipelines page is the catalog's clamped copy (8 000 characters); the untouched text is in the Session log.
- `plugin:` records are best-effort across Session-format migrations; run history is not a durable audit log.
- External providers (`acp`, `codex`, `claude-code`) only accept plain text in and out here. The only capability-based option passed is a task's `model`, through `agentOptions`, and only to providers that declare support; `outputSchema`, presets, and the remaining agent options are not passed.
- The plugin lives outside `packages/`, so the harness's coverage, snapshot, and documentation gates do not cover it.

## Development

```sh
pnpm install
pnpm build       # tsc (host) + esbuild (browser bundle)
pnpm typecheck   # host, client, and test programs
pnpm test        # vitest: scheduler, catalog, routes, DAG layout, wire parsing, and rendered pages
```

The test suite mounts the pages in jsdom and asserts on the DOM, so a change that breaks the graph or the copy fails a test rather than only a screenshot. `tests/render.spec.tsx` and `tests/pages.spec.tsx` stub the UI primitives package (it imports CSS modules and peer packages Node cannot load) and assert on structure and localized copy.

### The diagrams

`docs/diagrams/` holds the document illustrations, one file per language (`lifecycle.zh.svg` / `lifecycle.en.svg`), referenced from `docs/DETAIL.zh.md`, `docs/DETAIL.md`, and both READMEs. They are **committed artifacts**: to change the wording, edit the `<text>` in the SVG. There is no generator to rerun, because the layout is drawn by hand rather than derived from data.

- **One concept per diagram**, with short labels only; the explanation belongs in the prose, or the picture turns into dense text in a frame.
- **Separate files per language**, never bilingual inside one image. `tests/metadata.spec.ts` checks that every referenced file exists and that a translated document points at its own language's diagrams, so a Chinese page citing an English SVG fails the suite.
- **`docs/` is in `package.json`'s `files`**, so the whole directory ships and the subdirectory needs no separate entry. The plugin detail page resolves these relative paths through `detailImage`, and SVG is an accepted media type.
- Use fonts the host actually has (`Noto Sans` / `Noto Sans CJK SC`) or plain geometry rather than a symbol only one font ships — `⤼` is drawn as a path for exactly that reason.

> ⚠️ **Restart `dsh web` after updating the host half**: the process caches the plugin's `package.json` exports resolution and the loaded host modules, and HMR ignores them because the plugin is installed through `node_modules`. The browser bundle is re-read on the next page load; the host routes are not. Toggling the plugin off and on in the profile also re-registers its services without a full restart.
