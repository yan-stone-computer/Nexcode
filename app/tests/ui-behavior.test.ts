import assert from "node:assert/strict";
import test from "node:test";
import { citedCitations } from "../apps/web/src/citation-view.ts";
import { nextStickBottom } from "../apps/web/src/scroll-follow.ts";

test("chat scrolling follows within one line and releases after three", () => {
  assert.equal(nextStickBottom(20, 20, true), true);
  assert.equal(nextStickBottom(40, 20, true), true);
  assert.equal(nextStickBottom(61, 20, true), false);
  assert.equal(nextStickBottom(40, 20, false), false);
  assert.equal(nextStickBottom(10, 20, false), true);
});

test("citation buttons show only cited K labels with their original numbers", () => {
  const citations = [
    { id: "a", title: "A" },
    { id: "b", title: "B" },
    { id: "c", title: "C" }
  ];
  assert.deepEqual(citedCitations("结论 [K2]，再核对 [K2] 和 [K9]。", citations), [
    { k: 2, cite: citations[1] }
  ]);
  assert.deepEqual(citedCitations("没有使用知识库。", citations), []);
});
