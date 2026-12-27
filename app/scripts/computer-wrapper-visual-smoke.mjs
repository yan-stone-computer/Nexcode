import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { closeComputer, executeComputer } from "../packages/core/computer.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = mkdtempSync(join(tmpdir(), "nexcore-wrapper-data-"));
const workspace = mkdtempSync(join(tmpdir(), "nexcore-wrapper-workspace-"));
const title = `Nexcore Wrapper Visual ${Date.now()}`;
const child = spawn("powershell.exe", [
  "-NoProfile",
  "-STA",
  "-ExecutionPolicy",
  "Bypass",
  "-File",
  join(root, "tests", "fixtures", "windows-control-window.ps1"),
  "-Title",
  title,
  "-TimeoutSeconds",
  "180"
], { windowsHide: false, stdio: "ignore" });

const payload = value => JSON.stringify(value);
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitForWindow(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await executeComputer(dataDir, {
      mode: "observe",
      payload: payload({ view: "windows", delta: false })
    }, workspace);
    const found = result.items?.find(item => item.title === title);
    if (found) return found;
    await wait(200);
  }
}

try {
  if (process.platform !== "win32") throw new Error("Windows is required.");
  const win = await waitForWindow();
  if (!win) throw new Error(`Timed out waiting for ${title}`);
  let focusError;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await executeComputer(dataDir, {
        mode: "act",
        payload: payload({ action: "window_focus", windowId: win.id })
      }, workspace);
      focusError = null;
      break;
    } catch (error) {
      focusError = error;
      await wait(350 * (attempt + 1));
    }
  }
  if (focusError) throw focusError;
  await wait(500);
  const frame = await executeComputer(dataDir, {
    mode: "observe",
    payload: payload({
      view: "visual",
      windowId: win.id,
      grid: { columns: 8, rows: 6 },
      includeCandidates: true,
      inlineImage: false,
      delta: false
    })
  }, workspace);
  if (!frame.frameId || !frame.workspaceImagePath || !existsSync(join(workspace, frame.workspaceImagePath))) {
    throw new Error(`Wrapper did not retain a workspace visual frame: ${JSON.stringify(frame)}`);
  }
  const candidate = frame.candidates?.find(item => String(item.name || "").includes("NexcoreVisualButton"));
  if (!candidate) throw new Error(`Visual button candidate missing: ${JSON.stringify(frame.candidates?.slice(0, 10))}`);
  const zoom = await executeComputer(dataDir, {
    mode: "observe",
    payload: payload({
      view: "visual",
      frameId: frame.frameId,
      region: { candidateId: candidate.id },
      grid: { columns: 4, rows: 4 },
      inlineImage: false,
      delta: false
    })
  }, workspace);
  if (!zoom.zoomId || !zoom.workspaceImagePath || !existsSync(join(workspace, zoom.workspaceImagePath))) {
    throw new Error(`Wrapper did not retain a workspace zoom preview: ${JSON.stringify(zoom)}`);
  }
  const action = await executeComputer(dataDir, {
    mode: "act",
    payload: payload({
      action: "click",
      pointerDurationMs: 900,
      target: { zoomId: zoom.zoomId, normalized: { x: 0.5, y: 0.5 } },
      expect: { property: "visual_changed", timeoutMs: 800 }
    })
  }, workspace);
  if (!action.verification?.ok) throw new Error(`Wrapper visual click was not verified: ${JSON.stringify(action)}`);
  const verified = await executeComputer(dataDir, {
    mode: "act",
    payload: payload({
      action: "verify",
      app: "powershell.exe",
      target: { role: "textfield", name: "NexcoreTestInput" },
      property: "value",
      value: "Visual click passed",
      timeoutMs: 5000
    })
  }, workspace);
  if (!verified.ok) throw new Error(`Wrapper text postcondition failed: ${JSON.stringify(verified)}`);
  process.stdout.write(`${JSON.stringify({
    ok: true,
    frameId: frame.frameId,
    workspaceImagePath: frame.workspaceImagePath,
    candidate: candidate.id,
    zoomId: zoom.zoomId,
    zoomWorkspaceImagePath: zoom.workspaceImagePath,
    visualAction: action.delivery,
    verification: verified
  }, null, 2)}\n`);
} finally {
  await closeComputer().catch(() => {});
  if (!child.killed) child.kill();
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(workspace, { recursive: true, force: true });
}
