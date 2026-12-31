<div align="center">

<img src="src/assets/app-icon.png" alt="Ctrl Ctrl" width="84" height="84" />

# Ctrl Ctrl

**An ultra-fast, local-first all-in-one productivity launcher for Windows — summoned by double-tapping `Ctrl`.**

Built with **Tauri 2 + React + TypeScript + Rust**.<br/>
Featuring 3 theme families — Retro Keycap, Windows 11 Pro, and Liquid Glass acrylic (6 light/dark skins with per-family system sync), Windows 11 native rounded corners, and DWM backdrop blur.

[![CI](https://github.com/yangxiaopeipei/ctrl-ctrl/actions/workflows/ci.yml/badge.svg)](https://github.com/yangxiaopeipei/ctrl-ctrl/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/yangxiaopeipei/ctrl-ctrl?include_prereleases&label=Release)](https://github.com/yangxiaopeipei/ctrl-ctrl/releases)
[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red.svg)](LICENSE)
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
  - `Alt+Shift+W` pins clipboard images or text on screen. Hover over a pin to open its floating toolbar. Move a pin while annotating it and it keeps the new position when you finish. Pins also support zoom, opacity, thumbnail mode, edge auto-hide and click-through.
  - `Alt+Shift+S` / `Alt+Shift+D`: In-place Live OCR & screenshot translation using offline Windows WinRT OCR by default, with optional OpenAI-compatible Vision API support.
- **Multi-Engine Translator** supports Google, Microsoft (Bing), Volcengine, Baidu, Youdao, DeepL, DeepLX and multiple streaming AI services. Compare results in the popup or in screenshot translation. Press `Alt+Shift+E` to translate selected text, `Ctrl+Tab` to cycle target languages, and `Ctrl+Enter` to replace the selection. Ctrl Ctrl reads the selection through Windows UI Automation first and falls back to a simulated copy shortcut.
- **Built-in Developer & Network Tools**: Local DevTools (`dev `: JSON, Base64/URL, JWT, MD5/SHA-256/SHA-512, UUID, Password), Timestamp calculator (`ts `), multi-shell runner (`>` / `sh `: Git Bash, PowerShell, pwsh 7, CMD, WSL), IP & CIDR toolkit (`ip `), and system actions / process killer (`kill `).

## Configure AI translation

1. In Settings → AI Services, add an OpenAI-compatible provider or detect the local Magpie gateway. Enter an API key if required and save the connection.
2. In Translation & OCR, select **Add AI translation**, choose the provider, model and translation mode, then save to enable the service. Version 0.1.4 migrates existing AI translation settings automatically.
3. Add or duplicate a service to compare models or prompts. Custom prompts can use `{text}`, `{fromLang}` and `{toLang}`. Changing the mode on one result in the popup reruns only that service.
4. In manual mode, select **Translate all** to send text from the popup. Screenshot translation runs separately. Vision OCR can reuse a provider with a different model. The gateway may forward text, including OCR output, to upstream providers.

## Upgrading to v0.1.1

- First launch migrates existing translation, AI and vision keys to Windows DPAPI protection for the current account. Keep backups private. Moving to another account or PC, or downgrading, may require re-entering keys. The local clipboard and snippet database is preserved.
- Press Ctrl+K on an application to edit aliases. Separate them with commas or spaces and save an empty list to remove them. Confirmation dialogs focus Cancel first. Press Tab then Enter to confirm, or Esc to go back.
- Pause clipboard recording, exclude apps, edit text and select entries in bulk. Apply a new history limit with Enter or Apply. Lowering the limit requires confirmation. Generated passwords carry clipboard privacy flags. While running, Ctrl Ctrl tries to clear them after 60 seconds if the clipboard is unchanged.
- Press R in color-picker mode to refresh. Re-edit annotations in a live pin, or hide and restore all pins from the tray. Reopened pins retain the flattened image. Scroll capture supports one-step undo, segmented saving and local OCR in preview.

## Installation

Requires **Windows 10 / 11 (x64)** with WebView2 Runtime (pre-installed on Windows 11).

Download from [GitHub Releases](https://github.com/yangxiaopeipei/ctrl-ctrl/releases):

- **Installer (Recommended)**: `CtrlCtrl_<version>_x64-setup.exe` (NSIS wizard, installs per-user without admin rights).
- **Portable**: `CtrlCtrl_<version>_x64-portable.zip` (extract and run `CtrlCtrl.exe`).

> **Windows SmartScreen Note**: Releases are built automatically from public source via GitHub Actions without a commercial code-signing certificate. If SmartScreen prompts on first launch, verify the hash against `SHA256SUMS.txt`, click **More info → Run anyway**, or build from source.

## Privacy & Local Storage

- All settings, clipboard history, snippets, and caches stay locally in `%APPDATA%\io.github.yangxiaopeipei.ctrl-ctrl`. No telemetry, no analytics, no cloud sync.
- Network requests are only made on demand when using FX rates, translation engines, IP lookup, an explicitly configured Vision API, or GitHub Releases update checks (auto-check can be disabled in Settings → About; downloads verify `SHA256SUMS.txt` before applying). You can disable automatic public IP requests on opening the IP tool. Manual refresh and public target lookup still use network services. See [SECURITY.md](SECURITY.md) for full details.

## Build from Source

Prerequisites: **Node.js 22.12+**, **Rust (MSVC toolchain)**, **WebView2**.

```powershell
npm ci
npm test                 # Frontend tests including Edge or CHROME_BIN browser checks
npm run tauri -- dev     # Dev mode with hot reload
npm run build            # TypeScript check + Vite production build
cargo test --manifest-path src-tauri/Cargo.toml
npm run build:exe        # Standalone src-tauri/target/release/CtrlCtrl.exe
npm run tauri -- build   # NSIS installer
```

## License

Ctrl Ctrl is source-available under the [MIT + No Capture License (MITNC-1.1)](LICENSE). The license permits commercial use by anyone who is not an Excluded Party, subject to its terms.
