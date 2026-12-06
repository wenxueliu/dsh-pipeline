# One fresh Session per task

A task runs in a newly created child Session rather than continuing the Session that started the run, sharing one Session with its siblings, or delegating as a subagent that inherits the caller's conversation. Independence is what buys the product its shape: tasks can run concurrently, each one can start on its own provider and model (resolved through the plugin default, the template's defaults, and the task itself), and the model matches harness_framework's one-agent-per-task execution. The price is context: a task sees none of the conversation, so its instruction must stand alone, and upstream results reach it only through the task prompt — the run parameters and the outputs of its dependencies.

**Consequences**

- A multi-task run gets a container Session that parents every task Session, so the run reads as one entry in the session tree.
- Per-task routing is possible; two tasks of one template can run on different models.
- A task cannot lean on what the user said earlier in the conversation. Its `do` must be complete.

**Considered options**

- *One Session for the whole run*: shared context, but tasks serialize and the run has a single model.
- *The caller's Session*: full context, but the conversation blocks while tasks run and unrelated histories mix.
