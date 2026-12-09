export type ThemeId = "hardware" | "light" | "dark" | "system";

export interface ThemeSpec {
  id: ThemeId;
  name: string;
  group: "hardware" | "light" | "dark" | "auto";
  base: "light" | "dark" | "system";
  hardware?: boolean;
  desc: string;
  preview: {
    bg: string;
    surface: string;
    fg: string;
    muted: string;
    accent: string;
    border: string;
  };
}

export const THEMES: ThemeSpec[] = [
  {
    id: "hardware",
    name: "复古键帽",
    group: "hardware",
    base: "light",
    hardware: true,
    desc: "Ctrl. 默认米白键帽 · 暖灰键裙 · 朱红像素点",
    preview: {
      bg: "#f3efe8",
      surface: "#fcfbf8",
      fg: "#1f1d1a",
      muted: "#8f8678",
      accent: "#cf5229",
      border: "#d5cdc0",
    },
  },
  {
    id: "light",
    name: "极简浅白",
    group: "light",
    base: "light",
    desc: "白天高对比亮色 · 极简精修 · 冰川蓝点缀",
    preview: {
      bg: "#f7f8fa",
      surface: "#ffffff",
      fg: "#14171f",
      muted: "#7c8496",
      accent: "#2b6fd4",
      border: "#cdd3df",
    },
  },
  {
    id: "dark",
    name: "深炭键帽",
    group: "dark",
    base: "dark",
    hardware: true,
    desc: "夜间深炭 PBT 键帽 · 暖象牙字 · 朱红信号点",
    preview: {
      bg: "#141518",
      surface: "#1b1d22",
      fg: "#edeae4",
      muted: "#9b958c",
      accent: "#e05a2f",
      border: "#353945",
    },
  },
  {
    id: "system",
    name: "跟随系统",
    group: "auto",
    base: "system",
    desc: "随 Windows 11 自动切换极简浅白 / 深炭键帽",
    preview: {
      bg: "#f7f8fa",
      surface: "#141518",
      fg: "#14171f",
      muted: "#7c8496",
      accent: "#e05a2f",
      border: "#cdd3df",
    },
  },
];

/** Maps persisted theme IDs (including legacy skins from older configs) onto the current 4-theme catalog. */
export function normalizeThemeId(id: string | undefined): ThemeId {
  switch (id) {
    case "hardware":
    case "keycap":
    case "paper":
      return "hardware";
    case "light":
    case "mint":
    case "pixel-light":
      return "light";
    case "dark":
    case "nord":
    case "espresso":
    case "pixel-dark":
      return "dark";
    case "system":
      return "system";
    default:
      return "hardware";
  }
}

export function resolveTheme(
  id: string | undefined,
  systemDark: boolean,
): {
  skin: Exclude<ThemeId, "system">;
  base: "light" | "dark";
  hardware: boolean;
} {
  const norm = normalizeThemeId(id);
  if (norm === "system") {
    return {
      skin: systemDark ? "dark" : "light",
      base: systemDark ? "dark" : "light",
      hardware: systemDark,
    };
  }
  const spec = THEMES.find((t) => t.id === norm);
  if (!spec || spec.base === "system") {
    return {
      skin: systemDark ? "dark" : "light",
      base: systemDark ? "dark" : "light",
      hardware: systemDark,
    };
  }
  return {
    skin: spec.id as Exclude<ThemeId, "system">,
    base: spec.base,
    hardware: !!spec.hardware,
  };
}
