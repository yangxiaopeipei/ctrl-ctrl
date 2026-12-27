import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { AI_MODES, aiModels, aiTest, api, errText, magpieBaseUrl, PROVIDER_META } from "./api";
import type { AiProvider, AiTranslateService, Config } from "./api";
import { ProviderIcon } from "./ProviderIcon";
import { XIcon } from "./ui";

export const AI_PROVIDER_PRESETS: { name: string; base_url: string }[] = [
  { name: "Magpie 网关", base_url: "http://127.0.0.1:3425/v1" },
  { name: "OpenAI", base_url: "https://api.openai.com/v1" },
  { name: "DeepSeek", base_url: "https://api.deepseek.com/v1" },
  { name: "通义千问", base_url: "https://dashscope.aliyuncs.com/compatible-mode/v1" },
  { name: "Gemini", base_url: "https://generativelanguage.googleapis.com/v1beta/openai" },
  { name: "Ollama（本地）", base_url: "http://localhost:11434/v1" },
  { name: "自定义", base_url: "" },
];

const PROMPT_TEMPLATES: { label: string; system: string; prompt: string }[] = [
  {
    label: "精准纯译文",
    system: "你是一位精通多国语言的资深翻译官，译文准确、自然、地道，保留原文段落与格式。",
    prompt: "请将以下 {fromLang} 文本翻译为 {toLang}，仅输出最终译文，不要附加任何解释或前缀：\n\n{text}",
  },
  {
    label: "双语与词汇解析",
    system: "你是一位精通中英文的语言教练，擅长给出地道译文并提炼核心词汇。",
    prompt: "请将以下 {fromLang} 文本翻译为 {toLang}，并在译文下方简要解释 1–3 个核心词汇或表达：\n\n{text}",
  },
  {
    label: "技术文档",
    system: "你是一位资深软件工程技术文档翻译专家，准确使用标准术语，保留代码、命令与标识符不翻译。",
    prompt: "请将以下技术内容从 {fromLang} 翻译为 {toLang}，直接输出译文：\n\n{text}",
  },
];

function ModalShell({
  title,
  icon,
  onClose,
  footerLeft,
  footerRight,
  children,
}: {
  title: string;
  icon?: ReactNode;
  onClose: () => void;
  footerLeft?: ReactNode;
  footerRight?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div
      className="s-modal-backdrop"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="s-modal" role="dialog" aria-modal="true" aria-label={title}>
        <div className="s-modal-head">
          <div className="s-modal-title">
            {icon}
            <span>{title}</span>
          </div>
          <button type="button" className="s-modal-close" aria-label="关闭弹窗" onClick={onClose}>
            <XIcon size={14} />
          </button>
        </div>
        <div className="s-modal-body">{children}</div>
        <div className="s-modal-foot">
          <div className="s-modal-foot-left">{footerLeft}</div>
          <div className="s-modal-foot-right">{footerRight}</div>
        </div>
      </div>
    </div>
  );
}

interface AiProviderModalProps {
  initial: AiProvider | null;
  preset?: { name: string; base_url: string } | null;
  onClose: () => void;
  onSave: (provider: AiProvider) => void;
  onDelete?: (id: string) => void;
  onCacheModels: (providerId: string, models: string[]) => void;
}

