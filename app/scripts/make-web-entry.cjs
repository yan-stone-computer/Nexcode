/**
 * 给已经打好包的应用目录补一个「浏览器模式」的入口 exe。
 *
 * 桌面壳的 main.cjs 认文件名：exe 名字里带 web 就走浏览器模式（起服务、交给系统默认
 * 浏览器、自己退出），否则开窗口。所以在应用目录里多放一个「NexCode Web.exe」，
 * 用户就有「两个图标、两种模式」。
 *
 * 用**硬链接**而不是复制：exe 本体 246MB，复制一份等于白白多占 246MB。
 * 硬链接在同一个卷上不占额外空间，两个名字指向同一份数据，双击哪个都能跑
 * （Electron 是按 exe 所在目录找 resources 的，不看文件名，所以同目录的硬链接完全等效）。
 *
 * ★ 为什么不在 electron-builder 的 afterPack 钩子里做：
 * afterPack 跑在 **rcedit 图标编辑之前**，而 rcedit 是「读出来、改完、重写一个新文件」——
 * 这一步会把硬链接打断成两个各自独立的文件，体积照样翻倍（实测 370MB → 605MB，
 * 而且两个 exe 的字节数还会不一样，正好差 rcedit 改写的那几十 KB）。
 * 所以这个动作必须放在**打包全部结束之后**，由 npm script 串在 electron-builder 后面执行。
 *
 * NSIS 安装版不走这里——NSIS 会把硬链接当两个独立文件压进安装包，同样翻倍。
 * 那一份由安装脚本在装完之后创建（build/installer.nsh 的 customInstall）。
 *
 * 用法：node scripts/make-web-entry.cjs [应用目录]
 */
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const WEB_ENTRY = "NexCode Web.exe";

/** 默认从 package.json 的 build.directories.output 推出应用目录，省得两边各写一份。 */
function defaultAppDir() {
  let output = "release-build";
  try {
    output = require(path.join(ROOT, "package.json")).build.directories.output;
  } catch { }
  return path.join(ROOT, output, "win-unpacked");
}

const appDir = process.argv[2] ? path.resolve(process.argv[2]) : defaultAppDir();
const exe = path.join(appDir, "NexCode.exe");
const webExe = path.join(appDir, WEB_ENTRY);

if (!fs.existsSync(exe)) {
  console.error(`找不到 ${exe}`);
  process.exit(1);
}

// 重复打包时可能已经存在。若它本身就是指向 exe 的硬链接，删掉再建即可；
// 若上次是被 rcedit 打断过的独立副本，也一并清掉重来。
try { fs.unlinkSync(webExe); } catch { }

try {
  fs.linkSync(exe, webExe);
  const a = fs.statSync(exe);
  const b = fs.statSync(webExe);
  // 硬链接的两个名字必须指向同一个文件——字节数一致是最便宜的验证。
  if (a.size !== b.size) throw new Error(`硬链接后大小不一致：${a.size} vs ${b.size}`);
  console.log(`已创建浏览器模式入口 ${WEB_ENTRY}（硬链接，不额外占空间）`);
} catch (error) {
  // 跨卷之类的意外：退回复制，功能优先于体积。
  fs.copyFileSync(exe, webExe);
  console.log(`已创建浏览器模式入口 ${WEB_ENTRY}（复制，硬链接不可用：${error.code || error.message}）`);
}
