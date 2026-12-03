# Freehand 桌面版（Windows）

从「快捷方式 → Freehand」打开。Freehand 和 Pi Web 各有自己的窗口、托盘和会话。关闭 Pi Web 不影响 Freehand；点 Freehand 窗口右上角的 × 会收起窗口，托盘可重新打开。Pi Web 的 Agent 菜单仍是 Pi、OpenCode 和 Cline；原有 Pi Web 会话不需要迁移。

Freehand 使用微软原版工作台、提示词、工具调用、上下文和会话格式。移植层只把 Windows 上的 Bash、终端、文件访问和锁接上：Bash 用 Git for Windows，交互终端用 Windows ConPTY。没有 WSL、虚拟机或浏览器前台窗口。Windows 版在当前用户权限下工作，不另外限制这位用户可操作的文件。

模型菜单中的 **Pi Web Models** 读取本机 Pi Web 启用的模型和已有登录，不需要重新填密钥。Pi Web 桌面窗口不用开；上游仍走原来的 Pi 模型服务，包括依赖后台浏览器登录的服务。Freehand 自带的其他模型连接仍可使用。

规则、技能和文件记忆读取本机正本，不复制成 Freehand 的第二套。继续旧对话时也会在下一轮取最新全局规则；按需规则和 Skill 保持按任务读取，项目规则仍只取已信任的目录。记忆用同一个检索入口和主题写入器，测试和定时任务不写，不跨机复制。保留 Freehand 自带的 Bash 和终端；不另装 CLI 或加载 Pi 专用会话工具。

Windows 产物由 `Pi Web Desktop Windows / freehand-native` 的成功运行发布，包含固定版本的 Python 和已移植的 Freehand 内核；复用已验证的 Electron 与本机 Git for Windows、Pi Web 模型运行库。窗口资料和内核分别位于 `%APPDATA%\FreehandDesktop` 和其 `kernel` 子目录。首次安装可用产物的 `runtime/migrate-wsl.py` 导入旧 Freehand 的本地会话、工作区和快照，保留会话 ID，不复制登录凭据、不写入旧磁盘。确认会话和入口无误后才切到新版 Pi Web；旧 WSL 数据留作备份，不作为运行时回退。
