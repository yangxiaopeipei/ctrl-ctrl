export type ThemeId =
  | "hardware"
  | "light"
  | "pro-dark"
  | "dark"
  | "system"
  | "system-hardware"
  | "system-glass"
  | "glass-light"
  | "glass-dark";

export interface ThemeSpec {
  id: ThemeId;
  name: string;
  group: "hardware" | "light" | "dark" | "auto";
  base: "light" | "dark" | "system";
  hardware?: boolean;
  glass?: boolean;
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
    id: "light",
    name: "云瓷蓝",
    group: "light",
    base: "light",
    desc: "Windows 11 Pro · 浅色",
    preview: {
      bg: "#dfeefa",
      surface: "#ffffff",
      fg: "#182230",
      muted: "#526479",
      accent: "#0067c0",
      border: "#c5d2e2",
    },
  },
  {
    id: "hardware",
    name: "象牙白",
    group: "hardware",
    base: "light",
    hardware: true,
    desc: "键帽 · 浅色",
    preview: {
      bg: "#f3efe8",
      surface: "#fcfbf8",
      fg: "#1f1d1a",
      muted: "#716759",
      accent: "#c6441d",
      border: "#d5cdc0",
    },
  },
  {
    id: "glass-light",
    name: "晨雾白",
    group: "light",
    base: "light",
    glass: true,
    desc: "玻璃 · 浅色",
    preview: {
      bg: "#f5efe7",
      surface: "rgba(255, 255, 255, 0.86)",
      fg: "#1e1b18",
      muted: "#70665b",
      accent: "#d4491f",
      border: "rgba(255, 255, 255, 0.92)",
    },
  },
  {
    id: "pro-dark",
    name: "深海蓝",
    group: "dark",
    base: "dark",
    desc: "Windows 11 Pro · 深色",
    preview: {
      bg: "#171d27",
      surface: "#222c39",
      fg: "#eef4fc",
      muted: "#a8b8cc",
      accent: "#68bdff",
      border: "#334153",
    },
  },
  {
    id: "dark",
    name: "炭岩黑",
    group: "dark",
    base: "dark",
    hardware: true,
    desc: "键帽 · 深色",
    preview: {
      bg: "#17181b",
      surface: "#202126",
      fg: "#edeae4",
      muted: "#99948c",
      accent: "#f16b40",
      border: "#353945",
    },
  },
  {
    id: "glass-dark",
    name: "暮烟灰",
    group: "dark",
    base: "dark",
    glass: true,
    desc: "玻璃 · 深色",
    preview: {
      bg: "#18171b",
      surface: "rgba(255, 255, 255, 0.14)",
      fg: "#f2efe9",
      muted: "#9e968c",
      accent: "#f16b40",
      border: "rgba(255, 255, 255, 0.22)",
    },
  },
  {
    id: "system",
    name: "系统同步",
    group: "auto",
    base: "system",
    desc: "跟随 Windows 在云瓷蓝与深海蓝之间切换",
    preview: {
      bg: "#dfeefa",
      surface: "#171d27",
      fg: "#14171f",
      muted: "#626d80",
      accent: "#0067c0",
      border: "#cdd3df",
    },
  },
];

/** Maps persisted theme IDs (including legacy skins from older configs) onto the current theme catalog. */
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
    case "pro-dark":
      return "pro-dark";
    case "dark":
    case "nord":
    case "espresso":
    case "pixel-dark":
      return "dark";
    case "glass-light":
    case "glass":
      return "glass-light";
    case "glass-dark":
      return "glass-dark";
    case "system":
      return "system";
    case "system-hardware":
    case "system-glass":
      return id;
    default:
      return "hardware";
  }
}

export function resolveTheme(
  id: string | undefined,
  systemDark: boolean,
): {
  skin: Exclude<ThemeId, "system" | "system-hardware" | "system-glass">;
  base: "light" | "dark";
  hardware: boolean;
  glass: boolean;
} {
  const norm = normalizeThemeId(id);
  if (norm === "system-hardware" || norm === "system-glass") {
    const glass = norm === "system-glass";
    return {
      skin: glass ? (systemDark ? "glass-dark" : "glass-light") : (systemDark ? "dark" : "hardware"),
      base: systemDark ? "dark" : "light",
      hardware: !glass,
      glass,
    };
  }
  const spec = THEMES.find((t) => t.id === norm);
  if (!spec || spec.base === "system") {
    return {
      skin: systemDark ? "pro-dark" : "light",
      base: systemDark ? "dark" : "light",
      hardware: false,
      glass: false,
    };
  }
  return {
    skin: spec.id as Exclude<ThemeId, "system" | "system-hardware" | "system-glass">,
    base: spec.base,
    hardware: !!spec.hardware,
    glass: !!spec.glass,
  };
}
