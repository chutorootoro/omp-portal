import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type {
  OmpWebInstallPlan,
  OmpWebPackageInfo,
  OmpWebReleaseAsset,
  OmpWebReleaseInfo,
  OmpWebUpdateResponse,
} from "@/lib/api-types";

export const OMP_PORTAL_REPOSITORY = "chutorootoro/omp-portal";
export const OMP_PORTAL_PACKAGE = "@chutorootoro/omp-portal";
export const OMP_PORTAL_GITHUB_RELEASE_API_URL = `https://api.github.com/repos/${OMP_PORTAL_REPOSITORY}/releases/latest`;

/** New releases must become visible without a server restart. */
const RELEASE_CACHE_SECONDS = 60;
const REQUEST_TIMEOUT_MS = 12_000;
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
const CHECKSUM_TIMEOUT_MS = 30_000;
const EXTRACT_TIMEOUT_MS = 5 * 60_000;
const MAX_CHANGELOG_LENGTH = 40_000;
/** The downloaded artifact is unpacked here before it replaces `.next`. */
const STAGING_DIST_DIR = ".next-update";
/** Previous payload entries live here until every replacement succeeds. */
const PREVIOUS_DIST_DIR = ".next-previous";
const execFileAsync = promisify(execFile);

type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[] | null;
}

interface GitHubReleaseAssetPayload {
  name?: unknown;
  browser_download_url?: unknown;
  size?: unknown;
  digest?: unknown;
}

interface GitHubReleasePayload {
  tag_name?: unknown;
  name?: unknown;
  body?: unknown;
  html_url?: unknown;
  published_at?: unknown;
  assets?: unknown;
}

interface UpdateStatusOptions {
  currentAppVersion?: string;
  fetcher?: Fetcher;
  env?: NodeJS.ProcessEnv;
  platform?: string;
}

interface InstallOptions {
  release?: OmpWebReleaseInfo;
  repoDir?: string;
  env?: NodeJS.ProcessEnv;
  fetcher?: Fetcher;
  platform?: string;
}

interface OmpUpdateInstallState {
  startedAt: string;
  promise?: Promise<OmpWebUpdateInstallResult>;
}

declare global {
  var __ompUpdateInstall: OmpUpdateInstallState | undefined;
}

/** A second POST must not start another install on top of a running one. */
export class OmpUpdateInProgressError extends Error {
  readonly code = "omp-update-in-progress";

  constructor() {
    super("An omp-portal update is already running");
    this.name = "OmpUpdateInProgressError";
  }
}

/** The downloaded artifact failed its SHA-256 check and was never applied. */
export class OmpUpdateChecksumError extends Error {
  readonly code = "omp-update-checksum";

  constructor(message = "The downloaded update failed checksum verification") {
    super(message);
    this.name = "OmpUpdateChecksumError";
  }
}

export function isOmpWebUpdateInstalling(): boolean {
  return globalThis.__ompUpdateInstall !== undefined;
}

export function getOmpWebUpdateInstallStartedAt(): string | null {
  return globalThis.__ompUpdateInstall?.startedAt ?? null;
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

function releaseAssetsFromPayload(payload: GitHubReleasePayload): OmpWebReleaseAsset[] {
  if (!Array.isArray(payload.assets)) return [];
  const assets: OmpWebReleaseAsset[] = [];
  for (const raw of payload.assets as GitHubReleaseAssetPayload[]) {
    if (!raw || typeof raw !== "object") continue;
    const name = typeof raw.name === "string" ? raw.name.trim() : "";
    const url = typeof raw.browser_download_url === "string" ? raw.browser_download_url.trim() : "";
    if (!name || !url) continue;
    assets.push({
      name,
      url,
      ...(typeof raw.size === "number" ? { size: raw.size } : {}),
      ...(typeof raw.digest === "string" && raw.digest.trim() ? { digest: raw.digest.trim() } : {}),
    });
  }
  return assets;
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
    assets: releaseAssetsFromPayload(payload),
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
    assets: [],
  };
}

/** Platform key used in release asset names: `<platform>-<arch>` (e.g. `linux-x64`). */
export function platformKey(platform = process.platform, arch = process.arch): string {
  return `${platform}-${arch}`;
}

export interface SelectedReleaseAssets {
  artifact?: OmpWebReleaseAsset;
  checksum?: OmpWebReleaseAsset;
  /** SHA-256 published in the release asset metadata, when GitHub provides it. */
  digestSha256?: string;
}

/**
 * Pick the server artifact for this host. Platform-specific artifacts win over
 * the generic one so native under Node/Bun packages match the machine; the
 * checksum asset is the matching `.sha256` file (or the release asset digest).
 */
