# Check gates — implementation plan

Status: implemented (P0–P4). Decisions this plan encodes live in
[ADR 0009](adr/0009-a-check-node-runs-its-checks-in-parallel.md); the
"as built" notes at the end record where the implementation narrowed the plan.

## 0. Scope

Add one new kind of DAG node: a **check node**. It runs several verifiers in
parallel (model checks and script checks). All passing releases its dependents;
any failure returns work to the ancestor named by the failure's declared cause;
when the return budget is spent, or the failure cannot be attributed, the run
parks at a human gate. Templates without checks behave exactly as today.

Non-goals for this change: conditional routing, fan-out edges, budgets/circuit
breakers beyond checks, script checks that parse a verdict out of stdout.

## 1. Domain model

| Term | Meaning |
|---|---|
| Check node | A task with `checks` instead of `do`. It verifies, it does not produce artifacts. |
| Check | One verifier inside the node. `kind: 'model'` (fresh child Session) or `kind: 'script'` (command via `ctx.shell`). |
| Verdict | The node's decision: `pass`, or `fail` with a cause/target/reason/evidence. |
| Cause | An authored classification (`id`, `when`, `target`). The model picks one; the host routes it. |
| Return budget | How many automatic returns one check node may perform (`maxReturns`, capped by the host). |
| Escalation | The gate switches from automatic to human: the run parks, the person approves or sends work back. |

The check node owns a gate; it settles that gate itself. A human gate after a
passing check is a separate node, not a second flag on the check node.

State machine of a check node:

```
pending → in_progress → done            (every check passed)
                      → pending         (a return reset target..node; round+1, returns+1)
                      → awaiting_human  (escalation: budget spent, unattributable, repeated signature)
                      → failed          (mechanical failure: no usable verdict, after retry)
```

A negative verdict is never `failed`: nothing broke, the work was rejected.

## 2. Template schema

TypeScript (`src/types.ts`):

```ts
export type CheckCause = { id: string; when: string; target: string | null }

export type CheckSpec =
  | { kind: 'model'; rubric: string; causes: CheckCause[];
      agent?: string; model?: string; reasoningEffort?: string;
      maxTokens?: number; agentPreset?: string }
  | { kind: 'script'; run: string; timeoutMs?: number;
      onFail: { target: string; reason?: string }; workdir?: string }

export type TaskDefinition = {
  // …existing fields
  do?: string
  subPipeline?: SubPipelineRef
  checks?: CheckSpec[]   // exactly one of do / subPipeline / checks
  maxReturns?: number    // default 2, capped by the host
}
```

Tool JSON (`src/tools.ts`) mirrors it in snake_case: `checks[].kind`,
`rubric`, `causes[].{id,when,target}`, `run`, `timeout_ms`,
`on_fail.{target,reason}`, `workdir`, and task-level `max_returns`.

Storage schema (`src/templates.ts`): `checkSpecSchema` added to
`taskDefinitionSchema`; templates domain version 8, compatible 1–7.

## 3. Execution

`DagRun` stays model-free. New option:

```ts
executeChecks?: (task, checks, artifacts, signal, started) => Promise<CheckRunResult[]>
```

where `CheckRunResult` is `{ index, kind, pass, cause?, target?, reason?,
evidence?, exitCode?, mechanical?: string }`. The service executes; the
scheduler aggregates and applies the return (it owns ancestry, rounds, budget).

Per group:

1. `spawnReady` treats the node as costing `min(checks.length, maxParallelChecks)`
   concurrency slots while it runs, so a group cannot exceed `maxConcurrentTasks`.
2. Artifacts = outputs of `depends_on` (check nodes are rejected as dependencies,
   so every artifact exists). Params are passed too.
3. Checks run in parallel:
   - **model**: fresh child Session through the existing `startActivation`,
     timeout `taskTimeoutMs`, retry per the node's `retry` policy, prompt from
     `renderCheckPrompt` (rubric, causes, artifacts, round history, required JSON
     shape).
   - **script**: `ctx.shell.resolve({ command, workdir, timeoutMs, signal })` then
     `execute`. `workdir` defaults to the owning Session's `header.cwd`. Exit 0
     passes. Non-zero fails with the static `onFail.target`. `timedOut`,
     `aborted`, spawn failure, missing shell service, or `sandbox.denied` is
     **mechanical**, not a verdict.
