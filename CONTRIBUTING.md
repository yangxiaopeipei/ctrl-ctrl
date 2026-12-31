# Contributing to Ctrl Ctrl

感谢你关注并为 **Ctrl Ctrl** 做出贡献！无论是反馈 Bug、提出功能建议、完善文档还是提交代码 PR，都非常欢迎。

## 开发环境要求

本项目面向 Windows 10 / 11，本地开发需要：

- **Node.js** 18+（推荐 22 LTS）
- **Rust**（stable，`x86_64-pc-windows-msvc` 工具链，包含 Visual Studio C++ Build Tools）
- **Microsoft Edge WebView2 Runtime**（Windows 11 默认自带）

## 本地开发流程

```powershell
# 1. Fork 并克隆仓库
git clone https://github.com/yangxiaopeipei/ctrl-ctrl.git
cd ctrl-ctrl

# 2. 安装前端依赖
npm install

# 3. 启动热重载开发模式
npm run tauri -- dev
```

## 构建与测试

提交 PR 前，请确认以下命令均无报错通过：

```powershell
# 前端类型检查与生产构建
npm run build

# Rust 编译检查与单元测试
cargo check --manifest-path src-tauri/Cargo.toml --all-targets
cargo test --manifest-path src-tauri/Cargo.toml
```

如需本地验证安装包或便携单文件构建：

```powershell
npm run build:exe        # 生成 src-tauri/target/release/CtrlCtrl.exe
npm run tauri -- build   # 生成 NSIS 安装包
```

## 项目结构速览

- `src/`：React 19 + TypeScript 前端界面，按 Tauri 窗口 `label` 在 `src/main.tsx` 中进行懒加载路由与拆包。
- `src-tauri/src/`：Rust 后端与 Windows 原生能力封装（低级键盘钩子、剪贴板监听、WinRT OCR、DWM 窗口截图、长截图拼接、GIF 编码、Everything IPC、SQLite 存储等）。
- `src-tauri/capabilities/`：Tauri 2 窗口权限声明（新增窗口时请记得同步加入）。

## 提交规范

- 请基于 `main` 分支新建特性或修复分支，每个 PR 尽量聚焦单一改动。
- 涉及核心算法、解析器或安全性边界的后端改动，请同步补充 Rust 单元测试（`#[test]`）。
- 如需调整版本号，请确保 `package.json`、`src-tauri/Cargo.toml` 与 `src-tauri/tauri.conf.json` 三处版本号保持一致。

## 许可证

本项目采用 [MIT + No Capture License (MITNC-1.1)](LICENSE)。你提交的贡献也将按此协议发布。
