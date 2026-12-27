# NexcoreWork Rust Port

## Goal

Move the Windows desktop runtime from Electron/Node to a Rust-owned application while
preserving the existing React renderer, HTTP contract, local data and Android protocol.
The original TypeScript application remains the reference until every wave passes replay.

## Decisions

- ADR-001: Rust-owned desktop shell and local service, with Tauri as the preferred shell.
- ADR-002: Keep the React renderer during the migration.
- ADR-003: Keep the Android Capacitor application outside the Rust port.
- ADR-004: Require observable behavior parity, not source-tree parity.
- ADR-005: Keep the current HTTP, SQLite, environment and mobile pairing contracts.
- ADR-006: Allow temporary Node sidecars for unported host integrations.
- ADR-007: Use a Rust front door with fallback from the first runnable checkpoint.
- ADR-008: Check in after each wave only when replay and tests pass.
- ADR-009: Keep the context unit in shadow mode until Rust owns mutable core state.
- ADR-010: Port core foundation as a pure crate before runtime/server.
- ADR-011: Separate SQLite schema/CRUD from Store seed migrations.
- ADR-035: Rust owns model-driven memory consolidation and project-memory persistence.
- ADR-036: The desktop shell owns service lifetime through a parent-held pipe.
- ADR-037: Static renderer assets are same-origin public files; API routes require Bearer auth.

See `DECISIONS.md` for context and consequences.

## Units

