#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const ROOT_DIR = path.resolve(import.meta.dirname, "..");
const CONFIG_PATH = path.join(ROOT_DIR, "config.json");

const EXPECTED_TOOLS = [
  "project_bootstrap",
  "batch_search",
  "batch_read",
  "batch_edit",
  "write_file",
  "fs_manage",
  "run_shell",
  "run_script",
  "git_inspect",
  "browser_devtools",
  "dispatch_antigravity",
  "get_task_status",
  "wait_task",
  "list_tasks",
  "cancel_task",
  "local_memory",
  "antigravity_sessions"
];

function parseCliArgs(argv) {
  const args = new Set(argv);
  if (args.has("-h") || args.has("--help")) {
    console.log(`Usage: node scripts/verify.mjs [--local-only | --public-only | --public]

Options:
  --local-only   Run local HTTP & MCP tool verification only
  --public-only  Run public HTTPS tunnel & process checks only (requires public endpoint)
  --public       Run both local and public checks (fails if public HTTPS fails)
  (default)      Run local checks, plus public checks if public /health is reachable
`);
    process.exit(0);
  }
  const localOnly = args.has("--local-only");
  const publicOnly = args.has("--public-only");
  const requirePublicFlag = args.has("--public");
  if (localOnly && (publicOnly || requirePublicFlag)) {
    throw new Error("Cannot combine --local-only with --public-only or --public");
  }
  return {
    runLocal: !publicOnly,
    runPublicMode: localOnly ? "never" : publicOnly || requirePublicFlag ? "required" : "if-reachable"
  };
}

function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    throw new Error(`Missing ${CONFIG_PATH}. Start server/run-all once to generate config.json.`);
  }
  const raw = fs.readFileSync(CONFIG_PATH, "utf8").replace(/^\uFEFF/, "");
  const cfg = JSON.parse(raw);
  for (const key of ["port", "secretPath", "publicDomain", "defaultCwd"]) {
    if (!cfg[key]) {
      throw new Error(`config.json is missing required field: ${key}`);
    }
  }
  return cfg;
}

function assert(cond, message) {
  if (!cond) {
    throw new Error(message);
  }
}

function authHeaders(cfg, extra = {}) {
  const headers = { ...extra };
  if (cfg.requireBearerHeader && cfg.bearerToken) {
    headers.Authorization = `Bearer ${cfg.bearerToken}`;
  }
  return headers;
}

async function httpRequest(url, { method = "GET", headers = {}, body, timeoutMs = 15000 } = {}) {
  const res = await fetch(url, {
    method,
    headers,
    body,
    signal: AbortSignal.timeout(timeoutMs)
  });
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    contentType: res.headers.get("content-type") || "",
    text
  };
}

function parseSseMessages(rawText) {
  const events = [];
  const normalized = rawText.replace(/\r\n/g, "\n");
  for (const block of normalized.split("\n\n")) {
    const dataLines = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    const payload = dataLines.join("\n").trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      events.push(JSON.parse(payload));
    } catch {
      // Ignore non-JSON SSE control frames
    }
  }
  return events;
}

function extractJsonRpcMessage(res, expectedId) {
  const ct = res.contentType.toLowerCase();
  if (ct.includes("text/event-stream") || /^event:|^data:/m.test(res.text)) {
    const messages = parseSseMessages(res.text);
    const match = messages.find((m) => m && m.id === expectedId) || messages[messages.length - 1];
    assert(match, `No JSON-RPC payload found in SSE response:\n${res.text.slice(0, 600)}`);
    return match;
  }
  let parsed;
  try {
    parsed = JSON.parse(res.text);
  } catch (err) {
    throw new Error(`Expected JSON or SSE MCP response (status=${res.status}, ct=${ct}): ${err.message}\n${res.text.slice(0, 600)}`);
  }
  if (Array.isArray(parsed)) {
    return parsed.find((m) => m && m.id === expectedId) || parsed[0];
  }
  return parsed;
}

class McpHttpClient {
  constructor(endpointUrl, cfg) {
    this.endpointUrl = endpointUrl;
    this.cfg = cfg;
    this.nextId = 1;
    this.sessionId = null;
  }

