import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFile, spawn } from "node:child_process";
import {
  config,
  SAFE_PATH,
  TRASH_DIR,
  MEMORY_PATH,
  resolveSafePath,
  isAllowedRootExact,
  waterFillAllocate,
  truncateText,
  audit
} from "./config.mjs";

const IGNORE_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  ".nuxt",
  ".cache",
  "coverage",
  "__pycache__",
  ".venv",
  "venv",
  ".turbo"
]);

function execFileAsync(exe, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      exe,
      args,
      {
        timeout: 30000,
        maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, PATH: SAFE_PATH },
        ...opts
      },
      (err, stdout, stderr) => {
        if (err) {
          err.stdout = stdout;
          err.stderr = stderr;
          reject(err);
        } else {
          resolve({ stdout: stdout || "", stderr: stderr || "" });
        }
      }
    );
  });
}

function spawnWithTimeout(exe, args, { cwd, timeoutMs = 60000, env } = {}) {
  const clampedTimeout = Math.max(1000, Math.min(300000, Number(timeoutMs) || 60000));
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const child = spawn(exe, args, {
      cwd,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, PATH: SAFE_PATH, ...env }
    });

    const MAX_CAPTURE = 512 * 1024;
    let stdout = "";
    let stderr = "";
    let truncated = false;
    let timedOut = false;
    let killTimer = null;
    let settled = false;

    const clearTimers = () => {
      clearTimeout(timer);
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
    };

    child.stdout.on("data", (chunk) => {
      const s = chunk.toString("utf8");
      if (stdout.length < MAX_CAPTURE) {
        stdout += s.slice(0, MAX_CAPTURE - stdout.length);
      } else {
        truncated = true;
      }
    });

    child.stderr.on("data", (chunk) => {
      const s = chunk.toString("utf8");
      if (stderr.length < MAX_CAPTURE) {
        stderr += s.slice(0, MAX_CAPTURE - stderr.length);
      } else {
        truncated = true;
      }
    });

    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      if (child.pid) {
        try {
          process.kill(-child.pid, "SIGTERM");
        } catch {}
        killTimer = setTimeout(() => {
          killTimer = null;
          if (!settled && child.pid) {
            try {
              process.kill(-child.pid, "SIGKILL");
            } catch {}
          }
        }, 1500);
        killTimer.unref();
      }
    }, clampedTimeout);

    child.on("error", (err) => {
      clearTimers();
      if (settled) return;
      settled = true;
      resolve({
        exitCode: -1,
        timedOut,
        truncated,
        durationMs: Date.now() - startedAt,
        stdout,
        stderr: stderr ? `${stderr}\n${err.message}` : err.message
      });
    });

    child.on("close", (code, signal) => {
      clearTimers();
      if (settled) return;
      settled = true;
      resolve({
        exitCode: typeof code === "number" ? code : signal ? -1 : 0,
        signal: signal || null,
        timedOut,
        truncated,
        durationMs: Date.now() - startedAt,
        stdout,
        stderr
      });
    });
  });
}

