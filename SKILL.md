---
name: surgical-orchestration
description: "Use when coordinating multi-folder subagent builds."
version: 1.3.0
author: "TeacherEvan, Hermes Agent (based on a Gemini AI architectural review)"
license: MIT
platforms: [linux, macos, windows]
metadata:
  hermes:
    tags: [orchestration, subagents, verification, architecture, multi-agent, parallel-execution]
    category: software-development
    related_skills: [surgical-implementation, surgical-audit, surgical-investigation, surgical-building]
---

# Surgical Orchestration

## Overview

Coordinated, sandboxed multi-agent build orchestrator for changes spanning multiple directories. Every parent folder maps to one `WORKER`/`VERIFIER` pair bounded by `MAX_CONCURRENCY = 10`, strict `[SCOPE_INVALID]` realpath/symlink containment, `AbortSignal` timeouts, `FAILED`-worker non-promotion, 75% context compaction, debrief-hash loop detection, and a post-build `2 + 2` Code Review Composer.

## When to Use

- Changes touch 2 or more disjoint directories that can be built and verified in parallel.
- A build plan requires isolated folder scopes, deterministic loop protection, integration test recovery, and consolidated post-build code review.
- Another Hermes session is mid-build and the user asks you to assist or check its running processes (see "Assisting a run another session owns").

## When Not to Use

- All edits land in a single parent folder or tightly coupled file set; build directly instead and invoke reviewers read-only afterward (`1-folder-per-agent` has zero parallel gain).
- Tasks need only root-cause discovery or read-only auditing; use `surgical-investigation` or `surgical-audit`.

## Architecture

```mermaid
flowchart TD
    accTitle: Surgical Orchestration Lifecycle
    accDescr: Coordinates a build plan through scope-checked folder worker and verifier pools, Playwright test repair, and dual-lane code review into two recommendations and two suggestions.

    Plan["Build Plan & Blueprint"] --> Check{"Disjoint Folders >= 2?"}
    Check -- "No (Single Scope)" --> Direct["Build Directly & Verify"] --> Review
    Check -- "Yes (Multi-Folder)" --> Pool["Bounded Pool (MAX_CONCURRENCY=10)"]
    Pool --> Scope["Pre-Slot [SCOPE_INVALID] & O_NOFOLLOW Guard"]
    Scope --> Worker["WORKER (Scoped Folder)"]
    Worker -- "FAILED" --> Short["Short-Circuit -> Retry / Escalate"]
    Worker -- "COMPLETED" --> Verifier["VERIFIER (Fresh Check + Debrief Hash)"]
    Verifier -- "FAILED / Duplicate Hash" --> Short
    Verifier -- "VERIFIED" --> Frozen["Build Once & Freeze Tree"]
    Frozen --> Gate["Playwright / Entry-Point Suite"]
    Gate -- "Fails" --> Fixer["Bounded TEST_FIXER Pass"] --> Gate
    Gate -- "Passes" --> Review["Code Review Layer (FE / BE / AMBIGUOUS)"]
    Review --> Composer["Composer (Select 2 Recs + 2 Suggestions)"]
```

## Procedure

### Step 1: Blueprint Plan & Scope Rule

1. Validate the `BuildPlan` against [`references/build-plan-schema.json`](references/build-plan-schema.json) and record claims in [`references/blueprint-plan-format.md`](references/blueprint-plan-format.md).
2. **Single-scope rule (`Step 1a`):** If every path resolves to one `parentFolder`, skip `WORKER`/`VERIFIER` fan-out, implement directly, run verification gates, and run read-only post-build review in Step 4.
3. For 2+ disjoint folders, initialize a `JobCard` (`PENDING`), capping active dispatches at `ORCHESTRATOR_CONFIG.MAX_CONCURRENCY` (`10`) and cycles at `MAX_REVISION_CYCLES` (`3`). When spawning multiple parallel workers in one repository, prefer separate `git worktree` paths per worker.
4. **Config truth:** `ORCHESTRATOR_CONFIG` in `references/types.ts` is the runtime value; `SKILL.md` prose, archived plans and installed copies can lag it. Asked for a limit, compare the canonical checkout's working tree against `HEAD` and each install, then report the divergence instead of quoting one copy. The cap is a default (`Math.max(1, opts?.maxConcurrency ?? ORCHESTRATOR_CONFIG.MAX_CONCURRENCY)`), not a hard ceiling.

