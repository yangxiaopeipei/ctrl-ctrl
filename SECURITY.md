# Security Policy

## 本地数据与安全说明

**Ctrl Ctrl** 是一款本地优先（Local-First）的 Windows 桌面效率工具：

- **数据存储**：配置（`config.json`）、剪贴板与文本片段数据库（`data.db`）、汇率缓存（`fx.json`）及缩略图均保存在本机 `%APPDATA%\io.github.yangxiaopeipei.ctrl-ctrl`，无遥测、无云同步。
- **第三方 API 密钥**：若你在设置中填写了百度/有道/DeepL 翻译或视觉大模型 API Key，这些密钥目前以明文保存在本地 `config.json` 中，仅在调用对应接口时发送到你配置的服务端。请勿将 `config.json` 分享给他人或上传到公开仓库。
- **密码管理器保护**：剪贴板监听器会自动跳过主流密码管理器标记为敏感/排除历史的内容（如 `ExcludeClipboardContentFromMonitorProcessing` 等 Windows 剪贴板格式）。
- **低级键盘钩子与 Shell 执行**：全局双击 `Ctrl` 唤起与文本片段自动展开依赖 Windows 低级键盘钩子（`WH_KEYBOARD_LL`），仅在本地内存中处理按键状态，不会记录或上传击键日志；Shell 模块仅在你显式确认执行时于本机运行命令。

## 报告安全漏洞

如果你发现了安全漏洞（例如剪贴板敏感数据泄露、命令注入、SSRF/越权重定向、权限配置过宽等），请**不要**直接在公开 Issue 中披露利用细节。

请通过以下方式私下反馈：

- 优先使用 GitHub 仓库的 **Security → Advisories → Report a vulnerability**（Private Vulnerability Reporting）。
- 如果该入口暂未开启，可先提交一个不含具体利用细节的 Issue 联系维护者获取私密沟通渠道。

我们会在确认问题后尽快排查、发布修复版本并致谢报告者。
