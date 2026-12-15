import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { getSafeNpxEnv, redactNpxOutput } from "@/lib/npx";
import type {
  OmpWebInstallPlan,
  OmpWebPackageInfo,
  OmpWebReleaseInfo,
  OmpWebUpdateResponse,
} from "@/lib/api-types";

export const OMP_PORTAL_REPOSITORY = "chutorootoro/omp-portal";
export const OMP_PORTAL_PACKAGE = "@chutorootoro/omp-portal";
export const OMP_PORTAL_GITHUB_RELEASE_API_URL = `https://api.github.com/repos/${OMP_PORTAL_REPOSITORY}/releases/latest`;

/** New releases must become visible without a server restart. */
const RELEASE_CACHE_SECONDS = 60;
const REQUEST_TIMEOUT_MS = 12_000;
const GIT_TIMEOUT_MS = 120_000;
const BUILD_TIMEOUT_MS = 1_800_000;
const TYPECHECK_TIMEOUT_MS = 300_000;
const MAX_CHANGELOG_LENGTH = 40_000;
/** Small hosts build reliably with one static worker and a bounded heap. */
const DEFAULT_BUILD_WORKERS = 1;
const DEFAULT_BUILD_HEAP_MB = 768;
/**
 * A cold `tsc` after `bun install` peaks around 730 MB RSS and exceeds
 * `check.mjs`'s 512 MB default; 1024 MB leaves headroom without touching build.
 */
const DEFAULT_TYPECHECK_HEAP_MB = 1024;
/** Covers a cold typecheck (~730 MB RSS) plus headroom; below this, refuse. */
const DEFAULT_MIN_FREE_MB = 1024;
const DEFAULT_BUILD_MEMORY_MB = 1400;
const DEFAULT_BUILD_SWAP_MB = 2048;
/**
 * Updates are compiled into a sibling distDir and swapped in only after the
 * build succeeds, so a 5-minute build never pulls the live `.next` apart
 * underneath the running server.
 */
const STAGING_DIST_DIR = ".next-update";
const PREVIOUS_DIST_DIR = ".next-previous";
const execFileAsync = promisify(execFile);

type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;
type UpdateManager = OmpWebInstallPlan["manager"];

interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[] | null;
}

interface GitHubReleasePayload {
  tag_name?: unknown;
  name?: unknown;
  body?: unknown;
  html_url?: unknown;
  published_at?: unknown;
}

interface UpdateStatusOptions {
  currentAppVersion?: string;
  fetcher?: Fetcher;
  env?: NodeJS.ProcessEnv;
  runtime?: "bun" | "node";
  repoDir?: string;
}

interface InstallOptions {
  manager: UpdateManager;
  repoDir?: string;
  env?: NodeJS.ProcessEnv;
}

interface OmpUpdateInstallState {
  startedAt: string;
  promise?: Promise<OmpWebUpdateInstallResult>;
}

declare global {
  var __ompUpdateInstall: OmpUpdateInstallState | undefined;
}

/** A second POST must not start another build on top of a running install. */
export class OmpUpdateInProgressError extends Error {
  readonly code = "omp-update-in-progress";

  constructor() {
    super("An omp-portal update is already running");
    this.name = "OmpUpdateInProgressError";
  }
}

export function isOmpWebUpdateInstalling(): boolean {
  return globalThis.__ompUpdateInstall !== undefined;
}

export function getOmpWebUpdateInstallStartedAt(): string | null {
  return globalThis.__ompUpdateInstall?.startedAt ?? null;
}

export interface UpdateMemorySnapshot {
  availableBytes: number;
  swapFreeBytes: number;
}

export function parseUpdateMemory(text: string): UpdateMemorySnapshot | null {
  const available = /^MemAvailable:\s+(\d+)\s+kB/m.exec(text);
  if (!available) return null;
  const swap = /^SwapFree:\s+(\d+)\s+kB/m.exec(text);
  return {
    availableBytes: Number(available[1]) * 1024,
    swapFreeBytes: swap ? Number(swap[1]) * 1024 : 0,
  };
}

