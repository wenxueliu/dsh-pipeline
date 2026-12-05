![The Pipelines page: a template's task graph beside the run graph of one of its instances, with the Session panel listing each task and its state](preview.svg)

**Pipelines** is a read-only browser over a host-wide catalog of versioned DAG templates and the runs started from them. Two surfaces share one vocabulary:

- **The Pipelines page** (sidebar icon, beside the host's own global panels) has a *Templates* tab and an *Instances* tab. A template card opens that template: a version picker, the version drawn as a DAG, a task table (id, dependencies, expected output, per-task provider or model), and every run of it. The Instances tab lists every run on this host with status, progress, start time, and elapsed time; opening one shows the run's DAG with each node's live state, a task table with recorded output, and the run's parameters.
- **The Session surfaces** are the right-sidebar *Pipelines* tab and the `done/total` entry in the Session header. They show the runs that belong to that Session, each as a DAG plus one row per task.

The graph is the shared element. It is laid out in levels — roots first, every edge pointing to a later level — so fan-out and fan-in both read without crossings inside a level. State never relies on colour alone: each node carries a glyph (`○` pending, `◐` running, `●` done, `✕` failed, `⤼` skipped) and a localized label, and an edge into a running task animates. The toolbar flips the layout between horizontal and vertical, zooms, goes fullscreen, and exports the graph as a PNG.

Nothing here writes. Creating a template, starting a run, and aborting one are agent tools, because a tool call carries the Agent whose Session owns the run — so the browser cannot start work in someone else's conversation. Ask the agent in the conversation:

> Create a pipeline "tech-article": research the topic, write 800 words from the notes, then fact-check the article. Each step depends on the previous one. Run it now.

The agent calls `pipeline_template` (`create`), then `pipeline_run` (`start`), polls with `get` until the run settles, and reports each task's output. The run appears immediately in the Session panel and on the Pipelines page, drawn from the graph recorded before its first task started.

## Configuring a pipeline

A pipeline's configuration is **data**: a versioned task graph plus a `defaults` block, stored in the host's template domain and authored by asking the agent. There is no directory of pipeline files to edit — the versioned catalog *is* the configuration, and the template page's **Config** tab is the reader for it. That tab shows the version as copyable JSON (the shape `pipeline_template` accepts) and an effective per-node table.

Because every task runs in its own Session, every task can run on its own model. The four layers resolve in this order, later winning:

| Layer | Set where | Scope |
|---|---|---|
| plugin | the `pipeline` row's `defaultProvider` | every task |
| template | the version's `defaults` | every task of that version |
| task | a task's own `agent` / `model` / `reasoningEffort` / `maxTokens` / `agentPreset` | that node |
| run | `pipeline_run`'s `agent` | every task of that run, provider only |

So the usual place to configure a pipeline is its template's `defaults`. Override on a task only where a node genuinely differs; override on a run only to move a whole run onto another provider without editing the template. The Config tab tags each resolved value with the layer that supplied it, so the cascade is visible rather than assumed.

Task composition — tools, skills, prompt sections — is a DSH Agent preset, which is a Cordis plugin row in the profile, not a file. A task selects one with `agentPreset`, and the provider must support it.
