# A human gate parks the run, and sending work back is a rework round

A template node may declare `human: true`. That node still executes — a child Session runs it exactly as any other — but when it finishes the run does not continue past it. It stops at a **gate**: the task reaches `awaiting_human` with its output recorded, its dependents stay `pending`, and the run waits for a person to either approve it or send the work back to an earlier node with a reason.

The gate is the seam that "review before the next step spends money" needs, and the send-back is the part that makes it useful. The motivating case: an architecture node passed design review, and while writing the implementation design someone notices the design document is wrong. Without a back-edge the only recourse is aborting the run and starting over, losing the review that already happened. With one, the person names the node to redo, and the run continues inside itself.

**The decision is a person's, so the question is asked of a person, not the model.** The gate opens in the Session that owns the run, through the same `user-questions` seam the template review uses (a card showing the gated task's output, with "approve" plus one option per candidate target, and a second question for the reason). The answer lands directly on the scheduler. The model is not in that loop at all.

`pipeline_run`'s `approve` and `rework` actions exist for the profiles where no card could be shown, not as the normal path. Asking failed, a card dismissed, no client connected — every one of those leaves the gate **open**, and the tool path can still settle it. Nothing is ever released by default.

**Sending work back resets the target and everything downstream of it.** A task's output is read by every dependent, so once the target's output stops counting, everything derived from it is stale; keeping those outputs would let a stale artifact satisfy a later gate. The reset tasks return to `pending` in a new **round**, with their attempt counters zeroed and their outputs cleared. A round is not an attempt: retry spends an attempt budget on one node, rework advances the round and does not consume that budget at all.

The reset task's next prompt carries an `input.rework` object — the round, the gated task it came from, the person's reason, and the gated task's output as the person saw it. That is the whole payload; the child is a fresh context and gets nothing else.

**Consequences**

- `awaiting_human` is a task state, not a run state in the log. A run holding at a gate is still recorded `running`; the view derives `awaiting_human` (and the projection exposes `gates`) because "nothing is executing, a person owes an answer" is a fact about this process, not about the log.
- A gate holds no concurrency slot, no provider call, and no attempt. A task blocked behind a gate is indistinguishable from an unstarted one, which is why `spawnReady` needed no gate handling: `awaiting_human` simply is not `done`.
- Gate decisions are their own append-only record (`plugin:dsh-pipeline/gate`), not extra task rows: an approval does not change what the task did, it changes what happens next, and the history of decisions has to survive the graph being redrawn.
- A run parked at a gate **survives a process restart**. The startup repair leaves such a row alone instead of closing it as `aborted`, and the next decision rebuilds the scheduler from the recorded state under the same run id — finished tasks replayed, the gate still holding, nothing re-executed. No new run id, because no new work: the run never finished.
- A run that is holding at a gate is not resumable. Resume is for runs that stopped; a gated run has not stopped, and one of its tasks has an output nobody approved.
- `human` is additive and optional. A template that never mentions it behaves exactly as before, including every byte of its rendered preview except one now-empty table column.
- A gate on a node with no dependents is legal — a person may still review it and send the work back — but the preview warns, because approving it changes nothing.

**Considered options**

- *Block inside the child Session's turn*: the subagent would have to ask its own parent's user, which the `user-questions` seam refuses by design (`DELEGATED_CALLER`), and the task would hold a concurrency slot and its timeout budget while waiting hours for a person.
- *Have the model decide, or relay through the model*: cheaper to build, but it makes a review a thing the model can approve on the user's behalf, which is exactly the failure the template-review card exists to prevent.
- *Abort and resume instead of a back-edge*: no new scheduling concept, but it loses the closed terminal-record invariant, or the earlier work, or both — and a resume cannot carry a reason into the task it reruns.
- *Draw the back-edge in the graph*: honest about what happened, but the layout assumes a DAG (`computeLevels`), so a cycle would break every run view that contains a rework. The round is drawn as a badge on the node instead.
- *Reset only the path from the target to the gate*: cheaper, but the parallel branches are built on the same stale output and would silently satisfy later gates with pre-change work.
