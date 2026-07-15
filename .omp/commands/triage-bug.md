---
description: Stop-the-Line triage on a reported bug — reproduce → localize → reduce → root-cause fix → regression test.
argument-hint: "<bug description> | <failing test> | <log path>"
---

# Triage-Bug Command

Run a Stop-the-Line triage on a reported bug or unexpected failure. Forces reproduction → localization → reduction → root-cause fix → Prove-It regression test, in that order.

## Arguments

- `$ARGUMENTS`: bug description, failing test name, error message, or path to a transcript / log file. If the user already pasted a stack trace or repro, `$ARGUMENTS` may be empty — pull from the latest user message.

## Workflow

Invoke the `debugging-triage` skill (`skill://debugging-triage/SKILL.md`). Do **not** edit source code until Step 5.

### 1. Stop-the-Line check

Confirm:

- Nothing else is in flight that masks the bug (no half-applied edits, no pending plan).
- The user's report (or `$ARGUMENTS`) gives enough to reproduce. If not, ask one targeted question — repro steps, exact command, package, or stack trace.

### 2. Reproduce

Run whatever reproduces the failure:

- Failing test → `pkg <package>/test:ts -- -t "<filter>"`
- TUI / runtime issue → minimal command sequence in `coding-agent`
- Native bug → focused `pkg test:rs` filter on the affected crate
- Provider-specific bug → smallest provider call that triggers it

If the bug is non-reproducible on demand, follow the non-repro subtree in the skill (timing / env / state / random) and instrument with `logger.debug` — do not fix from intuition.

### 3. Localize

Use the right tool — not blanket `search`:

- `lsp.references` to map every callsite of the suspect symbol.
- `lsp.hover` / `lsp.definition` to understand the contract.
- `git log -p <path>` / `git bisect` for regressions.
- `~/.omp/logs/omp.YYYY-MM-DD.log` for runtime traces.
- `debug` (DAP) for stepping through hangs.

State, in writing, the layer the failure lives in (coding-agent runtime, ai provider, tui rendering, agent state machine, natives FFI, extensibility, tests).

### 4. Reduce

Strip the repro to the minimum that still triggers the failure. If reduction makes the bug disappear, you removed the trigger — bisect what was removed.

### 5. Root cause + Prove-It test (single commit)

Now, and only now, write code:

1. Add the failing regression test first. Run it. Confirm it fails for the **right reason** — not import error, not wrong fixture, but the actual contract violation.
2. Fix every path the root cause spans (transcript rebuild + live streaming + merge in tool-execution.ts when applicable — see `AGENTS.md` → "Streaming tool previews"). Patching one path is the failure mode.
3. Re-run the regression test. It passes.
4. Run narrow verification:
   - `pkg <affected-package>/check`
   - `pkg <affected-package>/test:ts`
   - For exported-symbol fixes, re-confirm `lsp.references` callsites are still consistent.

### 6. Report

Output a short summary:

```markdown
## Triage Result

**Repro:** <one line — exact command or scenario>
**Layer:** <coding-agent | ai | tui | agent | natives | extensibility | tests>
**Root cause:** <one or two sentences naming the actual cause, not the symptom>
**Paths fixed:** <list of files; explicitly call out multi-path fixes>
**Regression test:** <test name + file path>
**Verification:** <commands run, results>
```

Do not yield until the regression test fails-without-fix and passes-with-fix is verified.

## Refusal Conditions

Refuse to "just patch" a symptom and ship — that violates `<contract>` and `<code-integrity>`. If the user explicitly overrides ("just dedupe it at render time, ship it"), proceed only after stating in writing what the symptom fix masks and what follow-up the real fix needs.

## Output

Final output is the triage summary above plus the diff for review. Do not pre-summarize the diff; the user can read it.