function buildTree(dirPath, maxDepth = 2, currentDepth = 0, counter = { count: 0, limit: 220 }) {
  const lines = [];
  if (currentDepth >= maxDepth || counter.count >= counter.limit) return lines;
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch (err) {
    return [`${"  ".repeat(currentDepth)}[unreadable: ${err.message}]`];
  }

  entries.sort((a, b) => {
    if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  const indent = "  ".repeat(currentDepth);
  for (const ent of entries) {
    if (counter.count >= counter.limit) {
      lines.push(`${indent}... (tree truncated at ${counter.limit} entries)`);
      break;
    }
    const isDir = ent.isDirectory();
    if (isDir && IGNORE_DIRS.has(ent.name)) continue;
    counter.count += 1;
    if (isDir) {
      lines.push(`${indent}${ent.name}/`);
      lines.push(...buildTree(path.join(dirPath, ent.name), maxDepth, currentDepth + 1, counter));
    } else {
      lines.push(`${indent}${ent.name}`);
    }
  }
  return lines;
}

export async function projectBootstrapSafe({ path: targetPath, max_depth = 2 } = {}) {
  const root = resolveSafePath(targetPath, { mustExist: true });
  const stat = fs.statSync(root);
  if (!stat.isDirectory()) {
    throw new Error(`Target path is not a directory: ${root}`);
  }

  const depth = Math.max(1, Math.min(5, Number(max_depth) || 2));
  const treeLines = buildTree(root, depth);

  let gitInfo = "Not a git repository";
  try {
    const [statusRes, logRes] = await Promise.all([
      execFileAsync("git", ["status", "-sb"], { cwd: root }),
      execFileAsync("git", ["log", "-n", "5", "--oneline"], { cwd: root }).catch(() => ({ stdout: "" }))
    ]);
    gitInfo = [statusRes.stdout.trim(), logRes.stdout.trim()].filter(Boolean).join("\n\n");
  } catch {}

  let pkgSummary = null;
  const pkgPath = path.join(root, "package.json");
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      pkgSummary = {
        name: pkg.name,
        version: pkg.version,
        type: pkg.type,
        scripts: pkg.scripts || {},
        dependencies: Object.keys(pkg.dependencies || {}),
        devDependencies: Object.keys(pkg.devDependencies || {})
      };
    } catch {}
  }

  let readmeExcerpt = null;
  for (const name of ["AGENTS.md", "README.md", "README_EN.md", "readme.md"]) {
    const p = path.join(root, name);
    if (fs.existsSync(p) && fs.statSync(p).isFile()) {
      const txt = fs.readFileSync(p, "utf8");
      readmeExcerpt = { file: name, content: truncateText(txt, 3000) };
      break;
    }
  }

  let memoryExcerpt = null;
  const localMem = path.join(root, "MEMORY.md");
  const memSource = fs.existsSync(localMem) ? localMem : fs.existsSync(MEMORY_PATH) ? MEMORY_PATH : null;
  if (memSource) {
    memoryExcerpt = {
      file: memSource,
      content: truncateText(fs.readFileSync(memSource, "utf8"), 2000)
    };
  }

  const parts = [
    `# Project Bootstrap: ${root}`,
    `## Directory Tree (depth=${depth})\n\`\`\`\n${treeLines.join("\n") || "(empty)"}\n\`\`\``,
    `## Git\n\`\`\`\n${gitInfo}\n\`\`\``
  ];
  if (pkgSummary) {
    parts.push(`## package.json\n\`\`\`json\n${JSON.stringify(pkgSummary, null, 2)}\n\`\`\``);
  }
  if (readmeExcerpt) {
    parts.push(`## ${readmeExcerpt.file}\n${readmeExcerpt.content}`);
  }
  if (memoryExcerpt) {
    parts.push(`## Memory (${memoryExcerpt.file})\n${memoryExcerpt.content}`);
  }

  return truncateText(parts.join("\n\n"));
}

