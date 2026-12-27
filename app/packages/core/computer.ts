import { mkdirSync } from "node:fs";
import { join, relative, isAbsolute } from "node:path";
import { createComputer, type Computer } from "../ctrlcomputer/src/index.js";
import { runPlan, type PlanContext } from "./computer-plan.ts";

let controller: Computer | null = null;
let controllerPromise: Promise<Computer> | null = null;
let controllerKey = "";

async function instance(dataDir: string) {
  const key = dataDir;
  if (controllerKey !== key) {
    controllerKey = key;
    controller = null;
    controllerPromise = null;
  }
  if (controller) return controller;
  controllerPromise ||= createComputer({
    session: "nexcorework",
    programDir: join(dataDir, "computer-programs"),
    allowHeaded: true,
    allowCoordinates: true,
    allowedApps: null,
    allowedDomains: null
  }).then(created => (controller = created));
  return controllerPromise;
}

export async function computerStatus(dataDir: string) {
  return (await instance(dataDir)).doctor();
}

/**
 * @param context 只有 `mode: "plan"` 用：规划循环需要的模型、审批和事件出口。
 *   `signal` 一旦中止，规划在下一行之前停下，不再执行任何操作。
 */
export async function executeComputer(dataDir: string, args: Record<string, unknown>, workspace = "", context: { signal?: AbortSignal; plan?: PlanContext } = {}) {
  const mode = String(args.mode || "");
  const decoded = typeof args.payload === "string"
    ? JSON.parse(args.payload || "{}") as unknown
    : args.payload;
  const payload = (Array.isArray(decoded) ? { steps: decoded } : decoded && typeof decoded === "object" ? decoded : {}) as Record<string, unknown>;
  const computer = await instance(dataDir);
  if (mode === "status") return computer.doctor();
  if (mode === "plan") {
    if (!context.plan) throw new Error("Computer Ctrl 的 plan 模式只能由运行时发起");
    return runPlan(computer, payload, { ...context.plan, signal: context.signal });
  }
  if (mode === "observe") {
    if (workspace && payload.view === "visual" && typeof payload.path !== "string") {
      const directory = join(workspace, "visuals");
      mkdirSync(directory, { recursive: true });
      payload.path = join(directory, `frame-${Date.now()}.png`);
    }
    const result = await computer.observe(payload);
    if (workspace && (result.view === "visual" || result.view === "visual_zoom") && typeof result.imagePath === "string") {
      const path = relative(workspace, result.imagePath);
      if (path && !path.startsWith("..") && !isAbsolute(path)) result.workspaceImagePath = path;
    }
    return result;
  }
  if (mode === "act") return computer.act(payload);
  if (mode === "run") {
    const rawSteps = payload.steps ?? payload.actions;
    const parsedSteps = typeof rawSteps === "string" ? JSON.parse(rawSteps) as unknown : rawSteps;
    const steps = Array.isArray(parsedSteps) ? parsedSteps as Record<string, unknown>[] : [];
    if (!steps.length) throw new Error("Computer Ctrl 的 run 模式需要 payload.steps");
    return computer.run(steps);
  }
  if (mode === "program_save") return computer.saveProgram(payload);
  if (mode === "program_list") return computer.listPrograms();
  if (mode === "program_run") {
    const name = String(payload.name || "");
    if (!name) throw new Error("Computer Ctrl 的 program_run 模式需要 payload.name");
    const params = payload.params && typeof payload.params === "object" ? payload.params as Record<string, unknown> : {};
    return computer.runProgram(name, params);
  }
  throw new Error("Computer Ctrl mode 只能是 status、observe、act、run、plan、program_save、program_list 或 program_run");
}

export async function closeComputer() {
  if (!controller) return;
  const current = controller;
  controller = null;
  controllerPromise = null;
  controllerKey = "";
  await current.close();
}

/**
 * 只给测试用：把内核单例换成一个假的，让运行时的集成测试不必碰真实桌面。
 * 生产代码不调用它；`dataDir` 要与被测应用的数据目录一致，单例才不会被重建。
 */
export function useComputerForTests(computer: Computer | null, dataDir = "") {
  controller = computer;
  controllerPromise = null;
  controllerKey = computer ? dataDir : "";
}
