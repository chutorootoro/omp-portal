#!/usr/bin/env bun
// Packages the self-update artifact consumed by lib/omp-updates.ts:
//
//   omp-portal-<version>-<platform>-<arch>.tar.gz
//   omp-portal-<version>-<platform>-<arch>.tar.gz.sha256
//
// The archive root holds `.next`, `bin`, `public`, `package.json`,
// `next.config.ts` and a production-only `node_modules` (including the native
// SWC / pi-natives package for this platform), so host updates never run
// `bun install`, `tsc`, or `next build`.
//
// Usage:
//   bun scripts/package-update-artifact.mjs [--out-dir release-artifacts] [--skip-build]
//
// --skip-build copies the repository's existing `.next` instead of building;
// useful for local packaging checks.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";

const root = join(import.meta.dir, "..");
const args = process.argv.slice(2);
const skipBuild = args.includes("--skip-build");
const outDirIndex = args.indexOf("--out-dir");
const outDir = resolve(root, outDirIndex >= 0 && args[outDirIndex + 1] ? args[outDirIndex + 1] : "release-artifacts");

function fail(message) {
  console.error(`[package-update-artifact] ${message}`);
  process.exit(1);
}

function run(cmd, cmdArgs, options = {}) {
  const result = spawnSync(cmd, cmdArgs, { encoding: "utf8", ...options });
  if (result.status !== 0) {
    const output = `${result.stderr ?? ""}${result.stdout ?? ""}`.trim();
    throw new Error(`${cmd} ${cmdArgs.join(" ")} failed${output ? `:\n${output}` : ""}`);
  }
  return result.stdout ?? "";
}

const packageJson = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const version = packageJson.version;
if (!/^\d+\.\d+\.\d+$/.test(version)) fail(`unexpected package version: ${version}`);

const platform = `${process.platform}-${process.arch}`;
const stageRoot = join(root, ".release-artifact");
const relativeDist = ".release-artifact/.next";

const snapshotFiles = ["tsconfig.json", "next-env.d.ts"].map((name) => {
  const path = join(root, name);
  return { path, contents: existsSync(path) ? readFileSync(path, "utf8") : null };
});

function restoreSnapshots() {
  for (const snapshot of snapshotFiles) {
    if (snapshot.contents === null) {
      rmSync(snapshot.path, { force: true });
    } else if (!existsSync(snapshot.path) || readFileSync(snapshot.path, "utf8") !== snapshot.contents) {
      writeFileSync(snapshot.path, snapshot.contents);
    }
  }
}

function removeSourceMaps(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) removeSourceMaps(path);
    else if (entry.name.endsWith(".map")) rmSync(path, { force: true });
  }
}

function copyNativePackage(name, hostPackage) {
  const destination = join(stageRoot, "node_modules", name);
  if (existsSync(destination)) return;
  const source = join(root, "node_modules", name);
  if (existsSync(source)) {
    cpSync(source, destination, { recursive: true });
    return;
  }
  let versionHint;
  try {
    const hostPkg = JSON.parse(readFileSync(join(root, "node_modules", hostPackage, "package.json"), "utf8"));
    versionHint = hostPkg.optionalDependencies?.[name] ?? hostPkg.version;
  } catch {
    versionHint = undefined;
  }
  if (!versionHint) {
    console.warn(`[package-update-artifact] ${name} unavailable (no version hint)`);
    return;
  }
  const added = spawnSync("bun", ["add", "--no-save", `${name}@${versionHint}`], {
    cwd: stageRoot,
    stdio: "inherit",
    env: { ...process.env, CI: "1" },
  });
  if (added.status !== 0) fail(`could not install native package ${name}@${versionHint}`);
}

function pruneClientOnlyPackages() {
  const prune = [
    "lucide-react",
    "chart.js",
    "react-chartjs-2",
    "@tailwindcss",
    "lightningcss",
    "lightningcss-darwin-arm64",
  ];
  for (const name of prune) {
    rmSync(join(stageRoot, "node_modules", name), { recursive: true, force: true });
  }
  const binDir = join(stageRoot, "node_modules", ".bin");
  if (!existsSync(binDir)) return;
  for (const entry of readdirSync(binDir)) {
    try {
      realpathSync(join(binDir, entry));
    } catch {
      rmSync(join(binDir, entry), { force: true });
    }
  }
}

