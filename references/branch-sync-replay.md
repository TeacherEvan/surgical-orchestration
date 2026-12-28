# Branch Sync Replay — re-landing one divergent branch's fixes on another

## When this applies

Two lines diverged: local `main` holds remediation commits that were never pushed, and upstream `origin/main` has moved on with newer refactors + different work. `git rev-list --count origin/main..main` and the reverse are both non-zero; `git merge-base` is old. The goal is to rebuild `main`'s unique fixes as a linear series on top of `origin/main`, verify, then move `main` and push.

Preconditions: `git status` clean (or deliberately finish/abort a stale cherry-pick from another session — never start a replay on a dirty tree), `git fetch origin --prune` done, remote refs re-read.

## Procedure

### 1. Map the divergence before touching refs

```bash
git log --graph --oneline --decorate main origin/main | head -60
git rev-list --count origin/main..main; git rev-list --count main..origin/main
git log --reverse --topo-order --no-merges --format='%h %s' origin/main..main
```

- **Merge commits masquerade as duplicate pairs.** Audit/remediation branches merge worker worktrees, so two commits share one message (short copy + long copy). Check parents: `git show -s --format='%P' <sha>` — a two-parent commit is a merge and carries no unique content. Cherry-pick only the single-parent content commit, once.
- `git cherry <target> <branch>` marks patch-equivalent commits (`-`) vs not (`+`); use it to confirm what is truly unique before replaying.
- A stash/backup branch costs nothing: `git branch -f backup/<line>-pre-sync-<date> main`, then `git switch -c sync/<name> origin/main`.

### 2. Replay one commit at a time

`git cherry-pick <sha>`; on conflict, **re-express the semantic change on the current refactored base** — never take a whole conflict side.

Common conflict shapes and resolutions:

| Shape | Resolution |
| --- | --- |
| Upstream extracted the target code into a new module (`splash-engine.ts`, `quick-add/payload.ts`) | Move the fix's delta into the new module; extend its input types/builders for the new fields the fix introduced; keep the component's re-exports so existing imports/tests still resolve |
| A cherry-picked test/import references something a later cleanup removed | Land a tiny follow-up commit (`fix(...): import X for ...`) instead of rewriting history mid-replay |
| `package.json` conflict: upstream bumped a dep; commit moved it `dependencies` → `devDependencies` | Keep the newer upstream semver AND apply the structural move; rebuild `devDependencies` sorted, keeping bumped versions |
| `package-lock.json` conflict | `git checkout --ours package-lock.json && npm install --package-lock-only --ignore-scripts --no-audit --no-fund`; confirm the lock's root `devDependencies` and installed versions match `package.json` |
| `allowScripts` / lockfile version drift | Align `allowScripts` keys to the exact versions in `package-lock.json` (`node_modules/<pkg>.version`); drop entries no longer installed |

- Do not hand-edit a conflicted JSON file with a line patcher — syntax validation rejects conflict markers. Rebuild from `git show :2:package.json` in Python (`json.loads` → edit → `json.dumps(indent=2)`), then regenerate the lock.
- `git add` only the resolved files (leave unrelated untracked leftovers out), then `GIT_EDITOR=true git cherry-pick --continue`.
- After any pick that touched production code: run `npx tsc --noEmit` and the focused tests for the touched area before the next pick; a conflict is cheap to fix locally and expensive three commits later.

### 3. Prove the sync is complete before merging

```bash
git diff --name-status main sync/<name>    # must show ONLY upstream-only work — nothing main had is lost
git diff --stat origin/main sync/<name>    # must show exactly the replayed fixes
```

Run the repo's full gate list (lint, typecheck, schema/CSP guards, unit, backend, build) on the sync tip.

### 4. Merge to main and prove the tree

```bash
git checkout main && git merge --no-ff --no-edit sync/<name>
# resolve conflicts in favour of the verified sync tree:
git diff --name-only --diff-filter=U | xargs git checkout --theirs --
git diff --name-only --diff-filter=U | xargs git add --
git diff --quiet sync/<name> || git diff --stat sync/<name>   # must be empty
```

**The post-merge tree diff is mandatory.** A path that merged *cleanly* can still be wrong: when both branches added the same call near identical context, git keeps both and nobody sees a conflict marker. Fix any residual diff with `git checkout sync/<name> -- <file>` + `git add`, re-run the diff until silent, then commit the merge.

### 5. Push and verify remote state

```bash
git -c http.version=HTTP/1.1 push origin main     # when the host drops GnuTLS connections
git ls-remote origin refs/heads/main              # must equal git rev-parse main
[ "$(git rev-parse main^{tree})" = "$(git rev-parse sync/<name>^{tree})" ] && echo tree-identical
gh run list --branch main --limit 1 && gh run view <run-id>
```

If the CI run shows jobs that failed with zero steps, read the annotations before calling it a test failure: `The job was not started because your account is locked due to a billing issue.` (or `0s startup_failure`) is an external billing/permission blocker, not a red build — report it as such and cite the local gates.

## Pitfalls

- **Do not `reset --hard` main before the sync tree is proven a superset** — backup refs are local only; a reset is only safe after `git diff --name-status main sync` shows no losses.
- **Stale in-flight cherry-pick:** `.git/CHERRY_PICK_HEAD` from a dead session means the working tree already contains a partially applied commit; inspect `git status` and either resolve that pick first or `git cherry-pick --abort` deliberately.
- **Untracked leftovers from other sessions** (`docs/audits/*.md`, WIP folders like `src/lib/backend/`) are not yours: leave them untracked, exclude them from every `git add` and list them in the close-out.
