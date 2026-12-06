#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { config, SAFE_PATH, resolveSafePath, truncateText, audit } from "./config.mjs";
import {
  projectBootstrapSafe,
  batchSearchSafe,
  batchReadSafe,
  batchEditSafe,
  writeFileSafe,
  fsManageSafe,
  runShellSafe,
  runScriptSafe,
  gitInspectSafe,
  localMemorySafe
} from "./local-tools.mjs";
import {
  configureDevtoolsBridge,
  getDevtoolsStatus,
  listDevtoolsTools,
  reconnectDevtoolsBridge,
  callDevtoolsTool,
  closeDevtoolsBridge
} from "./devtools-bridge.mjs";
import {
  dispatchAntigravity,
  getTaskStatus,
  waitTask,
  listTasks,
  cancelTask,
  antigravitySessions
} from "./task-manager.mjs";

const SERVICE_NAME = "gemini-mac-mcp-hub";
const SERVICE_VERSION = "1.0.0";
const MAX_BODY_BYTES = 10 * 1024 * 1024;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_FAILURES = 30;
const LOOPBACK_IPS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Mcp-Session-Id",
  "Access-Control-Max-Age": "86400"
};

// Configure DevTools bridge options on module startup (lazy connection happens on demand).
configureDevtoolsBridge({
  nodeExe: config.nodePath,
  browserUrl: config.chromeDevtoolsBrowserUrl,
  userDataDir: config.chromeDevtoolsUserDataDir,
  isolated: Boolean(config.chromeDevtoolsIsolated)
});

function textResult(text) {
  return {
    content: [{ type: "text", text: truncateText(text) }]
  };
}

function jsonResult(data) {
  return {
    content: [{ type: "text", text: truncateText(JSON.stringify(data, null, 2)) }]
  };
}

function errorResult(err) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    content: [{ type: "text", text: truncateText(message) }],
    isError: true
  };
}

function normalizeMcpResult(result) {
  if (!result || !Array.isArray(result.content)) {
    return jsonResult(result);
  }
  const content = result.content.map((item) =>
    item && item.type === "text" && typeof item.text === "string"
      ? { ...item, text: truncateText(item.text) }
      : item
  );
  if (content.length === 0 && result.structuredContent === undefined) {
    content.push({ type: "text", text: "(empty result)" });
  }
  return { ...result, content };
}

function wrapTool(name, handler) {
  return async (args) => {
    try {
      return await handler(args ?? {});
    } catch (err) {
      audit("mcp_tool_error", {
        tool: name,
        error: err instanceof Error ? err.message : String(err)
      });
      return errorResult(err);
    }
  };
}

