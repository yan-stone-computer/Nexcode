import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_POLICY } from "../packages/context/types.ts";
import { pruneToolResults } from "../packages/context/budget.ts";
import type { ChatMessage } from "../packages/core/types.ts";

test("default context policy compacts before the context is nearly full", () => {
  assert.ok(DEFAULT_POLICY.compactionThreshold <= 0.72);
});

test("old tool results and oversized arguments are cleared while the latest two stay intact", () => {
  const messages: ChatMessage[] = Array.from({ length: 5 }, (_, index) => ({
    role: "tool",
    tool_call_id: `call-${index}`,
    content: JSON.stringify({ receiptId: `receipt-${index}`, result: "x".repeat(3000) })
  }));
  const result = pruneToolResults(messages, 1200);
  assert.equal(result.count, 3);
  assert.equal(result.protected, 2);
  assert.match(String(messages[0].content), /cleared/);
  assert.match(String(messages[4].content), /x{1000}/);
});
