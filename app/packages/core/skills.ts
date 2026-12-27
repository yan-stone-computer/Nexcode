import { AppError } from "./types.ts";

/**
 * 技能包解析（开发文档 6.1/6.2：技能 = 一份 `SKILL.md` 加可选资源目录）。
 *
 * 文档给的形态就是带 YAML frontmatter 的 Markdown：
 *
 * ```markdown
 * ---
 * name: 财报分析
 * description: 读取财报文件并输出结构化要点与风险提示
 * when_to_use: 用户提供财报、年报、季报或要求做财务分析时
 * version: 1.0.0
 * tools: [read_file, kb_search, write_file]
 * permissions: [fs:read:workspace]
 * author: 天枢序列团队
 * ---
 * 正文
 * ```
 *
 * 这里**只解析文档用到的那几种形状**（标量、`[a, b]` 行内数组、逗号分隔），不引 YAML 库：
 * 全项目零第三方运行时依赖，而技能头部要的就是这几行。解析不了的写法一律明确报错并指出是哪一行，
 * 不猜——猜错的代价是技能名或权限静默变成空值，那比报错难查得多。
 *
 * 解压不在这里做：压缩包由**浏览器**解开（那边已经有给 docx/xlsx 用的 ZIP 读取器），
 * 只把抽出来的文本发过来。与知识库导入是同一个口径——原文件不上传，服务端不碰二进制。
 */

export type SkillMeta = {
  name: string;
  description: string;
  whenToUse: string;
  version: string;
  author: string;
  /** 分类，用于技能商城的分类页签。内置目录里必填，上传的技能留空就归到「本地上传」。 */
  category: string;
  tools: string[];
  permissions: string[];
};
export type SkillResource = { path: string; text?: string; base64?: string; binary: boolean; bytes: number };
export type ParsedSkill = { meta: SkillMeta; body: string; resources: SkillResource[]; warnings: string[] };

/** 已知的权限词表（文档 6.2 示例 + 6.3 插件清单里出现过的那些）。表外的照存不误，只是标出来。 */
export const KNOWN_PERMISSIONS = ["fs:read:workspace", "fs:write:workspace", "net:none", "net:any", "knowledge:read", "memory:read", "memory:write"];

const LIMIT = {
  /** Safety ceiling for one decoded archive, not a file-count or compressed-size quota. */
  totalBytes: 128_000_000
};

function scalar(raw: string, key: string): string {
  const value = raw.trim();
  if (!value) return "";
  // 去掉成对的引号；不处理转义——技能头部里出现转义的场景不值得为它引入一层解析。
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) return value.slice(1, -1);
  return value;
}
function list(raw: string): string[] {
  const value = raw.trim();
  if (!value) return [];
  const inner = value.startsWith("[") && value.endsWith("]") ? value.slice(1, -1) : value;
  return inner.split(",").map(item => scalar(item, "").trim()).filter(Boolean);
}

/** 拆出 frontmatter 与正文。没有 frontmatter 直接报错——技能没有名字就没法被调用。 */
export function parseSkillMd(text: string): { meta: SkillMeta; body: string; unknown: string[] } {
  const source = String(text || "").replace(/^\ufeff/, "");
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(source);
  if (!match) throw new AppError("INVALID_SKILL", "SKILL.md 开头缺少 YAML 头部（应以单独一行的 --- 开始、再以单独一行的 --- 结束）");
  const meta: SkillMeta = { name: "", description: "", whenToUse: "", version: "", author: "", category: "", tools: [], permissions: [] };
  const unknown: string[] = [];
  for (const line of match[1].split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const at = line.indexOf(":");
    if (at < 0) throw new AppError("INVALID_SKILL", `YAML 头部这一行看不懂，缺少冒号：${line.trim().slice(0, 60)}`);
    const key = line.slice(0, at).trim();
    const raw = line.slice(at + 1);
    if (key === "name") meta.name = scalar(raw, key);
    else if (key === "description") meta.description = scalar(raw, key);
    else if (key === "when_to_use") meta.whenToUse = scalar(raw, key);
    else if (key === "version") meta.version = scalar(raw, key);
    else if (key === "author") meta.author = scalar(raw, key);
    else if (key === "category") meta.category = scalar(raw, key);
    else if (key === "tools") meta.tools = list(raw);
    else if (key === "permissions") meta.permissions = list(raw);
    else unknown.push(key);
  }
  const body = match[2].trim();
  if (!meta.name) throw new AppError("INVALID_SKILL", "SKILL.md 的 YAML 头部缺少 name");
  if (!meta.description) throw new AppError("INVALID_SKILL", "SKILL.md 的 YAML 头部缺少 description——索引期只读这一句，没有它技能在列表里等于没说明");
  if (!body) throw new AppError("INVALID_SKILL", "SKILL.md 只有头部没有正文——技能的价值在正文，空的技能装了也没用");
  // 未识别的字段不报错（别人的技能包可能带自己的扩展字段），但要如实说一声。
  return { meta, body, unknown };
}

/** 判断一份资源看着像不像二进制。技能包里应当只有文本；二进制不做解码，直接跳过并说明。 */
function looksBinary(text: string): boolean {
  if (text.includes("\0")) return true;
  const bad = (text.match(/\uFFFD/g) || []).length;
  return bad > 0 && bad / Math.max(1, text.length) > 0.01;
}

