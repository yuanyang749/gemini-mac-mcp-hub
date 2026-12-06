# Gemini Mac MCP Hub

面向 macOS（Mac mini 24/7 常驻场景）的 Streamable HTTP & stdio 双模 MCP Hub，打通 **Gemini 网页版 / 桌面端 Custom Apps / 手机端 Gemini App** 与本地 macOS 开发环境、Chrome DevTools 浏览器调试及 Antigravity CLI（`agy`）异步任务调度。

- **环境与依赖**：Node.js `>= 20.0.0`（`package.json` `engines.node`）、`npm`、`git`，以及按需安装的 `rg`（ripgrep）、`python3`、`cloudflared`、`agy`（Antigravity CLI）与 Chrome 浏览器
- **双传输模式**：Streamable HTTP（远程/公网，可选 Cloudflare Named Tunnel）+ stdio（`node src/server.mjs --stdio`，本地 CLI 直连）
- **默认安全策略**：默认 `allowAllPaths: false`、`requireBearerHeader: true`、监听 `127.0.0.1` 回环地址，路径与符号链接均经过沙箱校验
- **灵感来源**：设计思路深受 Windows 平台项目 [441777523/gemini-local-master-hub](https://github.com/441777523/gemini-local-master-hub) 启发，针对 macOS 无头开发与常驻场景从零独立实现（详见文末 [致谢与灵感来源](#致谢与灵感来源)）

> **给 Agent / `agy` 的一键安装指导提示词（可直接复制发给 `agy` 执行）**：
> ```text
> 请在当前 macOS 环境自动安装并初始化 gemini-mac-mcp-hub：
> 1. 检查 Node.js（>= 20.0.0）、npm、git 以及可选依赖（rg / python3 / cloudflared / agy）的可用性；若当前不在仓库内，先克隆 https://github.com/yuanyang749/gemini-mac-mcp-hub.git 并进入目录。
> 2. 执行 `npm install` 安装依赖。
> 3. 若不存在 `config.json`，从 `config.example.json` 复制生成 `config.json`（`chmod 600 config.json`），使用高熵随机值替换 `secretPath`（`/mcp-<32位hex>`）与 `bearerToken`（`<48位hex>`），保持 `requireBearerHeader: true` 与 `allowAllPaths: false`，并将 `allowedRoots` 与 `defaultCwd` 设为当前用户安全工作目录（如 `~/Documents/Playground`）；若用户提供了 `publicDomain` 或 Cloudflare Tunnel 配置需求再一并写入。
> 4. 运行 `npm run verify`（或本地健康检查）验证基础服务与工具可用性；仅在用户明确要求后台常驻或公网隧道时再执行 `bash scripts/hub-ctl.sh install-launchd` 或启动 `npm run daemon`，并在完成后向我汇报配置摘要与连接信息（注意不要泄露完整密钥）。
> ```

---

## 快速开始

### 1. 安装依赖与初始化配置

```bash
git clone https://github.com/yuanyang749/gemini-mac-mcp-hub.git
cd gemini-mac-mcp-hub
npm install
cp config.example.json config.json
chmod 600 config.json
```

编辑 `config.json`，建议替换以下关键字段：
- `secretPath`：修改为高熵随机路径，例如 `/mcp-<32位十六进制随机串>`
- `bearerToken`：修改为高熵随机令牌，例如 `<48位十六进制随机串>`
- `requireBearerHeader`：建议保持 `true`（公网暴露时强烈建议开启）
- `allowedRoots` / `defaultCwd`：设置为你允许 MCP 访问的本地目录（如 `~/Documents/Playground`）
- `publicDomain`：若使用 Cloudflare Tunnel 对外暴露，填入你的公网域名（如 `mcp.example.com`）；若仅本地使用可留空

### 2. 启动方式

- **本地 stdio 模式**：
  ```bash
  npm run start:stdio
  ```
- **本地 HTTP 模式**（默认 `127.0.0.1:28790`）：
  ```bash
  npm start
  ```
- **守护进程模式**（拉起 HTTP 服务、防休眠 `caffeinate` 及已配置的 Cloudflare Tunnel）：
  ```bash
  npm run daemon
  ```
- **自检校验**：
  ```bash
  npm run verify
  ```

---

## 17 个工具总览

| # | 工具名 | 分类 | 核心能力与关键参数 |
| --- | --- | --- | --- |
| 1 | `project_bootstrap` | 项目上下文 | 一键探测项目目录树（`max_depth`）、Git 状态与近期提交、`package.json`、README 与本地记忆 |
| 2 | `batch_search` | 代码检索 | 最多 10 路并发 `rg` 文本搜索（`grep`）与文件名匹配（`find`），按 Max-Min 公平配额分配输出 |
| 3 | `batch_read` | 批量读取 | 最多 10 个文件并发按行号读取（返回 `L1:` 行号），自动公平配额防上下文爆炸 |
| 4 | `batch_edit` | 原子编辑 | 多文件精确文本替换，内存预演校验唯一性、写入失败自动回滚，支持可选 `verify_command` 验证 |
| 5 | `write_file` | 文件写入 | 新建、覆盖或追加写入文件（自动创建父目录并复核路径安全） |
| 6 | `fs_manage` | 文件管理 | `list` / `mkdir` / `move` / `copy` / `delete`；删除默认软移动到 `data/trash/`，禁止删改根目录 |
| 7 | `run_shell` | Shell 执行 | 在受控 `cwd` 下通过 `/bin/zsh -lc` 执行命令（带超时强杀与高危命令黑名单拦截） |
| 8 | `run_script` | 脚本沙盒 | 直接运行一次性 Node.js（`runtime: "node"`）或 Python3（`runtime: "python"`）脚本并清理临时文件 |
| 9 | `git_inspect` | Git 操作 | 受控执行 `status` / `diff` / `log` / `branch` / `show` / `add` / `commit`，拦截破坏性参数 |
| 10 | `browser_devtools` | 浏览器调试 | 桥接 `chrome-devtools-mcp`：`list_tools` / `status` / `reconnect` 或直调任意浏览器 DevTools 工具 |
| 11 | `dispatch_antigravity` | 异步派单 | 启动后台 `agy -p` 任务（支持 `cwd`、`model`、`effort`、`conversation_id`、`add_dirs`、`wait_seconds`） |
| 12 | `get_task_status` | 任务查询 | 查询异步任务状态（`running`/`completed`/`failed`/`cancelled`）与日志尾部（`tail_lines`/`offset`），重启可恢复 |
| 13 | `wait_task` | 任务等待 | 阻塞等待一个或多个 `task_ids`（`mode: "any" \| "all"`，单次上限 25s 防 HTTP 超时） |
| 14 | `list_tasks` | 任务列表 | 按时间倒序列出近期派单任务及状态过滤 |
| 15 | `cancel_task` | 任务取消 | 向异步任务进程组发送 `SIGTERM`（2s 后未退出则 `SIGKILL`） |
| 16 | `local_memory` | 持久记忆 | 读写或按章节追加本地持久化 `data/MEMORY.md`（或指定安全路径记忆文件） |
| 17 | `antigravity_sessions` | 会话读取 | 扫描 `~/.gemini/antigravity/brain/` 列出最近会话与产出，或安全读取指定 `.md` 工件与对话记录 |

---

## Mac mini 24/7 常驻运行配置（`caffeinate` + LaunchAgent）

### 1. Mac mini 系统节能建议
在「系统设置 -> 能源（Energy）」中建议开启：
- **断电后自动启动（Start up automatically after a power failure）**
- **显示器关闭时防止电脑自动进入睡眠**

同时，`src/run-all.mjs` 会在 `config.preventSystemSleep !== false` 时自动伴随拉起：
```bash
/usr/bin/caffeinate -is -w <run-all-pid>
```
该参数只阻止系统空闲休眠、允许显示器正常熄屏，且会在主进程退出时自动结束。

### 2. 安装 LaunchAgent 与启动 Cloudflare Tunnel

如需公网访问，可先创建 `tunnel-config.yml` 配置 Cloudflare Named Tunnel（路由 `<你的域名> -> http://127.0.0.1:28790`），并在 `config.json` 中填写 `publicDomain`。一键注册并拉起系统常驻服务：

```bash
bash scripts/hub-ctl.sh install-launchd
```

安装后会自动生成 LaunchAgent plist（默认 label `com.mcp.gemini-mac-mcp-hub`，可通过 `HUB_LAUNCHD_LABEL` 自定义；配置 `RunAtLoad=true`、`KeepAlive=true`、完整 `SAFE_PATH`），并同时守护：
1. `src/server.mjs`（本地 HTTP MCP 服务，异常退出 3 秒自动拉起）
2. `cloudflared tunnel --config tunnel-config.yml run`（若存在 `tunnel-config.yml`，公网隧道异常退出 3 秒自动拉起）
3. `caffeinate -is -w <pid>`（防休眠守护）

---

## `scripts/hub-ctl.sh` 常用命令

| 命令 | 说明 |
| --- | --- |
| `bash scripts/hub-ctl.sh install-launchd` | 写入 LaunchAgent plist 并通过 `launchctl bootstrap` 立即启动（推荐 24/7 常驻） |
| `bash scripts/hub-ctl.sh uninstall-launchd` | 卸载并移除 LaunchAgent plist |
| `bash scripts/hub-ctl.sh start` | 启动服务（已装 LaunchAgent 则 `kickstart`/`bootstrap`，否则使用 `logs/hub.pid` 后台运行） |
| `bash scripts/hub-ctl.sh stop` | 停止服务（`launchctl bootout` 或终止 PID 进程） |
| `bash scripts/hub-ctl.sh restart` | 重启服务 |
| `bash scripts/hub-ctl.sh status` | 查看 LaunchAgent 状态、本地与公网 `/health` 检查、`cloudflared` 与 `caffeinate` PID |
| `bash scripts/hub-ctl.sh logs [-f]` | 查看或实时追踪 `logs/stdout.log` 与 `logs/stderr.log` |
| `bash scripts/hub-ctl.sh url` | 输出 `current-public-url.txt` 中的私有公网连接地址（切勿外泄） |

端到端自检：
```bash
node scripts/verify.mjs --public
```

---

## Gemini Web / Desktop Custom Apps 接入与「始终允许」设置

1. **获取私有公网 URL**：
   ```bash
   bash scripts/hub-ctl.sh url
   ```
   输出形如 `https://<你的域名>/mcp-<32位十六进制随机路径>`。
2. **添加 Custom App**：
   - 打开 **Gemini 网页版**（`gemini.google.com`），点击左侧边栏 **更多 -> 自定义 -> 关联应用**，点击右上角 **`+ 自定义`**（配置完成后会出现在底部的「自定义应用」列表中）：

     ![Gemini 网页端自定义关联应用入口](docs/images/gemini-mcp-entry.png)

   - 在弹出的 **「连接到 MCP 服务器」** 窗口中，填入上一步获取的完整私有 HTTPS URL；若在 `config.json` 中启用了 `"requireBearerHeader": true`，点击 **其他设置 -> 展开** 配置 `Authorization: Bearer <config.json 中的 bearerToken>`，最后点击 **下一步** 保存：

     <img src="docs/images/gemini-mcp-connect.jpg" alt="连接到 MCP 服务器弹窗配置" width="520" />

3. **设置「Always allow（始终允许）」**：
   - 首次在对话中调用工具时，Gemini 会弹出授权确认框。
   - 建议对高频、只读及轮询类工具选择 **「Always allow / 始终允许」**：
     `project_bootstrap`、`batch_search`、`batch_read`、`git_inspect`、`get_task_status`、`wait_task`、`list_tasks`、`antigravity_sessions`、`local_memory`、`browser_devtools`。
   - 对写入与执行类工具（`batch_edit`、`write_file`、`fs_manage`、`run_shell`、`run_script`、`dispatch_antigravity`、`cancel_task`），可根据信任程度选择「始终允许」或保留单次审批；若经常从手机端远程无人值守派单，建议至少对任务管理与只读查询工具开启「始终允许」。
4. **导入配套 Skill（推荐）**：
   - 在 Gemini 网页版进入 **更多 -> 自定义 -> 技能（Skills）**，新建或导入仓库自带的 [`skills/mac-dev-hub/SKILL.md`](skills/mac-dev-hub/SKILL.md)（按自己的 `allowedRoots` 替换目录示例）；之后在任意对话中直接输入 `/mac-dev-hub` 或 `@mac-dev-hub` 即可按最佳工具调用策略指挥本地 Mac。

---

## 手机端 Gemini App 远程派单用法

同一 Google 账号在网页/桌面端配置好 Custom App 后，手机端 Gemini App 即可直接调用本地 Mac 的全部 17 个工具。长耗时编程/构建任务请按「异步派单 + 轮询」模式使用，避免移动网络或 HTTP 请求超时：

1. **派发任务**：让 Gemini 调用 `dispatch_antigravity`，传入目标 `prompt`、`cwd`（必须在 `allowedRoots` 内）及 `wait_seconds: 20`，立即返回 `task_id` 与初始输出。
2. **持续追踪**：在后续轮次调用 `wait_task`（单次最多等待 25s）或 `get_task_status`（通过 `tail_lines` / `offset` 分页读取日志）。
3. **检查产物与收尾**：任务完成后，通过 `antigravity_sessions` 查看 `~/.gemini/antigravity/brain/<conversation_id>/` 中的汇总文档，或用 `batch_read` / `git_inspect` 复核代码改动；如需中止失控任务，调用 `cancel_task`。

---

## 安全边界与注意事项

- **高熵路径与 Bearer 双重鉴权**：HTTP 服务使用 `crypto.timingSafeEqual` 校验随机 32-hex `secretPath`；默认 `requireBearerHeader: true` 时还会校验 `Authorization: Bearer <bearerToken>`。
- **凭据绝对保密**：`config.json`、`current-public-url.txt`、`tunnel-config.yml` 与 `~/.cloudflared/*.json` 均已加入 `.gitignore` 并设置 `0600` 权限，**严禁截图分享或提交到任何 Git 仓库**。
- **防爆破限流**：仅当 TCP 来源为本机回环（`127.0.0.1` / `::1`）且 `trustProxyHeaders !== false` 时信任 `cf-connecting-ip`；60 秒窗口内鉴权失败超过 30 次自动返回 `429`（`Retry-After: 60`）。
- **路径沙箱与符号链接防逃逸**：默认 `allowAllPaths: false`，所有文件读写、搜索、脚本与派单 `cwd` 均通过 `resolveSafePath` 严格限制在 `allowedRoots` 内，同时校验符号链接真实解析路径，拒绝 `/etc/passwd` 等越界访问。
- **软删除与命令护栏**：`fs_manage delete` 会将文件移动至 `data/trash/` 而非永久删除；`run_shell` 拦截危险破坏性命令（如 `rm -rf /`、`sudo`、`mkfs`、`diskutil erase`）；所有关键调用均脱敏写入 `data/audit.log`。
- **开源协议**：本项目基于 [GNU AGPL-3.0](LICENSE) 开源（与灵感来源项目保持一致；个人与开源项目可免费使用，任何修改、二次分发或基于本项目对外提供网络服务的衍生版本须遵循 AGPL-3.0 协议开源全部对应源码）。

---

## 致谢与灵感来源

本项目在架构设计与核心交互思路上深受 **[441777523/gemini-local-master-hub](https://github.com/441777523/gemini-local-master-hub)**（面向 Windows 平台，基于 GNU AGPL-3.0 开源）启发，谨在此向原作者致谢。主要借鉴与演进自原项目的设计思路包括：

- **远程打通架构**：通过 Streamable HTTP & stdio 双模 MCP Hub 搭配 Cloudflare Named Tunnel，将 Gemini 网页版 / 桌面端 / 手机端 Custom Apps 与本地开发环境打通；
- **面向网页端的高密度工具设计**：通过批处理接口压缩调用轮次，并采用 Max-Min 公平配额截断输出，避免大文件或并发搜索撑爆上下文；
- **浏览器与 Agent 桥接模式**：`chrome-devtools-mcp` 自动附着与隔离回退桥接，以及面向本机 `agy` CLI 的异步派单、持久化状态与分页日志追踪机制；
- **纵深安全实践**：高熵 `secretPath` 常量时间校验、防伪造代理头与按源 IP 403/429 限流，以及基于 `realpath` 的符号链接路径沙箱防逃逸校验。

### 与原始仓库的定位差异

`gemini-mac-mcp-hub` 是针对 **macOS 无头开发与 Mac mini 24/7 常驻运行场景**从零独立编写的实现，未包含原项目的 Windows 桌面 GUI 键鼠自动化（`cua-driver`）、WinRT OCR、模板匹配及 PowerShell 封装，精简聚焦为 17 个核心无头工具，并补充了 macOS 原生 `launchd` 服务管理、`caffeinate` 防休眠、`scutil --proxy` 代理透传与 `zsh` 执行环境适配。

如果你使用的是 **Windows 平台**，或需要完整的**桌面软件 GUI 键鼠操控与屏幕 OCR / 图像识别自动化**能力，强烈建议直接使用原项目：[441777523/gemini-local-master-hub](https://github.com/441777523/gemini-local-master-hub)。
