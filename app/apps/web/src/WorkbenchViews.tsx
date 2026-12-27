import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Activity, ArrowUpRight, BookOpen, Bot, Braces, Brain, Check, ChevronRight, Clock3,
  Code2, FileText, Folder, History, KeyRound, MessageSquare, Play, Plus,
  RefreshCw, Search, Settings2, ShieldCheck, Terminal, Upload
} from "lucide-react";
import { api } from "./api";
import { Markdown } from "./markdown";

type Data = Record<string, any>;

const API_ENDPOINTS = [
  { id: "status", group: "系统", method: "GET", path: "/status", title: "运行状态", detail: "版本、数据目录、安全能力与本地服务状态。" },
  { id: "sessions", group: "对话", method: "GET", path: "/sessions", title: "会话列表", detail: "读取本机会话摘要，不包含消息正文。" },
  { id: "runs-summary", group: "对话", method: "GET", path: "/runs/summary", title: "运行摘要", detail: "当前与历史任务的轻量状态，适合做仪表盘轮询。" },
  { id: "agents", group: "智能体", method: "GET", path: "/agents", title: "智能体目录", detail: "角色、工具授权和绑定模型。" },
  { id: "providers", group: "模型", method: "GET", path: "/providers", title: "模型供应商", detail: "可用端点、能力标签、价格与鉴权状态。" },
  { id: "knowledge", group: "知识", method: "GET", path: "/kb", title: "知识文档", detail: "文档索引摘要；正文需按文档 id 单独读取。" },
  { id: "usage", group: "运行", method: "GET", path: "/dashboard/overview", title: "运行洞察", detail: "真实调用成本、token、成功率与耗时。" },
  { id: "memory-graph", group: "记忆", method: "GET", path: "/memory/graph", title: "记忆图谱", detail: "按工作区读取长期记忆节点与关系。", params: { workspace: "" } }
] as const;

