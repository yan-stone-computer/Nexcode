/**
 * 桌面壳暴露给界面的唯一一个能力：用系统默认程序打开工作区里的文件。
 *
 * 为什么走 IPC 而不是让服务端去 spawn：服务端的安全故事是「默认不执行任何外部命令」，
 * 为了一次「点开文件」破坏它不值得。打开文件是窗口的事，Electron 的 shell 就是干这个的。
 *
 * 只暴露三个窄接口（打开、定位、系统通知），不暴露 ipcRenderer 本身——界面拿不到别的通道。
 * 浏览器模式没有这个桥，界面会据此隐藏「用默认程序打开」，只留「复制路径」。
 */
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("nexcoreShell", {
  openPath: (absolute, workspace, allowExternal = false) => ipcRenderer.invoke("shell:open-path", { absolute: String(absolute || ""), workspace: String(workspace || ""), allowExternal: allowExternal === true }),
  showItem: (absolute, workspace, allowExternal = false) => ipcRenderer.invoke("shell:show-item", { absolute: String(absolute || ""), workspace: String(workspace || ""), allowExternal: allowExternal === true }),
  notify: (title, body) => ipcRenderer.invoke("shell:notify", { title: String(title || ""), body: String(body || "") }),
  pickFolder: () => ipcRenderer.invoke("shell:pick-folder"),
  openWindow: (projectId, sessionId = "") => ipcRenderer.invoke("shell:open-window", { projectId: String(projectId || ""), sessionId: String(sessionId || "") }),
  closeProjectWindows: projectId => ipcRenderer.invoke("shell:close-project-windows", { projectId: String(projectId || "") })
});
