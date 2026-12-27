const installButton = document.getElementById("installButton");
const installStatus = document.getElementById("installStatus");
const standalone = window.matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
let installPrompt = null;

function setStatus(message) {
  if (installStatus) installStatus.textContent = message;
}

if (!window.isSecureContext) {
  setStatus("当前不是 HTTPS 安全上下文，不能安装 PWA。请从电脑生成的 HTTPS 安装二维码进入。");
} else if (standalone) {
  setStatus("已经从主屏幕打开 NexCode。请选择扫码配对，或粘贴电脑端复制的完整配对信息。");
} else {
  if (/iPad|iPhone|iPod/i.test(navigator.userAgent)) {
    setStatus("请点 Safari 的分享按钮，再选择“添加到主屏幕”。");
  } else {
    setStatus("安装后从主屏幕打开 NexCode，再扫描电脑上的连接二维码。");
  }
  navigator.serviceWorker?.register("/sw.js").catch(() => {
    setStatus("Service Worker 注册失败，请确认当前页面通过可信 HTTPS 打开。");
  });
}

window.addEventListener("beforeinstallprompt", event => {
  event.preventDefault();
  installPrompt = event;
  if (installButton) installButton.hidden = false;
  setStatus("浏览器已准备好安装。安装后从主屏幕打开 NexCode，扫码或粘贴完整配对信息。");
});

installButton?.addEventListener("click", async () => {
  if (!installPrompt) return;
  installButton.disabled = true;
  await installPrompt.prompt();
  const choice = await installPrompt.userChoice;
  setStatus(choice.outcome === "accepted" ? "安装请求已提交。请从主屏幕打开 NexCode。" : "已取消安装，你仍可从浏览器菜单重新安装。");
  installPrompt = null;
  installButton.hidden = true;
  installButton.disabled = false;
});

window.addEventListener("appinstalled", () => {
  setStatus("安装完成。请从主屏幕打开 NexCode，选择扫码配对或输入配对码。");
  if (installButton) installButton.hidden = true;
});
