# Changelog

All notable changes to **Ctrl Ctrl** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.1] - 2026-12-13

- 应用可设置多个别名，同名应用按目标区分。首页展示置顶和常用应用，内置文件索引支持进度反馈和完成后重查。
- 配置按字段更新并原子写入。翻译和视觉密钥迁移到当前 Windows 账户的 DPAPI 保护下，快捷键冲突时保留原绑定。
- 剪贴板支持暂停、应用排除、批量清理和文本编辑。密码复制与粘贴带隐私标记，文件删除和高风险系统操作增加确认。
- 贴图支持会话内重新编辑标注，托盘可批量隐藏和恢复贴图。取色支持刷新，长截图增加拼接撤销、分段导出和本地 OCR，GIF 录制增加容量和丢帧反馈。
- 翻译浮窗支持手动触发、全文读取和流式 AI 结果。改进离线 OCR 分块与语言提示。
- 修复开发工具异常回填、存储单位歧义、时间戳与月底推算。新增命令历史控制和公网 IP 查询开关。
- CI 和发布构建运行前端及浏览器测试。

## [0.1.0] - 2026-12-09

### Added

- **极速启动器核心**：双击 `Ctrl`（支持改为双击 `Alt` / `Shift` 或自定义组合键）唤起，支持应用全拼/首字母/模糊匹配、按使用频率排序、窗口快速切换（`w `）、浏览器书签（`bm `）与 Everything IPC 文件检索（`f ` + 右侧代码/文本/图片/目录实时预览）。
- **剪贴板历史与文本片段**：自动记录文本、图片、色值与文件列表，支持列表/三列卡片双视图、自动跳过密码管理器敏感项、按天数与条数自动清理；内置文本片段（`sn `）与全局缩写自动展开（支持 `{date}`、`{time}`、`{datetime}`、`{timestamp}`、`{uuid}`、`{clipboard}` 动态变量）。
- **截图、长截图、贴图、取色、录屏与 OCR**：
  - `Alt+Shift+A` 区域与 DWM 无阴影窗口截图、像素放大镜取色、1px 方向键/`WASD` 微调、三分法辅助线与 7 件套矢量标注（支持撤销/重做）。
  - 滚动长截图拼接预览与上下裁剪导出。
  - `Alt+Shift+G` 区域录制 GIF（支持鼠标合成、3 秒倒计时、首尾帧裁剪与压缩导出）。
  - `Alt+Shift+P` 全局屏幕取色器。
  - `Alt+Shift+W` 剪贴板图片/文本桌面贴图（缩放、透明度、缩略折叠、靠边隐藏、鼠标穿透、原地补标注）。
  - `Alt+Shift+S` / `Alt+Shift+D` 截图实况 OCR 与原位译文覆盖（默认 Windows 离线 WinRT OCR，可选配 OpenAI 兼容视觉大模型 API）。
- **聚合翻译与划词翻译**：并行对比 Google、百度、有道、DeepL，支持 `Alt+Shift+E` 全局划词翻译与 `Ctrl+Enter` 原地替换。
- **内置效率工具箱**：全能计算与汇率/单位/进制/色值换算（`=` / `calc `）、时间戳与相对日期推算（`ts `）、纯本地开发工具箱（`dev `：JSON / Base64 / URL / JWT / Hash / UUID / 密码）、多终端 Shell 执行器（`>` / `sh `：Git Bash / PowerShell / pwsh 7 / CMD / WSL）、IP 与网络诊断（`ip `：多网卡 / 双出口公网 IP / 归属地 / CIDR）、系统日常操作与进程管理（`kill `）。
- **主题与发布工程**：复古米白 PBT 键帽、极简浅白与深炭键帽三套主题；支持按窗口懒加载拆包、NSIS 安装包与便携版自动化发版流水线。
