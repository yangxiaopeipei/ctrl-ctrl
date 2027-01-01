import { useCallback, useEffect, useRef } from "react";
import type { MouseEvent, ReactNode } from "react";
import { api } from "./api";
import { resolveTheme } from "./themes";

const S = ({
  children,
  size = 17,
  strokeWidth,
}: {
  children: ReactNode;
  size?: number;
  strokeWidth?: number;
}) => (
  <svg
    className="line-icon"
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={strokeWidth ?? (size <= 13.5 ? 1.85 : size <= 16 ? 1.75 : 1.65)}
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    {children}
  </svg>
);

type P = { size?: number };

export const SearchIcon = (p: P) => (
  <S {...p}>
    <circle cx="11" cy="11" r="7.5" />
    <path d="m20.5 20.5-4.15-4.15" />
  </S>
);
export const AppIcon = (p: P) => (
  <S {...p}>
    <rect x="3" y="3" width="18" height="18" rx="4" />
    <path d="m10 8.5 5.5 3.5-5.5 3.5v-7Z" />
  </S>
);
export const FolderIcon = (p: P) => (
  <S {...p}>
    <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
  </S>
);
export const FileIcon = (p: P) => (
  <S {...p}>
    <path d="M15 2.5H6.5a2 2 0 0 0-2 2v15a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V7.5Z" />
    <path d="M14.5 2.5v3.5a1.5 1.5 0 0 0 1.5 1.5h3.5" />
    <path d="M8.5 13h7" />
    <path d="M8.5 16.5h4.5" />
  </S>
);
export const GlobeIcon = (p: P) => (
  <S {...p}>
    <circle cx="12" cy="12" r="9" />
    <path d="M3 12h18" />
    <path d="M12 3a13.5 13.5 0 0 0 0 18 13.5 13.5 0 0 0 0-18" />
  </S>
);
export const ClipboardIcon = (p: P) => (
  <S {...p}>
    <rect x="8" y="2.5" width="8" height="3.5" rx="1" />
    <path d="M16 4h2a2 2 0 0 1 2 2v13.5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" />
    <path d="M11.5 11.5h4.5" />
    <path d="M11.5 15.5h4.5" />
    <circle cx="8.5" cy="11.5" r="0.85" fill="currentColor" stroke="none" />
    <circle cx="8.5" cy="15.5" r="0.85" fill="currentColor" stroke="none" />
  </S>
);
export const TranslateIcon = (p: P) => (
  <S {...p}>
    <path d="m5 8 6 6" />
    <path d="m4 14 6-6 2-3" />
    <path d="M2 5h12" />
    <path d="M7 2h1" />
    <path d="m22 22-5-10-5 10" />
    <path d="M14 18h6" />
  </S>
);
export const SettingsIcon = (p: P) => (
  <S {...p}>
    <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
    <circle cx="12" cy="12" r="3" />
  </S>
);
export const CalcIcon = (p: P) => (
  <S {...p}>
    <rect x="4" y="2.5" width="16" height="19" rx="2.5" />
    <line x1="8" y1="6.5" x2="16" y2="6.5" />
    <line x1="15.5" y1="14" x2="15.5" y2="17.5" />
    <circle cx="8.5" cy="10.5" r="0.95" fill="currentColor" stroke="none" />
    <circle cx="12" cy="10.5" r="0.95" fill="currentColor" stroke="none" />
    <circle cx="15.5" cy="10.5" r="0.95" fill="currentColor" stroke="none" />
    <circle cx="8.5" cy="14" r="0.95" fill="currentColor" stroke="none" />
    <circle cx="12" cy="14" r="0.95" fill="currentColor" stroke="none" />
    <circle cx="8.5" cy="17.5" r="0.95" fill="currentColor" stroke="none" />
    <circle cx="12" cy="17.5" r="0.95" fill="currentColor" stroke="none" />
  </S>
);
export const CurrencyIcon = (p: P) => (
  <S {...p}>
    <circle cx="12" cy="12" r="9" />
    <path d="M14.8 9.2A2.4 2.4 0 0 0 12.5 7.5h-1.2a2.2 2.2 0 0 0 0 4.4h1.4a2.2 2.2 0 0 1 0 4.4h-1.4a2.4 2.4 0 0 1-2.3-1.7" />
    <path d="M12 6v12" />
  </S>
);
export const RulerIcon = (p: P) => (
  <S {...p}>
    <path d="M21.3 15.3a2.4 2.4 0 0 1 0 3.4l-2.6 2.6a2.4 2.4 0 0 1-3.4 0L2.7 8.7a2.4 2.4 0 0 1 0-3.4l2.6-2.6a2.4 2.4 0 0 1 3.4 0Z" />
    <path d="m14.5 12.5 2-2" />
    <path d="m11.5 9.5 2-2" />
    <path d="m8.5 6.5 2-2" />
    <path d="m17.5 15.5 2-2" />
  </S>
);
export const BinaryIcon = (p: P) => (
  <S {...p}>
    <rect x="14" y="14" width="4" height="6" rx="2" />
    <rect x="6" y="4" width="4" height="6" rx="2" />
    <path d="M6 20h4" />
    <path d="M14 10h4" />
    <path d="M6 14h2v6" />
    <path d="M14 4h2v6" />
  </S>
);
export const PinIcon = (p: P) => (
  <S {...p}>
    <path d="M12 17v5" />
    <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16h14v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
  </S>
);
export const RefreshIcon = (p: P) => (
  <S {...p}>
    <path d="M20 12a8 8 0 1 1-2.6-5.9L20 8.5" />
    <path d="M20 4v4.5h-4.5" />
  </S>
);
export const PowerIcon = (p: P) => (
  <S {...p}>
    <path d="M12 2.5v9.5" />
    <path d="M18.36 6.64a9 9 0 1 1-12.73 0" />
  </S>
);
export const LinkIcon = (p: P) => (
  <S {...p}>
    <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
    <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
  </S>
);
export const ImageIcon = (p: P) => (
  <S {...p}>
    <rect x="3" y="3" width="18" height="18" rx="2.5" />
    <circle cx="9" cy="9" r="1.8" />
    <path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21" />
  </S>
);
export const CopyIcon = (p: P) => (
  <S {...p}>
    <rect x="8" y="8" width="13" height="13" rx="2.2" />
    <path d="M4.5 16H4a2 2 0 0 1-2-2V4.5a2 2 0 0 1 2-2h9.5a2 2 0 0 1 2 2V5" />
  </S>
);
export const PasteIcon = (p: P) => (
  <S {...p}>
    <rect x="8" y="2.5" width="8" height="3.5" rx="1" />
    <path d="M16 4h2a2 2 0 0 1 2 2v13.5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" />
    <path d="m9 14 2 2 4-4" />
  </S>
);
export const TextIcon = (p: P) => (
  <S {...p}>
    <path d="M4 6.5h16" />
    <path d="M4 12h16" />
    <path d="M4 17.5h10" />
  </S>
);
export const TrashIcon = (p: P) => (
  <S {...p}>
    <path d="M3 6h18" />
    <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
    <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
    <line x1="10" y1="11" x2="10" y2="17" />
    <line x1="14" y1="11" x2="14" y2="17" />
  </S>
);
export const XIcon = (p: P) => (
  <S {...p}>
    <path d="M18 6 6 18" />
    <path d="m6 6 12 12" />
  </S>
);
export const CheckIcon = (p: P) => (
  <S {...p} strokeWidth={2}>
    <path d="M5 12.5 9.5 17 19 7.5" />
  </S>
);
export const PlayIcon = (p: P) => (
  <S {...p}>
    <polygon points="7 5 19 12 7 19 7 5" fill="currentColor" fillOpacity="0.16" />
  </S>
);
export const PauseIcon = (p: P) => (
  <S {...p}>
    <rect x="6" y="4.5" width="4" height="15" rx="1" />
    <rect x="14" y="4.5" width="4" height="15" rx="1" />
  </S>
);
export const StopIcon = (p: P) => (
  <S {...p}>
    <rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" stroke="none" />
  </S>
);
export const ListIcon = (p: P) => (
  <S {...p}>
    <path d="M8.5 6.5H20" />
    <path d="M8.5 12H20" />
    <path d="M8.5 17.5H20" />
    <circle cx="4.5" cy="6.5" r="1.05" fill="currentColor" stroke="none" />
    <circle cx="4.5" cy="12" r="1.05" fill="currentColor" stroke="none" />
    <circle cx="4.5" cy="17.5" r="1.05" fill="currentColor" stroke="none" />
  </S>
);
export const GridIcon = (p: P) => (
  <S {...p}>
    <rect x="3" y="3" width="7.5" height="7.5" rx="1.8" />
    <rect x="13.5" y="3" width="7.5" height="7.5" rx="1.8" />
    <rect x="3" y="13.5" width="7.5" height="7.5" rx="1.8" />
    <rect x="13.5" y="13.5" width="7.5" height="7.5" rx="1.8" />
  </S>
);
export const ChevronDownIcon = (p: P) => (
  <S {...p}>
    <path d="m6 9 6 6 6-6" />
  </S>
);
export const ArrowRightIcon = (p: P) => (
  <S {...p}>
    <path d="M5 12h14" />
    <path d="m13 6 6 6-6 6" />
  </S>
);
export const InfoIcon = (p: P) => (
  <S {...p}>
    <circle cx="12" cy="12" r="9" />
    <path d="M12 16v-4" />
    <circle cx="12" cy="8.2" r="1" fill="currentColor" stroke="none" />
  </S>
);
export const SnippetIcon = (p: P) => (
  <S {...p}>
    <path d="M15 2.5H6.5a2 2 0 0 0-2 2v15a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V7.5Z" />
    <path d="M14.5 2.5v3.5a1.5 1.5 0 0 0 1.5 1.5h3.5" />
    <path d="m10 13-2 2 2 2" />
    <path d="m14 17 2-2-2-2" />
  </S>
);
export const CodeIcon = (p: P) => (
  <S {...p}>
    <path d="m17.5 16 4-4-4-4" />
    <path d="m6.5 8-4 4 4 4" />
    <path d="m14.5 4.5-5 15" />
  </S>
);
export const TerminalIcon = (p: P) => (
  <S {...p}>
    <rect x="3" y="3.5" width="18" height="17" rx="2.5" />
    <path d="m7.5 9.5 3 2.5-3 2.5" />
    <path d="M12.5 14.5h4" />
  </S>
);
export const BookmarkIcon = (p: P) => (
  <S {...p}>
    <path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z" />
  </S>
);
export const WindowIcon = (p: P) => (
  <S {...p}>
    <rect x="2.5" y="4" width="19" height="16" rx="2.5" />
    <path d="M2.5 9h19" />
    <circle cx="6.2" cy="6.6" r="0.9" fill="currentColor" stroke="none" />
    <circle cx="9.2" cy="6.6" r="0.9" fill="currentColor" stroke="none" />
  </S>
);
export const LockIcon = (p: P) => (
  <S {...p}>
    <rect x="4" y="11" width="16" height="10" rx="2.2" />
    <path d="M7.5 11V7.5a4.5 4.5 0 0 1 9 0V11" />
  </S>
);
export const MoonIcon = (p: P) => (
  <S {...p}>
    <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />
  </S>
);
export const SunIcon = (p: P) => (
  <S {...p}>
    <circle cx="12" cy="12" r="4" />
    <path d="M12 2.5v2" />
    <path d="M12 19.5v2" />
    <path d="m4.93 4.93 1.41 1.41" />
    <path d="m17.66 17.66 1.41 1.41" />
    <path d="M2.5 12h2" />
    <path d="M19.5 12h2" />
    <path d="m6.34 17.66-1.41 1.41" />
    <path d="m19.07 4.93-1.41 1.41" />
  </S>
);
export const VolumeIcon = (p: P) => (
  <S {...p}>
    <path d="M11 5 6 9H3.5a1 1 0 0 0-1 1v4a1 1 0 0 0 1 1H6l5 4Z" />
    <path d="M15.5 8.8a4.5 4.5 0 0 1 0 6.4" />
    <path d="M18.8 5.8a8.8 8.8 0 0 1 0 12.4" />
  </S>
);
export const CpuIcon = (p: P) => (
  <S {...p}>
    <rect x="5" y="5" width="14" height="14" rx="2" />
    <rect x="9" y="9" width="6" height="6" rx="1" />
    <path d="M9 2.5V5M15 2.5V5M9 19v2.5M15 19v2.5M2.5 9H5M2.5 15H5M19 9h2.5M19 15h2.5" />
  </S>
);
export const PlusIcon = (p: P) => (
  <S {...p}>
    <path d="M12 5v14" />
    <path d="M5 12h14" />
  </S>
);
export const ClockIcon = (p: P) => (
  <S {...p}>
    <circle cx="12" cy="12" r="9" />
    <path d="M12 6.8V12l3.6 2" />
  </S>
);
export const TypeTIcon = (p: P) => (
  <S {...p}>
    <path d="M5 7V5.5a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1V7" />
    <path d="M12 4.5v15" />
    <path d="M9.5 19.5h5" />
  </S>
);
export const CodeBracketsIcon = (p: P) => (
  <S {...p}>
    <path d="m16 17.5 5-5.5-5-5.5" />
    <path d="m8 6.5-5 5.5 5 5.5" />
  </S>
);
export const ExternalOpenIcon = (p: P) => (
  <S {...p}>
    <path d="M15 3.5h5.5V9" />
    <path d="M10.5 13.5 20.5 3.5" />
    <path d="M18.5 13v5.5a2 2 0 0 1-2 2H5.5a2 2 0 0 1-2-2V7.5a2 2 0 0 1 2-2H11" />
  </S>
);
export const QrCodeIcon = (p: P) => (
  <S {...p}>
    <rect x="3.5" y="3.5" width="6.5" height="6.5" rx="1" />
    <rect x="14" y="3.5" width="6.5" height="6.5" rx="1" />
    <rect x="3.5" y="14" width="6.5" height="6.5" rx="1" />
    <path d="M14 14h2.5v2.5H14z" />
    <path d="M18.5 14h2v2" />
    <path d="M14 18.5h2v2" />
    <path d="M18 18h2.5v2.5H18" />
  </S>
);
export const SwapLangIcon = (p: P) => (
  <S {...p}>
    <path d="m16 4 4 4-4 4" />
    <path d="M4 8h16" />
    <path d="m8 20-4-4 4-4" />
    <path d="M20 16H4" />
  </S>
);
export const PinFilledIcon = (p: P) => (
  <S {...p}>
    <path d="M12 17v5" />
    <path
      d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16h14v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"
      fill="currentColor"
      fillOpacity="0.22"
    />
  </S>
);
export const StarIcon = (p: P) => (
  <S {...p}>
    <polygon points="12 2.8 14.9 8.7 21.4 9.6 16.7 14.2 17.8 20.6 12 17.6 6.2 20.6 7.3 14.2 2.6 9.6 9.1 8.7 12 2.8" />
  </S>
);
export const StarFilledIcon = (p: P) => (
  <S {...p}>
    <polygon
      points="12 2.8 14.9 8.7 21.4 9.6 16.7 14.2 17.8 20.6 12 17.6 6.2 20.6 7.3 14.2 2.6 9.6 9.1 8.7 12 2.8"
      fill="currentColor"
    />
  </S>
);
export const EyeIcon = (p: P) => (
  <S {...p}>
    <path d="M2.2 12.3a1 1 0 0 1 0-.6C3.9 7.8 7.6 5.5 12 5.5s8.1 2.3 9.8 6.2a1 1 0 0 1 0 .6c-1.7 3.9-5.4 6.2-9.8 6.2s-8.1-2.3-9.8-6.2Z" />
    <circle cx="12" cy="12" r="2.8" />
  </S>
);
export const ArrowLeftIcon = (p: P) => (
  <S {...p}>
    <path d="m11 6-6 6 6 6" />
    <path d="M19 12H5" />
  </S>
);
export const KeyboardIcon = (p: P) => (
  <S {...p}>
    <rect x="2.5" y="4.5" width="19" height="15" rx="2.5" />
    <circle cx="6.8" cy="9.5" r="0.9" fill="currentColor" stroke="none" />
    <circle cx="10.3" cy="9.5" r="0.9" fill="currentColor" stroke="none" />
    <circle cx="13.7" cy="9.5" r="0.9" fill="currentColor" stroke="none" />
    <circle cx="17.2" cy="9.5" r="0.9" fill="currentColor" stroke="none" />
    <circle cx="6.8" cy="13" r="0.9" fill="currentColor" stroke="none" />
    <circle cx="17.2" cy="13" r="0.9" fill="currentColor" stroke="none" />
    <path d="M9 15.5h6" />
  </S>
);
export const CaptureIcon = (p: P) => (
  <S {...p}>
    <path d="M4 7V5a1.5 1.5 0 0 1 1.5-1.5H7" />
    <path d="M17 3.5h1.5A1.5 1.5 0 0 1 20 5v2" />
    <path d="M20 17v1.5a1.5 1.5 0 0 1-1.5 1.5H17" />
    <path d="M7 20H5.5A1.5 1.5 0 0 1 4 18.5V17" />
    <rect x="8" y="8" width="8" height="8" rx="1.5" />
  </S>
);
export const ScanTextIcon = (p: P) => (
  <S {...p}>
    <path d="M4 7V5a1 1 0 0 1 1-1h2" />
    <path d="M17 4h2a1 1 0 0 1 1 1v2" />
    <path d="M20 17v2a1 1 0 0 1-1 1h-2" />
    <path d="M7 20H5a1 1 0 0 1-1-1v-2" />
    <path d="M8 9h8" />
    <path d="M8 12h8" />
    <path d="M8 15h5" />
  </S>
);
export const ScrollIcon = (p: P) => (
  <S {...p}>
    <rect x="5" y="3.5" width="14" height="17" rx="2.5" />
    <path d="M12 7.5v9m0 0-2.8-2.8M12 16.5l2.8-2.8" />
  </S>
);
export const PipetteIcon = (p: P) => (
  <S {...p}>
    <path d="m2 22 1-1h3l9-9" />
    <path d="M3 21v-3l9-9" />
    <path d="m15 6 3.4-3.4a2.1 2.1 0 1 1 3 3L18 9l.4.4a2.1 2.1 0 1 1-3 3l-3.8-3.8a2.1 2.1 0 1 1 3-3l.4.4Z" />
  </S>
);
export const FloatPinIcon = (p: P) => (
  <S {...p}>
    <path d="M20.5 9V6.5a2 2 0 0 0-2-2h-13a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2H8.5" />
    <rect x="11.5" y="12.5" width="9.5" height="7" rx="1.8" fill="currentColor" fillOpacity="0.16" />
  </S>
);
export const PaletteIcon = (p: P) => (
  <S {...p}>
    <path d="M12 3a9 9 0 1 0 0 18h1.5a2.5 2.5 0 0 0 0-5H12a2 2 0 0 1-2-2 2 2 0 0 1 2-2h4.5A4.5 4.5 0 0 0 21 7.5 4.5 4.5 0 0 0 16.5 3H12Z" />
    <circle cx="7.5" cy="10.5" r="1.1" fill="currentColor" stroke="none" />
    <circle cx="10.5" cy="7.2" r="1.1" fill="currentColor" stroke="none" />
    <circle cx="14.5" cy="7.2" r="1.1" fill="currentColor" stroke="none" />
  </S>
);
export const VideoIcon = (p: P) => (
  <S {...p}>
    <circle cx="12" cy="12" r="8" />
    <circle cx="12" cy="12" r="3.4" fill="currentColor" stroke="none" />
  </S>
);