async function runSingleSearch(q) {
  const type = q.type === "find" ? "find" : "grep";
  const searchDir = resolveSafePath(q.path, { mustExist: true });
  const maxResults = Math.max(1, Math.min(200, Number(q.max_results) || 50));
  const rgBin = config.rgPath || "rg";

  if (type === "grep") {
    const queryStr = String(q.query || "");
    if (!queryStr) {
      return { header: `[grep] invalid empty query`, body: "Error: grep query must be non-empty" };
    }
    const args = [
      "--no-heading",
      "--line-number",
      "--color=never",
      "--max-count",
      "10",
      "--glob",
      "!node_modules/**",
      "--glob",
      "!.git/**",
      "--glob",
      "!dist/**",
      "--glob",
      "!build/**"
    ];
    if (!q.case_sensitive) args.push("-i");
    if (q.glob) args.push("--glob", String(q.glob));
    args.push("--", queryStr, searchDir);

    try {
      const { stdout } = await execFileAsync(rgBin, args);
      const lines = stdout.trimEnd().split("\n").filter(Boolean);
      const sliced = lines.slice(0, maxResults);
      const note = lines.length > maxResults ? `\n... (${lines.length - maxResults} more lines omitted)` : "";
      return {
        header: `### [grep] "${queryStr}" in ${searchDir} (${lines.length} matches)`,
        body: sliced.length ? sliced.join("\n") + note : "(no matches)"
      };
    } catch (err) {
      if (err.code === 1) {
        return {
          header: `### [grep] "${queryStr}" in ${searchDir} (0 matches)`,
          body: "(no matches)"
        };
      }
      return {
        header: `### [grep] "${queryStr}" in ${searchDir} (error)`,
        body: err.stderr || err.message
      };
    }
  }

  // type === "find"
  const args = [
    "--files",
    "--glob",
    "!node_modules/**",
    "--glob",
    "!.git/**",
    "--glob",
    "!dist/**"
  ];
  if (q.glob) args.push("--glob", String(q.glob));
  args.push(searchDir);

  try {
    const { stdout } = await execFileAsync(rgBin, args);
    let files = stdout.trimEnd().split("\n").filter(Boolean);
    const needle = String(q.query || "").trim().toLowerCase();
    if (needle) {
      files = files.filter((f) => f.toLowerCase().includes(needle));
    }
    const sliced = files.slice(0, maxResults);
    const note = files.length > maxResults ? `\n... (${files.length - maxResults} more files omitted)` : "";
    return {
      header: `### [find] "${q.query || "*"}" in ${searchDir} (${files.length} files)`,
      body: sliced.length ? sliced.join("\n") + note : "(no matching files)"
    };
  } catch (err) {
    if (err.code === 1) {
      return {
        header: `### [find] "${q.query || "*"}" in ${searchDir} (0 files)`,
        body: "(no matching files)"
      };
    }
    return {
      header: `### [find] "${q.query || "*"}" in ${searchDir} (error)`,
      body: err.stderr || err.message
    };
  }
}

export async function batchSearchSafe({ queries = [], max_chars = 24000 } = {}) {
  if (!Array.isArray(queries) || queries.length === 0) {
    throw new Error("queries must be a non-empty array");
  }
  const list = queries.slice(0, 10);
  const results = await Promise.all(list.map((q) => runSingleSearch(q)));

  const budget = Math.max(2000, Math.min(config.maxOutputChars || 32000, Number(max_chars) || 24000));
  const headerReserve = results.reduce((acc, r) => acc + r.header.length + 16, 0);
  const bodyBudget = Math.max(500, budget - headerReserve);
  const allocs = waterFillAllocate(
    results.map((r) => r.body.length),
    bodyBudget
  );

  return results
    .map((r, i) => {
      const allowed = allocs[i];
      const text =
        r.body.length <= allowed
          ? r.body
          : `${r.body.slice(0, Math.max(0, allowed - 45))}\n... [fair-quota truncated ${r.body.length - allowed} chars]`;
      return `${r.header}\n${text}`;
    })
    .join("\n\n");
}

