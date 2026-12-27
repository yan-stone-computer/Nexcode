import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

/**
 * 本地服务启动器的健康判断（scripts/local-service.cjs）。
 *
 * 这条规则是踩出来的：端口上「有东西在听」不等于「能用」。一个程序目录已被删除或移走的
 * 残留服务照样占着 4320，但连首页都打不开；以前入口只判断端口通不通，于是每个入口
 * 都被送去复用那个坏服务，用户看到的是「页面尚未构建或文件不存在」。
 *
 * 真正的检查放在 tests/service-probe.mjs 里、以子进程方式跑，原因有两条：
 *   1. PORT 是模块加载时读的环境变量，探针要在 import 之前把它设成「被占用的那个端口」；
 *   2. `npm test` 带 `--test-force-exit`，而「起 HTTP 服务 + 多次 fetch」这类组合在进程被强杀的
 *      瞬间会让 Windows 上的 libuv 撞句柄断言（Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)）——
 *      同一段代码放在普通进程里跑完全正常。子进程正常退出，父测试只读结论。
 */

type ProbeResult = {
  staleListening: boolean;
  staleUsable: boolean;
  healthyUsable: boolean;
  impostorRejected: boolean;
  impostorSawAuthorization: boolean;
  picked: number;
  pickedIsStale: boolean;
};

test("启动器只复用「真的能打开界面」的服务，端口被残留服务占着就往后让", async () => {
  const probe = fileURLToPath(new URL("./service-probe.mjs", import.meta.url));
  const child = spawn(process.execPath, ["--experimental-strip-types", probe], { stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.on("data", chunk => { stdout += chunk; });
  child.stderr.on("data", chunk => { stderr += chunk; });
  const code = await new Promise<number | null>(resolve => child.once("close", resolve));

  assert.equal(code, 0, `探针进程应当正常退出，实际退出码 ${code}：${stderr.slice(0, 400)}`);
  const line = stdout.split("\n").find(item => item.startsWith("RESULT "));
  assert.ok(line, `探针没有输出结论：${stdout.slice(0, 400)}`);
  const result = JSON.parse(line.slice("RESULT ".length)) as ProbeResult;

  assert.equal(result.staleListening, true, "残留服务确实占着端口——只看端口通不通就会被骗");
  assert.equal(result.staleUsable, false, "首页打不开的服务不能算可用");
  assert.equal(result.healthyUsable, true, "接口与首页都正常的服务才算可用");
  assert.equal(result.impostorRejected, true, "不能向无法证明持有会话令牌的端口复用服务");
  assert.equal(result.impostorSawAuthorization, false, "服务身份校验通过前绝不能发送 Bearer 令牌");
  /**
   * pickPort 只保证一件事：**不返回那个坏端口**。不写死成「首选端口 + 1」——
   * 端口是系统随机分配的，健康服务可能正好在首选端口的下一号，那时正确答案是复用它（实测踩过这个误判）。
   */
  assert.equal(result.pickedIsStale, false, "绝不能返回那个打不开界面的残留服务");
  assert.ok(result.picked > 0);
});
