---
description: Reject literal-tautology test bodies (expect(true).toBe(true), expect(false).toEqual(false), etc.) — assertions must defend an externally observable contract per AGENTS.md
condition: "expect\\(\\s*(true|false)\\s*\\)\\.(toBe|toEqual|toStrictEqual)\\(\\s*(true|false)\\s*\\)|expect\\(\\s*(true|false)\\s*\\)\\.(toBeTruthy|toBeFalsy)\\("
scope: "tool:edit(**/*.test.{ts,tsx,js,jsx}), tool:write(**/*.test.{ts,tsx,js,jsx}), tool:edit(**/*.spec.{ts,tsx,js,jsx}), tool:write(**/*.spec.{ts,tsx,js,jsx})"
---

**Do not write literal-tautology assertions.**

Patterns this rule blocks (they assert nothing about the system under test):

```ts
expect(true).toBe(true);          // tautology
expect(false).toBe(false);        // tautology
expect(true).toEqual(true);       // tautology
expect(true).toBeTruthy();        // assertion on a literal
expect(false).toBeFalsy();        // same
```

These are universally placeholder-shaped — the test passes for any version of the code, including a fully broken one. `AGENTS.md` → "Testing Guidance" treats them as broken tests.

## Why it's wrong

A test must defend a **concrete, externally observable contract** of the system under test:

- a return value
- a state transition
- a rendered output
- an error mapping
- a regression boundary

A literal-tautology assertion defends none of those. It exists only to make the test runner record a green checkmark.

## What to write instead

Trace the assertion back to a real contract:

```ts
// WRONG — proves nothing
it("creates a session", () => {
	createSession();
	expect(true).toBe(true);
});

// RIGHT — defends the actual contract
it("creates a session with a stable id and starting state", () => {
	const session = createSession({ cwd: "/tmp/x" });
	expect(session.id).toMatch(/^ses_[A-Za-z0-9]+$/);
	expect(session.state).toBe("idle");
	expect(session.cwd).toBe("/tmp/x");
});
```

If you cannot name the contract in one sentence, do not add the test. From `AGENTS.md`:

> Every new test must defend one **concrete, externally observable contract**: behavior, output shape, state transition, error mapping, or a regression-prone parsing boundary. If you cannot name the contract, do not add the test.

## Related forbidden patterns (not regex-detectable, still rejected)

These are not interdicted by this rule because they require semantic analysis, but they are equally forbidden under `AGENTS.md`. Reject them in review (`code-review` skill):

- Bare `not.toThrow()` without a contract — "the function ran" is not a contract.
- Length-grew checks (`expect(arr.length).toBeGreaterThan(0)` after the test itself appended).
- Non-empty string checks on output the test built.
- "Prompt exists" checks without a semantic assertion on prompt content.
- Singleton-identity assertions on freshly imported modules.

## See also

- `skill://code-review` — five-axis review including test-quality bar.
- `AGENTS.md` → "Testing Guidance".
