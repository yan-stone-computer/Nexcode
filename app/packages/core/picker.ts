import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeText } from "./encoding.ts";

/**
 * 拉起**系统自带**的文件夹选择框。
 *
 * 为什么由服务端弹，而不是浏览器或 Electron 壳：
 * 这个应用有两种入口——桌面壳（有自己窗口）与浏览器入口（页面在用户自己的浏览器里）。
 * 浏览器拿不到真实路径（`showDirectoryPicker` 只给句柄、`webkitdirectory` 只给文件），
 * 而服务端跑在**用户自己的会话**里，两种入口用的是同一个进程，所以在这里弹一次，两边都能用。
 * 只给壳做 IPC 只能解决一半。
 *
 * 安全性：命令是**完全固定**的，不含任何用户输入，没有拼接注入的余地；
 * PowerShell 脚本写进临时文件而不是拼进命令行，也是为了绕开引号与中文编码的坑。
 * 用户点取消就返回空字符串，不报错。
 *
 * 平台：Windows 用 PowerShell + WinForms（必须 -STA，否则对话框起不来）；
 * macOS 用 osascript；Linux 先试 zenity 再试 kdialog。都没有时返回一句能读懂的原因，
 * 由界面回退到内置的目录浏览。
 */
export type PickResult = { path: string; canceled: boolean; reason: string };

const WINDOWS_SCRIPT = `
Add-Type -AssemblyName System.Windows.Forms
$utf8 = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = $utf8
$OutputEncoding = $utf8
$dialog = New-Object System.Windows.Forms.FolderBrowserDialog
$dialog.Description = '选择这个对话的工作文件夹'
$dialog.ShowNewFolderButton = $true
if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
  [Console]::Out.Write($dialog.SelectedPath)
}
`.trim();

function run(command: string, args: string[], timeoutMs: number): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise(resolve => {
    const child = spawn(command, args, { windowsHide: true });
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeoutMs);
    child.stdout.on("data", chunk => { stdout.push(Buffer.from(chunk)); });
    child.stderr.on("data", chunk => { stderr.push(Buffer.from(chunk)); });
    child.once("error", error => { clearTimeout(timer); resolve({ code: null, stdout: decodeText(Buffer.concat(stdout)), stderr: String(error.message), timedOut }); });
    child.once("close", code => { clearTimeout(timer); resolve({ code, stdout: decodeText(Buffer.concat(stdout)), stderr: decodeText(Buffer.concat(stderr)), timedOut }); });
  });
}

export async function pickFolder(timeoutMs = 600_000): Promise<PickResult> {
  if (process.platform === "win32") {
    // 脚本落成带 BOM 的 UTF-8 临时文件：中文描述走命令行会被 PowerShell 按本地代码页读成乱码。
    let dir = "";
    try {
      dir = mkdtempSync(join(tmpdir(), "nexcore-pick-"));
      const file = join(dir, "pick.ps1");
      writeFileSync(file, "\ufeff" + WINDOWS_SCRIPT, "utf8");
      const result = await run("powershell.exe", ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", file], timeoutMs);
      if (result.timedOut) return { path: "", canceled: true, reason: "等待选择超时，已关闭对话框" };
      if (result.code !== 0) return { path: "", canceled: true, reason: `系统对话框打不开：${(result.stderr || "").replace(/\s+/g, " ").slice(0, 200) || "未知原因"}` };
      const path = result.stdout.trim();
      return path ? { path, canceled: false, reason: "" } : { path: "", canceled: true, reason: "" };
    } catch (error) {
      return { path: "", canceled: true, reason: `系统对话框打不开：${error instanceof Error ? error.message : "未知原因"}` };
    } finally {
      // 临时脚本用完即删；删不掉也不影响功能（它在系统临时目录里）。
      if (dir) { try { rmSync(dir, { recursive: true, force: true }); } catch { } }
    }
  }
  if (process.platform === "darwin") {
    const result = await run("osascript", ["-e", 'POSIX path of (choose folder with prompt "选择这个对话的工作文件夹")'], timeoutMs);
    if (result.timedOut) return { path: "", canceled: true, reason: "等待选择超时" };
    // 用户取消时 osascript 以非 0 退出并报「User canceled」，那不是错误。
    if (result.code !== 0) return { path: "", canceled: true, reason: /User canceled/i.test(result.stderr) ? "" : `系统对话框打不开：${result.stderr.trim().slice(0, 200)}` };
    return { path: result.stdout.trim().replace(/\/$/, ""), canceled: !result.stdout.trim(), reason: "" };
  }
  for (const [command, args] of [["zenity", ["--file-selection", "--directory", "--title=选择这个对话的工作文件夹"]], ["kdialog", ["--getexistingdirectory", "."]]] as const) {
    const result = await run(command, [...args], timeoutMs);
    if (result.code === null && /ENOENT/.test(result.stderr)) continue;
    if (result.timedOut) return { path: "", canceled: true, reason: "等待选择超时" };
    if (result.code !== 0) return { path: "", canceled: true, reason: "" };
    return { path: result.stdout.trim(), canceled: !result.stdout.trim(), reason: "" };
  }
  return { path: "", canceled: true, reason: "这台系统上没有可用的文件夹选择框（未找到 zenity 或 kdialog），请用下面的目录浏览手工指定" };
}
