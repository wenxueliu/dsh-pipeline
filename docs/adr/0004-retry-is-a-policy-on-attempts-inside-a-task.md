# Retry is a policy over attempts inside one task

A failed task is not a failed graph. The scheduler therefore keeps the task as the settled unit and introduces **attempts** under it: a retry starts a *new child Session* for the same task instead of continuing the failed one. Continuing would mean resuming a conversation whose context has already been poisoned by whatever went wrong, and it would break [ADR 0001](0001-one-session-per-task.md)'s promise that a task sees only its instruction, the run parameters, and its upstream outputs — a second attempt would see everything the first one tried.

Two consequences drive the shape. First, the retry policy is authored data, on the template version's `defaults` or on the task, because "this node flakes and should be tried twice" is a property of the SOP, not of one run. Second, **it is opt-in**: `maxAttempts` defaults to 1, so every template written before this exists keeps exactly its old behaviour, and a retry budget is never spent unless someone asked for it.

**Consequences**

- The scheduler's only semantic change is that a task's dependents are skipped after its attempts are exhausted, not after its first failure. With `maxAttempts: 1` that is the same moment, and the single-attempt path stays byte-for-byte what it was.
- The plugin config is a ceiling (`maxTaskAttempts`), not a default: a template cannot ask this host for more attempts than the operator allows.
- Each attempt gets its own child Session, its own timeout clock, and its own settlement, so the catalog keeps an `attempts` count and the child Session ids of every attempt — otherwise the earlier Sessions of a retried task would be orphaned by `delete`.
- Aborting a run does not retry: retrying is for failures, and an abort is the operator saying stop.
- A task waiting out a backoff keeps its concurrency slot. Releasing it would let a burst of retries overrun `maxConcurrentTasks` once their timers fire together.

**Considered options**

- *Retry automatically at N attempts for every task*: saves authoring, but spends money on graphs that were never meant to be resilient and changes the behaviour of existing templates.
- *Resume the failed child Session on retry*: keeps its context, but makes the second attempt depend on the first one's mistakes and makes a task's cost unpredictable.
- *Model a retry as a new task row*: simpler counting, but the graph would grow a node per failure and the run's DAG would stop being the template's DAG.