### Step 2: Scoped Worker/Verifier Loop

1. **Pre-slot security (`references/security.ts`):** Call `assertScopeBoundary()` / `resolveScopedPath()` *before* acquiring an active slot in `SubagentManager`. Reject empty strings, `\0` bytes, multi-level or dangling symlinks, and sibling-prefix escapes with `[SCOPE_INVALID]`. Read scoped files via `openScopedFile()` (`O_NOFOLLOW` + `fstatSync`). Always release active slots in `try/finally`.
2. **Cancel & compact:** Thread an `AbortSignal` (`SUBAGENT_TIMEOUT_MS = 180000`) into every dispatch (`references/subagent-manager.ts`). Before spawning, compact verified ledger entries with `ContextCompactor` (`references/compactor.ts`) when `COMPACTION_TOKEN_THRESHOLD` (`0.75`) is exceeded.
3. **Strict non-promotion:** If `WORKER` returns `FAILED`, record feedback, consume an attempt, and short-circuit **before** dispatching `VERIFIER`.
4. **Loop guard:** Hash every debrief (`references/debrief.ts`) and escalate jobs that emit duplicate debrief hashes (`loopGuardIsDuplicateHash`). Use `serializeJobCard()` before persisting or validating against [`references/jobcard-schema.json`](references/jobcard-schema.json).

### Step 3: Build Freeze & Entry-Point Tests

1. **Build once, freeze the tree:** Complete production builds before running tests; never mutate source files mid-suite (content-hashed JS module imports must stay consistent across the tree; see [`references/pitfalls.md`](references/pitfalls.md)).
2. **Drive real controls:** Tests must click or keyboard real UI entry points rather than calling global helpers so strict CSP or event-wiring regressions fail loudly.
3. **Bounded recovery:** On test failure, dispatch one bounded `TEST_FIXER` (`references/test-fixer.ts`) scoped only to test files and docs, hash its debrief, and re-run verification.

### Step 4: Frozen-Tree Review & `2 + 2` Composer

1. Freeze the commit or diff before dispatching reviewers; discard or re-verify stale findings if code changed.
2. Classify files with unified `defaultClassifyFile()` (`references/classifier.ts`: `FRONTEND`, `BACKEND`, or `AMBIGUOUS` covering both `/dir/` and path-start `dir/`, including `convex/`). Route `AMBIGUOUS` files to both `FRONTEND_REVIEWER` and `BACKEND_REVIEWER`.
3. Collect `recommendations` and `suggestions` (`parseSubagentResult` in `references/hermes-adapter.ts`) and reduce via `compose()` (`references/review-layer.ts`) to **at most 2 recommendations + 2 suggestions**.

## Assisting a run another session owns

When asked to "assist with the running processes" while another Hermes session is mid-build, contribute read-only checks — do not start a parallel worker or edit the same repo.

