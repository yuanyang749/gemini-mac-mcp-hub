import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import {
  config,
  TASKS_DIR,
  BRAIN_DIR,
  SAFE_PATH,
  resolveSafePath,
  truncateText,
  audit
} from "./config.mjs";

const ALLOWED_AGY_MODES = new Set(["auto", "accept-edits", "plan"]);
const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled"]);
const MAX_WAIT_SECONDS = 25;
const MAX_LOG_BYTES_READ = 2 * 1024 * 1024;
const activeTasks = new Map();
let metaTempCounter = 0;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatProxyHost(host) {
  const h = String(host || "").trim();
  if (!h) return "";
  return h.includes(":") && !h.startsWith("[") ? `[${h}]` : h;
}

function readMacOsScutilProxy() {
  if (process.platform !== "darwin") return null;
  try {
    const out = execFileSync("/usr/sbin/scutil", ["--proxy"], {
      encoding: "utf8",
      timeout: 1500
    });
    const kv = {};
    for (const line of out.split(/\r?\n/)) {
      const m = /^\s*([A-Za-z0-9_]+)\s*:\s*(.+?)\s*$/.exec(line);
      if (m) {
        kv[m[1]] = m[2];
      }
    }
    const httpProxy =
      kv.HTTPEnable === "1" && kv.HTTPProxy && kv.HTTPPort
        ? `http://${formatProxyHost(kv.HTTPProxy)}:${kv.HTTPPort}`
        : "";
    const httpsProxy =
      kv.HTTPSEnable === "1" && kv.HTTPSProxy && kv.HTTPSPort
        ? `http://${formatProxyHost(kv.HTTPSProxy)}:${kv.HTTPSPort}`
        : "";
    const socksProxy =
      kv.SOCKSEnable === "1" && kv.SOCKSProxy && kv.SOCKSPort
        ? `socks5://${formatProxyHost(kv.SOCKSProxy)}:${kv.SOCKSPort}`
        : "";
    return { httpProxy, httpsProxy, socksProxy };
  } catch {
    return null;
  }
}

function resolveAgySpawnEnv() {
  const env = { ...process.env, PATH: SAFE_PATH };
  const hasExplicitProxy = Boolean(
    env.HTTP_PROXY ||
      env.http_proxy ||
      env.HTTPS_PROXY ||
      env.https_proxy ||
      env.ALL_PROXY ||
      env.all_proxy
  );
  if (hasExplicitProxy) {
    return env;
  }

  const configured = String(config.agyProxyUrl ?? "").trim();
  if (configured) {
    if (/^socks/i.test(configured)) {
      env.ALL_PROXY = configured;
      env.all_proxy = configured;
    } else {
      env.HTTP_PROXY = configured;
      env.http_proxy = configured;
      env.HTTPS_PROXY = configured;
      env.https_proxy = configured;
    }
    if (!env.NO_PROXY && !env.no_proxy) {
      env.NO_PROXY = "localhost,127.0.0.1,::1";
      env.no_proxy = "localhost,127.0.0.1,::1";
    }
    return env;
  }

  const sysProxy = readMacOsScutilProxy();
  if (!sysProxy) {
    return env;
  }

  if (sysProxy.httpProxy || sysProxy.httpsProxy) {
    const httpVal = sysProxy.httpProxy || sysProxy.httpsProxy;
    const httpsVal = sysProxy.httpsProxy || sysProxy.httpProxy;
    env.HTTP_PROXY = httpVal;
    env.http_proxy = httpVal;
    env.HTTPS_PROXY = httpsVal;
    env.https_proxy = httpsVal;
  } else if (sysProxy.socksProxy) {
    env.ALL_PROXY = sysProxy.socksProxy;
    env.all_proxy = sysProxy.socksProxy;
  } else {
    return env;
  }

  if (!env.NO_PROXY && !env.no_proxy) {
    env.NO_PROXY = "localhost,127.0.0.1,::1";
    env.no_proxy = "localhost,127.0.0.1,::1";
  }
  return env;
}