async function readLinesRange(filePath, startLine = 1, endLine = null) {
  const start = Math.max(1, Number(startLine) || 1);
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) {
    throw new Error(`Not a regular file: ${filePath}`);
  }

  const effectiveEnd = endLine ? Math.max(start, Number(endLine)) : start + 599;

  // Stream line-by-line so >2MB files never load fully into memory
  if (stat.size > 2 * 1024 * 1024) {
    const MAX_LINE_CHARS = 1024 * 1024;
    return await new Promise((resolve, reject) => {
      const stream = fs.createReadStream(filePath, { encoding: "utf8" });
      let currentLine = "";
      let currentLineNonEmpty = false;
      let currentLineTruncated = false;
      let pendingCR = false;
      let lineNo = 0;
      const out = [];
      let done = false;

      const appendToCurrentLine = (seg) => {
        if (!seg) return;
        currentLineNonEmpty = true;
        if (lineNo + 1 < start || currentLineTruncated) return;
        const remaining = MAX_LINE_CHARS - currentLine.length;
        if (remaining <= 0) {
          currentLineTruncated = true;
          return;
        }
        if (seg.length <= remaining) {
          currentLine += seg;
        } else {
          currentLine += seg.slice(0, remaining);
          currentLineTruncated = true;
        }
      };

      const emitCurrentLine = () => {
        lineNo += 1;
        if (lineNo >= start && lineNo <= effectiveEnd) {
          const suffix = currentLineTruncated ? " ... [line truncated at 1MB]" : "";
          out.push(`L${lineNo}: ${currentLine}${suffix}`);
        }
        currentLine = "";
        currentLineNonEmpty = false;
        currentLineTruncated = false;
        if (lineNo >= effectiveEnd) {
          done = true;
          stream.destroy();
          resolve({ totalLines: `${lineNo}+ (streamed)`, start, end: lineNo, content: out.join("\n") });
          return true;
        }
        return false;
      };

      stream.on("data", (chunk) => {
        if (done || chunk.length === 0) return;
        let pos = 0;
        if (pendingCR) {
          pendingCR = false;
          if (chunk[0] === "\n") {
            if (emitCurrentLine()) return;
            pos = 1;
          } else {
            appendToCurrentLine("\r");
          }
        }

        while (pos < chunk.length) {
          const nlIdx = chunk.indexOf("\n", pos);
          if (nlIdx === -1) {
            let rem = chunk.slice(pos);
            if (rem.endsWith("\r")) {
              pendingCR = true;
              rem = rem.slice(0, -1);
            }
            appendToCurrentLine(rem);
            break;
          }
          let seg = chunk.slice(pos, nlIdx);
          if (seg.endsWith("\r")) {
            seg = seg.slice(0, -1);
          }
          appendToCurrentLine(seg);
          if (emitCurrentLine()) return;
          pos = nlIdx + 1;
        }
      });

      stream.on("end", () => {
        if (done) return;
        if (pendingCR) {
          appendToCurrentLine("\r");
          pendingCR = false;
        }
        if (currentLineNonEmpty || currentLineTruncated) {
          emitCurrentLine();
          if (done) return;
        }
        resolve({ totalLines: lineNo, start, end: Math.min(lineNo, effectiveEnd), content: out.join("\n") });
      });

      stream.on("error", (err) => {
        if (!done) reject(err);
      });
    });
  }

  const raw = fs.readFileSync(filePath, "utf8");
  const lines = raw.split(/\r?\n/);
  const totalLines = lines.length;
  const end = endLine ? Math.min(totalLines, Math.max(start, Number(endLine))) : totalLines;
  const slice = [];
  for (let i = start; i <= end; i += 1) {
    slice.push(`L${i}: ${lines[i - 1] ?? ""}`);
  }
  return { totalLines, start, end, content: slice.join("\n") };
}

export async function batchReadSafe({ files = [], max_chars = 28000 } = {}) {
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error("files must be a non-empty array");
  }
  const list = files.slice(0, 10);
  const reads = await Promise.all(
    list.map(async (item) => {
      try {
        const resolved = resolveSafePath(item.path, { mustExist: true });
        const res = await readLinesRange(resolved, item.start_line, item.end_line);
        return {
          error: false,
          header: `### ${resolved} (lines ${res.start}-${res.end} of ${res.totalLines})`,
          body: res.content || "(empty file)"
        };
      } catch (err) {
        if (/access denied/i.test(err?.message || "")) {
          throw err;
        }
        return {
          error: true,
          header: `### ${item.path} (error)`,
          body: err.message
        };
      }
    })
  );

  if (reads.every((r) => r.error)) {
    throw new Error(reads.map((r) => `${r.header}: ${r.body}`).join("\n"));
  }

  const budget = Math.max(2000, Math.min(config.maxOutputChars || 32000, Number(max_chars) || 28000));
  const headerReserve = reads.reduce((acc, r) => acc + r.header.length + 16, 0);
  const bodyBudget = Math.max(500, budget - headerReserve);
  const allocs = waterFillAllocate(
    reads.map((r) => r.body.length),
    bodyBudget
  );

  return reads
    .map((r, i) => {
      const allowed = allocs[i];
      const text =
        r.body.length <= allowed
          ? r.body
          : `${r.body.slice(0, Math.max(0, allowed - 45))}\n... [fair-quota truncated ${r.body.length - allowed} chars]`;
      return `${r.header}\n${text}`;
    })
    .join("\n\n");
}

