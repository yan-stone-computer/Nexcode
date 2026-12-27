import type { Server } from "node:http";

/**
 * 在**安全端口区间**里起测试服务器，而不是把端口交给 `listen(0)` 去碰运气。
 *
 * 为什么需要这个东西：undici（Node 的 fetch）与 Chromium 都会拒绝一批「不安全端口」
 * （WHATWG 的 bad port 列表：3659、6666、10080 之类）。`listen(0)` 偶尔正好落在那里，
 * 于是出现最难查的一种红——同一句断言单独跑必过、整跑随机挂在某一条上，
 * 报的还是 `bad port` 这种和被测代码毫无关系的错。实测踩过两次：
 * 集成测试里的 `fetch failed [cause]: bad port`，浏览器验收里的 `ERR_UNSAFE_PORT`。
 *
 * 挑法很直白：在 50000–59999 里随机取一个（这一段里没有不安全端口），被占用就再取一个。
 */
const SAFE_FROM = 50000;
const SAFE_TO = 59999;

export async function listenSafe(server: Server, host = "127.0.0.1"): Promise<number> {
  for (let attempt = 0; attempt < 40; attempt++) {
    const port = SAFE_FROM + Math.floor(Math.random() * (SAFE_TO - SAFE_FROM + 1));
    const result = await new Promise<{ port?: number; error?: NodeJS.ErrnoException }>(resolve => {
      const onError = (error: NodeJS.ErrnoException) => { server.off("listening", onListening); resolve({ error }); };
      const onListening = () => { server.off("error", onError); resolve({ port }); };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, host);
    });
    // 端口被占用只是运气不好，换一个再来；别的错误直接抛，别把它藏起来。
    if (result.port) return result.port;
    /**
     * 端口被占用、或者被系统保留（Windows 上 `EACCES` 也会出现在随机端口上）都只是运气不好：
     * 换一个再来。两条都实测踩过——只重试 EADDRINUSE 的话，撞上保留端口会让整轮测试直接挂掉。
     */
    if (!["EADDRINUSE", "EACCES", "EPERM"].includes(String(result.error?.code))) throw result.error;
  }
  throw new Error("连续 40 个安全端口都被占用，环境里的端口恐怕不够用了");
}