export function AiProviderModal({
  initial,
  preset,
  onClose,
  onSave,
  onDelete,
  onCacheModels,
}: AiProviderModalProps) {
  const isNew = !initial;
  const [name, setName] = useState(initial?.name ?? preset?.name ?? "Magpie 网关");
  const [baseUrl, setBaseUrl] = useState(initial?.base_url ?? preset?.base_url ?? "http://127.0.0.1:3425/v1");
  const [apiKey, setApiKey] = useState(initial?.api_key ?? "");
  const [cachedModels, setCachedModels] = useState<string[] | null>(null);
  const [busy, setBusy] = useState<"" | "test" | "detect">("");
  const [status, setStatus] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    nameRef.current?.focus();
    if (isNew) nameRef.current?.select();
  }, [isNew]);

  const draftId = initial?.id ?? "";
  const canSave = Boolean(name.trim() && baseUrl.trim());

  const runTest = async () => {
    if (!baseUrl.trim()) return;
    setBusy("test");
    setStatus(null);
    try {
      const list = await aiModels({
        id: draftId || "preview",
        name: name.trim(),
        base_url: baseUrl.trim(),
        api_key: apiKey,
        model: "",
      });
      const deduped = Array.from(new Set(list.map((m) => m.trim()).filter(Boolean)));
      setCachedModels(deduped);
      if (draftId) onCacheModels(draftId, deduped);
      setStatus({
        kind: "ok",
        text: deduped.length
          ? `连接成功，共发现 ${deduped.length} 个可用模型`
          : "连接成功（未返回模型列表，可在使用处手动输入模型 ID）",
      });
    } catch (e) {
      setStatus({ kind: "err", text: errText(e) });
    } finally {
      setBusy("");
    }
  };

  const detectMagpie = async () => {
    setBusy("detect");
    setStatus(null);
    try {
      const url = await magpieBaseUrl();
      setName("Magpie 网关");
      setBaseUrl(url);
      setStatus({ kind: "ok", text: `已检测到本机 Magpie 网关（${url}）` });
    } catch (e) {
      setStatus({ kind: "err", text: errText(e) });
    } finally {
      setBusy("");
    }
  };

  const handleSave = () => {
    if (!canSave) return;
    const id = initial?.id ?? crypto.randomUUID();
    if (cachedModels) onCacheModels(id, cachedModels);
    onSave({
      id,
      name: name.trim(),
      base_url: baseUrl.trim(),
      api_key: apiKey,
      model: initial?.model ?? "",
    });
  };

  return (
    <ModalShell
      title={isNew ? "添加 AI 服务商" : "编辑 AI 服务商"}
      icon={<ProviderIcon provider="ai" hint={`${name} ${baseUrl}`} size={18} />}
      onClose={onClose}
      footerLeft={
        <>
          <button
            type="button"
            className="btn"
            disabled={!!busy || !baseUrl.trim()}
            onClick={() => void runTest()}
          >
            {busy === "test" ? "检测中…" : "测试连接"}
          </button>
          {!isNew && onDelete && (
            <button
              type="button"
              className="btn ghost danger"
              onClick={() => onDelete(initial.id)}
            >
              删除
            </button>
          )}
        </>
      }
      footerRight={
        <>
          <button type="button" className="btn" onClick={onClose}>
            取消
          </button>
          <button type="button" className="btn primary" disabled={!canSave} onClick={handleSave}>
            保存
          </button>
        </>
      }
    >
      {isNew && (
        <div className="s-field">
          <div className="s-field-head">
            <span className="s-field-label">快捷预设</span>
            <button
              type="button"
              className="s-link-btn"
              disabled={!!busy}
              onClick={() => void detectMagpie()}
            >
              {busy === "detect" ? "检测中…" : "检测本机 Magpie"}
            </button>
          </div>
          <div className="s-chip-row">
            {AI_PROVIDER_PRESETS.map((p) => (
              <button
                key={p.name}
                type="button"
                className={`s-chip${name === p.name && baseUrl === p.base_url ? " active" : ""}`}
                onClick={() => {
                  setName(p.name === "自定义" ? "" : p.name);
                  setBaseUrl(p.base_url);
                  setStatus(null);
                }}
              >
                {p.name}
              </button>
            ))}
          </div>
        </div>
      )}

      <label className="s-field">
        <span className="s-field-label">服务商名称</span>
        <input
          ref={nameRef}
          aria-label="服务商名称"
          placeholder="例如：Magpie 网关 / OpenAI / DeepSeek"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </label>

      <label className="s-field">
        <span className="s-field-label">Base URL</span>
        <input
          className="mono"
          aria-label="AI 服务 Base URL"
          placeholder="https://api.openai.com/v1"
          value={baseUrl}
          onChange={(e) => setBaseUrl(e.target.value)}
        />
        <span className="s-field-hint">OpenAI 兼容接口根地址（本机地址允许 HTTP，远程须使用 HTTPS）</span>
      </label>

      <label className="s-field">
        <span className="s-field-label">API Key</span>
        <input
          type="password"
          aria-label="AI 服务 API Key"
          placeholder="sk-…（本地服务或匿名 Magpie 网关可留空）"
          value={apiKey}
          onChange={(e) => setApiKey(e.target.value)}
        />
      </label>

      {status && (
        <div className={`s-modal-status ${status.kind}`} role="status">
          {status.text}
        </div>
      )}
    </ModalShell>
  );
}

