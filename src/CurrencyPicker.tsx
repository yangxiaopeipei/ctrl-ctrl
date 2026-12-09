import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode } from "react";
import { createPortal } from "react-dom";
import { getCurrencyInfo, matchesCurrencySearch } from "./calc";
import type { CurrencyInfo } from "./calc";
import { CheckIcon, ChevronDownIcon, SearchIcon, StarFilledIcon, StarIcon, XIcon } from "./ui";

export interface CurrencyPickerProps {
  value?: string;
  options: CurrencyInfo[];
  favorites: string[];
  onSelect: (code: string) => void;
  onToggleFavorite?: (code: string) => void;
  /** Optional custom trigger button (e.g. "+ 添加币种" in comparison bar). */
  trigger?: ReactNode;
  triggerClassName?: string;
  align?: "left" | "right";
  mode?: "select" | "add";
}

type FlatRow =
  | { kind: "header"; key: string; label: string }
  | { kind: "item"; key: string; info: CurrencyInfo; itemIndex: number };

const POPOVER_WIDTH = 278;
const POPOVER_MAX_HEIGHT = 286;

function rankMatch(info: CurrencyInfo, q: string): number {
  const code = info.code.toLowerCase();
  const name = info.name.toLowerCase();
  const sym = info.symbol.toLowerCase();
  if (code === q || sym === q || name === q) return 0;
  if (info.keywords?.some((k) => k.toLowerCase() === q)) return 1;
  if (code.startsWith(q) || name.startsWith(q)) return 2;
  if (info.keywords?.some((k) => k.toLowerCase().startsWith(q))) return 3;
  return 4;
}

