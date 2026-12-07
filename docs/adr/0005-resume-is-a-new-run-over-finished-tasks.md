# Resume finishes a run as a new run, never by reviving the old one

A run that stopped with unfinished tasks — `failed`, `aborted`, or `interrupted` by a process restart — is closed: its terminal record is already written and its finished tasks are already recorded. So "continue it" cannot mean reopening it. `pipeline_run`'s `resume` starts a **new run** pinned to the same template version and the same parameters, adopts every `done` task's recorded output verbatim, and dispatches only the rest. The old run is left untouched, and the new row carries `resumedFrom` so the pair reads as one story in the catalog.

The checkpoint is therefore the task boundary itself, not a cursor inside a task. That is deliberate: a task's child Session is its own context window ([ADR 0001](0001-one-session-per-task.md)), so the only state that can be carried across a run boundary without changing what a task means is the set of outputs it published. Re-running a half-finished task from the middle would need that task's own internal checkpoints, which this host has no way to take.

Adoption is only sound when the inputs are identical. A resumed run therefore refuses a `params` or `templateVersion` that differs from the run it continues — a changed parameter would silently invalidate the outputs being adopted.

**Consequences**

- Adopted tasks are recorded as `done` with `restored: true`, written as a pending row and then a completed one, so a resumed run still draws the template's whole graph from its first moment.
- The resumed outputs come from the owning Session's projection, which is the untruncated record. The host catalog's 8 000-character clamp is for display and is never a resume source; a run outside the projection's window cannot be resumed and says so.
- A `succeeded` run is not resumable: replaying it is `start`, not `resume`.
- Nothing resumes automatically after a restart. The old behaviour — a `running` row left by a dead process is closed as `aborted` — is unchanged, and a person or the model decides whether to spend the money again.
- Resuming an archived template is refused until it is unarchived, exactly like starting one.

**Considered options**

- *Reopen the same run id*: one row per story, but it would rewrite a terminal record and leave every reader of that run's history seeing a run that "finished" twice.
- *Auto-resume on startup*: no one has to notice, but it starts model calls for work that may have been abandoned on purpose.
- *Checkpoint inside a task (turn-level)*: finer grain, but it needs a resumable child Session and breaks the one-fresh-context rule that makes tasks reproducible.
