# omp serve — Local Web UI Server

`omp serve` runs the coding agent as a local HTTP + WebSocket server hosting a browser
client: one process, many live agent sessions, across many project directories. It is the
foundation for a desktop app in the style of VS Code's agent pane or opencode's desktop
client — an Electron (or similar) shell would spawn `omp serve` (or embed
`startServeServer`) and point its webview at it. Nothing in the server assumes a browser
tab; the shell owns the window, the server owns the agents.

```bash
omp serve [--port <n>] [--host <s>] [--token <s>] [--no-auth]
omp --mode serve   # equivalent long form
```

| Flag | Default | Meaning |
| --- | --- | --- |
| `--port <n>` | `1357` | Listen port (`0` binds an ephemeral port; the handle reports the bound one) |
| `--host <s>` | `127.0.0.1` | Bind host. Non-loopback prints a loud warning: anyone who can reach it controls the agent |
| `--token <s>` | random UUID | Pin the auth token instead of generating one per launch |
| `--no-auth` | off | Disable auth entirely (`token: null`) |

At startup the server prints the click-to-open URL (`http://127.0.0.1:1357/?token=…`) and
parks until SIGINT/SIGTERM, then disposes every live session before exiting.

Primary implementation (all under `packages/coding-agent/src/modes/serve/`):

| File | Role |
| --- | --- |
| `serve-mode.ts` | `Bun.serve` wiring: routing, auth, WS upgrade, `startServeServer` / `runServeMode` |
| `http.ts` | REST API (`/api/*`) — listing and live-session lifecycle only |
| `live-sessions.ts` | `LiveSessionRegistry`: one `AgentSession` + one `RpcSessionHost` per open conversation |
| `static-assets.ts` | Client asset sourcing: embedded archive / prebuilt dist / dev-tree rebuild |
| `embedded-client.ts` + `embedded-client.generated.txt` | Base64 gzip-tar archive of the built client, embedded at release time |
| `client/` | React SPA sources (`App.tsx`, `connection.ts`, `conversation.tsx`, `approvals.tsx`, `api.ts`, `markdown.tsx`, `styles.css`) |

Session construction lives in `src/main.ts` (`createServeSessionFactory`); the shared RPC
host lives in `src/modes/rpc/rpc-mode.ts` (`createRpcSessionHost`).

## Architecture

```
browser / desktop shell
   │  GET /            (static, unauthenticated)
   │  /api/* + token   (REST: projects, sessions, live lifecycle)
   │  /api/live/:id/ws (WebSocket, RPC frame protocol)
   ▼
Bun.serve  (serve-mode.ts)
   ├── handleStatic()          static-assets.ts   SPA + assets
   ├── handleApi()             http.ts            REST
   └── ws upgrade ─────────────▼
        LiveSessionRegistry    live-sessions.ts
           one entry per open conversation:
           ┌────────────────────────────────────────────┐
           │ AgentSession  (createServeSessionFactory)  │
           │ RpcSessionHost (createRpcSessionHost)      │
           │ Set<WebSocket>  subscribers, not owners    │
           └────────────────────────────────────────────┘
```

Everything conversational — prompts, streamed events, tool cards, extension UI
(approvals, ask dialogs) — flows over the per-session WebSocket as **RPC frames**, the
same newline-delimited JSON protocol documented in [rpc.md](./rpc.md). REST covers only
what frames can't: discovery and lifecycle.

### RpcSessionHost: one protocol, two transports

`omp serve` did not fork the RPC protocol. `rpc-mode.ts` was refactored into a
transport-agnostic `RpcSessionHost` that owns everything the protocol needs around one
`AgentSession`: command handling, extension UI bridging, host tool/URI bridges, the
subagent registry, and deferred shutdown.

- `omp --mode rpc` binds the host to stdio (`readJsonl(Bun.stdin)` in, JSONL out).
- `omp serve` binds it to WebSockets: inbound frames go through `dispatchFrame()`,
  outbound frames are serialized once and fanned out to every subscribed socket.
- `performShutdown` is transport-specific: the stdio adapter exits the process; serve
  disposes the live session in the registry.

