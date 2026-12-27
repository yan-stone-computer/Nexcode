// 把 logo PNG 包成一个 Windows .ico。
//
// Vista 之后 ICO 允许直接内嵌 PNG，所以不用解码再重新编码、也不用装任何图形库：
// 6 字节 ICONDIR + 16 字节目录项 + 原始 PNG 字节，三段拼起来就是合法图标。
//
// 本脚本产出的只是「单档尺寸」的简化图标。仓库里提交的 icon.ico 是从品牌资源直接复制的
// 6 档版本（16/32/48/64/128/256），小尺寸下更清晰；本脚本只在你想从 icon.png 重新生成时才用。
// 所以下面有两个保护：源图不合规直接拒绝，已存在多档图标时要 --force 才覆盖。
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const source = join(here, "icon.png");
const target = join(here, "icon.ico");

const png = readFileSync(source);
// PNG 的宽高固定在 IHDR 的第 16 与第 20 字节（大端）。
const width = png.readUInt32BE(16);
const height = png.readUInt32BE(20);

// ICO 目录项的宽高各只有 1 字节，达到 256 时写 0——也就是说**声明不了比 256 更大的尺寸**。
// 源图不是正方形或超过 256 时，生成的 ICO 会「声明 256、实际却是别的尺寸」，
// 系统按 256 去显示就把图拉伸变形了。之前用 308x430 的竖版 logo 正是踩了这个坑。
if (width !== height) throw new Error(`源图 ${width}x${height} 不是正方形，做图标会被拉伸；请先补成正方形`);
if (width > 256) throw new Error(`源图 ${width}x${width} 超过 256，ICO 目录项声明不了这么大（会写成 0 即 256），请先用 256 的图`);

if (existsSync(target) && !process.argv.includes("--force")) {
  const current = readFileSync(target);
  const entries = current.readUInt16LE(4);
  if (entries > 1) {
    throw new Error(`现有 icon.ico 有 ${entries} 档尺寸，本脚本只会生成单档的简化版。\n真要覆盖请加 --force，或者直接替换成品牌资源里的多档图标。`);
  }
}

const dir = Buffer.alloc(6 + 16);
dir.writeUInt16LE(0, 0); // reserved，必须为 0
dir.writeUInt16LE(1, 2); // type：1 = 图标
dir.writeUInt16LE(1, 4); // 只放一张图
// 宽高各占 1 字节，达到 256 时写 0——这是 ICO 的约定，不是溢出。
dir.writeUInt8(width >= 256 ? 0 : width, 6);
dir.writeUInt8(height >= 256 ? 0 : height, 7);
dir.writeUInt8(0, 8); // 调色板色数，真彩色为 0
dir.writeUInt8(0, 9); // reserved
dir.writeUInt16LE(1, 10); // 色彩平面
dir.writeUInt16LE(32, 12); // 位深
dir.writeUInt32LE(png.length, 14); // 图像数据字节数
dir.writeUInt32LE(6 + 16, 18); // 图像数据相对文件头的偏移

writeFileSync(target, Buffer.concat([dir, png]));
console.log(`icon.ico 已生成：源图 ${width}x${height}，PNG ${png.length} 字节（单档）`);

// 顺手回读校验一遍：声明尺寸与实际内嵌的 PNG 尺寸必须一致，否则就是刚才说的那个变形坑。
const written = readFileSync(target);
const actualWidth = written.readUInt32BE(6 + 16 + 16);
const actualHeight = written.readUInt32BE(6 + 16 + 20);
if (actualWidth !== width || actualHeight !== height) throw new Error(`校验失败：声明 ${width}x${height}，实际内嵌 ${actualWidth}x${actualHeight}`);
console.log(`校验通过：声明 ${width}x${height}，内嵌 ${actualWidth}x${actualHeight}`);