1. **Identify the owner first.** `tr '\0' '\n' < /proc/<pid>/environ | grep -E 'HERMES_SESSION_ID|HERMES_SESSION_CHAT_ID'` names the session that spawned the process; `ps -o pid,ppid,etime,stat -p <pid>` shows its `bash -lic …` wrapper parent. `process_manage action=list` is per-session and empty for work you did not start.
2. **Read its transcript, not the log chatter.** `sqlite3 file:$HERMES_HOME/state.db?mode=ro "select id, role, tool_name, substr(content,1,300), timestamp from messages where session_id='<id>' order by id desc limit 30"` shows the step it is on and whether it has already consumed the result you are waiting on. Check this before calling anything stuck.
3. **Watch the output files.** Background jobs write their result to `~/.hermes/cache/scratch/*-out.txt` (0 bytes until done) and chatter to `*.log`; poll size until non-empty, then read the verdict. Never kill or re-dispatch a process the owner started.
4. **Add only read-only readiness checks.** `git rev-list --left-right --count origin/main...HEAD`, `git merge-tree $(git merge-base main HEAD) main HEAD | grep -c '^<<<<<<<'`, a secret scan of `git diff main...HEAD`. Flag working-tree churn left by gate runs (Godot rewrites `.tscn` resource ids en masse) so a fix agent does not sweep it into its commit.
5. **De-duplicate, don't replicate.** If the owner has just read a `FIX FIRST` verdict and dispatched fix agents, do not launch a competing review of the same pre-fix tree — report state and let it finish. A re-review after the fixes land is a separate, later gate (see step 7).
6. **A status summary is not assistance — verify the findings yourself.** Read the code behind each P1 (and the P2s you can), quote the failing line, and say whether it holds up; repeating the reviewer's text adds nothing. When the fix agents exit, confirm on the branch: `git log --oneline <reviewed-head>..HEAD`, `git rev-parse HEAD origin/<branch>`, re-run the targeted test files yourself, grep each fix, then report what actually changed. The user's pushback on a report-only reply is a signal to do this pass, not to restate the same tables.
7. **Close a `FIX FIRST` round with a fresh re-review of the fixed head.** Write a new read-only prompt per repo that names the reviewed head, lists the prior findings, and asks per finding "genuinely fixed?" plus "does the fix diff introduce regressions?". Launch it once the fix commits are pushed. A `MERGE OK` on the fixed head is the only verdict that closes the round — the fix agent's own summary is not one.
8. **Wait on the PID, never `pgrep -f` your own pattern.** A `for i in $(seq 1 27); do pgrep -f "agy -p" || break; sleep 20; done` loop matches its own bash wrapper command line (which contains `agy -p`), so it always burns every iteration before exiting. Use `kill -0 <pid>` (or bracket the pattern, `pgrep -f "[a]gy -p"`) in the wait loop and poll the `-out.txt` size for completion.
9. **A re-review that lands after the merge still counts.** If `git log -1` shows `Merge pull request #N` at the same head you reviewed, the owner merged while your review ran. Report the verdict on that head anyway, and pass any remaining non-blocking P3 to the user as a follow-up instead of discarding it.

## Verification and CLI

```bash
python3 -B scripts/conform.py
npm run typecheck && npm test && npm run bench
npx tsx references/surgical-orchestration.ts --dry-run references/build-plan.json
npx tsx references/surgical-orchestration.ts --review references/build-plan.json
```

## Pitfalls

- **Build plan schema mismatch:** The CLI validates against `references/build-plan-schema.json` which expects `{ description, changes: [{filePath, description, type: add|modify|delete}] }`. Do NOT use a `steps` array with `stepId`, `parentFolder`, `verificationCommands` — that format is for a different planner. Pass the minimal JSON schema above to the CLI, and use the `agentplan` format (blueprint + `@JOB` lines) per `references/blueprint-plan-format.md` for subagents (see "Build Plan Formats" below). A schema validation error `requires description and non-empty changes` means the wrong structure was passed.
- **Single-scope bypass:** If all changes resolve to one parent folder (e.g., multiple files under `src/components/`), the orchestrator adds zero parallel gain. Build directly, run gates, then invoke read-only post-build review (Step 4) instead of forcing `WORKER`/`VERIFIER` fan-out.
- **Convex codegen before typecheck:** After modifying Convex schema or HTTP actions, run `npx convex codegen` *before* `npm run typecheck` — the generated bindings must exist for TS to pass.
- **Live-verify after deploy:** For web changes requested as "set it up", commit, push, deploy, then `curl` the live endpoints. A local green test suite does not prove the deployed config matches; deployed runtime config/env (e.g., public keys and feature flags) must match the repo.
- **Divergent-branch sync:** re-landing one branch's fixes onto another is a cherry-pick portfolio, not a plain merge. Deduplicate merged worker commits (two-parent commits carry no unique content), port conflicted hunks onto the refactored base instead of picking a side, and after merging prove `git diff --quiet <verified-tip>` — clean auto-merges can duplicate lines both sides added. Full recipe: [`references/branch-sync-replay.md`](references/branch-sync-replay.md).

Importing `references/surgical-orchestration.ts` programmatically never invokes `main()` (`isCliEntryPoint()` guard). For TS verification traps and mirror hygiene, see [`references/verify-skill-typescript.md`](references/verify-skill-typescript.md).

## Build Plan Formats — Two Distinct Wire Formats

The skill uses **two different plan formats** for different consumers:

