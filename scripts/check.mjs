#!/usr/bin/env bun
/**
 * scripts/check.mjs — run a development check without taking the panel down.
 *
 * `bun run typecheck` / `bun run lint` are the heaviest things a developer
 * starts next to the serving panel, which keeps its agent sessions in-process
 * and already peaks around 1.5 GB. On a 2 GB host two concurrent checks (or
 * one unbounded one) are enough for the kernel to pick the panel as the OOM
 * victim and kill every live session with it.
 *
 * This wrapper:
 *   - allows one heavy check at a time per checkout,
 *   - caps the checker's JS heap, so it turns into GC pressure instead of swap,
 *   - on a systemd host (system scope as root, `--user` scope for user
 *     services), re-executes inside a transient scope capped by
 *     MemoryMax/MemorySwapMax, so the kernel kills the check, never the panel,
 *   - refuses to start on Linux when MemAvailable is too low.
 *
 * Tunables (all optional):
 *   OMP_CHECK_HEAP_MB        V8 old-space cap (typecheck: 1024, lint: 512; 0 = off)
 *   OMP_CHECK_MIN_FREE_MB    MemAvailable required before starting (512; 0 = off)
 *   OMP_CHECK_MEMORY_MB      systemd scope MemoryMax (1024)
 *   OMP_CHECK_SWAP_MB        systemd scope MemorySwapMax (1024)
 *   OMP_CHECK_IN_SCOPE=1     internal marker set for the scoped re-execution
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import lockfile from "proper-lockfile";

const REPO_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const SCRIPT_PATH = fileURLToPath(import.meta.url);

const CHECKS = {
  // A cold `tsc` (no tsconfig.tsbuildinfo, e.g. right after `bun install`)
  // peaks around 730 MB RSS and OOMs under 512 MB; lint stays at 512 MB.
  typecheck: { binary: "tsc", args: ["--noEmit"], defaultHeapMb: 1024 },
  lint: { binary: "eslint", args: ["."], defaultHeapMb: 512 },
};

/** Below this MemAvailable a checker is refused instead of risking a global OOM. */
const DEFAULT_MIN_FREE_MB = 512;
/** The scope must fit one bounded checker next to the panel. */
const DEFAULT_SCOPE_MEMORY_MB = 1024;
const DEFAULT_SCOPE_SWAP_MB = 1024;
/** A crashed checker must not block the next one forever. */
const LOCK_STALE_MS = 20 * 60 * 1000;

function fail(message) {
  console.error(`[check] ${message}`);
  process.exit(1);
}

