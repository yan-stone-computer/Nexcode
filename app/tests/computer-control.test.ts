import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApplication } from "../packages/core/server.ts";
import { TOOLS, failureKey, redact, redactComputerArgs } from "../packages/core/tools.ts";
import type { Run } from "../packages/core/types.ts";
import { Computer } from "../packages/ctrlcomputer/src/index.js";
// @ts-expect-error vendored JavaScript modules are covered by runtime tests
import { resolveVisualPoint } from "../packages/ctrlcomputer/src/visual.js";
// @ts-expect-error vendored JavaScript modules are covered by runtime tests
import { WindowsMcpBridge } from "../packages/ctrlcomputer/src/windows-mcp.js";

test("Computer Ctrl exposes request and execution tools", () => {
  const names = TOOLS.map(tool => tool.name);
  assert.ok(names.includes("builtin_computer_request"));
  assert.ok(names.includes("builtin_computer"));
});

test("Computer Ctrl is off by default and only becomes callable after a grant", () => {
  const app = createApplication({ dataDir: mkdtempSync(join(tmpdir(), "computer-gate-")), builtins: false });
  const base = {
    agent: { tools: [] },
    settings: { toolLoading: "all", shell: false },
    kind: "chat"
  } as unknown as Run;
  assert.ok(app.runtime.toolNames(base).includes("builtin_computer_request"));
  assert.ok(!app.runtime.toolNames(base).includes("builtin_computer"));
  assert.ok(app.runtime.toolNames({ ...base, computerGranted: true } as Run).includes("builtin_computer"));
  assert.ok(!app.runtime.toolNames({ ...base, computerMode: true } as Run).includes("builtin_computer_request"));
  assert.deepEqual(app.runtime.toolNames({ ...base, kind: "subtask", computerMode: true } as Run), []);
});

test("Computer Ctrl breaker isolates safe modes and concrete actions", () => {
  const observe = failureKey("builtin_computer", { mode: "observe", payload: '{"app":"CalculatorApp.exe"}' });
  const status = failureKey("builtin_computer", { mode: "status", payload: "{}" });
  const launchCalc = failureKey("builtin_computer", { mode: "act", payload: '{"action":"open","app":"calc.exe"}' });
  const launchProtocol = failureKey("builtin_computer", { mode: "act", payload: '{"action":"open","app":"ms-calculator:"}' });

  assert.notEqual(observe, status, "观察失败不能熔断状态检查");
  assert.notEqual(observe, launchCalc, "观察失败不能熔断实际动作");
  assert.notEqual(launchCalc, launchProtocol, "一种启动方式失败后仍要允许换另一条路");
  assert.equal(failureKey("builtin_read_file", { path: "a.txt" }), "builtin_read_file", "普通工具继续按工具名熔断");
});

test("Desktop open reports process launch without waiting for a UWP-hosted window", async () => {
  const computer = new Computer({ desktopBin: "unused", browserBin: "unused" }) as Computer & {
    _desktop(args: string[]): Promise<{ data: unknown; elapsedMs: number }>;
    windowsMcp: Record<string, unknown>;
  };
  let received: string[] = [];
  computer._desktop = async args => {
    received = args;
    return { data: { app: "calc.exe", pid: 21300 }, elapsedMs: 120 };
  };

  const result = await computer.act({ action: "open", app: "calc.exe" });

  assert.ok(!received.includes("--activate"), "UWP 窗口可能由 ApplicationFrameHost 持有，不能等启动进程自己的窗口");
  assert.equal(received[received.indexOf("--timeout") + 1], "10000", "启动等待应收紧到 10 秒，失败后由模型换路径");
  assert.equal(result.delivery, "delivered_unverified", "进程启动不等于目标窗口已经可操作");
});

test("Natural action synonyms and common app aliases normalize before control", async () => {
  const computer = new Computer({ desktopBin: "unused", browserBin: "unused" }) as Computer & {
    _desktop(args: string[]): Promise<{ data: unknown; elapsedMs: number }>;
  };
  let received: string[] = [];
  computer._desktop = async args => {
    received = args;
    return { data: { app: "calc.exe", pid: 21300 }, elapsedMs: 12 };
  };

  await computer.act({ action: "open_app", app: "计算器" });
  await computer.act({ action: "launch_app", target: "calc" });

  assert.equal(received[0], "launch");
  assert.ok(received.includes("C:\\Windows\\System32\\calc.exe"));
});

