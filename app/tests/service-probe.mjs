/**
 * 本地服务启动器健康判断的探针，由 tests/service.test.ts 作为**子进程**拉起。
 *
 * 为什么不直接写在测试文件里：`npm test` 带 `--test-force-exit`，而「起 HTTP 服务 + 多次 fetch」
 * 这类组合在进程被强杀的瞬间会让 Windows 上的 libuv 撞上句柄断言
 * （`Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)`；同一段代码不带 force-exit 完全正常）。
 * 放进普通子进程里跑，它正常退出，父测试只读它打印出来的结论。
 *
 * 输出一行 JSON，字段含义：
 *   staleListening   端口上确有东西在听（所以「只看端口通不通」会被骗）
 *   staleUsable      那个残留服务能不能用（应为 false）
 *   healthyUsable    健康的同类服务能不能用（应为 true）
 *   picked           启动器最终选的端口
 *   pickedIsStale    它是不是又选回了那个坏端口（应为 false）
 */
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";

/** 问系统要一个空闲端口：绑定 0 拿到号，再放掉。 */
async function freePort() {
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise(resolve => probe.close(() => resolve()));
  return port;
}

/** 假的「同类服务」：degraded 时只答 /api/status、首页 404，模拟程序目录已被删掉的残留服务。 */
const token = "a".repeat(64);

let seenAuthorization = "";
async function fakeService(port, degraded, knowsToken = true) {
  const server = createServer((request, response) => {
    const url = new URL(request.url || "/", `http://127.0.0.1:${port}`);
    if (url.pathname === "/api/announce") {
      const nonce = String(url.searchParams.get("nonce") || "");
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ ok: true, data: { version: "2.0.0", nonce, proof: knowsToken ? createHmac("sha256", token).update(`nexcore-announce:${nonce}`).digest("hex") : "0".repeat(64) } }));
      return;
    }
    if (request.headers.authorization) seenAuthorization = String(request.headers.authorization);
    if (request.url === "/api/status") {
      if (request.headers.authorization !== `Bearer ${token}`) {
        response.writeHead(401, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ ok: false, data: null, error: { code: "AUTH_REQUIRED", message: "unauthorized" } }));
        return;
      }
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ ok: true, data: { version: "2.0.0" }, error: null }));
      return;
    }
    if (!degraded && request.url === "/") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end("<!doctype html><title>ok</title>");
      return;
    }
    response.writeHead(404, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ ok: false, data: null, error: { code: "NOT_FOUND", message: "页面尚未构建或文件不存在" } }));
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return server;
}

const stalePort = await freePort();
const healthyPort = await freePort();
const impostorPort = await freePort();
const stale = await fakeService(stalePort, true);
const healthy = await fakeService(healthyPort, false);
const impostor = await fakeService(impostorPort, false, false);

// PORT 是模块加载时读的环境变量，必须在 import 之前设好。
process.env.NEXCORE_PORT = String(stalePort);
const service = await import("../scripts/local-service.cjs");

const staleUsable = await service.servingUI(stalePort, token);
const healthyUsable = await service.servingUI(healthyPort, token);
seenAuthorization = "";
const impostorRejected = !(await service.servingUI(impostorPort, token));
const result = {
  staleListening: await service.listening(stalePort),
  staleUsable,
  healthyUsable,
  impostorRejected,
  impostorSawAuthorization: Boolean(seenAuthorization),
  picked: 0,
  pickedIsStale: false
};
result.picked = await service.pickPort(token);
result.pickedIsStale = result.picked === stalePort;

console.log("RESULT " + JSON.stringify(result));

stale.closeAllConnections();
healthy.closeAllConnections();
impostor.closeAllConnections();
await Promise.all([
  new Promise(resolve => stale.close(() => resolve())),
  new Promise(resolve => healthy.close(() => resolve())),
  new Promise(resolve => impostor.close(() => resolve()))
]);
