# Glossary

| Original term | Meaning | Rust name |
|---|---|---|
| session | A conversation container with workspace and run history | `Session` |
| run | One execution of an agent task | `Run` |
| project | A collection of related sessions and windows sharing a workspace | `Project` |
| workspace | Filesystem directory exposed to a session | `Workspace` |
| provider | A configured model API endpoint | `Provider` |
| agent | A reusable system prompt, capability set and model policy | `Agent` |
| tool | A typed operation exposed to the runtime | `Tool` |
| approval | A user decision that authorizes a proposed tool action | `Approval` |
| context budget | Token allocation across pinned, session, injection and current-input blocks | `ContextBudget` |
| context governor | Ordered cleanup and compaction policy when the context exceeds budget | `ContextGovernor` |
| memory | Persisted facts and recall index available to sessions | `Memory` |
| skill | A bundled instruction package with optional resources | `Skill` |
| MCP server | An external Model Context Protocol integration | `McpServer` |
| mobile pairing | One-time encrypted device enrollment for the LAN mobile bridge | `MobilePairing` |
| computer control | Desktop observation and input execution requested by an agent | `ComputerControl` |
| front door | Rust-owned application entry point that proxies unported behavior | `FrontDoor` |
| replay | Deterministic comparison of the current build with recorded application behavior | `Replay` |
| fallback rate | Share of recorded behavior still answered by the original implementation | `FallbackRate` |
