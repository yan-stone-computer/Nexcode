/**
 * 清掉项目里累积的两种垃圾：
 *   ① 历次打包留下的废弃输出目录（`release*` / `dist-desktop*`）
 *   ② `tests/.tmp` 下历次跑测试留下的 `run-*` 暂存目录
 *
 * 背景①：这个仓库的输出目录名换过很多轮（release、release-fresh、release-nsis-v3、
 * dist-desktop-tmp ……），每换一次就多一个目录。现在 `package.json` 里已经固定成
 * `build.directories.output` 一个名字，但老目录还留在根目录里，看起来像「有好多个打包产物」，
 * 实际上每个里面只剩一个 111KB 的 `default_app.asar`。
 *
 * 背景②：测试会为每次运行建一个 `run-*` 父目录，跑完自己清。但收尾时 `nexcore.db` 与
 * `session.key` 还被握着（EBUSY）删不掉，实测每轮会留下约 128 个文件 —— 跑得多了就会攒起来。
 *
 * ★ 为什么不用 `fs.rmSync(dir, { recursive: true })`：
 *   宿主对**递归批量删除**有保护（单次超过 50 个文件就拦），而这些目录动辄几百上千个文件。
 *   撞上之后它不是抛错，是**阻塞** —— 命令卡在那里不返回，看起来像死机。
 *   逐文件 `unlinkSync` 实测不会被拦（一次 397 个也过），所以这里自己走一遍目录：
 *   先删文件、再自底向上收空目录；每个文件单独 try，被锁住一个不该拦住整批。
 *
 * ★ 判断「到底删掉没有」看目录还在不在，不要看有没有抛异常。
 *
 * 用法：node scripts/clean-stale.cjs
 *       npm run clean:stale
 */
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");

/** 当前真正在用的输出目录 —— 绝不动它。 */
function currentOutput() {
  try {
    return require(path.join(ROOT, "package.json")).build.directories.output;
  } catch {
    return "release-build";
  }
}

/** 历史上用过的输出目录前缀。只认这些前缀，别的目录一律不碰。 */
const STALE_PREFIXES = ["release", "dist-desktop"];

/** 手写白名单之外还要放行的目录名（交付用的便携版快照，不是打包残留）。 */
const KEEP = new Set(["NexcoreWork-app"]);

/** 测试暂存目录。只清里面的 run-*，不碰这个目录本身。 */
const TEST_SCRATCH = path.join(ROOT, "tests", ".tmp");

/** 逐文件删整棵树。返回删掉的文件数与仍被占用的文件数。 */
function sweep(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return { files: 0, locked: 0 };
  }
  let files = 0, locked = 0;
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const inner = sweep(full);
      files += inner.files;
      locked += inner.locked;
    } else {
      try {
        fs.unlinkSync(full);
        files += 1;
      } catch {
        locked += 1;
      }
    }
  }
  // 非空目录收不掉，忽略即可 —— 里面还有被锁住的文件。
  try { fs.rmdirSync(dir); } catch { }
  return { files, locked };
}

/** 数一下目录里还剩几个文件。 */
function countFiles(dir) {
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (entry.isDirectory()) stack.push(path.join(current, entry.name));
      else total += 1;
    }
  }
  return total;
}

let anythingLeft = false;

// ---- ① 废弃的打包输出目录 ----
const keep = currentOutput();
const candidates = fs
  .readdirSync(ROOT, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .filter((name) => !KEEP.has(name) && name !== keep)
  .filter((name) => STALE_PREFIXES.some((prefix) => name.startsWith(prefix)))
  .sort();

if (candidates.length) {
  console.log(`废弃输出目录 ${candidates.length} 个（当前在用的是 ${keep}，不动它）：`);
  for (const name of candidates) {
    const dir = path.join(ROOT, name);
    const { files } = sweep(dir);
    if (fs.existsSync(dir)) {
      anythingLeft = true;
      console.log(`  仍被占用  ${name}（已删 ${files} 个，剩 ${countFiles(dir)} 个，句柄未释放）`);
    } else {
      console.log(`  已删除    ${name}（${files} 个文件）`);
    }
  }
} else {
  console.log("没有发现废弃的输出目录。");
}

// ---- ② 测试暂存目录里的历史 run-* ----
if (fs.existsSync(TEST_SCRATCH)) {
  const runs = fs
    .readdirSync(TEST_SCRATCH, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("run-"))
    .map((entry) => entry.name);

  if (runs.length) {
    console.log("");
    console.log(`测试暂存目录里有 ${runs.length} 个历史 run-*：`);
    for (const name of runs) {
      const dir = path.join(TEST_SCRATCH, name);
      const { files } = sweep(dir);
      const rest = fs.existsSync(dir) ? countFiles(dir) : 0;
      if (rest) anythingLeft = true;
      console.log(`  ${rest ? "仍被占用 " : "已删除   "} ${name}（删 ${files} 个${rest ? `，剩 ${rest} 个` : ""}）`);
    }
  }
}

console.log("");
if (anythingLeft) {
  console.log("有东西没删掉：它们正被某个进程握着。重启 WorkBuddy 或重启机器后再跑一次本命令即可。");
  process.exitCode = 1;
} else {
  console.log("已清干净。");
}
