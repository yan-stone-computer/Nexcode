# Architecture Decisions

## ADR-001: Rust owns the desktop runtime

Status: accepted (2026-11-22)

Context: The current Windows product is an Electron shell around a Node/TypeScript local
service and a React renderer. The goal is a Rust application without discarding the mature UI.

Decision: Move the desktop shell and local service to Rust. Use Tauri unless the shell research
finds a concrete compatibility blocker; keep the renderer as web assets.

Consequences: The final desktop executable can be Rust-owned while the renderer remains React.
Window, tray, notifications, single-instance behavior and packaged paths must be reproduced.

## ADR-002: Keep the React renderer

Status: accepted (2026-11-22)

Context: `apps/web/src/` is over five thousand lines of tested UI and visual behavior.

Decision: Do not port the renderer during the core migration. It remains outside the Rust crates
behind the desktop shell.

Consequences: UI behavior is tested through browser smoke tests and screenshots. A later UI
framework change is a separate decision.

## ADR-003: Keep the Android application

Status: accepted (2026-11-22)

Context: The mobile app depends on Capacitor plugins, Android lifecycle and the existing pairing
protocol.

Decision: Do not rewrite the Android client in Rust during this migration.

Consequences: The Rust desktop service must remain wire-compatible with the current APK. A Rust
mobile core can be considered later through JNI/UniFFI if it provides a measured benefit.

## ADR-004: Behavior parity, not source parity

Status: accepted (2026-11-22)

Context: Rust should not copy TypeScript module boundaries when better ownership is available.

Decision: Acceptance is based on HTTP statuses, headers, bodies, files, database effects, errors,
pairing payloads, UI smoke checks and packaged application behavior.

Consequences: Internal structure may change after replay passes. Error text and persisted formats
remain part of the contract where the UI or clients consume them.

## ADR-005: Preserve existing compatibility contracts

Status: accepted (2026-11-22)

Context: Existing installations contain SQLite data, `.env` credentials, settings, workspaces and
paired mobile devices.

Decision: Preserve data directory layout, SQLite compatibility, HTTP routes, environment variables,
pairing payload structure and Noise handshake behavior.

Consequences: Migration includes read/write compatibility tests against existing data. A destructive
or one-way database upgrade requires a new ADR.

## ADR-006: Temporary Node sidecars are allowed

Status: accepted (2026-11-22)

Context: Browser control, desktop automation, Office/PDF parsing and vision components have high
parity risk or depend on external applications.

Decision: Keep those integrations behind narrow sidecar interfaces while their Rust replacements
are researched. Remove a sidecar only after its unit passes gate and replay.

Consequences: Intermediate builds may still contain Node helpers. The final product must report
every remaining sidecar; no sidecar is silently considered ported.

## ADR-007: Rust front door first

Status: accepted (2026-11-22)

Context: A big-bang replacement cannot be debugged continuously.

Decision: Put a Rust entry point in front of the existing service early. Proxy all unported traffic
to the original and reduce the fallback rate one unit at a time.

Consequences: The application stays runnable throughout migration. Fallback counts are measured at
each checkpoint and must monotonically decrease.

## ADR-008: Wave checkpoints

Status: accepted (2026-11-22)

Context: The core and context engine are large and interdependent, while shell and host
integrations have different risk profiles.

Decision: Stop after the baseline, context/core, host-integration, shell and lift waves. A wave is
complete only when its gate, replay and relevant smoke tests pass.

Consequences: No next wave starts on a red replay. The original stays runnable beside each
checkpoint for rollback.

## ADR-009: Keep context shadow mode at the first checkpoint

Status: accepted (2026-11-22)

Context: The Rust context unit passes 244/244 recorded cases and can replace the TypeScript
implementation. Per-call napi benchmarking is slower than direct TypeScript for most small
functions because bridge overhead dominates.

Decision: Keep `packages/context/index.ts` on shadow comparison for now. Callers still receive the
original result while Rust is checked side by side. Switch to authoritative Rust when the owning
core runtime is ported, removing per-call bridge overhead.