interface AiTranslateModalProps {
  initial: AiTranslateService | null;
  providers: AiProvider[];
  modelLists: Record<string, string[]>;
  defaultName: string;
  onFetchModels: (provider: AiProvider, silent?: boolean) => Promise<string[] | undefined>;
  onClose: () => void;
  onSave: (service: AiTranslateService) => void;
  onDuplicate?: (service: AiTranslateService) => void;
  onDelete?: (id: string) => void;
  onManageProviders: () => void;
}

export function AiTranslateModal({
  initial,
  providers,
  modelLists,
  defaultName,
  onFetchModels,
  onClose,
  onSave,
  onDuplicate,
  onDelete,
  onManageProviders,
}: AiTranslateModalProps) {
  const isNew = !initial;
  const [name, setName] = useState(initial?.name ?? defaultName);
  const [providerId, setProviderId] = useState(initial?.provider_id ?? providers[0]?.id ?? "");
  const [model, setModel] = useState(initial?.model ?? "");
  const [mode, setMode] = useState(initial?.mode || "smart");
  const [systemPrompt, setSystemPrompt] = useState(initial?.system_prompt ?? "");
  const [customPrompt, setCustomPrompt] = useState(initial?.custom_prompt ?? "");
  const [manualModel, setManualModel] = useState(false);
  const [busy, setBusy] = useState<"" | "models" | "test">("");
  const [status, setStatus] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  const nameRef = useRef<HTMLInputElement>(null);
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const fetchedIdsRef = useRef<Set<string>>(new Set());

  const linkedProvider = providers.find((p) => p.id === providerId) ?? null;
  const availableModels = linkedProvider ? (modelLists[linkedProvider.id] ?? []) : [];

  useEffect(() => {
    nameRef.current?.focus();
    if (isNew) nameRef.current?.select();
  }, [isNew]);

  // Silently fetch /models once when opening or changing AI service so model dropdown is immediately ready.
  useEffect(() => {
    if (!linkedProvider || !linkedProvider.base_url.trim()) return;
    if ((modelLists[linkedProvider.id]?.length ?? 0) > 0) return;
    if (fetchedIdsRef.current.has(linkedProvider.id)) return;
    fetchedIdsRef.current.add(linkedProvider.id);
    setBusy("models");
    void onFetchModels(linkedProvider, true).finally(() => setBusy((b) => (b === "models" ? "" : b)));
  }, [linkedProvider, modelLists, onFetchModels]);

  const effectiveModel = model.trim() || linkedProvider?.model?.trim() || "";
  const canSave = Boolean(name.trim() && providerId && effectiveModel);

  const insertVariable = (token: string) => {
    const el = promptRef.current;
    if (!el) {
      setCustomPrompt((prev) => prev + token);
      return;
    }
    const start = el.selectionStart ?? customPrompt.length;
    const end = el.selectionEnd ?? customPrompt.length;
    const next = customPrompt.slice(0, start) + token + customPrompt.slice(end);
    setCustomPrompt(next);
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(start + token.length, start + token.length);
    });
  };

  const refreshModels = async () => {
    if (!linkedProvider) return;
    setBusy("models");
    setStatus(null);
    const list = await onFetchModels(linkedProvider, false);
    if (list && list.length > 0) {
      setManualModel(false);
      setStatus({ kind: "ok", text: `已获取 ${list.length} 个可用模型` });
    } else if (list) {
      setStatus({ kind: "ok", text: "未返回模型列表，可直接手动输入模型 ID" });
    }
    setBusy("");
  };

  const runTest = async () => {
    if (!linkedProvider || !effectiveModel) return;
    setBusy("test");
    setStatus(null);
    try {
      const msg = await aiTest({ ...linkedProvider, model: effectiveModel });
      setStatus({ kind: "ok", text: `${effectiveModel}：${msg || "连接成功"}` });
    } catch (e) {
      setStatus({ kind: "err", text: errText(e) });
    } finally {
      setBusy("");
    }
  };

  const buildDraft = (): AiTranslateService => ({
    id: initial?.id ?? crypto.randomUUID(),
    name: name.trim() || effectiveModel || "AI 翻译",
    provider_id: providerId,
    model: effectiveModel,
    mode: mode || "smart",
    system_prompt: systemPrompt,
    custom_prompt: customPrompt,
  });

  const showModelSelect = availableModels.length > 0 && !manualModel;

  return (
    <ModalShell
      title={isNew ? "添加 AI 翻译服务" : "编辑 AI 翻译服务"}
      icon={<ProviderIcon provider="ai" hint={`${name} ${linkedProvider?.name ?? ""} ${effectiveModel}`} size={18} />}
      onClose={onClose}
      footerLeft={
        <>
          <button
            type="button"
            className="btn"
            disabled={!!busy || !linkedProvider?.base_url.trim() || !effectiveModel}
            onClick={() => void runTest()}
          >
            {busy === "test" ? "测试中…" : "测试连接"}
          </button>
          {!isNew && onDuplicate && (
            <button
              type="button"
              className="btn ghost"
              onClick={() => onDuplicate(buildDraft())}
            >
              复制
            </button>
          )}
          {!isNew && onDelete && (
            <button
              type="button"
              className="btn ghost danger"
              onClick={() => onDelete(initial.id)}
            >
              删除
            </button>
          )}
        </>
      }
      footerRight={
        <>
          <button type="button" className="btn" onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={!canSave}
            onClick={() => onSave(buildDraft())}
          >
            保存
          </button>
        </>
      }
    >
      <label className="s-field">
        <span className="s-field-label">名称</span>
        <input
          ref={nameRef}
          aria-label="AI 翻译名称"
          placeholder="例如：Gemini 快译 / Claude 精译 / DeepSeek 技术"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <span className="s-field-hint">显示在翻译列表、翻译浮窗与截图翻译中的服务名，随时可修改</span>
      </label>

      <div className="s-field">
        <div className="s-field-head">
          <span className="s-field-label">AI 服务</span>
          <button type="button" className="s-link-btn" onClick={onManageProviders}>
            管理 AI 服务 →
          </button>
        </div>
        {providers.length === 0 ? (
          <div className="s-modal-empty">
            <span>尚未配置 AI 服务商，请先添加 OpenAI / DeepSeek / Magpie 等服务连接。</span>
            <button type="button" className="btn" onClick={onManageProviders}>
              去添加 AI 服务
            </button>
          </div>
        ) : (
          <select
            aria-label="所属 AI 服务"
            value={providerId}
            onChange={(e) => {
              setProviderId(e.target.value);
              setStatus(null);
            }}
          >
            <option value="">请选择 AI 服务</option>
            {providerId && !linkedProvider && <option value={providerId}>服务商不可用</option>}
            {providers.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name || "未命名服务商"}
              </option>
            ))}
          </select>
        )}
      </div>

      <div className="s-field">
        <div className="s-field-head">
          <span className="s-field-label">模型</span>
          <div className="s-field-actions">
            {manualModel && availableModels.length > 0 && (
              <button type="button" className="s-link-btn" onClick={() => setManualModel(false)}>
                从列表选择
              </button>
            )}
            {linkedProvider && (
              <button
                type="button"
                className="s-link-btn"
                disabled={busy === "models"}
                onClick={() => void refreshModels()}
              >
                {busy === "models" ? "获取中…" : availableModels.length > 0 ? "刷新模型" : "获取模型"}
              </button>
            )}
          </div>
        </div>
        {showModelSelect ? (
          <select
            className="mono"
            aria-label="翻译模型"
            value={model}
            onChange={(e) => {
              if (e.target.value === "__manual__") setManualModel(true);
              else setModel(e.target.value);
            }}
          >
            <option value="">请选择模型</option>
            {model && !availableModels.includes(model) && <option value={model}>{model}（当前）</option>}
            {availableModels.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
            <option value="__manual__">手动输入模型…</option>
          </select>
        ) : (
          <input
            className="mono"
            aria-label="翻译模型"
            placeholder="输入或获取模型 ID，例如 gemini-2.5-flash"
            value={model}
            onChange={(e) => setModel(e.target.value)}
          />
        )}
      </div>

      <div className="s-field">
        <span className="s-field-label">翻译模式</span>
        <div className="s-chip-row" role="radiogroup" aria-label="翻译模式">
          {Object.entries(AI_MODES).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="radio"
              aria-checked={mode === id}
              className={`s-chip${mode === id ? " active" : ""}`}
              onClick={() => setMode(id)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {mode === "custom" && (
        <>
          <label className="s-field">
            <span className="s-field-label">角色描述（System Prompt，可选）</span>
            <textarea
              rows={2}
              aria-label="角色描述"
              placeholder="例如：你是一位精通中英文的技术文档翻译专家，译文准确地道、保留专业术语。"
              value={systemPrompt}
              onChange={(e) => setSystemPrompt(e.target.value)}
            />
          </label>

          <div className="s-field">
            <div className="s-field-head">
              <span className="s-field-label">Prompt 提示词</span>
              <div className="s-field-actions">
                {PROMPT_TEMPLATES.map((tpl) => (
                  <button
                    key={tpl.label}
                    type="button"
                    className="s-link-btn"
                    onClick={() => {
                      setSystemPrompt(tpl.system);
                      setCustomPrompt(tpl.prompt);
                    }}
                  >
                    套用「{tpl.label}」
                  </button>
                ))}
              </div>
            </div>
            <textarea
              ref={promptRef}
              rows={4}
              aria-label="Prompt 提示词"
              placeholder={"请将以下 {fromLang} 文本翻译为 {toLang}，仅输出译文：\n\n{text}"}
              value={customPrompt}
              onChange={(e) => setCustomPrompt(e.target.value)}
            />
            <div className="s-var-bar">
              <span className="s-field-hint">支持变量（点击插入）：</span>
              {(["{text}", "{fromLang}", "{toLang}"] as const).map((token) => (
                <button
                  key={token}
                  type="button"
                  className="s-var-chip mono"
                  onClick={() => insertVariable(token)}
                >
                  {token}
                </button>
              ))}
            </div>
          </div>
        </>
      )}

      {status && (
        <div className={`s-modal-status ${status.kind}`} role="status">
          {status.text}
        </div>
      )}
    </ModalShell>
  );
}

interface TraditionalTranslateModalProps {
  provider: string;
  cfg: Config;
  onClose: () => void;
  onSave: (patch: Partial<Config>) => void;
}

export function TraditionalTranslateModal({
  provider,
  cfg,
  onClose,
  onSave,
}: TraditionalTranslateModalProps) {
  const meta = PROVIDER_META[provider] ?? { name: provider, short: provider, color: "#6366f1" };
  const [googleBase, setGoogleBase] = useState(cfg.google_base ?? "");
  const [baiduAppid, setBaiduAppid] = useState(cfg.baidu_appid ?? "");
  const [baiduKey, setBaiduKey] = useState(cfg.baidu_key ?? "");
  const [youdaoKey, setYoudaoKey] = useState(cfg.youdao_key ?? "");
  const [youdaoSecret, setYoudaoSecret] = useState(cfg.youdao_secret ?? "");
  const [deeplKey, setDeeplKey] = useState(cfg.deepl_key ?? "");
  const [deeplxUrl, setDeeplxUrl] = useState(cfg.deeplx_url ?? "");
  const [deeplxToken, setDeeplxToken] = useState(cfg.deeplx_token ?? "");
  const [volcAk, setVolcAk] = useState(cfg.volcengine_access_key ?? "");
  const [volcSk, setVolcSk] = useState(cfg.volcengine_secret_key ?? "");

  const handleSave = () => {
    switch (provider) {
      case "google":
        onSave({ google_base: googleBase.trim() });
        break;
      case "baidu":
        onSave({ baidu_appid: baiduAppid.trim(), baidu_key: baiduKey });
        break;
      case "youdao":
        onSave({ youdao_key: youdaoKey.trim(), youdao_secret: youdaoSecret });
        break;
      case "deepl":
        onSave({ deepl_key: deeplKey });
        break;
      case "deeplx":
        onSave({ deeplx_url: deeplxUrl.trim(), deeplx_token: deeplxToken });
        break;
      case "volcengine":
        onSave({ volcengine_access_key: volcAk.trim(), volcengine_secret_key: volcSk });
        break;
      default:
        onClose();
    }
  };

  return (
    <ModalShell
      title={`配置 ${meta.name}`}
      icon={<ProviderIcon provider={provider} size={18} />}
      onClose={onClose}
      footerRight={
        <>
          <button type="button" className="btn" onClick={onClose}>
            取消
          </button>
          <button type="button" className="btn primary" onClick={handleSave}>
            保存
          </button>
        </>
      }
    >
      {provider === "google" && (
        <label className="s-field">
          <span className="s-field-label">Google 翻译接口地址（可选）</span>
          <input
            className="mono"
            placeholder="https://translate.googleapis.com"
            value={googleBase}
            onChange={(e) => setGoogleBase(e.target.value)}
          />
          <span className="s-field-hint">留空使用官方默认地址。远程反代须使用 HTTPS，不得含凭据、查询参数或片段。</span>
        </label>
      )}

      {provider === "baidu" && (
        <>
          <label className="s-field">
            <div className="s-field-head">
              <span className="s-field-label">APP ID</span>
              <button
                type="button"
                className="s-link-btn"
                onClick={() => void api.openUrl("https://fanyi-api.baidu.com/")}
              >
                前往百度翻译开放平台申请 ↗
              </button>
            </div>
            <input value={baiduAppid} onChange={(e) => setBaiduAppid(e.target.value)} />
          </label>
          <label className="s-field">
            <span className="s-field-label">密钥</span>
            <input type="password" value={baiduKey} onChange={(e) => setBaiduKey(e.target.value)} />
          </label>
        </>
      )}

      {provider === "youdao" && (
        <>
          <label className="s-field">
            <div className="s-field-head">
              <span className="s-field-label">应用 ID</span>
              <button
                type="button"
                className="s-link-btn"
                onClick={() => void api.openUrl("https://ai.youdao.com/")}
              >
                前往有道智云申请 ↗
              </button>
            </div>
            <input value={youdaoKey} onChange={(e) => setYoudaoKey(e.target.value)} />
          </label>
          <label className="s-field">
            <span className="s-field-label">应用密钥</span>
            <input type="password" value={youdaoSecret} onChange={(e) => setYoudaoSecret(e.target.value)} />
          </label>
        </>
      )}

      {provider === "deepl" && (
        <label className="s-field">
          <span className="s-field-label">DeepL API Key</span>
          <input type="password" value={deeplKey} onChange={(e) => setDeeplKey(e.target.value)} />
          <span className="s-field-hint">免费版 Key 以 :fx 结尾，自动匹配免费端点。</span>
        </label>
      )}

      {provider === "deeplx" && (
        <>
          <label className="s-field">
            <span className="s-field-label">DeepLX 接口地址</span>
            <input
              className="mono"
              placeholder="http://127.0.0.1:1188/translate"
              value={deeplxUrl}
              onChange={(e) => setDeeplxUrl(e.target.value)}
            />
            <span className="s-field-hint">远程接口须使用 HTTPS，本地地址可使用 HTTP。</span>
          </label>
          <label className="s-field">
            <span className="s-field-label">访问令牌（可选）</span>
            <input
              type="password"
              placeholder="留空则不发送 Bearer 令牌"
              value={deeplxToken}
              onChange={(e) => setDeeplxToken(e.target.value)}
            />
          </label>
        </>
      )}

      {provider === "volcengine" && (
        <>
          <label className="s-field">
            <div className="s-field-head">
              <span className="s-field-label">AccessKey ID</span>
              <button
                type="button"
                className="s-link-btn"
                onClick={() => void api.openUrl("https://console.volcengine.com/iam/keymanage/")}
              >
                前往火山引擎获取（每月 200 万字符免费）↗
              </button>
            </div>
            <input value={volcAk} onChange={(e) => setVolcAk(e.target.value)} />
          </label>
          <label className="s-field">
            <span className="s-field-label">Secret Access Key</span>
            <input type="password" value={volcSk} onChange={(e) => setVolcSk(e.target.value)} />
          </label>
        </>
      )}
    </ModalShell>
  );
}

interface VisionOcrModalProps {
  cfg: Config;
  providers: AiProvider[];
  modelLists: Record<string, string[]>;
  onFetchModels: (provider: AiProvider, silent?: boolean) => Promise<string[] | undefined>;
  onClose: () => void;
  onSave: (patch: Partial<Config>) => void;
  onManageProviders: () => void;
}

export function VisionOcrModal({
  cfg,
  providers,
  modelLists,
  onFetchModels,
  onClose,
  onSave,
  onManageProviders,
}: VisionOcrModalProps) {
  const [providerId, setProviderId] = useState(cfg.ocr_ai_provider ?? "");
  const [baseUrl, setBaseUrl] = useState(cfg.vision_api_base ?? "");
  const [apiKey, setApiKey] = useState(cfg.vision_api_key ?? "");
  const [model, setModel] = useState(cfg.vision_api_model ?? "");
  const [manualModel, setManualModel] = useState(false);
  const [busy, setBusy] = useState<"" | "models" | "test">("");
  const [status, setStatus] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const fetchedIdsRef = useRef<Set<string>>(new Set());

  const linkedProvider = providers.find((p) => p.id === providerId) ?? null;
  const availableModels = linkedProvider ? (modelLists[linkedProvider.id] ?? []) : [];

  useEffect(() => {
    if (!linkedProvider || !linkedProvider.base_url.trim()) return;
    if ((modelLists[linkedProvider.id]?.length ?? 0) > 0) return;
    if (fetchedIdsRef.current.has(linkedProvider.id)) return;
    fetchedIdsRef.current.add(linkedProvider.id);
    setBusy("models");
    void onFetchModels(linkedProvider, true).finally(() => setBusy((b) => (b === "models" ? "" : b)));
  }, [linkedProvider, modelLists, onFetchModels]);

  const effectiveBase = linkedProvider?.base_url ?? baseUrl;
  const effectiveKey = linkedProvider?.api_key ?? apiKey;
  const canTest = Boolean(effectiveBase.trim() && model.trim());
  const showModelSelect = availableModels.length > 0 && !manualModel;

  const refreshModels = async () => {
    const target: AiProvider | null = linkedProvider ?? (baseUrl.trim() ? {
      id: "__vision__",
      name: "视觉 API",
      base_url: baseUrl.trim(),
      api_key: apiKey,
      model,
    } : null);
    if (!target) return;
    setBusy("models");
    setStatus(null);
    const list = await onFetchModels(target, false);
    if (list && list.length > 0) {
      setManualModel(false);
      setStatus({ kind: "ok", text: `已获取 ${list.length} 个可用模型` });
    }
    setBusy("");
  };

  const runTest = async () => {
    if (!canTest) return;
    setBusy("test");
    setStatus(null);
    try {
      await api.testVision(effectiveBase.trim(), effectiveKey, model.trim());
      setStatus({ kind: "ok", text: "视觉 API 连接成功" });
    } catch (e) {
      setStatus({ kind: "err", text: errText(e) });
    } finally {
      setBusy("");
    }
  };

  return (
    <ModalShell
      title="配置视觉 OCR 模型"
      icon={<ProviderIcon provider="ai" hint={`${linkedProvider?.name ?? ""} ${model}`} size={18} />}
      onClose={onClose}
      footerLeft={
        <button
          type="button"
          className="btn"
          disabled={!!busy || !canTest}
          onClick={() => void runTest()}
        >
          {busy === "test" ? "测试中…" : "测试连接"}
        </button>
      }
      footerRight={
        <>
          <button type="button" className="btn" onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="btn primary"
            onClick={() =>
              onSave({
                ocr_ai_provider: providerId,
                vision_api_base: baseUrl.trim(),
                vision_api_key: apiKey,
                vision_api_model: model.trim(),
              })
            }
          >
            保存
          </button>
        </>
      }
    >
      <div className="s-field">
        <div className="s-field-head">
          <span className="s-field-label">AI 服务</span>
          <button type="button" className="s-link-btn" onClick={onManageProviders}>
            管理 AI 服务 →
          </button>
        </div>
        <select
          aria-label="OCR AI 服务商"
          value={providerId}
          onChange={(e) => {
            setProviderId(e.target.value);
            setStatus(null);
          }}
        >
          <option value="">使用独立视觉 API 配置</option>
          {providerId && !linkedProvider && <option value={providerId}>服务商不可用</option>}
          {providers.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name || "未命名服务商"}
            </option>
          ))}
        </select>
      </div>

      {!providerId && (
        <>
          <label className="s-field">
            <span className="s-field-label">Base URL</span>
            <input
              className="mono"
              aria-label="视觉 API Base URL"
              placeholder="https://api.openai.com/v1"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
            />
          </label>
          <label className="s-field">
            <span className="s-field-label">API Key</span>
            <input
              type="password"
              aria-label="视觉 API Key"
              placeholder="sk-…（匿名服务可留空）"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
            />
          </label>
        </>
      )}

      <div className="s-field">
        <div className="s-field-head">
          <span className="s-field-label">视觉模型</span>
          <div className="s-field-actions">
            {manualModel && availableModels.length > 0 && (
              <button type="button" className="s-link-btn" onClick={() => setManualModel(false)}>
                从列表选择
              </button>
            )}
            {effectiveBase.trim() && (
              <button
                type="button"
                className="s-link-btn"
                disabled={busy === "models"}
                onClick={() => void refreshModels()}
              >
                {busy === "models" ? "获取中…" : availableModels.length > 0 ? "刷新模型" : "获取模型"}
              </button>
            )}
          </div>
        </div>
        {showModelSelect ? (
          <select
            className="mono"
            aria-label="视觉模型"
            value={model}
            onChange={(e) => {
              if (e.target.value === "__manual__") setManualModel(true);
              else setModel(e.target.value);
            }}
          >
            <option value="">请选择视觉模型</option>
            {model && !availableModels.includes(model) && <option value={model}>{model}（当前）</option>}
            {availableModels.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
            <option value="__manual__">手动输入模型…</option>
          </select>
        ) : (
          <input
            className="mono"
            aria-label="视觉模型"
            placeholder="gpt-4o-mini / gemini-2.5-flash"
            value={model}
            onChange={(e) => setModel(e.target.value)}
          />
        )}
        <span className="s-field-hint">请选择支持图像理解的多模态模型；点击「测试连接」会发送测试图片验证</span>
      </div>

      {status && (
        <div className={`s-modal-status ${status.kind}`} role="status">
          {status.text}
        </div>
      )}
    </ModalShell>
  );
}
