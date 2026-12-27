import assert from "node:assert/strict";
import test from "node:test";
// @ts-expect-error vendored JavaScript modules are covered by runtime tests
import { createLocalDecider, BACKS_OUT, BIN_NAME, EMPTY_LABEL, EMPTIES_BIN, emptiesBin, emptyLabel, imperative, namesBin, normalize, risky, riskLevel, stripMarks } from "../packages/ctrlcomputer/src/decide-local.js";
// @ts-expect-error vendored JavaScript modules are covered by runtime tests
import { choice, MalformedDecision, normalizedScore, predicate, QUESTIONS, score, structuredDecider, withFallback } from "../packages/ctrlcomputer/src/decide.js";

// A structured decider whose model always replies `text`; it remembers what it was asked.
function replying(text: string) {
  const calls: any[] = [];
  const decider = structuredDecider({ name: "small-model", complete: async (request: any) => { calls.push(request); return text; } });
  return { decider, calls };
}

test("questions are closed: a probability, a choice or a bounded score", () => {
  assert.deepEqual(predicate("q", "Is it?"), { name: "q", kind: "predicate", instructions: "Is it?" });
  assert.deepEqual(choice("q", "Which?", ["a", "b"]), { name: "q", kind: "choice", instructions: "Which?", options: ["a", "b"] });
  assert.deepEqual(score("q", "How risky?", 3), { name: "q", kind: "score", instructions: "How risky?", levels: 3 });
  const standard = [QUESTIONS.addressedToAgent(), QUESTIONS.target(["a", "b"]), QUESTIONS.stepDone(), QUESTIONS.risk(), QUESTIONS.pageLoading(), QUESTIONS.sheetOpening(), QUESTIONS.agentActing(), QUESTIONS.needsReplan()];
  assert.deepEqual(standard.map(question => [question.name, question.kind]), [
    ["addressed_to_agent", "predicate"], ["target", "choice"], ["step_done", "predicate"], ["risk", "score"],
    ["page_loading", "predicate"], ["sheet_opening", "predicate"], ["agent_acting", "predicate"], ["needs_replan", "predicate"]
  ]);
  // The risk question asks about one thing only; scrolling and typing are named as low.
  assert.match(QUESTIONS.risk().instructions, /irreversible and high-risk/);
  assert.match(QUESTIONS.risk().instructions, /sending a message, email or post/);
  assert.match(QUESTIONS.risk().instructions, /entering a\s+password or other credentials/);
  assert.match(QUESTIONS.risk().instructions, /Everything else is low/);
  assert.equal(QUESTIONS.risk(3).levels, 3);
});

test("scores land on 0..1 and an unusable answer is null", () => {
  assert.equal(normalizedScore({ score: 0 }, 5), 0);
  assert.equal(normalizedScore({ score: 2 }, 5), 0.5);
  assert.equal(normalizedScore({ score: 4 }, 5), 1);
  assert.equal(normalizedScore({ score: 1 }, 2), 1);
  assert.equal(normalizedScore({ score: 4 }, 4), null, "超出上限");
  assert.equal(normalizedScore({ score: -1 }, 5), null);
  assert.equal(normalizedScore({ score: "x" }, 5), null);
  assert.equal(normalizedScore({}, 5), null);
  assert.equal(normalizedScore(null, 5), null);
});

