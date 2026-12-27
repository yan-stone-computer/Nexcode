import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { decodeProcessText, decodeText } from "../packages/core/encoding.ts";
import { Store } from "../packages/core/store.ts";
import { executeTool } from "../packages/core/tools.ts";

test("中文文本解码兼容 UTF-8、GB18030 与 UTF-16 BOM", () => {
  const text = "中文乱码";
  const utf8 = Buffer.from(text, "utf8");
  const gb18030 = Uint8Array.from([0xd6, 0xd0, 0xce, 0xc4, 0xc2, 0xd2, 0xc2, 0xeb]);
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);

  assert.equal(decodeText(utf8), text);
  assert.equal(decodeText(gb18030), text);
  assert.equal(decodeText(utf16), text);
});

test("Windows 本地代码页输出不会被按 UTF-8 解码成乱码", { skip: process.platform !== "win32" }, async () => {
  const run = promisify(execFile);
  const { stdout } = await run("powershell.exe", [
    "-NoProfile",
    "-Command",
    "[Console]::OutputEncoding=[Text.Encoding]::Default; Write-Output '中文乱码'"
  ], { encoding: "buffer" });
  assert.equal(decodeProcessText(stdout).trim(), "中文乱码");
});

test("工作区读取会识别 GB18030 中文文本", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "nexcore-text-encoding-"));
  writeFileSync(join(workspace, "legacy.txt"), Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xc2, 0xd2, 0xc2, 0xeb]));
  const store = new Store(mkdtempSync(join(tmpdir(), "nexcore-text-data-")));
  try {
    const result = await executeTool(store, workspace, "builtin_read_file", { path: "legacy.txt" }) as { content: string };
    assert.equal(result.content, "中文乱码");
    await executeTool(store, workspace, "builtin_edit_file", { path: "legacy.txt", oldText: "中文", newText: "中文修改" });
    assert.equal(readFileSync(join(workspace, "legacy.txt"), "utf8"), "中文修改乱码");
  } finally {
    store.close();
  }
});
