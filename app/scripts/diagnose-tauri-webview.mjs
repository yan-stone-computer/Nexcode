import { setTimeout as sleep } from "node:timers/promises";

const port = Number(process.argv[2] || 9222);
const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const target = targets.find(item => item.type === "page");
if (!target) throw new Error("No WebView page target found");

const socket = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  socket.addEventListener("open", resolve, { once: true });
  socket.addEventListener("error", reject, { once: true });
});

let nextId = 0;
const pending = new Map();
const events = [];
const waiters = new Map();
socket.addEventListener("message", event => {
  const message = JSON.parse(event.data);
  if (message.id && pending.has(message.id)) {
    pending.get(message.id)(message);
    pending.delete(message.id);
    return;
  }
  if (message.method) {
    events.push(message);
    const resolve = waiters.get(message.method);
    if (resolve) {
      waiters.delete(message.method);
      resolve(message.params);
    }
  }
});

function call(method, params = {}) {
  return new Promise(resolve => {
    const id = ++nextId;
    pending.set(id, resolve);
    socket.send(JSON.stringify({ id, method, params }));
  });
}

function once(method, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      waiters.delete(method);
      reject(new Error(`Timed out waiting for ${method}`));
    }, timeoutMs);
    waiters.set(method, value => {
      clearTimeout(timer);
      resolve(value);
    });
  });
}

await Promise.all([
  call("Runtime.enable"),
  call("Log.enable"),
  call("Page.enable"),
  call("Network.enable")
]);
const loaded = once("Page.loadEventFired").catch(() => null);
await call("Page.reload", { ignoreCache: true });
await loaded;
await sleep(4_000);

const evaluated = await call("Runtime.evaluate", {
  expression: `({
    ready: document.readyState,
    title: document.title,
    url: location.href,
    text: document.body?.innerText?.slice(0, 3000) || "",
    rootHtml: document.querySelector("#root")?.innerHTML?.slice(0, 3000) || "",
    rootChildren: document.querySelector("#root")?.children.length || 0
  })`,
  returnByValue: true
});

const observations = events.flatMap(event => {
  if (event.method === "Runtime.exceptionThrown") {
    return [{ type: "exception", text: event.params.exceptionDetails?.text, details: event.params.exceptionDetails?.exception?.description }];
  }
  if (event.method === "Log.entryAdded") {
    return [{ type: `log:${event.params.entry.level}`, text: event.params.entry.text, source: event.params.entry.source }];
  }
  if (event.method === "Runtime.consoleAPICalled") {
    return [{ type: `console:${event.params.type}`, text: event.params.args?.map(item => item.value ?? item.description).join(" ") }];
  }
  if (event.method === "Network.loadingFailed") {
    return [{ type: "network-failed", url: event.params.requestId, text: event.params.errorText }];
  }
  if (event.method === "Network.responseReceived" && event.params.response.status >= 400) {
    return [{ type: "http-error", status: event.params.response.status, url: event.params.response.url }];
  }
  return [];
});

const safeUrl = value => String(value || "").replace(/#.*$/, "#<redacted>");
console.log(JSON.stringify({
  target: { id: target.id, url: safeUrl(target.url) },
  page: {
    ...evaluated.result?.result?.value,
    url: safeUrl(evaluated.result?.result?.value?.url)
  },
  observations
}, null, 2));
socket.close();