export function ApiStudio({ status, openSettings }: { status: Data; openSettings: () => void }) {
  const [selectedId, setSelectedId] = useState("status");
  const [params, setParams] = useState("{}");
  const [result, setResult] = useState("等待第一次调试调用。");
  const [busy, setBusy] = useState(false);
  const [logs, setLogs] = useState<{ id: string; method: string; path: string; ok: boolean; duration: number; at: string; status: string }[]>([]);
  const selected = API_ENDPOINTS.find(item => item.id === selectedId) || API_ENDPOINTS[0];
  const groups = useMemo(() => Array.from(new Set(API_ENDPOINTS.map(item => item.group))), []);
  const maxDuration = Math.max(1, ...logs.map(item => item.duration));

  useEffect(() => {
    setParams(JSON.stringify(("params" in selected && selected.params) || {}, null, 2));
    setResult("选择“发送请求”后，真实响应会出现在这里。");
  }, [selectedId]);

  async function invoke() {
    setBusy(true);
    const started = performance.now();
    let ok = false;
    let responseStatus = "200";
    try {
      const query = JSON.parse(params || "{}") as Record<string, unknown>;
      const search = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) {
        if (value !== "" && value !== null && value !== undefined) search.set(key, String(value));
      }
      const path = selected.path + (search.size ? `?${search}` : "");
      const data = await api(path);
      setResult(JSON.stringify(data, null, 2));
      ok = true;
    } catch (error) {
      responseStatus = String((error as Data)?.status || "ERR");
      setResult(error instanceof Error ? error.message : String(error));
    } finally {
      const duration = Math.round(performance.now() - started);
      setLogs(current => [{
        id: crypto.randomUUID(), method: selected.method, path: selected.path, ok, duration,
        status: responseStatus, at: new Date().toLocaleTimeString("zh-CN", { hour12: false })
      }, ...current].slice(0, 12));
      setBusy(false);
    }
  }

  return <section className="api-studio" aria-label="API 管理">
    <aside className="api-rail">
      <div className="api-rail-heading"><Terminal size={17}/><span>LOCAL API<small>{API_ENDPOINTS.length} endpoints</small></span></div>
      {groups.map(group => <div className="api-group" key={group}>
        <small>{group}</small>
        {API_ENDPOINTS.filter(item => item.group === group).map(endpoint =>
          <button key={endpoint.id} className={endpoint.id === selected.id ? "selected" : ""} onClick={() => setSelectedId(endpoint.id)}>
            <span>{endpoint.method}</span>{endpoint.path}<ChevronRight size={13}/>
          </button>
        )}
      </div>)}
      <button className="api-permission-link" onClick={openSettings}><ShieldCheck size={15}/><span>权限与网络边界<small>{status.auth === "none" ? "本地鉴权关闭" : "本地会话令牌"}</small></span><ArrowUpRight size={13}/></button>
    </aside>

    <div className="api-workspace">
      <header className="api-doc-head">
        <div>
          <span className="api-method">{selected.method}</span>
          <h1>{selected.title}</h1>
          <p>{selected.detail}</p>
        </div>
        <span className="api-meta"><i className={status.auth === "none" ? "warn" : ""}/>{status.auth === "none" ? "本地鉴权关闭" : "受本机会话保护"}</span>
      </header>

      <div className="api-debug-grid">
        <section className="api-doc-body">
          <div className="api-path"><span>{selected.method}</span><code>http://127.0.0.1:{location.port || "端口"}/api{selected.path}</code></div>
          <h2>请求参数</h2>
          <p>只开放经过筛选的只读接口。参数按 JSON 对象填写，空值不会拼进查询串。</p>
          <textarea className="api-params" aria-label="API 查询参数" value={params} onChange={event => setParams(event.target.value)} spellCheck={false}/>
          <h2>响应约定</h2>
          <pre>{`200 OK\nContent-Type: application/json\n\n成功返回 JSON；鉴权、输入或上游错误会同时带回可照做的错误说明。`}</pre>
          <div className="api-permissions">
            <h2>当前权限边界</h2>
            <div className="api-permission-grid">
              <div><KeyRound size={15}/><span>本地鉴权<strong>{status.auth === "none" ? "关闭" : "已启用"}</strong></span></div>
              <div><ShieldCheck size={15}/><span>命令审批<strong>{status.security?.commandApproval ? "逐项确认" : "自动通过"}</strong></span></div>
              <div><Folder size={15}/><span>文件范围<strong>{status.workspace ? "专用工作区" : "未设置"}</strong></span></div>
              <div><RefreshCw size={15}/><span>出网状态<strong>{status.network ? "已授权" : "关闭"}</strong></span></div>
            </div>
            <button onClick={openSettings}>在设置中调整真实权限<ArrowUpRight size={13}/></button>
          </div>
        </section>

        <section className="api-console">
          <div className="api-console-title"><span><Terminal size={15}/>在线调试</span><button disabled={busy} onClick={() => void invoke()}>{busy ? <RefreshCw className="spin" size={14}/> : <Play size={14}/>} {busy ? "请求中" : "发送请求"}</button></div>
          <div className="api-request-line"><span>{selected.method}</span><code>/api{selected.path}</code></div>
          <pre className={result.startsWith("等待") ? "empty" : ""}>{result}</pre>
          <div className="api-trace-head"><span>调用日志<small>{logs.length ? `${logs.length} 次` : "尚无记录"}</small></span><span>耗时分布</span></div>
          <div className="api-latency">{Array.from({ length: 8 }, (_, index) => {
            const item = logs[index];
            return <i key={index} style={{ height: `${item ? Math.max(8, item.duration / maxDuration * 64) : 4}px` }} className={item?.ok ? "ok" : item ? "bad" : ""} title={item ? `${item.duration} ms` : "无调用"}/>;
          })}</div>
          <div className="api-logs">
            {logs.length ? logs.map(item => <div key={item.id} className={item.ok ? "ok" : "bad"}>
              <i/><time>{item.at}</time><code>{item.method} {item.path}</code><span>{item.status}</span><b>{item.duration} ms</b>
            </div>) : <p>发送一次请求后，状态、耗时与服务端回答会逐条留在这里。</p>}
          </div>
        </section>
      </div>
    </div>
  </section>;
}

