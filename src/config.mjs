import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

export const ROOT_DIR = path.resolve(import.meta.dirname, "..");
export const DATA_DIR = path.join(ROOT_DIR, "data");
export const TASKS_DIR = path.join(DATA_DIR, "tasks");
export const TRASH_DIR = path.join(DATA_DIR, "trash");
export const LOGS_DIR = path.join(ROOT_DIR, "logs");
export const AUDIT_LOG = path.join(DATA_DIR, "audit.log");
export const MEMORY_PATH = path.join(DATA_DIR, "MEMORY.md");
export const CONFIG_PATH = path.join(ROOT_DIR, "config.json");
export const TUNNEL_CONFIG_PATH = path.join(ROOT_DIR, "tunnel-config.yml");
export const PUBLIC_URL_FILE = path.join(ROOT_DIR, "current-public-url.txt");
export const BRAIN_DIR = path.join(os.homedir(), ".gemini", "antigravity", "brain");

const HOME_DIR = os.homedir();

export const SAFE_PATH = [
  path.join(HOME_DIR, ".local", "bin"),
  "/opt/homebrew/bin",
  "/usr/local/bin",
  "/usr/bin",
  "/bin",
  "/usr/sbin",
  "/sbin"
].join(":");

for (const dir of [DATA_DIR, TASKS_DIR, TRASH_DIR, LOGS_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

function buildDefaultConfig() {
  const defaultWorkspace = path.join(HOME_DIR, "Documents", "Playground");
  return {
    host: "127.0.0.1",
    port: 28790,
    secretPath: `/mcp-${crypto.randomBytes(16).toString("hex")}`,
    bearerToken: crypto.randomBytes(24).toString("hex"),
    requireBearerHeader: true,
    trustProxyHeaders: true,
    publicDomain: "",
    tunnelName: "gemini-mac-hub",
    tunnelProtocol: "http2",
    preventSystemSleep: true,
    allowAllPaths: false,
    allowedRoots: [defaultWorkspace],
    defaultCwd: defaultWorkspace,
    agyPath: path.join(HOME_DIR, ".local", "bin", "agy"),
    agyDefaultModel: "",
    agyDefaultEffort: "medium",
    nodePath: path.join(HOME_DIR, ".local", "bin", "node"),
    pythonPath: "/opt/homebrew/bin/python3",
    rgPath: "/opt/homebrew/bin/rg",
    chromeDevtoolsBrowserUrl: "auto",
    chromeDevtoolsUserDataDir: "",
    chromeDevtoolsIsolated: false,
    maxOutputChars: 32000
  };
}

export function loadOrCreateConfig() {
  const defaults = buildDefaultConfig();
  if (fs.existsSync(CONFIG_PATH)) {
    const raw = fs.readFileSync(CONFIG_PATH, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw);
    const merged = { ...defaults, ...parsed };
    if (!Array.isArray(merged.allowedRoots) || merged.allowedRoots.length === 0) {
      merged.allowedRoots = defaults.allowedRoots;
    }
    return merged;
  }
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(defaults, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600
  });
  try {
    fs.chmodSync(CONFIG_PATH, 0o600);
  } catch {}
  return defaults;
}

export const config = loadOrCreateConfig();

export const ALLOWED_ROOTS = [
  ...new Set(
    (config.allowedRoots || []).flatMap((root) => {
      const expanded = expandHome(root);
      const abs = path.resolve(expanded);
      try {
        const real = fs.realpathSync.native(abs);
        return real === abs ? [abs] : [abs, real];
      } catch {
        return [abs];
      }
    })
  )
];

export function expandHome(p) {
  const s = String(p || "").trim();
  if (!s) return s;
  if (s === "~") return os.homedir();
  if (s.startsWith("~/")) return path.join(os.homedir(), s.slice(2));
  return s;
}

function isWithinRoots(candidatePath) {
  const normalized = path.resolve(candidatePath);
  return ALLOWED_ROOTS.some((root) => {
    if (root === "/") return true;
    return normalized === root || normalized.startsWith(root + path.sep);
  });
}

const MAX_SYMLINK_DEPTH = 20;

function resolveRealTargetForNonExistent(absPath, depth = 0) {
  if (depth > MAX_SYMLINK_DEPTH) {
    throw new Error(`Access denied: symlink depth limit (${MAX_SYMLINK_DEPTH}) exceeded while resolving "${absPath}"`);
  }

  const segments = [];
  let cursor = absPath;
  while (true) {
    let lstat = null;
    try {
      lstat = fs.lstatSync(cursor);
    } catch {
      lstat = null;
    }
    if (lstat) {
      let realAncestor;
      if (lstat.isSymbolicLink()) {
        try {
          realAncestor = fs.realpathSync.native(cursor);
        } catch (err) {
          if (err && err.code === "ELOOP") {
            throw new Error(`Access denied: symlink loop detected at "${cursor}"`);
          }
          let linkTarget;
          let realParent;
          try {
            linkTarget = fs.readlinkSync(cursor);
            const parentDir = path.dirname(cursor);
            realParent = parentDir === cursor ? parentDir : fs.realpathSync.native(parentDir);
          } catch (readErr) {
            throw new Error(`Access denied: unable to resolve symlink "${cursor}": ${readErr.message}`);
          }
          const nextTarget = path.resolve(realParent, linkTarget);
          realAncestor = resolveRealTargetForNonExistent(nextTarget, depth + 1);
        }
      } else {
        realAncestor = fs.realpathSync.native(cursor);
      }
      return segments.length > 0 ? path.resolve(realAncestor, ...segments) : realAncestor;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return absPath;
    }
    segments.unshift(path.basename(cursor));
    cursor = parent;
  }
}

export function resolveSafePath(inputPath, { mustExist = false, baseDir } = {}) {
  const fallbackBase = expandHome(baseDir || config.defaultCwd || ALLOWED_ROOTS[0] || os.homedir());
  const raw = expandHome(inputPath);
  const absPath = raw ? path.resolve(fallbackBase, raw) : path.resolve(fallbackBase);

  let exists = false;
  let lstat = null;
  try {
    lstat = fs.lstatSync(absPath);
    exists = true;
  } catch {
    exists = false;
  }

  if (mustExist && !exists) {
    throw new Error(`Path does not exist: ${absPath}`);
  }

  const realTarget =
    exists && !lstat.isSymbolicLink()
      ? fs.realpathSync.native(absPath)
      : resolveRealTargetForNonExistent(absPath);

  if (config.allowAllPaths !== true) {
    if (!isWithinRoots(absPath) || !isWithinRoots(realTarget)) {
      throw new Error(
        `Access denied: path "${absPath}" (real: "${realTarget}") is outside allowedRoots [${ALLOWED_ROOTS.join(", ")}]`
      );
    }
  }

  return absPath;
}

export function isAllowedRootExact(absPath) {
  const normalized = path.resolve(absPath);
  if (ALLOWED_ROOTS.includes(normalized)) return true;
  if (process.platform === "darwin") {
    const lower = normalized.toLowerCase();
    return ALLOWED_ROOTS.some((root) => root.toLowerCase() === lower);
  }
  return false;
}

function sanitizeForAudit(value, depth = 0) {
  if (depth > 4) return "[truncated]";
  if (value == null) return value;
  if (typeof value === "string") {
    return value.length > 400 ? `${value.slice(0, 400)}...(+${value.length - 400} chars)` : value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeForAudit(item, depth + 1));
  }
  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (/token|secret|password|authorization/i.test(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = sanitizeForAudit(v, depth + 1);
      }
    }
    return out;
  }
  return value;
}