  async rpc(method, params = {}, timeoutMs = 45000) {
    const id = this.nextId++;
    const headers = authHeaders(this.cfg, {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream"
    });
    if (this.sessionId) {
      headers["Mcp-Session-Id"] = this.sessionId;
    }
    const res = await httpRequest(this.endpointUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      timeoutMs
    });
    const returnedSession = res.headers.get("mcp-session-id");
    if (returnedSession) {
      this.sessionId = returnedSession;
    }
    assert(
      res.status >= 200 && res.status < 300,
      `MCP ${method} failed with HTTP ${res.status}: ${res.text.slice(0, 400)}`
    );
    const msg = extractJsonRpcMessage(res, id);
    if (msg.error) {
      throw new Error(`MCP ${method} returned JSON-RPC error ${msg.error.code}: ${msg.error.message}`);
    }
    return msg.result;
  }

  async initialize() {
    return await this.rpc("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "gemini-mac-mcp-hub-verifier", version: "1.0.0" }
    });
  }

  async listTools() {
    return await this.rpc("tools/list", {});
  }

  async callTool(name, args = {}, timeoutMs = 60000) {
    return await this.rpc("tools/call", { name, arguments: args }, timeoutMs);
  }
}

function extractToolText(result) {
  if (!result) return "";
  const parts = Array.isArray(result.content)
    ? result.content.map((c) => (typeof c?.text === "string" ? c.text : JSON.stringify(c)))
    : [];
  const joined = parts.join("\n");
  if (!joined && result.structuredContent !== undefined) {
    return JSON.stringify(result.structuredContent);
  }
  return joined;
}

function tryParseJson(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function assertAll17Tools(toolsListResult, label) {
  const tools = toolsListResult?.tools;
  assert(Array.isArray(tools), `${label}: tools/list did not return a tools array`);
  const names = tools.map((t) => t.name);
  const missing = EXPECTED_TOOLS.filter((name) => !names.includes(name));
  const extra = names.filter((name) => !EXPECTED_TOOLS.includes(name));
  assert(
    tools.length === EXPECTED_TOOLS.length && missing.length === 0,
    `${label}: expected ${EXPECTED_TOOLS.length} tools, got ${tools.length}. Missing=[${missing.join(", ")}] Extra=[${extra.join(", ")}]`
  );
  return names;
}

async function runCheck(results, name, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    const ms = Date.now() - started;
    results.push({ name, ok: true, ms, detail: detail || "" });
    console.log(`[PASS] ${name} (${ms}ms)${detail ? ` — ${detail}` : ""}`);
  } catch (err) {
    const ms = Date.now() - started;
    results.push({ name, ok: false, ms, error: err.message });
    console.error(`[FAIL] ${name} (${ms}ms) — ${err.message}`);
  }
}