test("Friendly desktop app names resolve to process identities", async () => {
  const computer = new Computer({ desktopBin: "unused", browserBin: "unused" }) as Computer & {
    _desktop(args: string[]): Promise<{ data: unknown; elapsedMs: number }>;
  };
  let received: string[] = [];
  computer._desktop = async args => {
    received = args;
    return { data: { apps: [{ name: "msedge.exe", pid: 42 }] }, elapsedMs: 8 };
  };

  const result = await computer.observe({ view: "apps", app: "Microsoft Edge", delta: false });

  assert.deepEqual(received, ["list-apps", "--app", "msedge.exe"]);
  assert.equal(result.count, 1);
});

test("action=verify is routed through verify instead of being rejected", async () => {
  const computer = new Computer({ desktopBin: "unused", browserBin: "unused" }) as Computer & {
    _desktop(args: string[]): Promise<{ data: unknown; elapsedMs: number }>;
  };
  computer._desktop = async () => ({ data: { text: "显示为 7" }, elapsedMs: 4 });

  const result = await computer.act({
    action: "verify",
    surface: "desktop",
    ref: "@live:e1",
    property: "text",
    value: "显示为 7"
  });

  assert.equal(result.ok, true);
  assert.equal(result.property, "text");
  assert.equal(result.expected, "显示为 7");
});

test("Target refs accept {ref} objects and focus windowId uses window_focus", async () => {
  const computer = new Computer({ desktopBin: "unused", browserBin: "unused" }) as Computer & {
    _desktop(args: string[]): Promise<{ data: unknown; elapsedMs: number }>;
  };
  const calls: string[][] = [];
  computer._desktop = async args => {
    calls.push(args);
    return { data: { disposition: { delivery: "delivered_unverified", retry: "unsafe" } }, elapsedMs: 3 };
  };

  await computer.act({ action: "click", target: { ref: "@live:e1" } });
  await computer.act({ action: "focus", windowId: "w-123" });

  assert.deepEqual(calls[0], ["click", "@live:e1"]);
  const focusCall = calls.find(args => args[0] === "focus-window");
  assert.ok(focusCall);
  assert.equal(focusCall[focusCall.indexOf("--window-id") + 1], "w-123");
});

test("Focus restores minimized windows and retries a transient native focus failure", async () => {
  const computer = new Computer({ desktopBin: "unused", browserBin: "unused" }) as Computer & {
    _desktop(args: string[]): Promise<{ data: unknown; elapsedMs: number }>;
  };
  const calls: string[][] = [];
  let focusAttempts = 0;
  computer._desktop = async args => {
    calls.push(args);
    if (args[0] === "list-windows") {
      return { data: [{ id: "w-456", app_name: "Test.exe", minimized: true, is_focused: false }], elapsedMs: 2 };
    }
    if (args[0] === "restore") return { data: { restored: true }, elapsedMs: 2 };
    if (args[0] === "focus-window" && focusAttempts++ === 0) {
      throw Object.assign(new Error("not foreground"), { code: "ACTION_FAILED" });
    }
    return { data: { focused: true }, elapsedMs: 2 };
  };

  const result = await computer.act({ action: "window_focus", windowId: "w-456" });

  assert.deepEqual(calls.map(args => args[0]), ["list-windows", "restore", "focus-window", "restore", "focus-window"]);
  assert.equal((result.receipt as Record<string, any>).route.strategy, "native-window-retry");
});