function assertValidTaskId(taskId) {
  const id = String(taskId ?? "").trim();
  if (!id || !/^[a-zA-Z0-9._-]+$/.test(id) || id.includes("..")) {
    throw new Error(`Invalid task_id: "${taskId}"`);
  }
  return id;
}

function assertValidSegment(value, label) {
  const s = String(value ?? "").trim();
  if (
    !s ||
    s === "." ||
    s === ".." ||
    s.includes("/") ||
    s.includes("\\") ||
    s.includes("\0") ||
    s.includes("..")
  ) {
    throw new Error(`Invalid ${label}: "${value}"`);
  }
  return s;
}

function getTaskPaths(taskId) {
  const safeId = assertValidTaskId(taskId);
  const metaPath = path.resolve(TASKS_DIR, `${safeId}.json`);
  const logPath = path.resolve(TASKS_DIR, `${safeId}.log`);
  const tasksRoot = path.resolve(TASKS_DIR);
  if (
    !metaPath.startsWith(tasksRoot + path.sep) ||
    !logPath.startsWith(tasksRoot + path.sep)
  ) {
    throw new Error(`Access denied for task_id: "${taskId}"`);
  }
  return { taskId: safeId, metaPath, logPath };
}

function writeMetaAtomic(metaPath, meta) {
  fs.mkdirSync(path.dirname(metaPath), { recursive: true });
  metaTempCounter += 1;
  const tmpPath = `${metaPath}.tmp.${process.pid}.${metaTempCounter}`;
  fs.writeFileSync(tmpPath, JSON.stringify(meta, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600
  });
  fs.renameSync(tmpPath, metaPath);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function readTaskMeta(taskId) {
  const { metaPath } = getTaskPaths(taskId);
  if (!fs.existsSync(metaPath)) {
    throw new Error(`Task not found: ${taskId}`);
  }
  const raw = fs.readFileSync(metaPath, "utf8");
  const meta = JSON.parse(raw);

  // Detect orphaned process if server restarted while task was still "running"
  if (meta.status === "running" && !activeTasks.has(meta.task_id)) {
    if (!isPidAlive(meta.pid)) {
      const now = Date.now();
      meta.status = meta.cancelRequested ? "cancelled" : "failed";
      meta.finishedAtMs = meta.finishedAtMs || now;
      meta.finishedAt = meta.finishedAt || new Date(now).toISOString();
      if (meta.startedAtMs && meta.duration_ms == null) {
        meta.duration_ms = Math.max(0, now - meta.startedAtMs);
      }
      if (meta.exitCode == null) {
        meta.exitCode = -1;
      }
      if (!meta.error && !meta.cancelRequested) {
        meta.error = "Task process exited before completion could be recorded (e.g., server restart)";
      }
      try {
        writeMetaAtomic(metaPath, meta);
      } catch {}
    }
  }
  return meta;
}

function readLogSlice(logPath, { tail_lines = 80, offset } = {}) {
  if (!fs.existsSync(logPath)) {
    return {
      total_lines: 0,
      log_bytes: 0,
      offset: 0,
      next_offset: 0,
      log_tail: ""
    };
  }

  const stat = fs.statSync(logPath);
  const logBytes = stat.size;
  let raw = "";
  let truncatedHeadBytes = 0;

  if (logBytes <= MAX_LOG_BYTES_READ) {
    raw = fs.readFileSync(logPath, "utf8");
  } else {
    const startByte = logBytes - MAX_LOG_BYTES_READ;
    truncatedHeadBytes = startByte;
    const fd = fs.openSync(logPath, "r");
    try {
      const buf = Buffer.allocUnsafe(MAX_LOG_BYTES_READ);
      const bytesRead = fs.readSync(fd, buf, 0, MAX_LOG_BYTES_READ, startByte);
      raw = buf.subarray(0, bytesRead).toString("utf8");
      const firstNewline = raw.indexOf("\n");
      if (firstNewline >= 0) {
        raw = raw.slice(firstNewline + 1);
      }
    } finally {
      fs.closeSync(fd);
    }
  }

  const normalized = raw.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }

  const totalLines = lines.length;
  const maxLines = Math.max(1, Math.min(2000, Math.floor(Number(tail_lines) || 80)));

  let startLine;
  let selected;
  if (
    offset !== undefined &&
    offset !== null &&
    offset !== "" &&
    Number.isFinite(Number(offset))
  ) {
    startLine = Math.max(0, Math.min(totalLines, Math.floor(Number(offset))));
    selected = lines.slice(startLine, startLine + maxLines);
  } else {
    startLine = Math.max(0, totalLines - maxLines);
    selected = lines.slice(startLine);
  }

  const nextOffset = startLine + selected.length;
  const prefixNote =
    truncatedHeadBytes > 0
      ? `[showing tail from last ${Math.round(MAX_LOG_BYTES_READ / 1024)}KB of ${logBytes} bytes]\n`
      : "";

  return {
    total_lines: totalLines,
    log_bytes: logBytes,
    offset: startLine,
    next_offset: nextOffset,
    log_tail: truncateText(prefixNote + selected.join("\n"), 24000)
  };
}

