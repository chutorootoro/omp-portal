import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  buildInstallPlan,
  compareVersions,
  getOmpWebUpdateStatus,
  installOmpWebUpdate,
  isOmpWebUpdateInstalling,
  OmpUpdateChecksumError,
  OmpUpdateInProgressError,
  parseChecksum,
  platformKey,
  resolveRestartCommand,
  selectReleaseAssets,
} = await jiti.import("./omp-updates.ts");

function response(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function apiFetcher(release) {
  return async (url) => {
    if (url.includes("api.github.com")) return release === null ? response({}, 404) : response(release);
    throw new Error(`Unexpected URL: ${url}`);
  };
}

const artifactUrl = "https://github.com/chutorootoro/omp-portal/releases/download/v0.6.1/omp-portal-0.6.1-linux-x64.tar.gz";
const checksumUrl = `${artifactUrl}.sha256`;
const genericUrl = "https://github.com/chutorootoro/omp-portal/releases/download/v0.6.1/omp-portal-0.6.1.tar.gz";

const release = {
  tag_name: "v0.6.1",
  name: "omp-portal v0.6.1",
  body: "## Fixed\n\n- A release fix",
  html_url: "https://github.com/chutorootoro/omp-portal/releases/tag/v0.6.1",
  published_at: "2026-12-05T01:32:09Z",
  assets: [
    { name: "omp-portal-0.6.1-linux-x64.tar.gz", browser_download_url: artifactUrl, size: 1024 },
    { name: "omp-portal-0.6.1-linux-x64.tar.gz.sha256", browser_download_url: checksumUrl, size: 64 },
    { name: "omp-portal-0.6.1.tar.gz", browser_download_url: genericUrl, size: 1024 },
    { name: "omp-portal-0.6.1.tar.gz.sha256", browser_download_url: `${genericUrl}.sha256`, size: 64 },
  ],
};

const installRelease = {
  version: "0.6.1",
  tagName: "v0.6.1",
  name: release.name,
  body: release.body,
  htmlUrl: release.html_url,
  publishedAt: release.published_at,
  assets: release.assets.map((asset) => ({
    name: asset.name,
    url: asset.browser_download_url,
    size: asset.size,
  })),
};

function createAppDir() {
  const dir = mkdtempSync(join(tmpdir(), "omp-portal-app-"));
  mkdirSync(join(dir, ".next"), { recursive: true });
  writeFileSync(join(dir, ".next", "BUILD_ID"), "old-build");
  writeFileSync(join(dir, ".next", "old-chunk.js"), "old");
  mkdirSync(join(dir, "bin"), { recursive: true });
  writeFileSync(join(dir, "bin", "omp-portal.js"), "// old launcher");
  mkdirSync(join(dir, "public"), { recursive: true });
  writeFileSync(join(dir, "public", "old.txt"), "old");
  mkdirSync(join(dir, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(dir, "node_modules", "dep", "index.js"), "// old dependency");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@chutorootoro/omp-portal", version: "0.6.0" }));
  return dir;
}

function createArtifactPayload({ withBuildId = true } = {}) {
  const work = mkdtempSync(join(tmpdir(), "omp-portal-artifact-"));
  const payload = join(work, "payload");
  mkdirSync(join(payload, ".next"), { recursive: true });
  if (withBuildId) writeFileSync(join(payload, ".next", "BUILD_ID"), "new-build");
  writeFileSync(join(payload, ".next", "new-chunk.js"), "new");
  mkdirSync(join(payload, "bin"), { recursive: true });
  writeFileSync(join(payload, "bin", "omp-portal.js"), "// new launcher");
  mkdirSync(join(payload, "public"), { recursive: true });
  writeFileSync(join(payload, "public", "manifest.webmanifest"), "{}");
  mkdirSync(join(payload, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(payload, "node_modules", "dep", "index.js"), "// new dependency");
  writeFileSync(join(payload, "package.json"), JSON.stringify({ name: "@chutorootoro/omp-portal", version: "0.6.1" }));
  const archivePath = join(work, "omp-portal-0.6.1-linux-x64.tar.gz");
  const tar = spawnSync("tar", [
    "-czf",
    archivePath,
    "-C",
    payload,
    ".next",
    "bin",
    "public",
    "package.json",
    "node_modules",
  ]);
  assert.equal(tar.status, 0, `tar failed: ${tar.stderr?.toString()}`);
  const bytes = readFileSync(archivePath);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { work, bytes, sha256 };
}

function artifactFetcher(bytes, checksumText) {
  return async (url) => {
    if (url === checksumUrl) return new Response(checksumText, { status: 200 });
    if (url === artifactUrl || url === genericUrl) return new Response(bytes, { status: 200 });
    if (url === `${genericUrl}.sha256`) return new Response(checksumText, { status: 200 });
    throw new Error(`Unexpected URL: ${url}`);
  };
}

test("compares release versions with prerelease ordering", () => {
  assert.equal(compareVersions("v0.1.8", "0.1.7"), 1);
  assert.equal(compareVersions("0.1.8-rc.1", "0.1.8"), -1);
  assert.equal(compareVersions("0.1.8+build.2", "0.1.8+build.1"), 0);
  assert.equal(compareVersions("not-a-version", "0.1.8"), 0);
});

test("reports a published omp-portal release with its platform artifact", async () => {
  const status = await getOmpWebUpdateStatus({
    currentAppVersion: "0.6.0",
    fetcher: apiFetcher(release),
    env: {},
    platform: "linux-x64",
  });

  assert.equal(status.updateAvailable, true);
  assert.equal(status.availability, "installable");
  assert.equal(status.currentAppVersion, "0.6.0");
  assert.equal(status.latestRelease.version, "0.6.1");
  assert.equal(status.latestRelease.body, release.body);
  assert.equal(status.latestRelease.assets.length, 4);
  assert.equal(status.latestPackage?.version, "0.6.1");
  assert.equal(status.install.canInstall, true);
  assert.equal(status.install.manager, "artifact");
  assert.equal(status.install.assetName, "omp-portal-0.6.1-linux-x64.tar.gz");
  assert.equal(status.install.assetUrl, artifactUrl);
  assert.equal(status.install.checksumUrl, checksumUrl);
  assert.equal(status.install.reason, undefined);
  assert.equal(status.installing, false);
  assert.equal(status.installStartedAt, undefined);
  assert.match(status.install.command, /curl -fsSL .*omp-portal-0\.6\.1-linux-x64\.tar\.gz/);
  assert.doesNotMatch(status.install.command, /bun (install|run build)|git -C|tsc/);
  assert.match(status.install.alternateCommand, /gh release download v0\.6\.1/);
});

test("falls back to the generic artifact when no platform-specific one exists", async () => {
  const status = await getOmpWebUpdateStatus({
    currentAppVersion: "0.6.0",
    fetcher: apiFetcher(release),
    env: {},
    platform: "darwin-arm64",
  });

  assert.equal(status.availability, "installable");
  assert.equal(status.install.assetName, "omp-portal-0.6.1.tar.gz");
  assert.equal(status.install.assetUrl, genericUrl);
  assert.equal(status.install.checksumUrl, `${genericUrl}.sha256`);
});

test("marks the update manual when no artifact or checksum is published", async () => {
  const noAssets = await getOmpWebUpdateStatus({
    currentAppVersion: "0.6.0",
    fetcher: apiFetcher({ ...release, assets: [] }),
    env: {},
    platform: "linux-x64",
  });
  assert.equal(noAssets.availability, "manual");
  assert.equal(noAssets.install.canInstall, false);
  assert.equal(noAssets.install.reason, "asset-unavailable");

  const noChecksum = await getOmpWebUpdateStatus({
    currentAppVersion: "0.6.0",
    fetcher: apiFetcher({ ...release, assets: [release.assets[0]] }),
    env: {},
    platform: "linux-x64",
  });
  assert.equal(noChecksum.availability, "manual");
  assert.equal(noChecksum.install.reason, "checksum-unavailable");
});

test("uses the release asset digest when no checksum file is attached", () => {
  const digest = "a".repeat(64);
  const plan = buildInstallPlan({
    currentAppVersion: "0.6.0",
    latestVersion: "0.6.1",
    assets: [{
      name: "omp-portal-0.6.1-linux-x64.tar.gz",
      url: artifactUrl,
      digest: `sha256:${digest}`,
    }],
    env: {},
    platform: "linux-x64",
  });

  assert.equal(plan.canInstall, true);
  assert.equal(plan.sha256, digest);
  assert.equal(plan.checksumUrl, undefined);
});

test("accepts plain sha256sum lines and bare hashes", () => {
  const hash = "b".repeat(64);
  assert.equal(parseChecksum(`${hash}  omp-portal-0.6.1-linux-x64.tar.gz\n`, "omp-portal-0.6.1-linux-x64.tar.gz"), hash);
  assert.equal(parseChecksum(`${hash} *omp-portal-0.6.1-linux-x64.tar.gz\n`), hash);
  assert.equal(parseChecksum(`${hash}\n`), hash);
  assert.equal(parseChecksum("not a checksum"), null);
});

test("prefers platform-specific assets and exposes their checksum", () => {
  const assets = release.assets.map((asset) => ({
    name: asset.name,
    url: asset.browser_download_url,
    size: asset.size,
  }));
  const selected = selectReleaseAssets(assets, "0.6.1", "linux-x64");
  assert.equal(selected.artifact?.name, "omp-portal-0.6.1-linux-x64.tar.gz");
  assert.equal(selected.checksum?.name, "omp-portal-0.6.1-linux-x64.tar.gz.sha256");
  assert.equal(platformKey("linux", "x64"), "linux-x64");
});

test("treats a repository without releases as up to date", async () => {
  const status = await getOmpWebUpdateStatus({
    currentAppVersion: "0.6.0",
    fetcher: apiFetcher(null),
    env: {},
    platform: "linux-x64",
  });

  assert.equal(status.updateAvailable, false);
  assert.equal(status.availability, "up-to-date");
  assert.equal(status.latestRelease.version, "0.6.0");
  assert.equal(status.latestRelease.htmlUrl, "https://github.com/chutorootoro/omp-portal/releases/tag/v0.6.0");
  assert.equal(status.install.reason, "update-source-unavailable");
});

test("surfaces a real update-source outage", async () => {
  await assert.rejects(
    getOmpWebUpdateStatus({
      currentAppVersion: "0.6.0",
      fetcher: async () => response({}, 503),
      env: {},
      platform: "linux-x64",
    }),
    /HTTP 503/,
  );
});

test("self-update can be disabled without hiding the manual commands", () => {
  const plan = buildInstallPlan({
    currentAppVersion: "0.6.0",
    latestVersion: "0.6.1",
    assets: release.assets.map((asset) => ({ name: asset.name, url: asset.browser_download_url })),
    env: { OMP_WEB_DISABLE_SELF_UPDATE: "1" },
    platform: "linux-x64",
  });

  assert.equal(plan.canInstall, false);
  assert.equal(plan.reason, "disabled");
  assert.match(plan.command, /curl -fsSL/);
});

test("installs a verified artifact and swaps the staged payload", async () => {
  const appDir = createAppDir();
  const artifact = createArtifactPayload();
  const checksumText = `${artifact.sha256}  omp-portal-0.6.1-linux-x64.tar.gz\n`;
  try {
    const result = await installOmpWebUpdate({
      release: installRelease,
      repoDir: appDir,
      platform: "linux-x64",
      env: { OMP_PORTAL_DISABLE_RESTART: "1" },
      fetcher: artifactFetcher(artifact.bytes, checksumText),
    });

    assert.equal(readFileSync(join(appDir, ".next", "BUILD_ID"), "utf8"), "new-build");
    assert.equal(readFileSync(join(appDir, ".next", "new-chunk.js"), "utf8"), "new");
    assert.equal(existsSync(join(appDir, ".next", "old-chunk.js")), false);
    assert.equal(readFileSync(join(appDir, "bin", "omp-portal.js"), "utf8"), "// new launcher");
    assert.equal(readFileSync(join(appDir, "public", "manifest.webmanifest"), "utf8"), "{}");
    assert.equal(existsSync(join(appDir, "public", "old.txt")), false);
    assert.equal(readFileSync(join(appDir, "node_modules", "dep", "index.js"), "utf8"), "// new dependency");
    assert.equal(JSON.parse(readFileSync(join(appDir, "package.json"), "utf8")).version, "0.6.1");
    assert.equal(existsSync(join(appDir, ".next-update")), false);
    assert.equal(existsSync(join(appDir, ".next-previous")), false);
    assert.equal(result.restartScheduled, false);
    assert.match(result.output, /Installed omp-portal v0\.6\.1 from omp-portal-0\.6\.1-linux-x64\.tar\.gz/);
    assert.match(result.output, new RegExp(artifact.sha256.slice(0, 12)));
  } finally {
    rmSync(appDir, { recursive: true, force: true });
    rmSync(artifact.work, { recursive: true, force: true });
  }
});

test("rejects a checksum mismatch without touching the live build", async () => {
  const appDir = createAppDir();
  const artifact = createArtifactPayload();
  const wrongChecksum = `${"0".repeat(64)}  omp-portal-0.6.1-linux-x64.tar.gz\n`;
  try {
    await assert.rejects(
      installOmpWebUpdate({
        release: installRelease,
        repoDir: appDir,
        platform: "linux-x64",
        env: { OMP_PORTAL_DISABLE_RESTART: "1" },
        fetcher: artifactFetcher(artifact.bytes, wrongChecksum),
      }),
      (error) => error instanceof OmpUpdateChecksumError && error.code === "omp-update-checksum",
    );

    assert.equal(readFileSync(join(appDir, ".next", "BUILD_ID"), "utf8"), "old-build");
    assert.equal(readFileSync(join(appDir, "bin", "omp-portal.js"), "utf8"), "// old launcher");
    assert.equal(existsSync(join(appDir, ".next-update")), false);
    assert.equal(existsSync(join(appDir, ".next-previous")), false);
  } finally {
    rmSync(appDir, { recursive: true, force: true });
    rmSync(artifact.work, { recursive: true, force: true });
  }
});

test("rejects an artifact without a production build and leaves the live build intact", async () => {
  const appDir = createAppDir();
  const artifact = createArtifactPayload({ withBuildId: false });
  const checksumText = `${artifact.sha256}  omp-portal-0.6.1-linux-x64.tar.gz\n`;
  try {
    await assert.rejects(
      installOmpWebUpdate({
        release: installRelease,
        repoDir: appDir,
        platform: "linux-x64",
        env: { OMP_PORTAL_DISABLE_RESTART: "1" },
        fetcher: artifactFetcher(artifact.bytes, checksumText),
      }),
      /BUILD_ID/,
    );

    assert.equal(readFileSync(join(appDir, ".next", "BUILD_ID"), "utf8"), "old-build");
    assert.equal(readFileSync(join(appDir, "bin", "omp-portal.js"), "utf8"), "// old launcher");
    assert.equal(existsSync(join(appDir, ".next-update")), false);
    assert.equal(existsSync(join(appDir, ".next-previous")), false);
  } finally {
    rmSync(appDir, { recursive: true, force: true });
    rmSync(artifact.work, { recursive: true, force: true });
  }
});

test("reports an in-flight install and rejects a concurrent one", async () => {
  const startedAt = "2026-12-05T03:00:00.000Z";
  globalThis.__ompUpdateInstall = { startedAt };

  try {
    assert.equal(isOmpWebUpdateInstalling(), true);

    const status = await getOmpWebUpdateStatus({
      currentAppVersion: "0.6.0",
      fetcher: apiFetcher(release),
      env: {},
      platform: "linux-x64",
    });
    assert.equal(status.installing, true);
    assert.equal(status.installStartedAt, startedAt);

    await assert.rejects(
      installOmpWebUpdate({
        release: installRelease,
        repoDir: "/tmp/not-used",
        env: { OMP_PORTAL_DISABLE_RESTART: "1" },
        platform: "linux-x64",
      }),
      (error) => error instanceof OmpUpdateInProgressError && error.code === "omp-update-in-progress",
    );
  } finally {
    delete globalThis.__ompUpdateInstall;
  }

  assert.equal(isOmpWebUpdateInstalling(), false);
});

test("restarts the user manager for non-root services and the system manager for root", () => {
  assert.equal(resolveRestartCommand({}, 1003), "");
  assert.equal(resolveRestartCommand({ INVOCATION_ID: "abc" }, 1003), "systemctl --user restart omp-web");
  assert.equal(resolveRestartCommand({ INVOCATION_ID: "abc" }, 0), "systemctl restart omp-web");
  assert.equal(
    resolveRestartCommand({ INVOCATION_ID: "abc", OMP_PORTAL_RESTART_COMMAND: "custom-restart" }, 1003),
    "custom-restart",
  );
});