export function selectReleaseAssets(
  assets: readonly OmpWebReleaseAsset[],
  version: string,
  platform = platformKey(),
): SelectedReleaseAssets {
  const exactNames = [
    `omp-portal-${version}-${platform}.tar.gz`,
    `omp-portal-v${version}-${platform}.tar.gz`,
    `omp-portal-${version}.tar.gz`,
    `omp-portal-v${version}.tar.gz`,
  ];
  const byName = new Map(assets.map((asset) => [asset.name, asset]));
  let artifact: OmpWebReleaseAsset | undefined;
  for (const name of exactNames) {
    const candidate = byName.get(name);
    if (candidate) {
      artifact = candidate;
      break;
    }
  }
  if (!artifact) {
    const versionLower = version.toLowerCase();
    const platformLower = platform.toLowerCase();
    artifact = assets.find((asset) => {
      const name = asset.name.toLowerCase();
      if (!name.startsWith("omp-portal") || !name.endsWith(".tar.gz")) return false;
      if (!name.includes(`-${versionLower}`) && !name.includes(`v${versionLower}`)) return false;
      return name.includes(platformLower) || !/-(linux|darwin|win32|freebsd)-/.test(name);
    });
  }
  if (!artifact) return {};

  const checksum = byName.get(`${artifact.name}.sha256`)
    ?? byName.get(`${artifact.name}.sha256sum`);
  const digest = artifact.digest?.match(/^sha256:([0-9a-fA-F]{64})$/i)?.[1]?.toLowerCase();
  return {
    artifact,
    ...(checksum ? { checksum } : {}),
    ...(digest ? { digestSha256: digest } : {}),
  };
}

/** Parse a `sha256sum`-style checksum file, preferring the line naming `filename`. */
export function parseChecksum(text: string, filename?: string): string | null {
  let fallback: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const named = /^([0-9a-fA-F]{64})\s+\*?(.+?)\s*$/.exec(trimmed);
    if (named) {
      const hash = named[1].toLowerCase();
      const name = named[2].replace(/^\.\//, "");
      if (!filename || name === filename || name.endsWith(`/${filename}`)) return hash;
      fallback ??= hash;
      continue;
    }
    const bare = /^([0-9a-fA-F]{64})$/.exec(trimmed);
    if (bare) fallback ??= bare[1].toLowerCase();
  }
  return fallback;
}

