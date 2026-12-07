# Classify only the failures this host can observe

harness_framework's six-kind taxonomy was designed around a control plane that watches processes, fan-outs, and evaluators. This plugin runs tasks as child Sessions on a host that reports far less, so it declares **four kinds it can actually distinguish** rather than porting names it could only guess at:

| Kind | What the host observes | Severity | Retryable |
|---|---|---|---|
| `HARD` | the provider is missing or cannot honour the runtime, the activation fails, the child stops with an error, or the attempt times out | `HIGH` | no, for a runtime the host cannot honour; yes, for a transient stop or timeout |
| `SILENT` | the child completed without producing any text, while its task declared an `output` | `MEDIUM` | yes |
| `CASCADE` | the task never ran because a dependency failed or the run was aborted | `LOW` | no |
| `LOOP` | the task used up its attempts | `HIGH` | no — this is the retry budget speaking |

The rule behind the list is that a kind must correspond to something the scheduler can see for itself. `PARTIAL` needs a fan-out to be half-done, `CONTRADICTION` needs two outputs to compare, and `CONTEXT` needs a window-size gate: none of those exist here, so porting the names would produce a classification that is mostly guesses. `LOOP` is not a way an attempt failed but the exhaustion of the retry policy; it is emitted once, on the failed task's final attempt, and points back at the last failure through `causedBy`.

A completion with no text is only `SILENT` when the task declared an expected `output`. A task whose point is a side effect — write a file, post a comment — legitimately says nothing, and calling that a failure would fail correct runs.

**Consequences**

- The retry policy reads `retryable` from the envelope instead of parsing messages, so a classification mistake is a policy bug, not a wording bug in some regex.
- Every envelope carries `attempt`, `observedAt`, and `causedBy`, so the run detail can show a failure chain rather than a single string.
- The catalog keeps the latest envelope with a clamped message; the owning Session's log keeps every one, untruncated.
- The capability comparison with harness_framework names the three unported kinds as such. This is a smaller taxonomy on purpose, not an unfinished one.
- A kind that later becomes observable is added to the enum and its derivation; the stored shape already has room, so no migration is implied.

**Considered options**

- *Port all six names with best-effort inference*: the table would look complete, but three of the kinds would be populated by heuristics a reader could not trust.
- *Keep one `error` string*: no policy can act on it, and the model reading a run back cannot tell "worth resuming" from "the provider is gone".
