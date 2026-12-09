import { api } from "../api";
import type { PinMode } from "../api";
import { FloatPinIcon, ScanTextIcon, TranslateIcon } from "../ui";

const actions = [
  { mode: "pin", label: "贴图到桌面", shortcut: "Ctrl+Shift+P", Icon: FloatPinIcon },
  { mode: "ocr", label: "识别图片文字", shortcut: "Ctrl+O", Icon: ScanTextIcon },
  { mode: "translate", label: "图片翻译", shortcut: "Ctrl+T", Icon: TranslateIcon },
] as const;

export function clipImageShortcut(event: {
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  key: string;
}): PinMode | undefined {
  if (!event.ctrlKey || event.altKey) return;
  const key = event.key.toLowerCase();
  if (event.shiftKey) return key === "p" ? "pin" : undefined;
  if (key === "o") return "ocr";
  if (key === "t") return "translate";
}

export default function ClipImageActions({ id, fail }: { id: number; fail: (error: unknown) => void }) {
  return actions.map(({ mode, label, shortcut, Icon }) => (
    <button
      key={mode}
      type="button"
      className="cb-tool-btn"
      title={`${label} (${shortcut})`}
      aria-label={label}
      onClick={() => api.pinFromClip(id, mode).catch(fail)}
    >
      <Icon size={14} />
    </button>
  ));
}
