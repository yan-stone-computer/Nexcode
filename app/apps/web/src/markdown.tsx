import React, { useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";

/**
 * 对话气泡里的小型 Markdown 渲染器。
 *
 * 为什么自己写而不是引一个库、也不是复用 docs.ts 里的 markdownToHtml：
 * - 那份实现**不支持表格**，而模型回答里最乱的就是表格（用户的原话是「表格和文字太乱了」）；
 * - 它产出的是 HTML 字符串，要用 dangerouslySetInnerHTML 才能显示——模型输出是**不可信数据**，
 *   这条路等于把注入面直接交给对方。这里全程产出 React 元素，一个 innerHTML 都没有，
 *   链接也只放行 http/https/mailto，其余原样当文本显示（`javascript:` 这类根本走不进来）。
 *
 * 覆盖范围就是对话里真正会出现的那些：标题、段落、有序/无序列表（含嵌套）、引用、
 * 围栏代码块（带复制）、行内代码、粗体、斜体、删除线、链接、分隔线，以及**表格**。
 */

/** 只放行这几种协议；其余（javascript:、data:、vbscript:…）一律当普通文本渲染。 */
const SAFE_URL = /^(https?:\/\/|mailto:)/i;
/**
 * 裸网址：模型经常把链接直接写在句子里（「详见 https://example.com/a」），而不是写成
 * `[文字](网址)`。只认这两种写法的话，用户看到的就是一段点不动的字——这正是「链接点不了」的一半原因。
 * 结尾的中英文标点要剔掉：中文句子里的句号、逗号、右括号都会被粘上来。
 */
const BARE_URL = /(https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+)/g;
const trimUrl = (value: string) => {
  let url = value;
  // 收尾标点一律不算网址的一部分。
  while (/[.,;:!?、。，；：！？"'）)】》]$/.test(url)) {
    // 但成对的右括号如果网址里本来就有对应的左括号，就留着（维基那种带括号的路径）。
    if (/[)）】》]$/.test(url) && (url.match(/[(（【《]/g)?.length ?? 0) > (url.match(/[)）】》]/g)?.length ?? 0)) break;
    url = url.slice(0, -1);
  }
  return url;
};

const KEY = { n: 0 };
const nextKey = () => `md${KEY.n++}`;

function InkStream({ text }: { text: string }) {
  const previousLength = useRef(0);
  const characters = Array.from(text);
  const start = previousLength.current;
  useEffect(() => { previousLength.current = characters.length; }, [characters.length]);
  return <div className="ink-stream" aria-label={text}>{characters.map((character, index) => <span key={index} className="ink-char is-new" style={{ animationDelay: `${Math.max(0, index - start) * 30}ms` }}>{character === "\n" ? <br/> : character}</span>)}</div>;
}

const plainInk = (text: string) => text.length <= 3000 && !/(```|(^|\n)#{1,6}\s|(^|\n)\s*([-*+]|\d+[.)])\s|(^|\n)>\s|(^|\n)\|.*\||`|\*\*|\[[^\]]+\]\()/m.test(text);

/**
 * 看起来像「工作区里的某个文件」的字符串。
 *
 * 为什么需要判断：模型产出文件后，路径既可能出现在行内代码里（`src/game.js`），
 * 也可能直接写在句子里（D:\Projects\x\index.html）。点得动的前提是先认出来。
 * 判定故意保守——宁可少认几个，也不要把普通句子里带点的词当成路径。
 */
export function looksLikePath(value: string) {
  const text = String(value || "").trim().replace(/^[\s"'`]+|[\s"'`]+$/g, "");
  if (!text || text.length > 400 || /\s/.test(text)) return false;
  if (/^[A-Za-z]:[\\/]/.test(text)) return true;                                   // Windows 绝对路径
  if (/^(?:\.{1,2}[\\/]|[\\/])/.test(text)) return true;                           // ./ ../ 或 / 开头
  if (/[\\/]/.test(text) && /\.[A-Za-z0-9]{1,8}$/.test(text)) return true;         // 带目录且有扩展名
  return false;
}

/** 行内标记 → React 节点。顺序有讲究：代码优先级最高，否则代码里的 * 和 _ 会被当成强调。 */
function inline(text: string, openFile?: (path: string) => void): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  // 链接的地址允许多一层成对括号：`[点我](javascript:alert(1))` 这种写法不能被从第一个右括号切断。
  const pattern = /(`[^`]+`)|(\*\*[^*]+\*\*)|(__[^_]+__)|(\*[^*\n]+\*)|(_[^_\n]+_)|(~~[^~]+~~)|(\[[^\]\n]+\]\(((?:[^()\s]|\([^()\s]*\))*)\))/g;
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text))) {
    if (match.index > cursor) pushPlain(nodes, text.slice(cursor, match.index), openFile);
    const token = match[0];
    if (token.startsWith("`")) {
      const code = token.slice(1, -1);
      // 行内代码里的路径：模型写完文件最常这么给，能点开就点开。
      nodes.push(openFile && looksLikePath(code)
        ? <button type="button" key={nextKey()} className="md-file" title={`打开 ${code}`} onClick={() => openFile(code)}><code>{code}</code></button>
        : <code key={nextKey()}>{code}</code>);
    }
    else if (token.startsWith("**") || token.startsWith("__")) nodes.push(<strong key={nextKey()}>{token.slice(2, -2)}</strong>);
    else if (token.startsWith("~~")) nodes.push(<del key={nextKey()}>{token.slice(2, -2)}</del>);
    else if (token.startsWith("[")) {
      const link = /^\[([^\]]+)\]\(((?:[^()\s]|\([^()\s]*\))*)\)$/.exec(token);
      const label = link?.[1] ?? token;
      const href = link?.[2] ?? "";
      if (openFile && !SAFE_URL.test(href) && looksLikePath(href)) {
        // `[index.html](D:\项目\index.html)` 这种写法：指向本地文件，点开就是它。
        nodes.push(<button type="button" key={nextKey()} className="md-file" title={`打开 ${href}`} onClick={() => openFile(href)}>{label}</button>);
      } else {
        nodes.push(SAFE_URL.test(href)
          ? <a key={nextKey()} href={href} target="_blank" rel="noreferrer">{label}</a>
          // 不安全的链接不隐藏也不执行：把地址原样摆出来，用户自己看得见它是什么。
          : <span key={nextKey()}>{label}（{href}）</span>);
      }
    }
    else nodes.push(<em key={nextKey()}>{token.slice(1, -1)}</em>);
    cursor = match.index + token.length;
  }
  if (cursor < text.length) pushPlain(nodes, text.slice(cursor), openFile);
  return nodes;
}

