import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createComputer } from "../packages/ctrlcomputer/src/index.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const fixture = join(root, "tests", "fixtures", "windows-control-window.ps1");
const title = `Nexcore Ctrl Live Test ${Date.now()}`;
const expected = `真机语义输入通过 ${Date.now()}`;
let calculatorStarted = false;
let calculatorWindow;
let visualAction;
const computer = await createComputer({
  session: `live-${process.pid}`,
  allowHeaded: true,
  allowCoordinates: true
});
const fixtureDir = mkdtempSync(join(tmpdir(), "nexcore-live-fixture-"));
const statePath = join(fixtureDir, "window-state.json");

const child = spawn("pwsh.exe", [
  "-NoProfile",
  "-STA",
  "-ExecutionPolicy",
  "Bypass",
  "-File",
  fixture,
  "-Title",
  title,
  "-TimeoutSeconds",
  "180",
  "-StatePath",
  statePath
], {
  cwd: root,
  windowsHide: false,
  stdio: ["ignore", "pipe", "pipe"]
});

async function waitForWindow(match, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const view = await computer.observe({ view: "windows", delta: false });
    const window = view.items.find(match);
    if (window) return window;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  return undefined;
}

async function closeCalculator() {
  const view = await computer.observe({
    app: "CalculatorApp.exe",
    interactiveOnly: true,
    delta: false,
    maxNodes: 160
  });
  const close = view.refs.find(item =>
    String(item.role || "").toLowerCase() === "button"
    && /关闭|close/i.test(String(item.name || ""))
  );
  if (!close) throw new Error("Calculator close button was not found.");
  return computer.act({
    app: "CalculatorApp.exe",
    action: "click",
    target: close.ref
  });
}