function buildStatusView(meta, logSlice) {
  return {
    task_id: meta.task_id,
    status: meta.status,
    pid: meta.pid,
    cwd: meta.cwd,
    add_dirs: meta.add_dirs || [],
    mode: meta.mode,
    model: meta.model ?? null,
    effort: meta.effort ?? null,
    conversation_id: meta.conversation_id ?? null,
    created_at: meta.created_at,
    finishedAt: meta.finishedAt ?? null,
    duration_ms: meta.duration_ms ?? null,
    exitCode: meta.exitCode ?? null,
    signal: meta.signal ?? null,
    cancelRequested: Boolean(meta.cancelRequested),
    error: meta.error ?? null,
    log_path: meta.log_path,
    ...logSlice
  };
}

export async function dispatchAntigravity({
  prompt,
  cwd,
  model,
  effort,
  mode = "auto",
  conversation_id,
  add_dirs = [],
  skip_permissions = true,
  wait_seconds = 0
} = {}) {
  const promptText = String(prompt ?? "").trim();
  if (!promptText) {
    throw new Error("prompt must be non-empty");
  }

  const safeMode = String(mode || "auto").trim();
  if (!ALLOWED_AGY_MODES.has(safeMode)) {
    throw new Error(
      `Unsupported mode "${safeMode}". Allowed: ${[...ALLOWED_AGY_MODES].join(", ")}`
    );
  }

  const safeCwd = resolveSafePath(cwd, { mustExist: true });
  if (!fs.statSync(safeCwd).isDirectory()) {
    throw new Error(`cwd is not a directory: ${safeCwd}`);
  }

  const safeAddDirs = [];
  if (Array.isArray(add_dirs)) {
    for (const dir of add_dirs) {
      const trimmed = String(dir ?? "").trim();
      if (!trimmed) continue;
      const safeDir = resolveSafePath(trimmed, { mustExist: true });
      if (!fs.statSync(safeDir).isDirectory()) {
        throw new Error(`add_dir is not a directory: ${safeDir}`);
      }
      safeAddDirs.push(safeDir);
    }
  }

  const effectiveModel = String(model ?? config.agyDefaultModel ?? "").trim();
  const effectiveEffort = String(effort ?? config.agyDefaultEffort ?? "").trim();
  const convId = conversation_id ? assertValidSegment(conversation_id, "conversation_id") : "";

  const agyExe = config.agyPath || path.join(os.homedir(), ".local", "bin", "agy");
  if (!fs.existsSync(agyExe)) {
    throw new Error(`agy executable not found at ${agyExe}`);
  }

  const args = ["-p", promptText, "--mode", safeMode, "--output-format", "text"];
  if (skip_permissions !== false) {
    args.push("--dangerously-skip-permissions");
  }
  if (effectiveModel) {
    args.push("--model", effectiveModel);
  }
  if (effectiveEffort) {
    args.push("--effort", effectiveEffort);
  }
  if (convId) {
    args.push("--conversation", convId);
  }
  for (const dir of safeAddDirs) {
    args.push("--add-dir", dir);
  }

  fs.mkdirSync(TASKS_DIR, { recursive: true });
  const startedAt = Date.now();
  const taskId = `task_${startedAt}_${crypto.randomBytes(4).toString("hex")}`;
  const { metaPath, logPath } = getTaskPaths(taskId);

  const logFd = fs.openSync(logPath, "a", 0o600);
  let logFdClosed = false;
  const closeLogFd = () => {
    if (!logFdClosed) {
      logFdClosed = true;
      try {
        fs.closeSync(logFd);
      } catch {}
    }
  };

  let lastEndedWithNewline = true;
  const writeLogChunk = (chunk, isStderr = false) => {
    if (logFdClosed) return;
    const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk ?? "");
    if (!text) return;
    try {
      let out = text;
      if (isStderr && !lastEndedWithNewline) {
        out = "\n" + out;
      }
      fs.writeSync(logFd, out);
      lastEndedWithNewline = out.endsWith("\n");
    } catch {}
  };

  const meta = {
    task_id: taskId,
    status: "running",
    pid: null,
    cwd: safeCwd,
    add_dirs: safeAddDirs,
    mode: safeMode,
    model: effectiveModel || null,
    effort: effectiveEffort || null,
    conversation_id: convId || null,
    prompt_preview: truncateText(promptText, 500),
    log_path: logPath,
    created_at: new Date(startedAt).toISOString(),
    startedAtMs: startedAt,
    finishedAt: null,
    finishedAtMs: null,
    duration_ms: null,
    exitCode: null,
    signal: null,
    cancelRequested: false,
    error: null
  };

  const agyEnv = resolveAgySpawnEnv();

  let child;
  try {
    child = spawn(agyExe, args, {
      cwd: safeCwd,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: agyEnv
    });
  } catch (err) {
    closeLogFd();
    throw err;
  }

  meta.pid = child.pid ?? null;
  writeMetaAtomic(metaPath, meta);

  let resolveDone;
  const donePromise = new Promise((resolve) => {
    resolveDone = resolve;
  });

  const record = {
    taskId,
    child,
    meta,
    metaPath,
    logPath,
    donePromise,
    cancelRequested: false,
    killTimer: null
  };
  activeTasks.set(taskId, record);

  audit("dispatch_antigravity", {
    task_id: taskId,
    cwd: safeCwd,
    mode: safeMode,
    model: effectiveModel || null,
    effort: effectiveEffort || null,
    conversation_id: convId || null,
    pid: meta.pid
  });

  if (child.stdout) {
    child.stdout.on("data", (chunk) => writeLogChunk(chunk, false));
  }
  if (child.stderr) {
    child.stderr.on("data", (chunk) => writeLogChunk(chunk, true));
  }

  let finalized = false;
  const finalize = (code, signal, spawnErr = null) => {
    if (finalized) return;
    finalized = true;
    if (record.killTimer) {
      clearTimeout(record.killTimer);
      record.killTimer = null;
    }
    if (spawnErr) {
      writeLogChunk(`\n[spawn error] ${spawnErr.message}\n`, true);
    }
    closeLogFd();

    const finishedAtMs = Date.now();
    const cancelled = Boolean(record.cancelRequested || meta.cancelRequested);
    const exitCode = typeof code === "number" ? code : -1;

    meta.status = cancelled
      ? "cancelled"
      : !spawnErr && exitCode === 0
      ? "completed"
      : "failed";
    meta.exitCode = exitCode;
    meta.signal = signal || null;
    meta.finishedAtMs = finishedAtMs;
    meta.finishedAt = new Date(finishedAtMs).toISOString();
    meta.duration_ms = Math.max(0, finishedAtMs - startedAt);
    meta.cancelRequested = cancelled;
    if (spawnErr) {
      meta.error = spawnErr.message;
    }

    try {
      writeMetaAtomic(metaPath, meta);
    } catch {}
    activeTasks.delete(taskId);
    resolveDone(meta);
  };

  child.on("error", (err) => finalize(-1, null, err));
  child.on("close", (code, signal) => finalize(code, signal, null));

  const waitSec = Math.max(0, Math.min(MAX_WAIT_SECONDS, Number(wait_seconds) || 0));
  if (waitSec > 0) {
    await Promise.race([donePromise, delay(waitSec * 1000)]);
  }

  return getTaskStatus({ task_id: taskId, tail_lines: 80 });
}

