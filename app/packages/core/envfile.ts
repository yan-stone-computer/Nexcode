import { existsSync, readFileSync, writeFileSync, chmodSync, renameSync } from "node:fs";
import { join } from "node:path";

/**
 * 密钥文件：`<数据目录>/.env`。
 *
 * 为什么改成这个（用户的要求）：模型、语音、联网搜索的 Key 统一放在一个**用户自己能打开、
 * 能编辑、能带走**的文本文件里；程序启动时读进内存，关掉软件就没了——内存里那份是临时的。
 *
 * **这是一份明文文件**，所以三件事必须做到，别假装它加密了：
 *   1. 只放在本机数据目录（`%APPDATA%\NexcoreWork\.env`），POSIX 上把权限收到 0600；
 *   2. 界面里不回显 Key 的值，导出备份逐集合列举、**不含**这个文件；
 *   3. 文档与界面都要写清楚「这是明文」，别再沿用它以前「加密存库」的说法。
 *
 * 解析只支持最常见的那种 .env：`KEY=VALUE`、`export KEY=VALUE`、`#` 注释、值两侧可有单双引号。
 * 不做变量展开、不执行任何东西——这个文件的内容只当数据看。
 */
export type EnvMap = Record<string, string>;

const LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/;

function unquote(raw: string) {
  const value = raw.trim();
  if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
    const inner = value.slice(1, -1);
    // 双引号里的 \n 这类转义按常见约定还原；单引号原样保留（与 shell 一致）。
    return value.startsWith('"') ? inner.replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\\\/g, "\\") : inner;
  }
  // 行尾注释：值后面跟空格 + # 才当注释，避免把 Key 里的 # 切掉。
  return value.replace(/\s+#.*$/, "");
}

/** 读一份 .env。文件不存在就是空表——没有这个文件不是错误。 */
export function readEnvFile(path: string): EnvMap {
  if (!existsSync(path)) return {};
  const result: EnvMap = {};
  for (const line of readFileSync(path, "utf8").replace(/^\ufeff/, "").split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const match = LINE.exec(line);
    if (!match) continue;
    const value = unquote(match[2]);
    if (value) result[match[1]] = value;
  }
  return result;
}

/**
 * 写入/更新若干条键，**保留**文件里其它的行（注释、用户自己加的变量）。
 *
 * 先写临时文件再改名：写到一半崩溃不会留下一个半截的 .env（那会让一半的 Key 消失）。
 */
export function upsertEnvFile(path: string, updates: EnvMap) {
  const existing = existsSync(path) ? readFileSync(path, "utf8").replace(/^\ufeff/, "").split(/\r?\n/) : [];
  const pending = new Map(Object.entries(updates));
  const out: string[] = [];
  if (!existing.length || !existing.some(line => line.startsWith("#"))) {
    out.push("# NexcoreWork 密钥文件（明文；只放在本机，导出的备份里不含它）");
    out.push("# 可以直接编辑；改完重启应用生效。注意：这里的值不会回显到界面上。");
  }
  for (const line of existing) {
    if (line === "" && !out.length) continue;
    const match = LINE.exec(line);
    if (!match || !pending.has(match[1])) { out.push(line); continue; }
    out.push(`${match[1]}=${pending.get(match[1])}`);
    pending.delete(match[1]);
  }
  for (const [key, value] of pending) out.push(`${key}=${value}`);
  // 收尾的空行只留一个，别每保存一次就多一行。
  while (out.length && out[out.length - 1] === "") out.pop();
  out.push("");
  const temp = `${path}.tmp-${process.pid}`;
  writeFileSync(temp, out.join("\n"), { mode: 0o600 });
  renameSync(temp, path);
  try { chmodSync(path, 0o600); } catch { /* Windows 上 chmod 基本无效，忽略 */ }
}

/** 删除某个键（整行删掉），其余行保留。 */
export function removeEnvKey(path: string, key: string) {
  if (!existsSync(path)) return;
  const lines = readFileSync(path, "utf8").replace(/^\ufeff/, "").split(/\r?\n/);
  const next = lines.filter(line => {
    const match = LINE.exec(line);
    return !(match && match[1] === key);
  });
  const temp = `${path}.tmp-${process.pid}`;
  writeFileSync(temp, next.join("\n"), { mode: 0o600 });
  renameSync(temp, path);
}

/** 数据目录里的密钥文件位置。只此一处，界面提示与读写共用它。 */
export function envFilePath(dataDir: string) {
  return join(dataDir, ".env");
}

/**
 * 从名字生成一个稳定的环境变量名：`我的 Groq` → `NEXCORE_MY_GROQ_KEY`。
 *
 * 为什么要落到 provider 的 keyEnv 上：`.env` 里的变量名必须和端点一一对应，
 * 否则重启后不知道该把哪个 Key 交给哪个端点。生成一次就写回记录下来，之后不再变。
 */
export function keyEnvNameFor(name: string, id: string) {
  const slug = String(name || "").toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 24);
  const fallback = String(id || "").replace(/[^A-Za-z0-9]/g, "").slice(0, 8).toUpperCase();
  const stem = slug || `PROVIDER_${fallback || "X"}`;
  return stem.endsWith("_KEY") ? `NEXCORE_${stem}` : `NEXCORE_${stem}_KEY`;
}
