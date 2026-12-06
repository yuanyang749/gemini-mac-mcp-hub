import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { config, ROOT_DIR, SAFE_PATH, expandHome, audit } from "./config.mjs";

const DEFAULT_BROWSER_PROBE_URL = "http://127.0.0.1:9222/json/version";
const DEFAULT_BROWSER_URL = "http://127.0.0.1:9222";
const PROBE_TIMEOUT_MS = 400;
const CONNECT_TIMEOUT_MS = 15000;
const MAX_STDERR_CHARS = 8192;

let bridgeConfig = {
  nodeExe: config.nodePath || process.execPath,
  browserUrl: config.chromeDevtoolsBrowserUrl ?? "auto",
  userDataDir: config.chromeDevtoolsUserDataDir ?? "",
  isolated: Boolean(config.chromeDevtoolsIsolated)
};

let state = {
  client: null,
  transport: null,
  connected: false,
  attachMode: null,
  attachedUrl: null,
  userDataDir: null,
  isolated: false,
  serverVersion: null,
  stderrTail: ""
};

let bridgeGeneration = 0;
let connectInFlight = null;

function resolveDefaultUserDataDir() {
  const configured = expandHome(bridgeConfig.userDataDir || "");
  return configured || path.join(os.homedir(), ".cache", "gemini-mac-hub-chrome-profile");
}

function resolveChromeDevtoolsScript() {
  const pkgDir = path.join(ROOT_DIR, "node_modules", "chrome-devtools-mcp");
  const pkgJsonPath = path.join(pkgDir, "package.json");
  const raw = fs.readFileSync(pkgJsonPath, "utf8");
  const pkg = JSON.parse(raw);
  const binEntry =
    typeof pkg.bin === "string"
      ? pkg.bin
      : pkg.bin?.["chrome-devtools-mcp"] || pkg.bin?.["chrome-devtools"];
  if (!binEntry) {
    throw new Error(`Missing bin["chrome-devtools-mcp"] in ${pkgJsonPath}`);
  }
  return path.resolve(pkgDir, binEntry);
}

function safeResolveScriptInfo() {
  try {
    const scriptPath = resolveChromeDevtoolsScript();
    return {
      scriptPath,
      scriptExists: fs.existsSync(scriptPath)
    };
  } catch {
    return {
      scriptPath: null,
      scriptExists: false
    };
  }
}

function appendStderrTail(chunk) {
  const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk ?? "");
  if (!text) return;
  const combined = state.stderrTail + text;
  state.stderrTail =
    combined.length > MAX_STDERR_CHARS
      ? combined.slice(combined.length - MAX_STDERR_CHARS)
      : combined;
}

function probeHttpJsonEndpoint(urlString, timeoutMs = PROBE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };

    let req;
    const timer = setTimeout(() => {
      try {
        req?.destroy();
      } catch {}
      finish(false);
    }, timeoutMs);
    timer.unref();

    try {
      req = http.get(urlString, (res) => {
        const ok = res.statusCode >= 200 && res.statusCode < 300;
        res.resume();
        finish(ok);
      });
      req.on("error", () => finish(false));
    } catch {
      finish(false);
    }
  });
}

function isProfileLockError(errOrResult, stderrTail = "") {
  const parts = [];
  if (errOrResult instanceof Error) {
    parts.push(errOrResult.message || "");
  } else if (errOrResult && typeof errOrResult === "object") {
    if (errOrResult.isError && Array.isArray(errOrResult.content)) {
      for (const item of errOrResult.content) {
        if (item && item.type === "text" && typeof item.text === "string") {
          parts.push(item.text);
        }
      }
    }
    if (typeof errOrResult.message === "string") {
      parts.push(errOrResult.message);
    }
  } else if (typeof errOrResult === "string") {
    parts.push(errOrResult);
  }
  if (stderrTail) {
    parts.push(stderrTail);
  }
  const combined = parts.join("\n");
  return /already running|SingletonLock|Use --isolated|profile.*in use|ProcessSingleton/i.test(
    combined
  );
}

function resetStateOnly() {
  state.client = null;
  state.transport = null;
  state.connected = false;
  state.attachMode = null;
  state.attachedUrl = null;
  state.userDataDir = null;
  state.isolated = false;
  state.serverVersion = null;
}