const TOOL_DEFINITIONS = [
  {
    name: "project_bootstrap",
    title: "Project Bootstrap",
    description:
      "一键获取项目目录树、Git 状态/最近提交、package.json、README 与记忆摘要，减少多轮探索 / Inspect project directory tree, git status/recent commits, package.json, README, and memory in one call.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      path: z
        .string()
        .optional()
        .describe("项目根目录路径（默认 config.defaultCwd）/ Project root directory path (defaults to config.defaultCwd)"),
      max_depth: z
        .number()
        .int()
        .min(1)
        .max(5)
        .optional()
        .describe("目录树递归深度 1-5（默认 2）/ Directory tree depth 1-5 (default: 2)")
    },
    handler: async (args) => textResult(await projectBootstrapSafe(args))
  },
  {
    name: "batch_search",
    title: "Batch Search",
    description:
      "单次最多并行执行 10 条 ripgrep 内容搜索(grep)或文件名查找(find)，并按水填充预算截断 / Run up to 10 parallel ripgrep content (grep) or filename (find) queries with fair budget allocation.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      queries: z
        .array(
          z.object({
            type: z
              .enum(["grep", "find"])
              .optional()
              .describe("搜索类型：grep（内容匹配）或 find（文件查找），默认 grep / Search type: grep or find (default: grep)"),
            path: z
              .string()
              .optional()
              .describe("搜索目录路径（默认 config.defaultCwd）/ Directory path to search"),
            query: z
              .string()
              .optional()
              .describe("grep 必填正则或关键词；find 为可选文件名过滤子串 / Regex/text for grep; optional filename filter for find"),
            glob: z
              .string()
              .optional()
              .describe("可选 glob 过滤，如 '*.mjs' / Optional glob pattern, e.g. '*.mjs'"),
            case_sensitive: z
              .boolean()
              .optional()
              .describe("是否区分大小写（默认 false）/ Case-sensitive match (default: false)"),
            max_results: z
              .number()
              .int()
              .min(1)
              .max(200)
              .optional()
              .describe("单条查询最大返回条目 1-200（默认 50）/ Max results per query 1-200 (default: 50)")
          })
        )
        .min(1)
        .max(10)
        .describe("1-10 条并行搜索查询 / 1-10 parallel search queries"),
      max_chars: z
        .number()
        .int()
        .min(500)
        .optional()
        .describe("总输出字符预算（默认 24000）/ Total output character budget (default: 24000)")
    },
    handler: async (args) => textResult(await batchSearchSafe(args))
  },
  {
    name: "batch_read",
    title: "Batch Read",
    description:
      "单次并行读取最多 10 个文件的指定行范围（带 L 行号，大文件自动流式读取与公平预算分配）/ Read up to 10 files with line ranges and L-prefixed line numbers in parallel.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      files: z
        .array(
          z.object({
            path: z.string().describe("要读取的文件路径 / File path to read"),
            start_line: z
              .number()
              .int()
              .min(1)
              .optional()
              .describe("起始行号（从 1 开始）/ 1-based start line"),
            end_line: z
              .number()
              .int()
              .min(1)
              .optional()
              .describe("结束行号（含）/ 1-based inclusive end line")
          })
        )
        .min(1)
        .max(10)
        .describe("1-10 个待读取文件 / 1-10 files to read in parallel"),
      max_chars: z
        .number()
        .int()
        .min(500)
        .optional()
        .describe("总输出字符预算（默认 28000）/ Total output character budget (default: 28000)")
    },
    handler: async (args) => textResult(await batchReadSafe(args))
  },
  {
    name: "batch_edit",
    title: "Batch Edit",
    description:
      "跨文件原子批量精确文本替换（任一失败自动全量回滚），可选执行编辑后校验命令 / Atomic multi-file exact search-and-replace with automatic rollback and optional verification command.",
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      edits: z
        .array(
          z.object({
            path: z.string().describe("目标文件路径 / Target file path"),
            target: z.string().min(1).describe("需精确匹配的原文片段 / Exact text snippet to replace"),
            replacement: z.string().describe("替换后的新文本 / Replacement text"),
            replace_all: z
              .boolean()
              .optional()
              .describe("是否替换全部匹配（默认 false，要求唯一匹配）/ Replace all occurrences (default: false)")
          })
        )
        .min(1)
        .describe("原子批量编辑项列表 / Atomic list of edits"),
      verify_command: z
        .string()
        .optional()
        .describe("可选：全部写盘后执行的校验命令 / Optional shell command to verify after writing"),
      verify_cwd: z
        .string()
        .optional()
        .describe("可选：校验命令的工作目录 / Optional working directory for verify_command")
    },
    handler: async (args) => jsonResult(await batchEditSafe(args))
  },
  {
    name: "write_file",
    title: "Write File",
    description:
      "安全创建、覆盖或追加写入允许目录内的文件（自动创建父目录）/ Safely write, overwrite, or append a file inside allowedRoots (auto-creates parent dirs).",
    annotations: { destructiveHint: false, openWorldHint: false },
    inputSchema: {
      path: z.string().describe("目标文件路径 / Target file path"),
      content: z.string().describe("写入的文本内容 / Text content to write"),
      append: z
        .boolean()
        .optional()
        .describe("是否追加到文件末尾（默认 false）/ Append to file end (default: false)"),
      overwrite: z
        .boolean()
        .optional()
        .describe("非追加模式下是否覆盖已有文件（默认 true）/ Overwrite if file exists (default: true)")
    },
    handler: async (args) => jsonResult(writeFileSafe(args))
  },
  {
    name: "fs_manage",
    title: "Filesystem Manage",
    description:
      "安全文件系统管理：list 列目录树、mkdir 建目录、move 移动、copy 复制、delete 移入回收站软删除 / Safe filesystem operations: list, mkdir, move, copy, and soft delete to trash.",
    annotations: { destructiveHint: false, openWorldHint: false },
    inputSchema: {
      action: z
        .enum(["list", "mkdir", "move", "copy", "delete"])
        .describe("操作类型：list | mkdir | move | copy | delete（软删除至 data/trash）/ Action: list, mkdir, move, copy, or soft delete"),
      path: z
        .string()
        .optional()
        .describe("目标路径（list 时可省略默认为 defaultCwd）/ Target path"),
      dest: z
        .string()
        .optional()
        .describe("move 或 copy 的目标路径 / Destination path for move or copy"),
      max_depth: z
        .number()
        .int()
        .min(1)
        .max(5)
        .optional()
        .describe("list 时的目录递归深度 1-5（默认 2）/ Directory depth 1-5 for list (default: 2)")
    },
    handler: async (args) => jsonResult(fsManageSafe(args))
  },
  {
    name: "run_shell",
    title: "Run Shell",
    description:
      "在允许目录内通过 zsh 执行命令（带危险模式拦截、超时强杀进程组与输出截断）/ Execute a zsh command inside allowedRoots with destructive-command blocking, timeout kill, and truncated output.",
    annotations: { destructiveHint: true, openWorldHint: false },
    inputSchema: {
      command: z.string().min(1).describe("要执行的 zsh 命令 / zsh command to execute"),
      cwd: z
        .string()
        .optional()
        .describe("工作目录（默认 config.defaultCwd）/ Working directory (defaults to config.defaultCwd)"),
      timeout_ms: z
        .number()
        .int()
        .min(1000)
        .max(300000)
        .optional()
        .describe("超时毫秒数 1000-300000（默认 60000）/ Timeout in ms 1000-300000 (default: 60000)")
    },
    handler: async (args) => jsonResult(await runShellSafe(args))
  },
  {
    name: "run_script",
    title: "Run Script",
    description:
      "在临时文件中执行 Node.js 或 Python 脚本，免去 shell 引号转义并自动清理临时脚本 / Execute a Node.js or Python script via temporary file with automatic cleanup.",
    annotations: { destructiveHint: true, openWorldHint: false },
    inputSchema: {
      runtime: z
        .enum(["node", "python"])
        .optional()
        .describe("脚本运行时：node 或 python（默认 node）/ Script runtime: node or python (default: node)"),
      code: z.string().min(1).describe("脚本文本源码 / Script source code"),
      cwd: z
        .string()
        .optional()
        .describe("工作目录（默认 config.defaultCwd）/ Working directory (defaults to config.defaultCwd)"),
      args: z
        .array(z.string())
        .optional()
        .describe("传给脚本的命令行参数数组 / Command-line arguments passed to the script"),
      timeout_ms: z
        .number()
        .int()
        .min(1000)
        .max(300000)
        .optional()
        .describe("超时毫秒数 1000-300000（默认 60000）/ Timeout in ms 1000-300000 (default: 60000)")
    },
    handler: async (args) => jsonResult(await runScriptSafe(args))
  },
  {
    name: "git_inspect",
    title: "Git Inspect",
    description:
      "安全执行常用 Git 操作（status/diff/log/branch/show/add/commit），拦截强推、硬重置与删分支等危险参数 / Safe git operations (status/diff/log/branch/show/add/commit) blocking destructive flags.",
    annotations: { destructiveHint: false, openWorldHint: false },
    inputSchema: {
      action: z
        .enum(["status", "diff", "log", "branch", "show", "add", "commit"])
        .optional()
        .describe("Git 子命令（默认 status）/ Git subcommand (default: status)"),
      cwd: z
        .string()
        .optional()
        .describe("Git 仓库目录（默认 config.defaultCwd）/ Git repository directory"),
      args: z
        .array(z.string())
        .optional()
        .describe("附加参数列表（拦截 --force/-f/--hard/-D/--delete）/ Extra git arguments")
    },
    handler: async (args) => jsonResult(await gitInspectSafe(args))
  },
  {
    name: "browser_devtools",
    title: "Browser DevTools",
    description:
      "复用本机 Chrome DevTools MCP 桥接控制浏览器：支持 status/list_tools/reconnect 或直接调用任意 chrome-devtools-mcp 工具 / Control local Chrome via DevTools MCP bridge: 'status', 'list_tools', 'reconnect', or any chrome-devtools-mcp tool name.",
    annotations: { openWorldHint: true },
    inputSchema: {
      action: z
        .string()
        .min(1)
        .describe("'list_tools' | 'status' | 'reconnect' 或任意 chrome-devtools-mcp 工具名（如 new_page/navigate_page/take_screenshot）/ 'list_tools' | 'status' | 'reconnect' or any chrome-devtools-mcp tool name"),
      args: z
        .record(z.string(), z.any())
        .optional()
        .describe("传给 DevTools 工具的参数对象或 reconnect 覆盖配置 / Arguments object for the DevTools tool or reconnect overrides"),
      timeout_ms: z
        .number()
        .positive()
        .optional()
        .describe("调用超时毫秒数（默认 60000）/ Tool call timeout in ms (default: 60000)")
    },
    handler: async ({ action, args = {}, timeout_ms }) => {
      if (action === "status") {
        return jsonResult(getDevtoolsStatus());
      }
      if (action === "list_tools") {
        return jsonResult(await listDevtoolsTools());
      }
      if (action === "reconnect") {
        return jsonResult(await reconnectDevtoolsBridge(args));
      }
      const res = await callDevtoolsTool(action, args, timeout_ms);
      return normalizeMcpResult(res);
    }
  },
  {
    name: "dispatch_antigravity",
    title: "Dispatch Antigravity",
    description:
      "异步派发任务给本机 Antigravity (agy -p) 独立执行编码或分析任务，支持立即返回 task_id 或短等待结果 / Dispatch an async task to local Antigravity CLI (agy -p) and return task_id immediately or after wait_seconds.",
    annotations: { destructiveHint: true, openWorldHint: true },
    inputSchema: {
      prompt: z.string().min(1).describe("派发给 Antigravity 的完整任务指令 / Prompt task for agy -p"),
      cwd: z
        .string()
        .optional()
        .describe("任务工作目录（默认 config.defaultCwd）/ Working directory inside allowedRoots"),
      model: z.string().optional().describe("可选：指定模型名 / Optional model override"),
      effort: z
        .enum(["low", "medium", "high", "xhigh", "max"])
        .optional()
        .describe("可选：推理深度 low|medium|high|xhigh|max / Optional reasoning effort"),
      mode: z
        .enum(["auto", "accept-edits", "plan"])
        .optional()
        .describe("可选：执行模式 auto|accept-edits|plan（默认 auto）/ Optional execution mode (default: auto)"),
      conversation_id: z
        .string()
        .optional()
        .describe("可选：续接既有 Antigravity 会话 ID / Optional conversation ID to resume"),
      add_dirs: z
        .array(z.string())
        .optional()
        .describe("可选：额外挂载的工作区目录列表 / Optional extra directories (--add-dir)"),
      skip_permissions: z
        .boolean()
        .optional()
        .describe("是否自动跳过权限确认（默认 true）/ Auto-skip permission prompts (default: true)"),
      wait_seconds: z
        .number()
        .min(0)
        .optional()
        .describe("派发后同步等待秒数（上限 25 秒，0 表示立即返回）/ Seconds to wait before returning (capped at 25s, default: 0)")
    },
    handler: async (args) => jsonResult(await dispatchAntigravity(args))
  },
  {
    name: "get_task_status",
    title: "Get Task Status",
    description:
      "查询 Antigravity 后台任务状态、退出码与日志末尾（重启服务后仍可从磁盘读取）/ Get status, exit code, and trailing log lines of an Antigravity background task.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      task_id: z.string().min(1).describe("任务 ID / Task ID returned by dispatch_antigravity"),
      tail_lines: z
        .number()
        .int()
        .min(1)
        .max(2000)
        .optional()
        .describe("返回末尾日志行数（默认 80）/ Number of trailing log lines (default: 80)"),
      offset: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("可选：从第几行偏移开始读取日志 / Optional 0-based line offset for log slice")
    },
    handler: async (args) => jsonResult(await getTaskStatus(args))
  },
  {
    name: "wait_task",
    title: "Wait Task",
    description:
      "阻塞等待一个或多个 Antigravity 后台任务完成（mode: any 或 all，单次最长 25 秒防网关超时）/ Wait for one or more Antigravity background tasks ('any' or 'all', capped at 25s).",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      task_ids: z
        .array(z.string().min(1))
        .min(1)
        .describe("要等待的任务 ID 数组 / List of task IDs to wait for"),
      mode: z
        .enum(["any", "all"])
        .optional()
        .describe("等待模式：any（任一完成即返回，默认）或 all（全部完成）/ Wait mode: 'any' (default) or 'all'"),
      timeout_seconds: z
        .number()
        .min(1)
        .optional()
        .describe("最长等待秒数（默认 20，服务端上限 25）/ Max wait seconds (default: 20, capped at 25s)")
    },
    handler: async (args) => jsonResult(await waitTask(args))
  },
  {
    name: "list_tasks",
    title: "List Tasks",
    description:
      "按最新优先列出近期 Antigravity 后台任务，可按状态过滤 / List recent Antigravity background tasks sorted newest first with optional status filter.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      limit: z
        .number()
        .int()
        .min(1)
        .max(200)
        .optional()
        .describe("返回最大条数（默认 20）/ Max tasks to list (default: 20)"),
      status: z
        .enum(["running", "completed", "failed", "cancelled"])
        .optional()
        .describe("可选：按状态过滤 running|completed|failed|cancelled / Optional status filter")
    },
    handler: async (args) => jsonResult(await listTasks(args))
  },
  {
    name: "cancel_task",
    title: "Cancel Task",
    description:
      "终止运行中的 Antigravity 后台任务（向进程组发送 SIGTERM，2 秒后未退出则 SIGKILL）/ Cancel a running Antigravity background task (SIGTERM then SIGKILL on its process group).",
    annotations: { destructiveHint: true, openWorldHint: false },
    inputSchema: {
      task_id: z.string().min(1).describe("要取消的任务 ID / Task ID to cancel")
    },
    handler: async (args) => jsonResult(await cancelTask(args))
  },
  {
    name: "local_memory",
    title: "Local Memory",
    description:
      "读写持久化本地 Markdown 记忆文件（默认 data/MEMORY.md），支持 read/append/replace / Read, append, or replace persistent Markdown memory (defaults to data/MEMORY.md).",
    annotations: { destructiveHint: false, openWorldHint: false },
    inputSchema: {
      action: z
        .enum(["read", "append", "replace"])
        .optional()
        .describe("操作类型：read（默认）| append | replace / Action: read (default), append, or replace"),
      content: z
        .string()
        .optional()
        .describe("append 或 replace 时的 Markdown 文本 / Markdown content for append or replace"),
      section: z
        .string()
        .optional()
        .describe("append 时可选的二级标题名称 / Optional section heading when appending"),
      file_path: z
        .string()
        .optional()
        .describe("可选：自定义记忆文件路径（默认 data/MEMORY.md）/ Optional custom memory file path")
    },
    handler: async (args) => jsonResult(localMemorySafe(args))
  },
  {
    name: "antigravity_sessions",
    title: "Antigravity Sessions",
    description:
      "浏览本机 Antigravity 历史会话与产物（~/.gemini/antigravity/brain），支持列出或读取产物/对话记录 / List recent local Antigravity sessions/artifacts or read a specific artifact or transcript tail.",
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      action: z
        .enum(["list", "read"])
        .optional()
        .describe("操作类型：list（默认）或 read / Action: 'list' (default) or 'read'"),
      conversation_id: z
        .string()
        .optional()
        .describe("read 时必填：会话 UUID / Conversation ID (required for 'read')"),
      artifact_name: z
        .string()
        .optional()
        .describe("read 时可选：.md 产物文件名（省略则读取 transcript.jsonl 末尾消息）/ Optional .md artifact name; omit to read transcript tail"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe("list 时返回会话数或 read 时读取末尾消息数（默认 15）/ Max sessions for 'list' or messages for 'read' (default: 15)")
    },
    handler: async (args) => jsonResult(await antigravitySessions(args))
  }
];

