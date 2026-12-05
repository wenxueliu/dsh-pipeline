![The Pipelines page: a template's task graph beside the run graph of one of its instances, with the Session panel listing each task and its state](preview.svg)

**Pipelines** is a read-only browser over a host-wide catalog of versioned DAG templates and the runs started from them. Two surfaces share one vocabulary:

- **The Pipelines page** (sidebar icon, beside the host's own global panels) has a *Templates* tab and an *Instances* tab. A template card opens that template: a version picker, the version drawn as a DAG, a task table (id, dependencies, expected output, per-task provider or model), and every run of it. The Instances tab lists every run on this host with status, progress, start time, and elapsed time; opening one shows the run's DAG with each node's live state, a task table with recorded output, and the run's parameters.
- **The Session surfaces** are the right-sidebar *Pipelines* tab and the `done/total` entry in the Session header. They show the runs that belong to that Session, each as a DAG plus one row per task.

The graph is the shared element. It is laid out in levels — roots first, every edge pointing to a later level — so fan-out and fan-in both read without crossings inside a level. State never relies on colour alone: each node carries a glyph (`○` pending, `◐` running, `●` done, `✕` failed, `⤼` skipped) and a localized label, and an edge into a running task animates. The toolbar flips the layout between horizontal and vertical, zooms, goes fullscreen, and exports the graph as a PNG.

Nothing here writes. Creating a template, starting a run, and aborting one are agent tools, because a tool call carries the Agent whose Session owns the run — so the browser cannot start work in someone else's conversation. Ask the agent in the conversation:

> Create a pipeline "tech-article": research the topic, write 800 words from the notes, then fact-check the article. Each step depends on the previous one. Run it now.

The agent calls `pipeline_template` (`create`), then `pipeline_run` (`start`), polls with `get` until the run settles, and reports each task's output. The run appears immediately in the Session panel and on the Pipelines page, drawn from the graph recorded before its first task started.