export default function CurrencyPicker({
  value,
  options,
  favorites,
  onSelect,
  onToggleFavorite,
  trigger,
  triggerClassName,
  align = "right",
  mode = "select",
}: CurrencyPickerProps) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [activeIdx, setActiveIdx] = useState(0);
  const [pos, setPos] = useState<{ top: number; left: number; maxHeight: number }>({
    top: 0,
    left: 0,
    maxHeight: POPOVER_MAX_HEIGHT,
  });

  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const favSet = useMemo(() => new Set(favorites), [favorites]);
  const optionMap = useMemo(() => {
    const m = new Map<string, CurrencyInfo>();
    for (const o of options) m.set(o.code, o);
    return m;
  }, [options]);

  const currentInfo = value ? optionMap.get(value) ?? getCurrencyInfo(value) : null;

  const { rows, selectableItems } = useMemo(() => {
    const q = search.trim().toLowerCase();
    const out: FlatRow[] = [];
    const items: CurrencyInfo[] = [];

    if (q) {
      const matched = options
        .filter((o) => matchesCurrencySearch(o, q))
        .sort((a, b) => {
          const ra = rankMatch(a, q);
          const rb = rankMatch(b, q);
          if (ra !== rb) return ra - rb;
          const fa = favSet.has(a.code) ? 0 : a.popular ? 1 : 2;
          const fb = favSet.has(b.code) ? 0 : b.popular ? 1 : 2;
          if (fa !== fb) return fa - fb;
          return a.code.localeCompare(b.code);
        });
      for (const info of matched) {
        out.push({ kind: "item", key: `s:${info.code}`, info, itemIndex: items.length });
        items.push(info);
      }
      return { rows: out, selectableItems: items };
    }

    const used = new Set<string>();
    const favItems = favorites
      .map((code) => optionMap.get(code))
      .filter((x): x is CurrencyInfo => Boolean(x));
    if (favItems.length > 0) {
      out.push({ kind: "header", key: "h:fav", label: `常用自选 (${favItems.length})` });
      for (const info of favItems) {
        used.add(info.code);
        out.push({ kind: "item", key: `f:${info.code}`, info, itemIndex: items.length });
        items.push(info);
      }
    }

    const popularItems = options.filter((o) => o.popular && !used.has(o.code));
    if (popularItems.length > 0) {
      out.push({ kind: "header", key: "h:pop", label: "热门货币" });
      for (const info of popularItems) {
        used.add(info.code);
        out.push({ kind: "item", key: `p:${info.code}`, info, itemIndex: items.length });
        items.push(info);
      }
    }

    const restItems = options.filter((o) => !used.has(o.code));
    if (restItems.length > 0) {
      out.push({ kind: "header", key: "h:all", label: `全部全球货币 (${options.length})` });
      for (const info of restItems) {
        out.push({ kind: "item", key: `a:${info.code}`, info, itemIndex: items.length });
        items.push(info);
      }
    }

    return { rows: out, selectableItems: items };
  }, [options, favorites, favSet, optionMap, search]);

  useEffect(() => {
    setActiveIdx(0);
  }, [search, open]);

  const updatePosition = useCallback(() => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const gap = 5;
    const margin = 10;

    const spaceBelow = vh - rect.bottom - margin;
    const spaceAbove = rect.top - margin;
    const openUp = spaceBelow < 210 && spaceAbove > spaceBelow;
    const maxHeight = Math.max(160, Math.min(POPOVER_MAX_HEIGHT, (openUp ? spaceAbove : spaceBelow) - gap));

    let left = align === "right" ? rect.right - POPOVER_WIDTH : rect.left;
    left = Math.max(margin, Math.min(vw - POPOVER_WIDTH - margin, left));

    const top = openUp
      ? Math.max(margin, rect.top - maxHeight - gap)
      : Math.min(vh - maxHeight - margin, rect.bottom + gap);

    setPos({ top, left, maxHeight });
  }, [align]);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
    const frame = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (popoverRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyCapture = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    const onViewportChange = () => updatePosition();

    window.addEventListener("mousedown", onPointerDown, true);
    window.addEventListener("keydown", onKeyCapture, true);
    window.addEventListener("resize", onViewportChange);
    return () => {
      window.removeEventListener("mousedown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyCapture, true);
      window.removeEventListener("resize", onViewportChange);
    };
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open) return;
    listRef.current
      ?.querySelector(`[data-fx-idx="${activeIdx}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [open, activeIdx]);

  const pick = (code: string) => {
    onSelect(code);
    setOpen(false);
    setSearch("");
  };

  const handleSearchKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (selectableItems.length > 0) {
        setActiveIdx((i) => (i + 1) % selectableItems.length);
      }
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      if (selectableItems.length > 0) {
        setActiveIdx((i) => (i - 1 + selectableItems.length) % selectableItems.length);
      }
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      const target = selectableItems[activeIdx];
      if (target) pick(target.code);
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    }
  };

  const toggleOpen = () => {
    setOpen((prev) => {
      if (!prev) setSearch("");
      return !prev;
    });
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={triggerClassName ?? `fx-picker-btn${open ? " open" : ""}`}
        aria-expanded={open}
        onClick={toggleOpen}
      >
        {trigger ?? (
          <>
            <span className="fx-picker-text">
              <span className="mono fx-picker-code">{currentInfo?.code ?? value}</span>
              <span className="fx-picker-dot">·</span>
              <span className="fx-picker-name">{currentInfo?.name ?? value}</span>
            </span>
            <ChevronDownIcon size={13} />
          </>
        )}
      </button>

      {open &&
        createPortal(
          <div
            ref={popoverRef}
            className="fx-popover"
            style={{ top: pos.top, left: pos.left, width: POPOVER_WIDTH, maxHeight: pos.maxHeight }}
          >
            <div className="fx-pop-search">
              <SearchIcon size={13} />
              <input
                ref={inputRef}
                type="text"
                spellCheck={false}
                placeholder="搜币种、代码或拼音，如 里拉 / TRY…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                onKeyDown={handleSearchKeyDown}
              />
              {search && (
                <button
                  type="button"
                  className="fx-pop-clear"
                  title="清空搜索"
                  onClick={() => {
                    setSearch("");
                    inputRef.current?.focus();
                  }}
                >
                  <XIcon size={11} />
                </button>
              )}
            </div>

            <div ref={listRef} className="fx-pop-list">
              {rows.length === 0 ? (
                <div className="fx-pop-empty">未找到匹配货币，可试试输入 3 位字母代码（如 TRY / AED）</div>
              ) : (
                rows.map((row) => {
                  if (row.kind === "header") {
                    return (
                      <div key={row.key} className="fx-pop-sec">
                        {row.label}
                      </div>
                    );
                  }
                  const { info, itemIndex } = row;
                  const isSelected = mode === "select" && info.code === value;
                  const isFav = favSet.has(info.code);
                  const isActive = itemIndex === activeIdx;
                  return (
                    <div
                      key={row.key}
                      data-fx-idx={itemIndex}
                      className={`fx-pop-row${isActive ? " active" : ""}${isSelected ? " selected" : ""}`}
                      onMouseEnter={() => setActiveIdx(itemIndex)}
                      onClick={() => pick(info.code)}
                    >
                      {onToggleFavorite && (
                        <button
                          type="button"
                          className={`fx-star-btn${isFav ? " on" : ""}`}
                          title={isFav ? "移出同屏自选" : "加入同屏自选"}
                          onClick={(e) => {
                            e.stopPropagation();
                            onToggleFavorite(info.code);
                          }}
                        >
                          {isFav ? <StarFilledIcon size={12.5} /> : <StarIcon size={12.5} />}
                        </button>
                      )}
                      <span className="fx-pop-sym mono">{info.symbol}</span>
                      <span className="fx-pop-code mono">{info.code}</span>
                      <span className="fx-pop-name">{info.name}</span>
                      {isSelected && (
                        <span className="fx-pop-check">
                          <CheckIcon size={12.5} />
                        </span>
                      )}
                      {mode === "add" && isFav && <span className="fx-pop-tag">已自选</span>}
                    </div>
                  );
                })
              )}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