export function audit(event, detail = {}) {
  try {
    const entry = {
      ts: new Date().toISOString(),
      event,
      detail: sanitizeForAudit(detail)
    };
    fs.appendFileSync(AUDIT_LOG, JSON.stringify(entry) + "\n", { encoding: "utf8", mode: 0o600 });
  } catch {}
}

/**
 * Max-Min water-filling character budget allocator.
 * Gives smaller items their full size first and distributes remaining budget fairly.
 */
export function waterFillAllocate(lengths, totalBudget) {
  const n = lengths.length;
  if (n === 0) return [];
  const budget = Math.max(0, Math.floor(totalBudget));
  const allocations = new Array(n).fill(0);
  const indexed = lengths.map((len, idx) => ({ idx, len: Math.max(0, Math.floor(len)) }));
  indexed.sort((a, b) => a.len - b.len);

  let remainingBudget = budget;
  let remainingCount = n;

  for (const item of indexed) {
    const fairShare = Math.floor(remainingBudget / remainingCount);
    const give = Math.min(item.len, fairShare);
    allocations[item.idx] = give;
    remainingBudget -= give;
    remainingCount -= 1;
  }

  // Distribute any rounding remainder to truncated items
  if (remainingBudget > 0) {
    for (const item of indexed) {
      if (remainingBudget <= 0) break;
      const deficit = item.len - allocations[item.idx];
      if (deficit > 0) {
        const extra = Math.min(deficit, remainingBudget);
        allocations[item.idx] += extra;
        remainingBudget -= extra;
      }
    }
  }

  return allocations;
}

export function truncateText(text, maxChars = config.maxOutputChars || 32000) {
  const s = String(text ?? "");
  if (s.length <= maxChars) return s;
  const head = Math.max(0, maxChars - 120);
  return `${s.slice(0, head)}\n... [truncated ${s.length - head} chars; total=${s.length}]`;
}