export function getTaskStatus({ task_id, tail_lines = 80, offset } = {}) {
  const { logPath } = getTaskPaths(task_id);
  const meta = readTaskMeta(task_id);
  const logSlice = readLogSlice(logPath, { tail_lines, offset });
  return buildStatusView(meta, logSlice);
}

export async function waitTask({ task_ids, mode = "any", timeout_seconds = 20 } = {}) {
  const ids = (Array.isArray(task_ids) ? task_ids : [task_ids])
    .map((id) => String(id ?? "").trim())
    .filter(Boolean);

  if (ids.length === 0) {
    throw new Error("task_ids must be a non-empty array of task IDs");
  }
  for (const id of ids) {
    assertValidTaskId(id);
  }

  const waitMode = mode === "all" ? "all" : "any";
  if (mode !== undefined && mode !== "any" && mode !== "all") {
    throw new Error(`Unsupported wait mode "${mode}". Allowed: any, all`);
  }

  const rawTimeout =
    timeout_seconds === undefined || timeout_seconds === null ? 20 : Number(timeout_seconds);
  const maxMs = Math.max(0, Math.min(MAX_WAIT_SECONDS, Number.isFinite(rawTimeout) ? rawTimeout : 20)) * 1000;
  const started = Date.now();
  const deadline = started + maxMs;

  const checkSatisfied = () => {
    const metas = ids.map((id) => readTaskMeta(id));
    const terminalFlags = metas.map((m) => TERMINAL_STATUSES.has(m.status));
    const satisfied =
      waitMode === "all" ? terminalFlags.every(Boolean) : terminalFlags.some(Boolean);
    return { metas, satisfied };
  };

  let { metas, satisfied } = checkSatisfied();
  while (!satisfied && Date.now() < deadline) {
    const remaining = deadline - Date.now();
    const pollStep = Math.min(250, Math.max(10, remaining));
    const pendingPromises = ids
      .map((id) => activeTasks.get(id)?.donePromise)
      .filter(Boolean);

    if (pendingPromises.length > 0) {
      const waitRace =
        waitMode === "all"
          ? Promise.all(pendingPromises)
          : Promise.race(pendingPromises);
      await Promise.race([waitRace, delay(pollStep)]);
    } else {
      await delay(pollStep);
    }
    ({ metas, satisfied } = checkSatisfied());
  }

  const tasks = metas.map((meta) => {
    const { logPath } = getTaskPaths(meta.task_id);
    const logSlice = readLogSlice(logPath, { tail_lines: 40 });
    return buildStatusView(meta, logSlice);
  });

  return {
    mode: waitMode,
    satisfied,
    timed_out: !satisfied,
    elapsed_ms: Date.now() - started,
    tasks
  };
}