function countOccurrences(haystack, needle) {
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    count += 1;
    pos = idx + needle.length;
  }
  return count;
}

function replaceExactOnce(haystack, needle, replacement) {
  const idx = haystack.indexOf(needle);
  if (idx === -1) return haystack;
  return haystack.slice(0, idx) + replacement + haystack.slice(idx + needle.length);
}

function writeFilePreserveMode(filePath, content, mode, nlink) {
  if (nlink > 1) {
    fs.writeFileSync(filePath, content, "utf8");
    return;
  }
  const tmpPath = path.join(
    path.dirname(filePath),
    `.gemini_edit_${process.pid}_${crypto.randomBytes(4).toString("hex")}.tmp`
  );
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode });
    try {
      fs.chmodSync(tmpPath, mode);
    } catch {}
    fs.renameSync(tmpPath, filePath);
  } finally {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
  }
}

function rollbackBatchStates(statesToRestore) {
  const errors = [];
  for (const state of statesToRestore) {
    try {
      writeFilePreserveMode(state.realPath, state.original, state.mode, state.nlink);
    } catch {
      try {
        fs.writeFileSync(state.realPath, state.original, "utf8");
      } catch (rbErr2) {
        errors.push(`${state.realPath}: ${rbErr2.message}`);
      }
    }
  }
  return errors;
}

export async function batchEditSafe({ edits = [], verify_command, verify_cwd } = {}) {
  if (!Array.isArray(edits) || edits.length === 0) {
    throw new Error("edits must be a non-empty array");
  }

  const fileStates = new Map();
  const appliedSummary = [];

  for (let i = 0; i < edits.length; i += 1) {
    const ed = edits[i];
    const resolved = resolveSafePath(ed.path, { mustExist: true });
    const target = String(ed.target ?? "");
    const replacement = String(ed.replacement ?? "");
    if (!target) {
      throw new Error(`Edit #${i + 1} (${resolved}): target must be non-empty`);
    }

    const st = fs.statSync(resolved);
    if (!st.isFile()) {
      throw new Error(`Edit #${i + 1} (${resolved}): not a regular file`);
    }
    const realPath = fs.realpathSync.native(resolved);
    const key = `${st.dev}:${st.ino}`;

    let state = fileStates.get(key);
    if (!state) {
      const orig = fs.readFileSync(realPath, "utf8");
      state = {
        key,
        realPath,
        mode: st.mode & 0o777,
        nlink: st.nlink,
        original: orig,
        working: orig,
        editCount: 0
      };
      fileStates.set(key, state);
    }

    const occurrences = countOccurrences(state.working, target);
    if (occurrences === 0) {
      throw new Error(`Edit #${i + 1} (${resolved}): target text not found`);
    }
    if (!ed.replace_all && occurrences > 1) {
      throw new Error(
        `Edit #${i + 1} (${resolved}): target matched ${occurrences} times; add surrounding context or set replace_all=true`
      );
    }

    state.working = ed.replace_all
      ? state.working.split(target).join(replacement)
      : replaceExactOnce(state.working, target, replacement);
    state.editCount += 1;
    appliedSummary.push({ path: state.realPath, occurrences: ed.replace_all ? occurrences : 1 });
  }

  for (const state of fileStates.values()) {
    fs.accessSync(state.realPath, fs.constants.W_OK);
  }

  const touchedStates = [];
  try {
    for (const state of fileStates.values()) {
      touchedStates.push(state);
      writeFilePreserveMode(state.realPath, state.working, state.mode, state.nlink);
    }
  } catch (writeErr) {
    const rollbackErrors = rollbackBatchStates(touchedStates);
    const extra = rollbackErrors.length > 0 ? `; rollback errors: ${rollbackErrors.join("; ")}` : "";
    throw new Error(`Write failed; rolled back ${touchedStates.length} file(s): ${writeErr.message}${extra}`);
  }

  const modifiedPaths = [...fileStates.values()].map((s) => s.realPath);
  audit("batch_edit", { count: edits.length, files: modifiedPaths });

  if (verify_command) {
    const firstFile = modifiedPaths[0];
    const vCwd = verify_cwd || (firstFile ? path.dirname(firstFile) : config.defaultCwd);
    let verification;
    try {
      verification = await runShellSafe({ command: verify_command, cwd: vCwd, timeout_ms: 60000 });
    } catch (verifyErr) {
      const rollbackErrors = rollbackBatchStates([...fileStates.values()]);
      audit("batch_edit_rollback", { reason: "verify_error", files: modifiedPaths, error: verifyErr.message });
      const extra = rollbackErrors.length > 0 ? `; rollback errors: ${rollbackErrors.join("; ")}` : "";
      throw new Error(`Verification failed (${verifyErr.message}); rolled back ${modifiedPaths.length} file(s)${extra}`);
    }

    if (verification.exitCode !== 0 || verification.timedOut) {
      const rollbackErrors = rollbackBatchStates([...fileStates.values()]);
      audit("batch_edit_rollback", {
        reason: verification.timedOut ? "verify_timeout" : "verify_nonzero_exit",
        exitCode: verification.exitCode,
        files: modifiedPaths
      });
      return {
        ok: false,
        rolledBack: rollbackErrors.length === 0,
        ...(rollbackErrors.length > 0 ? { rollbackErrors } : {}),
        filesModified: modifiedPaths,
        editsApplied: appliedSummary,
        verification
      };
    }

    return {
      ok: true,
      filesModified: modifiedPaths,
      editsApplied: appliedSummary,
      verification
    };
  }

  return {
    ok: true,
    filesModified: modifiedPaths,
    editsApplied: appliedSummary
  };
}