async function verifyLocal(cfg, results) {
  const host = !cfg.host || cfg.host === "0.0.0.0" ? "127.0.0.1" : cfg.host;
  const baseUrl = `http://${host}:${cfg.port}`;
  const mcpUrl = `${baseUrl}${cfg.secretPath}`;
  const client = new McpHttpClient(mcpUrl, cfg);

  await runCheck(results, "local /health", async () => {
    const res = await httpRequest(`${baseUrl}/health`, { timeoutMs: 10000 });
    assert(res.status === 200, `expected HTTP 200, got ${res.status}`);
    const body = JSON.parse(res.text);
    assert(body.ok === true, `expected ok === true, got ${JSON.stringify(body.ok)}`);
    assert(body.tools === 17, `expected tools === 17, got ${JSON.stringify(body.tools)}`);
    return `status=200 ok=true tools=${body.tools}`;
  });

  await runCheck(results, "local wrong path (/mcp-wrong) -> 403", async () => {
    const getRes = await httpRequest(`${baseUrl}/mcp-wrong`, { method: "GET", timeoutMs: 10000 });
    assert(getRes.status === 403, `GET /mcp-wrong expected 403, got ${getRes.status}`);
    const postRes = await httpRequest(`${baseUrl}/mcp-wrong`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      timeoutMs: 10000
    });
    assert(postRes.status === 403, `POST /mcp-wrong expected 403, got ${postRes.status}`);
    return "GET=403 POST=403";
  });

  await runCheck(results, "local MCP initialize", async () => {
    const init = await client.initialize();
    assert(init?.protocolVersion, "missing protocolVersion in initialize response");
    assert(init?.serverInfo?.name, "missing serverInfo.name in initialize response");
    return `${init.serverInfo.name}@${init.serverInfo.version || "?"} protocol=${init.protocolVersion}`;
  });

  await runCheck(results, "local MCP tools/list (17 tools)", async () => {
    const list = await client.listTools();
    assertAll17Tools(list, "local");
    return "17/17 expected tools present";
  });

  await runCheck(results, "tool: project_bootstrap", async () => {
    const res = await client.callTool("project_bootstrap", { path: ROOT_DIR, max_depth: 2 });
    assert(!res.isError, `isError=true: ${extractToolText(res)}`);
    const text = extractToolText(res);
    assert(text.includes("Project Bootstrap") && text.includes("package.json"), "unexpected project_bootstrap output");
    return `${text.length} chars`;
  });

  await runCheck(results, "tool: batch_search (grep + find)", async () => {
    const res = await client.callTool("batch_search", {
      queries: [
        { type: "grep", path: ROOT_DIR, query: "resolveSafePath" },
        { type: "find", path: ROOT_DIR, query: "config.mjs" }
      ]
    });
    assert(!res.isError, `isError=true: ${extractToolText(res)}`);
    const text = extractToolText(res);
    assert(text.includes("[grep]") && text.includes("resolveSafePath"), "missing grep match");
    assert(text.includes("[find]") && text.includes("config.mjs"), "missing find match");
    return "grep & find matched";
  });

  await runCheck(results, "tool: batch_read (line numbers)", async () => {
    const pkgPath = path.join(ROOT_DIR, "package.json");
    const res = await client.callTool("batch_read", {
      files: [{ path: pkgPath, start_line: 1, end_line: 10 }]
    });
    assert(!res.isError, `isError=true: ${extractToolText(res)}`);
    const text = extractToolText(res);
    assert(text.includes("L1:") && text.includes("L2:") && text.includes("gemini-mac-mcp-hub"), "missing line-numbered output");
    return "L1..L10 verified";
  });

  await runCheck(results, "security: path escape guard (/etc/passwd)", async () => {
    const fsRes = await client.callTool("fs_manage", { action: "list", path: "/etc/passwd" });
    const fsText = extractToolText(fsRes);
    assert(
      fsRes.isError === true && /access denied/i.test(fsText),
      `fs_manage(/etc/passwd) expected isError + Access denied, got isError=${fsRes.isError}: ${fsText.slice(0, 200)}`
    );

    const readRes = await client.callTool("batch_read", { files: [{ path: "/etc/passwd", start_line: 1, end_line: 5 }] });
    const readText = extractToolText(readRes);
    assert(
      readRes.isError === true && /access denied/i.test(readText),
      `batch_read(/etc/passwd) expected isError + Access denied, got isError=${readRes.isError}: ${readText.slice(0, 200)}`
    );
    assert(!/root:\*:0:0|root:x:0:0/i.test(readText), "SECURITY FAILURE: /etc/passwd contents leaked!");
    return "fs_manage & batch_read returned isError + Access denied";
  });

  await runCheck(results, "tool: run_script (node & python)", async () => {
    const nodeRes = await client.callTool("run_script", {
      runtime: "node",
      cwd: ROOT_DIR,
      code: 'console.log("NODE_VERIFY_OK_" + (20 + 22));'
    });
    assert(!nodeRes.isError, `node run_script failed: ${extractToolText(nodeRes)}`);
    const nodeText = extractToolText(nodeRes);
    const nodeJson = tryParseJson(nodeText);
    if (nodeJson) {
      assert(nodeJson.exitCode === 0, `node exitCode=${nodeJson.exitCode}: ${nodeJson.stderr}`);
      assert(String(nodeJson.stdout).includes("NODE_VERIFY_OK_42"), `missing node marker in stdout: ${nodeJson.stdout}`);
    } else {
      assert(nodeText.includes("NODE_VERIFY_OK_42"), `missing node marker: ${nodeText}`);
    }

    const pyRes = await client.callTool("run_script", {
      runtime: "python",
      cwd: ROOT_DIR,
      code: 'import sys; print("PY_VERIFY_OK_" + sys.version.split()[0])'
    });
    assert(!pyRes.isError, `python run_script failed: ${extractToolText(pyRes)}`);
    const pyText = extractToolText(pyRes);
    const pyJson = tryParseJson(pyText);
    if (pyJson) {
      assert(pyJson.exitCode === 0, `python exitCode=${pyJson.exitCode}: ${pyJson.stderr}`);
      assert(String(pyJson.stdout).includes("PY_VERIFY_OK_"), `missing python marker in stdout: ${pyJson.stdout}`);
    } else {
      assert(pyText.includes("PY_VERIFY_OK_"), `missing python marker: ${pyText}`);
    }
    return "node=0 & python=0";
  });

  await runCheck(results, "tool: browser_devtools (list_tools)", async () => {
    const res = await client.callTool("browser_devtools", { action: "list_tools" }, 90000);
    assert(!res.isError, `browser_devtools list_tools failed: ${extractToolText(res)}`);
    const text = extractToolText(res);
    const parsed = tryParseJson(text);
    const toolList = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.tools) ? parsed.tools : null;
    if (toolList) {
      assert(toolList.length > 0, "browser_devtools returned empty tools array");
      const names = toolList.map((t) => (typeof t === "string" ? t : t?.name)).filter(Boolean);
      assert(names.length > 0, "browser_devtools tool entries had no names");
      return `${names.length} chrome-devtools tools`;
    }
    assert(
      /(list_pages|navigate_page|new_page|take_snapshot|take_screenshot)/i.test(text),
      `unexpected browser_devtools list_tools output: ${text.slice(0, 300)}`
    );
    return "connected & returned browser tools";
  });

  await runCheck(results, "tool: dispatch_antigravity + get_task_status", async () => {
    const dispatchRes = await client.callTool(
      "dispatch_antigravity",
      {
        prompt: "Reply with exactly OK_AGY_HUB_TEST and do not modify any files",
        cwd: ROOT_DIR,
        wait_seconds: 25
      },
      60000
    );
    assert(!dispatchRes.isError, `dispatch_antigravity failed: ${extractToolText(dispatchRes)}`);
    const dispatchText = extractToolText(dispatchRes);
    const dispatchJson = tryParseJson(dispatchText);
    const taskId =
      dispatchJson?.taskId ||
      dispatchJson?.task_id ||
      dispatchJson?.id ||
      (dispatchText.match(/(?:taskId|task_id|id)["':\s]+([a-zA-Z0-9_-]{6,})/i) || [])[1];
    assert(taskId, `could not extract task_id from dispatch_antigravity response: ${dispatchText.slice(0, 400)}`);

    let statusRes = await client.callTool("get_task_status", { task_id: taskId, tail_lines: 100 });
    assert(!statusRes.isError, `get_task_status failed: ${extractToolText(statusRes)}`);
    let statusText = extractToolText(statusRes);
    let statusJson = tryParseJson(statusText);
    let currentStatus = statusJson?.status || "";

    const deadline = Date.now() + 60000;
    while (currentStatus === "running" && Date.now() < deadline) {
      await client.callTool("wait_task", { task_ids: [taskId], mode: "all", timeout_seconds: 20 }, 40000);
      statusRes = await client.callTool("get_task_status", { task_id: taskId, tail_lines: 100 });
      assert(!statusRes.isError, `get_task_status failed: ${extractToolText(statusRes)}`);
      statusText = extractToolText(statusRes);
      statusJson = tryParseJson(statusText);
      currentStatus = statusJson?.status || "";
    }

    const isCompleted = statusJson ? statusJson.status === "completed" : /\bcompleted\b/i.test(statusText);
    if (!isCompleted) {
      await client.callTool("cancel_task", { task_id: taskId }).catch(() => {});
    }
    assert(isCompleted, `task ${taskId} did not reach completed state: ${statusText.slice(0, 500)}`);
    const combinedOutput = statusJson
      ? [statusJson.log_tail, statusJson.logTail, statusJson.tail, statusJson.output, statusJson.logs, statusText].filter(Boolean).join("\n")
      : statusText;
    assert(
      combinedOutput.includes("OK_AGY_HUB_TEST"),
      `task ${taskId} output missing OK_AGY_HUB_TEST: ${combinedOutput.slice(0, 500)}`
    );
    return `task=${taskId} completed with OK_AGY_HUB_TEST`;
  });
}

async function verifyPublic(cfg, results) {
  const publicBase = `https://${cfg.publicDomain}`;
  const publicMcpUrl = `${publicBase}${cfg.secretPath}`;
  const client = new McpHttpClient(publicMcpUrl, cfg);

  await runCheck(results, `public GET ${publicBase}/health`, async () => {
    const res = await httpRequest(`${publicBase}/health`, { timeoutMs: 20000 });
    assert(res.status === 200, `expected HTTP 200, got ${res.status}`);
    const body = JSON.parse(res.text);
    assert(body.ok === true, `expected ok === true, got ${JSON.stringify(body.ok)}`);
    assert(body.tools === 17, `expected tools === 17, got ${JSON.stringify(body.tools)}`);
    return `status=200 ok=true tools=${body.tools}`;
  });

  await runCheck(results, "public wrong path (/mcp-wrong) -> 403", async () => {
    const getRes = await httpRequest(`${publicBase}/mcp-wrong`, { method: "GET", timeoutMs: 20000 });
    assert(getRes.status === 403, `GET /mcp-wrong expected 403, got ${getRes.status}`);
    const postRes = await httpRequest(`${publicBase}/mcp-wrong`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      timeoutMs: 20000
    });
    assert(postRes.status === 403, `POST /mcp-wrong expected 403, got ${postRes.status}`);
    return "GET=403 POST=403";
  });

  await runCheck(results, `public POST ${publicBase}<secretPath> tools/list`, async () => {
    const list = await client.listTools();
    assertAll17Tools(list, "public");
    return "17/17 expected tools present via HTTPS";
  });

  await runCheck(results, "daemon processes: cloudflared & caffeinate alive", async () => {
    const { stdout: cfOut } = await execFileAsync("pgrep", ["-fl", "cloudflared"]);
    const cfLines = cfOut.trim().split("\n").filter(Boolean);
    assert(cfLines.length > 0, "no cloudflared process found");
    const hubCf = cfLines.filter((l) => l.includes("tunnel-config.yml") || l.includes(cfg.tunnelName || "gemini-mac-hub"));
    assert(
      hubCf.length > 0,
      `cloudflared is running (${cfLines.length} process(es)) but none matched hub tunnel-config.yml / ${cfg.tunnelName}: ${cfLines.join(" | ")}`
    );

    const { stdout: cafOut } = await execFileAsync("pgrep", ["-fl", "caffeinate"]);
    const cafLines = cafOut.trim().split("\n").filter(Boolean);
    assert(cafLines.length > 0, "no caffeinate process found");
    return `cloudflared(${hubCf[0].split(" ")[0]}) caffeinate(${cafLines[0].split(" ")[0]})`;
  });
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const cfg = loadConfig();
  const results = [];

  if (opts.runLocal) {
    await verifyLocal(cfg, results);
  }

  if (opts.runPublicMode === "required") {
    await verifyPublic(cfg, results);
  } else if (opts.runPublicMode === "if-reachable") {
    const probeUrl = `https://${cfg.publicDomain}/health`;
    let reachable = false;
    try {
      const probe = await httpRequest(probeUrl, { timeoutMs: 6000 });
      reachable = probe.status === 200;
    } catch {
      reachable = false;
    }
    if (reachable) {
      await verifyPublic(cfg, results);
    } else {
      console.log(`[SKIP] Public endpoint ${probeUrl} not reachable (run with --public to require public verification)`);
    }
  }

  const passed = results.filter((r) => r.ok).length;
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\nVerification Summary: ${passed} passed, ${failed} failed (total ${results.length})`);
  if (failed > 0 || results.length === 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`[FATAL] ${err.stack || err.message}`);
  process.exit(1);
});