export function listTasks({ limit = 20, status } = {}) {
  if (!fs.existsSync(TASKS_DIR)) {
    return { count: 0, total: 0, tasks: [] };
  }

  const maxLimit = Math.max(1, Math.min(200, Math.floor(Number(limit) || 20)));
  const filterStatus = status ? String(status).trim() : "";

  const files = fs
    .readdirSync(TASKS_DIR, { withFileTypes: true })
    .filter(
      (ent) =>
        ent.isFile() &&
        ent.name.endsWith(".json") &&
        !ent.name.startsWith(".") &&
        !ent.name.includes(".tmp.")
    );

  const items = [];
  for (const ent of files) {
    const taskId = ent.name.slice(0, -5);
    try {
      const meta = readTaskMeta(taskId);
      if (filterStatus && meta.status !== filterStatus) continue;
      items.push(meta);
    } catch {}
  }

  items.sort((a, b) => {
    const ta = a.startedAtMs || Date.parse(a.created_at) || 0;
    const tb = b.startedAtMs || Date.parse(b.created_at) || 0;
    return tb - ta;
  });

  const sliced = items.slice(0, maxLimit).map((meta) => ({
    task_id: meta.task_id,
    status: meta.status,
    pid: meta.pid,
    cwd: meta.cwd,
    mode: meta.mode,
    model: meta.model ?? null,
    effort: meta.effort ?? null,
    conversation_id: meta.conversation_id ?? null,
    prompt_preview: meta.prompt_preview ?? "",
    created_at: meta.created_at,
    finishedAt: meta.finishedAt ?? null,
    duration_ms: meta.duration_ms ?? null,
    exitCode: meta.exitCode ?? null
  }));

  return {
    count: sliced.length,
    total: items.length,
    tasks: sliced
  };
}

