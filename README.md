<div align="center">

<img src="src/assets/app-icon.png" alt="Ctrl Ctrl" width="84" height="84" />

# Ctrl Ctrl

**双击 `Ctrl` 毫秒唤起的 Windows 极速全能效率启动器**

基于 **Tauri 2 + React + TypeScript + Rust**，本地优先存储，无广告无遥测。<br/>
内置键帽（象牙白 / 炭岩黑）、Windows 11 Pro（云瓷蓝 / 深海蓝）与玻璃亚克力（晨雾白 / 暮烟灰）三大主题系列，支持按系列跟随系统深浅色，结合 Windows 11 原生圆角与亚克力毛玻璃质感。

[![CI](https://github.com/yangxiaopeipei/ctrl-ctrl/actions/workflows/ci.yml/badge.svg)](https://github.com/yangxiaopeipei/ctrl-ctrl/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/yangxiaopeipei/ctrl-ctrl?include_prereleases&label=Release)](https://github.com/yangxiaopeipei/ctrl-ctrl/releases)
[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows%2010%2F11%20x64-0078D6.svg)](#安装与使用)

简体中文 | [English](README_EN.md)

</div>

---

<!--
## 界面预览

> 将截图与演示 GIF 放入 `docs/images/`（清单见 `docs/images/README.md`）后，删除本段前后的 HTML 注释即可启用展示。

<div align="center">
  <img src="docs/images/hero-launcher.png" alt="Ctrl Ctrl 主界面" width="820" />
</div>

<br/>

<div align="center">
  <img src="docs/images/demo.gif" alt="Ctrl Ctrl 操作演示" width="760" />
</div>

| 截图与矢量标注 | 实况 OCR 与聚合翻译 |
| :---: | :---: |
| ![截图与标注](docs/images/screenshot-annotate.png) | ![OCR 与聚合翻译](docs/images/ocr-translate.png) |

| 剪贴板历史与文本片段 | 开发工具箱 / IP 与换算 |
| :---: | :---: |
| ![剪贴板与片段](docs/images/clipboard-snippets.png) | ![工具箱与网络](docs/images/devtools-ip.png) |
-->

## v0.1.1 升级提示

- 首次启动会将旧配置中的翻译、AI 与视觉 API 密钥迁移到当前 Windows 用户的 DPAPI 保护下。迁移前请妥善备份。跨电脑、跨账户或回退旧版时可能需要重新填写密钥。剪贴板和文本片段数据库仍保留在本机。
- 在应用搜索结果按 `Ctrl+K`，选择「编辑应用别名」，用空格或逗号分隔多个别名，留空保存即可清除。文件移至回收站、结束进程等操作默认聚焦「取消」。按 `Tab` 选中「确认」后按 `Enter` 执行，按 `Esc` 返回。
- 剪贴板支持暂停、排除应用、批量操作和文本编辑。修改保留条数后按 `Enter` 或点击「应用」，调低上限时还需确认。开发工具生成的密码使用带隐私标记的剪贴板通道，应用运行期间约 60 秒后尝试清除，期间复制的新内容会保留。
- 在全局取色模式按 R 刷新画面。贴图在本次窗口内保留可编辑标注，关闭恢复后仅保留合成图片。托盘可隐藏和显示全部贴图。长截图可撤销最近一次拼接、分段保存或在预览中使用本地 OCR。

## 功能概览

| 模块 | 说明 |
| --- | --- |
| **应用与窗口直达** | 双击 `Ctrl` 唤起（可自定义为双击 `Alt`/`Shift` 或组合键）；支持全拼、首字母与模糊匹配（如 `wx` → 微信、`vsc` → VS Code）；按使用频率排序；输入 `w ` 搜索并瞬间切换已打开窗口 |
| **全能计算与换算** | 搜索框直接支持数学函数（`sqrt(144)`、`pi`）、汇率换算（`100 usd to cny`、`500里拉`）、单位换算（`512mb to gb`、`37c to f`、`10km to mi`）、进制转换（`0xff`、`255 to bin`）与色值互转（`#3b82f6`） |
| **时间戳工具 (Timestamp)** | 输入 `ts ` 或 `Ctrl+5` 进入独立时间戳与日期推算工具：实时秒/毫秒时钟、双向转换、当日零点戳、相对日期加减推算（`now + 7d`、`-3h`） |
| **剪贴板历史** | 自动记录文本、图片、色值与文件列表；支持列表预览 / 3 列卡片双视图；按天数自动过期清理（默认 30 天）+ 条数上限（默认 500 条）+ 孤立图片清理；自动跳过密码管理器敏感内容 |
| **文本片段 (Snippets)** | 输入 `sn ` 或 `Ctrl+4` 管理常用短语模板；支持 `{date}`、`{time}`、`{datetime}`、`{timestamp}`、`{uuid}`、`{clipboard}` 动态变量，以及全局缩写（如 `;mail`）自动展开 |
| **文件与书签搜索** | 优先通过 Everything IPC 毫秒级全盘检索（未开启时提示并支持一键启动），右侧实时预览代码/文本、图片与目录内容；自动读取 Edge / Chrome / Brave 本地书签（`bm `） |
| **聚合翻译** | Google（免 Key 接口，支持自定义反代）、微软（Bing）、火山、百度、有道、DeepL、DeepLX 与 AI 多源并行对比翻译；单词显示音标与词性释义；支持 `Alt+Shift+E` 全局划词翻译（优先 UIA 无感取词），`Ctrl+Tab` 切换目标语言，`Ctrl+Enter` 直接替换回原应用 |
| **截图、长截图、取色、贴图与 OCR** | `Alt+Shift+A` 区域/窗口截图（DWM 真实无阴影窗口吸附、像素放大镜取色、1px 方向键/`WASD` 微调、边缘磁吸、三分法辅助线、矢量标注与撤销重做）；支持**滚动长截图拼接与四边裁剪**；`Alt+Shift+P` 全局取色器；`Alt+Shift+G` 区域录制 GIF（含首尾裁剪与压缩导出）；`Alt+Shift+W` 剪贴板图片/文本贴图（滚轮缩放、调透明度、缩略折叠、靠边隐藏、鼠标穿透、原地补标注）；`Alt+Shift+S` / `Alt+Shift+D` 截图实况 OCR 与原位译文覆盖（默认 Windows 离线 WinRT OCR，可选配 OpenAI 兼容视觉 API） |
| **开发工具箱** | 输入 `dev ` 或 `Ctrl+6` 打开纯本地开发工具箱：JSON 格式化/压缩、Base64 / URL 编解码、JWT 解析与过期检测、MD5 / SHA-256 / SHA-512 哈希、UUID 与强密码生成 |
| **Shell 终端命令** | 输入 `>` 或 `sh `（或 `Ctrl+7`）直接执行终端命令；支持自由切换 **`sh / Bash`（Git Bash）**、**`PowerShell`**、**`pwsh 7`**、**`CMD`**、**`WSL`**，可内联查看输出或 `Ctrl+Enter` 拉起独立终端窗口 |
| **IP 与网络工具** | 输入 `ip ` 或 `Ctrl+8` 查看本机多网卡 IPv4/IPv6/MAC/网关、**国内直连 + 代理双出口公网 IP** 与运营商，支持查询任意 IP / 域名归属地与 CIDR 子网划分（`192.168.1.0/24`） |
| **系统日常操作** | 锁屏、睡眠、休眠、息屏、关机、重启、注销、清空回收站、切换系统深浅色模式、静音、任务管理器、重启资源管理器，以及 `kill ` 按内存查看并结束进程（危险操作默认聚焦取消，按 `Tab` 选择确认，再按 `Enter` 执行） |

## 安装与使用

系统要求：**Windows 10 / 11 (x64)**，需已安装系统自带的 Microsoft Edge WebView2 Runtime。

前往 [GitHub Releases](https://github.com/yangxiaopeipei/ctrl-ctrl/releases) 下载最新版本：

- **安装版（推荐）**：`CtrlCtrl_<version>_x64-setup.exe`，NSIS 中文/英文安装向导，默认当前用户目录安装（无需管理员权限）。
- **便携版**：`CtrlCtrl_<version>_x64-portable.zip`，解压后直接运行 `CtrlCtrl.exe`。

> **Windows SmartScreen 提示**：由于本项目暂未购买商业代码签名证书，首次运行安装包或可执行文件时 Windows 可能弹出「Windows 已保护你的电脑」提示。所有正式版本均由本仓库 [GitHub Actions](https://github.com/yangxiaopeipei/ctrl-ctrl/actions/workflows/release.yml) 从公开源码自动编译，你可以核对发行页附带的 `SHA256SUMS.txt` 后点击「更多信息 → 仍要运行」，或直接按下方步骤从源码自行编译：
>
> ```powershell
> Get-FileHash .\CtrlCtrl_0.1.4_x64-setup.exe -Algorithm SHA256
> ```

## 快捷键与指令

| 按键 / 指令 | 作用 |
| --- | --- |
| `Ctrl` `Ctrl` | 唤起 / 隐藏启动器 |
| `f` + 空格 / `Ctrl+1` | 本地文件搜索 |
| `cb` + 空格 / `Ctrl+2` / `Alt+Shift+C` | 剪贴板历史 |
| `tr` + 空格 / `Ctrl+3` / `Alt+Shift+E` | 聚合翻译 / 划词翻译 |
| `Alt+Shift+A` / `ss` | 区域与窗口截图（含标注、取色、长截图入口、快速保存与另存为） |
| `Alt+Shift+S` / `ocr` | 截图 OCR（原位实况文本提取） |
| `Alt+Shift+D` / `sstr` | 截图翻译（原位译文覆盖，可一键展开聚合翻译） |
| `Alt+Shift+G` / `gif` | 区域录制 GIF（含预览裁剪与压缩导出） |
| `Alt+Shift+P` / `pick` | 全局屏幕取色器 |
| `Alt+Shift+W` / `pin` | 剪贴板图片/纯文本贴图置顶 |
| `long` / `scroll` / 托盘菜单 | 滚动长截图（支持手动滚轮与自动滚动拼接、预览裁剪） |
| `sn` + 空格 / `Ctrl+4` | 文本片段（Snippets） |
| `ts` + 空格 / `Ctrl+5` | 时间戳与日期推算工具（Timestamp） |
| `dev` + 空格 / `Ctrl+6` | 开发工具箱 |
| `>` / `sh` + 空格 / `Ctrl+7` | 执行 Shell 命令（可选 `sh` / `PS` / `pwsh` / `CMD` / `WSL`） |
| `ip` + 空格 / `Ctrl+8` | IP 与网络工具（本机网卡 / 双公网出口 / 归属地 / CIDR） |
| `=` / `calc` + 空格 / `Ctrl+9` | 全能计算与换算面板（汇率 `fx`、单位 `unit`、进制 `radix`、色值 `color` 可直达对应分页） |
| `/` | 全部功能目录（`Ctrl+P` 可将功能置顶到首页） |
| `w` / `bm` / `kill` + 空格 | 窗口切换 / 浏览器书签 / 结束进程 |
| `g` / `bd` / `gh` + 空格 | Google / 百度 / GitHub 网页搜索 |
| `Ctrl+0` | 返回主搜索 |
| `Ctrl+Enter` | 打开应用或文件所在文件夹（自动解析 `.lnk` 真实路径并定位选中）/ 替换译文 / 外部终端运行 |
| `Ctrl+K` / 右键列表项 | 打开动作面板（管理员运行、在此目录打开终端、复制文件实体、移至回收站、首页置顶） |
| `Alt+1…9` | 快速执行第 N 项（按住 `Alt` 键帽高亮） |
| `Ctrl+,` | 打开偏好设置 |

## 隐私与联网说明

Ctrl Ctrl 坚持**本地优先、透明可控**原则，不含任何统计、埋点或后台遥测：

- **本地存储**：所有配置、剪贴板历史、文本片段与索引缓存均保存在本机 `%APPDATA%\io.github.yangxiaopeipei.ctrl-ctrl`（包含 `config.json`、`data.db`、`fx.json`、`clips/` 和 `icons/`）。
- **键盘钩子与剪贴板**：全局双击唤起和文本片段自动展开使用 Windows 低级键盘钩子（`WH_KEYBOARD_LL`），仅在内存中判断触发条件，不记录击键日志；剪贴板监听自动跳过主流密码管理器标记的敏感条目。
- **按需联网清单**（仅在触发对应功能时发起请求）：
  - **汇率换算**：每 12 小时按需拉取一次公开汇率（`open.er-api.com` / `currency-api`）并缓存到本地 `fx.json`。
  - **聚合翻译**：按启用顺序展示 Google、微软、火山、百度、有道、DeepL、DeepLX 和 AI 的结果。AI 翻译默认关闭，启用后会将原文（包括截图识别出的文字）和翻译指令发送给所选服务商。Magpie 可能将请求转发给上游模型。翻译浮窗的手动模式下，点击「翻译全部」才会向各就绪的引擎发送文本。截图翻译单独触发。
  - **版本更新检查**：默认在启动后静默检查一次 GitHub Releases（可在「设置 → 关于」关闭为纯手动检查），下载安装包与便携版前强制核对 `SHA256SUMS.txt`，复用已配置的代理设置。
  - **截图 OCR / 翻译**：默认使用 Windows 系统内置离线 WinRT OCR（完全不联网）；仅当你主动切换并配置 OpenAI 兼容视觉模型 API 时才发送截图选区。
  - **IP 与网络工具**：可关闭进入 `ip ` 时自动查询公网出口。主动刷新和查询公网目标仍会联网（百度企服、`ipip.net`、`ipw.cn`、`ipwho.is`、`ipinfo.io`）。私网和回环地址在本地判断。

更多安全细节请参见 [SECURITY.md](SECURITY.md)。

## 配置 AI 翻译

1. 在「设置 → AI 服务」点击「+ 添加服务商」，填写 OpenAI 兼容接口地址和密钥并保存。使用本机网关时可点击「检测本机 Magpie」。检测会读取网关地址并检查模型列表接口，不读取 Magpie 的密钥。若网关要求鉴权，请自行填写密钥。
2. 在「翻译与 OCR」点击「+ 添加 AI 翻译」，选择服务商，获取模型列表或手动填写模型 ID。这里的「测试连接」会向模型发送“你好”，可能产生费用。选择翻译模式并保存，新服务会自动启用。
3. 要对比不同模型或提示词，可重复添加服务或复制已有服务。自定义提示词支持原文 `{text}`、源语言 `{fromLang}` 和目标语言 `{toLang}`。升级到 v0.1.4 时，旧版 AI 翻译配置会自动迁移。
4. 按 `Alt+Shift+E` 翻译选中的文字。手动模式下，点击「翻译全部」后才会发送原文。在浮窗中切换某个 AI 服务的模式，只会重新请求该服务。
5. 截图翻译可用 Windows OCR 提取文字，再由 AI 按行或段落翻译。视觉 OCR 可复用已保存的服务商连接，也可配置独立接口，视觉模型单独选择。

## 从源码开发与构建

环境要求：**Node.js 22.12+**、**Rust（MSVC 工具链）**、**WebView2**（Windows 10/11 自带）。

```powershell
npm ci
npm test                 # 前端与浏览器回归测试，浏览器默认使用 Edge，也可指定 CHROME_BIN
npm run tauri -- dev     # 开发模式（前后端热重载）
npm run build            # 前端 TypeScript 类型检查 + Vite 构建
cargo test --manifest-path src-tauri/Cargo.toml   # 运行 Rust 单元测试
npm run build:exe        # 编译独立可运行的 src-tauri/target/release/CtrlCtrl.exe
npm run tauri -- build   # 打包 NSIS 安装包
```

## 参与贡献与变更记录

- 贡献指引：[CONTRIBUTING.md](CONTRIBUTING.md)
- 更新日志：[CHANGELOG.md](CHANGELOG.md)
- 安全策略：[SECURITY.md](SECURITY.md)

## License

本项目按 [MIT + No Capture License (MITNC-1.1)](LICENSE) 提供源码。除协议定义的排除方外，任何人均可在遵守协议条款的前提下商用。
