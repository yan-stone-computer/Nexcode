self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));

self.addEventListener("push", event => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = { title: "NexCode", body: event.data ? event.data.text() : "任务状态已更新" };
  }
  const data = payload.data || {};
  event.waitUntil(self.registration.showNotification(payload.title || "NexCode", {
    body: payload.body || "任务状态已更新",
    icon: "/logo.svg",
    badge: "/logo.svg",
    tag: `nexcore-${data.kind || "event"}-${data.runId || ""}`,
    renotify: true,
    requireInteraction: data.kind === "approval",
    data: { url: data.sessionId ? `/?session=${encodeURIComponent(data.sessionId)}` : "/" }
  }));
});

self.addEventListener("notificationclick", event => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || "/", self.location.origin).href;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const existing = windows.find(client => client.url.startsWith(self.location.origin));
    if (existing) {
      await existing.focus();
      if ("navigate" in existing) await existing.navigate(target);
      return;
    }
    await self.clients.openWindow(target);
  })());
});