function sendGroupOrProcessSignal(pid, signal) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(-pid, signal);
    return true;
  } catch (err) {
    if (err?.code === "ESRCH") {
      try {
        process.kill(pid, signal);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }
}

export async function cancelTask({ task_id } = {}) {
  const { taskId, metaPath } = getTaskPaths(task_id);
  const meta = readTaskMeta(taskId);

  if (TERMINAL_STATUSES.has(meta.status)) {
    return {
      ok: true,
      already_finished: true,
      ...getTaskStatus({ task_id: taskId, tail_lines: 40 })
    };
  }

  const record = activeTasks.get(taskId);
  if (record) {
    record.cancelRequested = true;
  }
  meta.cancelRequested = true;
  writeMetaAtomic(metaPath, meta);

  const pid = meta.pid;
  audit("cancel_task", { task_id: taskId, pid });

  if (!Number.isInteger(pid) || pid <= 1) {
    meta.status = "cancelled";
    meta.finishedAtMs = Date.now();
    meta.finishedAt = new Date(meta.finishedAtMs).toISOString();
    writeMetaAtomic(metaPath, meta);
    return { ok: true, ...getTaskStatus({ task_id: taskId, tail_lines: 40 }) };
  }

  const signaled = sendGroupOrProcessSignal(pid, "SIGTERM");
  if (!signaled && !isPidAlive(pid)) {
    if (!TERMINAL_STATUSES.has(meta.status)) {
      meta.status = "cancelled";
      meta.finishedAtMs = Date.now();
      meta.finishedAt = new Date(meta.finishedAtMs).toISOString();
      meta.exitCode = meta.exitCode ?? -1;
      writeMetaAtomic(metaPath, meta);
    }
    return { ok: true, ...getTaskStatus({ task_id: taskId, tail_lines: 40 }) };
  }

  const sigkillTimer = setTimeout(() => {
    sendGroupOrProcessSignal(pid, "SIGKILL");
  }, 2000);
  sigkillTimer.unref();
  if (record) {
    record.killTimer = sigkillTimer;
  }

  if (record) {
    await Promise.race([record.donePromise, delay(2300)]);
  } else {
    const deadline = Date.now() + 2300;
    while (Date.now() < deadline && isPidAlive(pid)) {
      await delay(100);
    }
    clearTimeout(sigkillTimer);
    if (!isPidAlive(pid)) {
      const now = Date.now();
      meta.status = "cancelled";
      meta.finishedAtMs = now;
      meta.finishedAt = new Date(now).toISOString();
      meta.duration_ms = meta.startedAtMs ? Math.max(0, now - meta.startedAtMs) : null;
      meta.exitCode = -1;
      meta.signal = "SIGTERM";
      writeMetaAtomic(metaPath, meta);
    }
  }

  return {
    ok: true,
    ...getTaskStatus({ task_id: taskId, tail_lines: 40 })
  };
}

function resolveBrainConversationDir(conversationId) {
  if (!fs.existsSync(BRAIN_DIR)) {
    throw new Error(`Antigravity brain directory does not exist: ${BRAIN_DIR}`);
  }
  const safeConv = assertValidSegment(conversationId, "conversation_id");
  const brainReal = fs.realpathSync(BRAIN_DIR);
  const candidate = path.resolve(brainReal, safeConv);
  if (!candidate.startsWith(brainReal + path.sep)) {
    throw new Error(`Access denied: invalid conversation_id "${conversationId}"`);
  }
  if (!fs.existsSync(candidate)) {
    throw new Error(`Conversation not found: ${safeConv}`);
  }
  const convReal = fs.realpathSync(candidate);
  if (!convReal.startsWith(brainReal + path.sep)) {
    throw new Error(`Access denied: conversation symlink escapes brain directory`);
  }
  if (!fs.statSync(convReal).isDirectory()) {
    throw new Error(`Conversation path is not a directory: ${safeConv}`);
  }
  return { safeConv, convReal };
}

function summarizeTranscriptEntry(entry) {
  if (!entry || typeof entry !== "object") return entry;
  const out = {};
  if (entry.step_index !== undefined) out.step_index = entry.step_index;
  if (entry.source !== undefined) out.source = entry.source;
  if (entry.type !== undefined) out.type = entry.type;
  if (entry.status !== undefined) out.status = entry.status;
  if (entry.created_at !== undefined) out.created_at = entry.created_at;
  if (entry.model !== undefined) out.model = entry.model;
  if (typeof entry.content === "string" && entry.content) {
    out.content = truncateText(entry.content, 1500);
  }
  if (typeof entry.response === "string" && entry.response) {
    out.response = truncateText(entry.response, 1500);
  }
  if (typeof entry.thinking === "string" && entry.thinking) {
    out.thinking = truncateText(entry.thinking, 400);
  }
  if (Array.isArray(entry.tool_calls) && entry.tool_calls.length > 0) {
    out.tool_calls = entry.tool_calls.map((tc) => tc?.name || "unknown").slice(0, 20);
  }
  return out;
}

export function antigravitySessions({
  action = "list",
  conversation_id,
  artifact_name,
  limit = 15
} = {}) {
  if (action === "list") {
    if (!fs.existsSync(BRAIN_DIR)) {
      return { brain_dir: BRAIN_DIR, exists: false, count: 0, sessions: [] };
    }
    const maxLimit = Math.max(1, Math.min(100, Math.floor(Number(limit) || 15)));
    const brainReal = fs.realpathSync(BRAIN_DIR);
    const entries = fs.readdirSync(brainReal, { withFileTypes: true });

    const candidates = [];
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      if (ent.name.startsWith(".") || ent.name === "tempmediaStorage") continue;
      const dirPath = path.join(brainReal, ent.name);
      try {
        const dirStat = fs.statSync(dirPath);
        const transcriptPath = path.join(dirPath, ".system_generated", "logs", "transcript.jsonl");
        let updatedMs = dirStat.mtimeMs;
        let hasTranscript = false;
        try {
          const tStat = fs.statSync(transcriptPath);
          if (tStat.isFile()) {
            hasTranscript = true;
            if (tStat.mtimeMs > updatedMs) updatedMs = tStat.mtimeMs;
          }
        } catch {}
        candidates.push({
          conversation_id: ent.name,
          dirPath,
          updatedMs,
          hasTranscript
        });
      } catch {}
    }

    candidates.sort((a, b) => b.updatedMs - a.updatedMs);
    const sliced = candidates.slice(0, maxLimit).map((item) => {
      let artifacts = [];
      try {
        artifacts = fs
          .readdirSync(item.dirPath, { withFileTypes: true })
          .filter((ent) => ent.isFile() && ent.name.endsWith(".md"))
          .map((ent) => ent.name)
          .sort();
      } catch {}
      return {
        conversation_id: item.conversation_id,
        updated_at: new Date(item.updatedMs).toISOString(),
        artifacts,
        has_transcript: item.hasTranscript
      };
    });

    return {
      brain_dir: BRAIN_DIR,
      exists: true,
      count: sliced.length,
      total_sessions: candidates.length,
      sessions: sliced
    };
  }

  if (action === "read") {
    if (!conversation_id) {
      throw new Error("conversation_id is required for action \"read\"");
    }
    const { safeConv, convReal } = resolveBrainConversationDir(conversation_id);

    const requestedArtifact = artifact_name ? String(artifact_name).trim() : "";
    if (requestedArtifact && requestedArtifact !== "transcript.jsonl") {
      const safeName = assertValidSegment(requestedArtifact, "artifact_name");
      if (safeName.startsWith(".")) {
        throw new Error(`Access denied: invalid artifact_name "${artifact_name}"`);
      }
      const targetPath = path.resolve(convReal, safeName);
      if (!targetPath.startsWith(convReal + path.sep)) {
        throw new Error(`Access denied: artifact_name escapes conversation directory`);
      }
      if (!fs.existsSync(targetPath)) {
        throw new Error(`Artifact not found: ${safeName}`);
      }
      const realTarget = fs.realpathSync(targetPath);
      if (!realTarget.startsWith(convReal + path.sep)) {
        throw new Error(`Access denied: artifact symlink escapes conversation directory`);
      }
      if (!fs.statSync(realTarget).isFile()) {
        throw new Error(`Artifact is not a regular file: ${safeName}`);
      }
      const content = fs.readFileSync(realTarget, "utf8");
      return {
        action: "read",
        type: "artifact",
        conversation_id: safeConv,
        artifact_name: safeName,
        bytes: Buffer.byteLength(content, "utf8"),
        content: truncateText(content, 24000)
      };
    }

    const transcriptPath = path.join(convReal, ".system_generated", "logs", "transcript.jsonl");
    if (!fs.existsSync(transcriptPath)) {
      throw new Error(`Transcript not found for conversation ${safeConv}`);
    }
    const realTranscript = fs.realpathSync(transcriptPath);
    if (!realTranscript.startsWith(convReal + path.sep)) {
      throw new Error(`Access denied: transcript symlink escapes conversation directory`);
    }

    const tailCount = Math.max(1, Math.min(50, Math.floor(Number(limit) || 15)));
    const stat = fs.statSync(realTranscript);
    let raw;
    if (stat.size <= MAX_LOG_BYTES_READ) {
      raw = fs.readFileSync(realTranscript, "utf8");
    } else {
      const fd = fs.openSync(realTranscript, "r");
      try {
        const startByte = stat.size - MAX_LOG_BYTES_READ;
        const buf = Buffer.allocUnsafe(MAX_LOG_BYTES_READ);
        const bytesRead = fs.readSync(fd, buf, 0, MAX_LOG_BYTES_READ, startByte);
        raw = buf.subarray(0, bytesRead).toString("utf8");
        const firstNewline = raw.indexOf("\n");
        if (firstNewline >= 0) raw = raw.slice(firstNewline + 1);
      } finally {
        fs.closeSync(fd);
      }
    }

    const lines = raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const tailLines = lines.slice(-tailCount);
    const messages = tailLines.map((line) => {
      try {
        return summarizeTranscriptEntry(JSON.parse(line));
      } catch {
        return { raw: truncateText(line, 500) };
      }
    });

    // Enforce global output character cap by dropping oldest entries if serialized JSON is oversized
    const maxTotalChars = Math.min(config.maxOutputChars || 32000, 24000);
    while (messages.length > 1 && JSON.stringify(messages).length > maxTotalChars) {
      messages.shift();
    }

    return {
      action: "read",
      type: "transcript",
      conversation_id: safeConv,
      total_lines: lines.length,
      returned_messages: messages.length,
      messages
    };
  }

  throw new Error(`Unsupported antigravity_sessions action: "${action}". Allowed: list, read`);
}