async function resolveLaunchPlan({ forceIsolated = false } = {}) {
  if (forceIsolated) {
    return {
      args: ["--isolated"],
      attachMode: "isolated",
      attachedUrl: null,
      userDataDir: null,
      isolated: true
    };
  }

  const configuredBrowserUrl = String(bridgeConfig.browserUrl ?? "auto").trim();

  if (!configuredBrowserUrl || configuredBrowserUrl.toLowerCase() === "auto") {
    const reachable = await probeHttpJsonEndpoint(DEFAULT_BROWSER_PROBE_URL, PROBE_TIMEOUT_MS);
    if (reachable) {
      return {
        args: ["--browserUrl", DEFAULT_BROWSER_URL],
        attachMode: "browserUrl",
        attachedUrl: DEFAULT_BROWSER_URL,
        userDataDir: null,
        isolated: false
      };
    }

    if (bridgeConfig.isolated) {
      return {
        args: ["--isolated"],
        attachMode: "isolated",
        attachedUrl: null,
        userDataDir: null,
        isolated: true
      };
    }

    const userDataDir = resolveDefaultUserDataDir();
    fs.mkdirSync(userDataDir, { recursive: true });
    return {
      args: ["--userDataDir", userDataDir],
      attachMode: "userDataDir",
      attachedUrl: null,
      userDataDir,
      isolated: false
    };
  }

  return {
    args: ["--browserUrl", configuredBrowserUrl],
    attachMode: "browserUrl",
    attachedUrl: configuredBrowserUrl,
    userDataDir: null,
    isolated: false
  };
}

async function connectOnce({ forceIsolated = false } = {}) {
  const gen = ++bridgeGeneration;
  const scriptPath = resolveChromeDevtoolsScript();
  if (!fs.existsSync(scriptPath)) {
    throw new Error(`chrome-devtools-mcp binary not found at ${scriptPath}`);
  }

  const plan = await resolveLaunchPlan({ forceIsolated });
  if (gen !== bridgeGeneration) {
    throw new Error("DevTools bridge connection superseded");
  }

  const nodeExe = bridgeConfig.nodeExe || config.nodePath || process.execPath;
  const transport = new StdioClientTransport({
    command: nodeExe,
    args: [scriptPath, ...plan.args],
    stderr: "pipe",
    env: {
      ...process.env,
      PATH: SAFE_PATH
    }
  });

  state.stderrTail = "";
  if (transport.stderr) {
    transport.stderr.on("data", appendStderrTail);
  }

  const client = new Client(
    { name: "gemini-mac-mcp-hub", version: "1.0.0" },
    { capabilities: {} }
  );

  const onDisconnect = () => {
    if (state.transport === transport || state.client === client) {
      resetStateOnly();
    }
  };
  transport.onclose = onDisconnect;
  client.onclose = onDisconnect;
  transport.onerror = (err) => {
    appendStderrTail(`\n[transport error] ${err?.message || String(err)}\n`);
  };

  try {
    await client.connect(transport, { timeout: CONNECT_TIMEOUT_MS });
  } catch (err) {
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
    const tail = state.stderrTail;
    if (tail && err instanceof Error && !err.message.includes(tail)) {
      err.message = `${err.message}${tail ? ` | stderr: ${tail.slice(-600)}` : ""}`;
    }
    throw err;
  }

  if (gen !== bridgeGeneration) {
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
    throw new Error("DevTools bridge connection closed during startup");
  }

  state.client = client;
  state.transport = transport;
  state.connected = true;
  state.attachMode = plan.attachMode;
  state.attachedUrl = plan.attachedUrl;
  state.userDataDir = plan.userDataDir;
  state.isolated = plan.isolated;
  state.serverVersion = client.getServerVersion() ?? null;

  audit("devtools_connect", {
    attachMode: plan.attachMode,
    attachedUrl: plan.attachedUrl,
    isolated: plan.isolated
  });

  return client;
}

async function ensureConnected({ forceIsolated = false } = {}) {
  if (state.connected && state.client && (!forceIsolated || state.isolated)) {
    return state.client;
  }

  if (connectInFlight) {
    return connectInFlight;
  }

  connectInFlight = (async () => {
    try {
      return await connectOnce({ forceIsolated });
    } catch (err) {
      if (!forceIsolated && isProfileLockError(err, state.stderrTail)) {
        await closeDevtoolsBridge();
        return await connectOnce({ forceIsolated: true });
      }
      throw err;
    } finally {
      connectInFlight = null;
    }
  })();

  return connectInFlight;
}

