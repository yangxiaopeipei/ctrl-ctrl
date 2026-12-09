import { useCallback, useEffect, useRef, useState } from "react";
import { api, errText, timeAgo } from "./api";
import type { Snippet } from "./api";
import type { ViewProps } from "./Launcher";
import {
  ActionDock,
  CopyIcon,
  HighlightText,
  PasteIcon,
  PlusIcon,
  SnippetIcon,
  TrashIcon,
  useHoverSelect,
  useScrollIntoView,
} from "./ui";

const TEMPLATES = [
  { name: "今日日期", keyword: ";date", content: "{date}" },
  { name: "当前时间", keyword: ";now", content: "{datetime}" },
  { name: "随机 UUID", keyword: ";uuid", content: "{uuid}" },
];

export default function SnippetsView({ query, config, keyRef, showSeq, notify, enterMode, focusSearch }: ViewProps) {
  const [items, setItems] = useState<Snippet[]>([]);
  const [sel, setSel] = useState(0);
  const [editing, setEditing] = useState<null | { id: number | null; name: string; keyword: string; content: string }>(
    null,
  );
  const [preview, setPreview] = useState("");
  const listRef = useRef<HTMLDivElement>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const loadSeq = useRef(0);
  const onHover = useHoverSelect(setSel);

  const load = useCallback(() => {
    const seq = ++loadSeq.current;
    api
      .snippetList(query)
      .then((list) => {
        if (loadSeq.current === seq) setItems(list);
      })
      .catch((e) => {
        if (loadSeq.current === seq) notify(errText(e));
      });
  }, [query, notify]);

  useEffect(() => {
    const t = setTimeout(load, 40);
    return () => {
      clearTimeout(t);
      loadSeq.current++;
    };
  }, [load, showSeq]);

  useEffect(() => setSel(0), [query, showSeq]);
  useEffect(() => {
    if (sel >= items.length && items.length > 0) setSel(items.length - 1);
  }, [items.length, sel]);
  useScrollIntoView(listRef, sel);

  const cur = items[sel];

  useEffect(() => {
    if (!cur) return setPreview("");
    let alive = true;
    api.snippetExpand(cur.content).then((s) => alive && setPreview(s)).catch(() => alive && setPreview(cur.content));
    return () => {
      alive = false;
    };
  }, [cur]);

  const fail = (e: unknown) => notify(errText(e));

  const paste = (s?: Snippet) => s && api.snippetPaste(s.id).catch(fail);
  const copy = async (s?: Snippet) => {
    if (!s) return;
    try {
      const text = await api.snippetExpand(s.content);
      await api.copyText(text);
      notify("已复制展开后的文本片段");
    } catch (e) {
      fail(e);
    }
  };
  const remove = (s?: Snippet) =>
    s &&
    api.snippetDelete(s.id).then(() => {
      notify("片段已删除");
      if (editing?.id === s.id) setEditing(null);
      load();
    }, fail);

  const startNew = (tpl?: { name: string; keyword: string; content: string }) => {
    setEditing({
      id: null,
      name: tpl?.name ?? "",
      keyword: tpl?.keyword ?? "",
      content: tpl?.content ?? "",
    });
    setTimeout(() => nameInputRef.current?.focus(), 20);
  };

  const startEdit = (s?: Snippet) => {
    if (!s) return;
    setEditing({ id: s.id, name: s.name, keyword: s.keyword, content: s.content });
    setTimeout(() => nameInputRef.current?.focus(), 20);
  };

  const submit = async () => {
    if (!editing) return;
    try {
      await api.snippetSave(editing.id, editing.name, editing.keyword, editing.content);
      notify(editing.id ? "片段已更新" : "片段已创建");
      setEditing(null);
      load();
      focusSearch();
    } catch (e) {
      fail(e);
    }
  };

  keyRef.current = (e) => {
    if (editing) {
      if (e.key === "Escape") {
        setEditing(null);
        focusSearch();
        return true;
      }
      if (e.key === "Enter" && e.ctrlKey) {
        void submit();
        return true;
      }
      return false;
    }
    const n = items.length;
    if (e.key === "ArrowDown") {
      setSel((s) => (n ? (s + 1) % n : 0));
      return true;
    }
    if (e.key === "ArrowUp") {
      setSel((s) => (n ? (s - 1 + n) % n : 0));
      return true;
    }
    if (e.key === "Enter") {
      if (e.shiftKey) copy(cur);
      else paste(cur);
      return true;
    }
    if (e.altKey && /^[1-9]$/.test(e.key)) {
      paste(items[Number(e.key) - 1]);
      return true;
    }
    if (e.ctrlKey && e.key.toLowerCase() === "n") {
      startNew();
      return true;
    }
    if (e.ctrlKey && e.key.toLowerCase() === "e" && cur) {
      startEdit(cur);
      return true;
    }
    if (e.ctrlKey && e.key.toLowerCase() === "c" && cur) {
      const inp = e.currentTarget;
      if (inp.selectionStart !== inp.selectionEnd) return false;
      copy(cur);
      return true;
    }
    if (e.ctrlKey && (e.key.toLowerCase() === "d" || e.key === "Delete") && cur) {
      remove(cur);
      return true;
    }
    return false;
  };

  return (
    <div className="view">
      <div className="subbar">
        <span className="status-pill">
          <span className={`dot${config.snippet_expand_enabled ? " green" : ""}`} />
          {config.snippet_expand_enabled ? "全局缩写自动展开已开启（建议用 ; 或 : 开头）" : "全局自动展开已关闭（仅搜索粘贴）"}
        </span>
        {!editing && (
          <button type="button" className="link-pill primary-pill" onClick={() => startNew()}>
            <PlusIcon size={13} />
            <span>新建片段</span>
          </button>
        )}
      </div>

      <div className="split-body clip-split">
        <div className="list-pane" ref={listRef}>
          {items.length === 0 && (
            <div className="empty-list">
              <div>{query ? "没有匹配的文本片段" : "还没有文本片段"}</div>
              {!query && !editing && (
                <div className="tpl-row">
                  {TEMPLATES.map((t) => (
                    <button key={t.name} type="button" className="link-pill" onClick={() => startNew(t)}>
                      + {t.name} ({t.keyword})
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
          {items.map((s, i) => (
            <div
              key={s.id}
              data-idx={i}
              className={`clip-row${i === sel ? " selected" : ""}`}
              onMouseMove={(e) => !editing && i !== sel && onHover(i, e)}
              onClick={() => {
                if (!editing) setSel(i);
              }}
              onDoubleClick={() => {
                if (!editing) paste(s);
              }}
            >
              <span className="clip-badge sq tone-indigo">
                <SnippetIcon size={15} />
              </span>
              <div className="clip-row-main">
                <div className="row-title">
                  <span className="row-title-text">
                    <HighlightText text={s.name} query={query} />
                  </span>
                  {s.keyword && <span className="cmd-trigger mono">{s.keyword}</span>}
                </div>
                <div className="clip-row-meta">
                  <span>{s.content.replace(/\s+/g, " ").slice(0, 60)}</span>
                </div>
              </div>
              {!editing && i < 9 && <kbd className="row-kbd">Alt+{i + 1}</kbd>}
            </div>
          ))}
        </div>

        <div className="preview-pane">
          {editing ? (
            <div
              className="snip-editor"
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  setEditing(null);
                  focusSearch();
                } else if (e.key === "Enter" && e.ctrlKey) {
                  e.preventDefault();
                  e.stopPropagation();
                  submit();
                }
              }}
            >
              <div className="pv-header">
                <span className="pv-pill tone-indigo">{editing.id ? "编辑片段" : "新建片段"}</span>
                <span className="pv-title">支持动态变量 {"{date}"} {"{time}"} {"{datetime}"} {"{uuid}"} {"{clipboard}"}</span>
              </div>
              <div className="snip-form">
                <div className="snip-row-2">
                  <input
                    ref={nameInputRef}
                    placeholder="片段名称（如：常用邮箱）"
                    value={editing.name}
                    onChange={(e) => setEditing({ ...editing, name: e.target.value })}
                  />
                  <input
                    className="mono"
                    placeholder="自动展开缩写（如 ;mail）"
                    value={editing.keyword}
                    onChange={(e) => setEditing({ ...editing, keyword: e.target.value })}
                  />
                </div>
                <textarea
                  className="mono"
                  placeholder="输入片段正文，可插入 {date}、{time}、{datetime}、{timestamp}、{uuid}、{clipboard}"
                  value={editing.content}
                  onChange={(e) => setEditing({ ...editing, content: e.target.value })}
                />
                <div className="snip-vars">
                  {["{date}", "{time}", "{datetime}", "{uuid}", "{clipboard}"].map((v) => (
                    <button
                      key={v}
                      type="button"
                      className="chip-mini mono"
                      onClick={() => setEditing({ ...editing, content: editing.content + v })}
                    >
                      +{v}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          ) : cur ? (
            <>
              <div className="pv-header">
                <span className="pv-pill tone-indigo">文本片段</span>
                <span className="pv-title">{cur.name}</span>
                <div className="pv-tools">
                  <button type="button" className="mini-btn" title="粘贴 (Enter)" onClick={() => paste(cur)}>
                    <PasteIcon size={14} />
                  </button>
                  <button type="button" className="mini-btn" title="复制 (Ctrl+C)" onClick={() => copy(cur)}>
                    <CopyIcon size={14} />
                  </button>
                  <button type="button" className="mini-btn" title="编辑 (Ctrl+E)" onClick={() => startEdit(cur)}>
                    <SnippetIcon size={14} />
                  </button>
                  <button type="button" className="mini-btn danger" title="删除 (Ctrl+D)" onClick={() => remove(cur)}>
                    <TrashIcon size={14} />
                  </button>
                </div>
              </div>
              <div className="pv-body clip-pv-body">
                {cur.keyword && (
                  <div className="pv-meta-table compact" style={{ marginTop: 0 }}>
                    <div className="pv-meta-row">
                      <span>自动展开缩写</span>
                      <span className="mono">{cur.keyword}</span>
                    </div>
                  </div>
                )}
                <div className="sec-header" style={{ paddingLeft: 2 }}>展开后预览</div>
                <pre className="clip-pre">{preview}</pre>
                {preview !== cur.content && (
                  <>
                    <div className="sec-header" style={{ paddingLeft: 2 }}>原始模板</div>
                    <pre className="clip-pre muted-pre">{cur.content}</pre>
                  </>
                )}
              </div>
              <div className="pv-foot">
                <span>更新于 {timeAgo(cur.updated_at)}</span>
                <span>{cur.content.length} 字符</span>
              </div>
            </>
          ) : (
            <div className="empty-preview preview-pane">
              <div className="empty-orb tone-indigo">
                <SnippetIcon size={26} />
              </div>
              <div className="empty-title">快捷文本片段（Snippets）</div>
              <div className="empty-sub">保存常用模板、回复话术与命令；支持 {"{date}"} / {"{clipboard}"} 动态变量与全局缩写自动展开</div>
              <button type="button" className="pv-cta" onClick={() => startNew()}>
                新建第一个片段
              </button>
            </div>
          )}
        </div>
      </div>

      <ActionDock
        left={<span className="status-pill">{editing ? "保存或取消后可切换片段" : `共 ${items.length} 个片段 · 单击预览 / 双击粘贴`}</span>}
        actions={
          editing
            ? [
                { keycap: "Ctrl+↵", label: "保存片段", primary: true, onClick: submit },
                {
                  keycap: "Esc",
                  label: "取消编辑",
                  onClick: () => {
                    setEditing(null);
                    focusSearch();
                  },
                },
              ]
            : [
                { keycap: "Ctrl+N", label: "新建", onClick: () => startNew() },
                { keycap: "Ctrl+E", label: "编辑", onClick: cur ? () => startEdit(cur) : undefined },
                { keycap: "Ctrl+C", label: "复制", onClick: cur ? () => copy(cur) : undefined },
                { keycap: "Ctrl+D", label: "删除", onClick: cur ? () => remove(cur) : undefined },
                { keycap: "↵", label: "展开并粘贴", primary: true, onClick: cur ? () => paste(cur) : undefined },
                {
                  keycap: "Esc",
                  label: query ? "清空" : "返回",
                  onClick: () => (query ? enterMode("snippets", "") : enterMode("search")),
                },
              ]
        }
      />
    </div>
  );
}