async function hashFile(path) {
  const hash = createHash("sha256");
  const { promise, resolve: resolveHash, reject } = Promise.withResolvers();
  const stream = createReadStream(path);
  stream.on("data", (chunk) => hash.update(chunk));
  stream.on("error", reject);
  stream.on("end", () => resolveHash());
  await promise;
  return hash.digest("hex");
}

async function main() {
  rmSync(stageRoot, { recursive: true, force: true });
  mkdirSync(stageRoot, { recursive: true });

  if (!skipBuild) {
    try {
      run("bun", ["run", "build"], {
        cwd: root,
        stdio: "inherit",
        env: { ...process.env, OMP_WEB_DIST_DIR: relativeDist },
      });
    } finally {
      restoreSnapshots();
    }
  } else {
    const existingNext = join(root, ".next");
    if (!existsSync(join(existingNext, "BUILD_ID"))) {
      fail("--skip-build requires an existing production .next/BUILD_ID");
    }
    cpSync(existingNext, join(stageRoot, ".next"), { recursive: true });
  }

  if (!existsSync(join(stageRoot, ".next", "BUILD_ID"))) {
    fail(`production build produced no .next/BUILD_ID in ${stageRoot}`);
  }
  rmSync(join(stageRoot, ".next", "cache"), { recursive: true, force: true });
  rmSync(join(stageRoot, ".next", "dev"), { recursive: true, force: true });
  removeSourceMaps(join(stageRoot, ".next"));

  for (const entry of ["bin", "public", "next.config.ts", "package.json", "bun.lock"]) {
    const source = join(root, entry);
    if (existsSync(source)) cpSync(source, join(stageRoot, entry), { recursive: true });
  }

  run("bun", ["install", "--production", "--frozen-lockfile", "--omit=optional"], {
    cwd: stageRoot,
    stdio: "inherit",
    env: { ...process.env, CI: "1" },
  });
  pruneClientOnlyPackages();

  const swcByPlatform = {
    "linux-x64": "@next/swc-linux-x64-gnu",
    "linux-arm64": "@next/swc-linux-arm64-gnu",
    "darwin-x64": "@next/swc-darwin-x64",
    "darwin-arm64": "@next/swc-darwin-arm64",
    "win32-x64": "@next/swc-win32-x64-msvc",
    "win32-arm64": "@next/swc-win32-arm64-msvc",
  };
  const swcPackage = swcByPlatform[platform];
  if (!swcPackage) fail(`unsupported platform for server artifact: ${platform}`);
  copyNativePackage(swcPackage, "next");
  copyNativePackage(`@oh-my-pi/pi-natives-${platform}`, "@oh-my-pi/pi-natives");
  copyNativePackage("@oh-my-pi/omp-stats", "@oh-my-pi/omp-stats");

  for (const required of ["next", "@oh-my-pi/pi-coding-agent"]) {
    if (!existsSync(join(stageRoot, "node_modules", required))) {
      fail(`production node_modules is missing ${required}`);
    }
  }
  rmSync(join(stageRoot, "bun.lock"), { force: true });

  mkdirSync(outDir, { recursive: true });
  const archiveName = `omp-portal-${version}-${platform}.tar.gz`;
  const archivePath = join(outDir, archiveName);
  const archiveEntries = [".next", "bin", "public", "package.json", "next.config.ts", "node_modules"]
    .filter((entry) => existsSync(join(stageRoot, entry)));
  rmSync(archivePath, { force: true });
  run("tar", ["-czf", archivePath, "-C", stageRoot, ...archiveEntries], { cwd: root, stdio: "inherit" });

  const sha256 = await hashFile(archivePath);
  const checksumPath = `${archivePath}.sha256`;
  writeFileSync(checksumPath, `${sha256}  ${basename(archivePath)}\n`);
  const sizeMb = (statSync(archivePath).size / (1024 * 1024)).toFixed(1);
  console.log(`[package-update-artifact] created ${archivePath} (${sizeMb} MB)`);
  console.log(`[package-update-artifact] sha256 ${sha256}`);
}

try {
  await main();
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
} finally {
  rmSync(stageRoot, { recursive: true, force: true });
}