Consequences: The unit is proven but not yet on the critical path. A pure Rust core must own
mutable message arrays before `govern` and `pruneToolResults` become authoritative.

## ADR-010: Split the core foundation from runtime/server

Status: accepted (2026-11-22)

Context: Bridging all `packages/core/` exports at once produced 110 exports spanning pure routing,
SQLite, HTTP, filesystem, process execution and provider I/O. The bridge is not a useful proof
boundary at that size.

Decision: Port model-context, routing, token estimation, validation, redaction, workflow diff and
term extraction as `core-foundation-rs`. Keep mutable storage, tools, runtime and server in the
original until their owning state transitions are ported together.

Consequences: The foundation has a compact behavior suite and can be reused by the pure Rust core.
It is not wired into mutable callers yet; doing so per function would add bridge overhead and
create circular imports because the generated shadow imports the original modules.

## ADR-011: Split Store schema/CRUD from seed migrations

Status: completed (2026-11-22)

Context: `Store` combines a stable SQLite schema and generic CRUD with years of one-time settings
and built-in agent migrations. Porting both at once would make the first storage checkpoint
difficult to diagnose.

Decision: Build `core-store-rs` around the exact schema, record CRUD, transactions, events,
document chunks/FTS5, memory graph/recall tables and settings normalization. Keep historical seed
and migration functions in the original until Node-created database interoperability tests pass.

Consequences: `core-store-rs` now loads the exported seed, applies historical settings/agent
migrations, and preserves user changes. A real Node writer → Rust read/write → Node reopen test
passes for records, events, FTS5 documents, memory nodes/edges and recall logs. It is still not the
production database owner until the Rust runtime and route effects are wired end to end.

## ADR-012: Start the Rust runtime with recovery, not execution

Status: accepted (2026-11-22)

Context: `Runtime` mixes startup state repair, provider routing, tool execution, streaming, memory,
workflows and approval scheduling. Porting it as one unit would make failures indistinguishable and
would put authentication or mobile behavior at risk before the HTTP edge is migrated.

Decision: Build `core-runtime-rs` on `core-store-rs` first. It owns interrupted-run recovery,
legacy approval expiry and runtime workspace state while run execution remains in TypeScript.

Consequences: Existing databases can be opened and repaired by Rust without changing the public
HTTP contract. The Node runtime still owns sessions, queues and execution until those state
transitions pass cross-runtime tests and route replay.

## ADR-013: Prepared-run boundary before Runtime.create

Status: accepted (2026-11-22)

Context: `Runtime.create` mixes provider routing, capability checks, vision routing, task
classification, workflow validation and the persistence transaction. Combining routing with
prepared-run creation would make it difficult to prove whether a mismatch came from selection or
from stored state.

Decision: `core-runtime-rs` accepts a prepared provider snapshot, task route and route note. It then
owns message validation, workspace resolution, session/run/message creation and idempotency in one
SQLite transaction.

Consequences: Provider routing remains in TypeScript for now. The boundary is explicit and tested
against Node's persisted run shape, and the future Rust router can call the same prepared-run API.

## ADR-014: Pure routing before provider execution

Status: accepted (2026-11-22)

Context: Provider routing combines deterministic task classification, model-window resolution and
scoring with environment-dependent credential availability. Mixing those with network calls would
make ordering differences and authentication failures indistinguishable.

Decision: Keep task classification, model windows and ranking as deterministic Rust functions.
Runtime preflight reads Store candidates and accepts a credential callback, then selects a concrete
provider and preserves the full Auto ranking.

Consequences: Routing can be compared against Node with fixed providers and route statistics. The
credential callback remains host-owned. Rust now composes route notes, creates prepared runs and
records Auto fallback order plus first-token EWMA/failure telemetry.

## ADR-015: Approval is a state machine, not a boolean

Status: accepted (2026-11-22)

