import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  buildInstallPlan,
  compareVersions,
  getOmpWebUpdateStatus,
} = await jiti.import("./omp-updates.ts");

function response(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function fetcher(release) {
  return async (url) => {
    if (url.includes("api.github.com")) return release === null ? response({}, 404) : response(release);
    throw new Error(`Unexpected URL: ${url}`);
  };
}

function gitRepoDir() {
  const dir = mkdtempSync(join(tmpdir(), "omp-portal-"));
  mkdirSync(join(dir, ".git"));
  return dir;
}

const release = {
  tag_name: "v0.6.1",
  name: "omp-portal v0.6.1",
  body: "## Fixed\n\n- A release fix",
  html_url: "https://github.com/chutorootoro/omp-portal/releases/tag/v0.6.1",
  published_at: "2026-12-05T01:32:09Z",
};

test("compares release versions with prerelease ordering", () => {
  assert.equal(compareVersions("v0.1.8", "0.1.7"), 1);
  assert.equal(compareVersions("0.1.8-rc.1", "0.1.8"), -1);
  assert.equal(compareVersions("0.1.8+build.2", "0.1.8+build.1"), 0);
  assert.equal(compareVersions("not-a-version", "0.1.8"), 0);
});

test("reports a published omp-portal release with its changelog", async () => {
  const repoDir = gitRepoDir();
  const status = await getOmpWebUpdateStatus({
    currentAppVersion: "0.6.0",
    fetcher: fetcher(release),
    env: { OMP_PORTAL_UPDATE_MODE: "git" },
    repoDir,
  });

  assert.equal(status.updateAvailable, true);
  assert.equal(status.availability, "installable");
  assert.equal(status.currentAppVersion, "0.6.0");
  assert.equal(status.latestRelease.version, "0.6.1");
  assert.equal(status.latestRelease.body, release.body);
  assert.equal(status.latestPackage?.version, "0.6.1");
  assert.equal(status.install.canInstall, true);
  assert.equal(status.install.manager, "git");
  assert.match(status.install.command, /git -C .* fetch origin main/);
  assert.match(status.install.command, /bun run build/);
});

test("treats a repository without releases as up to date", async () => {
  const repoDir = gitRepoDir();
  const status = await getOmpWebUpdateStatus({
    currentAppVersion: "0.6.0",
    fetcher: fetcher(null),
    env: { OMP_PORTAL_UPDATE_MODE: "git" },
    repoDir,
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
      env: { OMP_PORTAL_UPDATE_MODE: "git" },
      repoDir: gitRepoDir(),
    }),
    /HTTP 503/,
  );
});

test("self-update can be disabled without hiding the manual command", () => {
  const plan = buildInstallPlan({
    currentAppVersion: "0.6.0",
    latestVersion: "0.6.1",
    env: { OMP_PORTAL_UPDATE_MODE: "git", OMP_WEB_DISABLE_SELF_UPDATE: "1" },
    repoDir: gitRepoDir(),
  });

  assert.equal(plan.canInstall, false);
  assert.equal(plan.reason, "disabled");
  assert.match(plan.command, /git -C .* fetch origin main/);
});

test("git mode is unavailable outside a checkout", () => {
  const plan = buildInstallPlan({
    currentAppVersion: "0.6.0",
    latestVersion: "0.6.1",
    env: { OMP_PORTAL_UPDATE_MODE: "git" },
    repoDir: mkdtempSync(join(tmpdir(), "omp-portal-empty-")),
  });

  assert.equal(plan.canInstall, false);
  assert.equal(plan.reason, "repository-unavailable");
});

test("npm fallback targets the scoped package", () => {
  const plan = buildInstallPlan({
    currentAppVersion: "0.6.0",
    latestVersion: "0.6.1",
    env: { OMP_PORTAL_UPDATE_MODE: "npm" },
    repoDir: "/tmp/not-a-checkout",
  });

  assert.equal(plan.manager, "npm");
  assert.equal(plan.canInstall, true);
  assert.equal(plan.command, "npm install --global @chutorootoro/omp-portal@latest");
});
