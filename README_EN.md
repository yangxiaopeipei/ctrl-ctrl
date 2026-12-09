<div align="center">

<img src="src/assets/app-icon.png" alt="Ctrl Ctrl" width="84" height="84" />

# Ctrl Ctrl

**An ultra-fast, local-first all-in-one productivity launcher for Windows — summoned by double-tapping `Ctrl`.**

Built with **Tauri 2 + React + TypeScript + Rust**.<br/>
Featuring a retro PBT keycap theme (plus minimal light and obsidian dark themes), Windows 11 native rounded corners, and 1px hardware borders.

[![CI](https://github.com/yangxiaopeipei/ctrl-ctrl/actions/workflows/ci.yml/badge.svg)](https://github.com/yangxiaopeipei/ctrl-ctrl/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/yangxiaopeipei/ctrl-ctrl?include_prereleases&label=Release)](https://github.com/yangxiaopeipei/ctrl-ctrl/releases)
[![License: GPL-3.0](https://img.shields.io/badge/License-GPL--3.0-blue.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows%2010%2F11%20x64-0078D6.svg)](#installation)

[简体中文](README.md) | English

</div>

---

<!--
## Screenshots

> Drop screenshots and demo GIF into `docs/images/` (see `docs/images/README.md`), then remove the HTML comment wrapper around this section.

<div align="center">
  <img src="docs/images/hero-launcher.png" alt="Ctrl Ctrl Launcher" width="820" />
</div>

<br/>

<div align="center">
  <img src="docs/images/demo.gif" alt="Ctrl Ctrl Demo" width="760" />
</div>

| Screenshot & Annotation | Live OCR & Multi-Engine Translate |
| :---: | :---: |
| ![Screenshot and Annotation](docs/images/screenshot-annotate.png) | ![OCR and Translate](docs/images/ocr-translate.png) |

| Clipboard History & Snippets | DevTools / IP & Converters |
| :---: | :---: |
| ![Clipboard and Snippets](docs/images/clipboard-snippets.png) | ![DevTools and Network](docs/images/devtools-ip.png) |
-->

## Highlights

- **Instant App & Window Switcher**: Double-tap `Ctrl` (configurable to double `Alt`/`Shift` or any hotkey) to launch apps with fuzzy/Pinyin matching and frequency ranking, or type `w ` to jump between open windows.
- **Smart Calculator & Converters**: Inline math expressions (`sqrt(144)`, `pi`), live FX currency conversion (`100 usd to cny`), unit conversion (`512mb to gb`, `37c to f`), radix conversion (`0xff`, `255 to bin`), and color format conversion (`#3b82f6`).
- **Clipboard History & Text Snippets**: Records text, images, colors, and file lists with auto-expiry and password-manager exclusion; expand dynamic snippet templates (`{date}`, `{time}`, `{uuid}`, `{clipboard}`) anywhere via custom abbreviations.
- **File & Bookmark Search**: Millisecond disk search via Everything IPC with live code/text/image/directory preview (`f `), plus local Edge / Chrome / Brave bookmark search (`bm `).
- **Screenshot, Scrolling Capture, GIF Recorder, Color Picker, Pin & OCR**:
  - `Alt+Shift+A`: Region & shadow-free DWM window capture with magnifier, 1px arrow/`WASD` nudging, rule-of-thirds guides, and 7 vector annotation tools.
  - **Scrolling Screenshot**: Manual wheel or auto-scroll stitching with top/bottom crop preview.
  - `Alt+Shift+G`: Region GIF recording with cursor capture, countdown, trim handles, and size presets.
  - `Alt+Shift+P`: Screen color picker.
  - `Alt+Shift+W`: Pin clipboard images or text on screen (zoom, opacity, thumbnail fold, edge auto-hide, click-through, re-annotate).
  - `Alt+Shift+S` / `Alt+Shift+D`: In-place Live OCR & screenshot translation using offline Windows WinRT OCR by default, with optional OpenAI-compatible Vision API support.
- **Multi-Engine Translator**: Side-by-side translation across Google, Baidu, Youdao, and DeepL, plus `Alt+Shift+E` global selection translation with `Ctrl+Enter` in-place replacement.
- **Built-in Developer & Network Tools**: Local DevTools (`dev `: JSON, Base64/URL, JWT, MD5/SHA-256/SHA-512, UUID, Password), Timestamp calculator (`ts `), multi-shell runner (`>` / `sh `: Git Bash, PowerShell, pwsh 7, CMD, WSL), IP & CIDR toolkit (`ip `), and system actions / process killer (`kill `).

## Installation

Requires **Windows 10 / 11 (x64)** with WebView2 Runtime (pre-installed on Windows 11).

Download from [GitHub Releases](https://github.com/yangxiaopeipei/ctrl-ctrl/releases):

- **Installer (Recommended)**: `CtrlCtrl_<version>_x64-setup.exe` (NSIS wizard, installs per-user without admin rights).
- **Portable**: `CtrlCtrl_<version>_x64-portable.zip` (extract and run `CtrlCtrl.exe`).

> **Windows SmartScreen Note**: Releases are built automatically from public source via GitHub Actions without a commercial code-signing certificate. If SmartScreen prompts on first launch, verify the hash against `SHA256SUMS.txt`, click **More info → Run anyway**, or build from source.

## Privacy & Local Storage

- All settings, clipboard history, snippets, and caches stay locally in `%APPDATA%\io.github.yangxiaopeipei.ctrl-ctrl`. No telemetry, no analytics, no cloud sync.
- Network requests are only made on demand when using FX rates, translation engines, IP lookup, or an explicitly configured Vision API. See [SECURITY.md](SECURITY.md) for full details.

## Build from Source

Prerequisites: **Node.js 18+**, **Rust (MSVC toolchain)**, **WebView2**.

```powershell
npm install
npm run tauri -- dev     # Dev mode with hot reload
npm run build            # TypeScript check + Vite production build
cargo test --manifest-path src-tauri/Cargo.toml
npm run build:exe        # Standalone src-tauri/target/release/CtrlCtrl.exe
npm run tauri -- build   # NSIS installer
```

## License

Licensed under the [GNU General Public License v3.0 (GPL-3.0)](LICENSE).