Context: Tool execution safety depends on distinguishing pending, approved, denied and expired
approvals, plus in-memory run scope, persisted workspace rules and commands that must never be
auto-approved.

Decision: `core-runtime-rs` owns approval request/decision transitions and rule creation/revocation.
The future tool loop receives an explicit `allowed` outcome or a terminal error.

Consequences: Resuming a run cannot bypass a prior denial or accidentally convert a broader rule
into permission for `builtin_run_command`.

## ADR-016: Separate scheduling from execution

Status: accepted (2026-11-22)

Context: Queue selection depends on persisted run state, active-process state and concurrency, while
execution depends on provider I/O, streaming and tools. Combining them would make queue deadlocks
and network failures indistinguishable.

Decision: `core-runtime-rs` exposes deterministic eligible-run selection and an explicit
`start_run` transition. The future executor consumes that list and owns the asynchronous work.

Consequences: FIFO order, concurrency and same-session serialization can be tested against Node
before provider HTTP or tool execution is introduced.

## ADR-017: Separate stream parsing from transport

Status: accepted (2026-11-22)

Context: Provider streaming combines HTTP policy, incremental UTF-8, SSE framing, reasoning/content
deltas, fragmented tool arguments and usage accounting. A transport-only test cannot prove the
wire parser and a parser-only test cannot prove request construction.

Decision: `SseCompletionParser` owns byte-safe protocol state. `complete` owns endpoint/key/network
guards and feeds transport chunks into that parser. Both consume the same recorded Node stream in
cross-runtime tests.

Consequences: Fallback, retry, cutoff and tool execution can be layered on a proven protocol boundary.

## ADR-018: Model fallback owns accounting

Status: accepted (2026-11-22)

Context: A fallback attempt can fail, produce billable partial output, switch providers or succeed
after several tries. Recording only the final provider hides failed route health and loses usage.

Decision: `model_once` owns context/budget checks, same-host avoidance, route-health updates and
fallback events. The successful `Completion` is committed together with provider switch, steps,
cost, process and usage.

Consequences: The tool loop receives a provider-backed model message whose accounting is already
consistent with the Store and router statistics.

## ADR-019: Tool loop before concrete adapters

Status: accepted (2026-11-22)

Context: Tool execution has both a generic safety/state protocol and dozens of concrete adapters.
Porting the adapters first would duplicate argument validation, approval, receipt and checkpoint
behavior across every tool.

Decision: `consume_tool_calls` owns limits, JSON/schema checks, approvals, idempotent receipts,
failure breakers, process records and checkpoint replies. Concrete tools enter through a narrow
`ToolExecutor` interface.

Consequences: Local pure tools can be ported independently, while sidecars and OS integrations can
initially implement the same executor contract without changing the loop.

Rust-native implementations currently cover JSON, text, hash/encoding, JWT, timestamp,
token/UUID, password generation and code checks; they are reached through the same cross-runtime
tool loop.

Workspace list/read/write/edit use a dedicated executor with its own path-boundary validation.
The generic loop still owns approval, receipt and checkpoint semantics.

## ADR-020: Timeout at the tool boundary

Status: accepted (2026-11-23)

Context: Concrete tools include network waits and user-owned subprocesses. A tool-level declaration
only matters if the generic loop enforces it; leaving timeout handling to each adapter would let one
slow adapter hold an entire run indefinitely.

Decision: `consume_tool_calls` computes the effective timeout from the tool metadata and the global
override, then races execution against that deadline. Timed-out calls produce a failed result and
never write a successful receipt. External child processes use `kill_on_drop` so dropping the call
also terminates work that can be interrupted.

Consequences: File and CPU-only futures still have no cooperative cancellation primitive and merely
stop being awaited, matching the existing Node boundary. Network futures are cancelled by dropping
the request.

## ADR-021: Persisted-state tools run before workspace tools

Status: accepted (2026-11-23)

Context: Knowledge, memory, uploads, receipts and installed skills are rows in `Store`; putting a
live database handle into the workspace executor would couple filesystem safety with mutable
runtime state and make cross-run ownership checks easier to bypass.