try {
  if (process.platform !== "win32") throw new Error("This live smoke test requires Windows.");
  const window = await waitForWindow(item => item.title === title);
  if (!window) throw new Error(`Timed out waiting for test window: ${title}`);
  // WinForms 的 Shown 事件不等于窗口已经进入可接收前台输入的消息循环。
  await new Promise(resolve => setTimeout(resolve, 600));
  let focused;
  try {
    focused = await computer.act({
      action: "window_focus",
      windowId: window.id
    });
  } catch (error) {
    if (error.code !== "ACTION_FAILED" || !/become foreground/i.test(error.message)) throw error;
    focused = {
      delivery: "not_delivered",
      code: error.code,
      note: "Windows 从前台锁阻止后台测试进程抢占焦点；产品 UI 焦点路径由单独黑盒覆盖。"
    };
  }
  const resized = await computer.act({
    action: "window_resize",
    windowId: window.id,
    width: 920,
    height: 560
  });
  const windowsAfterResize = await computer.observe({ view: "windows", delta: false });
  const resizedWindow = windowsAfterResize.items.find(item => item.id === window.id);
  if (!resizedWindow) throw new Error("Window disappeared after resize.");
  if (Math.round(resizedWindow.bounds.width) !== 920 || Math.round(resizedWindow.bounds.height) !== 560) {
    throw new Error(`Window bounds did not match resize request: ${JSON.stringify(resizedWindow.bounds)}`);
  }

  const acted = await computer.act({
    app: "pwsh.exe",
    action: "fill",
    target: { role: "textfield", name: "NexcoreTestInput" },
    text: expected,
    expect: {
      target: { role: "textfield", name: "NexcoreTestInput" },
      property: "value",
      value: expected,
      timeoutMs: 5000
    }
  });
  if (!acted.verification?.ok) throw new Error("Semantic fill was not verified.");

  const visualFrame = await computer.observe({
    view: "visual",
    windowId: window.id,
    grid: { columns: 8, rows: 6 },
    includeCandidates: true,
    inlineImage: false,
    delta: false
  });
  if (!visualFrame.frameId || !existsSync(visualFrame.imagePath)) {
    throw new Error("Visual frame did not produce a readable preview.");
  }
  const visualCandidate = visualFrame.candidates?.find(item =>
    String(item.name || "").includes("NexcoreVisualButton")
  );
  if (!visualCandidate) {
    throw new Error(`Visual candidate for NexcoreVisualButton was not found: ${JSON.stringify(visualFrame.candidates?.slice(0, 8))}`);
  }
  const visualZoom = await computer.observe({
    view: "visual",
    frameId: visualFrame.frameId,
    region: { candidateId: visualCandidate.id },
    grid: { columns: 4, rows: 4 },
    inlineImage: false,
    delta: false
  });
  if (!visualZoom.zoomId || !existsSync(visualZoom.imagePath)) {
    throw new Error("Visual zoom did not produce a readable preview.");
  }
  const foreground = await computer.observe({ view: "windows", delta: false });
  if (!foreground.items.some(item => item.id === window.id && item.title === title && item.is_focused)) {
    throw new Error("Test window lost focus before visual click.");
  }
  visualAction = await computer.act({
    action: "click",
    pointerDurationMs: 900,
    target: {
      zoomId: visualZoom.zoomId,
      normalized: { x: 0.5, y: 0.5 }
    },
    expect: {
      property: "visual_changed",
      timeoutMs: 800
    }
  });
  if (!visualAction.verification?.ok) throw new Error("Visual click did not change the desktop frame.");
  const fixtureState = JSON.parse(readFileSync(statePath, "utf8"));
  if (fixtureState.clickResult !== "Visual click passed") {
    throw new Error(`Fixture did not receive the click. ${JSON.stringify({
      capture: visualFrame.capture,
      candidate: visualCandidate.screenPoint,
      clicked: visualAction.screenPoint,
      bounds: visualCandidate.bounds,
      crop: visualZoom.crop
    })}`);
  }
  const visualResult = await computer.verify({
    ref: acted.ref,
    property: "value",
    value: "Visual click passed",
    timeoutMs: 5000
  });
  if (!visualResult.ok) throw new Error(`Visual click postcondition was not verified: ${JSON.stringify(visualResult)}`);

  const beforeCalculator = await computer.observe({ view: "windows", delta: false });
  const existingCalculator = beforeCalculator.items.find(item => /CalculatorApp\.exe/i.test(item.app_name || ""));
  let calculatorClick;
  if (existingCalculator) {
    calculatorClick = {
      skipped: true,
      reason: "An existing Calculator window was left untouched."
    };
  } else {
    const launcher = spawn("pwsh.exe", [
      "-NoProfile",
      "-Command",
      "Start-Process 'ms-calculator:'"
    ], {
      cwd: root,
      windowsHide: true,
      stdio: "ignore"
    });
    await new Promise((resolve, reject) => {
      launcher.on("exit", code => code === 0 ? resolve() : reject(new Error(`Calculator launcher exited ${code}`)));
      launcher.on("error", reject);
    });
    calculatorStarted = true;
    calculatorWindow = await waitForWindow(
      item => /CalculatorApp\.exe/i.test(item.app_name || "") && /计算器|Calculator/i.test(item.title || ""),
      15000
    );
    if (!calculatorWindow) throw new Error("Calculator window did not appear.");

    const calculatorView = await computer.observe({
      app: "CalculatorApp.exe",
      interactiveOnly: true,
      delta: false,
      maxNodes: 160
    });
    const refs = calculatorView.refs;
    const digit = refs.find(item =>
      String(item.role || "").toLowerCase() === "button"
      && /^(七|7|seven)$/i.test(String(item.name || ""))
    );
    if (!digit) throw new Error("Calculator digit 7 button was not found.");
    const initialDisplay = refs.find(item =>
      String(item.role || "").toLowerCase() === "statictext"
      && /(?:0|零|zero)/i.test(String(item.name || ""))
    );
    const expectedDisplay = String(initialDisplay?.name || "显示为 0").replace(/(?:0|零|zero)/i, "7");
    const clicked = await computer.act({
      app: "CalculatorApp.exe",
      action: "click",
      target: digit.ref,
      expect: {
        target: { role: "statictext", name: expectedDisplay },
        property: "text",
        value: expectedDisplay,
        timeoutMs: 5000
      }
    });
    if (!clicked.verification?.ok) throw new Error("Calculator semantic click was not verified.");
    const closed = await closeCalculator();
    const deadline = Date.now() + 5000;
    let disappeared = false;
    while (Date.now() < deadline) {
      const windows = await computer.observe({ view: "windows", delta: false });
      if (!windows.items.some(item => /CalculatorApp\.exe/i.test(item.app_name || ""))) {
        disappeared = true;
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    if (!disappeared) throw new Error("Calculator window did not close.");
    calculatorClick = {
      windowId: calculatorWindow.id,
      digit: digit.name,
      expectedDisplay,
      action: clicked,
      close: closed
    };
    calculatorStarted = false;
  }

  process.stdout.write(`${JSON.stringify({
    ok: true,
    title,
    windowId: window.id,
    focus: {
      delivery: focused.delivery,
      receipt: focused.receipt
    },
    resize: {
      delivery: resized.delivery,
      bounds: resizedWindow.bounds,
      receipt: resized.receipt
    },
    semanticAction: {
      action: acted.action,
      delivery: acted.delivery,
      verification: acted.verification,
      receipt: acted.receipt
    },
    visualAction: {
      frameId: visualFrame.frameId,
      preview: visualFrame.imagePath,
      candidate: visualCandidate,
      zoomId: visualZoom.zoomId,
      zoomPreview: visualZoom.imagePath,
      action: visualAction,
      verification: visualResult
    },
    calculatorClick
  }, null, 2)}\n`);
} finally {
  if (calculatorStarted) {
    await closeCalculator().catch(() => {});
  }
  await computer.close().catch(() => {});
  if (!child.killed) child.kill();
  rmSync(fixtureDir, { recursive: true, force: true });
}