export interface DockAction {
  keycap: string;
  expanded?: boolean;
  showShortcut?: boolean;
  label: string;
  primary?: boolean;
  danger?: boolean;
  onClick?: () => void;
}

/** HapiGo-style contextual bottom action dock. */
export function ActionDock({ actions, left }: { actions: DockAction[]; left?: ReactNode }) {
  return (
    <div className="dock">
      <div className="dock-left">{left}</div>
      <div className="dock-actions" role="group" aria-label="当前操作">
        {actions.map((a) => (
          <button
            key={a.keycap}
            title={a.label + " (" + a.keycap.replace("↵", "Enter") + ")"}
            aria-expanded={a.expanded}
            aria-keyshortcuts={a.keycap.replace("Ctrl", "Control").replace("↵", "Enter")}
            type="button"
            className={`dock-btn${a.primary ? " primary" : ""}${a.danger ? " danger" : ""}`}
            onClick={a.onClick}
            disabled={!a.onClick}
          >
            <span className="dock-label">{a.label}</span>
            {a.expanded !== undefined
              ? <ChevronDownIcon size={14} />
              : (a.primary || a.showShortcut) && <kbd>{a.keycap.replace("↵", "Enter")}</kbd>}
          </button>
        ))}
      </div>
    </div>
  );
}