/**
 * 普通文本段落：把裸网址与裸文件路径变成能点的东西。
 *
 * 网址只放行 http/https（与显式链接同一条规矩）；文件路径交给 openFile——
 * 它是否真的在工作区里，由服务端按这一轮的工作区判定，界面说了不算。
 */
function pushPlain(nodes: React.ReactNode[], text: string, openFile?: (path: string) => void) {
  let cursor = 0;
  BARE_URL.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = BARE_URL.exec(text))) {
    const token = trimUrl(match[0]);
    if (!token) continue;
    if (match.index > cursor) pushPath(nodes, text.slice(cursor, match.index), openFile);
    nodes.push(<a key={nextKey()} href={token} target="_blank" rel="noreferrer">{token}</a>);
    cursor = match.index + token.length;
    BARE_URL.lastIndex = cursor;
  }
  if (cursor < text.length) pushPath(nodes, text.slice(cursor), openFile);
}

/** 裸路径：Windows 绝对路径与带目录的相对路径。中文标点天然不在字符集里，所以不会连标点一起吞。 */
const BARE_PATH = /([A-Za-z]:[\\/][^\s，。；：！？、（）【】《》“”"'`]+|(?:\.{1,2}[\\/]|[A-Za-z0-9_.-]+[\\/])[^\s，。；：！？、（）【】《》“”"'`]*\.[A-Za-z0-9]{1,8})/g;
function pushPath(nodes: React.ReactNode[], text: string, openFile?: (path: string) => void) {
  if (!openFile || !text) { nodes.push(text); return; }
  let cursor = 0;
  BARE_PATH.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = BARE_PATH.exec(text))) {
    const path = match[0].replace(/[.,;:!?、"']+$/, "");
    if (!looksLikePath(path)) continue;
    if (match.index > cursor) nodes.push(text.slice(cursor, match.index));
    nodes.push(<button type="button" key={nextKey()} className="md-file" title={`打开 ${path}`} onClick={() => openFile(path)}><code>{path}</code></button>);
    cursor = match.index + path.length;
    BARE_PATH.lastIndex = cursor;
  }
  if (cursor < text.length) nodes.push(text.slice(cursor));
}

/** 表格分隔行：`| --- | :--: |`。分隔行的存在是「这是表格」的判据，不是「有竖线」——正文里也常有竖线。 */
const isSeparator = (line?: string) => Boolean(line) && /^\s*\|?[\s:-]*-[\s:|-]*\|?\s*$/.test(line!) && line!.includes("-") && line!.includes("|");
const cells = (line: string) => line.replace(/^\s*\|/, "").replace(/\|\s*$/, "").split("|").map(cell => cell.trim());
const align = (cell: string) => cell.startsWith(":") && cell.endsWith(":") ? "center" : cell.endsWith(":") ? "right" : cell.startsWith(":") ? "left" : undefined;

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false);
  return <div className="md-code">
    <div className="md-code-head"><span>{lang || "代码"}</span><button type="button" aria-label="复制这段代码" onClick={() => { void navigator.clipboard?.writeText(code).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1600); }, () => setCopied(false)); }}>{copied ? <Check size={12}/> : <Copy size={12}/>}{copied ? "已复制" : "复制"}</button></div>
    <pre><code>{code}</code></pre>
  </div>;
}