export type IncomingFile = { path: string; text?: string; base64?: string };

/**
 * 组装一份技能包。
 *
 * 入口文件叫 `SKILL.md`，允许放在压缩包的根目录，也允许放在**唯一那一层子目录**里
 * —— 用户从资源管理器右键「压缩」一个文件夹时，包内路径天然会多一层，
 * 要求他手动压平是不合理的。
 */
export function parseSkillPackage(files: IncomingFile[], knownTools: string[]): ParsedSkill {
  if (!Array.isArray(files) || !files.length) throw new AppError("INVALID_SKILL", "包里没有文件");

  const cleaned = files.map(file => {
    // 归一化路径分隔符并去掉开头的 ./ —— 不同压缩工具写进去的形式不一样。
    const path = String(file.path || "").replace(/\\/g, "/").replace(/^\.\//, "");
    if (!path) throw new AppError("INVALID_SKILL", "包里有条目没有路径");
    // Zip Slip：即使这里不解压到磁盘，也不允许路径往外跑。
    if (path.startsWith("/") || /(^|\/)\.\.(\/|$)/.test(path)) throw new AppError("INVALID_SKILL", `包内路径不合法：${path.slice(0, 80)}`);
    const binary = typeof file.base64 === "string";
    if (binary && (typeof file.text === "string" || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(file.base64!)))
      throw new AppError("INVALID_SKILL", `资源编码不合法：${path.slice(0, 80)}`);
    const text = binary ? undefined : String(file.text ?? "");
    return { path, text, base64: binary ? file.base64 : undefined, binary, bytes: binary ? Buffer.byteLength(file.base64!, "base64") : Buffer.byteLength(text!, "utf8") };
  });

  const entry = cleaned.filter(file => /(^|\/)SKILL\.md$/i.test(file.path));
  if (!entry.length) throw new AppError("INVALID_SKILL", "包里找不到 SKILL.md（技能的定义就写在它里面）");
  const depth = new Set(cleaned.map(file => file.path.split("/").length)).size;
  if (entry.length > 1 && depth > 1) throw new AppError("INVALID_SKILL", "包里有多份 SKILL.md，无法判断以哪一份为准");
  const chosen = entry.sort((a, b) => a.path.split("/").length - b.path.split("/").length)[0];
  if (chosen.binary) throw new AppError("INVALID_SKILL", "SKILL.md 必须是 UTF-8 文本");

  const total = cleaned.reduce((sum, file) => sum + file.bytes, 0);
  if (total > LIMIT.totalBytes) throw new AppError("INVALID_SKILL", "技能包解压后占用过大，已停止以保护本机内存");

  const { meta, body, unknown } = parseSkillMd(chosen.text!);
  const warnings: string[] = [];
  if (unknown.length) warnings.push(`SKILL.md 头部有未识别的字段：${unknown.join("、")}（已忽略，不影响使用）`);
  const resources: SkillResource[] = [];
  for (const file of cleaned) {
    if (file === chosen) continue;
    if (!file.binary && looksBinary(file.text!)) { warnings.push(`${file.path} 是二进制内容，需作为文件上传，已跳过`); continue; }
    resources.push({ path: file.path, text: file.text, base64: file.base64, binary: file.binary, bytes: file.bytes });
  }

  /**
   * 文档 6.2 第 4 条：技能可以声明依赖的工具与权限，**未满足时在界面给出明确提示，而不是静默失败**。
   * 所以这里把「声明了但本产品没有」的工具照样存下来，只是标出来。
   */
  for (const tool of meta.tools) if (!knownTools.includes(tool)) warnings.push(`声明的工具「${tool}」本产品没有，运行时不会提供`);
  for (const permission of meta.permissions) if (!KNOWN_PERMISSIONS.includes(permission)) warnings.push(`声明的权限「${permission}」不在已知词表里，已原样保留`);
  if (resources.length) warnings.push(`包里带 ${resources.length} 个资源文件：文本可查看，其他文件可下载；不会自动执行代码`);

  return { meta, body, resources, warnings };
}

// 把包内的资源路径变成磁盘上一个安全的相对路径。
// 解析阶段已经拒过绝对路径与 ..，这里是第二道：写文件之前再算一次，因为它要用在
// join(技能目录, 结果) 上——只靠上游一道校验，将来任何一条新入口忘了校验就会越界。
// 结果一定是若干个普通段，且不接受盘符、UNC、保留设备名，也不接受以点或空格结尾的段。
export function safeResourcePath(input: string): string {
  const parts = String(input || "").replace(/\\/g, "/").split("/").filter(part => part && part !== ".");
  if (!parts.length) throw new AppError("INVALID_SKILL", "资源路径为空");
  for (const part of parts) {
    if (part === ".." || part.includes(":") || /[\0<>"|?*]/.test(part)) throw new AppError("INVALID_SKILL", `资源路径不合法：${input.slice(0, 80)}`);
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part)) throw new AppError("INVALID_SKILL", `资源路径不能用设备名：${part}`);
    if (/[. ]$/.test(part)) throw new AppError("INVALID_SKILL", `资源路径不能以点或空格结尾：${part}`);
  }
  // Windows 的路径长度有限，过深的目录也没有意义。
  if (parts.join("/").length > 240) throw new AppError("INVALID_SKILL", `资源路径过长：${input.slice(0, 80)}`);
  return parts.join("/");
}