/** Highlights matched substring (case-insensitive) inside text. */
export function HighlightText({ text, query }: { text: string; query: string }) {
  const q = query.trim();
  if (!q) return <>{text}</>;
  const idx = text.toLowerCase().indexOf(q.toLowerCase());
  if (idx < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, idx)}
      <mark className="hl">{text.slice(idx, idx + q.length)}</mark>
      {text.slice(idx + q.length)}
    </>
  );
}

/** Applies theme skin to <html> (data-theme, data-skin, data-hardware) and optionally syncs Win11 DWM frame. */
export function useTheme(theme: string | undefined, syncDwm = true) {
  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const apply = () => {
      const { skin, base, hardware, glass } = resolveTheme(theme ?? "hardware", mq.matches);
      document.documentElement.dataset.theme = base;
      document.documentElement.dataset.skin = skin;
      document.documentElement.dataset.hardware = hardware ? "true" : "false";
      document.documentElement.dataset.glass = glass ? "true" : "false";
      delete document.documentElement.dataset.pixel;
      if (syncDwm && theme) {
        api.setWindowTheme(base === "dark", skin).catch(() => {});
      }
    };
    apply();
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, [theme, syncDwm]);
}

function quoteFont(name: string): string {
  return `"${name.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** Applies the custom application font family across UI, display, keycaps, and code/mono elements with safe CJK fallbacks. */
export function useFonts(uiFont?: string) {
  useEffect(() => {
    const root = document.documentElement.style;
    const ui = uiFont?.trim();
    if (ui) {
      const q = quoteFont(ui);
      const stack = `${q}, "Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", "PingFang SC", sans-serif`;
      root.setProperty("--font-sans", stack);
      root.setProperty(
        "--font-display",
        `${q}, "Segoe UI Variable Display", "Segoe UI", "Microsoft YaHei UI", "PingFang SC", sans-serif`,
      );
      root.setProperty("--font-mono", stack);
    } else {
      root.removeProperty("--font-sans");
      root.removeProperty("--font-display");
      root.removeProperty("--font-mono");
    }
  }, [uiFont]);
}

/** Scrolls the element with data-idx={sel} inside container into view. */
export function useScrollIntoView(ref: React.RefObject<HTMLElement | null>, sel: number) {
  useEffect(() => {
    ref.current?.querySelector(`[data-idx="${sel}"]`)?.scrollIntoView({ block: "nearest" });
  }, [ref, sel]);
}

/** Only selects an item on hover when the pointer actually moves, preventing scroll-under-cursor jitter. */
export function useHoverSelect(onSelect: (idx: number) => void) {
  const lastPos = useRef<{ x: number; y: number }>({ x: -1, y: -1 });
  return useCallback(
    (idx: number, e: MouseEvent) => {
      if (e.clientX === lastPos.current.x && e.clientY === lastPos.current.y) return;
      lastPos.current = { x: e.clientX, y: e.clientY };
      onSelect(idx);
    },
    [onSelect],
  );
}