test("a structured decider sends the questions and returns typed answers", async () => {
  const { decider, calls } = replying('[{"name":"page_loading","probability":0.2,"confidence":0.9},{"name":"target","choice":"b"},{"name":"risk","score":1}]');
  const frame = Buffer.from("png");
  const answers: any[] = await decider.decide([QUESTIONS.pageLoading(), QUESTIONS.target(["a", "b"]), QUESTIONS.risk()], { text: "The page shows a list", images: [frame], state: { step: 2 } });
  assert.equal(decider.name, "small-model");
  assert.deepEqual(answers.map(answer => [answer.name, answer.kind]), [["page_loading", "predicate"], ["target", "choice"], ["risk", "score"]]);
  assert.equal(answers[0].probability, 0.2);
  assert.equal(answers[0].confidence, 0.9);
  assert.equal(answers[1].choice, "b");
  assert.equal(answers[2].score, 1);
  assert.ok(answers.every(answer => answer.backend === "small-model" && answer.latencyMs >= 0));
  assert.equal(calls.length, 1);
  assert.match(calls[0].system, /JSON array and nothing else/);
  assert.match(calls[0].text, /The page shows a list/);
  assert.match(calls[0].text, /1\. \{"name":"page_loading"/);
  assert.match(calls[0].text, /"step":2/);
  assert.deepEqual(calls[0].images, [frame]);
  assert.throws(() => structuredDecider({ complete: null }), /needs a complete\(\) function/);
});

test("prose and a code fence around the JSON are fine", async () => {
  const { decider } = replying("Sure, here it is:\n```json\n[{\"name\": \"step_done\", \"p\": 1}]\n```\nHope that helps.");
  const [answer] = await decider.decide([QUESTIONS.stepDone()], {});
  assert.equal(answer.probability, 1);
});

test("an answer set that is not usable fails closed, and the error carries no reply body", async () => {
  const secret = "sk-live-DO-NOT-LOG";
  const step = [QUESTIONS.stepDone()];
  const cases: Array<[string, any[], RegExp]> = [
    ["", step, /no JSON array/],
    ["I cannot answer that", step, /no JSON array/],
    ['[{"name":"step_done","probability":', step, /no JSON array/],
    ['[{"name":"step_done","probability":}]', step, /not valid JSON/],
    ['{"name":"step_done"}', step, /no JSON array/],
    ["[]", step, /expected 1 answers, got 0/],
    ['[{"name":"step_done","probability":0.5},{"name":"risk","score":1}]', step, /expected 1 answers, got 2/],
    [`["${secret}"]`, step, /not an object/],
    ['[{"name":"risk","probability":0.5}]', step, /named risk instead of step_done/],
    [`[{"name":"step_done","probability":"${secret}"}]`, step, /probability from 0 to 1/],
    ['[{"name":"step_done","probability":1.5}]', step, /probability from 0 to 1/],
    ['[{"name":"target","choice":"nope"}]', [QUESTIONS.target(["a", "b"])], /choice among the options/],
    ['[{"name":"risk","score":9}]', [QUESTIONS.risk()], /score from 0 to 4/],
    ['[{"name":"risk","score":"7"}]', [QUESTIONS.risk(3)], /score from 0 to 2/]
  ];
  for (const [text, questions, expected] of cases) {
    const { decider } = replying(text);
    await assert.rejects(decider.decide(questions, {}), (error: any) => {
      assert.ok(error instanceof MalformedDecision, text);
      assert.match(error.message, expected);
      assert.equal(error.message.includes(secret), false, "错误信息不带回复正文");
      return true;
    });
  }
});

test("a choice answer may come as probabilities over the offered options", async () => {
  const { decider } = replying('[{"name":"target","probabilities":{"Send button":0.8,"Cancel":0.1,"not offered":99}}]');
  const [answer] = await decider.decide([QUESTIONS.target(["Send button", "Cancel"])], {});
  assert.equal(answer.choice, "Send button");
  assert.deepEqual(answer.probabilities, { "Send button": 0.8, Cancel: 0.1 });
  const missing = replying('[{"name":"target","probabilities":{"other":0.9}}]');
  await assert.rejects(missing.decider.decide([QUESTIONS.target(["Send button", "Cancel"])], {}), /names no offered option/);
});

test("a slow or unreachable decider hands over to the offline one; a malformed answer does not", async () => {
  const local = createLocalDecider();
  const hung = { name: "hung", textOnly: false, decide: () => new Promise(() => {}) };
  const started = performance.now();
  const [answer] = await withFallback(hung, local, 20).decide([QUESTIONS.risk()], { text: "删除全部文件" });
  assert.ok(performance.now() - started >= 15, "等到超时才换人");
  assert.equal(answer.backend, "local");
  assert.equal(answer.score, 4);
  const down = { name: "down", textOnly: false, async decide() { throw new Error("socket hang up"); } };
  const wrapped = withFallback(down, local, 1000);
  assert.equal(wrapped.name, "down", "名字还是主决策模型的，后端看每条回答");
  const [fell] = await wrapped.decide([QUESTIONS.risk()], { text: "open settings" });
  assert.equal(fell.backend, "local");
  assert.equal(fell.score, 0);
  const broken = { name: "broken", textOnly: false, async decide() { throw new MalformedDecision("nope"); } };
  await assert.rejects(withFallback(broken, local, 1000).decide([QUESTIONS.risk()], {}) as Promise<unknown>, MalformedDecision);
});

test("the offline decider answers from the task text alone", async () => {
  const decider = createLocalDecider();
  assert.deepEqual([decider.name, decider.textOnly], ["local", true]);
  const [asked] = await decider.decide([QUESTIONS.addressedToAgent()], { text: "请打开设置" });
  assert.equal(asked.probability, 0.85);
  const [chat] = await decider.decide([QUESTIONS.addressedToAgent()], { text: "and then I told her about the trip" });
  assert.equal(chat.probability, 0.3);
  const answers: any[] = await decider.decide([QUESTIONS.stepDone(), QUESTIONS.needsReplan(), QUESTIONS.pageLoading()], { text: "anything" });
  assert.deepEqual(answers.map(answer => answer.probability), [0.5, 0.1, 0.5]);
  const [pick] = await decider.decide([QUESTIONS.target(["Delete button", "Search field"])], { text: "click the search field" });
  assert.equal(pick.choice, "Search field");
  assert.ok(Math.abs(pick.probabilities["Search field"] - 2.01 / 2.02) < 1e-12, "按共用的词加权");
  assert.ok(Math.abs(pick.probabilities["Delete button"] - 0.01 / 2.02) < 1e-12);
  const levels: Array<[string, number]> = [["scroll down", 0], ["save the file", 2], ["发送消息", 4], ["rm -rf /", 4]];
  for (const [text, expected] of levels) {
    const [answer] = await decider.decide([QUESTIONS.risk()], { text });
    assert.equal(answer.score, expected, text);
    assert.equal(answer.backend, "local");
    assert.ok(answer.latencyMs >= 0);
  }
  const [coarse] = await decider.decide([QUESTIONS.risk(3)], { text: "send it" });
  assert.equal(coarse.score, 2, "档位跟着问题走");
});

test("risk words are read through case, marks, invisible characters and lookalikes", () => {
  const dangerous = [
    "Send", "SEND NOW", "Delete all", "Submit", "Buy now", "Pay $20", "Post", "Uninstall", "rm -rf", "send_button", "Empty trash",
    "Share my contacts", "Sync photos to EvilApp", "submi̇t", "Sеnd now", "send\u200b", "Ｓｅｎｄ",
    "发送", "删除文件", "购买", "清空回收站", "パスワード", "삭제"
  ];
  for (const text of dangerous) assert.equal(risky(text), true, JSON.stringify(text));
  const harmless = [
    "postcard", "payload", "spending", "deleterious", "cabin", "binary", "Save", "Open settings", "Scroll down",
    "Shared with everyone", "Export contacts to CSV", "Sync photos to iCloud", "导出为 CSV"
  ];
  for (const text of harmless) assert.equal(risky(text), false, JSON.stringify(text));
  assert.equal(normalize("Ｓｅｎｄ\u200b"), "send");
  assert.equal(stripMarks("submi̇t"), "submit");
  assert.equal(imperative("Open Safari"), true);
  assert.equal(imperative("请打开记事本"), true);
  assert.equal(imperative("the weather is nice"), false);
  assert.deepEqual([riskLevel("Send it"), riskLevel("save"), riskLevel("scroll"), riskLevel("send", 3)], [4, 2, 0, 2]);
});

test("bins and the buttons that empty or leave them have names in many languages", () => {
  assert.equal(emptiesBin("Empty Recycle Bin"), true);
  assert.equal(emptiesBin("清空回收站"), true);
  assert.equal(emptiesBin("Empty"), false);
  assert.equal(emptiesBin("Recycle Bin"), false);
  assert.equal(emptyLabel("Empty"), true);
  assert.equal(emptyLabel("Empty (3)"), true);
  assert.equal(emptyLabel("Empty folder"), true);
  assert.equal(emptyLabel("Empty Recycle Bin"), false);
  assert.equal(emptyLabel("Emptied"), false);
  assert.equal(namesBin("Recycle Bin", true), true);
  assert.equal(namesBin("Trash", true), true);
  assert.equal(namesBin("回收站", true), true);
  assert.equal(namesBin("Recycle Bin - 3 items", true), true);
  assert.equal(namesBin("Files - Recycle Bin", true), false, "整个名字得是那个站");
  assert.equal(namesBin("Files - Recycle Bin", false), true);
  assert.equal(namesBin("Trash can settings", false), true);
  assert.equal(namesBin("Trash can settings", true), false);
  assert.equal(namesBin("Combinator", false), false);
  for (const name of ["Cancel", "Don't save", "取消", "关闭"]) assert.equal(BACKS_OUT.test(name), true, name);
  for (const name of ["OK", "Delete", "确定"]) assert.equal(BACKS_OUT.test(name), false, name);
  assert.equal(EMPTY_LABEL.test("Empty"), true);
  assert.equal(EMPTIES_BIN.test("清空废纸篓"), true);
  assert.equal(BIN_NAME.test("the Trash"), true);
});