Decision: The runtime handles store-backed tools before delegating to the workspace executor.
Receipt and upload IDs remain scoped to the current run, and skill resources reuse the same path
traversal and file-type checks as workspace reads.

Consequences: The generic loop remains the only place that decides approval, timeout, receipts,
breakers and checkpoints. Future `Store`-owned adapters should follow this boundary rather than
growing the workspace executor further.

## ADR-022: Node owns the initial seed pass during HTTP migration

Status: accepted (2026-11-23)

Context: Both the Node original and Rust can create the SQLite schema and seed agents/providers.
Their current insertion order is not identical. Opening Rust first and then allowing Node to see an
already-seeded database changed agent/provider order even though individual records were equivalent.

Decision: The front door starts Node on a fresh data directory and waits until it listens before
opening the same database from Rust for direct read routes.

Consequences: HTTP replay observes Node's current seed ordering while Rust owns the selected
read-only handlers. Rust cannot become the sole database initializer until its seed order and
migration writes are compared field-by-field against Node.

## ADR-023: Shared session token for direct HTTP routes

Status: accepted (2026-11-23)

Context: Serving auth-protected routes directly from Rust while Node owns `/api/bootstrap` requires
both servers to trust the same long-lived session token. Duplicating authentication would let one
server accept a request the other rejects.

Decision: The front door creates or reads `session.key` before starting Node and passes the same
data directory to both. Direct read routes validate the bearer token, exact loopback Host, exact
Origin and `Sec-Fetch-Site`. Any failed check proxies to Node, preserving Node's error response.

Consequences: `/api/bootstrap` and the one-time launch token remain Node-owned for now. A valid
session can use Rust read routes without a round trip; unauthorized and cross-site requests cannot
bypass Node's existing security boundary.

## ADR-024: Incremental write-route ownership

Status: accepted (2026-11-23)

Context: Settings and policy writes affect persistent user state, while disabling networking also
aborts active model runs owned by the Node runtime. Moving the whole write path before runtime
ownership would create a half-applied settings state.

Decision: Rust owns validated settings and policy updates when no active-run cancellation is
required. A transition from external networking to offline mode proxies to Node. Session creation
is Rust-owned for the no-explicit-workspace and project-bound cases; arbitrary workspace-path
validation remains in Node until the Rust runtime owns workspace selection.

Consequences: Common writes no longer cross the proxy while state transitions with cross-runtime
side effects stay atomic in Node. Each remaining fallback corresponds to an explicit ownership
gap, not an accidental omission.

## ADR-025: Zero fallback is scoped to the recorded corpus

Status: accepted (2026-11-23)

Context: The recorded 235-request corpus exercises the documented API examples, validation traps
and non-ASCII routing traps. It does not contain a real streaming chat completion, a Noise mobile
request, a workflow run, a plugin upload or a computer-control action. A zero fallback count over
that corpus does not mean those paths are implemented.

Decision: Treat `235/235, 0.0% fallback` as a completed replay wave, not a lift authorization.
Known unported resources remain explicit proxy routes and must receive representative recorded
cases before any lift or production cutover.

Consequences: The next waves add real long-running and side-effect cases. `app lift` remains blocked
until those cases pass and the documented Windows/Android release checks are complete.

## ADR-026: Rust owns chat execution

Status: accepted (2026-11-23)

Context: The recorded corpus previously proved only run creation. The desktop UI depends on real
streaming, steering, approval, interruption, recovery, tools and persisted assistant messages.

Decision: `/api/chat`, run streams, run trace/journal, approval, steering, interruption and recovery
are served by the Rust runtime. Runs are scheduled through the Rust scheduler and execute model and
tool loops without invoking the Node runtime.

Consequences: Chat now has a Rust-owned critical path with real local-model, SSE, tool-loading,
steering, cancellation and recovery smoke tests. Node may still answer unrelated unported routes.

## ADR-027: Context pressure is governed in the Rust loop

Status: accepted (2026-11-23)