function readUpdateMemorySnapshot(): UpdateMemorySnapshot | null {
  if (process.platform !== "linux") return null;
  try {
    return parseUpdateMemory(readFileSync("/proc/meminfo", "utf8"));
  } catch {
    return null;
  }
}

export function requiredBuildMemoryMb(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.OMP_UPDATE_MIN_FREE_MB;
  if (raw !== undefined) {
    const value = Number(raw);
    if (Number.isFinite(value) && value >= 0) return value;
  }
  return DEFAULT_MIN_FREE_MB;
}

/** Refuse a build that would contend with the serving panel for the last bytes. */
export class OmpUpdateInsufficientMemoryError extends Error {
  readonly code = "omp-update-low-memory";

  constructor(
    readonly availableMb: number,
    readonly requiredMb: number,
  ) {
    super(
      `Not enough free memory to build the update: ${availableMb} MB available, ${requiredMb} MB required. ` +
      "Restart omp-portal or free memory, then retry. Set OMP_UPDATE_MIN_FREE_MB=0 to override.",
    );
    this.name = "OmpUpdateInsufficientMemoryError";
  }
}

export function assertUpdateMemoryAvailable(
  snapshot: UpdateMemorySnapshot | null,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const requiredMb = requiredBuildMemoryMb(env);
  if (requiredMb <= 0 || !snapshot) return;
  const availableMb = Math.floor(snapshot.availableBytes / (1024 * 1024));
  if (availableMb < requiredMb) throw new OmpUpdateInsufficientMemoryError(availableMb, requiredMb);
}

export interface OmpWebUpdateInstallResult {
  output: string;
  /** True when a detached restart was scheduled after the install. */
  restartScheduled: boolean;
}

class UpdateSourceError extends Error {
  constructor(readonly status: number) {
    super(`Update source returned HTTP ${status}`);
  }
}

function parseVersion(value: unknown): ParsedVersion | null {
  const normalized = String(value ?? "").trim().replace(/^[^0-9]*/, "");
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(normalized);
  if (!match) return null;

  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split(".") : null,
  };
}

function canonicalVersion(value: unknown): string | null {
  const parsed = parseVersion(value);
  if (!parsed) return null;
  const core = `${parsed.major}.${parsed.minor}.${parsed.patch}`;
  return parsed.prerelease ? `${core}-${parsed.prerelease.join(".")}` : core;
}

/** Compare SemVer-like values without throwing on malformed upstream data. */
export function compareVersions(left: unknown, right: unknown): number {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) return 0;

  for (const key of ["major", "minor", "patch"] as const) {
    if (a[key] !== b[key]) return a[key] > b[key] ? 1 : -1;
  }

  if (!a.prerelease && !b.prerelease) return 0;
  if (!a.prerelease) return 1;
  if (!b.prerelease) return -1;

  const length = Math.max(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < length; index += 1) {
    const leftPart = a.prerelease[index];
    const rightPart = b.prerelease[index];
    if (leftPart === undefined) return -1;
    if (rightPart === undefined) return 1;
    if (leftPart === rightPart) continue;

    const leftNumeric = /^\d+$/.test(leftPart);
    const rightNumeric = /^\d+$/.test(rightPart);
    if (leftNumeric && rightNumeric) {
      const leftNumber = Number(leftPart);
      const rightNumber = Number(rightPart);
      if (leftNumber !== rightNumber) return leftNumber > rightNumber ? 1 : -1;
      continue;
    }
    if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
    return leftPart > rightPart ? 1 : -1;
  }
  return 0;
}

function isNewerVersion(latest: string | null, current: string | null): boolean {
  return Boolean(latest && current && compareVersions(latest, current) > 0);
}

function releaseFromPayload(payload: GitHubReleasePayload): OmpWebReleaseInfo {
  const version = canonicalVersion(payload.tag_name);
  if (!version) throw new Error("The omp-portal release did not contain a valid version tag");

  const tagName = typeof payload.tag_name === "string" && payload.tag_name.trim()
    ? payload.tag_name.trim()
    : `v${version}`;
  const htmlUrl = typeof payload.html_url === "string" && payload.html_url.startsWith(`https://github.com/${OMP_PORTAL_REPOSITORY}/`)
    ? payload.html_url
    : `https://github.com/${OMP_PORTAL_REPOSITORY}/releases/tag/${encodeURIComponent(tagName)}`;
  const body = typeof payload.body === "string" ? payload.body.slice(0, MAX_CHANGELOG_LENGTH) : "";

  return {
    version,
    tagName,
    name: typeof payload.name === "string" && payload.name.trim() ? payload.name.trim() : tagName,
    body,
    htmlUrl,
    publishedAt: typeof payload.published_at === "string" ? payload.published_at : null,
  };
}

