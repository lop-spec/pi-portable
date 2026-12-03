# Pi Web 桌面版：Freehand

Windows 桌面版的「Agent → Freehand」在原窗口打开 Freehand 工作台。「设置 → 通用 → 会话默认」选择 Freehand 后，从项目点「新建」会用 Freehand。已有 Pi、OpenCode 和 Cline 会话、模型与草稿不变；从顶部「返回 Pi Web」可以切回。

Windows 版在独立的 `PiWebFreehand` WSL2 环境里运行微软的 `freehand-ai` 原包。工作台、Bash、模型切换、MCP、Git、终端、会话、上下文与撤销都由 Freehand 自己处理，Pi Web 不重写提示词、不代跑工具。项目从 Windows 路径映射到 WSL 挂载目录，仍操作原文件；Freehand 会话单独保存。「Pi Web Models」是安装时的默认连接。Freehand 的模型菜单列出 Pi Web 已启用的模型，选中后由同一套 Pi 模型连接发送请求，包括扩展供应商；不用为模型逐个配置或重新登录。Pi Web 桌面版要保持运行，供应商登录凭据留在 Windows。仍可在 Freehand 的 Models 里使用它自己的其他连接。

Freehand 不带命令沙箱。它以普通 Linux 用户运行，但命令仍能访问该用户有权访问的 WSL 和 Windows 文件。

安装使用同一次 `Pi Web Desktop Windows` CI 成功运行的桌面产物和 `pi-web-freehand-wsl-x64`。确认 WSL2 已生效后导入 `PiWebFreehand`，运行 `freehand --version` 和工作台检查，再将本机桌面配置设为 `freehand: true`。未配置的桌面和普通网页版不显示此 Agent。回退可在设置里改回原默认 Agent；无需删除现有会话或 Linux 环境。