Context: Long tool-heavy runs can exceed the model window before `model_once` is called. Treating
that as a normal provider failure makes long tasks stop even though older results are recoverable.

Decision: Use the recorded `context-rs` governor before every model call, then apply a deterministic
safety pass that clears older tool results and their arguments while preserving the latest two and
their receipt references.

Consequences: Long runs continue after old evidence is folded; the original receipts remain available
through `builtin_context_ref`. A genuine four-block overflow still fails with a concrete explanation.

## ADR-028: Noise mobile bridge is Rust-owned

Status: accepted (2026-11-23)

Context: Android expects the existing `NEXECORE-PAIR:1` payload, Noise_XXpsk0 handshake and encrypted
HTTP-over-WebSocket frames. Replacing the bridge without preserving those bytes breaks installed APKs.

Decision: The Rust service owns the LAN listener, pairing payload, QR code, XXpsk0 handshake, device
tokens, request framing, mobile route allowlist and revocation. The protocol hash uses BLAKE2b to
match the shipped `noise-handshake` client.

Consequences: The desktop no longer needs Node for mobile pairing or encrypted API forwarding. A Node
client integration test consumes the same handshake and framing as the Android web bundle.

## ADR-029: Tauri is the desktop shell

Status: accepted (2026-11-23)

Context: The Electron shell starts a Node service and separates application identity and window
lifecycle from the Rust runtime.

Decision: The Tauri shell starts the Rust service, reads its one-time startup URL, owns the native
window and terminates the service on normal application exit. Static renderer files, launch-token
bootstrap and HMAC announce are also Rust-owned.

Consequences: `rust/tauri-shell` builds a native desktop executable with a sidecar service. Installer
bundling, tray, notification and single-instance behavior still require final lifecycle work.

## ADR-030: Remaining Node code is an explicit sidecar list

Status: accepted (2026-11-23)

Context: Several specialized integrations still have no production-parity Rust implementation.

Decision: Do not remove the Node fallback until each remaining route or host integration has real
recorded cases and a passing Rust gate. The current residual set includes unported provider CRUD,
ASR/transcription, document conversion, price lookup, some toolbox adapters, computer-control
execution, workflow execution/trial and parts of project/session cleanup.

Consequences: The app remains runnable while migration continues, but `app lift` and "pure Rust"
claims remain blocked. Release notes and handoff documents must list the sidecar set.

## ADR-031: Product data is persistent; replay data is isolated

Status: accepted (2026-11-23)

Context: The initial Rust front door used a new temporary directory whenever `NEXCORE_DATA_DIR`
was absent. That kept recorded HTTP cases isolated, but it would also discard a real user's
settings, credentials, sessions and SQLite state on every desktop launch.

Decision: Normal launches use `%APPDATA%\nexcorework`. The old `settings.ini` workspace root and
the Windows `D:\NexcoreWork\Workspaces` fallback remain compatible. A fresh temporary directory is
used only when the rust-anything fallback recorder is active and no explicit data directory was
provided.

Consequences: Installed builds survive restarts and share data with the existing product schema.
Replay remains deterministic and isolated without a production-only test fallback.

## ADR-032: Rust owns provider, media and workspace management edges

Status: accepted (2026-11-23)

Context: The desktop UI still crossed the Node proxy for model discovery, connection tests,
context-window sync, ASR configuration and transcription, search configuration, document
conversion, filesystem browsing, price hints, project deletion and session forks.

Decision: Implement those requests in Rust. Network-capable provider and media calls retain the
existing loopback/HTTPS/privacy rules. Multipart uploads are bounded before parsing, filesystem
deletion reuses the workspace guard, and destructive session/project operations cancel unfinished
runs and remove their messages, events, receipts, approvals and steering entries atomically.

Consequences: The recorded HTTP contract remains at `273/273` with zero fallbacks while common
configuration and lifecycle operations no longer need Node. Live official price scraping and
model-assisted price verification remain separate host integrations.

## ADR-033: Tauri owns desktop lifecycle