test("Focus falls back to a verified title-bar click when Windows blocks foreground APIs", async () => {
  const computer = new Computer({ desktopBin: "unused", browserBin: "unused", allowHeaded: true }) as Computer & {
    _desktop(args: string[]): Promise<{ data: unknown; elapsedMs: number }>;
    _pyautogui(payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  };
  const calls: string[][] = [];
  const pyClick: { value: Record<string, unknown> | null } = { value: null };
  let listed = 0;
  computer._pyautogui = async payload => {
    pyClick.value = payload;
    return payload;
  };
  computer._desktop = async args => {
    calls.push(args);
    if (args[0] === "list-windows") {
      listed += 1;
      return {
        data: [{
          id: "w-789",
          app_name: "Test.exe",
          title: "Test",
          minimized: false,
          is_focused: listed > 1,
          bounds: { x: 100, y: 100, width: 500, height: 300 }
        }],
        elapsedMs: 2
      };
    }
    throw Object.assign(new Error("not foreground"), { code: "ACTION_FAILED" });
  };

  const result = await computer.act({ action: "window_focus", windowId: "w-789" });

  assert.equal(pyClick.value?.action, "click");
  assert.equal(pyClick.value?.x, 350);
  assert.equal(pyClick.value?.y, 112);
  assert.equal(result.delivery, "delivered_verified");
  assert.equal((result.receipt as Record<string, any>).route.strategy, "titlebar-focus");
});

test("Computer Ctrl exposes Windows inventory through its one observation contract", async () => {
  const computer = new Computer({ desktopBin: "unused", browserBin: "unused" }) as Computer & {
    _desktop(args: string[]): Promise<{ data: unknown; elapsedMs: number }>;
  };
  let received: string[] = [];
  computer._desktop = async args => {
    received = args;
    return {
      data: [{ id: "monitor-1", is_primary: true, bounds: { width: 2560, height: 1440 } }],
      elapsedMs: 18
    };
  };

  const result = await computer.observe({ view: "displays", delta: false });

  assert.deepEqual(received, ["list-displays"]);
  assert.equal(result.view, "displays");
  assert.equal(result.count, 1);
  assert.equal((result.receipt as Record<string, any>).route.engine, "windows");
  assert.equal((result.receipt as Record<string, any>).effect.delivery, "observed");
});

test("Window management stays on the unified action path and validates dimensions", async () => {
  const computer = new Computer({ desktopBin: "unused", browserBin: "unused" }) as Computer & {
    _desktop(args: string[]): Promise<{ data: Record<string, unknown>; elapsedMs: number }>;
  };
  let received: string[] = [];
  computer._desktop = async args => {
    received = args;
    return { data: { success: true, disposition: { delivery: "delivered", retry: "unsafe" } }, elapsedMs: 24 };
  };

  const result = await computer.act({
    action: "window_resize",
    app: "Notepad",
    width: 1100,
    height: 720
  });

  assert.deepEqual(received, ["resize-window", "--app", "notepad.exe", "--width", "1100", "--height", "720"]);
  assert.equal(result.action, "window_resize");
  assert.equal((result.receipt as Record<string, any>).route.strategy, "native-window");
  await assert.rejects(
    () => computer.act({ action: "window_resize", app: "Notepad", width: 10, height: 720 }),
    /width must be an integer/
  );
});

test("Clipboard writes remain bounded and use stdin instead of shell arguments", async () => {
  const computer = new Computer({ desktopBin: "unused", browserBin: "unused" }) as Computer & {
    _desktop(
      args: string[],
      options: { input?: string }
    ): Promise<{ data: Record<string, unknown>; elapsedMs: number }>;
  };
  let received = "";
  computer._desktop = async (args, options) => {
    received = `${args.join(" ")}\n${options.input || ""}`;
    return { data: { success: true, disposition: { delivery: "delivered", retry: "safe" } }, elapsedMs: 12 };
  };

  const result = await computer.act({ action: "clipboard_set", text: "Nexcore 中文剪贴板" });

  assert.equal(received, "clipboard-set --stdin\nNexcore 中文剪贴板");
  assert.equal((result.receipt as Record<string, any>).route.strategy, "native-clipboard");
  await assert.rejects(
    () => computer.act({ action: "clipboard_set", text: "x".repeat(128 * 1024 + 1) }),
    /limited to 128 KiB/
  );
});

test("Clipboard text is removed from persisted computer receipts and tool logs", () => {
  const args = redactComputerArgs("builtin_computer", {
    mode: "act",
    payload: JSON.stringify({ action: "clipboard_set", text: "secret clipboard text" })
  });
  assert.doesNotMatch(String(args.payload), /secret clipboard text/);
  assert.match(String(args.payload), /<redacted>/);

  const receipt = redact("builtin_computer", {
    surface: "desktop",
    action: "clipboard_get",
    delivery: "delivered",
    retry: "unsafe",
    data: { text: "secret clipboard text" }
  });
  assert.equal((receipt as Record<string, unknown>).sensitive, true);
  assert.doesNotMatch(JSON.stringify(receipt), /secret clipboard text/);
});

test("State predicates do not send the value-only wait flag", async () => {
  const computer = new Computer({ desktopBin: "unused", browserBin: "unused" }) as Computer & {
    _desktop(args: string[]): Promise<{ data: unknown; elapsedMs: number }>;
  };
  let received: string[] = [];
  computer._desktop = async args => {
    received = args;
    return { data: { found: true, observed: { exists: true } }, elapsedMs: 8 };
  };

  const result = await computer.verify({
    surface: "desktop",
    ref: "@live:e1",
    property: "exists"
  });

  assert.equal(result.ok, true);
  assert.ok(received.includes("--predicate"));
  assert.ok(received.includes("exists"));
  assert.ok(!received.includes("--value"));
});

test("Top-level policy options are applied to the computer controller", () => {
  const computer = new Computer({
    desktopBin: "unused",
    browserBin: "unused",
    allowHeaded: true,
    allowCoordinates: true,
    allowedApps: ["Notepad.exe"],
    allowedDomains: ["example.com"]
  });

  assert.equal(computer.policy.allowHeaded, true);
  assert.equal(computer.policy.allowCoordinates, true);
  assert.deepEqual(computer.policy.allowedApps, ["Notepad.exe"]);
  assert.deepEqual(computer.policy.allowedDomains, ["example.com"]);
});

test("Apps view recovers UWP identity from the matching window", async () => {
  const computer = new Computer({ desktopBin: "unused", browserBin: "unused" }) as Computer & {
    _desktop(args: string[]): Promise<{ data: unknown; elapsedMs: number }>;
  };
  const calls: string[][] = [];
  computer._desktop = async args => {
    calls.push(args);
    if (args[0] === "list-apps") return { data: { apps: [] }, elapsedMs: 2 };
    return {
      data: [{
        id: "w-calc",
        title: "Calculator",
        app_name: "CalculatorApp.exe",
        pid: 42,
        bounds: { x: 0, y: 0, width: 400, height: 700 }
      }],
      elapsedMs: 3
    };
  };

  const result = await computer.observe({ view: "apps", app: "CalculatorApp.exe", delta: false });

  assert.deepEqual(calls.map(args => args[0]), ["list-apps", "list-windows"]);
  assert.equal(result.count, 1);
  assert.deepEqual((result.items as Record<string, unknown>[])[0].pids, [42]);
});

test("Software view lists installed Start Menu apps separately from running apps", async () => {
  const computer = new Computer({ desktopBin: "unused", browserBin: "unused" }) as Computer & {
    _installedApps(): Promise<Array<{ name: string; appId: string; source: string }>>;
    _commandExists(command: string): Promise<string | null>;
  };
  computer._installedApps = async () => [
    { name: "Blender", appId: "Blender.Blender", source: "StartMenu" },
    { name: "计算器", appId: "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App", source: "StartMenu" },
    { name: "Visual Studio Code", appId: "Microsoft.VisualStudioCode", source: "StartMenu" }
  ];
  computer._commandExists = async command => command === "soffice" ? "C:\\Program Files\\LibreOffice\\soffice.exe" : null;

  const result = await computer.observe({ view: "software", query: "计算器", delta: false });
  const adapters = await computer.observe({ view: "adapters", delta: false });

  assert.equal(result.view, "software");
  assert.equal(result.count, 1);
  assert.match(String(result.text), /计算器/);
  assert.equal((result.receipt as Record<string, any>).route.strategy, "installed-software");
  assert.equal((result.items as Record<string, any>[])[0].launchAdapter, "windows-mcp");
  assert.ok((result.items as Record<string, any>[])[0].controlAdapters.includes("agent-desktop"));
  assert.equal((result.items as Record<string, any>[])[0].launch.adapter, "apps-folder");
  assert.equal(adapters.view, "adapters");
  assert.match(String(adapters.text), /Windows-MCP/i);
  assert.match(String(adapters.text), /libreoffice: available/i);
});

test("Window-scoped app and surface views fall back to the semantic control tree", async () => {
  const computer = new Computer({ desktopBin: "unused", browserBin: "unused" }) as Computer & {
    _desktop(args: string[]): Promise<{ data: unknown; elapsedMs: number }>;
  };
  const calls: string[][] = [];
  computer._desktop = async args => {
    calls.push(args);
    if (args[0] === "list-windows") {
      return { data: [{ id: "w-test", title: "Test", app_name: "Test.exe" }], elapsedMs: 2 };
    }
    return {
      data: {
        tree: {
          role: "application",
          children: [{
            role: "button",
            name: "七",
            value: "7",
            ref_id: "@test:e1",
            available_actions: ["press"]
          }]
        }
      },
      elapsedMs: 3
    };
  };

  const result = await computer.observe({ view: "surfaces", windowId: "w-test", delta: false });

  assert.deepEqual(calls[0], ["list-windows"]);
  assert.ok(calls[1].includes("snapshot"));
  assert.ok(calls[1].includes("--app") && calls[1].includes("Test.exe"));
  const refs = result.refs as Array<Record<string, unknown>>;
  assert.equal(refs.length, 1);
  assert.equal(refs[0].name, "七");
  assert.doesNotMatch(String(result.text), /INVALID_VIEW/);
});

test("Desktop text verification reads the actual accessible text", async () => {
  const computer = new Computer({ desktopBin: "unused", browserBin: "unused" }) as Computer & {
    _desktop(args: string[]): Promise<{ data: unknown; elapsedMs: number }>;
  };
  let received: string[] = [];
  computer._desktop = async args => {
    received = args;
    return { data: { text: "7" }, elapsedMs: 4 };
  };

  const result = await computer.verify({
    surface: "desktop",
    ref: "@live:e1",
    property: "text",
    value: "7",
    timeoutMs: 200
  });

  assert.deepEqual(received, ["get", "--property", "text", "@live:e1"]);
  assert.equal(result.ok, true);
  assert.equal(result.expected, "7");
  assert.deepEqual(result.observed, { text: "7" });
});

test("A verified postcondition upgrades the action delivery receipt", async () => {
  const computer = new Computer({ desktopBin: "unused", browserBin: "unused" }) as Computer & {
    _desktop(args: string[]): Promise<{ data: unknown; elapsedMs: number }>;
  };
  let calls = 0;
  computer._desktop = async () => {
    calls += 1;
    if (calls === 1) {
      return {
        data: { disposition: { delivery: "delivered_unverified", retry: "unsafe" } },
        elapsedMs: 4
      };
    }
    return { data: { found: true, observed: { exists: true } }, elapsedMs: 3 };
  };

  const result = await computer.act({
    action: "click",
    target: "@live:e1",
    expect: {
      ref: "@live:e1",
      property: "exists"
    }
  });

  assert.equal(result.delivery, "delivered_verified");
  assert.equal((result.receipt as Record<string, any>).effect.delivery, "delivered_verified");
  assert.equal((result.receipt as Record<string, any>).evidence.verified, true);
});

test("Browser verify reads text and existence through the browser result shape", async () => {
  const computer = new Computer({ desktopBin: "unused", browserBin: "unused" }) as Computer & {
    _browser(args: string[]): Promise<{ data: unknown; elapsedMs: number }>;
  };
  const calls: string[][] = [];
  computer._browser = async args => {
    calls.push(args);
    return {
      data: args.includes("count") ? { count: 1 } : { text: "Hello Ada" },
      elapsedMs: 3
    };
  };

  const text = await computer.verify({
    surface: "browser",
    ref: "#result",
    property: "text",
    value: "Hello Ada"
  });
  const exists = await computer.verify({
    surface: "browser",
    ref: "#result",
    property: "exists"
  });

  assert.equal(text.ok, true);
  assert.equal(exists.ok, true);
  assert.deepEqual(calls[0], ["get", "text", "#result"]);
  assert.deepEqual(calls[1], ["get", "count", "#result"]);
});

test("Post-action verification honors a different expect target", async () => {
  const computer = new Computer({ desktopBin: "unused", browserBin: "unused" }) as Computer & {
    _browser(args: string[]): Promise<{ data: unknown; elapsedMs: number }>;
  };
  const calls: string[][] = [];
  computer._browser = async args => {
    calls.push(args);
    if (args[0] === "get" && args[1] === "text") {
      return { data: { text: "Hello Ada" }, elapsedMs: 2 };
    }
    return {
      data: { clicked: "#submit", disposition: { delivery: "delivered_unverified", retry: "unsafe" } },
      elapsedMs: 5
    };
  };

  const result = await computer.act({
    surface: "browser",
    action: "click",
    target: { selector: "#submit" },
    expect: {
      target: { selector: "#result" },
      property: "text",
      value: "Hello Ada",
      timeoutMs: 100
    }
  });

  assert.equal(result.delivery, "delivered_verified");
  assert.equal((result.verification as Record<string, any>).ref, "#result");
  assert.deepEqual(calls[1], ["get", "text", "#result"]);
});

test("Explicit browser selectors keep non-interactive status text visible", async () => {
  const computer = new Computer({ desktopBin: "unused", browserBin: "unused" }) as Computer & {
    _browser(args: string[]): Promise<{ data: unknown; elapsedMs: number }>;
  };
  const calls: string[][] = [];
  computer._browser = async args => {
    calls.push(args);
    return {
      data: {
        snapshot: "- status\n  - StaticText \"Hello Ada\"",
        refs: {}
      },
      elapsedMs: 3
    };
  };

  const result = await computer.observe({
    surface: "browser",
    open: false,
    selector: "#result",
    delta: false
  });

  const snapshotCall = calls.find(args => args[0] === "snapshot") ?? [];
  assert.ok(snapshotCall.includes("-s"));
  assert.equal(snapshotCall.includes("-i"), false);
  assert.match(String(result.text), /Hello Ada/);
});

test("Browser observation includes the active page title", async () => {
  const computer = new Computer({ desktopBin: "unused", browserBin: "unused" }) as Computer & {
    _browser(args: string[]): Promise<{ data: unknown; elapsedMs: number }>;
  };
  computer._browser = async args => {
    if (args[0] === "get" && args[1] === "title") {
      return { data: { title: "百度一下，你就知道" }, elapsedMs: 2 };
    }
    return {
      data: { snapshot: "- textbox \"搜索\"", refs: {}, url: "https://www.baidu.com/" },
      elapsedMs: 3
    };
  };

  const result = await computer.observe({ surface: "browser", open: false, delta: false });

  assert.equal(result.title, "百度一下，你就知道");
  assert.match(String(result.text), /title: 百度一下，你就知道/);
});

test("Web navigation aliases route to the browser surface without a desktop app", async () => {
  const computer = new Computer({ desktopBin: "unused", browserBin: "unused" }) as Computer & {
    _browser(args: string[]): Promise<{ data: unknown; elapsedMs: number }>;
  };
  const calls: string[][] = [];
  computer._browser = async args => {
    calls.push(args);
    return { data: { url: "https://example.com" }, elapsedMs: 4 };
  };

  const opened = await computer.act({ action: "open_url", url: "https://example.com" });
  await computer.act({ action: "navigate", url: "https://example.com/news" });
  await computer.act({ action: "set_value", target: { selector: "#query" }, text: "热点" });
  await computer.act({ action: "key", key: "Enter" });

  assert.equal(opened.surface, "browser");
  assert.ok(calls[0].includes("open") && calls[0].includes("https://example.com"));
  assert.ok(calls[1].includes("https://example.com/news"));
  assert.equal(calls[2][0], "fill");
  assert.equal(calls[3][0], "press");
});

test("Desktop inventory views escape a previous browser session", async () => {
  const computer = new Computer({ desktopBin: "unused", browserBin: "unused" }) as Computer & {
    _desktop(args: string[]): Promise<{ data: unknown; elapsedMs: number }>;
    _browser(args: string[]): Promise<{ data: unknown; elapsedMs: number }>;
  };
  const calls: string[][] = [];
  computer._browser = async args => {
    calls.push(["browser", ...args]);
    return { data: { url: "https://example.com" }, elapsedMs: 2 };
  };
  computer._desktop = async args => {
    calls.push(["desktop", ...args]);
    return { data: [{ id: "w-calc", app_name: "CalculatorApp.exe", title: "Calculator" }], elapsedMs: 2 };
  };

  await computer.act({ action: "open_url", url: "https://example.com" });
  const apps = await computer.observe({ view: "apps", delta: false });
  const windows = await computer.observe({ view: "windows", delta: false });

  assert.equal(apps.surface, "desktop");
  assert.equal(windows.surface, "desktop");
  assert.deepEqual(calls.slice(1).map(args => args[1]), ["list-apps", "list-windows"]);
});

test("Windows-MCP is the desktop fallback for observation and app launch", async () => {
  const computer = new Computer({ desktopBin: "unused", browserBin: "unused" }) as Computer & {
    _desktop(args: string[]): Promise<{ data: unknown; elapsedMs: number }>;
    windowsMcp: Record<string, unknown>;
  };
  computer._desktop = async () => {
    throw Object.assign(new Error("agent-desktop unavailable"), { code: "BACKEND_ERROR" });
  };
  computer.windowsMcp = {
    async snapshot() {
      return {
        text: "Opened Windows:\nCalculator   Normal  400  700  123",
        elements: [{ ref: "@wmcp:0", x: 320, y: 410, role: "button", name: "七" }]
      };
    },
    async launch() {
      return "{\"pid\":123}";
    },
    async element(ref: string) {
      return ref === "@wmcp:0" ? { x: 320, y: 410, role: "button", name: "七" } : null;
    },
    async click() {
      return "Single left clicked at (320,410).";
    }
  } as any;

  const observed = await computer.observe({ view: "windows", delta: false });
  const opened = await computer.act({ action: "open_app", app: "Calculator" });
  const clicked = await computer.act({ action: "click", target: "@wmcp:0" });

  assert.equal(observed.surface, "desktop");
  assert.equal((observed.receipt as Record<string, any>).route.engine, "windows-mcp");
  assert.equal((observed.refs as Record<string, unknown>[])[0].ref, "@wmcp:0");
  assert.equal((opened.receipt as Record<string, any>).route.engine, "windows-mcp");
  assert.equal((clicked.receipt as Record<string, any>).route.strategy, "windows-mcp-click");
});

test("Focused text and key sequences use Windows-MCP input", async () => {
  const computer = new Computer({ desktopBin: "unused", browserBin: "unused" }) as Computer & {
    windowsMcp: Record<string, unknown>;
  };
  let focusedText = "";
  let sequence: string[] = [];
  computer.windowsMcp = {
    async typeAtFocus(text: string) {
      focusedText = text;
      return "pasted";
    },
    async pressSequence(keys: string[]) {
      sequence = keys;
      return "pressed";
    }
  } as any;

  const typed = await computer.act({ action: "type", text: "NexcoreWork 电脑控制测试" });
  const pressed = await computer.act({ action: "press", keys: ["6", "4", "2", "*", "5", "3", "2", "="] });

  assert.equal(focusedText, "NexcoreWork 电脑控制测试");
  assert.deepEqual(sequence, ["6", "4", "2", "*", "5", "3", "2", "="]);
  assert.equal((typed.receipt as Record<string, any>).route.strategy, "windows-mcp-focused-type");
  assert.equal((pressed.receipt as Record<string, any>).route.strategy, "windows-mcp-key-sequence");
});

test("Modifier sequences are delivered as one chord while calculator keys stay sequential", async () => {
  const bridge = new WindowsMcpBridge({ enabled: true });
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  bridge.call = async (name: string, args: Record<string, unknown>) => {
    calls.push({ name, args });
    return "ok";
  };

  await bridge.pressSequence(["CTRL", "V"]);
  assert.deepEqual(calls, [{ name: "Shortcut", args: { shortcut: "ctrl+v" } }]);

  calls.length = 0;
  await bridge.pressSequence(["6", "4", "2"]);
  assert.deepEqual(calls.map(call => call.args.shortcut), ["6", "4", "2"]);
});

test("Window visual frames map normalized points to the captured window, not the whole display", () => {
  const point = resolveVisualPoint({
    frameId: "window-frame",
    width: 800,
    height: 600,
    grid: { columns: 8, rows: 6 },
    display: { bounds: { x: 0, y: 0, width: 2560, height: 1440 } },
    capture: { kind: "window", windowId: "w-1", bounds: { x: 600, y: 200, width: 1000, height: 800 } }
  }, { normalized: { x: 0.5, y: 0.25 } });

  assert.deepEqual(point.screenPoint, { x: 1100, y: 400 });
});

test("Visual paste clicks once, sets clipboard, and sends one chord", async () => {
  const computer = new Computer({ desktopBin: "unused", browserBin: "unused", allowCoordinates: true, allowHeaded: true }) as Computer & {
    _resolveVisualTarget(target: Record<string, unknown>, input: Record<string, unknown>): Promise<Record<string, any>>;
    _visualPointerAction(input: Record<string, unknown>, action: string, visual: Record<string, any>): Promise<Record<string, any>>;
    windowsMcp: Record<string, unknown>;
  };
  let pasted = "";
  computer._resolveVisualTarget = async () => ({
    frame: { frameId: "frame-1", capture: { kind: "window", windowId: "w-1", bounds: { x: 0, y: 0, width: 800, height: 600 } } },
    strategy: "visual-candidate:v1",
    screenPoint: { x: 120, y: 80 },
    imagePoint: { x: 120, y: 80 },
    normalized: { x: 0.15, y: 0.13 }
  });
  computer._visualPointerAction = async (_input, action) => ({
    surface: "desktop",
    action,
    delivery: "delivered_unverified",
    data: { clicked: true },
    receipt: { route: { engine: "pyautogui" }, effect: {}, evidence: {} }
  });
  (computer as any)._verifyVisualChange = async () => ({ ok: true, property: "visual_changed", actual: true });
  computer.windowsMcp = {
    async typeAtFocus(text: string) {
      pasted = text;
      return "ctrl+v";
    }
  } as any;

  const result = await computer.act({
    action: "paste",
    target: { frameId: "frame-1", candidateId: "v1" },
    text: "完整的长任务提示词"
  });

  assert.equal(pasted, "完整的长任务提示词");
  assert.equal(result.delivery, "delivered_verified");
  assert.match(String((result.receipt as Record<string, any>).route.strategy), /visual-paste/);
});

test("Coordinate scroll turns screenshot pixels into wheel notches at a frame point", async () => {
  const computer = new Computer({ desktopBin: "unused", browserBin: "unused", allowCoordinates: true, allowHeaded: true }) as Computer & {
    _resolveVisualTarget(target: Record<string, unknown>, input: Record<string, unknown>): Promise<Record<string, any>>;
    _pyautogui(payload: Record<string, unknown>): Promise<Record<string, any>>;
  };
  computer._resolveVisualTarget = async () => ({
    frame: { frameId: "frame-1", capture: { kind: "display", bounds: { x: 0, y: 0, width: 2560, height: 1440 } } },
    strategy: "visual-normalized",
    screenPoint: { x: 1280, y: 720 },
    imagePoint: { x: 640, y: 400 },
    normalized: { x: 0.5, y: 0.5 }
  });
  const scrolls: Record<string, unknown>[] = [];
  computer._pyautogui = async payload => {
    scrolls.push(payload);
    return { x: payload.x, y: payload.y };
  };
  const at = { frameId: "frame-1", normalized: { x: 0.5, y: 0.5 } };

  const result = await computer.act({ action: "coordinate_scroll", surface: "desktop", target: at, dx: 0, dy: 360 });

  assert.deepEqual(scrolls, [{ action: "scroll", x: 1280, y: 720, vertical: -3, horizontal: 0, timeoutMs: (computer as any).config.timeoutMs }], "360 像素是三格，向下为负");
  assert.equal(result.action, "coordinate_scroll");
  assert.equal(result.delivery, "delivered_unverified");
  assert.equal(String((result.receipt as Record<string, any>).route.engine), "pyautogui");
  await computer.act({ action: "coordinate_scroll", surface: "desktop", target: at, dx: -50, dy: 0 });
  assert.deepEqual([scrolls[1].vertical, scrolls[1].horizontal], [0, -1], "不足一格的滚动至少滚一格");
  await assert.rejects(computer.act({ action: "coordinate_scroll", surface: "desktop", target: at, dx: 0, dy: 0 }), /dx or a dy other than 0/);
  await assert.rejects(computer.act({ action: "coordinate_scroll", surface: "desktop", target: { x: 10, y: 10 }, dx: "a", dy: 0 }), /finite dx and dy/);
  const locked = new Computer({ desktopBin: "unused", browserBin: "unused" });
  await assert.rejects(locked.act({ action: "coordinate_scroll", surface: "desktop", target: { x: 10, y: 10 }, dx: 0, dy: 120 }), /Coordinate control is disabled/);
});

test("Catalog AUMID launches bypass desktop-name guessing", async () => {
  const computer = new Computer({ desktopBin: "unused", browserBin: "unused" }) as Computer & {
    _launchSoftware(input: Record<string, unknown>): Promise<Record<string, any>>;
  };
  let received: Record<string, unknown> = {};
  computer._launchSoftware = async input => {
    received = input;
    return {
      data: {
        success: true,
        text: "Opened shell:AppsFolder\\Chrome.Example",
        disposition: { delivery: "delivered_unverified", retry: "unsafe" }
      },
      elapsedMs: 0,
      engine: "windows-shell",
      strategy: "apps-folder"
    };
  };

  const opened = await computer.act({
    action: "open_app",
    app: "Google Chrome",
    appId: "Chrome.Example"
  });

  assert.equal(received.appId, "Chrome.Example");
  assert.equal((opened.receipt as Record<string, any>).route.engine, "windows-shell");
  assert.equal((opened.receipt as Record<string, any>).route.strategy, "apps-folder");
});