export function writeFileSafe({ path: filePath, content, append = false, overwrite = true } = {}) {
  const resolved = resolveSafePath(filePath, { mustExist: false });
  const parent = path.dirname(resolved);
  fs.mkdirSync(parent, { recursive: true });
  // Re-verify parent after creation in case of symlink shenanigans
  resolveSafePath(resolved, { mustExist: false });

  if (!append && !overwrite && fs.existsSync(resolved)) {
    throw new Error(`File already exists and overwrite=false: ${resolved}`);
  }

  const text = String(content ?? "");
  if (append) {
    fs.appendFileSync(resolved, text, "utf8");
  } else {
    fs.writeFileSync(resolved, text, "utf8");
  }

  audit("write_file", { path: resolved, append, bytes: Buffer.byteLength(text, "utf8") });
  return { ok: true, path: resolved, append, bytes: Buffer.byteLength(text, "utf8") };
}

export function fsManageSafe({ action, path: targetPath, dest, max_depth = 2 } = {}) {
  if (!action) throw new Error("action is required");

  if (action === "list") {
    const resolved = resolveSafePath(targetPath, { mustExist: true });
    const stat = fs.statSync(resolved);
    if (!stat.isDirectory()) {
      return { path: resolved, type: "file", size: stat.size, mtime: stat.mtime.toISOString() };
    }
    return {
      path: resolved,
      tree: buildTree(resolved, Math.max(1, Math.min(5, Number(max_depth) || 2))).join("\n")
    };
  }

  if (action === "mkdir") {
    const resolved = resolveSafePath(targetPath, { mustExist: false });
    fs.mkdirSync(resolved, { recursive: true });
    audit("fs_mkdir", { path: resolved });
    return { ok: true, action, path: resolved };
  }

  if (action === "move") {
    const src = resolveSafePath(targetPath, { mustExist: true });
    if (isAllowedRootExact(src)) {
      throw new Error(`Refusing to move allowed root directory: ${src}`);
    }
    if (!dest) throw new Error("dest is required for move");
    const dst = resolveSafePath(dest, { mustExist: false });
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    try {
      fs.renameSync(src, dst);
    } catch (err) {
      if (err.code === "EXDEV") {
        fs.cpSync(src, dst, { recursive: true });
        fs.rmSync(src, { recursive: true, force: true });
      } else {
        throw err;
      }
    }
    audit("fs_move", { src, dst });
    return { ok: true, action, src, dst };
  }

  if (action === "copy") {
    const src = resolveSafePath(targetPath, { mustExist: true });
    if (!dest) throw new Error("dest is required for copy");
    const dst = resolveSafePath(dest, { mustExist: false });
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.cpSync(src, dst, { recursive: true });
    audit("fs_copy", { src, dst });
    return { ok: true, action, src, dst };
  }

  if (action === "delete") {
    const src = resolveSafePath(targetPath, { mustExist: true });
    if (isAllowedRootExact(src)) {
      throw new Error(`Refusing to delete allowed root directory: ${src}`);
    }
    const trashTarget = path.join(TRASH_DIR, `${Date.now()}_${crypto.randomBytes(3).toString("hex")}_${path.basename(src)}`);
    fs.mkdirSync(TRASH_DIR, { recursive: true });
    try {
      fs.renameSync(src, trashTarget);
    } catch (err) {
      if (err.code === "EXDEV") {
        fs.cpSync(src, trashTarget, { recursive: true });
        fs.rmSync(src, { recursive: true, force: true });
      } else {
        throw err;
      }
    }
    audit("fs_soft_delete", { src, trashTarget });
    return { ok: true, action: "soft_delete", deletedPath: src, trashPath: trashTarget };
  }

  throw new Error(`Unsupported fs_manage action: ${action}`);
}

