import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { blockedAddress, safeRequest } from "../packages/core/network.ts";

test("出站网络地址分类覆盖回环、内网、链路本地与嵌套 IPv4", () => {
  for (const address of [
    "0.0.0.0", "10.1.2.3", "100.64.0.1", "127.0.0.1", "169.254.169.254",
    "172.16.0.1", "172.31.255.254", "192.168.1.1", "224.0.0.1",
    "::", "::1", "::127.0.0.1", "::ffff:127.0.0.1", "::ffff:7f00:1",
    "fc00::1", "fdff::1", "fe80::1", "ff02::1", "100::1",
    "2001:db8::1", "2001::1", "64:ff9b::a9fe:a9fe", "2002:7f00:1::"
  ]) assert.equal(blockedAddress(address), true, `${address} 必须拒绝`);
  for (const address of [
    "8.8.8.8", "1.1.1.1", "2606:4700:4700::1111", "2001:4860:4860::8888",
    "::ffff:8.8.8.8", "64:ff9b::808:808", "2002:808:808::"
  ]) assert.equal(blockedAddress(address), false, `${address} 是公网地址`);
});

test("安全 HTTP 默认拒绝本机，显式放行时也按字节上限中止", async () => {
  const server = createServer((request, response) => {
    if (request.url === "/large") {
      response.writeHead(200, { "Content-Type": "text/plain" });
      response.end("x".repeat(4096));
      return;
    }
    response.writeHead(200, { "Content-Type": "text/plain" });
    response.end("ok");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  try {
    await assert.rejects(
      safeRequest(`${base}/`),
      (error: unknown) => (error as { code?: string }).code === "PRIVATE_ADDRESS_DENIED"
    );
    assert.equal((await safeRequest(`${base}/`, { allowPrivate: true })).body.toString(), "ok");
    await assert.rejects(
      safeRequest(`${base}/large`, { allowPrivate: true, maxBytes: 1024 }),
      (error: unknown) => (error as { code?: string }).code === "REMOTE_TOO_LARGE"
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