/**
 * Creates a configured McpServer instance registering all 17 tools.
 */
export function createMcpServer() {
  const server = new McpServer({
    name: SERVICE_NAME,
    version: SERVICE_VERSION
  });

  for (const def of TOOL_DEFINITIONS) {
    server.registerTool(
      def.name,
      {
        title: def.title,
        description: def.description,
        inputSchema: def.inputSchema,
        annotations: def.annotations
      },
      wrapTool(def.name, def.handler)
    );
  }

  return server;
}

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a ?? ""), "utf8");
  const bufB = Buffer.from(String(b ?? ""), "utf8");
  if (bufA.length !== bufB.length) {
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

function getClientIp(req) {
  const remote = req.socket?.remoteAddress || "unknown";
  if (config.trustProxyHeaders !== false && LOOPBACK_IPS.has(remote)) {
    const cfIp = req.headers["cf-connecting-ip"];
    if (typeof cfIp === "string" && cfIp.trim()) {
      return cfIp.trim();
    }
    if (Array.isArray(cfIp) && cfIp[0]) {
      return String(cfIp[0]).trim();
    }
  }
  return remote;
}

const authFailureWindows = new Map();

function recordAuthFailure(ip) {
  const now = Date.now();
  if (authFailureWindows.size > 1000) {
    for (const [k, entry] of authFailureWindows.entries()) {
      if (now - entry.windowStart >= RATE_LIMIT_WINDOW_MS) {
        authFailureWindows.delete(k);
      }
    }
  }
  const existing = authFailureWindows.get(ip);
  if (!existing || now - existing.windowStart >= RATE_LIMIT_WINDOW_MS) {
    authFailureWindows.set(ip, { count: 1, windowStart: now });
    return 1;
  }
  existing.count += 1;
  return existing.count;
}

function isAuthorized(req, pathname) {
  const secretPath = typeof config.secretPath === "string" ? config.secretPath : "";
  if (!secretPath || !safeEqual(pathname, secretPath)) {
    return false;
  }
  if (config.requireBearerHeader) {
    const expected = `Bearer ${config.bearerToken || ""}`;
    if (!config.bearerToken || !safeEqual(req.headers.authorization || "", expected)) {
      return false;
    }
  }
  return true;
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    ...extraHeaders
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const contentLength = Number(req.headers["content-length"]);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      const err = new Error("Payload Too Large");
      err.statusCode = 413;
      reject(err);
      return;
    }

    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    req.on("data", (chunk) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        settled = true;
        const err = new Error("Payload Too Large");
        err.statusCode = 413;
        req.pause();
        reject(err);
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw.trim()) {
        const err = new Error("Empty JSON request body");
        err.statusCode = 400;
        reject(err);
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        const err = new Error("Invalid JSON request body");
        err.statusCode = 400;
        reject(err);
      }
    });

    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      err.statusCode = err.statusCode || 400;
      reject(err);
    });
  });
}