const BLOCKED_SHELL_PATTERNS = [
  /\brm(?=(?:\s+[^\n;|&]*)?\s(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)(?=[\s;|&]|$))\s[^\n;|&]*\s['"]?(?:\/+(?:\*|\.)?|\/(?:etc|usr|bin|sbin|var|System|Library|Applications|dev|cores|private\/(?:etc|var))(?:\/[^\s;|&)'"`]*)?|\/(?:tmp|opt|home|root|Volumes)\/?\*?|\/Users(?:\/[^/\s;|&)'"`]+)?\/?\*?|(?:~|\$HOME|\$\{HOME\})\/?\*?|\.\.?(?:\/\*?)?|\*)(?=[\s;|&)'"`]|$)/i,
  /\b(mkfs|shutdown|reboot|halt|poweroff)\b/i,
  /\bdiskutil\s+(erase|partition|zeroDisk|randomDisk|apfs\s+delete)/i,
  /(?:^|[;&|\n`$(])\s*(?:\/(?:usr\/)?bin\/|command\s+)?sudo\b/i,
  /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;/
];

export async function runShellSafe({ command, cwd, timeout_ms = 60000 } = {}) {
  const cmd = String(command || "").trim();
  if (!cmd) throw new Error("command must be non-empty");
  for (const pat of BLOCKED_SHELL_PATTERNS) {
    if (pat.test(cmd)) {
      throw new Error(`Blocked potentially destructive shell command matching ${pat}`);
    }
  }
  const safeCwd = resolveSafePath(cwd, { mustExist: true });
  audit("run_shell", { cwd: safeCwd, command: cmd });
  const res = await spawnWithTimeout("/bin/zsh", ["-lc", cmd], { cwd: safeCwd, timeoutMs: timeout_ms });
  return {
    cwd: safeCwd,
    ...res,
    stdout: truncateText(res.stdout, 16000),
    stderr: truncateText(res.stderr, 8000)
  };
}

export async function runScriptSafe({ runtime = "node", code, cwd, args = [], timeout_ms = 60000 } = {}) {
  const src = String(code ?? "");
  if (!src.trim()) throw new Error("code must be non-empty");
  const safeCwd = resolveSafePath(cwd, { mustExist: true });
  const rt = runtime === "python" ? "python" : "node";
  const ext = rt === "python" ? "py" : "mjs";
  const exe = rt === "python" ? config.pythonPath || "/opt/homebrew/bin/python3" : config.nodePath || process.execPath;
  const tmpFile = path.join(os.tmpdir(), `gemini_hub_${Date.now()}_${crypto.randomBytes(4).toString("hex")}.${ext}`);

  fs.writeFileSync(tmpFile, src, { encoding: "utf8", mode: 0o600 });
  audit("run_script", { runtime: rt, cwd: safeCwd, bytes: src.length });
  try {
    const safeArgs = Array.isArray(args) ? args.map((a) => String(a)) : [];
    const res = await spawnWithTimeout(exe, [tmpFile, ...safeArgs], { cwd: safeCwd, timeoutMs: timeout_ms });
    return {
      runtime: rt,
      cwd: safeCwd,
      ...res,
      stdout: truncateText(res.stdout, 16000),
      stderr: truncateText(res.stderr, 8000)
    };
  } finally {
    try {
      fs.unlinkSync(tmpFile);
    } catch {}
  }
}

const ALLOWED_GIT_ACTIONS = new Set(["status", "diff", "log", "branch", "show", "add", "commit"]);
const BLOCKED_GIT_ARGS = [
  /^--force(?:-with-lease|-if-includes)?(?:=|$)/i,
  /^-f$/i,
  /^--hard$/i,
  /^-D$/,
  /^-[MC]$/,
  /^--delete$/i,
  /^--exec/i,
  /^--upload-pack/i
];

export async function gitInspectSafe({ action = "status", cwd, args = [] } = {}) {
  if (!ALLOWED_GIT_ACTIONS.has(action)) {
    throw new Error(`Unsupported git action "${action}". Allowed: ${[...ALLOWED_GIT_ACTIONS].join(", ")}`);
  }
  const safeCwd = resolveSafePath(cwd, { mustExist: true });
  const extra = Array.isArray(args) ? args.map((a) => String(a)) : [];
  for (const a of extra) {
    if (BLOCKED_GIT_ARGS.some((rx) => rx.test(a))) {
      throw new Error(`Blocked git argument: ${a}`);
    }
  }

  let finalArgs;
  if (action === "status" && extra.length === 0) {
    finalArgs = ["status", "-sb"];
  } else if (action === "log" && extra.length === 0) {
    finalArgs = ["log", "-n", "20", "--oneline"];
  } else {
    finalArgs = [action, ...extra];
  }

  audit("git_inspect", { cwd: safeCwd, action, args: finalArgs });
  try {
    const { stdout, stderr } = await execFileAsync("git", finalArgs, { cwd: safeCwd });
    return {
      ok: true,
      cwd: safeCwd,
      command: `git ${finalArgs.join(" ")}`,
      stdout: truncateText(stdout, 20000),
      stderr: truncateText(stderr, 4000)
    };
  } catch (err) {
    return {
      ok: false,
      cwd: safeCwd,
      command: `git ${finalArgs.join(" ")}`,
      exitCode: err.code ?? 1,
      stdout: truncateText(err.stdout || "", 12000),
      stderr: truncateText(err.stderr || err.message, 4000)
    };
  }
}

export function localMemorySafe({ action = "read", content, section, file_path } = {}) {
  const target = file_path ? resolveSafePath(file_path, { mustExist: false }) : MEMORY_PATH;
  fs.mkdirSync(path.dirname(target), { recursive: true });

  if (action === "read") {
    if (!fs.existsSync(target)) {
      return { path: target, exists: false, content: "" };
    }
    const raw = fs.readFileSync(target, "utf8");
    const maxChars = 24000;
    let output = raw;
    if (raw.length > maxChars) {
      const keepTail = Math.max(0, maxChars - 120);
      const omitted = raw.length - keepTail;
      output = `... [omitted ${omitted} older chars; total=${raw.length}; showing newest tail]\n${raw.slice(-keepTail)}`;
    }
    return {
      path: target,
      exists: true,
      content: output
    };
  }

  const text = String(content ?? "");
  if (action === "replace") {
    fs.writeFileSync(target, text, "utf8");
    audit("local_memory", { action, path: target, bytes: text.length });
    return { ok: true, action, path: target, bytes: text.length };
  }

  if (action === "append") {
    if (!text.trim()) throw new Error("content must be non-empty for append");
    const stamp = new Date().toISOString();
    const block = section
      ? `\n## ${section} (${stamp})\n${text.trimEnd()}\n`
      : `\n- [${stamp}] ${text.trimEnd()}\n`;
    fs.appendFileSync(target, block, "utf8");
    audit("local_memory", { action, path: target, section: section || null });
    return { ok: true, action, path: target, appendedChars: block.length };
  }

  throw new Error(`Unsupported local_memory action: ${action}`);
}