1. **JSON Schema format** (`references/build-plan-schema.json`) — for CLI validation (`--dry-run`, `--review`). Required fields: `description` (string), `changes[]` (array of objects with `filePath`, `description`, `type: add|modify|delete`). This is what the TypeScript CLI parses and validates.

2. **Agentplan format** (`references/blueprint-plan-format.md`) — for subagent communication. Field-tagged, newline-delimited, `|`-separated (`@META`, `@FACT`, `@JOB`, `@SEQ`, `@EXIT`, etc.). This is the wire format passed to WORKER/VERIFIER subagents; it is NOT validated by the CLI.

**Pitfall:** Do not feed an agentplan-format block to the CLI `--dry-run`; it will fail schema validation. Do not feed a JSON-schema plan to a subagent; it will not parse the `@TAG` lines. Generate the correct format for the consumer: JSON for the CLI, agentplan for subagents.

## References

| Asset | Purpose |
| --- | --- |
| [`references/orchestrator.ts`](references/orchestrator.ts) | Public barrel re-exporting engine, manager, compactor, classifier, and review types |
| [`references/engine.ts`](references/engine.ts) | Concurrent bounded worker pool, `FAILED` short-circuit, and test-fixer orchestration |
| [`references/subagent-manager.ts`](references/subagent-manager.ts) | Pre-slot scope validation, `try/finally` slot release, and `AbortSignal` timeouts |
| [`references/security.ts`](references/security.ts) | `[SCOPE_INVALID]` containment checks, `resolveScopedPath`, and `openScopedFile` (`O_NOFOLLOW`) |
| [`references/review-layer.ts`](references/review-layer.ts), [`references/classifier.ts`](references/classifier.ts) | Dual-lane `StandardCodeReviewer`, unified `defaultClassifyFile`, and `compose()` `2 + 2` reducer |
| [`references/compactor.ts`](references/compactor.ts), [`references/debrief.ts`](references/debrief.ts), [`references/types.ts`](references/types.ts) | Token compaction, SHA-256 loop guard, shared types, and `serializeJobCard()` |
| [`references/instructions.ts`](references/instructions.ts), [`references/test-fixer.ts`](references/test-fixer.ts), [`references/hermes-adapter.ts`](references/hermes-adapter.ts), [`references/surgical-orchestration.ts`](references/surgical-orchestration.ts) | Prompt builders, bounded `TEST_FIXER`, Hermes/dry-run adapters, and guarded CLI |
| [`references/jobcard-schema.json`](references/jobcard-schema.json), [`references/debrief-schema.json`](references/debrief-schema.json), [`references/subagent-exit-schema.json`](references/subagent-exit-schema.json), [`references/build-plan-schema.json`](references/build-plan-schema.json) | Draft `2020-12` strict (`unevaluatedProperties: false`) schemas |
| [`references/orchestrator-prompt.md`](references/orchestrator-prompt.md), [`references/subagent-prompt.md`](references/subagent-prompt.md), [`references/blueprint-plan-format.md`](references/blueprint-plan-format.md) | Orchestrator/subagent prompts and verified-fact blueprint specification |
| [`references/pitfalls.md`](references/pitfalls.md), [`references/verify-skill-typescript.md`](references/verify-skill-typescript.md), [`references/verify-then-sync.md`](references/verify-then-sync.md), [`references/verify-then-sync-drift-triage.md`](references/verify-then-sync-drift-triage.md), [`references/verify-then-sync-parallel-push.md`](references/verify-then-sync-parallel-push.md) | Field pitfalls, TS/tsx verification recipe, and post-refactor verification/sync workflows |
| [`references/branch-sync-replay.md`](references/branch-sync-replay.md) | Divergent-branch sync: cherry-pick replay across refactored bases, package.json/lock conflict resolution, verified-tree merge proof and remote checks |

## Related Skills

- `surgical-implementation` — single-scope structured build and gate execution.
- `surgical-audit` — zero-mutation 10-lens diagnostic audit before or after implementation.
- `surgical-investigation` — read-only forensic investigation and scope discovery.
- `surgical-building` — procedural 3D/spatial orchestration using shared sandbox contracts.

## Author

TeacherEvan, Hermes Agent (based on a Gemini AI architectural review)

## License

MIT — see [`LICENSE`](LICENSE).
