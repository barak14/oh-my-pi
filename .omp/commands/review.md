---
description: Five-axis review (correctness, readability, architecture, security, performance) on the current diff scope.
argument-hint: "<sha> | staged | <path> | <sha-a>..<sha-b>"
---

# Review Command

Run a five-axis review of the current change set, scoped to whatever the user passed in `$ARGUMENTS` (or `git diff main` by default).

## Arguments

- `$ARGUMENTS`: optional review target. Accepts:
  - omitted → `git diff main`
  - `staged` → `git diff --cached`
  - `<sha>` → `git show <sha>`
  - `<sha-a>..<sha-b>` → `git diff <sha-a>..<sha-b>`
  - `<path>` (file or directory) → review the diff scoped to that path against `main`

## Workflow

Invoke the `code-review` skill (`skill://code-review/SKILL.md`). Load the security checklist (`skill://code-review/security-checklist.md`) when the diff touches process execution, provider/model boundaries, file system writes outside test fixtures, hooks/extensions, or native FFI.

### 1. Establish scope

```bash
# Default: branch diff
git diff main

# Or whatever $ARGUMENTS resolved to
```

If the diff is empty, stop and tell the user. Don't review nothing.

### 2. Understand intent

Read the linked plan, issue, or PR description. If none exists and the change is non-trivial, surface it as an **Important** finding ("no plan link — intent unclear") and continue with the diff alone.

### 3. Delegate

Spawn the `reviewer` subagent with:

- The resolved diff scope.
- The five-axis structure from `code-review` SKILL.md.
- An instruction to enforce omp rules from `AGENTS.md` (no `any`, no `console.*` in coding-agent, `hookFetch` only, no `mock.module()`, contract-level tests, generated `models.json` not edited directly, etc.).
- The output template from the skill.

For high-blast-radius changes — auth, agent runtime, ai package transforms, native crate updates, prompt assembly — fan out to `reviewer` + `librarian` (cross-checks against external docs / source) in the **same turn** so they run in parallel, then synthesize.

### 4. Synthesize

Aggregate findings into one report using the skill's output template. Resolve duplicates between subagents. Promote any Critical finding from any subagent to a merge blocker. Always include at least one "Done well" item.

### 5. Verdict

- **APPROVE** — no Critical findings; Important findings either fixed or acknowledged.
- **REQUEST CHANGES** — at least one Critical finding, or unresolved Important findings on a high-risk path.

## Skip Conditions

Skip the fan-out (single `reviewer` invocation is enough) only when **all** of the following are true:

- Diff < 50 lines.
- Touches ≤ 2 files.
- Does not touch auth, providers, agent loop, prompt assembly, hooks, extensions, native code, or `packages/ai/src/models.json`.
- No new dependencies added.

Otherwise, default to fan-out.

## Output

The slash command's final output is the synthesized review report. Do not summarize the report afterwards — the report stands alone.
