import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApplication } from "../packages/core/server.ts";
import { DEFAULT_SETTINGS } from "../packages/core/types.ts";

process.env.NEXCORE_NO_AUTH ??= "1";
process.env.NEXCORE_DATA_DIR ||= mkdtempSync(join(tmpdir(), "nexcore-rust-record-"));

const model = createServer(async (request, response) => {
  for await (const _chunk of request) {
    // Consume the request so the same streamed chat can be replayed from the front door.
  }
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
  response.write(`data: ${JSON.stringify({
    choices: [{ index: 0, delta: { role: "assistant", content: "录制基线回答" } }],
  })}\n\n`);
  response.write(`data: ${JSON.stringify({
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 },
  })}\n\n`);
  response.end("data: [DONE]\n\n");
});
await new Promise((resolve, reject) => {
  model.once("error", reject);
  model.listen(0, "127.0.0.1", resolve);
});
const modelPort = model.address().port;

const app = createApplication();
app.store.put("settings", { ...DEFAULT_SETTINGS, id: "app" });
app.store.put("providers", {
  id: "fake-local",
  name: "Fake Local",
  baseUrl: `http://127.0.0.1:${modelPort}/v1`,
  model: "fake-chat",
  enabled: true,
  builtin: false,
  keyEnv: "",
  capabilities: ["chat"],
  contextWindow: 65536,
  inputPrice: 0,
  outputPrice: 0,
});
app.server.prependListener("request", () => {
  app.store.put("settings", { ...DEFAULT_SETTINGS, id: "app" });
  for (const receipt of app.store.list("receipts")) app.store.remove("receipts", receipt.id);
});
const parentPid = Number(process.env.NEXCORE_PARENT_PID || 0);
if (Number.isInteger(parentPid) && parentPid > 0) {
  const timer = setInterval(() => {
    try {
      process.kill(parentPid, 0);
    } catch (error) {
      if (error?.code === "ESRCH") {
        clearInterval(timer);
        void app.close().finally(() => process.exit(0));
      }
    }
  }, 1000);
  timer.unref();
}
const port = Number(process.env.PORT || process.env.NEXCORE_PORT || 4317);
await new Promise((resolve, reject) => {
  app.server.once("error", reject);
  app.server.listen(port, "127.0.0.1", resolve);
});
console.log(`NexcoreWork: http://127.0.0.1:${port}/`);

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    void app.close().finally(() => model.close(() => process.exit(0)));
  });
}
