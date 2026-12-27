import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cleanWorkspace, workspaceInventory } from "../packages/core/server.ts";
import { Store } from "../packages/core/store.ts";

test("工作区清理区分在用项目与已删除对话残留，并拒绝删除在用的目录", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "nexcore-clean-data-"));
  const root = mkdtempSync(join(tmpdir(), "nexcore-clean-root-"));
  const active = join(root, "active-project");
  const orphan = join(root, "deleted-project");
  mkdirSync(join(active, ".NexcoreWork"), { recursive: true });
  mkdirSync(join(orphan, ".NexcoreWork"), { recursive: true });
  writeFileSync(join(active, "result.txt"), "active");
  writeFileSync(join(orphan, "result.txt"), "orphan");
  const store = new Store(dataDir);
  store.put("sessions", { id: "s1", title: "仍在使用的任务", workspace: active });

  const inventory = workspaceInventory(store, root);
  assert.equal(inventory.find(item => item.path === active)?.kind, "active");
  assert.equal(inventory.find(item => item.path === active)?.canDelete, false);
  assert.equal(inventory.find(item => item.path === orphan)?.kind, "orphan");

  assert.throws(() => cleanWorkspace(store, root, dataDir, active, "delete"), /只能清空/);
  cleanWorkspace(store, root, dataDir, active, "initialize");
  assert.equal(existsSync(active), true);
  assert.equal(existsSync(join(active, "result.txt")), false);

  cleanWorkspace(store, root, dataDir, orphan, "delete");
  assert.equal(existsSync(orphan), false);
  store.close();
});
