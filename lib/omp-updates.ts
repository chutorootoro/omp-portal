import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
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
const BUILD_TIMEOUT_MS = 600_000;
const MAX_CHANGELOG_LENGTH = 40_000;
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

export interface OmpWebUpdateInstallResult {
  output: string;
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
    checkedAt: new Date().toISOString(),
  };
}

async function runUpdateCommand(
  executable: string,
  args: string[],
  timeout: number,
  cwd?: string,
): Promise<string> {
  const result = await execFileAsync(executable, args, {
    timeout,
    cwd,
    maxBuffer: 4_000_000,
    env: getSafeNpxEnv({
      CI: "1",
      NPM_CONFIG_UPDATE_NOTIFIER: "false",
      npm_config_yes: "true",
    }),
  });
  return `${result.stdout ?? ""}${result.stderr ?? ""}`;
}

function scheduleRestart(env: NodeJS.ProcessEnv): void {
  const command = env.OMP_PORTAL_RESTART_COMMAND ?? (env.INVOCATION_ID ? "systemctl restart omp-web" : "");
  if (!command || env.OMP_PORTAL_DISABLE_RESTART === "1") return;
  const child = spawn("sh", ["-c", `sleep 2; ${command}`], {
    detached: true,
    stdio: "ignore",
    env,
  });
  child.unref();
}

export async function installOmpWebUpdate({ manager, repoDir, env = process.env }: InstallOptions): Promise<OmpWebUpdateInstallResult> {
  if (manager === "git") {
    const dir = repoDir ?? env.OMP_PORTAL_REPO_DIR ?? process.cwd();
    if (!existsSync(join(dir, ".git"))) throw new Error(`${dir} is not a git checkout`);

    const output: string[] = [];
    output.push(await runUpdateCommand("git", ["-C", dir, "fetch", "--prune", "origin", "main"], GIT_TIMEOUT_MS));
    output.push(await runUpdateCommand("git", ["-C", dir, "merge", "--ff-only", "origin/main"], GIT_TIMEOUT_MS));
    output.push(await runUpdateCommand("bun", ["install", "--frozen-lockfile"], BUILD_TIMEOUT_MS, dir));
    output.push(await runUpdateCommand("bun", ["run", "build"], BUILD_TIMEOUT_MS, dir));
    scheduleRestart(env);
    return { output: redactNpxOutput(output.join("\n")).trim().slice(-2000) };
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
  return { output: redactNpxOutput(`${result.stdout ?? ""}${result.stderr ?? ""}`).slice(-2000) };
}