async function handleHttpRequest(req, res) {
  let pathname = "/";
  try {
    pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
  } catch {
    return sendJson(res, 400, { error: "Bad Request" });
  }

  if (req.method === "GET" && pathname === "/health") {
    return sendJson(res, 200, {
      ok: true,
      service: SERVICE_NAME,
      version: SERVICE_VERSION,
      tools: TOOL_DEFINITIONS.length,
      devtools: getDevtoolsStatus()
    });
  }

  if (!isAuthorized(req, pathname)) {
    const ip = getClientIp(req);
    const failures = recordAuthFailure(ip);
    if (failures > RATE_LIMIT_MAX_FAILURES) {
      audit("http_rate_limited", { ip, method: req.method, path: pathname, failures });
      return sendJson(res, 429, { error: "Too Many Requests" }, { "Retry-After": "60" });
    }
    audit("http_forbidden", { ip, method: req.method, path: pathname, failures });
    return sendJson(res, 403, { error: "Forbidden" });
  }

  if (req.method === "OPTIONS") {
    res.writeHead(204, CORS_HEADERS);
    res.end();
    return;
  }

  if (req.method !== "POST") {
    return sendJson(
      res,
      405,
      {
        jsonrpc: "2.0",
        error: { code: -32000, message: "Method Not Allowed" },
        id: null
      },
      { Allow: "POST, OPTIONS", ...CORS_HEADERS }
    );
  }

  let body;
  try {
    body = await readJsonBody(req, MAX_BODY_BYTES);
  } catch (err) {
    const status = err.statusCode === 413 ? 413 : 400;
    const code = status === 413 ? -32000 : -32700;
    const extraHeaders = status === 413 ? { Connection: "close", ...CORS_HEADERS } : CORS_HEADERS;
    const payload = {
      jsonrpc: "2.0",
      error: { code, message: err.message || "Bad Request" },
      id: null
    };
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      ...extraHeaders
    });
    res.end(JSON.stringify(payload), () => {
      if (status === 413) {
        req.destroy();
      }
    });
    return;
  }

  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Mcp-Session-Id");
  res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id");

  const server = createMcpServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined
  });

  let cleanedUp = false;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    transport.close().catch(() => {});
    server.close().catch(() => {});
  };

  res.on("close", cleanup);

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  } catch (err) {
    cleanup();
    audit("http_mcp_error", { error: err instanceof Error ? err.message : String(err) });
    if (!res.headersSent) {
      sendJson(
        res,
        500,
        {
          jsonrpc: "2.0",
          error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
          id: null
        },
        CORS_HEADERS
      );
    }
  }
}