Protocol changes made for RPC mode are therefore automatically available to the web UI,
and vice versa.

### Live session lifecycle

`LiveSessionRegistry.create(cwd, sessionPath?)`:

1. Calls the `ServeSessionFactory` for `cwd` — settings are re-scoped per project via
   `settings.cloneForCwd(cwd)`, so one server process honors each project's own config.
2. With `sessionPath`, resumes that persisted transcript using the same mechanism as ACP
   `session/load`: fresh session, then `switchSession(sessionPath)`. Any failure disposes
   the half-built session.
3. Creates the `RpcSessionHost` with an `output` sink that broadcasts each frame to the
   socket set.

The registry key is the session id at creation time and stays stable even though the
session's own id mutates on `new_session` / `switch_session` frames — clients address the
handle, not the current id.

**Sockets are subscribers, not owners.** Closing the browser tab (or losing every socket)
leaves the agent running; reconnecting re-attaches to the live stream. Only an explicit
`DELETE /api/live/:id`, an extension-requested shutdown, or server shutdown disposes the
session. Multiple sockets may subscribe to one session simultaneously.

Session factory differences vs ACP (`createServeSessionFactory` in `main.ts`):

- `hasUI: true` — the ask tool and approval prompts work, surfaced as extension-UI frames
  the web client renders as dialogs.
- On-disk `.mcp.json` discovery stays enabled (no client owns MCP config in serve mode;
  ACP clients supply MCP servers over the protocol).
- The factory returns `setToolUIContext` so each live session installs its
  WebSocket-backed extension UI context.

Serve mode also applies the RPC default setting overrides (workflow-altering `todo.*`,
`task.*`, `advisor.*`, … reset to built-in defaults) and disables auto title generation
(`PI_NO_TITLE=1`), same as `--mode rpc`.

## Auth model

- Token: `--token` value, else a fresh `crypto.randomUUID()` per launch; `--no-auth`
  disables checks entirely.
- Every `/api/*` request (REST and WS upgrade) requires the token; comparison is
  timing-safe. Two carriers are accepted:
  - `Authorization: Bearer <token>` header;
  - `?token=` query parameter — required for WebSocket connects, where browsers cannot
    set headers. On first load the client persists a `?token=` value to localStorage and
    strips it from the URL bar (`history.replaceState`); REST calls then use the Bearer
    header, WS connects re-append the query param, and a 401 shows a token prompt.
- Static assets (`/`, the SPA bundle) are served **unauthenticated** — the client is not
  secret; every capability sits behind `/api/*`.
- Loopback bind is the default. The token grants full agent control (tool execution
  included), so treat a non-loopback bind + token like an SSH credential.

## REST API

All routes live in `http.ts`; conversational traffic never goes through REST.

| Route | Method | Behavior |
| --- | --- | --- |
| `/api/health` | GET | `{ ok: true, version }` |
| `/api/projects` | GET | Projects derived from a `SessionManager.listAll()` scan, grouped by `cwd` (`{ cwd, sessionCount, lastModified }`), newest first. Live sessions in a cwd count as a project before any transcript is persisted |
| `/api/projects` | POST | Validates `{ cwd }` is an absolute existing directory. No server-side persistence — a project materializes durably once a session is created in it |
| `/api/sessions?cwd=` | GET | Persisted sessions for one project as `WireSessionInfo` — `SessionInfo` minus the bulky `allMessagesText`, dates as epoch ms |
| `/api/live` | GET | Currently live sessions (`{ id, cwd, sessionPath }`) |
| `/api/live` | POST | `{ cwd, sessionPath? }` → create (or resume) a live session. A missing `sessionPath` file is a 400 — `switchSession` would silently start an empty session otherwise |
| `/api/live/:id` | DELETE | Dispose the live session, close subscriber sockets (code 1001) |
| `/api/live/:id/ws` | GET (upgrade) | WebSocket carrying RPC frames; server sends `{ type: "ready" }` on open |

## Web client