export function configureDevtoolsBridge(opts = {}) {
  if (!opts || typeof opts !== "object") return getDevtoolsStatus();
  if (opts.nodeExe !== undefined) {
    bridgeConfig.nodeExe = opts.nodeExe || config.nodePath || process.execPath;
  }
  if (opts.browserUrl !== undefined) {
    bridgeConfig.browserUrl = opts.browserUrl ?? "auto";
  }
  if (opts.userDataDir !== undefined) {
    bridgeConfig.userDataDir = opts.userDataDir ?? "";
  }
  if (opts.isolated !== undefined) {
    bridgeConfig.isolated = Boolean(opts.isolated);
  }
  return getDevtoolsStatus();
}

export function getDevtoolsStatus() {
  const { scriptPath, scriptExists } = safeResolveScriptInfo();
  const configuredUserDataDir = bridgeConfig.isolated ? null : resolveDefaultUserDataDir();
  return {
    scriptPath,
    scriptExists,
    connected: Boolean(state.connected && state.client),
    serverVersion: state.connected ? state.serverVersion : null,
    attachMode: state.connected ? state.attachMode : null,
    attachedUrl: state.connected ? state.attachedUrl : null,
    userDataDir: state.connected ? state.userDataDir : configuredUserDataDir,
    isolated: state.connected ? state.isolated : Boolean(bridgeConfig.isolated)
  };
}

export async function listDevtoolsTools() {
  const client = await ensureConnected();
  const res = await client.listTools();
  const tools = Array.isArray(res?.tools) ? res.tools : [];
  return {
    status: getDevtoolsStatus(),
    count: tools.length,
    tools: tools.map((tool) => ({
      name: tool.name,
      description: tool.description || "",
      params: Object.keys(tool.inputSchema?.properties || {}),
      required: Array.isArray(tool.inputSchema?.required) ? tool.inputSchema.required : []
    }))
  };
}

export async function reconnectDevtoolsBridge(overrideOpts) {
  await closeDevtoolsBridge();
  if (overrideOpts && typeof overrideOpts === "object") {
    configureDevtoolsBridge(overrideOpts);
  }
  await ensureConnected({ forceIsolated: Boolean(overrideOpts?.isolated) });
  return getDevtoolsStatus();
}

function formatMcpToolResult(result) {
  const out = {
    content: Array.isArray(result?.content) ? result.content : [],
    isError: Boolean(result?.isError)
  };
  if (result?.structuredContent !== undefined) {
    out.structuredContent = result.structuredContent;
  }
  return out;
}

export async function callDevtoolsTool(toolName, rawArgs = {}, timeoutMs = 60000) {
  const name = String(toolName || "").trim();
  if (!name) {
    throw new Error("toolName must be non-empty");
  }
  const args =
    rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? rawArgs : {};
  const clampedTimeout = Math.max(1000, Math.min(300000, Number(timeoutMs) || 60000));

  audit("devtools_call", { toolName: name });

  let client = await ensureConnected();
  const wasIsolated = state.isolated;

  try {
    const result = await client.callTool(
      { name, arguments: args },
      undefined,
      { timeout: clampedTimeout }
    );
    if (!wasIsolated && isProfileLockError(result, state.stderrTail)) {
      await closeDevtoolsBridge();
      client = await ensureConnected({ forceIsolated: true });
      const retryResult = await client.callTool(
        { name, arguments: args },
        undefined,
        { timeout: clampedTimeout }
      );
      return formatMcpToolResult(retryResult);
    }
    return formatMcpToolResult(result);
  } catch (err) {
    if (!wasIsolated && isProfileLockError(err, state.stderrTail)) {
      await closeDevtoolsBridge();
      client = await ensureConnected({ forceIsolated: true });
      const retryResult = await client.callTool(
        { name, arguments: args },
        undefined,
        { timeout: clampedTimeout }
      );
      return formatMcpToolResult(retryResult);
    }
    throw err;
  }
}

export async function closeDevtoolsBridge() {
  bridgeGeneration += 1;
  const activeClient = state.client;
  const activeTransport = state.transport;
  resetStateOnly();
  connectInFlight = null;

  if (activeClient) {
    await activeClient.close().catch(() => {});
  }
  if (activeTransport) {
    await activeTransport.close().catch(() => {});
  }
}