function envInt(env, name, fallback, min, max) {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function readMemAvailableMb() {
  if (process.platform !== "linux") return null;
  try {
    const text = readFileSync("/proc/meminfo", "utf8");
    const match = /^MemAvailable:\s+(\d+)\s+kB/m.exec(text);
    return match ? Math.floor(Number(match[1]) / 1024) : null;
  } catch {
    return null;
  }
}

/** Same gate the updater applies to builds: free memory or a clear refusal. */
function assertMemoryAvailable(env) {
  const requiredMb = envInt(env, "OMP_CHECK_MIN_FREE_MB", DEFAULT_MIN_FREE_MB, 0, 1_000_000);
  if (requiredMb <= 0) return;
  const availableMb = readMemAvailableMb();
  if (availableMb === null) return;
  if (availableMb < requiredMb) {
    fail(
      `not enough free memory: ${availableMb} MB available, ${requiredMb} MB required. ` +
      "Free memory or set OMP_CHECK_MIN_FREE_MB=0 to override.",
    );
  }
}

/**
 * Root services use a system scope; user services use `systemd-run --user`
 * when their user manager bus is reachable. Without a bus, run uncapped
 * rather than failing a check that previously worked without a scope.
 */
function systemdScopePrefix(env) {
  if (process.platform !== "linux" || !env.INVOCATION_ID) return null;
  if (process.getuid?.() === 0) {
    return existsSync("/run/systemd/system") ? [] : null;
  }
  const runtimeDir = env.XDG_RUNTIME_DIR;
  return runtimeDir && existsSync(join(runtimeDir, "bus")) ? ["--user"] : null;
}

function canUseScope(env) {
  return env.OMP_CHECK_IN_SCOPE !== "1" && systemdScopePrefix(env) !== null;
}

function checkerPath(binary) {
  const suffix = process.platform === "win32" ? ".cmd" : "";
  const local = join(REPO_ROOT, "node_modules", ".bin", `${binary}${suffix}`);
  return existsSync(local) ? local : binary;
}

/**
 * One heavy check at a time per checkout. A second invocation fails fast with
 * the reason instead of silently compiling next to the first one.
 */
function acquireCheckLock() {
  const key = createHash("sha1").update(REPO_ROOT).digest("hex").slice(0, 12);
  const lockTarget = join(tmpdir(), `omp-portal-${key}-check`);
  writeFileSync(lockTarget, "", { flag: "a" });
  try {
    return lockfile.lockSync(lockTarget, {
      stale: LOCK_STALE_MS,
      retries: 0,
      realpath: false,
    });
  } catch (error) {
    if (error?.code === "ELOCKED") {
      fail("another check is already running in this checkout; wait for it to finish and retry.");
    }
    throw error;
  }
}

function runScoped(check, env) {
  const memoryMb = envInt(env, "OMP_CHECK_MEMORY_MB", DEFAULT_SCOPE_MEMORY_MB, 256, 8192);
  const swapMb = envInt(env, "OMP_CHECK_SWAP_MB", DEFAULT_SCOPE_SWAP_MB, 0, 16384);
  const scopePrefix = systemdScopePrefix(env) ?? [];
  const result = spawnSync(
    "systemd-run",
    [
      ...scopePrefix,
      "--scope", "--collect", "--quiet",
      "-p", `MemoryMax=${memoryMb}M`,
      "-p", `MemorySwapMax=${swapMb}M`,
      process.execPath, SCRIPT_PATH, check,
    ],
    {
      stdio: "inherit",
      env: { ...env, OMP_CHECK_IN_SCOPE: "1" },
      cwd: REPO_ROOT,
    },
  );
  if (result.error) fail(`could not start a systemd scope: ${result.error.message}`);
  if (result.signal) fail(`the check scope was killed by ${result.signal} (likely the memory cap).`);
  process.exit(result.status ?? 1);
}

function runCheck(check, env) {
  const spec = CHECKS[check];
  const heapMb = envInt(env, "OMP_CHECK_HEAP_MB", spec.defaultHeapMb, 0, 4096);
  const nodeOptions = heapMb > 0
    ? `${env.NODE_OPTIONS ? `${env.NODE_OPTIONS} ` : ""}--max-old-space-size=${heapMb}`
    : env.NODE_OPTIONS;
  const result = spawnSync(checkerPath(spec.binary), spec.args, {
    stdio: "inherit",
    cwd: REPO_ROOT,
    // npm-style `.cmd` shims on Windows are not executable without a shell.
    shell: process.platform === "win32",
    env: { ...env, ...(nodeOptions ? { NODE_OPTIONS: nodeOptions } : {}) },
  });
  if (result.error) fail(`${spec.binary} could not be started: ${result.error.message}`);
  if (result.signal) fail(`${check} was killed by ${result.signal} (likely the memory cap).`);
  if (result.status !== 0) {
    console.error(`[check] ${check} failed (exit ${result.status}).`);
    process.exit(result.status ?? 1);
  }
}

const check = process.argv[2];
if (!check || !(check in CHECKS)) {
  fail(`usage: bun scripts/check.mjs <${Object.keys(CHECKS).join("|")}>`);
}

assertMemoryAvailable(process.env);
if (!process.env.OMP_CHECK_IN_SCOPE) acquireCheckLock();
if (canUseScope(process.env)) runScoped(check, process.env);
runCheck(check, process.env);