React SPA under `src/modes/serve/client/`, layout: project rail → session list →
conversations. Open conversations stay **mounted** (hidden when inactive) so switching
projects or sessions never tears down a streaming WebSocket. `connection.ts` owns the
socket + frame correlation; `conversation.tsx` renders the transcript (streamed text,
thinking blocks, tool cards); `approvals.tsx` renders extension-UI frames (tool approval,
ask dialogs) and answers them with `extension_ui_response` frames.

## Client asset pipeline

`static-assets.ts` resolves assets from three sources, in order:

1. **Embedded archive** — `embedded-client.generated.txt` holds a base64 gzip tar of the
   built client. At runtime it is decoded and extracted to a tmpdir once per process.
   This is the only viable source in compiled binaries and the prepacked npm bundle,
   which ship neither client sources nor `dist/webui-client`.
2. **Prebuilt dist** — `dist/webui-client` when present.
3. **Dev tree** — rebuilds on demand when the built output is missing or older than the
   client sources (mtime check), so `omp serve` from a source checkout just works.

Build scripts (`packages/coding-agent/scripts/`):

- `build-webui-client.ts` — Tailwind v4 compile (class-candidate extraction from
  `className` attributes) + minified `Bun.build` bundle + static `index.html` into
  `dist/webui-client`. Mirrors `packages/stats/build.ts`.
- `generate-webui-bundle.ts` — `bun run gen:webui` builds the client and writes the
  embedded archive; `gen:webui:reset` restores the checked-in state (an **empty** file —
  the runtime treats blank content as "no archive embedded" and falls back to source
  builds). Mirrors the stats client bundle scripts.

`gen:webui` is wired into `build-binary.ts`, `bundle-dist.ts`, and
`scripts/ci-release-build-binaries.ts`, so releases always carry the embedded client.

## Desktop app direction (planned)

Serve mode is the backend of a planned desktop app in the style of VS Code's agent pane
/ opencode's desktop client. The roadmap (decided at design time, not yet shipped) runs
browser-first: session quality-of-life via existing RPC frames (model picker, slash
palette, rename/compact/export), then a project-scoped file explorer, a git review pane,
and a terminal pane (`PtySession` from `@oh-my-pi/pi-natives`) — the Electron shell
comes last, once the browser UI is daily-driven. Interim desktop shell:
`chromium --app=http://127.0.0.1:1357/?token=…`.

Decided shape of the Electron phase:

- **Sidecar subprocess, not embedding.** omp is Bun-native (`bun:sqlite`, `Bun.serve`),
  so the engine cannot run inside Electron's Node as a utility process. The shell spawns
  the installed `omp` binary: pick a free port, generate a token, run
  `omp serve --port <p> --token <t>`, poll `/api/health`, then load
  `http://127.0.0.1:<p>/?token=<t>` in the BrowserWindow. Binary path + extra args stay
  configurable, mirroring the vscode extension's `omp.executablePath`/`omp.extraArgs`.
- **Shell owns no app logic** — only sidecar lifecycle (kill on quit), native menus,
  tray, `omp://` deep links, window state, and external-link handling. The renderer is
  the unchanged web client, so the plain-browser path keeps working forever.
- **Electron over Tauri**: Tauri on Linux means WebKitGTK (weak webview, documented
  Monaco worker bugs); Electron ships Chromium, which any future Monaco/VS-Code-workbench
  embedding wants anyway.
- **Packaging outside the release train** initially (`electron-vite` + `electron-builder`,
  Linux AppImage/deb/rpm first, separate package or repo) so omp releases never block on
  Electron CI.

Server affordances already in place for this: sessions survive their sockets (window
close/reopen re-attaches to running agents), token auth matches the
shell-spawns-local-server trust model, and `startServeServer()` is separated from
`runServeMode()` (`port: 0`, clean `stop()`, no signal handlers) if in-process hosting
is ever preferred over the sidecar.

## Testing

`packages/coding-agent/test/serve-mode.test.ts` binds `port: 0` via `startServeServer`
and covers: 401 on missing/wrong token and acceptance of the real one, the full live
lifecycle over REST + WebSocket, project/session listing without transcript bulk, and
`sessionPath` resume replaying history through `get_messages`.