export function Markdown({ text, onOpenFile }: { text: string; onOpenFile?: (path: string) => void }) {
  const openFile = onOpenFile;
  if (plainInk(String(text ?? ""))) return <div className="md"><InkStream text={String(text ?? "")}/></div>;
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  const blocks: React.ReactNode[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) { index++; continue; }

    // 围栏代码块：没写结束围栏也照收（流式输出里这一段常常还没写完）。
    if (/^\s*```/.test(line)) {
      const lang = line.trim().slice(3).trim();
      const body: string[] = [];
      for (index++; index < lines.length && !/^\s*```/.test(lines[index]); index++) body.push(lines[index]);
      index++;
      blocks.push(<CodeBlock key={nextKey()} lang={lang} code={body.join("\n")}/>);
      continue;
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      // 一律映射到 h3/h4：对话里出现 h1、或者从 h2 跳到 h4，都会把整页的标题大纲弄乱。
      const Tag = heading[1].length <= 2 ? "h3" : "h4";
      blocks.push(<Tag key={nextKey()} className="md-heading">{inline(heading[2].trim(), openFile)}</Tag>);
      index++;
      continue;
    }

    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { blocks.push(<hr key={nextKey()}/>); index++; continue; }

    // 表格：当前行有竖线，且下一行是分隔行。
    if (line.includes("|") && isSeparator(lines[index + 1])) {
      const head = cells(line);
      const rule = cells(lines[index + 1]!);
      const rows: string[][] = [];
      index += 2;
      while (index < lines.length && lines[index].includes("|") && lines[index].trim()) { rows.push(cells(lines[index]!)); index++; }
      blocks.push(<div className="md-table-wrap" key={nextKey()}><table>
        <thead><tr>{head.map((cell, column) => <th key={column} style={{ textAlign: align(rule[column] ?? "") }}>{inline(cell, openFile)}</th>)}</tr></thead>
        <tbody>{rows.map((row, rowIndex) => <tr key={rowIndex}>{head.map((_, column) => <td key={column} style={{ textAlign: align(rule[column] ?? "") }}>{inline(row[column] ?? "", openFile)}</td>)}</tr>)}</tbody>
      </table></div>);
      continue;
    }

    if (/^\s*([-*+]|\d+[.)])\s+/.test(line)) {
      const ordered = /^\s*\d/.test(line);
      const items: { depth: number; content: React.ReactNode[] }[] = [];
      while (index < lines.length && (/^\s*([-*+]|\d+[.)])\s+/.test(lines[index]) || /^\s{2,}\S/.test(lines[index]))) {
        const item = /^([ \t]*)([-*+]|\d+[.)])\s+(.*)$/.exec(lines[index]);
        if (!item) { if (items.length) items[items.length - 1].content.push(<br key={nextKey()}/>, ...inline(lines[index].trim(), openFile)); index++; continue; }
        items.push({ depth: Math.floor(item[1].replace(/\t/g, "  ").length / 2), content: inline(item[3].trim(), openFile) });
        index++;
      }
      blocks.push(ordered
        ? <ol key={nextKey()} className="md-list">{items.map((item, itemIndex) => <li key={itemIndex} style={{ marginLeft: item.depth * 16 }}>{item.content}</li>)}</ol>
        : <ul key={nextKey()} className="md-list">{items.map((item, itemIndex) => <li key={itemIndex} style={{ marginLeft: item.depth * 16 }}>{item.content}</li>)}</ul>);
      continue;
    }

    if (/^\s*>/.test(line)) {
      const body: string[] = [];
      while (index < lines.length && /^\s*>/.test(lines[index])) { body.push(lines[index].replace(/^\s*>\s?/, "")); index++; }
      blocks.push(<blockquote key={nextKey()} className="md-quote">{body.map((item, line) => <p key={line}>{inline(item, openFile)}</p>)}</blockquote>);
      continue;
    }

    // 段落：把连续的非空行收成一段，行与行之间保留换行（模型常常一行一句）。
    const body: string[] = [line.trim()];
    const opensBlock = (value: string) => /^(#{1,6}\s|\s*```|\s*([-*+]|\d+[.)])\s|>)/.test(value);
    while (index + 1 < lines.length && lines[index + 1].trim() && !opensBlock(lines[index + 1]) && !isSeparator(lines[index + 1])) body.push(lines[++index].trim());
    index++;
    blocks.push(<p key={nextKey()} className="md-para">{body.map((item, line) => <React.Fragment key={line}>{line > 0 && <br/>}{inline(item, openFile)}</React.Fragment>)}</p>);
  }
  return <div className="md">{blocks}</div>;
}