function shellQuote(value: string): string {
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

function manualUpdateCommands(
  asset: OmpWebReleaseAsset | undefined,
  checksum: OmpWebReleaseAsset | undefined,
  version: string,
): { command: string; alternateCommand: string } {
  const tagName = `v${version}`;
  if (!asset) {
    return {
      command: `gh release download ${tagName} --repo ${OMP_PORTAL_REPOSITORY}`,
      alternateCommand: `https://github.com/${OMP_PORTAL_REPOSITORY}/releases/tag/${tagName}`,
    };
  }
  const checksumName = `${asset.name}.sha256`;
  if (!checksum) {
    return {
      command: `curl -fsSL ${shellQuote(asset.url)} -o ${shellQuote(asset.name)}`,
      alternateCommand: `gh release download ${tagName} --repo ${OMP_PORTAL_REPOSITORY} -p ${shellQuote(asset.name)}`,
    };
  }
  return {
    command: `curl -fsSL ${shellQuote(asset.url)} -o ${shellQuote(asset.name)} && curl -fsSL ${shellQuote(checksum.url)} -o ${shellQuote(checksumName)}`,
    alternateCommand: `gh release download ${tagName} --repo ${OMP_PORTAL_REPOSITORY} -p ${shellQuote(asset.name)} -p ${shellQuote(checksum.name)}`,
  };
}

export function buildInstallPlan({
  currentAppVersion,
  latestVersion,
  assets = [],
  env = process.env,
  platform = platformKey(),
}: {
  currentAppVersion: string | null;
  latestVersion: string | null;
  assets?: readonly OmpWebReleaseAsset[];
  env?: NodeJS.ProcessEnv;
  platform?: string;
}): OmpWebInstallPlan {
  const updateAvailable = Boolean(latestVersion && isNewerVersion(latestVersion, currentAppVersion));
  const selected = latestVersion ? selectReleaseAssets(assets, latestVersion, platform) : {};
  const { command, alternateCommand } = manualUpdateCommands(
    selected.artifact,
    selected.checksum,
    latestVersion ?? "latest",
  );
  const checksumAvailable = Boolean(selected.checksum || selected.digestSha256);

  let reason: OmpWebInstallPlan["reason"];
  if (env.OMP_WEB_DISABLE_SELF_UPDATE === "1") reason = "disabled";
  else if (!latestVersion) reason = "update-source-unavailable";
  else if (!currentAppVersion) reason = "current-version-unknown";
  else if (updateAvailable && !selected.artifact) reason = "asset-unavailable";
  else if (updateAvailable && !checksumAvailable) reason = "checksum-unavailable";

  const canInstall = updateAvailable
    && env.OMP_WEB_DISABLE_SELF_UPDATE !== "1"
    && reason === undefined;

  return {
    canInstall,
    manager: "artifact",
    command,
    alternateCommand,
    packageVersion: latestVersion ?? undefined,
    ...(selected.artifact ? { assetName: selected.artifact.name, assetUrl: selected.artifact.url } : {}),
    ...(selected.checksum ? { checksumUrl: selected.checksum.url } : {}),
    ...(selected.digestSha256 ? { sha256: selected.digestSha256 } : {}),
    reason,
    restartRequired: true,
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

async function fetchRelease(
  fetcher: Fetcher,
  fallbackVersion?: string,
): Promise<{ release: OmpWebReleaseInfo; version: string | null }> {
  try {
    const payload = await fetchJson(OMP_PORTAL_GITHUB_RELEASE_API_URL, fetcher) as GitHubReleasePayload;
    const release = releaseFromPayload(payload);
    return { release, version: release.version };
  } catch (error) {
    // A repository without releases answers 404; that simply means there is
    // nothing newer to install yet. Real outages should stay visible.
    if (
      error instanceof UpdateSourceError
      && error.status === 404
      && fallbackVersion
      && fallbackVersion !== "unknown"
    ) {
      const release = releaseFromPackage(fallbackVersion);
      return { release, version: null };
    }
    throw error;
  }
}

export async function getOmpWebUpdateStatus(options: UpdateStatusOptions = {}): Promise<OmpWebUpdateResponse> {
  const fetcher = options.fetcher ?? fetch;
  const env = options.env ?? process.env;
  const currentAppVersion = canonicalVersion(options.currentAppVersion ?? process.env.NEXT_PUBLIC_APP_VERSION) ?? "unknown";
  const { release: latestRelease, version: latestVersion } = await fetchRelease(fetcher, currentAppVersion);

  const install = buildInstallPlan({
    currentAppVersion,
    latestVersion,
    assets: latestRelease.assets,
    env,
    platform: options.platform,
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

async function downloadFile(
  url: string,
  destination: string,
  fetcher: Fetcher,
  timeoutMs: number,
): Promise<void> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetcher(url, {
      headers: {
        Accept: "application/octet-stream",
        "User-Agent": "omp-portal-update-download",
      },
      redirect: "follow",
      signal: controller.signal,
    });
    if (!response.ok) throw new UpdateSourceError(response.status);
    const body = response.body;
    if (!body) {
      writeFileSync(destination, new Uint8Array(await response.arrayBuffer()));
      return;
    }
    const reader = body.getReader();
    const fd = openSync(destination, "w");
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.length > 0) writeSync(fd, value);
      }
    } finally {
      closeSync(fd);
      reader.releaseLock?.();
    }
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchText(url: string, fetcher: Fetcher, timeoutMs: number): Promise<string> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetcher(url, {
      headers: { Accept: "text/plain", "User-Agent": "omp-portal-update-checksum" },
      redirect: "follow",
      signal: controller.signal,
    });
    if (!response.ok) throw new UpdateSourceError(response.status);
    return await response.text();
  } finally {
    clearTimeout(timeout);
  }
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const stream = createReadStream(path);
  stream.on("data", (chunk) => hash.update(chunk));
  stream.on("error", reject);
  stream.on("end", () => resolve());
  await promise;
  return hash.digest("hex");
}

async function extractTarGz(archivePath: string, destination: string): Promise<void> {
  await execFileAsync("tar", ["-xzf", archivePath, "-C", destination], {
    timeout: EXTRACT_TIMEOUT_MS,
    maxBuffer: 1_000_000,
  });
}

/** Accept an archive whose contents are either at its root or in one wrapper dir. */
function resolvePayloadRoot(staging: string): string {
  if (existsSync(join(staging, ".next"))) return staging;
  const entries = readdirSync(staging, { withFileTypes: true })
    .filter((entry) => entry.name !== "__MACOSX");
  if (entries.length === 1 && entries[0].isDirectory()) {
    const nested = join(staging, entries[0].name);
    if (existsSync(join(nested, ".next"))) return nested;
  }
  return staging;
}

function validatePayload(payloadRoot: string, expectedVersion: string): void {
  if (!existsSync(join(payloadRoot, ".next", "BUILD_ID"))) {
    throw new Error("The update artifact did not contain a production build (.next/BUILD_ID)");
  }
  const packagePath = join(payloadRoot, "package.json");
  if (!existsSync(packagePath)) return;
  let packageJson: { version?: unknown };
  try {
    packageJson = JSON.parse(readFileSync(packagePath, "utf8")) as { version?: unknown };
  } catch {
    throw new Error("The update artifact contains an unreadable package.json");
  }
  if (typeof packageJson.version === "string" && packageJson.version !== expectedVersion) {
    throw new Error(
      `The update artifact is for version ${packageJson.version}, expected ${expectedVersion}`,
    );
  }
}

/**
 * Replace the runtime payload in `dir` from `payloadRoot`. `.next` goes last
 * so the live server keeps using the old build until all runtime pieces are
 * ready; every moved entry is restored if a later rename fails.
 */
export function applyStagedPayload(dir: string, payloadRoot: string): void {
  const entries = [".next", "node_modules", "bin", "public", "package.json", "next.config.ts"];
  const present = entries.filter((entry) => existsSync(join(payloadRoot, entry)));
  if (!present.includes(".next")) {
    throw new Error("The update artifact did not contain .next");
  }
  const order = [...present.filter((entry) => entry !== ".next"), ".next"];
  const backupRoot = join(dir, PREVIOUS_DIST_DIR);
  rmSync(backupRoot, { recursive: true, force: true });
  mkdirSync(backupRoot, { recursive: true });
  const moved: Array<{ entry: string; hadLive: boolean }> = [];
  try {
    for (const entry of order) {
      const live = join(dir, entry);
      const staged = join(payloadRoot, entry);
      const backup = join(backupRoot, entry);
      const hadLive = existsSync(live);
      if (hadLive) renameSync(live, backup);
      try {
        renameSync(staged, live);
        moved.push({ entry, hadLive });
      } catch (error) {
        if (hadLive) renameSync(backup, live);
        throw error;
      }
    }
  } catch (error) {
    for (const item of moved.reverse()) {
      const live = join(dir, item.entry);
      const backup = join(backupRoot, item.entry);
      rmSync(live, { recursive: true, force: true });
      if (item.hadLive && existsSync(backup)) renameSync(backup, live);
    }
    rmSync(backupRoot, { recursive: true, force: true });
    throw error;
  }
  rmSync(backupRoot, { recursive: true, force: true });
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

async function performOmpWebUpdateInstall({
  release,
  repoDir,
  env = process.env,
  fetcher = fetch,
  platform = platformKey(),
}: InstallOptions): Promise<OmpWebUpdateInstallResult> {
  const dir = repoDir ?? env.OMP_PORTAL_REPO_DIR ?? process.cwd();
  if (!existsSync(dir)) throw new Error(`The omp-portal directory does not exist: ${dir}`);

  const targetRelease = release ?? (await fetchRelease(fetcher)).release;
  const selected = selectReleaseAssets(targetRelease.assets, targetRelease.version, platform);
  const { artifact, checksum, digestSha256 } = selected;
  if (!artifact) {
    throw new Error(
      `Release ${targetRelease.tagName} has no server update artifact for ${platform}`,
    );
  }
  if (!checksum && !digestSha256) {
    throw new Error(
      `Release ${targetRelease.tagName} has no SHA-256 checksum for ${artifact.name}`,
    );
  }

  const tempDir = mkdtempSync(join(tmpdir(), "omp-portal-update-"));
  const archivePath = join(tempDir, artifact.name);
  const staging = join(dir, STAGING_DIST_DIR);
  try {
    await downloadFile(artifact.url, archivePath, fetcher, DOWNLOAD_TIMEOUT_MS);
    let expectedSha256 = digestSha256;
    if (checksum) {
      const checksumText = await fetchText(checksum.url, fetcher, CHECKSUM_TIMEOUT_MS);
      const parsed = parseChecksum(checksumText, artifact.name);
      if (!parsed) {
        throw new OmpUpdateChecksumError(
          `Checksum file ${checksum.name} did not contain a SHA-256 for ${artifact.name}`,
        );
      }
      expectedSha256 = parsed;
    }
    const actualSha256 = await sha256File(archivePath);
    if (!expectedSha256 || actualSha256.toLowerCase() !== expectedSha256.toLowerCase()) {
      throw new OmpUpdateChecksumError(
        `Checksum mismatch for ${artifact.name}: expected ${expectedSha256 ?? "unknown"}, got ${actualSha256}`,
      );
    }

    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true });
    try {
      await extractTarGz(archivePath, staging);
      const payloadRoot = resolvePayloadRoot(staging);
      validatePayload(payloadRoot, targetRelease.version);
      applyStagedPayload(dir, payloadRoot);
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }

    const restartScheduled = scheduleRestart(env);
    return {
      output: `Installed omp-portal v${targetRelease.version} from ${artifact.name} (sha256 ${actualSha256.slice(0, 12)}…)`,
      restartScheduled,
    };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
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
