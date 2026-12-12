import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, errText } from "./api";
import type { ShellInfo, ShellOutput } from "./api";
import type { ViewProps } from "./Launcher";
import { ActionDock, CopyIcon, FolderIcon, PasteIcon, TerminalIcon, TrashIcon } from "./ui";

const HIST_KEY = "pipe.shell.history";
const HIST_DISABLED_KEY = "pipe.shell.history.disabled";

function historyDisabled(): boolean {
  try {
    return localStorage.getItem(HIST_DISABLED_KEY) === "true";
  } catch {
    return false;
  }
}

interface HistItem {
  cmd: string;
  shell: string;
  ts: number;
}

function loadHistory(): HistItem[] {
  try {
    const raw = localStorage.getItem(HIST_KEY);
    return raw ? (JSON.parse(raw) as HistItem[]) : [];
  } catch {
    return [];
  }
}

function saveHistory(items: HistItem[]) {
  try {
    localStorage.setItem(HIST_KEY, JSON.stringify(items.slice(0, 25)));
  } catch {
    // ignore storage quota errors
  }
}

export default function ShellView({ query, config, keyRef, notify, enterMode }: ViewProps) {
  const [shells, setShells] = useState<ShellInfo[]>([]);
  const [shell, setShell] = useState<string>(config.default_shell || "sh");
  const [cwd, setCwd] = useState<string>(config.shell_cwd || "");
  const [running, setRunning] = useState(false);
  const [runningCmd, setRunningCmd] = useState("");
  const [out, setOut] = useState<ShellOutput | null>(null);
  const [err, setErr] = useState<string>("");
  const [history, setHistory] = useState<HistItem[]>(() => loadHistory());
  const [historyOff, setHistoryOff] = useState(historyDisabled);
  const [privateOnce, setPrivateOnce] = useState(false);
  const [sel, setSel] = useState(0);
  const runningRef = useRef(false);
  runningRef.current = running;

  useEffect(() => {
    return () => {
      if (runningRef.current) {
        void api.cancelShell().catch(() => {});
      }
    };
  }, []);

  useEffect(() => {
    api
      .listShells()
      .then((list) => {
        setShells(list);
        const pref = list.find((s) => s.id === config.default_shell && s.available);
        const fallback = list.find((s) => s.available);
        setShell((pref ?? fallback)?.id ?? "powershell");
      })
      .catch(() => {});
  }, [config.default_shell]);

  useEffect(() => {
    setCwd(config.shell_cwd || "");
  }, [config.shell_cwd]);

  const availableShells = useMemo(() => shells.filter((s) => s.available), [shells]);

  const pickShell = useCallback(
    (id: string) => {
      setShell(id);
      if (config.default_shell !== id) {
        api.updateConfig({ default_shell: id }).catch((e) => notify(errText(e)));
      }
    },
    [config.default_shell, notify],
  );

  const cycleShell = useCallback(() => {
    if (availableShells.length < 2) return;
    const idx = availableShells.findIndex((s) => s.id === shell);
    const next = availableShells[(idx + 1) % availableShells.length];
    pickShell(next.id);
    notify(`已切换终端：${next.name}`);
  }, [availableShells, shell, pickShell, notify]);

  const pushHist = useCallback((cmd: string, sh: string) => {
    setPrivateOnce(false);
    if (historyOff || privateOnce) return;
    setHistory((prev) => {
      const next = [{ cmd, shell: sh, ts: Date.now() }, ...prev.filter((x) => x.cmd !== cmd)].slice(0, 25);
      saveHistory(next);
      return next;
    });
  }, [historyOff, privateOnce]);

  const execInline = useCallback(
    (rawCmd: string, targetShell = shell) => {
      const c = rawCmd.trim();
      if (!c || runningRef.current) return;
      runningRef.current = true;
      setRunning(true);
      setRunningCmd(c);
      setOut(null);
      setErr("");
      pushHist(c, targetShell);
      api
        .runShell(c, targetShell, cwd)
        .then((res) => setOut(res))
        .catch((e) => setErr(errText(e)))
        .finally(() => {
          runningRef.current = false;
          setRunning(false);
        });
    },
    [shell, cwd, pushHist],
  );

  const execExternal = useCallback(
    (rawCmd: string) => {
      const c = rawCmd.trim();
      if (c) pushHist(c, shell);
      api.openShellTerminal(c, shell, cwd).catch((e) => notify(errText(e)));
    },
    [shell, cwd, pushHist, notify],
  );

  const stop = useCallback(() => {
    api.cancelShell().then((ok) => {
      if (ok) notify("正在终止命令");
    }).catch((e) => notify(errText(e)));
  }, [notify]);

  // Allow Ctrl+C anywhere inside ShellView while a command is running (unless copying selected text).
  useEffect(() => {
    if (!running) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (e.ctrlKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "c") {
        if (!window.getSelection()?.toString()) {
          e.preventDefault();
          stop();
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [running, stop]);

  const filteredHist = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return history;
    return history.filter((h) => h.cmd.toLowerCase().includes(q));
  }, [history, query]);

  useEffect(() => {
    setSel(0);
  }, [query]);

  const combinedOut = useMemo(() => {
    if (!out) return "";
    return [out.stdout, out.stderr].filter(Boolean).join("\n");
  }, [out]);

  const copyOut = () => {
    if (!combinedOut) return;
    api.copyText(combinedOut).then(() => notify("已复制终端输出"), (e) => notify(errText(e)));
  };

  const pasteOut = () => {
    if (!combinedOut) return;
    api.pasteText(combinedOut).catch((e) => notify(errText(e)));
  };

  keyRef.current = (e) => {
    if (e.key === "Tab") {
      cycleShell();
      return true;
    }
    if (running && (e.key === "Escape" || (e.ctrlKey && e.key.toLowerCase() === "c"))) {
      stop();
      return true;
    }
    if (e.key === "Enter") {
      if (e.ctrlKey) {
        execExternal(query || filteredHist[sel]?.cmd || "");
        return true;
      }
      if (query.trim()) {
        execInline(query);
      } else if (filteredHist[sel]) {
        const h = filteredHist[sel];
        enterMode("shell", h.cmd);
        execInline(h.cmd, shell);
      }
      return true;
    }
    if (!running && filteredHist.length > 0) {
      if (e.key === "ArrowDown") {
        if (out || err) {
          setOut(null);
          setErr("");
          setSel(0);
        } else {
          setSel((s) => (s + 1) % filteredHist.length);
        }
        return true;
      }
      if (e.key === "ArrowUp") {
        if (out || err) {
          setOut(null);
          setErr("");
          setSel(0);
        } else {
          setSel((s) => (s - 1 + filteredHist.length) % filteredHist.length);
        }
        return true;
      }
    }
    return false;
  };

  const showConsole = running || !!out || !!err;

  return (
    <div className="view">
      <div className="subbar">
        <div className="pill-tabs">
          {shells.map((s) => (
            <button
              key={s.id}
              type="button"
              disabled={!s.available}
              className={`pill-tab${shell === s.id ? " active" : ""}`}
              title={s.available ? `${s.name} (${s.bin})` : `本机未检测到 ${s.bin}`}
              onClick={() => pickShell(s.id)}
            >
              <span>{s.name}</span>
            </button>
          ))}
        </div>

        <div className="sh-cwd-box" title="执行工作目录（修改后自动生效）">
          <FolderIcon size={13} />
          <input
            className="sh-cwd-input mono"
            value={cwd}
            placeholder="工作目录"
            onChange={(e) => setCwd(e.target.value)}
            onBlur={() => {
              const trimmed = cwd.trim();
              if (trimmed !== config.shell_cwd) {
                api.updateConfig({ shell_cwd: trimmed }).catch((e) => notify(errText(e)));
              }
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.currentTarget.blur();
                return;
              }
              e.stopPropagation();
              if (e.key === "Enter") e.currentTarget.blur();
            }}
          />
        </div>
      </div>

      <div className="subbar">
        <label title="关闭后不再记录新命令，已有历史可手动删除">
          <input type="checkbox" checked={!historyOff} onChange={(e) => {
            const disabled = !e.target.checked;
            try {
              localStorage.setItem(HIST_DISABLED_KEY, String(disabled));
              setHistoryOff(disabled);
            } catch {
              notify("无法保存历史记录设置");
            }
          }} /> 记录命令历史
        </label>
        <label title="下一条命令不会保存到历史记录">
          <input type="checkbox" checked={privateOnce} onChange={(e) => setPrivateOnce(e.target.checked)} /> 下一次不记录
        </label>
      </div>

      <div className="sh-body">
        {showConsole ? (
          <div className="sh-console">
            <div className="dev-out-head">
              <div className="sh-console-meta">
                {running ? (
                  <>
                    <span className="dot amber" />
                    <span>正在执行 ({shell})：</span>
                    <code className="mono">{runningCmd}</code>
                  </>
                ) : err ? (
                  <span className="err-txt">执行失败</span>
                ) : (
                  <>
                    <span className={out?.exit_code === 0 ? "ok-txt" : "err-txt"}>
                      {out?.exit_code === 0 ? "✓ 退出码 0" : `✕ 退出码 ${out?.exit_code}`}
                    </span>
                    <span className="status-sep">·</span>
                    <span>{out?.shell}</span>
                    <span className="status-sep">·</span>
                    <span className="tabular">{out?.duration_ms} ms</span>
                    {out?.truncated && <span className="ready-tag warn">已截断（512 KB）</span>}
                  </>
                )}
              </div>
              <div className="ts-card-tools">
                {running ? (
                  <button type="button" className="chip-mini danger-chip" onClick={stop}>
                    终止运行 (Ctrl+C)
                  </button>
                ) : (
                  <>
                    {err.includes("已有命令正在运行") && (
                      <button
                        type="button"
                        className="chip-mini danger-chip"
                        onClick={() => {
                          api
                            .cancelShell()
                            .then(() => {
                              setErr("");
                              notify("已终止后台命令，可重新执行");
                            })
                            .catch((e) => notify(errText(e)));
                        }}
                      >
                        终止后台命令
                      </button>
                    )}
                    {combinedOut && (
                      <>
                        <button type="button" className="mini-btn" title="复制输出" onClick={copyOut}>
                          <CopyIcon size={13} />
                        </button>
                        <button type="button" className="mini-btn" title="粘贴输出回原窗口" onClick={pasteOut}>
                          <PasteIcon size={13} />
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      className="chip-mini"
                      onClick={() => {
                        setOut(null);
                        setErr("");
                      }}
                    >
                      返回历史
                    </button>
                  </>
                )}
              </div>
            </div>
            <pre className="sh-pre mono">
              {running ? (
                "正在运行命令，请稍候…"
              ) : err ? (
                <span className="err-txt">{err}</span>
              ) : (
                <>
                  {out?.stdout}
                  {out?.stdout && out?.stderr ? "\n" : ""}
                  {out?.stderr && <span className="err-txt">{out.stderr}</span>}
                  {!out?.stdout && !out?.stderr && <span className="sh-muted">（无输出内容）</span>}
                </>
              )}
            </pre>
          </div>
        ) : filteredHist.length > 0 ? (
          <div className="list-pane" style={{ borderRight: "none", flex: 1 }}>
            <div className="sh-hist-head">
              <span className="sec-header" style={{ padding: 0 }}>最近执行命令</span>
              <button
                type="button"
                className="mini-btn danger"
                title="清空命令历史"
                onClick={() => {
                  setHistory([]);
                  saveHistory([]);
                }}
              >
                <TrashIcon size={13} />
              </button>
            </div>
            {filteredHist.map((h, i) => (
              <div
                key={h.cmd + h.ts}
                className={`row-item${i === sel ? " selected" : ""}`}
                onMouseMove={() => i !== sel && setSel(i)}
                onClick={() => {
                  setSel(i);
                  enterMode("shell", h.cmd);
                }}
                onDoubleClick={() => {
                  enterMode("shell", h.cmd);
                  execInline(h.cmd, shell);
                }}
                title="单击填入命令行，双击或按 Enter 执行"
              >
                <div className="row-icon sq">
                  <TerminalIcon size={15} />
                </div>
                <div className="row-text">
                  <div className="row-title">
                    <span className="row-title-text mono">{h.cmd}</span>
                  </div>
                </div>
                <div className="row-right">
                  <span className="cmd-trigger mono">{h.shell}</span>
                  <button type="button" className="mini-btn danger" title="删除这条历史" aria-label={`删除历史：${h.cmd}`} onClick={(e) => {
                    e.stopPropagation();
                    setHistory((prev) => {
                      const next = prev.filter((item) => item !== h);
                      saveHistory(next);
                      return next;
                    });
                    setSel((current) => Math.max(0, Math.min(current, filteredHist.length - 2)));
                  }}>
                    <TrashIcon size={13} />
                  </button>
                  <button
                    type="button"
                    className="chip-mini"
                    title="立即执行该命令"
                    onClick={(e) => {
                      e.stopPropagation();
                      enterMode("shell", h.cmd);
                      execInline(h.cmd, shell);
                    }}
                  >
                    运行
                  </button>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className="sh-empty">
            <div className="row-icon sq" style={{ width: 42, height: 42, borderRadius: 10 }}>
              <TerminalIcon size={20} />
            </div>
            <div className="empty-title">Shell 终端命令</div>
            <div className="empty-sub">
              在上方输入命令（如 <code>ls -la</code>、<code>git status</code>、<code>ipconfig</code>），按{" "}
              <code>Enter</code> 内联执行并查看输出，或按 <code>Ctrl+Enter</code> 打开外部独立终端窗口。
            </div>
          </div>
        )}
      </div>

      <ActionDock
        left={
          <span className="status-pill">
            当前终端：<strong>{shells.find((s) => s.id === shell)?.name ?? shell}</strong>
            {!showConsole && filteredHist.length > 0 && <span className="status-sep">· 单击填入 / 双击执行</span>}
          </span>
        }
        actions={[
          { keycap: "Tab", label: "切换终端", onClick: cycleShell },
          {
            keycap: "Ctrl+↵",
            label: "外部终端",
            onClick: () => execExternal(query.trim() || filteredHist[sel]?.cmd || ""),
          },
          running
            ? { keycap: "Ctrl+C", label: "终止运行", primary: true, onClick: stop }
            : {
                keycap: "↵",
                label: "内联执行",
                primary: true,
                onClick:
                  query.trim() || filteredHist[sel]
                    ? () => execInline(query.trim() || filteredHist[sel]?.cmd || "")
                    : undefined,
              },
          {
            keycap: "Esc",
            label: running ? "终止运行" : query ? "清空" : "返回",
            onClick: () => (running ? stop() : query ? enterMode("shell", "") : enterMode("search")),
          },
        ]}
      />
    </div>
  );
}
