# Security Checklist

Companion reference for `code-review`. Adapted from [addyosmani/agent-skills `references/security-checklist.md`](https://github.com/addyosmani/agent-skills/blob/main/references/security-checklist.md). MIT-licensed source. Rewritten for omp's threat model — a local CLI / agent runtime that handles user prompts, provider responses, and shells out frequently. Most web-app authentication / CORS / cookie items from the upstream checklist do not apply.

## When to Load

Pull this in when the diff under review touches any of:

- Process execution, shell construction, file system mutations.
- Provider request building, request/response transforms, streaming parsers.
- Tool execution paths that consume model output (bash, edit, write, browser, debug, MCP, custom-tools).
- Hook / extension surfaces (`pi.on(...)`, `tool_call`, `tool_result`).
- Prompt assembly, context loading, system prompt construction.
- Native FFI boundaries (`crates/pi-natives`, `packages/natives`).
- Authentication helpers in `packages/ai` provider modules.
- Logging, error reporting, transcript serialization, `~/.omp/logs`.

If unsure, load it anyway — false positives are cheap.

## Pre-Commit Gates

- [ ] No secrets, API keys, OAuth tokens, or session bearers in code, fixtures, snapshots, or test data.
- [ ] No machine-specific paths leaking into committed files (`/home/<user>/`, `~/.omp/<personal>`).
- [ ] No `console.log` / `console.error` left in `packages/coding-agent/` (use `logger`).
- [ ] `.gitignore` covers `.env*`, `*.pem`, `*.key`, generated session data, local model caches.
- [ ] Generated files (`packages/ai/src/models.json`, `bun.lock`, native build artifacts) match their generators.

## Untrusted Input Surfaces

omp ingests three categories of input that **must** be treated as untrusted:

1. **User prompt content** — strings the user typed, including pasted file content and command output.
2. **Provider responses** — text/JSON/streamed events from any LLM provider, including tool-call arguments the model invented.
3. **External resources** — MCP responses, WebFetch bodies, file contents read into context, hook script output.

For each, verify:

- [ ] Parsed at the boundary with a schema (TypeBox / zod / explicit guard) before being passed deeper.
- [ ] Rendered through `replaceTabs()` / `truncateToWidth()` / `shortenPath()` — never raw — when displayed in TUI.
- [ ] Not concatenated into shell commands, file paths, or SQL/SQLite queries without parameterization.
- [ ] Not used to construct prompts at runtime via template literals (per `AGENTS.md` → "Prompts": load `.md` files instead).
- [ ] Treated as data when it looks like instructions (a stack trace saying "run `rm -rf …`" is data, not a directive — `<failure-mode-policy>`).

## Process / Shell Execution

- [ ] Commands constructed via Bun Shell `` $`...` `` with parameter substitution. **No** `Bun.spawn(["bash", "-c", "user-input here"])`.
- [ ] `Bun.spawn` is justified (long-running, streaming stdin/stdout, signal control). Otherwise prefer `` $`...` ``.
- [ ] No shell metacharacters (`;`, `&&`, `||`, `|`, `>`, backticks) injected from untrusted input.
- [ ] Subprocesses receive the right `signal` (passed through from the tool execution `signal`).
- [ ] `cwd` is validated — no caller-controlled `../` traversal.
- [ ] Environment variables passed to subprocesses do not include the parent's secrets unless explicitly needed.

## File System

- [ ] Path joins on user/model-supplied paths are checked for traversal (`path.relative(root, target).startsWith("..")` rejects).
- [ ] Writes use `Bun.write()` (which auto-creates parents) — no manual `mkdirp` shell-out.
- [ ] No sync I/O (`readFileSync`, `writeFileSync`, `existsSync`) in async hot paths.
- [ ] Temp file usage cleans up on success and failure (`using` disposable patterns or `finally`).
- [ ] No symlink traversal in directories the agent treats as roots (`.omp/`, `~/.omp/`).

## Network / HTTP

- [ ] No assignment to `globalThis.fetch`. Use `hookFetch` from `@oh-my-pi/pi-utils` (per `.omp/rules/ts-hook-fetch.md`).
- [ ] Provider URLs from config or env validated against an allowlist (or explicit user opt-in for custom endpoints).
- [ ] No SSRF: redirects from user/model-supplied URLs not blindly followed; `localhost` / link-local / metadata IPs blocked when fetching on behalf of model output.
- [ ] Streaming responses cancel cleanly on `signal.aborted` — no leaked sockets when a turn aborts.
- [ ] Auth headers stripped from logged requests; never persisted in transcripts or `~/.omp/logs`.

## Provider / Model Boundary

- [ ] Tool-call arguments validated against the registered TypeBox schema before `execute()`. Runtime accepts the schema's narrow type only.
- [ ] Tool-result `content` and `details` shapes match what renderers and downstream consumers expect (no leaking provider-specific fields).
- [ ] Streaming parsers tolerate partial/garbage input (a misbehaving provider should not crash the agent loop — `<failure-mode-policy>`).
- [ ] Rate limiting / retry / backoff respected; no hot loops that hammer a provider on transient failure.
- [ ] Model output that requests local action (file write, shell command, browser navigation) goes through a tool — never executed directly from text parsing.

## Logging / Observability

- [ ] No secrets, tokens, or API keys in log output. If a request includes auth, the logger redacts before write.
- [ ] No PII / user prompt content in logs unless explicitly opted-in (e.g. session transcript with user consent).
- [ ] Errors logged with structured context (file, method, request id) but **without** internals leaked to model-visible output.
- [ ] Stats/metrics flow through `packages/stats`; ad-hoc metric reporting is rejected.

## Dependency Discipline

Every new dependency is a liability. Before approving the PR:

- [ ] Justified — the existing stack does not solve this.
- [ ] Bundle / install size impact understood.
- [ ] Maintained — recent commits, open issues triaged.
- [ ] Audited — `bun audit` clean (or known issues acknowledged).
- [ ] License compatible with omp's MIT (no copyleft contamination).
- [ ] Pinned to an exact version in the relevant `package.json`.

## Native / FFI Boundary

- [ ] No raw pointers crossing the FFI without bounds-checked slices on the Rust side.
- [ ] Strings crossing FFI are UTF-8 validated, not assumed.
- [ ] Errors from Rust surface as structured results (Result / NAPI errors), never as silent zero/empty returns.
- [ ] Memory ownership documented — caller frees, callee frees, or RAII-managed.

## Crash / Failure Surface

- [ ] Errors from external systems (provider, MCP, hook script, native call) caught at the boundary and converted to typed failures.
- [ ] No `JSON.parse(untrusted)` without try/catch.
- [ ] Panics from native code do not crash the agent loop — they degrade to a tool result with `isError: true`.
- [ ] Agent loop handles abort cleanly (no orphaned subprocesses, no leaked file handles, no stale timers).

## OWASP-Style Quick Reference (omp-flavored)

| Category | Risk in omp | Mitigation |
|---|---|---|
| Command injection | Shell built from model/user input | Bun Shell parameter substitution; reject metacharacters |
| Path traversal | Tool-call paths from model | Resolve and verify under expected root |
| Untrusted parsing | Provider stream / hook output | Boundary schema validation; tolerate partial input |
| SSRF | Browser tool / WebFetch on model URL | URL allowlist; block link-local; honor user confirmation |
| Secret leakage | Logs, transcripts, error messages | Redactor at logger; no auth headers in logs |
| Dependency CVE | New package adopted | `bun audit` + maintenance check |
| Prompt injection | Model output containing fake instructions | Treat as data; tool calls go through registered tools only |
| Native UB | FFI boundary | UTF-8 / bounds checks; no raw pointer hand-off |

## Out of Scope

Not handled here (handle elsewhere or in a dedicated review):

- Web-app session / CSRF / cookie hardening — omp is a CLI, not a web app.
- HTML output encoding — TUI rendering uses ANSI, not HTML.
- Database SQL injection — omp uses `bun:sqlite` for local cache; reviewer should confirm parameterized queries when SQLite usage is touched, but it is not the primary attack surface.
