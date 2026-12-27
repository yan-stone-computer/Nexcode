# Port map: NexcoreWork

2 of 23 units have a Rust port; no original changed since it was recorded.

## Ports

| Unit | Crate | In Rust | Kept in the original | Cases | Last diff | Original |
| --- | --- | --- | --- | ---: | ---: | --- |
| `packages/context/` | `rust/context-rs` | `ceilingOf`, `allowanceOf`, `classify`, `measure`, `overBudget`, `pruneToolResults`, `extractRetention`, `mergeRetention`, `isRetentionEmpty`, `renderRetention`, `probeItems`, `probeCheck`, `ensureSafety`, `govern`, `composePrefix`, `composeSafety`, `composeInjection`, `joinInjection`, `droppableRank`, `shrinkInjection`, `cacheHint`, `normalizePolicy` | - | 244 | 244/244 | unchanged |
| `packages/core/` | `rust/core-foundation-rs` | `snapshotModelContext`, `parseModelContext`, `resolveModelContext`, `withModelContext`, `isLocalBase`, `endpoint`, `estimateTokens`, `messageTokens`, `estimateMessagesTokens`, `redactText`, `classifyTask`, `windowOf`, `scoreProvider`, `rankProviders`, `describeTask`, `terms`, `isAutoRouteEndpoint`, `text`, `plainText`, `number`, `diffWorkflow` | `searchApiDocs`, `remoteImage`, `parseAttachments`, `userContent`, `hasInlineImage`, `installBuiltins`, `computerStatus`, `executeComputer`, `closeComputer`, `decodeText`, `decodeProcessText`, `readEnvFile`, `upsertEnvFile`, `removeEnvKey`, `envFilePath`, `keyEnvNameFor`, `FileReadError`, `fileReadBase`, `fileReadStatus`, `convertWithNexcoreFileRead`, `generateImage`, `sensitive`, `normalize`, `clean`, `parseCandidates`, `hashEmbedding`, `cosine`, `importanceFor`, `shouldPin`, `graphForMemory`, `graphRecallPaths`, `rankMemories`, `decide`, `evict`, `blockedAddress`, `safeRequest`, `safeText`, `pickFolder`, `probeLocal`, `lookupPriceWithModel`, `parseDeepSeekPricing`, `snapshotPrice`, `livePrice`, `projectDirOf`, `dayStamp`, `appendJournal`, `readState`, `writeState`, `readMemory`, `writeMemory`, `readFacts`, `writeFacts`, `readJournal`, `checkWorkspace`, `assertProviderKey`, `upstreamReason`, `testProvider`, `complete`, `redactSecrets`, `Runtime`, `createSessionWorkspace`, `toolErrorResult`, `withDeliverables`, `validateWorkflow`, `newSalt`, `deriveMasterKey`, `sealSecret`, `openSecret`, `fingerprint`, `selectLanAddresses`, `describeRequestError`, `workspaceInventory`, `cleanWorkspace`, `createApplication`, `parseSkillMd`, `parseSkillPackage`, `safeResourcePath`, `Store`, `parallelSafe`, `mcpBindings`, `htmlSlideCount`, `sourceOf`, `sourceEnabled`, `toolFailed`, `failureKey`, `health`, `registry`, `schemas`, `toolGroups`, `toolsInGroups`, `loadSchema`, `timeoutOf`, `withTimeout`, `validateTool`, `digest`, `safePath`, `computeOf`, `redact`, `redactComputerArgs`, `executeTool`, `listWorkspace`, `AppError`, `ocrQuality`, `visionAgreement`, `deepVision`, `localOcr`, `visionEvidence`, `normalizeXerjBaseUrl`, `normalizeXerjIndex`, `readXerjConfig`, `xerjKey`, `xerjView`, `xerjReady`, `testXerj`, `searchXerj` | 4024 | 4024/4024 | unchanged |

## Whole app

| Glue | Runs |
| --- | --- |
| `rust/app/src/units/chat.rs` | Rust, handing some cases to the original |
| `rust/app/src/units/direct.rs` | Rust, handing some cases to the original |
| `rust/app/src/units/mcp.rs` | Rust only |
| `rust/app/src/units/memory_ops.rs` | Rust only |
| `rust/app/src/units/mobile.rs` | Rust, handing some cases to the original |
| `rust/app/src/units/plugins.rs` | Rust, handing some cases to the original |
| `rust/app/src/units/state_routes.rs` | Rust, handing some cases to the original |

## Not ported yet

In the order `analyze` suggests.

| Unit | Lines | Exports | Readiness |
| --- | ---: | ---: | ---: |
| `packages/ctrlcomputer/src/` | 3437 | 28 | 0 |
| `controls.mjs` | 8 | 0 | 89 |
| `flow-file.mjs` | 28 | 0 | 82 |
| `kb-add.mjs` | 14 | 0 | 85 |
| `drive-test.mjs` | 19 | 0 | 82 |
| `flow-kb.mjs` | 30 | 0 | 84 |
| `rust/` | 71 | 0 | 95 |
| `kb-controls.mjs` | 11 | 0 | 88 |
| `flow-kb2.mjs` | 37 | 0 | 83 |
| `flow-file2.mjs` | 38 | 0 | 86 |
| `apps/web/public/` | 75 | 0 | 89 |
| `tour.mjs` | 36 | 0 | 89 |
| `flow-context.mjs` | 21 | 0 | 91 |
| `probe-app.mjs` | 12 | 0 | 93 |
| `probe-web.mjs` | 11 | 0 | 93 |
| `packages/catalog/skill-packages/presentation-master/scripts/spec_review/static/` | 499 | 0 | 54 |
| `apps/desktop/` | 546 | 0 | 48 |
| `apps/web/src/` | 5428 | 0 | 0 |
| `scripts/` | 2186 | 0 | 0 |
| `packages/catalog/skill-packages/presentation-master/scripts/confirm_ui/static/` | 4377 | 0 | 0 |
| `packages/catalog/skill-packages/presentation-master/scripts/svg_editor/static/` | 2962 | 0 | 0 |

Regenerate with `rust-anything map --write`. Commit this file: when the original changes upstream, the next map marks every port whose recording it outdated.
