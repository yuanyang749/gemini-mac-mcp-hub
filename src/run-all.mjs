#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { config, ROOT_DIR, TUNNEL_CONFIG_PATH, PUBLIC_URL_FILE, SAFE_PATH } from "./config.mjs";

const CLOUDFLARED_BIN = "/opt/homebrew/bin/cloudflared";
const CAFFEINATE_BIN = "/usr/bin/caffeinate";
const RESTART_DELAY_MS = 3000;
const SHUTDOWN_FORCE_KILL_MS = 5000;

function log(msg) {
  process.stdout.write(`[${new Date().toISOString()}] [run-all] ${msg}\n`);
}

function logErr(msg) {
  process.stderr.write(`[${new Date().toISOString()}] [run-all] ${msg}\n`);
}

function writePublicUrlFile() {
  const domain = String(config.publicDomain || "").trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  if (!domain) return;
  const secretPath = String(config.secretPath || "").startsWith("/")
    ? String(config.secretPath)
    : `/${String(config.secretPath || "")}`;
  const publicUrl = `https://${domain}${secretPath}\n`;
  fs.writeFileSync(PUBLIC_URL_FILE, publicUrl, { encoding: "utf8", mode: 0o600 });
  try {
    fs.chmodSync(PUBLIC_URL_FILE, 0o600);
  } catch {}
}

writePublicUrlFile();

const childEnv = {
  ...process.env,
  PATH: SAFE_PATH
};

const nodeExe =
  config.nodePath && fs.existsSync(config.nodePath) ? config.nodePath : process.execPath;

const supervised = [
  {
    name: "mcp-server",
    cmd: nodeExe,
    args: [path.join(ROOT_DIR, "src", "server.mjs")],
    child: null,
    restartTimer: null
  }
];

if (fs.existsSync(TUNNEL_CONFIG_PATH)) {
  if (fs.existsSync(CLOUDFLARED_BIN)) {
    supervised.push({
      name: "cloudflared",
      cmd: CLOUDFLARED_BIN,
      args: ["tunnel", "--config", TUNNEL_CONFIG_PATH, "run"],
      child: null,
      restartTimer: null
    });
  } else {
    logErr(`cloudflared binary not found at ${CLOUDFLARED_BIN}; skipping tunnel supervision`);
  }
} else {
  log(`Tunnel config not found at ${TUNNEL_CONFIG_PATH}; running local server only`);
}

let caffeinateProc = null;
if (config.preventSystemSleep !== false && fs.existsSync(CAFFEINATE_BIN)) {
  caffeinateProc = spawn(CAFFEINATE_BIN, ["-is", "-w", String(process.pid)], {
    cwd: ROOT_DIR,
    env: childEnv,
    stdio: "ignore"
  });
  caffeinateProc.on("error", (err) => {
    logErr(`caffeinate failed: ${err.message}`);
    caffeinateProc = null;
  });
  caffeinateProc.on("exit", (code, signal) => {
    if (!shuttingDown) {
      logErr(`caffeinate exited unexpectedly (code=${code}, signal=${signal})`);
    }
    caffeinateProc = null;
  });
  log(`Keep-awake active via caffeinate -is -w ${process.pid} (pid=${caffeinateProc.pid})`);
}

let shuttingDown = false;
let forceKillTimer = null;

function maybeFinishShutdown() {
  if (!shuttingDown) return;
  const anyAlive = supervised.some((entry) => entry.child !== null);
  if (!anyAlive) {
    if (forceKillTimer) {
      clearTimeout(forceKillTimer);
      forceKillTimer = null;
    }
    log("All supervised children stopped. Exiting.");
    process.exit(0);
  }
}

function scheduleRestart(entry, reason) {
  if (shuttingDown || entry.restartTimer) return;
  logErr(`${entry.name} ${reason}; restarting in ${RESTART_DELAY_MS / 1000}s...`);
  entry.restartTimer = setTimeout(() => {
    entry.restartTimer = null;
    if (!shuttingDown) {
      startSupervised(entry);
    }
  }, RESTART_DELAY_MS);
}

function startSupervised(entry) {
  if (shuttingDown) return;
  log(`Starting ${entry.name}: ${entry.cmd} ${entry.args.join(" ")}`);
  const child = spawn(entry.cmd, entry.args, {
    cwd: ROOT_DIR,
    env: childEnv,
    stdio: "inherit"
  });
  entry.child = child;

  child.on("error", (err) => {
    if (entry.child === child) {
      entry.child = null;
    }
    if (shuttingDown) {
      maybeFinishShutdown();
    } else {
      scheduleRestart(entry, `spawn error (${err.message})`);
    }
  });

  child.on("exit", (code, signal) => {
    if (entry.child === child) {
      entry.child = null;
    }
    if (shuttingDown) {
      log(`${entry.name} stopped during shutdown (code=${code}, signal=${signal})`);
      maybeFinishShutdown();
    } else {
      scheduleRestart(entry, `exited unexpectedly (code=${code}, signal=${signal})`);
    }
  });
}

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`Received ${signal}; stopping supervised processes...`);

  for (const entry of supervised) {
    if (entry.restartTimer) {
      clearTimeout(entry.restartTimer);
      entry.restartTimer = null;
    }
    if (entry.child && !entry.child.killed) {
      try {
        entry.child.kill("SIGTERM");
      } catch {}
    }
  }

  if (caffeinateProc && !caffeinateProc.killed) {
    try {
      caffeinateProc.kill("SIGTERM");
    } catch {}
  }

  forceKillTimer = setTimeout(() => {
    for (const entry of supervised) {
      if (entry.child) {
        logErr(`Force killing ${entry.name} (pid=${entry.child.pid})`);
        try {
          entry.child.kill("SIGKILL");
        } catch {}
      }
    }
    if (caffeinateProc) {
      try {
        caffeinateProc.kill("SIGKILL");
      } catch {}
    }
    process.exit(0);
  }, SHUTDOWN_FORCE_KILL_MS);
  forceKillTimer.unref();

  maybeFinishShutdown();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

for (const entry of supervised) {
  startSupervised(entry);
}