function documentCategory(doc: Data) {
  const title = String(doc.title || "").toLowerCase();
  if (/\.(js|ts|tsx|jsx|py|go|rs|java|css|html)$/.test(title)) return "代码";
  if (/\.(md|txt|json|ya?ml)$/.test(title)) return "文档";
  return "资料";
}

export function KnowledgeStudio({ docs, onImport, onFiles, onRefresh, onOpenReference, onOpenMemory, transcription }: {
  docs: Data[];
  onImport: () => void;
  onFiles: (files: FileList | null) => Promise<void>;
  onRefresh: () => Promise<void>;
  onOpenReference: () => void;
  onOpenMemory: () => void;
  transcription: ReactNode;
}) {
  const [category, setCategory] = useState("全部");
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState("");
  const [doc, setDoc] = useState<Data | null>(null);
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [version, setVersion] = useState(1);
  const [author, setAuthor] = useState("本机用户");
  const [versions, setVersions] = useState<Data[]>([]);
  const [mode, setMode] = useState<"edit" | "preview" | "history">("edit");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [lookup, setLookup] = useState("");
  const [lookupHits, setLookupHits] = useState<Data[]>([]);
  const [lookupSearched, setLookupSearched] = useState("");
  const [lookupBusy, setLookupBusy] = useState(false);
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const uploadRef = useRef<HTMLInputElement>(null);

  const categories = ["全部", ...Array.from(new Set(docs.map(documentCategory)))];
  const visible = docs.filter(item => {
    const categoryMatch = category === "全部" || documentCategory(item) === category;
    const queryMatch = !query.trim() || `${item.title} ${item.reader || ""}`.toLowerCase().includes(query.trim().toLowerCase());
    return categoryMatch && queryMatch;
  });

  useEffect(() => {
    if (!docs.length) { setSelectedId(""); setDoc(null); return; }
    if (!docs.some(item => item.id === selectedId)) setSelectedId(String(docs[0].id));
  }, [docs, selectedId]);

  useEffect(() => {
    if (!selectedId) return;
    let alive = true;
    setBusy(true);
    Promise.all([api(`/kb/${selectedId}`), api(`/kb/${selectedId}/versions`)])
      .then(([next, history]) => {
        if (!alive) return;
        setDoc(next); setTitle(next.title); setContent(next.content || "");
        setVersion(Number(next.version) || 1); setAuthor(next.editedBy || "本机用户");
        setVersions(history || []); setNotice("");
      })
      .catch(error => alive && setNotice(error instanceof Error ? error.message : String(error)))
      .finally(() => alive && setBusy(false));
    return () => { alive = false; };
  }, [selectedId]);

  function insertMarkdown(before: string, after = "", placeholder = "文字") {
    const editor = editorRef.current;
    if (!editor) return;
    const start = editor.selectionStart;
    const end = editor.selectionEnd;
    const value = content.slice(start, end) || placeholder;
    setContent(content.slice(0, start) + before + value + after + content.slice(end));
    requestAnimationFrame(() => {
      editor.focus();
      editor.setSelectionRange(start + before.length, start + before.length + value.length);
    });
  }

  async function save() {
    if (!doc) return;
    setBusy(true); setNotice("");
    try {
      const updated = await api(`/kb/${doc.id}`, "PUT", { title, content, baseVersion: version, author });
      setDoc(updated); setVersion(Number(updated.version)); setAuthor(updated.editedBy || author);
      setVersions(await api(`/kb/${doc.id}/versions`));
      await onRefresh();
      setNotice(`已保存为版本 ${updated.version}，检索索引已重建。`);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
    } finally { setBusy(false); }
  }

  async function searchIndex() {
    const keyword = lookup.trim();
    if (!keyword) return;
    setLookupBusy(true);
    setLookupSearched(keyword);
    try {
      setLookupHits(await api("/kb/search", "POST", { query: keyword }));
    } catch (error) {
      setLookupHits([]);
      setNotice(error instanceof Error ? error.message : String(error));
    } finally {
      setLookupBusy(false);
    }
  }

  return <section className="knowledge-studio" aria-label="知识库编辑工作台"
    onDragOver={event => event.preventDefault()}
    onDrop={event => { event.preventDefault(); if (event.dataTransfer.files.length) void onFiles(event.dataTransfer.files); }}>
    <input ref={uploadRef} className="knowledge-file-input" type="file" hidden multiple accept=".md,.txt,.json,.html,.js,.ts,.py,.log,.yaml,.yml,.docx,.xlsx,.pptx,.pdf" onChange={event => { void onFiles(event.target.files); event.target.value = ""; }}/>
    <aside className="knowledge-sidebar">
      <div className="knowledge-brand"><BookOpen size={18}/><span>知识档案<small>Nordic knowledge desk</small></span></div>
      <div className="knowledge-search"><Search size={14}/><input aria-label="搜索知识文档" value={query} onChange={event => setQuery(event.target.value)} placeholder="搜索标题…"/></div>
      <div className="knowledge-context-actions"><button onClick={onOpenReference}><Search size={14}/>参考检索</button><button onClick={onOpenMemory}><Brain size={14}/>长期记忆</button></div>
      <nav aria-label="知识分类">
        {categories.map(item => <button key={item} className={category === item ? "selected" : ""} onClick={() => setCategory(item)}><Folder size={14}/><span>{item}</span><b>{item === "全部" ? docs.length : docs.filter(doc => documentCategory(doc) === item).length}</b></button>)}
      </nav>
      <div className="knowledge-doc-list">
        <small>文档 <span>{visible.length}</span></small>
        {visible.map(item => <button key={item.id} className={selectedId === item.id ? "selected" : ""} onClick={() => setSelectedId(String(item.id))}>
          <FileText size={14}/><span><strong>{item.title}</strong><small>{item.chunks || 0} 个片段 · v{item.version || 1}</small></span>
        </button>)}
        {!visible.length && <p>没有匹配的文档。</p>}
      </div>
      <form className="knowledge-lookup" onSubmit={event => { event.preventDefault(); void searchIndex(); }}>
        <label htmlFor="knowledge-index-search">检查召回结果</label>
        <div><input id="knowledge-index-search" value={lookup} onChange={event => setLookup(event.target.value)} placeholder="检索知识，验证召回结果…"/><button disabled={lookupBusy || !lookup.trim()}>{lookupBusy ? "检索中" : "检索测试"}</button></div>
        {lookupHits.length > 0 && <div className="search-results">{lookupHits.map(hit => <button type="button" key={hit.id} onClick={() => setSelectedId(String(hit.docId))}><span>{hit.title}<small>字符位置 {hit.position}</small></span><p>{hit.text}</p></button>)}</div>}
        {lookupSearched && !lookupBusy && !lookupHits.length && <p className="search-empty">没有匹配「{lookupSearched}」的片段。换个关键词，或先导入资料。</p>}
      </form>
      {transcription}
      <div className="knowledge-import-actions">
        <button onClick={onImport}><Plus size={14}/>粘贴文本</button>
        <button onClick={() => uploadRef.current?.click()}><Upload size={14}/>导入文件</button>
      </div>
    </aside>

    <main className="knowledge-editor">
      {doc ? <>
        <header className="knowledge-editor-head">
          <div>
            <span className="knowledge-kicker">DOCUMENT / VERSION {version}</span>
            <input className="knowledge-title" aria-label="文档标题" value={title} onChange={event => setTitle(event.target.value)}/>
            <p>{doc.reader || "本机导入"} · {Number(doc.size || 0).toLocaleString()} bytes · {doc.chunks || 0} 个检索片段</p>
          </div>
          <div className="knowledge-editor-actions">
            <label className="knowledge-author">编辑者<input value={author} onChange={event => setAuthor(event.target.value)}/></label>
            <button disabled={busy} onClick={() => void save()} className="primary">{busy ? <RefreshCw className="spin" size={14}/> : <Check size={14}/>}保存版本</button>
          </div>
        </header>
        <div className="knowledge-modebar">
          <div>{([["edit", "编辑"], ["preview", "预览"], ["history", "版本历史"]] as const).map(([value, label]) => <button key={value} className={mode === value ? "selected" : ""} onClick={() => setMode(value)}>{value === "history" && <History size={13}/>} {label}</button>)}</div>
          <span><ShieldCheck size={13}/>保存时校验版本 {version}，多人修改不会静默覆盖</span>
        </div>
        {notice && <div className={notice.startsWith("已保存") ? "knowledge-notice ok" : "knowledge-notice"} role="status">{notice}</div>}
        {mode === "edit" && <>
          <div className="knowledge-toolbar" aria-label="Markdown 格式工具">
            <button title="粗体" onClick={() => insertMarkdown("**", "**", "粗体")}>B</button>
            <button title="斜体" onClick={() => insertMarkdown("_", "_", "斜体")}><i>I</i></button>
            <button title="标题" onClick={() => insertMarkdown("## ", "", "标题")}>H2</button>
            <button title="列表" onClick={() => insertMarkdown("- ", "", "列表项")}>•</button>
            <button title="引用" onClick={() => insertMarkdown("> ", "", "引用")}>“</button>
            <button title="代码块" onClick={() => insertMarkdown("```\n", "\n```", "代码")}><Code2 size={14}/>代码</button>
            <span>Markdown 与富文本工具共用同一份正文</span>
          </div>
          <textarea ref={editorRef} className="knowledge-textarea" aria-label="文档正文" value={content} onChange={event => setContent(event.target.value)} spellCheck={false}/>
        </>}
        {mode === "preview" && <article className="knowledge-preview"><Markdown text={content}/></article>}
        {mode === "history" && <div className="knowledge-versions">
          <div className="knowledge-history-head"><History size={17}/><span>版本历史<small>每次保存都保留上一版正文与编辑者</small></span></div>
          {versions.length ? versions.map(item => <details key={item.id}>
            <summary><b>v{item.version}</b><span>{item.title}</span><small>{item.author} · {new Date(item.createdAt).toLocaleString("zh-CN")}</small></summary>
            <pre>{String(item.content || "").slice(0, 3000)}</pre>
          </details>) : <p>还没有历史版本。下一次保存会保留当前版本。</p>}
        </div>}
      </> : <div className="knowledge-empty">
        <BookOpen size={36} strokeWidth={1.1}/>
        <h1>给知识一个可以持续维护的家。</h1>
        <p>导入资料后，在左侧选择文档。这里支持 Markdown、格式工具、代码块、版本历史与并发编辑冲突保护。</p>
        <div><button className="primary" onClick={onImport}><Plus size={15}/>新建文本</button><button onClick={() => uploadRef.current?.click()}><Upload size={15}/>导入资料</button></div>
      </div>}
    </main>
  </section>;
}

export function MobileTabbar({ page, go }: { page: string; go: (page: any) => void }) {
  const items = [
    ["chat", "对话", MessageSquare],
    ["knowledge", "知识", BookOpen],
    ["agents", "智能体", Bot],
    ["settings", "设置", Settings2]
  ] as const;
  return <nav className="mobile-tabbar" aria-label="手机主导航">
    {items.map(([id, label, Icon]) => <button key={id} className={page === id ? "selected" : ""} onClick={() => go(id)}>
      <Icon size={20}/><span>{label}</span>
    </button>)}
  </nav>;
}