function releaseFromPackage(version: string): OmpWebReleaseInfo {
  const tagName = `v${version}`;
  return {
    version,
    tagName,
    name: tagName,
    body: "",
    htmlUrl: `https://github.com/${OMP_PORTAL_REPOSITORY}/releases/tag/${encodeURIComponent(tagName)}`,
    publishedAt: null,
  };
}

async function fetchJson(url: string, fetcher: Fetcher): Promise<unknown> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetcher(url, {
      headers: {
        Accept: "application/json",
        "User-Agent": "omp-portal-update-check",
      },
      signal: controller.signal,
      // Next.js caches this server-side request so every browser tab does not
      // consume a GitHub API request. The injected fetcher in tests ignores it.
      next: { revalidate: RELEASE_CACHE_SECONDS },
    } as RequestInit & { next: { revalidate: number } });
    if (!response.ok) throw new UpdateSourceError(response.status);
    return await response.json() as unknown;
  } finally {
    clearTimeout(timeout);
  }
}

function shellQuote(value: string): string {
  return /^[A-Za-z0-9_./:-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

function selectManager(env: NodeJS.ProcessEnv, runtime: "bun" | "node", repoDir: string): UpdateManager {
  const explicit = env.OMP_PORTAL_UPDATE_MODE ?? env.OMP_WEB_UPDATE_MANAGER;
  if (explicit === "git" || explicit === "npm" || explicit === "bun") return explicit;
  // A source checkout updates in place: no registry or global install involved.
  if (existsSync(join(repoDir, ".git"))) return "git";
  if (env.npm_config_user_agent?.toLowerCase().includes("npm")) return "npm";
  return runtime === "node" ? "npm" : "bun";
}

export function commandForManager(
  manager: UpdateManager,
  repoDir: string,
): { executable: string; args: string[]; command: string } {
  if (manager === "git") {
    const dir = shellQuote(repoDir);
    return {
      executable: "git",
      args: ["-C", repoDir, "merge", "--ff-only", "origin/main"],
      command: `git -C ${dir} fetch origin main && git -C ${dir} merge --ff-only origin/main && bun install --frozen-lockfile && bun run build`,
    };
  }
  if (manager === "npm") {
    const executable = process.platform === "win32" ? "npm.cmd" : "npm";
    const args = ["install", "--global", `${OMP_PORTAL_PACKAGE}@latest`, "--no-audit", "--no-fund"];
    return { executable, args, command: `npm install --global ${OMP_PORTAL_PACKAGE}@latest` };
  }
  const executable = process.platform === "win32" ? "bun.exe" : "bun";
  const args = ["add", "--global", `${OMP_PORTAL_PACKAGE}@latest`];
  return { executable, args, command: `bun add --global ${OMP_PORTAL_PACKAGE}@latest` };
}

export function buildInstallPlan({
  currentAppVersion,
  latestVersion,
  env = process.env,
  runtime = "bun",
  repoDir = env.OMP_PORTAL_REPO_DIR ?? process.cwd(),
}: {
  currentAppVersion: string | null;
  latestVersion: string | null;
  env?: NodeJS.ProcessEnv;
  runtime?: "bun" | "node";
  repoDir?: string;
}): OmpWebInstallPlan {
  const manager = selectManager(env, runtime, repoDir);
  const command = commandForManager(manager, repoDir);
  const alternate = commandForManager(manager === "git" ? "bun" : manager === "bun" ? "npm" : "bun", repoDir);
  const updateAvailable = Boolean(
    latestVersion
    && isNewerVersion(latestVersion, currentAppVersion),
  );

  let reason: OmpWebInstallPlan["reason"];
  if (env.OMP_WEB_DISABLE_SELF_UPDATE === "1") reason = "disabled";
  else if (!latestVersion) reason = "update-source-unavailable";
  else if (!currentAppVersion) reason = "current-version-unknown";
  else if (manager === "git" && !existsSync(join(repoDir, ".git"))) reason = "repository-unavailable";

  const canInstall = updateAvailable
    && env.OMP_WEB_DISABLE_SELF_UPDATE !== "1"
    && reason === undefined;

  return {
    canInstall,
    manager,
    command: command.command,
    alternateCommand: alternate.command,
    packageVersion: latestVersion ?? undefined,
    reason,
    restartRequired: true,
  };
}

export async function getOmpWebUpdateStatus(options: UpdateStatusOptions = {}): Promise<OmpWebUpdateResponse> {
  const fetcher = options.fetcher ?? fetch;
  const env = options.env ?? process.env;
  const repoDir = options.repoDir ?? env.OMP_PORTAL_REPO_DIR ?? process.cwd();
  const currentAppVersion = canonicalVersion(options.currentAppVersion ?? process.env.NEXT_PUBLIC_APP_VERSION) ?? "unknown";

  let latestRelease: OmpWebReleaseInfo;
  let latestVersion: string | null = null;
  try {
    const releasePayload = await fetchJson(OMP_PORTAL_GITHUB_RELEASE_API_URL, fetcher) as GitHubReleasePayload;
    latestRelease = releaseFromPayload(releasePayload);
    latestVersion = latestRelease.version;
  } catch (error) {
    // A repository without releases answers 404; that simply means there is
    // nothing newer to install yet. Real outages should stay visible.
    if (!(error instanceof UpdateSourceError && error.status === 404) || currentAppVersion === "unknown") {
      throw error;
    }
    latestRelease = releaseFromPackage(currentAppVersion);
  }

  const install = buildInstallPlan({
    currentAppVersion,
    latestVersion,
    env,
    runtime: options.runtime,
    repoDir,
  });
  const updateAvailable = isNewerVersion(latestVersion, currentAppVersion);
  const availability: OmpWebUpdateResponse["availability"] = !updateAvailable
    ? "up-to-date"
    : install.canInstall
      ? "installable"
      : "manual";

  return {
    currentAppVersion,
    latestRelease,
    latestPackage: latestVersion ? { version: latestVersion } as OmpWebPackageInfo : null,
    updateAvailable,
    availability,
    install,
    installing: isOmpWebUpdateInstalling(),
    installStartedAt: getOmpWebUpdateInstallStartedAt() ?? undefined,
    checkedAt: new Date().toISOString(),
  };
}

async function runUpdateCommand(
  executable: string,
  args: string[],
  timeout: number,
  cwd?: string,
  extraEnv: Record<string, string | undefined> = {},
): Promise<string> {
  const result = await execFileAsync(executable, args, {
    timeout,
    cwd,
    maxBuffer: 4_000_000,
    env: getSafeNpxEnv({
      CI: "1",
      NPM_CONFIG_UPDATE_NOTIFIER: "false",
      npm_config_yes: "true",
      ...extraEnv,
    }),
  });
  return `${result.stdout ?? ""}${result.stderr ?? ""}`;
}

function envInt(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

/** Builds in one worker with a bounded JS heap; both are operator-tunable. */
export function stagedBuildEnvironment(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const workers = envInt(env, "OMP_BUILD_WORKERS", DEFAULT_BUILD_WORKERS, 1, 8);
  const heapMb = envInt(env, "OMP_BUILD_HEAP_MB", DEFAULT_BUILD_HEAP_MB, 256, 4096);
  return {
    OMP_WEB_DIST_DIR: STAGING_DIST_DIR,
    OMP_SKIP_BUILD_TYPECHECK: "1",
    OMP_BUILD_WORKERS: String(workers),
    NODE_OPTIONS: env.NODE_OPTIONS ?? `--max-old-space-size=${heapMb}`,
    BUN_JSC_forceRAMSize: env.BUN_JSC_forceRAMSize ?? String(heapMb * 1024 * 1024),
  };
}

/** Keep the update's typecheck heap explicit rather than implicit in `check.mjs`. */
export function updateTypecheckEnvironment(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const heapMb = envInt(env, "OMP_UPDATE_TYPECHECK_HEAP_MB", DEFAULT_TYPECHECK_HEAP_MB, 512, 4096);
  return { OMP_CHECK_HEAP_MB: String(heapMb) };
}

/**
 * Root services use a system scope; user services use `systemd-run --user`
 * when their user manager bus is reachable, and otherwise build uncapped.
 */
function systemdScopePrefix(env: NodeJS.ProcessEnv): string[] | null {
  if (process.platform !== "linux" || !env.INVOCATION_ID) return null;
  if (process.getuid?.() === 0) return existsSync("/run/systemd/system") ? [] : null;
  const runtimeDir = env.XDG_RUNTIME_DIR;
  return runtimeDir && existsSync(join(runtimeDir, "bus")) ? ["--user"] : null;
}

async function runStagedBuild(dir: string, env: NodeJS.ProcessEnv): Promise<string> {
  const buildEnv = stagedBuildEnvironment(env);
  const scopePrefix = systemdScopePrefix(env);
  if (scopePrefix) {
    // A memory-capped transient scope makes the kernel kill the build, never
    // the panel, when even one worker does not fit beside the running server.
    const memoryMb = envInt(env, "OMP_UPDATE_BUILD_MEMORY_MB", DEFAULT_BUILD_MEMORY_MB, 512, 8192);
    const swapMb = envInt(env, "OMP_UPDATE_BUILD_SWAP_MB", DEFAULT_BUILD_SWAP_MB, 0, 16384);
    return runUpdateCommand("systemd-run", [
      ...scopePrefix,
      "--scope", "--collect", "--quiet",
      "-p", `MemoryMax=${memoryMb}M`,
      "-p", `MemorySwapMax=${swapMb}M`,
      "bun", "run", "build",
    ], BUILD_TIMEOUT_MS, dir, buildEnv);
  }
  return runUpdateCommand("bun", ["run", "build"], BUILD_TIMEOUT_MS, dir, buildEnv);
}

interface BuildFileSnapshot {
  path: string;
  contents: string | null;
}

function readTextFile(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/**
 * `next build` rewrites tsconfig.json and next-env.d.ts for whatever distDir
 * it is given. Snapshot both so a staged update leaves the checkout clean and
 * typechecking keeps pointing at the final `.next` directory.
 */
function snapshotBuildConfig(dir: string): BuildFileSnapshot[] {
  return ["tsconfig.json", "next-env.d.ts"].map((name) => ({
    path: join(dir, name),
    contents: readTextFile(join(dir, name)),
  }));
}

function restoreBuildConfig(snapshot: BuildFileSnapshot[]): void {
  for (const file of snapshot) {
    const current = readTextFile(file.path);
    if (file.contents === null) {
      if (current !== null) rmSync(file.path, { force: true });
    } else if (current !== file.contents) {
      writeFileSync(file.path, file.contents);
    }
  }
}

function swapStagedDistDir(dir: string): void {
  const staging = join(dir, STAGING_DIST_DIR);
  if (!existsSync(join(staging, "BUILD_ID"))) {
    throw new Error(`The update build produced no output in ${staging}`);
  }
  const live = join(dir, ".next");
  const previous = join(dir, PREVIOUS_DIST_DIR);
  rmSync(previous, { recursive: true, force: true });
  const hadLive = existsSync(live);
  if (hadLive) renameSync(live, previous);
  try {
    renameSync(staging, live);
  } catch (error) {
    if (hadLive) renameSync(previous, live);
    throw error;
  }
  rmSync(previous, { recursive: true, force: true });
}

/**
 * Root services live in the system manager; non-root services are normally
 * `--user` units. A non-root *system* unit (User=...) must set
 * `OMP_PORTAL_RESTART_COMMAND`, since its uid cannot manage the system unit.
 */
export function resolveRestartCommand(env: NodeJS.ProcessEnv, uid = process.getuid?.()): string {
  if (env.OMP_PORTAL_RESTART_COMMAND) return env.OMP_PORTAL_RESTART_COMMAND;
  if (!env.INVOCATION_ID) return "";
  return uid === 0 ? "systemctl restart omp-web" : "systemctl --user restart omp-web";
}

function scheduleRestart(env: NodeJS.ProcessEnv): boolean {
  const command = resolveRestartCommand(env);
  if (!command || env.OMP_PORTAL_DISABLE_RESTART === "1") return false;
  const child = spawn("sh", ["-c", `sleep 2; ${command}`], {
    detached: true,
    stdio: "ignore",
    env,
  });
  child.unref();
  return true;
}

async function performOmpWebUpdateInstall({ manager, repoDir, env = process.env }: InstallOptions): Promise<OmpWebUpdateInstallResult> {
  if (manager === "git") {
    const dir = repoDir ?? env.OMP_PORTAL_REPO_DIR ?? process.cwd();
    if (!existsSync(join(dir, ".git"))) throw new Error(`${dir} is not a git checkout`);

    // Check before touching the checkout: an OOM during the build can kill the
    // serving panel on a small host, so refuse early with an actionable error.
    assertUpdateMemoryAvailable(readUpdateMemorySnapshot(), env);

    const output: string[] = [];
    output.push(await runUpdateCommand("git", ["-C", dir, "fetch", "--prune", "origin", "main"], GIT_TIMEOUT_MS));
    output.push(await runUpdateCommand("git", ["-C", dir, "merge", "--ff-only", "origin/main"], GIT_TIMEOUT_MS));
    output.push(await runUpdateCommand("bun", ["install", "--frozen-lockfile"], BUILD_TIMEOUT_MS, dir));

    const staging = join(dir, STAGING_DIST_DIR);
    mkdirSync(staging, { recursive: true });
    const liveCache = join(dir, ".next", "cache");
    const stagingCache = join(staging, "cache");
    if (!existsSync(stagingCache) && existsSync(liveCache)) {
      // A cold production build of this repo takes ~8 minutes because the
      // webpack cache lives inside the distDir. Move the previous cache into
      // the staging tree so the update stays incremental; a failed build keeps
      // it there for the retry.
      renameSync(liveCache, stagingCache);
    }

    const buildConfig = snapshotBuildConfig(dir);
    try {
      // Next's in-build TypeScript pass peaks above the whole process budget
      // on a 2 GB host. Run the same check as its own process first, then tell
      // the build to skip the duplicate. Give it an explicit heap budget: a
      // cold `tsc` after `bun install` exceeds the checker's 512 MB lint cap.
      output.push(await runUpdateCommand(
        "bun", ["run", "typecheck"], TYPECHECK_TIMEOUT_MS, dir,
        updateTypecheckEnvironment(env),
      ));
      output.push(await runStagedBuild(dir, env));
    } finally {
      restoreBuildConfig(buildConfig);
    }

    swapStagedDistDir(dir);
    const restartScheduled = scheduleRestart(env);
    return { output: redactNpxOutput(output.join("\n")).trim().slice(-2000), restartScheduled };
  }

  const command = commandForManager(manager, repoDir ?? env.OMP_PORTAL_REPO_DIR ?? process.cwd());
  const result = await execFileAsync(command.executable, command.args, {
    timeout: BUILD_TIMEOUT_MS,
    maxBuffer: 4_000_000,
    env: getSafeNpxEnv({
      CI: "1",
      NPM_CONFIG_UPDATE_NOTIFIER: "false",
      npm_config_yes: "true",
    }),
  });
  return {
    output: redactNpxOutput(`${result.stdout ?? ""}${result.stderr ?? ""}`).slice(-2000),
    restartScheduled: false,
  };
}

export function installOmpWebUpdate(options: InstallOptions): Promise<OmpWebUpdateInstallResult> {
  if (globalThis.__ompUpdateInstall) return Promise.reject(new OmpUpdateInProgressError());

  const state: OmpUpdateInstallState = { startedAt: new Date().toISOString() };
  globalThis.__ompUpdateInstall = state;
  const promise = performOmpWebUpdateInstall(options).finally(() => {
    if (globalThis.__ompUpdateInstall === state) globalThis.__ompUpdateInstall = undefined;
  });
  state.promise = promise;
  return promise;
}