| Unit | State | Wave | Notes |
|---|---|---|---|
| Rust front door | done | 1 | Builds with MSVC; expanded HTTP corpus passes 273/273 with 0.0% fallback |
| `packages/context/` seed | done | 2 | Gate passed; 244/244 recorded cases; TS entry runs shadow mode |
| `packages/core/` foundation | done | 2 | 21 pure functions; gate passed; 4024/4024; shadow generated |
| `packages/core/` SQLite schema and CRUD | done | 2 | `core-store-rs`; FTS5, records, events, documents, memory tables |
| `packages/core/` Store migrations and seeds | done | 2 | 11 built-in agents and 27 migration markers; fresh seed is idempotent |
| Node ↔ Rust database interop | done | 2 | Node writer → Rust read/write → Node reopen for records, events, FTS5, memory and recall |
| `packages/core/` runtime startup state | done | 2 | `core-runtime-rs`; interrupted-run recovery and legacy approval expiry |
| Node ↔ Rust runtime interop | done | 2 | Node-created runs/approvals → Rust recovery → Node reopen |
| `packages/core/` run/session creation | done | 2 | Atomic session, run, user message, workspace and idempotency persistence |
| Node ↔ Rust prepared-run interop | done | 2 | Node `Runtime.create` baseline → Rust prepared run → Node field comparison |
| `packages/core/` task classification | done | 2 | Research, code, reasoning, image and vision profiles with execution mode |
| `packages/core/` provider routing | done | 2 | Model windows, scoring, free/paid Auto ranking and FreeLLMAPI demotion |
| Node ↔ Rust router interop | done | 2 | Node task/router baselines → Rust preflight → matching provider order |
| Routed run creation | done | 2 | Preflight, route/access/Computer Ctrl notes, Auto fallback chain and `route.auto` event |
| Provider route telemetry | done | 2 | Rust EWMA first-token latency, failure counters and cross-runtime persistence |
| Approval state machine | done | 2 | Pending/approved/denied/expired, non-ask auto approval, run/always rules and command guard |
| Run scheduler selection | done | 2 | FIFO start order, concurrency limit, same-session serialization and run.start transition |
| Model SSE protocol | done | 2 | Byte-safe SSE events, reasoning/content/tool deltas, usage and finish reasons |
| Model HTTP completion | done | 2 | Endpoint/key guards, streaming request, local/remote network boundary and error hints |
| Node ↔ Rust stream interop | done | 2 | Real Node `complete()` and Rust HTTP parser consume the same chunked stream |
| Model fallback chain | done | 2 | Window/budget preflight, same-host skip, free Agnes fallback and failure demotion |
| Model step bookkeeping | done | 2 | Run/provider switch, steps, tokens, cost, process, usage and first-token latency |
| Node ↔ Rust model interop | done | 2 | Node/Rust both recover from a local 429 and persist matching fallback state |
| Generic tool-call loop | done | 2 | JSON/required validation, limits, approval, receipts, failure breaker, process and checkpoint |
| Node ↔ Rust tool interop | done | 2 | Node/Rust `builtin_json` calls produce matching receipt/result/process/checkpoint state |
| Rust-native pure tools | done | 2 | JSON, text, hash, JWT, timestamp, token/UUID and password generation |
| Rust-native workspace reads | done | 2 | Safe list/read, hidden/credential/symlink guards, UTF-16 chunking and encoding fallback |
| Rust-native workspace writes | done | 2 | Create, append, unique edit, no-overwrite, size limits and hash results |
| Rust-native code check | done | 2 | JSON/CSS/HTML checks, script wiring and missing local-reference detection |
| Rust-native command and network tools | done | 2 | Shell gate, cwd/output/file snapshots, DNS/private-address guards, redirects, fetch and Exa search |
| Rust-native Git and review tools | done | 2 | Real worktree diff/untracked inventory and deterministic review-rule inventory |
| Rust-native store-backed tools | done | 2 | Knowledge citations, memory, per-run uploads, receipt isolation and skill resources |
| Rust-native XERJ | done | 2 | Loopback-only local index and Hub search with persisted key and Node-verified citations |
| Rust-native API docs | done | 2 | Generated offline catalog with provider/alias/model search |
| Rust-native preview render | done | 2 | Local Edge/Chrome HTML/SVG screenshot with bounds and workspace delivery |
| Tool timeout enforcement | done | 2 | Declared/global timeout, timeout event state and kill-on-drop external commands |
| Rust HTTP captured contract | done | 3 | Expanded corpus passes 273/273 with zero fallback; auth, chat creation and static entry included |
| Extended HTTP coverage | done | 3 | Rust owns chat/SSE, run context/replay, approvals, KB, memory consolidation, skills, workflow CRUD/run/trial, MCP CRUD/test/CallTool, provider discovery/tests/context/prices, ASR, search/filesystem, document conversion and session/project lifecycle |
| Parallel read-only batching | open | 2 | Preserve result order while running independent local reads concurrently |
| Concrete tool adapters | partial | 2 | XERJ, API docs, workspace/network and pure tools are native; computer-control execution remains the Node host adapter |
| `packages/core/` runtime/server | done | 2 | Rust owns chat execution, model/tool loop, scheduler, steering, interrupt/recover, knowledge, memory consolidation and workflow CRUD |
| Host integrations | partial | 3 | Provider discovery/tests/context/prices, ASR, document conversion, filesystem/search, memory and MCP execution are Rust-owned; OS automation remains an external adapter |
| Tauri desktop shell | done | 4 | Native window, tray, notifications, single-instance, close-to-tray, project windows, crash-safe sidecar ownership and install/uninstall smoke |
| Mobile server protocol | done | 3 | Rust Noise_XXpsk0 WebSocket bridge passes a Node client integration test |
| `apps/web/src/` | keep | n/a | Existing React UI remains the renderer |
| Android application | keep | n/a | Existing Capacitor APK remains the mobile client |
| Build and release scripts | partial | n/a | Vite and Electron packaging still build the legacy release; `scripts/build-rust-tauri.ps1` builds the Rust shell/release sidecar |

## Out of Scope

- Rewriting the renderer in Leptos, Dioxus or another Rust UI framework.
- Rewriting the Android application in Rust.
- Dropping all Node sidecars before their replacement passes parity.
- Replacing developer-only build scripts merely to reduce Node usage.

## Open Questions

- Confirm `rmcp`, Noise, push and Windows automation crates against primary sources.
- Decide whether Tauri auto-update replaces the current update path after the shell wave.
- Decide the final cutover date after a pure Rust build passes the complete replay suite.

## Next

1. Keep the verified computer-control execution adapter outside Rust until its OS automation
   boundary has a parity implementation; Rust already owns its authorization, routing and receipts.
2. Expand recorded side-effect cases for provider failures, media uploads, destructive lifecycle and
   packaged network boundaries before attempting `app lift`.