Status: accepted (2026-11-23)

Context: A native window that only starts a sidecar is not a complete desktop shell. Existing
installations rely on one instance, tray behavior, close-to-tray, project windows and the renderer's
narrow `nexcoreShell` bridge.

Decision: The Tauri shell owns single-instance forwarding, tray actions, close-to-tray, project
window creation/closure, bounded file opening and system notifications. A loopback-only remote
capability injects the same `nexcoreShell` shape used by the React renderer.

Consequences: The Rust shell can replace the Electron lifecycle without exposing `ipcRenderer` or
Node capabilities to the page. Installer and uninstaller smoke are required after every shell
bundle change.

## ADR-034: Workflows, run replay and MCP execution are Rust-owned

Status: accepted (2026-11-23)

Context: The remaining critical path still sent workflow runs/trials, agent entry runs, context
detail/restore, run replay and MCP CallTool through Node. Those paths share persisted state and the
same model/tool accounting as chat, so leaving them split would keep two execution authorities.

Decision: Rust executes serial workflows, node trials, agent entry runs, run replay and context
restore. The same run loop uses an explicit MCP executor backed by `rmcp`; MCP catalog entries are
only offered when the agent owns the generated tool name, and the existing allowed/enabled gates
remain mandatory. Official DeepSeek price lookup and provider price correction are also native.

Consequences: Workflow reasoning, usage, checkpoints, breakpoints and MCP calls no longer depend on
Node. Computer-control execution remains the one OS automation sidecar; memory consolidation was
later moved to Rust by ADR-035, and the renderer/Android client stay separate boundaries.

## ADR-035: Rust owns model-driven memory consolidation

Status: accepted (2026-11-23)

Context: Memory storage, FTS recall and graph reads were Rust-owned, but model-driven extraction and
the project memory files still ran in Node. That left two authorities for candidate validation,
sensitive-data rejection, usage accounting and automatic trigger timing.

Decision: Rust owns extraction prompts, candidate parsing, sensitive-data rejection, duplicate and
supersede decisions, graph indexing, TTL/capacity eviction, usage tagging, automatic round and idle
triggers, and persistence to `.NexcoreWork/memory.md` and `facts.json`. Extraction remains
best-effort and cannot alter a completed chat result or advance its run step count.

Consequences: Memory behavior is covered by `memory-smoke.mjs` and the app gate. The database and
workspace files now have one consolidation path; the renderer/Android clients remain separate.

## ADR-036: The desktop shell owns service lifetime with a parent-held pipe

Status: accepted (2026-11-23)

Context: Graceful Tauri exit killed the service child, but an abruptly terminated shell left the
service and its Node compatibility child running. That could hold ports, keep background work alive
and make an immediate reinstall or restart appear hung.

Decision: The Tauri shell starts the service with piped stdin and sets `NEXCORE_PARENT_PIPE=1`. The
service blocks on that pipe and exits on EOF. Its Node compatibility child already watches the
service PID and exits when the parent disappears.

Consequences: Installer smoke now force-terminates the shell and verifies that all installed child
processes exit before uninstall. The stdin pipe is a lifetime signal and must not be closed while
the shell is running.

## ADR-037: Static renderer assets use same-origin protection without an API bearer

Status: accepted (2026-11-23)

Context: WebView navigation can carry a launch token in the URL fragment, but browser-generated
requests for scripts, styles, icons and the manifest cannot attach the renderer's Bearer token.
Requiring that token on static files produced HTML followed by `403 application/json`, leaving a
blank window.

Decision: Rust serves only GET/HEAD non-API files without a Bearer token, while retaining Host,
Origin and cross-site checks and resolving the dist root canonically before path traversal checks.
All `/api/` routes and state-changing operations keep the existing bearer and launch-token rules.

Consequences: The renderer loads normally in WebView2 without weakening API authentication.
`shell-entry-smoke.mjs` requests the built JS and CSS without a bearer and verifies that a
cross-site asset request is rejected.