4. Verdict validation (pure, `src/check.ts`):
   - exactly one JSON object (raw, or one fenced ```json block);
   - `pass` boolean; `pass: true` must not carry `cause`;
   - `cause` declared on that check; `evidence.task` an ancestor of the check;
     `evidence.quote` occurs in that task's recorded output after whitespace
     normalization; `reason` non-empty and bounded;
   - a malformed model verdict is **mechanical**, never a fail and never a pass.
5. Aggregation, deterministic:
   - any mechanical result → the node's attempt failed; retry per policy; when
     spent, `failed`, dependents skipped, run `failed` (no return);
   - every result passes → `done`;
   - any fail:
     - any failing check with `target: null` → escalate;
     - otherwise target = the failing target with the lowest topological level
       (ties by check declaration order); one return covers all failures;
     - signature = sorted `index:target` of the failing checks; an identical
       signature to the previous round → escalate without spending a round;
     - `returns + 1 > maxReturns` → escalate;
     - else `returnGate(target, feedback, findings)`: target and its downstream
       closure (including this check node) go `pending`, `round + 1`,
       `returns += 1`, attempts zeroed. The brief carries every failing check's
       reason and evidence, `sentBackFrom` = the check node.
6. Escalation: transition the check node to `awaiting_human`, open its gate
   (`targets` = ancestors), record `escalated: true`. A person's `approve`
   accepts the rejected work and releases dependents; a person's `return` uses
   the same reset and does **not** spend `returns`.

Resume / re-entry carry `returns` and the last signature in the plan and seed
them into the new scheduler, so a resumed run cannot reset the budget. `round`
already advances on every reset; `returns` is separate and is not touched by
`returnGate`.

## 4. Data flow

No check output enters a dependent's `input.upstream` (ADR 0009). The consumer
declares the artifacts it reads plus the check for ordering:

```json
{ "id": "write", "depends_on": ["design", "check-design"] }
```

renders `input.upstream: { design }`. `renderTaskPrompt` is unchanged for
ordinary tasks; only a check node gets the generated check prompt. A task that
depends only on checks receives an empty `upstream`; preview warns.

## 5. Records, projection, index

- New append-only record `plugin:dsh-pipeline/check`, one row per check per
  round: `{ version: 1, runId, taskId, round, index, kind, pass, cause?,
  target?, reason?, evidence?, exitCode?, stderrTail?, durationMs?, mechanical? }`.
- `plugin:dsh-pipeline/task` gains `returns?: number`; the gate record gains
  `escalated?: boolean`.
- `src/records.ts` schemas extended; `src/projection.ts` folds check rows into a
  bounded `verdicts` summary on the task; `src/run-index.ts` bump to version 11
  with `kind`, `returns`, `verdicts` per task, compatible 1–10.
- `src/resume.ts` + `TaskAdoption`/`TaskSeed` carry `returns`.
- Run index rows are written at dispatch like today; the mirror stays derived.

## 6. Preview and validation (`src/templates.ts`, `src/preview.ts`)

Blocking violations:

- a task declares more than one of `do` / `subPipeline` / `checks`, or none;
- `checks` empty or more than 5; a check's `kind` unknown;
- model check: empty rubric; no causes; duplicate cause ids; empty `when`;
- script check: empty `run`; missing `onFail.target`; `timeout_ms` above the
  host cap; runtime fields (`agent`, `model`, …) on a script check;
- any `causes[].target` / `onFail.target` that is not an ancestor of the check
  node, or is the check node itself;
- a check node with empty `depends_on`; a check node whose dependency is another
  check node; a check node that also sets `human`, `output`, or `subPipeline`;
- a script check when `allowScriptChecks` is off or `ctx.shell` is absent;
- model-check provider/preset capability, through the existing
  `inspectTaskConfig` path.

Warnings (never blocking):

- a consumer that reads a checked producer without depending on its check;
- a check node with no dependents (it gates nothing);
- a task whose dependencies are all checks (it receives no artifact);
- a script check without `onFail.reason`.

Expansion (`src/expand.ts`) qualifies `causes[].target` and `onFail.target` with
the instance path exactly as it already qualifies `depends_on`; ancestry is
validated after expansion.

## 7. Configuration and security (`src/config.ts`)

| Key | Default | Meaning |
|---|---|---|
| `allowScriptChecks` | `false` | Durable templates may run commands |
| `maxCheckReturns` | `3` | Host ceiling on any check's `maxReturns` |
| `maxParallelChecks` | `4` | How many checks one node may run at once |
| `maxCheckTimeoutMs` | `600000` | Ceiling for a script check's own timeout |

Script checks respect the shell executor's sandbox mode (the profile's
`dsh-bash-local`/`dsh-bash-sandbox` choice) and its output caps. Model checks
reuse the provider capability preflight already applied to tasks.

## 8. UI (`src/client/*`)

- Graph: a check node renders with a gate glyph plus a `✓ / ⤼ / ⏸` verdict
  badge; rounds still render as the round badge.
- Task detail: rubric summary, one row per check (kind, pass, cause, target,
  evidence quote or exit code, reason), `returns` against the budget.
- Run detail: a failing check shows where the work was returned, and an
  escalation shows the full verdict chain.
- Escalation card: reuse the human-gate card path; the body is the verdict
  history, not a single output.
- `locales.ts` gains keys in both languages; `wire.ts` gains the mirror types.

## 9. Compatibility

- No `checks` → same graph, prompts, records, and behavior; existing suites stay
  green except preview markdown assertions if a column is added.
- New storage fields are optional; templates domain 8 and run index 11 keep
  older rows readable.
- A check node is rejected from being a resume adoption target as data (its
  verdict is not an artifact); a passed check node is adopted as `done`, which
  means "that decision stands".

## 10. Tests

- `tests/check.spec.ts` (new, pure): verdict parsing, every validation rule,
  cause routing, earliest-target aggregation, signature repetition, budget
  arithmetic, prompt rendering.
- `tests/run.spec.ts`: pass releases dependents; fail resets target..check;
  budget escalation parks instead of returning; mechanical failure retries then
  fails without a return; abort during a group.
- `tests/check-run.spec.ts` (new, scheduler + fake exec): parallel failure
  aggregation is deterministic; consumer ordering.
- `tests/templates.spec.ts` / `authoring.spec.ts`: every new violation and
  warning; tool argument normalization.
- `tests/resume.spec.ts`: `returns` survives a resume.
- `tests/render.spec.tsx` / `pages.spec.tsx`: check badge, task detail, card.
- `tests/metadata.spec.ts`: ADR/README links.

## 11. Milestones

| Phase | Content | Deliverable |
|---|---|---|
| P0 | `src/check.ts` types + parse/validate/route/aggregate + unit tests; no scheduler change | pure semantics proven |
| P1 | schema, validation, preview, model checks in parallel, return, budget, escalation, records + resume carry | model-check feature end to end |
| P2 | script checks via `ctx.shell`, concurrency accounting, mechanical-vs-verdict split | mixed groups |
| P3 | projection/index/wire/UI/locales/card | visible and auditable |
| P4 | README/ADR cross-links, docs, metadata tests | shipped |

Each phase leaves the main branch green: `pnpm typecheck && pnpm test`.

## 12. Acceptance

- `pnpm typecheck && pnpm test` green.
- Manual: a 3-node template (`research → design → verify`) whose script check
  fails once and whose model check then fails with `cause: design-gap`. Observe:
  one return to `design`, round 2 badge, the check node re-runs, second failure
  escalates when `maxReturns` is spent, and the card shows both verdicts.
- A template with no checks produces byte-identical run records to today.

## 13. Defaults to confirm

1. Script checks off by default (`allowScriptChecks: false`), rejected at
   preview when off.
2. A check that cannot produce a verdict fails the run after its retry budget —
   it does not park for a person.
3. An unattributable failure (`target: null`) escalates even when other checks
   named a target.
4. `maxReturns` defaults to 2, host ceiling 3; a repeated failing signature
   escalates early.
5. A human gate after a passing check is a separate node; `human` on a check
   node is rejected in this version.

## 14. As built

- A cause's `target` and a script check's `onFail.target` must be one of the
  check node's `depends_on`, not merely an ancestor: the target has to be an
  artifact the check actually read, or it could not have grounded the failure.
- A check node declares no `output`; an empty or non-JSON answer is a mechanical
  failure, and the node's own `retry` covers it.
- Expansion qualifies `causes[].target` and `onFail.target` with the instance
  path, exactly as it qualifies `depends_on`; an unqualified target would point
  at a node id the run never executes.
- The check group's children run under a bounded map (`maxParallelChecks`), not
  a bare `Promise.all`, so one node cannot exceed the host's concurrency budget.
- `returns` is carried across `resume` and gate re-entry; the prior round history
  is kept in the scheduler and in the `plugin:dsh-pipeline/check` records but is
  not replayed into a new run after a restart.
- The catalog and projection carry `check`, `returns`, and one latest verdict per
  check; the full per-round history stays in the Session log.