async function startStdio() {
  const server = createMcpServer();
  const transport = new StdioServerTransport();
  let shuttingDown = false;

  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    audit("server_shutdown", { mode: "stdio", signal });
    try {
      await closeDevtoolsBridge();
    } catch {}
    try {
      await server.close();
    } catch {}
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  await server.connect(transport);
  audit("server_start", {
    mode: "stdio",
    tools: TOOL_DEFINITIONS.length,
    defaultCwd: resolveSafePath(config.defaultCwd, { mustExist: false }),
    safePathEntries: SAFE_PATH.split(":").length
  });
}

async function startHttp() {
  const host = config.host || "127.0.0.1";
  const port = Number(config.port) || 28790;

  const httpServer = http.createServer((req, res) => {
    handleHttpRequest(req, res).catch((err) => {
      audit("http_unhandled_error", { error: err instanceof Error ? err.message : String(err) });
      if (!res.headersSent) {
        sendJson(res, 500, { error: "Internal Server Error" });
      }
    });
  });

  httpServer.keepAliveTimeout = 65000;
  httpServer.headersTimeout = 66000;
  httpServer.requestTimeout = 120000;

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    audit("server_shutdown", { mode: "http", signal });
    try {
      await closeDevtoolsBridge();
    } catch {}
    await new Promise((resolve) => {
      const fallback = setTimeout(() => {
        if (typeof httpServer.closeAllConnections === "function") {
          httpServer.closeAllConnections();
        }
        resolve();
      }, 3000);
      fallback.unref();
      httpServer.close(() => {
        clearTimeout(fallback);
        resolve();
      });
      if (typeof httpServer.closeIdleConnections === "function") {
        httpServer.closeIdleConnections();
      }
    });
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  await new Promise((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, host, () => {
      httpServer.off("error", reject);
      resolve();
    });
  });

  audit("server_start", {
    mode: "http",
    host,
    port,
    tools: TOOL_DEFINITIONS.length,
    defaultCwd: resolveSafePath(config.defaultCwd, { mustExist: false }),
    safePathEntries: SAFE_PATH.split(":").length
  });
  console.error(`[${SERVICE_NAME}] HTTP MCP server listening on http://${host}:${port} (tools=${TOOL_DEFINITIONS.length})`);
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  try {
    return (
      fs.realpathSync(path.resolve(process.argv[1])) ===
      fs.realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
})();

if (isDirectRun) {
  const isStdio = process.argv.includes("--stdio") || process.env.MCP_TRANSPORT === "stdio";
  (isStdio ? startStdio() : startHttp()).catch((err) => {
    console.error(`[${SERVICE_NAME}] Fatal startup error:`, err);
    process.exit(1);
  });
}
